/**
 * Fills in missing elevations of a track from the terrain model the vector map already uses
 * (Mapterhorn terrarium tiles, ~30 m). No key needed; tiles go through the IndexedDB cache, so
 * this also works offline in downloaded regions. Open-Meteo (Copernicus 90 m) is the fallback.
 */
import type { Coordinate, Tour } from '../types';
import { DEM_MAXZOOM, DEM_URL } from '../data/vectorTopoConfig';
import { distance } from '../lib/geo';
import { getOrFetchTile } from './offlineStorage';
import { getElevationsForBatch } from './elevationService';
import { trackSummary } from './gpx';

const Z = DEM_MAXZOOM;
const SIZE = 512;

type DemTile = Float32Array | null;
const tiles = new Map<string, Promise<DemTile>>();

async function decode(blob: Blob): Promise<Float32Array> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  } catch {
    bmp = await createImageBitmap(blob);
  }
  const canvas: OffscreenCanvas | HTMLCanvasElement =
    typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(bmp.width, bmp.height) : Object.assign(document.createElement('canvas'), { width: bmp.width, height: bmp.height });
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const out = new Float32Array(bmp.width * bmp.height);
  bmp.close(); // width/height read 0 after this
  // terrarium: (R * 256 + G + B / 256) - 32768
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = px[j] * 256 + px[j + 1] + px[j + 2] / 256 - 32768;
  return out;
}

function getTile(x: number, y: number, offlineOnly?: boolean): Promise<DemTile> {
  const key = `${x}/${y}`;
  let p = tiles.get(key);
  if (!p) {
    const url = DEM_URL.replace('{z}', String(Z)).replace('{x}', String(x)).replace('{y}', String(y));
    p = getOrFetchTile(url, { offlineOnly })
      .then(decode)
      .catch(() => {
        tiles.delete(key); // retry later (e.g. when back online)
        return null;
      });
    tiles.set(key, p);
    // keep memory bounded (~1 MB per decoded tile)
    if (tiles.size > 24) tiles.delete(tiles.keys().next().value!);
  }
  return p;
}

/** Bilinear terrain elevation for each point; undefined where the tile is not available. */
export async function sampleTerrain(points: Array<{ lat: number; lng: number }>, offlineOnly?: boolean): Promise<Array<number | undefined>> {
  const n = 2 ** Z * SIZE;
  return Promise.all(
    points.map(async ({ lat, lng }) => {
      const r = (lat * Math.PI) / 180;
      // pixel centres sit at +0.5
      const gx = ((lng + 180) / 360) * n - 0.5;
      const gy = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n - 0.5;
      const tx = Math.floor((gx + 0.5) / SIZE);
      const ty = Math.floor((gy + 0.5) / SIZE);
      const data = await getTile(tx, ty, offlineOnly);
      if (!data) return undefined;
      const clamp = (v: number) => Math.min(SIZE - 1, Math.max(0, v));
      const px = clamp(gx - tx * SIZE);
      const py = clamp(gy - ty * SIZE);
      const x0 = Math.floor(px), y0 = Math.floor(py);
      const x1 = clamp(x0 + 1), y1 = clamp(y0 + 1);
      const fx = px - x0, fy = py - y0;
      const v = (x: number, y: number) => data[y * SIZE + x];
      const top = v(x0, y0) * (1 - fx) + v(x1, y0) * fx;
      const bottom = v(x0, y1) * (1 - fx) + v(x1, y1) * fx;
      return top * (1 - fy) + bottom * fy;
    }),
  );
}

/** True when a track has (almost) no usable elevation data. */
export function needsElevation(coords: Coordinate[]): boolean {
  if (coords.length < 2) return false;
  const eles = coords.map((c) => c.ele).filter((e): e is number => e !== undefined && Number.isFinite(e));
  if (eles.length < coords.length * 0.8) return true;
  return Math.max(...eles) - Math.min(...eles) < 1; // all 0 or constant: exporter placeholder
}

/** Adds points on long straight segments so the profile follows the terrain between them. */
function densify(coords: Coordinate[], spacing: number): Coordinate[] {
  const out: Coordinate[] = [coords[0]];
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1], b = coords[i];
    const steps = Math.min(200, Math.floor(distance(a, b) / spacing));
    for (let s = 1; s < steps; s++) {
      const f = s / steps;
      out.push({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f });
    }
    out.push(b);
  }
  return out;
}

/** Moving average over ±`radius` metres along the track – removes DEM noise on steep slopes. */
function smooth(coords: Coordinate[], radius: number): Coordinate[] {
  const km: number[] = [0];
  for (let i = 1; i < coords.length; i++) km.push(km[i - 1] + distance(coords[i - 1], coords[i]));
  let lo = 0, hi = 0, sum = 0;
  return coords.map((c, i) => {
    while (hi < coords.length && km[hi] <= km[i] + radius) sum += coords[hi++].ele!;
    while (km[lo] < km[i] - radius) sum -= coords[lo++].ele!;
    return { ...c, ele: Math.round((sum / (hi - lo)) * 10) / 10 };
  });
}

/**
 * Returns the tour with elevations from the terrain model (Open-Meteo where tiles are missing)
 * and recomputed ascent, descent, time and difficulty. Throws if no elevation source is reachable.
 */
export async function fillTourElevation(tour: Tour, opts: { offlineOnly?: boolean } = {}): Promise<Tour> {
  const total = tour.coordinates.reduce((s, c, i) => (i ? s + distance(tour.coordinates[i - 1], c) : 0), 0);
  // ~25 m spacing, but at most ~15 000 points
  const coords = densify(tour.coordinates, Math.max(25, total / 15000));
  let eles = await sampleTerrain(coords, opts.offlineOnly);

  const missing = eles.map((e, i) => (e === undefined ? i : -1)).filter((i) => i >= 0);
  if (missing.length && navigator.onLine && !opts.offlineOnly) {
    // only every few metres matter for the fallback; interpolate the rest below
    const step = Math.max(1, Math.ceil(missing.length / 1000));
    const pick = missing.filter((_, k) => k % step === 0);
    const api = await getElevationsForBatch(pick.map((i) => coords[i]));
    eles = [...eles];
    pick.forEach((i, k) => (eles[i] = api[k] ?? undefined));
  }
  if (eles.filter((e) => e !== undefined).length < coords.length * 0.5) throw new Error('Höhendaten nicht erreichbar');

  // fill remaining gaps linearly from the nearest known neighbours
  const known = eles.map((e, i) => (e === undefined ? -1 : i)).filter((i) => i >= 0);
  let k = 0;
  const filled = coords.map((c, i) => {
    while (k < known.length - 1 && known[k + 1] <= i) k++;
    const a = known[k], b = known[Math.min(k + 1, known.length - 1)];
    const ea = eles[a]!, eb = eles[b]!;
    const ele = eles[i] ?? (a === b || i <= a ? ea : ea + ((eb - ea) * (i - a)) / (b - a));
    return { ...c, ele };
  });

  const coordinates = smooth(filled, 30);
  const wpEles = await sampleTerrain(tour.waypoints, opts.offlineOnly);
  const waypoints = tour.waypoints.map((w, i) => (w.ele !== undefined || wpEles[i] === undefined ? w : { ...w, ele: Math.round(wpEles[i]!) }));
  return { ...tour, ...trackSummary(coordinates), coordinates, waypoints, elevationFromTerrain: true };
}

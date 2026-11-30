/**
 * Bundled peak & hut database (OpenStreetMap extract, built by scripts/build-poi-db.ts).
 *
 * Served as static z8 tiles next to the app, loaded only for the area in view and kept in the
 * IndexedDB tile cache, so peaks and huts appear offline too and without the public Overpass servers.
 */
import type { AlpinePOI } from '../types';
import { lat2tile, lng2tile } from '../lib/geo';
import { getJsonNetworkFirst, getOrFetchTile } from './offlineStorage';

interface PoiDbIndex {
  version: number;
  zoom: number;
  coverage: { south: number; west: number; north: number; east: number };
  generated: string;
  count: number;
  tiles: string[];
}

/** [id, lat, lng, name, ele, kind (0 peak · 1 hut · 2 shelter), extras?] */
type Row = [string, number, number, string, number, 0 | 1 | 2, { w?: string; b?: number; o?: string; s?: string; c?: 1; d?: 1; f?: 1 }?];

const BASE = new URL(`${import.meta.env.BASE_URL}poi-db/`, location.href).href;
const OSM_TYPES: Record<string, string> = { n: 'node', w: 'way', r: 'relation' };

let indexPromise: Promise<(PoiDbIndex & { tileSet: Set<string> }) | null> | null = null;

function getIndex(offlineOnly?: boolean) {
  if (!indexPromise) {
    indexPromise = getJsonNetworkFirst<PoiDbIndex>(`${BASE}index.json`, { offlineOnly })
      .then((idx) => ({ ...idx, tileSet: new Set(idx.tiles) }))
      .catch(() => {
        indexPromise = null; // try again on the next map move
        return null;
      });
  }
  return indexPromise;
}

function toPOI([id, lat, lng, name, ele, kind, x = {}]: Row): AlpinePOI {
  const isPeak = kind === 0;
  const isShelter = kind === 2;
  return {
    id: `osm-${OSM_TYPES[id[0]] ?? 'node'}-${id.slice(1)}`,
    name: name || (isShelter ? 'Unterstand' : 'Schutzhütte'),
    type: isPeak ? 'peak' : isShelter ? 'refugio' : 'hut',
    categoryLabel: isPeak ? 'Gipfel' : isShelter ? 'Biwak / Unterstand' : 'Schutzhütte',
    lat,
    lng,
    ele,
    region: 'OpenStreetMap',
    description: '',
    openingSeason: x.s,
    capacity: x.b ? `${x.b} Schlafplätze` : undefined,
    website: x.w,
    facilities: [x.o && `Betreiber: ${x.o}`, x.d && 'Trinkwasser', x.f && 'Feuerstelle', x.c && 'Gipfelkreuz'].filter(Boolean) as string[],
    googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`,
  };
}

const memory = new Map<string, AlpinePOI[]>();

async function loadTile(key: string, idx: PoiDbIndex, opts: { signal?: AbortSignal; offlineOnly?: boolean }) {
  const hit = memory.get(key);
  if (hit) return hit;
  // the build date in the URL makes a new database version replace old cached tiles
  const blob = await getOrFetchTile(`${BASE}${idx.zoom}/${key}.json?v=${idx.generated}`, opts);
  const pois = (JSON.parse(await blob.text()) as Row[]).map(toPOI);
  memory.set(key, pois);
  return pois;
}

function tilesFor(z: number, south: number, west: number, north: number, east: number) {
  const out: string[] = [];
  for (let x = lng2tile(west, z); x <= lng2tile(east, z); x++) for (let y = lat2tile(north, z); y <= lat2tile(south, z); y++) out.push(`${x}/${y}`);
  return out;
}

/**
 * Peaks and huts for a bounding box. Tiles listed in `skip` are not loaded again (the caller keeps
 * their markers); newly loaded tiles are added to it. `covered` is false when part of the box lies
 * outside the database, so the caller can fall back to live Overpass data there.
 */
export async function getPoiDbPOIs(
  south: number,
  west: number,
  north: number,
  east: number,
  opts: { signal?: AbortSignal; offlineOnly?: boolean; skip?: Set<string> } = {},
): Promise<{ pois: AlpinePOI[]; covered: boolean }> {
  const idx = await getIndex(opts.offlineOnly);
  if (!idx) return { pois: [], covered: false };
  const c = idx.coverage;
  const covered = south >= c.south && west >= c.west && north <= c.north && east <= c.east;
  const pois: AlpinePOI[] = [];
  for (const key of tilesFor(idx.zoom, Math.max(south, c.south), Math.max(west, c.west), Math.min(north, c.north), Math.min(east, c.east))) {
    if (opts.skip?.has(key) || !idx.tileSet.has(key)) continue;
    try {
      pois.push(...(await loadTile(key, idx, opts)));
      opts.skip?.add(key);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      /* offline and not stored – skip this tile */
    }
  }
  return { pois, covered };
}

/** Stores the database tiles of a region for offline use (called by the offline downloader). */
export async function prefetchPoiDbRegion(centerLat: number, centerLng: number, radiusKm: number): Promise<void> {
  const idx = await getIndex();
  if (!idx) throw new Error('Gipfel-Datenbank nicht erreichbar');
  const latD = radiusKm / 111;
  const lngD = radiusKm / (111 * Math.cos((centerLat * Math.PI) / 180));
  for (const key of tilesFor(idx.zoom, centerLat - latD, centerLng - lngD, centerLat + latD, centerLng + lngD)) {
    if (idx.tileSet.has(key)) await loadTile(key, idx, {});
  }
}

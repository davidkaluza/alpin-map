/**
 * Builds the bundled peak & hut database from OpenStreetMap (via the QLever SPARQL endpoint).
 *
 *   bun scripts/build-poi-db.ts            # full build → public/poi-db/
 *   bun scripts/build-poi-db.ts --geojsonseq a.geojsonseq …   # from osmium exports (CI, see poi-db.yml)
 *   bun scripts/build-poi-db.ts --report   # only compare the app's own POIs with the existing database
 *
 * Output: one JSON file per z8 tile (~110 km) plus index.json listing the covered area.
 * The app loads only the tiles in view and caches them for offline use, so it does not depend on
 * the (often overloaded) public Overpass servers at runtime. Re-run monthly via .github/workflows/poi-db.yml.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';

export const DB_ZOOM = 8;
/** Covered area: Alps, German low mountain ranges, northern & central Apennines incl. Tuscany. */
export const COVERAGE = { south: 42.0, west: 5.8, north: 55.1, east: 16.6 };
const OUT = process.env.POI_DB_OUT || join(import.meta.dir, '..', 'public', 'poi-db');
const UA = 'alpin-map-poi-db/1.0 (+https://github.com/davidkaluza/alpin-map)';
// QLever (University of Freiburg) – SPARQL over the whole OSM planet, much faster and more reliable
// for bulk extracts than the public Overpass servers.
const QLEVER = 'https://qlever.dev/api/osm-planet';

/** [id, lat, lng, name, ele, kind (0 peak · 1 hut · 2 shelter), extras?] */
type Row = [string, number, number, string, number, 0 | 1 | 2, Record<string, string | number>?];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PREFIXES = `PREFIX osmkey: <https://www.openstreetmap.org/wiki/Key:>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>`;
const C = COVERAGE;
const IN_COVERAGE = (v: string) =>
  `FILTER (geof:latitude(${v}) >= ${C.south} && geof:latitude(${v}) <= ${C.north} && geof:longitude(${v}) >= ${C.west} && geof:longitude(${v}) <= ${C.east})`;
const opt = (...keys: string[]) => keys.map((k) => `OPTIONAL { ?osm osmkey:${k} ?${k.replace(/:/g, '_')} }`).join('\n  ');

/** Names that mark a mountain hut even when it is mapped as restaurant, guest house or untyped shelter. */
const HUT_NAME_SPARQL = '^(rifugio|refuge|refugio|capanna|cabane|bivacco|bivouac|baita|chata|koča|koca|planinski dom|planinska koča)|hütte';
const HUT_NAME = new RegExp(HUT_NAME_SPARQL, 'i');
const SHELTER_NAME = /hütte|rifugio|bivacco|biwak|refuge|cabane|capanna|ricovero|koča|chata|schutz|unterstand/i;

/** OSM tags (':' as '_') → 0 peak · 1 hut · 2 shelter, or null when the object is not wanted. */
export function classify(t: Record<string, string | undefined>): 0 | 1 | 2 | null {
  const name = t.name ?? '';
  if (t.natural === 'peak') return name ? 0 : null;
  if (t.tourism === 'alpine_hut') return 1;
  if (t.tourism === 'wilderness_hut') return 2;
  if (t.amenity === 'shelter') {
    const st = t.shelter_type;
    if (st === 'basic_hut' || st === 'lean_to' || st === 'rock_shelter') return 2;
    // untyped / weather shelters only when the name says hut or bivouac (skips bus stops, picnic roofs …)
    return (!st || st === 'weather_shelter') && SHELTER_NAME.test(name) ? 2 : null;
  }
  const lodging = t.tourism === 'chalet' || t.tourism === 'guest_house' || t.tourism === 'hostel' || t.tourism === 'hotel';
  if ((t.amenity === 'restaurant' || lodging) && HUT_NAME.test(name)) return 1;
  return null;
}

const PEAK_QUERY = `${PREFIXES}
SELECT ?osm ?name ?ele ?summit_cross ?wkt WHERE {
  ?osm osmkey:natural "peak" ; osmkey:name ?name ; geo:hasGeometry/geo:asWKT ?wkt .
  ${opt('ele', 'summit:cross')}
  ${IN_COVERAGE('?wkt')}
}`;

// broad candidate set – classify() decides what counts as a hut (also rifugi mapped as restaurant/guest house)
const HUT_QUERY = `${PREFIXES}
SELECT ?osm ?name ?tourism ?amenity ?shelter_type ?ele ?website ?contact_website ?beds ?capacity ?operator ?opening_hours ?drinking_water ?fireplace ?wkt WHERE {
  { ?osm osmkey:tourism ?tourism FILTER (?tourism = "alpine_hut" || ?tourism = "wilderness_hut") }
  UNION { ?osm osmkey:amenity "shelter" BIND ("shelter" AS ?amenity) }
  UNION { ?osm osmkey:amenity "restaurant" ; osmkey:name ?n1 BIND ("restaurant" AS ?amenity) FILTER (REGEX(?n1, "${HUT_NAME_SPARQL}", "i")) }
  UNION { ?osm osmkey:tourism ?tourism ; osmkey:name ?n2 FILTER ((?tourism = "chalet" || ?tourism = "guest_house" || ?tourism = "hostel" || ?tourism = "hotel") && REGEX(?n2, "${HUT_NAME_SPARQL}", "i")) }
  ?osm geo:hasGeometry/geo:asWKT ?geom .
  BIND (geof:centroid(?geom) AS ?wkt)
  ${opt('name', 'shelter_type', 'ele', 'website', 'contact:website', 'beds', 'capacity', 'operator', 'opening_hours', 'drinking_water', 'fireplace')}
  ${IN_COVERAGE('?wkt')}
}`;

async function sparql(query: string): Promise<Record<string, string>[]> {
  let wait = 5000;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(QLEVER, {
        method: 'POST',
        headers: { 'User-Agent': UA, Accept: 'text/tab-separated-values', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'query=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(600_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const [head, ...lines] = (await res.text()).split('\n');
      const cols = head.split('\t').map((c) => c.replace(/^\?/, ''));
      return lines.filter(Boolean).map((l) => Object.fromEntries(l.split('\t').map((v, i) => [cols[i], literal(v)])));
    } catch (e) {
      if (attempt >= 6) throw e;
      console.warn(`  QLever: ${(e as Error).message} – retry in ${wait / 1000}s`);
      await sleep(wait);
      wait *= 2;
    }
  }
}

/** TSV value → plain string: `"text"@de` / `"5"^^<type>` / `<iri>` */
function literal(v: string): string {
  const m = /^"(.*)"(?:@[\w-]+|\^\^<[^>]*>)?$/.exec(v);
  if (m) return m[1].replace(/\\(.)/g, (_, c) => (c === 't' ? '\t' : c === 'n' ? ' ' : c));
  return v.replace(/^<(.*)>$/, '$1');
}

const num = (v: string | undefined) => {
  const n = parseFloat((v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n) : 0;
};

function toRow(t: Record<string, string>, kind: 0 | 1 | 2): Row | null {
  const pt = /POINT\(([-\d.]+) ([-\d.]+)\)/.exec(t.wkt);
  const id = /openstreetmap\.org\/(node|way|relation)\/(\d+)/.exec(t.osm);
  if (!pt || !id) return null;
  const x: Record<string, string | number> = {};
  const site = t.website || t.contact_website;
  if (site) x.w = site;
  if (t.beds || t.capacity) x.b = num(t.beds || t.capacity);
  if (t.operator) x.o = t.operator;
  if (t.opening_hours) x.s = t.opening_hours;
  if (t.summit_cross === 'yes') x.c = 1;
  if (t.drinking_water === 'yes') x.d = 1;
  if (t.fireplace === 'yes') x.f = 1;
  const row: Row = [`${id[1][0]}${id[2]}`, Math.round(+pt[2] * 1e5) / 1e5, Math.round(+pt[1] * 1e5) / 1e5, t.name ?? '', num(t.ele), kind];
  if (Object.keys(x).length) row.push(x);
  return row;
}

/**
 * Reads `osmium export -f geojsonseq -a type,id` output: one GeoJSON feature per line with OSM tags
 * as properties. Yields the same records as the QLever query (peaks need a name; shelters a type).
 */
function* readGeojsonSeq(file: string): Generator<[Record<string, string>, 0 | 1 | 2]> {
  for (const line of readFileSync(file, 'utf8').split(String.fromCharCode(10))) {
    const json = line.replace(/^\x1e/, '').trim(); // optional record separator
    if (!json) continue;
    const f = JSON.parse(json) as { geometry: { type: string; coordinates: unknown }; properties: Record<string, string | number> };
    const p = f.properties;
    const kind = classify(p as Record<string, string>);
    if (kind === null) continue;
    const c = centroid(f.geometry);
    if (!c) continue;
    const [lng, lat] = c;
    if (lat < COVERAGE.south || lat > COVERAGE.north || lng < COVERAGE.west || lng > COVERAGE.east) continue;
    const t: Record<string, string> = {};
    for (const [k, v] of Object.entries(p)) if (!k.startsWith('@')) t[k.replace(/:/g, '_')] = String(v);
    t.osm = `https://www.openstreetmap.org/${p['@type']}/${p['@id']}`;
    t.wkt = `POINT(${lng} ${lat})`;
    yield [t, kind];
  }
}

/** Mean of the outer ring / line vertices – good enough for hut buildings. */
function centroid(g: { type: string; coordinates: unknown }): [number, number] | null {
  let pts: number[][];
  if (g.type === 'Point') return g.coordinates as [number, number];
  if (g.type === 'LineString') pts = g.coordinates as number[][];
  else if (g.type === 'Polygon') pts = (g.coordinates as number[][][])[0];
  else if (g.type === 'MultiPolygon') pts = (g.coordinates as number[][][][])[0][0];
  else return null;
  if (!pts?.length) return null;
  return [pts.reduce((s, q) => s + q[0], 0) / pts.length, pts.reduce((s, q) => s + q[1], 0) / pts.length];
}

const lng2tile = (lng: number, z: number) => Math.floor(((lng + 180) / 360) * 2 ** z);
const lat2tile = (lat: number, z: number) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

async function build() {
  const all = new Map<string, Row>();
  // OPTIONAL tags with several values yield duplicate rows – the first one wins
  const add = (rows: Record<string, string>[], kind: (t: Record<string, string>) => 0 | 1 | 2) => {
    for (const t of rows) {
      const r = toRow(t, kind(t));
      if (r && !all.has(r[0])) all.set(r[0], r);
    }
  };
  const files = process.argv.slice(process.argv.indexOf('--geojsonseq') + 1);
  if (process.argv.includes('--geojsonseq')) {
    // osmium export output of Geofabrik extracts (CI: QLever blocks cloud runners)
    for (const f of files) {
      const before = all.size;
      for (const [t, kind] of readGeojsonSeq(f)) {
        const r = toRow(t, kind);
        if (r && !all.has(r[0])) all.set(r[0], r);
      }
      console.log(`${f}: +${all.size - before}`);
    }
  } else {
    console.log('Gipfel …');
    add(await sparql(PEAK_QUERY), () => 0);
    console.log(`  ${all.size}`);
    console.log('Hütten & Unterstände …');
    add((await sparql(HUT_QUERY)).filter((t) => classify(t) !== null), (t) => classify(t)!);
    console.log(`  gesamt ${all.size}`);
  }
  if (all.size < Number(process.env.POI_DB_MIN ?? 50_000)) throw new Error(`Nur ${all.size} POIs – Quelle unvollständig, Datenbank bleibt unverändert`);

  const tiles = new Map<string, Row[]>();
  for (const r of all.values()) {
    const k = `${lng2tile(r[2], DB_ZOOM)}/${lat2tile(r[1], DB_ZOOM)}`;
    (tiles.get(k) ?? tiles.set(k, []).get(k)!).push(r);
  }
  rmSync(OUT, { recursive: true, force: true });
  let bytes = 0;
  for (const [k, rows] of tiles) {
    // highest first, so the app can cap marker counts by importance
    rows.sort((a, b) => a[5] - b[5] || b[4] - a[4] || (a[0] < b[0] ? -1 : 1)); // id as tie-break: stable diffs
    const [x, y] = k.split('/');
    mkdirSync(join(OUT, String(DB_ZOOM), x), { recursive: true });
    const json = JSON.stringify(rows);
    bytes += json.length;
    writeFileSync(join(OUT, String(DB_ZOOM), x, `${y}.json`), json);
  }
  const index = {
    version: 1,
    zoom: DB_ZOOM,
    coverage: COVERAGE,
    generated: new Date().toISOString().slice(0, 10),
    count: all.size,
    tiles: [...tiles.keys()].sort(),
  };
  writeFileSync(join(OUT, 'index.json'), JSON.stringify(index));
  const peaks = [...all.values()].filter((r) => r[5] === 0).length;
  console.log(`\n${all.size} POIs (${peaks} Gipfel, ${all.size - peaks} Hütten/Unterstände) in ${tiles.size} Kacheln, ${(bytes / 1e6).toFixed(1)} MB`);
}

/** Compares the app's own bundled POIs with OSM and prints suspicious positions. */
async function report() {
  const { ALPINE_POIS } = await import('../src/data/alpinePOIs');
  const index = JSON.parse(readFileSync(join(OUT, 'index.json'), 'utf8'));
  const load = (x: number, y: number): Row[] => {
    const f = join(OUT, String(index.zoom), String(x), `${y}.json`);
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
  };
  const dist = (a: number, b: number, c: number, d: number) => {
    const R = 6371000, r = Math.PI / 180;
    const h = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\(.*?\)/g, '').replace(/[^a-z0-9 ]/g, ' ').trim();
  console.log('Abgleich eigene POIs ↔ OpenStreetMap (> 150 m oder > 30 Hm Abweichung):\n');
  let ok = 0;
  for (const p of ALPINE_POIS) {
    const x = lng2tile(p.lng, index.zoom), y = lat2tile(p.lat, index.zoom);
    const near: Row[] = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) near.push(...load(x + dx, y + dy));
    const want = p.type === 'peak' ? 0 : -1;
    const words = norm(p.name).split(/\s+/).filter((w) => w.length > 3);
    const cands = near
      .filter((r) => (want === 0 ? r[5] === 0 : r[5] !== 0) && words.some((w) => norm(r[3]).includes(w)))
      .map((r) => ({ r, d: dist(p.lat, p.lng, r[1], r[2]) }))
      .filter((c) => c.d < 5000)
      .sort((a, b) => a.d - b.d);
    const best = cands[0];
    if (!best) console.log(`?  ${p.name} – kein Treffer in OSM`);
    else if (best.d > 150 || (p.ele && best.r[4] && Math.abs(p.ele - best.r[4]) > 30))
      console.log(`!  ${p.name}: ${Math.round(best.d)} m entfernt von OSM „${best.r[3]}“ (${best.r[1]}, ${best.r[2]}), Höhe ${p.ele} ↔ ${best.r[4]}`);
    else ok++;
  }
  console.log(`\n${ok} von ${ALPINE_POIS.length} stimmen mit OSM überein.`);
}

if (process.argv.includes('--report')) await report();
else {
  await build();
  await report();
}

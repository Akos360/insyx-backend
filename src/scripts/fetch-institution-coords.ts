// Fills src/works/institution-coords.json with real institution locations
// from OpenAlex, for every lakehouse institution that has no latitude/longitude.
// Incremental: ids already in the file (found or known-missing) are skipped,
// so rerun it after importing more works and only the new institutions are fetched.
//
//   npx ts-node src/scripts/fetch-institution-coords.ts [--importer-out institutions.json]
//
// --importer-out also writes the insyx-database importer's --institutions-json
// input, so a re-import stores the coordinates in the lakehouse itself.
// Reads TRINO_* from .env; OPENALEX_API_KEY is optional (without it the
// requests use OpenAlex's shared free budget).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BasicAuth, Trino } from 'trino-client';
import {
  coordsOf,
  idsToFetch,
  type InstitutionCoords,
  shortOpenAlexId,
  sortedCoords,
  toImporterJson,
} from '../works/institution-coords.util';

const COORDS_FILE = join(__dirname, '..', 'works', 'institution-coords.json');
const BATCH = 50; // OpenAlex allows up to 100 OR-ed ids per filter; 50 keeps URLs short.
const OPENALEX = 'https://api.openalex.org/institutions';

async function lakehouseIdsWithoutCoords(): Promise<string[]> {
  const client = Trino.create({
    server: process.env.TRINO_HOST ?? 'http://127.0.0.1:8080',
    catalog: process.env.TRINO_CATALOG ?? 'iceberg',
    schema: process.env.TRINO_SCHEMA ?? 'scisci',
    auth: new BasicAuth(process.env.TRINO_USER ?? 'insyx-backend', process.env.TRINO_PASSWORD),
  });
  const iter = await client.query(
    'SELECT institution_id FROM iceberg.scisci.institutions WHERE latitude IS NULL OR longitude IS NULL',
  );
  const ids: string[] = [];
  for await (const chunk of iter) {
    if (chunk.error) throw new Error(`Trino ${chunk.error.errorName}: ${chunk.error.message}`);
    for (const row of (chunk.data ?? []) as unknown[][]) ids.push(String(row[0]));
  }
  return ids;
}

function withKey(url: string): string {
  const key = process.env.OPENALEX_API_KEY;
  return key ? `${url}${url.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(key)}` : url;
}

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(withKey(url));
    if (res.status === 404) return null;
    if (res.ok) return res.json();
    if (attempt >= 4 || (res.status !== 429 && res.status < 500)) {
      throw new Error(`OpenAlex ${res.status} for ${url}`);
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

async function main() {
  try {
    process.loadEnvFile('.env');
  } catch {
    // No .env: rely on the real environment.
  }
  const outIdx = process.argv.indexOf('--importer-out');
  const importerOut = outIdx > 0 ? process.argv[outIdx + 1] : undefined;

  const known: InstitutionCoords = existsSync(COORDS_FILE)
    ? (JSON.parse(readFileSync(COORDS_FILE, 'utf8')) as InstitutionCoords)
    : {};
  const todo = idsToFetch(await lakehouseIdsWithoutCoords(), known);
  console.log(`${Object.keys(known).length} already known, ${todo.length} to fetch`);

  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const url = `${OPENALEX}?filter=openalex:${batch.join('|')}&select=id,geo&per-page=${BATCH}`;
    const body = (await getJson(url)) as { results?: { id: string; geo?: never }[] } | null;
    const found = new Set<string>();
    for (const inst of body?.results ?? []) {
      const id = shortOpenAlexId(inst.id);
      known[id] = coordsOf(inst);
      found.add(id);
    }
    // Merged institutions don't match the filter under their old id; a direct
    // lookup follows OpenAlex's redirect to the surviving record.
    for (const id of batch.filter((b) => !found.has(b))) {
      const inst = (await getJson(`${OPENALEX}/${id}?select=id,geo`)) as { geo?: never } | null;
      known[id] = inst ? coordsOf(inst) : null;
    }
    // Saved after every batch, so an interrupted run keeps its progress.
    writeFileSync(COORDS_FILE, JSON.stringify(sortedCoords(known)) + '\n');
    console.log(`  ${Math.min(i + BATCH, todo.length)}/${todo.length}`);
  }

  const located = Object.values(known).filter((v) => v !== null).length;
  console.log(`done: ${located} with coordinates, ${Object.keys(known).length - located} without`);
  if (importerOut) {
    writeFileSync(importerOut, JSON.stringify(toImporterJson(known), null, 1) + '\n');
    console.log(`importer file: ${importerOut}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

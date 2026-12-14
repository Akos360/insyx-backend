// Institution coordinates from OpenAlex (src/scripts/fetch-institution-coords.ts), used until
// the lakehouse is re-imported with them. A value stored in the DB always wins.

// id -> [latitude, longitude], or null when OpenAlex has no location (not fetched again).
export type InstitutionCoords = Record<string, [number, number] | null>;

// One entry of insyx-database's `--institutions-json` importer input.
export type ImporterInstitution = { institution_id: string; latitude: number; longitude: number };

type OpenAlexInstitution = {
  id?: string;
  geo?: { latitude?: number | null; longitude?: number | null } | null;
};

// Lakehouse ids look like OpenAlex's `I123`; anything else is a known-corrupt row.
export function isOpenAlexInstitutionId(id: string): boolean {
  return /^I\d+$/.test(id);
}

// Valid, deduplicated ids the file has no answer for yet.
export function idsToFetch(ids: string[], known: InstitutionCoords): string[] {
  return [...new Set(ids)].filter((id) => isOpenAlexInstitutionId(id) && !(id in known));
}

function validPair(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}

export function shortOpenAlexId(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1);
}

export function coordsOf(inst: OpenAlexInstitution): [number, number] | null {
  const lat = inst.geo?.latitude;
  const lng = inst.geo?.longitude;
  return validPair(lat, lng) ? [lat, lng as number] : null;
}

// Only institutions with a location.
export function toImporterJson(coords: InstitutionCoords): ImporterInstitution[] {
  return Object.entries(coords)
    .filter((entry): entry is [string, [number, number]] => entry[1] !== null)
    .map(([institution_id, [latitude, longitude]]) => ({ institution_id, latitude, longitude }));
}

// Keys sorted, so reruns give small diffs.
export function sortedCoords(coords: InstitutionCoords): InstitutionCoords {
  return Object.fromEntries(
    Object.keys(coords)
      .sort()
      .map((k) => [k, coords[k]]),
  );
}

export interface MapQuery {
  zoom: number;
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

// Max institutions per zoom level. Exponential, since zoom is itself a log2 scale.
export function maxCount(zoom: number): number {
  return Math.round(Math.min(3000, Math.max(10, 30 * Math.pow(1.72, zoom))));
}

export function inBbox(lat: number, lng: number, q: MapQuery): boolean {
  if (lat < q.minLat || lat > q.maxLat) return false;
  if (q.minLng <= q.maxLng) return lng >= q.minLng && lng <= q.maxLng;
  return lng >= q.minLng || lng <= q.maxLng; // Antimeridian wrap.
}

export function emptyFC() {
  return { type: 'FeatureCollection' as const, features: [] };
}

const PLACE =
  /^\(?\s*(-?\d+(?:\.\d+)?)\s*°?\s*([ns]?)(?:\s*[,;]\s*|\s+|(?<=[ns]))(-?\d+(?:\.\d+)?)\s*°?\s*([ew]?)\s*\)?$/i;

/** A latitude and longitude as people type or copy them from a map, or null. */
export function parseCoordinates(text: string): { lat: number; lng: number } | null {
  const [, lat, ns = '', lng, ew = ''] = PLACE.exec(text.trim()) ?? [];
  if (lat === undefined || lng === undefined) return null;
  const at = {
    lat: Number(lat) * (/s/i.test(ns) ? -1 : 1),
    lng: Number(lng) * (/w/i.test(ew) ? -1 : 1),
  };
  return Math.abs(at.lat) <= 90 && Math.abs(at.lng) <= 180 ? at : null;
}

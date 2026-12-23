/** How far apart two places are over the ground, in kilometres. */
export function distanceKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const up = Math.sin(rad(b.lat - a.lat) / 2);
  const across = Math.sin(rad(b.lng - a.lng) / 2);
  const h = up * up + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * across * across;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(Math.min(1, h)));
}

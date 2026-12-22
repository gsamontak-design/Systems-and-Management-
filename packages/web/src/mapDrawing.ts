/** Works out where to draw places on a simple flat map, in kilometres from its middle. */
interface At {
  lat: number;
  lng: number;
}

const KM_PER_DEGREE = 111.2;

export function layOut(
  spots: At[],
  from: At | null,
  width: number,
  height: number,
): {
  points: { x: number; y: number }[];
  middle: { x: number; y: number };
  step: number;
  perKm: number;
} {
  const all = from === null ? spots : [from, ...spots];
  const [first] = all;
  const middle = { x: width / 2, y: height / 2 };
  if (first === undefined) return { points: [], middle, step: 1, perKm: 1 };
  // Counted from the first place the short way round, so the date line splits nobody.
  const turn = (lng: number) => ((((lng - first.lng) % 360) + 540) % 360) - 180;
  const half = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
  const centre =
    from === null
      ? { lat: half(all.map((s) => s.lat)), east: half(all.map((s) => turn(s.lng))) }
      : { lat: from.lat, east: turn(from.lng) };
  const narrow = Math.max(0.05, Math.cos((centre.lat * Math.PI) / 180));
  const km = spots.map((s) => ({
    x: (turn(s.lng) - centre.east) * narrow * KM_PER_DEGREE,
    y: (centre.lat - s.lat) * KM_PER_DEGREE,
  }));
  const margin = 24;
  const reach = (values: number[]) => Math.max(0.5, ...values.map(Math.abs));
  const perKm = Math.min(
    (width / 2 - margin) / reach(km.map((p) => p.x)),
    (height / 2 - margin) / reach(km.map((p) => p.y)),
  );
  return {
    points: km.map((p) => ({ x: middle.x + p.x * perKm, y: middle.y + p.y * perKm })),
    middle,
    step: roundStep((height / 2 - margin) / perKm / 2),
    perKm,
  };
}

/** The largest 1, 2 or 5 (times ten, a hundred…) that is not more than `km`. */
function roundStep(km: number): number {
  const ten = 10 ** Math.floor(Math.log10(km));
  return ([5, 2, 1].find((n) => n * ten <= km) ?? 1) * ten;
}

/** "3.2 km (2 miles)": both, as people here use either. */
export function distanceText(km: number): string {
  const round = (n: number) => String(n < 10 ? Math.round(n * 10) / 10 : Math.round(n));
  return `${round(km)} km (${round(km / 1.609344)} miles)`;
}

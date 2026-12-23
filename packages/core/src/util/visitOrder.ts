interface Stop {
  id: string;
  lat: number | null;
  lng: number | null;
  /** A time agreed with the customer, like "09:30". */
  at: string | null;
}
interface Spot {
  lat: number;
  lng: number;
}

/** The way along the stops that have a place, one after the other. */
export function routeLength(
  stops: Pick<Stop, 'lat' | 'lng'>[],
  km: (a: Spot, b: Spot) => number,
): number {
  let sum = 0;
  let last: Spot | null = null;
  for (const { lat, lng } of stops) {
    if (lat === null || lng === null) continue;
    if (last !== null) sum += km(last, { lat, lng });
    last = { lat, lng };
  }
  return sum;
}

/**
 * A short order to visit everyone in, by adding whoever makes the way least longer. Visits at
 * an agreed time keep that order; ones without a place come last.
 * shortcut: good, not always the shortest way; try swapping stops if days get past ~50 visits.
 */
export function visitOrder(stops: Stop[], km: (a: Spot, b: Spot) => number): string[] {
  let route = stops
    .filter((s) => s.at !== null)
    .sort((a, b) => ((a.at ?? '') < (b.at ?? '') ? -1 : a.at === b.at ? 0 : 1));
  let left = stops.filter((s) => s.at === null && s.lat !== null && s.lng !== null);
  while (left.length > 0) {
    let best: { route: Stop[]; stop: Stop; length: number } | null = null;
    for (const stop of left) {
      for (let i = route.length; i >= 0; i--) {
        const tried = [...route.slice(0, i), stop, ...route.slice(i)];
        const length = routeLength(tried, km);
        if (best === null || length < best.length) best = { route: tried, stop, length };
      }
    }
    /* v8 ignore next -- there is always one while some are left; this is for the compiler */
    if (best === null) break;
    route = best.route;
    left = left.filter((s) => s !== best.stop);
  }
  const placed = new Set(route);
  return [...route, ...stops.filter((s) => !placed.has(s))].map((s) => s.id);
}

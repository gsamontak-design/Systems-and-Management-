/** How long ago, in plain words: "yesterday", "3 weeks ago". */
export function agoWords(days: number): string {
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return `${String(days)} days ago`;
  if (days < 60) return `${String(Math.floor(days / 7))} weeks ago`;
  if (days < 365) return `${String(Math.floor(days / 30))} months ago`;
  if (days < 730) return 'over a year ago';
  return `over ${String(Math.floor(days / 365))} years ago`;
}

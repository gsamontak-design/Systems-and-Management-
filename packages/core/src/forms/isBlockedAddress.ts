/** Whether an address is on the list, by itself or through its domain (or one under it). */
export function isBlockedAddress(email: string, blocked: readonly string[]): boolean {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 0) return false;
  const domain = address.slice(at + 1);
  return blocked.some(
    (b) => b === address || (!b.includes('@') && (domain === b || domain.endsWith(`.${b}`))),
  );
}

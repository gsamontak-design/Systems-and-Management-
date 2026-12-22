/** Whether an address is on the private list, which holds addresses and whole domains. */
export function isNeverSaved(address: string, list: readonly string[]): boolean {
  const email = address.trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at === -1) return false;
  return list.some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (entry.lastIndexOf('@') > 0) return email === entry;
    const domain = entry.replace('@', '');
    if (domain === '') return false;
    const own = email.slice(at + 1);
    return own === domain || own.endsWith(`.${domain}`);
  });
}

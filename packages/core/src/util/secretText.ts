/** A long run of mixed letters and digits, like an access key ({{tags}} don't count). */
export const looksSecret = (text: string) =>
  text
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .split(/[^\w+=-]+/)
    .some((w) => w.length >= 16 && /\d/.test(w) && /[a-z]/i.test(w));

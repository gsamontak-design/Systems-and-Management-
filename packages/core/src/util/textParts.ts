const BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
const EXTENDED = new Set('^{}\\[~]|€');

/**
 * How many parts a phone text is sent (and charged) as: 160 plain letters fit in one, or 70
 * when there is an emoji or a letter outside the phone alphabet; longer texts are split.
 */
export function textParts(text: string): { length: number; parts: number; unicode: boolean } {
  const chars = Array.from(text);
  const unicode = chars.some((c) => !BASIC.has(c) && !EXTENDED.has(c));
  const length = unicode ? text.length : chars.reduce((n, c) => n + (EXTENDED.has(c) ? 2 : 1), 0);
  const [one, more] = unicode ? [70, 67] : [160, 153];
  return {
    length,
    parts: length === 0 ? 0 : length <= one ? 1 : Math.ceil(length / more),
    unicode,
  };
}

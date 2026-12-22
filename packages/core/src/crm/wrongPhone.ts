/** Why a phone number looks wrong, in plain words, or null when it looks fine. */
export function wrongPhone(phone: string): string | null {
  const digits = phone.replace(/\D/g, '');
  if (digits === '') return 'The phone has no numbers in it';
  if (digits.length < 7) return 'The phone is too short';
  if (digits.length > 15) return 'The phone is too long';
  return /(\d)\1{6}$/.test(digits) || /1234567|7654321/.test(digits)
    ? 'The phone looks made up'
    : null;
}

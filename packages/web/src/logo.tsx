/** SAM's mark: two drops that make an "S". Same shapes as packaging/mac/make-icon.swift. */
const MARK =
  'M497.2 487.4L790 340L497.2 192.6A165 165 0 1 0 497.2 487.4Z' +
  'M557.2 519.9L268 667L557.2 814.1A165 165 0 1 0 557.2 519.9Z';

export function Logo({ size = 34 }: { size?: number }) {
  return (
    <span className="logo" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="188 163 680 680" width={size * 0.64} height={size * 0.64}>
        <path d={MARK} fill="currentColor" />
      </svg>
    </span>
  );
}

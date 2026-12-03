/** Every failure SAM raises on purpose carries a stable, machine-readable code. */
export type SamErrorCode =
  | 'CONFIG_INVALID'
  | 'WORKSPACE_INVALID'
  | 'DB_OPEN_FAILED'
  | 'MIGRATION_INVALID'
  | 'MIGRATION_CHECKSUM_MISMATCH'
  | 'MIGRATION_FAILED'
  | 'ID_OVERFLOW';

export class SamError extends Error {
  override readonly name = 'SamError';
  readonly code: SamErrorCode;

  constructor(code: SamErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

export function isSamError(value: unknown, code?: SamErrorCode): value is SamError {
  return value instanceof SamError && (code === undefined || value.code === code);
}

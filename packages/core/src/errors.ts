/** Every failure SAM raises on purpose carries a stable, machine-readable code. */
export type SamErrorCode =
  | 'CONFIG_INVALID'
  | 'WORKSPACE_INVALID'
  | 'DB_OPEN_FAILED'
  | 'MIGRATION_INVALID'
  | 'MIGRATION_CHECKSUM_MISMATCH'
  | 'MIGRATION_FAILED'
  | 'ID_OVERFLOW'
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'RATE_LIMITED';

export class SamError extends Error {
  override readonly name = 'SamError';
  readonly code: SamErrorCode;
  /** Optional structured detail, e.g. which field failed or which record conflicts. */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: SamErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.details = options?.details;
  }
}

export function isSamError(value: unknown, code?: SamErrorCode): value is SamError {
  return value instanceof SamError && (code === undefined || value.code === code);
}

import { ApiError, call } from './api.js';

/** "lifecycleStage" as "Lifecycle stage". */
const words = (key: string) =>
  key
    .replace(/^custom\./, '')
    .replace(/(Id|Cents)$/, '')
    .replace(/([A-Z])/g, ' $1')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());

/**
 * Saves an edit form. When a colleague changed one of its fields since the form was opened,
 * says what they made of it and asks before saving over it.
 */
export async function saveRecord(
  op: string,
  id: string,
  patch: Record<string, unknown>,
  /** The record as the form was opened with. */
  before: object,
): Promise<unknown> {
  const was = Object.fromEntries(Object.entries(before).filter(([k]) => k in patch));
  try {
    return await call(op, { id, patch, was });
  } catch (error) {
    if (!(error instanceof ApiError) || error.changed === undefined) throw error;
    const theirs = Object.entries(error.changed).map(([key, value]) =>
      // An id or a list says nothing to a person; its name does.
      key.endsWith('Id') || (typeof value === 'object' && value !== null)
        ? `${words(key)} was changed`
        : `${words(key)} is now ${value === null || value === '' ? 'empty' : `“${String(value as string | number | boolean)}”`}`,
    );
    if (
      !window.confirm(
        `Someone changed this while you had it open:\n\n${theirs.join('\n')}\n\nOK saves yours over it. Cancel keeps theirs.`,
      )
    ) {
      throw new ApiError(409, 'Not saved. What your colleague saved was kept.');
    }
    return call(op, { id, patch });
  }
}

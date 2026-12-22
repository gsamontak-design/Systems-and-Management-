import {
  getRelayConnection,
  isSamError,
  preparePortalPayments,
  publishPortal,
  publishPortalFiles,
  type Ctx,
  type Workspace,
} from '@sam/core';

/** Sends everything customers see in their portal: pay links, files, then the pages. */
export async function pushPortal(
  c: Ctx,
  options: { workspace?: Workspace; fetch?: typeof fetch },
): Promise<void> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  await preparePortalPayments(c, fetchImpl);
  try {
    if (options.workspace !== undefined) await publishPortalFiles(c, options.workspace, fetchImpl);
  } finally {
    // A file that can't go online must not hold up the pages.
    await publishPortal(c, fetchImpl);
  }
}

/** Sends it now. What went wrong is said in words; the background work tries again later. */
export async function pushNow(
  c: Ctx,
  options: { workspace?: Workspace; fetch?: typeof fetch },
): Promise<{ live: boolean; problem: string | null }> {
  if (getRelayConnection(c) === null) return { live: false, problem: null };
  try {
    await pushPortal(c, options);
    return { live: true, problem: null };
  } catch (error) {
    return { live: false, problem: isSamError(error) ? error.message : null };
  }
}

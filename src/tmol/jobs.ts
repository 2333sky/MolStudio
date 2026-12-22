/**
 * Cancel hook for the running TMol job.
 *
 * The command layer owns the job (it runs inside a domain transaction), so the
 * panel cannot cancel it through a promise. It flips this module-level hook
 * instead; the poll loop notices and rolls its transaction back.
 */

let cancelFn: (() => void) | null = null;

export function registerTmolJobCancel(fn: (() => void) | null): void {
  cancelFn = fn;
}

export function hasActiveTmolJob(): boolean {
  return cancelFn !== null;
}

/** Requests cancellation; returns false when no job is running. */
export function cancelActiveTmolJob(): boolean {
  if (!cancelFn) return false;
  const fn = cancelFn;
  cancelFn = null;
  fn();
  return true;
}

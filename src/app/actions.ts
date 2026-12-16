import type { CommandOutcomeView } from '@/domain/types';
import { useUiStore } from './uiStore';

/**
 * Executes a StudioApi call and turns a rejected promise into a visible UI
 * notice instead of an unhandled rejection. Engine-reported failures arrive
 * through `state.toast` / returned CommandOutcomeView; this is only the safety
 * net for transport-level failures.
 */
export async function safeCall<T>(
  run: () => Promise<T> | T,
  label?: string,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const text = label ? `${label}: ${message}` : message;
    useUiStore.getState().pushNotice(text, 'error');
    console.error('[MolStudio UI] action failed', label ?? '', error);
    return undefined;
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy copy */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Runs an operation that reports through CommandOutcomeView. Resolved error
 * outcomes (e.g. a malformed file or a rejected command) must not disappear
 * silently just because the promise fulfilled, so they are surfaced as a
 * toast; rejections still go through safeCall.
 */
export async function reportOutcome(
  run: () => Promise<CommandOutcomeView> | CommandOutcomeView,
  label?: string,
): Promise<CommandOutcomeView | undefined> {
  return safeCall(async () => {
    const outcome = await run();
    if (outcome.status === 'error') {
      useUiStore
        .getState()
        .pushNotice(outcome.message || `${label ?? 'Operation'} did not complete.`, 'error');
    }
    return outcome;
  }, label);
}

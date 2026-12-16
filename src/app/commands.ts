import type { CommandOutcomeView, CommandSource } from '@/domain/types';
import { studioApi } from '@/stores/studioStore';
import { safeCall } from './actions';
import { useUiStore } from './uiStore';

/**
 * Run a command line that originated from a button/menu (not the PyMOL> bar).
 * The command layer is still the single path; error outcomes are surfaced as a
 * toast because the console may be collapsed. CLI input errors are shown inline
 * by the command bar instead.
 */
export async function runCommandFromUi(
  line: string,
  source: CommandSource = 'gui',
): Promise<CommandOutcomeView | undefined> {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  return safeCall(async () => {
    const outcome = await studioApi.executeCommand(trimmed, source);
    if (outcome.status === 'error') {
      useUiStore.getState().pushNotice(outcome.message || `Command failed: ${trimmed}`, 'error');
    }
    return outcome;
  }, 'Command');
}

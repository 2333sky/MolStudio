import { quoteWord } from '@/commands/lexer';
import { session } from '@/stores/studioStore';
import { TmolClient } from './client';
import { registerTmolJobCancel } from './jobs';
import { useTmolStore } from './store';
import { TMOL_PROTOCOL } from './types';
import { tmolEnabled } from '@/app/extensionHost';

/** Keep the long network wait out of StudioSession's editing transaction.
 * Only the final, digest-checked import needs a command. */
export async function scoreInBackground(objectId: string, submitted?: (id: string) => void) {
  const store = useTmolStore.getState();
  if (!tmolEnabled || store.capabilities?.protocol !== TMOL_PROTOCOL) {
    throw new Error(`Requires a MolStudio provider speaking ${TMOL_PROTOCOL}`);
  }
  if (store.job) throw new Error('A TMol job is already active in this view');
  const snapshot = session.structureSnapshot(objectId);
  const providerFormat = snapshot.format === 'mmcif' ? 'cif' : 'pdb';
  const client = new TmolClient({ baseUrl: store.backendUrl });
  const controller = new AbortController();
  registerTmolJobCancel(() => controller.abort());
  const initial = { action: 'score' as const, objectId, progress: null, message: null };
  store.setJob({ ...initial, state: 'queued', jobId: null });
  try {
    const { jobId } = await client.execute({
      operation: 'tmol.score', structure: snapshot.text, input_format: providerFormat,
      seed: store.settings.seed ?? 1, output_format: providerFormat,
    }, {
      signal: controller.signal,
      onJobId(id) {
        store.setJob({ ...initial, state: 'queued', jobId: id });
        submitted?.(id);
      },
      onProgress(status) {
        store.setJob({ ...initial, jobId: status.jobId, state: status.state, progress: status.progress });
      },
    });
    if (store.backendUrl !== useTmolStore.getState().backendUrl ||
        session.structureSnapshot(objectId).revision !== snapshot.revision) {
      throw new Error('Provider or revision changed. Original job: ' + jobId);
    }
    return await session.executeCommand('tmol attach ' + jobId + ', ' + quoteWord(snapshot.name), 'gui');
  } finally {
    registerTmolJobCancel(null);
    store.setJob(null);
  }
}

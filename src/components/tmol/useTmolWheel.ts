import { ACTION_OPERATION } from '@/tmol/params';
/**
 * Radial wheel wiring for the TMol tool.
 *
 * While the TMol panel is the pinned tool, a right-click on a residue opens the
 * wheel instead of the standard context menu. The wheel itself
 * (`src/components/tmol/TmolWheel.tsx`) only renders wedges and reports a pick;
 * everything about *what* a pick does lives here.
 */

import { useMemo } from 'react';
import { Activity, Minimize2, RefreshCw, Replace } from 'lucide-react';
import type { ContextMenuState, ToolId } from '@/domain/types';
import { runCommandFromUi } from '@/app/commands';
import { studioApi, useStudio } from '@/stores/studioStore';
import {
  TmolWheel,
  type TmolWheelAction,
  type TmolWheelActionId,
  type TmolWheelProps,
} from '@/components/tmol/TmolWheel';
import { tmolCommandLine } from '@/tmol/command';
import { TMOL_EXTENSION_ID } from '@/tmol/register';
import { currentRevision } from '@/tmol/revisions';
import { useTmolStore } from '@/tmol/store';
import { resolveResidueTarget } from './wheelTarget';

/** Wheel props for the current context-menu state, or null when it must not open. */
export function useTmolWheel(menu: ContextMenuState): TmolWheelProps | null {
  const toolPanel = useStudio((state) => state.toolPanel);
  const sequences = useStudio((state) => state.sequences);
  const objects = useStudio((state) => state.objects);
  const backendUrl = useTmolStore((state) => state.backendUrl);
  const ops = useTmolStore(state => state.capabilities?.operations);
  const job = useTmolStore((state) => state.job);
  const revisions = useTmolStore((state) => state.revisions);
  const settings = useTmolStore((state) => state.settings);
  const outputFormat = useTmolStore((state) => state.outputFormat);

  const enabled = toolPanel === (TMOL_EXTENSION_ID as ToolId) && menu.hitKind !== 'blank';
  // The anchor is measured while rendering, not in an effect: a null first
  // render would make the caller mount the standard context menu for one frame
  // before the wheel replaces it.
  const anchor = useMemo(() => {
    if (!enabled) return null;
    const rect = document.getElementById('molstudio-viewport')?.getBoundingClientRect();
    return { x: (rect?.left ?? 0) + menu.x, y: (rect?.top ?? 0) + menu.y };
  }, [enabled, menu.x, menu.y]);

  const target = useMemo(
    () => (enabled ? resolveResidueTarget(menu, sequences, objects) : null),
    [enabled, menu, sequences, objects],
  );

  const revision = target ? currentRevision(revisions[target.objectId]) : null;
  const runnable = backendUrl !== '' && target !== null && job === null;

  /**
   * What picking a wedge would do, in the words the command layer would use.
   * A preview never promises a job the tool cannot run right now.
   */
  const detail = (id: TmolWheelActionId): string => {
    if (backendUrl === '') return 'No TMol backend configured';
    if (job !== null) return 'A TMol job is already running';
    if (!target) return 'No residue under the pointer';
    const operation = ACTION_OPERATION[id];
    if (ops?.length && !ops.includes(operation)) return `The backend does not offer ${operation}`;
    // Mutate does not submit anything: the panel collects the target residue.
    if (id === 'mutate') {
      return `Choose the new residue for ${target.resn} ${target.chain}:${target.resi} in the TMol panel`;
    }
    return tmolCommandLine({
      action: id,
      objectName: target.objectName,
      settings,
      outputFormat: outputFormat || null,
    });
  };

  const onPick = (id: TmolWheelActionId) => {
    studioApi.closeContextMenu();
    if (!target) return;
    if (id === 'mutate') {
      // The target residue type is the user's choice, so hand the residue to
      // the panel instead of inventing a substitution.
      useTmolStore.getState().setMutationDraft({
        objectId: target.objectId,
        objectName: target.objectName,
        chain: target.chain,
        resi: target.resi,
        resn: target.resn,
      });
      studioApi.openToolPanel(TMOL_EXTENSION_ID as ToolId);
      return;
    }
    void runCommandFromUi(
      tmolCommandLine({
        action: id,
        objectName: target.objectName,
        settings,
        outputFormat: outputFormat || null,
      }),
      'gui',
    );
  };

  const actions: TmolWheelAction[] = [
    { id: 'score', label: 'Score', icon: Activity, detail: detail('score'), disabled: !runnable || Boolean(ops?.length && !ops.includes(ACTION_OPERATION.score)) },
    { id: 'repack', label: 'Repack', icon: RefreshCw, detail: detail('repack'), disabled: !runnable || Boolean(ops?.length && !ops.includes(ACTION_OPERATION.repack)) },
    { id: 'minimize', label: 'Minimize', icon: Minimize2, detail: detail('minimize'), disabled: !runnable || Boolean(ops?.length && !ops.includes(ACTION_OPERATION.minimize)) },
    { id: 'mutate', label: 'Mutate', icon: Replace, detail: detail('mutate'), disabled: !runnable || Boolean(ops?.length && !ops.includes(ACTION_OPERATION.mutate)) },
  ];

  if (!enabled || !anchor) return null;

  return {
    open: true,
    x: anchor.x,
    y: anchor.y,
    caption: target ? `${target.resn} ${target.resi} · ${target.chain}` : menu.title,
    ...(revision ? { subcaption: `v${revision.index}` } : {}),
    actions,
    onPick,
    onClose: () => studioApi.closeContextMenu(),
  };
}

export { TmolWheel };

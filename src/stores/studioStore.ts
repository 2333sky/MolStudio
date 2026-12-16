/**
 * Real MolStudio store: a thin Zustand binding over the engine-layer
 * StudioSession. UI components only read `useStudio()` and call `studioApi`.
 */
import { create } from 'zustand';
import type { RepKind, StudioApi, StudioViewState } from '@/domain/types';
import { REP_KINDS } from '@/domain/state';
import { StudioSession } from './session';

export const session = new StudioSession();

export const useStudio = create<StudioViewState>()(() => session.getView());

session.subscribe(() => {
  useStudio.setState(session.getView(), true);
});

export const studioApi: StudioApi = session;

export const activeRepKinds: RepKind[] = REP_KINDS;

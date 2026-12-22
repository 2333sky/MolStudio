/**
 * Analysis worker.
 *
 * Builds the derived views (per-residue series, pair matrix, convergence,
 * comparison) off the main thread, so a 1024-residue result never blocks a
 * frame. It only computes: every number comes from the request the panel sent.
 */

import { runAnalysisRequest, type TmolAnalysisRequest, type TmolAnalysisResponse } from './analysis';

interface AnalysisMessage {
  id: number;
  request: TmolAnalysisRequest;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<AnalysisMessage>) => void) | null;
  postMessage(message: unknown): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const message = event.data;
  if (!message || typeof message.id !== 'number' || !message.request) return;
  const response: TmolAnalysisResponse = runAnalysisRequest(message.request);
  scope.postMessage({ id: message.id, response });
};

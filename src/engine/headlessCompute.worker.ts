/**
 * Module Web Worker entry for headless structure / DSSP / valence / NCI compute.
 * Keeps Mol* `Structure` instances in worker memory; only plain data crosses.
 */
import { createHeadlessWorkerTaskRunner } from './headlessWorkerTasks';
import type { HeadlessWorkerRequest, HeadlessWorkerResponse } from './headlessComputeProtocol';

interface HeadlessWorkerScope {
  onmessage: ((event: MessageEvent<HeadlessWorkerRequest>) => void) | null;
  postMessage(message: HeadlessWorkerResponse): void;
}

const scope = self as unknown as HeadlessWorkerScope;
const runner = createHeadlessWorkerTaskRunner();

scope.onmessage = (event) => {
  runner.handle(event.data, (response) => scope.postMessage(response));
};

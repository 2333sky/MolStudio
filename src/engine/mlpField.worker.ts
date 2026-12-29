/**
 * Module Web Worker entry for MLP lipophilicity field computation.
 * Receives compact Float64 coordinate/weight buffers (transferred, zero-copy),
 * computes Z-slab chunks cooperatively and transfers back the Float32 grid.
 */
import {
  createMlpWorkerController,
  type MlpWorkerRequest,
  type MlpWorkerResponse,
} from '../domain/mlpFieldJob';

interface MlpWorkerScope {
  onmessage: ((event: MessageEvent<MlpWorkerRequest>) => void) | null;
  postMessage(message: MlpWorkerResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as MlpWorkerScope;
const handleMessage = createMlpWorkerController((message, transfer) => {
  if (transfer && transfer.length > 0) scope.postMessage(message, transfer);
  else scope.postMessage(message);
});

scope.onmessage = (event) => {
  handleMessage(event.data);
};

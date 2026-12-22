/** This module is scoped to an isolated SDK iframe. */
export type Binding = {
  project: string;
  sha: string;
  origin: string;
  provider: string;
  /**
   * Writes a selection the view has not shared yet and resolves with the
   * selection revision the provider acknowledged for it. A workspace score
   * records the shared selection and revision, so the client awaits this
   * before it submits and sends the revision it returned; a host that cannot
   * share the selection rejects the score instead of letting the job record a
   * revision the viewer no longer holds.
   */
  flush: () => Promise<number>;
};
export let binding: Binding | undefined;
export const bindWorkspace = (value: Binding | undefined) => { binding = value; };

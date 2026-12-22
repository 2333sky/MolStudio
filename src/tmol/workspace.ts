/** This module is scoped to an isolated SDK iframe. */
export type Binding = { project: string; sha: string; origin: string; provider: string };
export let binding: Binding | undefined;
export const bindWorkspace = (value: Binding) => { binding = value; };

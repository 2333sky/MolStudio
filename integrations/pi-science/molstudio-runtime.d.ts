// MolStudio SDK declarations for the native pi-science inspector.
type Job = { job_id: string; state: string; total: number | null; origin: string; error?: string };
export type Snapshot = { project: string; sha: string; revision: number; selection: string[]; jobs: Job[] };
export type Entry = { name: string; sha: string };
export type Outcome = { status: string; message: string };
export interface Workspace {
  list(): Promise<Entry[]>;
  dispose(): Promise<void>;
  flush(): Promise<void>;
  studio: {
    view(): { objects: { id: string }[] };
    score(id: string): Promise<Outcome>;
    execute(line: string): Promise<Outcome>;
    attachScore(id: string): Promise<Outcome>;
  };
}

export function projectId(cwd: string): Promise<string>;
export function openWorkspace(options: {
  project: string;
  container: HTMLElement;
  url: string;
  structure: { name: string; pdb: string } | { sha: string };
  onState(state: Snapshot): void;
  onError(message: string): void;
}): Promise<Workspace>;

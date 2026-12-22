// MolStudio SDK declarations for the native pi-science inspector.
type Job = { job_id: string; state: string; total: number | null; origin: string; error?: string };
export type Snapshot = { project: string; sha: string; revision: number; selection: string[]; jobs: Job[] };
export type Entry = { name: string; sha: string };
export type Outcome = { status: string; message: string };
export interface Workspace {
  list(): Promise<Entry[]>;
  dispose(): Promise<void>;
  flush(): Promise<void>;
  /** True while a local selection lost a write race and the user has not decided. */
  readonly conflict: boolean;
  /** Shares the selection the view holds now at the newest revision read. */
  keepLocal(): Promise<void>;
  /** Adopts the shared selection, discarding the local draft. */
  takeShared(): Promise<void>;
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
  onConflict?(conflict: boolean): void;
}): Promise<Workspace>;

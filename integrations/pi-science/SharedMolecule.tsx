import { useEffect, useRef, useState, type ReactNode } from "react";

import type { Entry, Outcome, Snapshot, Workspace } from "../../lib/molstudio-runtime.js";

export function SharedMolecule({ cwd, filename, text, children }: {
  cwd: string; filename: string; text: string; children: ReactNode;
}) {
  const [target, setTarget] = useState("");
  const [snapshot, update] = useState<Snapshot>();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const workspace = useRef<Workspace | null>(null);

  useEffect(() => {
    if (!target || !container.current) return;
    const element = document.createElement("div");
    element.style.cssText = "width:100%;height:100%";
    container.current.append(element);
    let closed = false;
    const report = (message: string) => { if (!closed) setError(message); };
    void (async () => {
      const runtime = await import("../../lib/molstudio-runtime.js");
      const project = await runtime.projectId(cwd);
      if (closed) return;
      const handle: Workspace = await runtime.openWorkspace({
        project, container: element, url: "/molstudio/index.html",
        structure: target === "file" ? { name: filename, pdb: text } : { sha: target },
        onState: (s: Snapshot) => { if (!closed) update(s); }, onError: report,
        onConflict: (c: boolean) => { if (!closed) setConflict(c); },
      });
      if (closed) { await handle.dispose(); return; }
      workspace.current = handle;
      const items = await handle.list();
      if (!closed) setEntries(items);
    })().catch(e => report(String(e)));
    return () => {
      closed = true;
      const old = workspace.current;
      workspace.current = null;
      if (old) void old.dispose().catch(console.error).finally(() => element.remove());
      else element.remove();
    };
  }, [target, cwd, filename, text]);

  const switchTo = (next: string) => {
    setCopied(false);
    setTarget(next);
    update(undefined);
    setError("");
    setConflict(false);
  };
  const run = async (action: (handle: Workspace) => Promise<Outcome | void>) => {
    const current = workspace.current;
    if (!current) return;
    setBusy(true);
    setError("");
    try {
      await current.flush();
      const result = await action(current);
      if (result && result.status === "error") setError(result.message);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  if (!target) return (
    <div className="flex h-full flex-col">
      <small>Sharing stores this PDB on the configured provider. Anyone with its credential can read it.</small>
      <button className="preview-control shrink-0" data-ms-share onClick={() => switchTo("file")}>
        Share PDB with MolStudio &amp; project agents
      </button>
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
  return (
    <div className="flex h-full min-h-[500px] flex-col" data-ms-project={snapshot?.project}>
      <div className="preview-toolbar flex flex-wrap items-center gap-2">
        <button className="preview-control" onClick={() => switchTo("")}>Local preview</button>
        <select aria-label="Project structures" value={snapshot?.sha ?? ""} disabled={!snapshot || busy}
          onChange={e => switchTo(e.target.value)}>
          {entries.map(item => <option key={item.sha} value={item.sha}>{item.name} · {item.sha.slice(0, 8)}</option>)}
        </select>
        <button className="preview-control" onClick={() => void run(async h => setEntries(await h.list()))}>Refresh structures</button>
        <button className="preview-control" data-ms-score disabled={!snapshot || busy}
          onClick={() => void run(h => h.studio.score(h.studio.view().objects[0].id))}>Score</button>
        <button className="preview-control" disabled={!snapshot || busy}
          onClick={() => void run(h => h.studio.execute("tmol color"))}>Color</button>
        <button className="preview-control" disabled={!snapshot} title="Copy project and structure IDs for the agent"
          onClick={() => {
            if (snapshot) void navigator.clipboard.writeText(JSON.stringify({
              project: snapshot.project, sha: snapshot.sha,
            })).then(() => setCopied(true)).catch(e => setError(String(e)));
          }}>{copied ? "Copied" : "Copy agent reference"}</button>
        <span data-ms-selection title={snapshot?.project}>{snapshot ? snapshot.selection.length + " atoms · v" + snapshot.revision : "Connecting…"}</span>
      </div>
      {error && <div role="alert">{error}</div>}
      {conflict && (
        <div role="alert" data-ms-conflict>
          The shared selection changed while you were editing; your selection was kept.{" "}
          <button className="preview-control" data-ms-keep-mine disabled={busy}
            onClick={() => void run(h => h.keepLocal())}>Keep mine</button>
          <button className="preview-control" data-ms-take-shared disabled={busy}
            onClick={() => void run(h => h.takeShared())}>Take shared</button>
        </div>
      )}
      <div ref={container} className="min-h-0 flex-1" style={{ minHeight: 440 }} />
      <div className="max-h-28 overflow-auto" aria-label="Shared Score jobs">
        {snapshot?.jobs.map(job => (
          <button key={job.job_id} data-ms-job={job.job_id} className="preview-control block"
            disabled={busy || job.state !== "succeeded"}
            onClick={() => void run(h => h.studio.attachScore(job.job_id))}>
            {job.origin === "agent" ? "Agent" : "Viewer"} · {job.job_id.slice(0, 8)} · {job.state} {job.total?.toFixed(3)} {job.error}
          </button>
        ))}
      </div>
    </div>
  );
}

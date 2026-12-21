import { ensureMask, makeObjectId, type DomainObject, type DomainState } from '../../domain/state';
import { hashText } from '../../domain/hash';
import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import { argText } from '../helpers';

export function detectFormat(text: string, hint?: string): 'pdb' | 'mmcif' {
  const h = (hint ?? '').toLowerCase();
  if (/\.(cif|mmcif)$/.test(h)) return 'mmcif';
  if (/\.(pdb|ent)$/.test(h)) return 'pdb';
  const head = text.slice(0, 4000);
  if (/^\s*data_/m.test(head) || /_atom_site\./.test(head)) return 'mmcif';
  return 'pdb';
}

function describeLoaded(object: {
  atoms: unknown[];
  residueCount: number;
  chains: string[];
}, name: string): string {
  return `${name}: ${object.atoms.length} atoms in ${object.residueCount} residues (${object.chains.length} chain${object.chains.length === 1 ? '' : 's'}).`;
}

async function fetchText(url: string): Promise<{ text: string; contentType: string }> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'follow' });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Network request to ${url} failed: ${reason}`);
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url} (HTTP ${response.status} ${response.statusText || 'error'}).`);
  }
  const text = await response.text();
  if (!text.trim()) throw new Error(`Downloaded file from ${url} is empty.`);
  return { text, contentType: response.headers.get('content-type') ?? '' };
}

function sourceNameFromUrl(url: string): string {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    // keep raw
  }
  const base = pathname.split('/').pop() ?? 'structure';
  return base.replace(/\.(pdb|ent|cif|mmcif)$/i, '') || 'structure';
}

/**
 * Default representation for a structure that was just ingested: the equivalent
 * of PyMOL's `show cartoon, polymer` — cartoon on the polymer atoms and nothing
 * else (no sticks, spheres or surfaces).
 *
 * Every ingest path that adds a *new* object calls this while the object is
 * still inside the transaction that adds it, so:
 * - the cartoon belongs to the load's own undo step (one undo removes both the
 *   object and its cartoon);
 * - nothing re-applies it later, so `hide everything` and any explicit
 *   `show`/`hide` keep behaving exactly as before;
 * - only the new object's mask record is touched, so other objects are never
 *   modified.
 *
 * It never throws: an object without polymer atoms gets no mask record at all
 * (a true no-op), and keys that already carry a cartoon are left alone.
 * Returns the number of atoms that gained the cartoon representation.
 */
export function applyDefaultCartoon(state: DomainState, object: DomainObject): number {
  const keys: string[] = [];
  for (const atom of object.atoms) {
    if (atom.isPolymer && object.byKey.has(atom.key)) keys.push(atom.key);
  }
  if (keys.length === 0) return 0;
  const record = ensureMask(state, object.id);
  let added = 0;
  for (const key of keys) {
    if (record.cartoon.has(key)) continue;
    record.cartoon.add(key);
    added += 1;
  }
  return added;
}

export const fetchHandler: CommandHandler = async (ctx, args) => {
  if (args.length !== 1) throw new Error('Usage: fetch <pdbId|url>');
  const raw = argText(args[0]);
  if (!raw) throw new Error('Usage: fetch <pdbId|url>');
  let url: string;
  let name: string;
  if (/^https?:\/\//i.test(raw)) {
    url = raw;
    name = sourceNameFromUrl(raw);
  } else {
    if (!/^[A-Za-z0-9]{4}$/.test(raw)) {
      throw new Error(
        `fetch: '${raw}' is neither a 4-character PDB ID nor an http(s) URL.`,
      );
    }
    name = raw.toLowerCase();
    url = `https://files.rcsb.org/download/${raw.toUpperCase()}.pdb`;
  }
  const { text, contentType } = await fetchText(url);
  const format = detectFormat(text, url);
  if (format === 'pdb' && contentType.includes('text/html')) {
    throw new Error(`fetch: ${url} returned an HTML page, not a structure file.`);
  }
  const state = ctx.state;
  const existing = new Set(state.objects.map((o) => o.id));
  const objectId = makeObjectId(name, existing);
  const parsed = await ctx.parseStructure({
    objectId,
    name,
    format,
    sourceText: text,
    sourceUrl: url,
    sourceHash: hashText(text),
  });
  state.objects.push(parsed.object);
  state.objectVisible.set(parsed.object.id, true);
  // Part of the same transaction as the fetch: one undo step covers both.
  applyDefaultCartoon(state, parsed.object);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Fetched ${describeLoaded(parsed.object, parsed.object.name)}`,
    warnings: parsed.warnings.length ? parsed.warnings : undefined,
  };
};

export const loadHandler: CommandHandler = async (ctx, args) => {
  if (args.length > 1) throw new Error('Usage: load [url]');
  if (args.length === 0) {
    ctx.openFilePicker();
    return {
      status: 'ok',
      message: 'Opened the file picker. Choose a local PDB or mmCIF file to load.',
    };
  }
  const raw = argText(args[0]);
  if (!raw) throw new Error('Usage: load [url]');
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error(
      `load: browser builds cannot read local filesystem paths ('${raw}'). Use "load" without arguments to pick a local file, or pass an http(s) URL.`,
    );
  }
  const { text } = await fetchText(raw);
  const format = detectFormat(text, raw);
  const name = sourceNameFromUrl(raw);
  const state = ctx.state;
  const existing = new Set(state.objects.map((o) => o.id));
  const objectId = makeObjectId(name, existing);
  const parsed = await ctx.parseStructure({
    objectId,
    name,
    format,
    sourceText: text,
    sourceUrl: raw,
    sourceHash: hashText(text),
  });
  state.objects.push(parsed.object);
  state.objectVisible.set(parsed.object.id, true);
  // Part of the same transaction as the load: one undo step covers both.
  applyDefaultCartoon(state, parsed.object);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Loaded ${describeLoaded(parsed.object, parsed.object.name)}`,
    warnings: parsed.warnings.length ? parsed.warnings : undefined,
  };
};

export const pngHandler: CommandHandler = async (ctx, args) => {
  if (args.length > 1) throw new Error('Usage: png [filename]');
  const filename = args.length === 1 ? argText(args[0]) : undefined;
  if (args.length === 1 && !filename) throw new Error('Usage: png [filename]');
  await ctx.capturePng({ filename });
  return {
    status: 'ok',
    message: `Captured PNG${filename ? ` → ${filename}` : ''}.`,
  };
};

export const undoHandler: CommandHandler = (ctx) => {
  const done = ctx.undo();
  if (!done) return { status: 'noop', message: 'Nothing to undo.' };
  return { status: 'ok', message: 'Undid the last change.' };
};

export const redoHandler: CommandHandler = (ctx) => {
  const done = ctx.redo();
  if (!done) return { status: 'noop', message: 'Nothing to redo.' };
  return { status: 'ok', message: 'Redid the last undone change.' };
};

export function buildHelpMessage(
  specs: { name: string; usage: string; summary: string; compatibility: string; phase: string }[],
  argRaw?: string,
): string {
  if (argRaw !== undefined) {
    const name = argText(argRaw).toLowerCase();
    if (!name) throw new Error('Usage: help [command]');
    const spec = specs.find((s) => s.name === name);
    if (!spec) {
      throw new Error(`Unknown command '${name}'. Run "help" for the command list.`);
    }
    return `${spec.usage} — ${spec.summary} [${spec.compatibility}${spec.compatibility === 'unsupported' ? ', not available' : ''}]`;
  }
  const groups = new Map<string, string[]>();
  for (const spec of specs) {
    const key =
      spec.phase === 'p0'
        ? 'P0'
        : spec.phase === 'extension'
          ? 'Extensions'
          : spec.compatibility === 'unsupported'
            ? 'P1 (unsupported)'
            : 'P1';
    const arr = groups.get(key) ?? [];
    arr.push(spec.usage);
    groups.set(key, arr);
  }
  const lines: string[] = ['MolStudio commands:'];
  for (const key of ['P0', 'Extensions', 'P1', 'P1 (unsupported)']) {
    const list = groups.get(key);
    if (!list || !list.length) continue;
    lines.push('', `[${key}]`);
    for (const usage of list) lines.push(`  ${usage}`);
  }
  lines.push('', 'Use "help <command>" for details. Type commands in the PyMOL> prompt at the bottom.');
  return lines.join('\n');
}

export type { CommandRunResult };

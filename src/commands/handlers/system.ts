import { ensureMask, makeObjectId, type DomainObject, type DomainState } from '../../domain/state';
import { hashText } from '../../domain/hash';
import { parsePngCommandArgs } from '../../domain/pngOptions';
import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import { argText } from '../helpers';

export function detectFormat(text: string, hint?: string): 'pdb' | 'mmcif' {
  const head = text.slice(0, 4000);
  if (/^\s*data_/m.test(head) || /_atom_site\./.test(head)) return 'mmcif';
  if (/^(?:ATOM  |HETATM|HEADER|TITLE |REMARK|MODEL )/m.test(head)) return 'pdb';
  const h = (hint ?? '').toLowerCase();
  if (/\.(cif|mmcif)$/.test(h)) return 'mmcif';
  if (/\.(pdb|ent)$/.test(h)) return 'pdb';
  return 'pdb';
}

function describeLoaded(object: {
  atoms: unknown[];
  residueCount: number;
  chains: string[];
}, name: string): string {
  return `${name}: ${object.atoms.length} atoms in ${object.residueCount} residues (${object.chains.length} chain${object.chains.length === 1 ? '' : 's'}).`;
}

const FETCH_TIMEOUT_MS = 30_000;
const FETCH_MAX_BYTES = 50 * 1024 * 1024; // 50 MB guard against runaway downloads

async function fetchText(url: string, signal?: AbortSignal): Promise<{ text: string; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'follow', signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error(`Network request to ${url} timed out after ${FETCH_TIMEOUT_MS / 1000}s.`);
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Network request to ${url} failed: ${reason}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url} (HTTP ${response.status} ${response.statusText || 'error'}).`);
  }
  const contentLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > FETCH_MAX_BYTES) {
    throw new Error(`Downloaded file from ${url} exceeds the 50 MB size limit.`);
  }
  const text = await response.text();
  if (text.length > FETCH_MAX_BYTES) {
    throw new Error(`Downloaded file from ${url} exceeds the 50 MB size limit.`);
  }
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
 * Default representations for a structure that was just ingested, matching
 * PyMOL's `auto_show_classified` / `preset.classified` (`SelectorClassifyAtoms`):
 * - polymer atoms get `cartoon`;
 * - organic small molecules (`isOrganic`) get `sticks`;
 * - water/solvent (`isSolvent`) and inorganic/metal ions get `spheres` (vdW balls);
 * - PyMOL `Selector.cpp` `obj->NAtom < 50` rule: when the whole object has fewer
 *   than 50 atoms, polymer atoms also get `sticks` so single-residue peptides or
 *   tiny fragments do not disappear into a barely visible cartoon.
 *
 * Every ingest path that adds a *new* object calls this while the object is
 * still inside the transaction that adds it, so:
 * - the default masks belong to the load's own undo step (one undo removes both
 *   the object and its default representations);
 * - nothing re-applies them later, so `hide everything` and any explicit
 *   `show`/`hide` keep behaving exactly as before, and reopening a saved project
 *   never re-appends default masks;
 * - only the new object's mask record is touched, so other objects are never
 *   modified.
 *
 * It never throws and is a true no-op when none of the object's atoms match.
 * Returns the number of newly assigned representation memberships.
 */
export function applyDefaultRepresentations(state: DomainState, object: DomainObject): number {
  const cartoonKeys: string[] = [];
  const stickKeys: string[] = [];
  const sphereKeys: string[] = [];
  const smallObject = object.atoms.length < 50;
  for (const atom of object.atoms) {
    if (!object.byKey.has(atom.key)) continue;
    if (atom.isPolymer) {
      cartoonKeys.push(atom.key);
      if (smallObject) stickKeys.push(atom.key);
    } else if (atom.isOrganic) {
      stickKeys.push(atom.key);
    } else {
      sphereKeys.push(atom.key);
    }
  }
  if (cartoonKeys.length === 0 && stickKeys.length === 0 && sphereKeys.length === 0) return 0;
  const record = ensureMask(state, object.id);
  let added = 0;
  for (const key of cartoonKeys) {
    if (record.cartoon.has(key)) continue;
    record.cartoon.add(key);
    added += 1;
  }
  for (const key of stickKeys) {
    if (record.sticks.has(key)) continue;
    record.sticks.add(key);
    added += 1;
  }
  for (const key of sphereKeys) {
    if (record.spheres.has(key)) continue;
    record.spheres.add(key);
    added += 1;
  }
  return added;
}

function parseFetchType(args: Parameters<CommandHandler>[1]): 'cif' | 'pdb' | undefined {
  for (let i = 1; i < args.length; i++) {
    const token = argText(args[i]).trim();
    const match = /^type\s*=\s*(cif|mmcif|pdb)$/i.exec(token);
    if (match) return match[1]!.toLowerCase() === 'pdb' ? 'pdb' : 'cif';
    if (/^(cif|mmcif|pdb)$/i.test(token)) return token.toLowerCase() === 'pdb' ? 'pdb' : 'cif';
    throw new Error(`fetch: unsupported option '${token}' (expected type=cif or type=pdb).`);
  }
  return undefined;
}

export const fetchHandler: CommandHandler = async (ctx, args) => {
  if (args.length < 1 || args.length > 2) throw new Error('Usage: fetch <pdbId|AF-uniprot|url>[, type=cif|pdb]');
  const raw = argText(args[0]);
  if (!raw) throw new Error('Usage: fetch <pdbId|AF-uniprot|url>[, type=cif|pdb]');
  const requestedType = parseFetchType(args);
  let url: string;
  let fallbackUrl: string | undefined;
  let name: string;
  if (/^https?:\/\//i.test(raw)) {
    url = raw;
    name = sourceNameFromUrl(raw);
  } else if (/^AF-[A-Za-z0-9]+$/i.test(raw)) {
    const id = raw.toUpperCase();
    const ext = requestedType === 'pdb' ? 'pdb' : 'cif';
    name = id.toLowerCase();
    url = `https://alphafold.ebi.ac.uk/files/${id}-F1-model_v4.${ext}`;
  } else {
    if (!/^[A-Za-z0-9]{4}$/.test(raw)) {
      throw new Error(
        `fetch: '${raw}' is neither a 4-character PDB ID, an AlphaFold ID (AF-...), nor an http(s) URL.`,
      );
    }
    name = raw.toLowerCase();
    const upper = raw.toUpperCase();
    if (requestedType === 'pdb') {
      url = `https://files.rcsb.org/download/${upper}.pdb`;
    } else {
      // Default to mmCIF so large structures (>99,999 atoms / >62 chains) succeed;
      // fall back to PDB only when no explicit type=cif was requested.
      url = `https://files.rcsb.org/download/${upper}.cif`;
      if (!requestedType) fallbackUrl = `https://files.rcsb.org/download/${upper}.pdb`;
    }
  }
  let fetched: { text: string; contentType: string };
  try {
    fetched = await fetchText(url);
  } catch (err) {
    if (!fallbackUrl) throw err;
    url = fallbackUrl;
    fetched = await fetchText(url);
  }
  const { text, contentType } = fetched;
  const format = detectFormat(text, url);
  if (contentType.includes('text/html') && !/^\s*data_/m.test(text.slice(0, 4000))) {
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
  applyDefaultRepresentations(state, parsed.object);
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
  applyDefaultRepresentations(state, parsed.object);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Loaded ${describeLoaded(parsed.object, parsed.object.name)}`,
    warnings: parsed.warnings.length ? parsed.warnings : undefined,
  };
};

export const pngHandler: CommandHandler = async (ctx, args) => {
  const parsed = parsePngCommandArgs(args);
  await ctx.capturePng({
    ...(parsed.filename !== undefined ? { filename: parsed.filename } : {}),
    ...(parsed.width !== undefined ? { width: parsed.width } : {}),
    ...(parsed.height !== undefined ? { height: parsed.height } : {}),
    ...(parsed.dpi !== undefined ? { dpi: parsed.dpi } : {}),
  });
  const dims =
    parsed.width !== undefined || parsed.height !== undefined
      ? ` (${parsed.width ?? 'auto'}×${parsed.height ?? 'auto'} px${parsed.dpi !== undefined ? `, ${parsed.dpi} dpi` : ''})`
      : parsed.dpi !== undefined
        ? ` (${parsed.dpi} dpi)`
        : '';
  return {
    status: 'ok',
    message: `Captured PNG${parsed.filename ? ` → ${parsed.filename}` : ''}${dims}.`,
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

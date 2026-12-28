import type { CommandEventLogEntry } from '../domain/types';
import { splitScriptLines, stripComment } from '../commands/lexer';
import { parseCommandLine } from '../commands/parser';

/**
 * Whitelisted commands accepted by PML import. Import never performs file
 * system or network I/O and never evaluates Python. Structure loading and
 * screenshots stay interactive/browser-only; scripts that need them must be
 * run through the normal console, not through an imported `.pml` file.
 */
export const PML_IMPORT_COMMANDS = new Set([
  'select',
  'deselect',
  'count_atoms',
  'show',
  'show_as',
  'as',
  'hide',
  'color',
  'color_deep',
  'set_object_color',
  'set_color',
  'zoom',
  'center',
  'orient',
  'turn',
  'move',
  'reset',
  'bg',
  'bg_color',
  'style',
  'enable',
  'disable',
  'delete',
  'remove',
  'create',
  'extract',
  'copy',
  'set_name',
  'h_add',
  'label',
  'distance',
  'angle',
  'dihedral',
  'pocket',
  'interactions',
  'clashes',
  'get_area',
  'set',
  'unset',
  'clip',
  'scene',
  'superpose',
  'align',
]);

/** Commands recorded in the Script panel that the PML export cannot replay. */
export const PML_NON_REPLAYABLE = new Set([
  'load',
  'fetch',
  'png',
  'help',
  'undo',
  'redo',
  'save',
  'view',
  'super',
  'cealign',
]);

/** Whitelisted commands that are MolStudio extensions, not valid PyMOL syntax. */
export const PML_EXTENSION_COMMANDS = new Set([
  'deselect',
  'pocket',
  'interactions',
  'style',
  'superpose',
]);

const FORBIDDEN_DIRECTIVES = new Set([
  'python',
  'python_script',
  'python_end',
  'pymol',
  'run',
  'system',
  'cd',
  'pwd',
  'fork',
  'spawn',
  'exec',
  'eval',
  'import',
  'os',
]);

export interface PmlValidationIssue {
  line: number;
  column: number;
  command: string;
  message: string;
}

function commandNameOf(statement: string): string {
  const match = stripComment(statement).trim().match(/^([A-Za-z_@][\w.]*)/);
  return match ? match[1].toLowerCase() : '';
}

/**
 * Preflight validation for PML import. The whole file is rejected before any
 * command runs when it contains forbidden directives (Python, nested scripts,
 * shell/system access) or commands outside the whitelist.
 */
export function validatePmlImport(text: string): PmlValidationIssue[] {
  const issues: PmlValidationIssue[] = [];
  for (const statement of splitScriptLines(text)) {
    const trimmed = stripComment(statement.line).trim();
    if (!trimmed) continue;
    const name = commandNameOf(trimmed);
    if (!name) {
      issues.push({
        line: statement.lineNumber,
        column: statement.column,
        command: trimmed,
        message: 'PML import only accepts whitelisted commands; this statement is not a command.',
      });
      continue;
    }
    const directive = name.split('.')[0];
    if (name.startsWith('@') || FORBIDDEN_DIRECTIVES.has(name) || FORBIDDEN_DIRECTIVES.has(directive)) {
      issues.push({
        line: statement.lineNumber,
        column: statement.column,
        command: name,
        message: `PML import rejected: '${name}' is not allowed (arbitrary Python, nested scripts, file system and network access are disabled).`,
      });
      continue;
    }
    if (!PML_IMPORT_COMMANDS.has(name)) {
      issues.push({
        line: statement.lineNumber,
        column: statement.column,
        command: name,
        message: `PML import rejected: command '${name}' is not in the import whitelist.`,
      });
      continue;
    }
    // Whitelisted command: verify its arguments parse so unterminated quotes or
    // unbalanced brackets are reported per line/column before anything runs.
    try {
      parseCommandLine(statement.line);
    } catch (error) {
      const errorPosition = (error as { position?: unknown }).position;
      issues.push({
        line: statement.lineNumber,
        column: statement.column + (typeof errorPosition === 'number' ? errorPosition : 0),
        command: name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return issues;
}

function describeEntry(entry: CommandEventLogEntry): string {
  const compat = entry.compatibility;
  const message = entry.message.replace(/\s+/g, ' ').trim();
  const tail = message ? ` — ${message.slice(0, 140)}` : '';
  return `# [${compat}] ${entry.command}${tail}`;
}

/**
 * Build a `.pml` document from the session Script lines and event log. The
 * replayable subset is a MolStudio superset of PyMOL: MolStudio extension
 * commands (pocket, superpose, ...) are kept executable for MolStudio replay
 * but are listed in the header so the file never pretends to be pure PyMOL.
 * Lines that cannot be replayed safely (file/network I/O, undo, unsupported
 * commands) and non-exact events are emitted as comments.
 */
export function buildPmlDocument(lines: string[], events: CommandEventLogEntry[]): string {
  const out: string[] = [];
  out.push('# MolStudio P1 PML export — replayable in MolStudio (PyMOL-compatible subset + MolStudio extensions)');
  out.push('# File/network I/O and unsupported commands are emitted as comments.');
  const extensionsUsed = new Set<string>();
  for (const raw of lines) {
    const name = commandNameOf(raw);
    if (PML_EXTENSION_COMMANDS.has(name)) extensionsUsed.add(name);
  }
  if (extensionsUsed.size > 0) {
    out.push(`# MolStudio extension commands in this file (NOT valid PyMOL): ${[...extensionsUsed].sort().join(', ')}`);
  }
  out.push('');
  const omitted: string[] = [];
  for (const raw of lines) {
    const name = commandNameOf(raw);
    if (name && PML_IMPORT_COMMANDS.has(name)) {
      out.push(raw);
    } else {
      omitted.push(raw);
    }
  }
  if (omitted.length > 0) {
    out.push('');
    out.push('# --- Omitted operations (not part of the replayable PML subset) ---');
    for (const line of omitted) out.push(`# ${line}`);
  }
  const notable = events.filter(
    (entry) => entry.compatibility !== 'exact' || !PML_IMPORT_COMMANDS.has(entry.command),
  );
  if (notable.length > 0) {
    out.push('');
    out.push('# --- Extension / approximate events (not exact PyMOL equivalents; see JSON event log) ---');
    for (const entry of notable) out.push(describeEntry(entry));
  }
  return `${out.join('\n')}\n`;
}

export function buildEventLogJson(events: CommandEventLogEntry[]): string {
  return `${JSON.stringify({ format: 'molstudio-event-log', version: 1, events }, null, 2)}\n`;
}

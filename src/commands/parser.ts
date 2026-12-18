import { CommandLexError, splitArgs, stripComment } from './lexer';

export class CommandParseError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(message);
    this.name = 'CommandParseError';
    this.position = position;
  }
}

export interface ParsedCommand {
  /** Canonical lower-case command name. */
  name: string;
  /** Raw argument strings split at top-level commas (quotes/brackets preserved). */
  args: string[];
  /** Raw argument text after the command name. */
  rest: string;
}

const COMMAND_NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

export function parseCommandLine(line: string): ParsedCommand | null {
  const cleaned = stripComment(line).trim();
  if (!cleaned) return null;
  const m = COMMAND_NAME.exec(cleaned);
  if (!m) {
    throw new CommandParseError(`Invalid command syntax: expected a command name, got '${cleaned.slice(0, 24)}'`, 0);
  }
  const name = m[0].toLowerCase();
  const after = cleaned.slice(m[0].length);
  if (after.length > 0 && !/^\s/.test(after)) {
    throw new CommandParseError(`Invalid command syntax near '${cleaned.slice(0, m[0].length + 12)}'`, m[0].length);
  }
  const rest = after.trim();
  let args: string[] = [];
  if (rest) {
    try {
      args = splitArgs(rest);
    } catch (error) {
      if (error instanceof CommandLexError) {
        const restStart = cleaned.length - rest.length;
        throw new CommandParseError(error.message, restStart + error.position);
      }
      throw error;
    }
  }
  return { name, args, rest };
}

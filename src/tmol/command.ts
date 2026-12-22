/**
 * Command lines for the TMol actions.
 *
 * The panel and the radial wheel both go through the command layer; building
 * the line in one place keeps the two surfaces from drifting apart.
 */

import { quoteWord } from '@/commands/lexer';
import type {
  TmolActionId,
  TmolOutputFormat,
  TmolSettings,
  TmolSubstitution,
} from './types';

export interface TmolCommandLineInput {
  action: TmolActionId;
  objectName: string;
  settings?: TmolSettings;
  /** Artifact format; omit it to let the job follow the input format. */
  outputFormat?: TmolOutputFormat | null;
  substitutions?: TmolSubstitution[];
}

/** `tmol <action>, <object>[, key=value …]` with only the settings that apply. */
export function tmolCommandLine(input: TmolCommandLineInput): string {
  const parts = [`tmol ${input.action}`, quoteWord(input.objectName)];
  const settings = input.settings ?? {};
  if (settings.seed !== undefined) parts.push(`seed=${settings.seed}`);
  if (input.action === 'minimize') {
    if (settings.space !== undefined) parts.push(`space=${settings.space}`);
    if (settings.max_iterations !== undefined) parts.push(`iterations=${settings.max_iterations}`);
  }
  if (input.action === 'relax') {
    if (settings.max_iterations !== undefined) parts.push(`iterations=${settings.max_iterations}`);
    if (settings.num_repeats !== undefined) parts.push(`repeats=${settings.num_repeats}`);
  }
  if (input.action === 'mutate') {
    if (settings.shell_angstrom !== undefined) parts.push(`shell=${settings.shell_angstrom}`);
    if (input.substitutions && input.substitutions.length > 0) {
      const list = input.substitutions
        .map((entry) => `${entry.chain}:${entry.resi}:${entry.to}`)
        .join(',');
      parts.push(`mutations=[${list}]`);
    }
  }
  if (input.outputFormat) parts.push(`format=${input.outputFormat}`);
  return parts.join(', ');
}

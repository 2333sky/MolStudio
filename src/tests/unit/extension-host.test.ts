import { expect, it } from 'vitest';
import { ExtensionHost } from '../../app/extensionHost';

it('isolates registrations, activates once and disposes in reverse order', () => {
  const trace: string[] = [];
  const extension = (id: string) => ({
    id,
    activate() {
      trace.push(id);
      return () => { trace.push('-' + id); };
    },
  });
  const a = new ExtensionHost();
  const b = new ExtensionHost();
  a.enable(extension('score'));
  a.enable(extension('score'));
  a.enable(extension('chart'));
  b.enable(extension('score'));
  a.dispose();
  a.dispose();
  expect(trace).toEqual(['score', 'chart', 'score', '-chart', '-score']);
  b.dispose();
  expect(trace.at(-1)).toBe('-score');
});

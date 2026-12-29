import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudioSession } from '@/stores/session';
import type { ViewerPort } from '@/engine/types';
import { clipCommandLine, clippingEquals, normalizeClipping } from '@/domain/clipping';
import type { ClippingSettings } from '@/domain/types';

function makeFakeViewer(overrides: Record<string, unknown> = {}) {
  const target: Record<string, unknown> = {
    mount: vi.fn(async () => {}),
    unmount: vi.fn(async () => {}),
    project: vi.fn(),
    previewClipping: vi.fn(async () => ({ ok: true, committed: false })),
    commitClippingNow: vi.fn(async () => ({ ok: true, committed: true })),
    cancelClippingPreview: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
  return {
    viewer: new Proxy(target, {
      get(obj, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in obj) return obj[prop];
        if (prop === 'then') return undefined;
        return () => undefined;
      },
    }) as unknown as ViewerPort,
    target,
  };
}

const clip6 = (near: number, far: number): ClippingSettings =>
  normalizeClipping({ enabled: true, mode: 'slab', near, far, nearActive: true, farActive: true });

async function settleViewer(session: StudioSession): Promise<void> {
  await (session as unknown as { requestViewerSync(): Promise<void> }).requestViewerSync();
}

describe('StudioSession clip preview vs single-entry commit and undo', () => {
  let session: StudioSession | undefined;
  afterEach(() => {
    session?.unmountViewer();
    session = undefined;
  });

  it('previewClipping never mutates domain/history; one setClipping commit + one undo restores original', async () => {
    const fake = makeFakeViewer();
    session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.executeCommand('clip slab, 6, 12');
    await settleViewer(session);

    const beforeClip = { ...session.getView().clipping };
    const clipEventsBefore = session.getView().events.filter((e) => e.command === 'clip').length;
    (fake.target.previewClipping as any).mockClear();
    (fake.target.commitClippingNow as any).mockClear();

    for (const near of [6.5, 7.5, 8.5, 10, 11.5]) {
      await session.previewClipping!(clip6(near, 12));
      expect(session.getView().clipping).toEqual(beforeClip);
    }
    expect(fake.target.previewClipping).toHaveBeenCalledTimes(5);
    expect(fake.target.commitClippingNow).not.toHaveBeenCalled();
    expect(session.getView().events.filter((e) => e.command === 'clip')).toHaveLength(clipEventsBefore);

    await session.setClipping(clip6(11.5, 12));
    await settleViewer(session);
    expect(session.getView().clipping.near).toBeCloseTo(11.5, 5);
    expect(session.getView().clipping.far).toBe(12);
    expect(session.getView().events.filter((e) => e.command === 'clip')).toHaveLength(clipEventsBefore + 1);
    expect(fake.target.commitClippingNow).toHaveBeenCalledWith(normalizeClipping(clip6(11.5, 12)));

    // Exactly ONE undo restores exact pre-drag near/far and active flags.
    await session.undo();
    expect(clippingEquals(session.getView().clipping, beforeClip)).toBe(true);
    expect(session.getView().clipping).toEqual(beforeClip);
    await settleViewer(session);
  });

  it('command legality: negative values rejected, slab near>far rejected, planes near>far allowed', async () => {
    session = new StudioSession();
    const before = session.getView().clipping;

    for (const cmd of ['clip near, -5', 'clip far, -2', 'clip slab, -1, 10', 'clip slab, 1, -2', 'clip planes, -2, 5']) {
      const res = await session.executeCommand(cmd);
      expect(res.status).toBe('error');
      expect(session.getView().clipping).toEqual(before);
    }

    const slabCrossed = await session.executeCommand('clip slab, 20, 6');
    expect(slabCrossed.status).toBe('error');
    expect(session.getView().clipping).toEqual(before);

    const planesCrossed = await session.executeCommand('clip planes, 20, 6');
    expect(planesCrossed.status).toBe('ok');
    expect(session.getView().clipping.near).toBe(20);
    expect(session.getView().clipping.far).toBe(6);
    expect(clipCommandLine(session.getView().clipping)).toBe('clip planes, 20, 6');
    await session.setClipping(clip6(20, 6));
    await session.undo();
  });
});

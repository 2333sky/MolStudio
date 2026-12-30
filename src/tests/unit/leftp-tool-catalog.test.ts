import { describe, expect, it, vi } from 'vitest';
import {
  MORE_AVAILABLE_GROUPS,
  MORE_ROADMAP_GROUP,
  PLANNED_TOOLS,
  RAIL_TOOLS,
} from '@/app/toolCatalog';
import { buildActionFindModifyNodes } from '@/components/object-panel/actionMenuTree';
import type { ColorMenuNode } from '@/components/common/colorMenuTree';

function assertUniqueLabelsPerLevel(nodes: ColorMenuNode[]) {
  const labels = nodes.filter((n) => n.type !== 'separator').map((n) => n.label);
  expect(new Set(labels).size).toBe(labels.length);
  for (const node of nodes) {
    if (node.type === 'submenu' && node.children) assertUniqueLabelsPerLevel(node.children);
  }
}

describe('toolCatalog terse copy and group contracts', () => {
  it('keeps rail and planned hints <= 32 chars and descriptions <= 64 chars', () => {
    for (const tool of [...RAIL_TOOLS, ...PLANNED_TOOLS]) {
      expect(tool.hint.length).toBeGreaterThan(0);
      expect(tool.hint.length, `${tool.id} hint`).toBeLessThanOrEqual(32);
      expect(tool.description.length, `${tool.id} description`).toBeLessThanOrEqual(64);
      expect(tool.label.length).toBeGreaterThan(0);
    }
  });

  it('preserves More group titles and roadmap grouping', () => {
    expect(MORE_AVAILABLE_GROUPS.map((g) => g.title)).toEqual([
      'Selection',
      'Analysis',
      'View',
      'Workflows',
    ]);
    expect(MORE_ROADMAP_GROUP.title).toBe('Roadmap');
    expect(MORE_AVAILABLE_GROUPS.every((g) => g.items.length > 0)).toBe(true);
  });
});

describe('actionMenuTree Find and Modify cascade contracts', () => {
  it('preserves menu ids, PyMOL commands, unique labels per level, and cutoff chips', () => {
    const runCommand = vi.fn();
    const nodes = buildActionFindModifyNodes({
      expression: '1hsg',
      selectionTargetName: null,
      isObject: true,
      hasLigand: true,
      runCommand,
    });

    expect(nodes.map((n) => (n.type === 'separator' ? null : n.id))).toEqual([
      'action-find',
      'action-modify',
    ]);
    assertUniqueLabelsPerLevel(nodes);

    const findNode = nodes[0];
    const modifyNode = nodes[1];
    if (findNode.type !== 'submenu' || modifyNode.type !== 'submenu') {
      throw new Error('Expected Find and Modify submenus');
    }
    expect(findNode.children[0]).toMatchObject({ type: 'submenu', id: 'find-polar-contacts' });
    expect(modifyNode.children[0]).toMatchObject({ type: 'submenu' });

    const firstPolar = findNode.children[0];
    if (firstPolar.type !== 'submenu') throw new Error('Expected polar submenu');
    const firstAction = firstPolar.children[0];
    if (firstAction.type !== 'action') throw new Error('Expected action');
    firstAction.run();
    expect(runCommand).toHaveBeenLastCalledWith('interactions (1hsg) and organic, 3.5');
    expect(firstAction.hint).toBe('3.5 Å');

    const findById = (list: ColorMenuNode[], id: string): ColorMenuNode | undefined => {
      for (const item of list) {
        if (item.type !== 'separator' && item.id === id) return item;
        if (item.type === 'submenu') {
          const hit = findById(item.children, id);
          if (hit) return hit;
        }
      }
      return undefined;
    };

    const around5 = findById(nodes, 'modify-around-res-5');
    if (!around5 || around5.type !== 'action') throw new Error('Missing modify-around-res-5');
    around5.run();
    expect(runCommand).toHaveBeenLastCalledWith('select byres ((1hsg) around 5)');

    const clashes = findById(nodes, 'find-clashes');
    if (!clashes || clashes.type !== 'action') throw new Error('Missing find-clashes');
    expect(clashes.hint).toBe('≤ 2.2 Å');
    expect(clashes.hint!.length).toBeLessThanOrEqual(12);

    const complement = findById(nodes, 'modify-complement');
    expect(complement && complement.type !== 'separator' ? complement.label : undefined).toBe(
      'Invert selection',
    );
  });
});

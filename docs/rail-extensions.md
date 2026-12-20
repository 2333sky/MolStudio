# 左工具轨扩展契约（Rail Extensions）

> 代码：`src/app/railExtensions.ts`　测试：`src/tests/unit/rail-extensions.test.ts`

外部算法工具（Tmol、结构对齐、性质预测等）向左侧工具轨贡献 **一个按钮**，并可选贡献 **一个面板** 或 **一条 PyMOL 风格命令**。本文件描述这条契约。

## 1. 目标与边界

- **做**：类型化的注册表、稳定的分组与排序、重复 id 保护、订阅（供 React 重渲染）、面板的懒加载与错误隔离。
- **不做**（刻意保持小）：不远程加载、不沙箱、不动态发现、不新增依赖。工具就是随包编译的普通 TypeScript，或它自己 `import()` 出来的 chunk。
- **无导入期副作用**：`import '@/app/railExtensions'` 不会注册任何东西；只有显式调用 `registerRailExtension()` 才会出现条目。

## 2. 契约类型

```ts
export const RAIL_GROUP_ORDER = ['select', 'analyze', 'view', 'recipe', 'extend'] as const;
export type BuiltinRailGroup = (typeof RAIL_GROUP_ORDER)[number];
export type RailGroupId = BuiltinRailGroup | (string & {}); // 内置组或自定义组 id
export const DEFAULT_RAIL_ORDER = 100;

export interface RailPanelProps {
  readonly extension: RailExtension;
  readonly onClose: () => void; // 由宿主接到 studioApi.openToolPanel(null)
}

export type RailPanelComponent = ComponentType<RailPanelProps>;
export type RailPanelLoader = () => Promise<{ default: RailPanelComponent }>;
export type RailPanel = RailPanelComponent | LazyExoticComponent<RailPanelComponent>;

export interface RailExtension {
  readonly id: string;        // 唯一、稳定、kebab-case；同时是 data-rail-tool
  readonly label: string;
  readonly hint: string;      // 轨道 tooltip 里的一行短说明
  readonly icon: LucideIcon;  // 必须是 lucide-react 组件
  readonly group: RailGroupId;
  readonly order?: number;    // 组内升序，缺省 DEFAULT_RAIL_ORDER
  readonly panel?: RailPanel; // 有面板则点击打开面板
  readonly command?: string;  // 无面板时点击执行的 PyMOL 风格命令行
  readonly keywords?: readonly string[];
  readonly badge?: string;    // 按钮角标，如 'EXT' / 'BETA'
}
```

## 3. API

| 导出 | 作用 |
| --- | --- |
| `registerRailExtension(ext)` | 注册一条扩展，返回 disposer（`() => void`）。**先注册者胜**：重复 id 只告警不抛错。 |
| `unregisterRailExtension(id)` | 按 id 卸载，返回是否真的删掉了条目。 |
| `getRailExtensions()` | 只读、冻结、**引用稳定**的快照（未变更时返回同一数组，可直接作 `useMemo` 依赖）。 |
| `getRailExtensionGroups()` | 同上，但已按轨道顺序分好组：`{ id, extensions }[]`。 |
| `getRailExtension(id)` / `hasRailExtension(id)` | 单条查询。 |
| `subscribeRailExtensions(listener)` | 变更订阅，返回退订函数。 |
| `useRailExtensions()` / `useRailExtensionGroups()` | `useSyncExternalStore` 封装，工具后注册时自动重渲染。 |
| `lazyRailPanel(loader)` | `React.lazy` 包装：重型算法 UI 走独立 chunk。 |
| `resolveRailPanel(ext)` | 返回可渲染的面板组件；纯命令型工具返回 `null`。 |
| `RailExtensionPanel` | 带 Suspense + 错误边界的渲染入口。 |
| `resetRailExtensions()` | 清空注册表（仅测试 / HMR 用）。 |

## 4. 注册一个外部工具

工具在自己的模块里显式注册，应用只在一个地方 import 该模块（例如 `src/tools/extensions/index.ts` 汇总，或 `main.tsx`）：

```ts
// src/tools/extensions/tmolAlign/index.ts
import { AlignLeft } from 'lucide-react';
import { lazyRailPanel, registerRailExtension } from '@/app/railExtensions';

export const TMOL_ALIGN_ID = 'tmol-align';

export function registerTmolAlign(): () => void {
  return registerRailExtension({
    id: TMOL_ALIGN_ID,
    label: 'Tmol Align',
    hint: '用 Tmol 算法做结构对齐',
    icon: AlignLeft,
    group: 'analyze',
    order: 120,
    badge: 'EXT',
    keywords: ['tmol', 'align', 'rmsd'],
    panel: lazyRailPanel(() => import('./TmolAlignPanel')),
  });
}
```

纯命令型工具不需要面板：

```ts
registerRailExtension({
  id: 'tmol-score',
  label: 'Tmol Score',
  hint: '对当前选区跑 Tmol 打分',
  icon: Gauge,
  group: 'analyze',
  order: 121,
  badge: 'EXT',
  command: 'tmol score, (sele)',
});
```

## 5. 懒加载重型面板

`lazyRailPanel(() => import('./Heavy'))` 走 `React.lazy`：**注册、读取注册表、渲染轨道都不会触发加载**，只有面板第一次真正渲染时才请求 chunk。面板模块必须提供 `default` 导出：

```tsx
// src/tools/extensions/tmolAlign/TmolAlignPanel.tsx
import { useState } from 'react';
import { ToolPanel } from '@/components/panels/ToolPanel';
import type { RailPanelProps } from '@/app/railExtensions';
import type { ToolId } from '@/domain/types';

export default function TmolAlignPanel({ extension, onClose }: RailPanelProps) {
  const [busy, setBusy] = useState(false);
  return (
    <ToolPanel toolId={extension.id as ToolId} title={extension.label} icon={extension.icon}>
      <button type="button" disabled={busy} onClick={() => setBusy(true)}>
        Run Tmol
      </button>
      <button type="button" onClick={onClose}>Close</button>
    </ToolPanel>
  );
}
```

渲染一律走 `RailExtensionPanel`（含 Suspense 与错误边界，第三方面板崩了不会卸载整个工作台）：

```tsx
<RailExtensionPanel extension={ext} onClose={() => studioApi.openToolPanel(null)} />
```

## 6. 分组与排序

排序规则（确定性，与注册先后无关的分组优先级）：

1. **内置组**按 `select → analyze → view → recipe → extend` 排列；
2. **自定义组**排在内置组之后，组间按组 id 字母序；
3. 组内按 `order` 升序（缺省 `DEFAULT_RAIL_ORDER = 100`）；
4. `order` 相同则保持**注册顺序**——内置条目按轨道现有顺序注册即可原样保留布局。

排序后同组条目必然连续，`getRailExtensionGroups()` 直接给出 `{ id, extensions }[]`，轨道无需再做游程分组。

## 7. 重复 id、卸载与订阅

- 重复 id：**先注册者胜**，`console.warn` 一次并返回空 disposer；被拒绝的 disposer 永远不会删掉胜出的那条（防止迟到的清理误伤）。需要替换时先 `unregisterRailExtension(id)` 再注册。
- id 为空/纯空白：告警并忽略。
- 注册是**显式**的；工具模块若在模块顶层注册，HMR 下可用返回的 disposer 或 `resetRailExtensions()` 清理。
- 轨道必须通过 `useRailExtensions()` / `useRailExtensionGroups()` 读取，工具在运行期注册后才会重渲染。

## 8. 接线（轨道 / 面板宿主 / 目录）

本契约不改动任何现有组件。建议的接线形状：

**LeftToolRail.tsx** —— 在现有内置分组之后追加一个扩展分组（最小改动）：

```tsx
import { useRailExtensions, type RailExtension } from '@/app/railExtensions';

const extensions = useRailExtensions(); // 替换模块级静态 RAIL_GROUPS 的外层 map

function handleExtensionClick(extension: RailExtension) {
  if (toolPanel === extension.id) { studioApi.openToolPanel(null); return; }
  if (extension.panel) { studioApi.openToolPanel(extension.id as ToolId); return; }
  if (extension.command) void runCommandFromUi(extension.command);
}

// 渲染：内置 groups 之后
<div className="ms-rail__group" role="group" aria-label="extensions">
  {extensions.map((extension) => {
    const Icon = extension.icon;
    const active = toolPanel === extension.id;
    return (
      <button
        key={extension.id}
        type="button"
        className={classNames('ms-rail__btn', active && 'is-active')}
        aria-label={`${extension.label}: ${extension.hint}`}
        aria-pressed={active}
        aria-haspopup={extension.panel ? 'dialog' : undefined}
        data-rail-tool={extension.id}
        onClick={() => handleExtensionClick(extension)}
      >
        <Icon size={16} strokeWidth={1.5} />
        {extension.badge ? <span className="ms-rail__badge">{extension.badge}</span> : null}
      </button>
    );
  })}
</div>
```

**ToolPanelHost.tsx** —— 在 `switch` 的 `default:` 之前（或之后）加一条注册表兜底：

```tsx
const extension = getRailExtension(toolPanel);
if (extension?.panel) {
  content = <RailExtensionPanel extension={extension} onClose={() => studioApi.openToolPanel(null)} />;
}
```

**toolCatalog.ts** —— 内置条目**保持原样**（`pick` / `measure` / `sequence` / `more` 依赖 ToolId 专属激活逻辑与 `TOOL_OVERLAY_KIND`）。注册表是**追加式**的；只有在契约补上 `toolId` 与 overlay 语义后，才值得把 `interactions` / `superpose` / `clipping` / `lighting` / `scenes` / `recipes` 迁进去。

## 9. 风险与注意事项

- `state.toolPanel` 的类型是 `ToolId | null`（`src/domain/types.ts`）。`openToolPanel()` 运行期只赋值不校验（`src/stores/session.ts`），所以传入扩展 id 是安全的，但需要 `as ToolId` 断言，或把类型放宽成 `ToolId | (string & {})`。
- `ToolPanel` 用 `[data-rail-tool="${toolId}"]` 把焦点还给轨道按钮，因此轨道按钮必须写 `data-rail-tool={extension.id}`。
- `getRailExtensions()` 返回冻结数组：需要排序请先拷贝。
- 第三方面板可以直接 `import { studioApi }`，契约不做隔离；`RailExtensionPanel` 只保证渲染错误不扩散。

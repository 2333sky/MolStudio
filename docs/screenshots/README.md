# MolStudio UI 实拍与验证记录（feat/ui）

## Light UI（当前主题，16a66a7）

当前官方主题截图为以下 14 张 `light-*.png`（最终代码 `16a66a71a945ddd48e681690cac38a2770f4ae41`，真实 Chromium 1248 + 真实 Mol*，无 demo、无 mock，DPR 1；除 13/14 为 390×844 外均为 1440×900）。采集脚本为 `obs-molstudio/scripts/capture-light-baseline.mjs`；改前基线取自 `light-baseline/`（`21e619f`）同脚本同场景，量测与复核结论见 `obs-molstudio/reports/light-after-report.md` 与 `obs-molstudio/light-after/`。

| 场景 | 文件 | 视口 | 说明 |
| --- | --- | --- | --- |
| 空状态 | `light-01-empty-1440x900.png` | 1440×900 | 空状态与引导卡片 |
| 载入 1HSG（无表示） | `light-02-loaded-no-reps-1440x900.png` | 1440×900 | 载入结构后的无表示提示 |
| §13.1 脚本结果 | `light-03-section-13-1-1440x900.png` | 1440×900 | §13.1 脚本结果、cartoon + sticks 与选区 HUD |
| 3D 右键菜单 | `light-04-context-menu-1440x900.png` | 1440×900 | 配体右键菜单 |
| 命令面板 | `light-05-command-palette-1440x900.png` | 1440×900 | 命令面板 |
| Lighting 面板 | `light-06-lighting-panel-1440x900.png` | 1440×900 | 单一浅色主题；White/自定义 hex 与 Reset |
| Capture 对话框 | `light-07-capture-dialog-1440x900.png` | 1440×900 | Capture PNG（Current scene / White） |
| Pocket 结果 | `light-08-results-pocket-1440x900.png` | 1440×900 | Pocket 工具与 Results 抽屉 |
| Interactions 结果 | `light-09-results-interactions-1440x900.png` | 1440×900 | Ligand interactions 结果与单行 Results 头部 |
| Recipes 面板 | `light-10-recipes-panel-1440x900.png` | 1440×900 | Recipes 面板 |
| Measure | `light-11-measure-1440x900.png` | 1440×900 | 磁吸 CA 距离测量与 overlay |
| Console 抽屉 | `light-12-console-drawer-1440x900.png` | 1440×900 | Console 抽屉 |
| 390 空状态 | `light-13-empty-390x844.png` | 390×844 | 窄屏空状态 |
| 390 载入状态 | `light-14-loaded-390x844.png` | 390×844 | 窄屏载入状态 |

> 以下 MOL-04b 与 MOL-02/02b 章节为旧主题/demo 时期的历史记录，不再代表当前主题；其中提到的 `src/app/demoSeed.ts`、`DemoBackdrop.tsx`、`VITE_UI_DEMO=1`、`ms-demo-badge` 等路径已在后续版本移除。

## MOL-04b：改前 / 改后实拍与验证（历史）

### 证据边界

- **改前**取自干净 HEAD `0cc9fa2` 的只读副本（`git archive HEAD` 到 `/tmp/molstudio-before`，Vite 5184）；**改后**取自 `feat/ui` 工作树（Vite 5183）。两端都设 `VITE_UI_DEMO=1`，同一 `?ui=<scenario>` 加载同一份 mock seed；同数据、同视口、DPR 1。
- Playwright 无头 Chromium 1248（headless shell）真实渲染；1440×900（另 390×844 成对）。两端均以 `ignoreDefaultArgs: ['--hide-scrollbars']` 启动，截图可见真实 10px 滚动条（`body.clientWidth 292 / offsetWidth 302`）。
- `?ui=<scenario>` 是临时 mock seed，不是 Mol* 3D 渲染；这些图只验收布局、可读性、对比度与交互呈现，**不验收 3D 场景**。
- demo 路径删除后的默认状态另拍 `mol04b-after-app-default-1440x900.png`、`mol04b-after-app-default-390x844.png`（无 `?ui`、无 seed、无徽标）。

### 逐项变化（元素 → 属性 → 改前值 → 改后值）

1. **面板避让 HUD**：`.ms-app__stage:has(.ms-hud) .ms-tool-panel-host` `bottom: 10px` → `calc(var(--ms-hud-bottom) + var(--ms-hud-height) + 8px)`（= 58px）；`src/styles/tokens.css:129` 新增 `--ms-hud-height: 38px`；`src/components/panels/panels.css:652` 窄屏（≤700px）为 `calc(8px + 36px + 8px)`。1440×900：recipes 面板底 607→559、HUD 顶 567，重叠 149.8×38→0（间隙 8px）；more 面板底 812→764、HUD 顶 772，间隙 8px；390×844 more 重叠 204×36→0（间隙 8px）。
2. **面板内部滚动 + 底部注记**：`.ms-tool-panel__body`（`panels.css:72`）增加 `overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain`；滚动条复用 `src/styles/base.css:69-95` 的全局样式。`.ms-tool-panel__note`（`panels.css:91`）`position: static` → `sticky; bottom: -10px`、不透明底 `var(--ms-bg-2)`，并在 `panels.css:105` 加 14px 上沿渐隐。recipes 注记 rect y581.7–634.2（不可见）→ y495.5–558（在 body 内完整可见）；more 注记 y1786.9–1853.9（不可见）→ y686–763（完整可见）；滚动到底（recipes scrollTop 86、more 1101）最后一行与注记完整。
3. **低对比文本**：`.ms-overlay-row__kind`（`src/components/object-panel/ObjectPanel.css:373`）color `var(--ms-text-4)`(#586777)/font-size `8px` → `var(--ms-text-3)`(#748495)/`var(--ms-fs-2xs)`(10px)；`.ms-seq__empty`、`.ms-seq__markers-empty`（`src/components/sequence/SequenceBar.css:56,160`）color `--ms-text-4` → `--ms-text-3`。对 `#0d1219` 对比度 3.24:1 → 4.90:1；empty 场景的空序列/空 marker 提示同为 3.24→4.90。
4. **右键菜单副标题**：`.ms-context-menu__subtitle`（`src/components/viewport/Viewport.css:565`）`flex: 1; white-space: nowrap; text-overflow: ellipsis` → `order: 3; flex: 1 0 100%; white-space: normal; overflow-wrap: anywhere; line-height: 1.4`；`src/components/viewport/SceneContextMenu.tsx:104` 增加 `title={menu.subtitle}`。scrollWidth/clientWidth 127/81（截断为 `1hsg · chain B…`）→ 222/222，完整两行且 tooltip 可读原文。
5. **序列 marker**：`.ms-seq__marker`（`SequenceBar.css:166-171`）`max-width: 150px` → `260px`，保留超长省略与既有 `title` tooltip。Distance label scrollWidth/clientWidth 161/161 不再截断；4 个 marker 容器宽 439→484，无横向溢出。
6. **删除 demo 路径**：删除 `src/app/demoSeed.ts`、`src/app/env.ts`、`src/components/viewport/DemoBackdrop.tsx`；移除 `App.tsx`、`Viewport.tsx`、`CaptureDialog.tsx`、`main.tsx` 中的 `DEMO_MODE` / 动态 import / `data-demo` / 条件渲染；删除 `Viewport.css` 的 `.ms-demo-backdrop*`、`.ms-demo-badge` 与 `CaptureDialog.css` 的 `.ms-capture__demo`；`src/vite-env.d.ts` 仅保留 `/// <reference types="vite/client" />`。`src/` 与 `dist/` 检索 `VITE_UI_DEMO|demoSeed|DemoBackdrop|ms-demo|UI demo|app/env` 无命中。

### 截图索引（1440×900、DPR 1，改前/改后同数据）

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| `?ui=recipes` 初始 | `mol04b-before-recipes-1440x900.png` | `mol04b-after-recipes-1440x900.png` |
| `?ui=recipes` 滚到底 | `mol04b-before-recipes-scrolled-1440x900.png` | `mol04b-after-recipes-scrolled-1440x900.png` |
| `?ui=more` 初始 | `mol04b-before-more-1440x900.png` | `mol04b-after-more-1440x900.png` |
| `?ui=more` 滚到底 | `mol04b-before-more-scrolled-1440x900.png` | `mol04b-after-more-scrolled-1440x900.png` |
| `?ui=context` 右键菜单 | `mol04b-before-context-1440x900.png` | `mol04b-after-context-1440x900.png` |
| `?ui=overview`（HUD + markers） | `mol04b-before-overview-1440x900.png` | `mol04b-after-overview-1440x900.png` |
| `?ui=empty`（空序列提示对比度） | `mol04b-before-empty-1440x900.png` | `mol04b-after-empty-1440x900.png` |
| `?ui=more` 390×844 | `mol04b-before-more-390x844.png` | `mol04b-after-more-390x844.png` |

删除 demo 后的默认 app（仅改后，不带 seed）：`mol04b-after-app-default-1440x900.png`、`mol04b-after-app-default-390x844.png`。

### 实测量测（Playwright 探针，/tmp 下一次性脚本）

- 1440×900 各场景 `errors: []`、`documentElement` 无横向/纵向溢出。
- 36 组组合（视口 1440×900 / 1024×768 / 768×900 / 390×844 × 场景 recipes、more、context、pocket、interactions、pick、lighting、overview、empty）：0 失败；面板均在视口内、HUD 存在时面板与 HUD 间隙 ≥8px、sticky 注记完整可见、`.ms-tool-panel__body` 无横向溢出、右键菜单在视口内、副标题与 marker 无截断、0 页面错误。
- 删除 demo 后探针（1440×900 与 390×844，无 `?ui`）：`.ms-demo-badge` / `.ms-demo-backdrop` / `data-demo` / `data-ui-scenario` 均为空，`errors: []`，无 overflow。

### 构建

```
$ npm run typecheck    # tsc --noEmit，通过
$ npm run build
✓ 1628 modules transformed.
dist/index.html                   0.42 kB │ gzip:  0.28 kB
dist/assets/index-DcfqvmaE.css   73.92 kB │ gzip: 12.13 kB
dist/assets/index-DinvEURa.js   301.77 kB │ gzip: 87.87 kB
✓ built in 2.63s
```

### 已知局限

- 成对的改前/改后截图仍需临时 mock seed 才能打开 Recipes/More 面板并显示 HUD；真实默认 app 在删除 demo 后只有等待引擎的空状态，已单独拍摄。
- 面板底部注记是滚动容器内的 sticky 底栏；滚动中途边界行会落在 14px 渐隐带内，但任意行滚动到位后完整可见，末行与注记在滚动到底时完整可见。
- 3D 视口仍等待 Mol* 引擎接入，本页截图不代表 3D 渲染验收。

---

## 历史基线：MOL-02 / MOL-02b（demo 路径删除前的记录）

## 先说明证据的边界

- 这些截图是在 **mock store + `VITE_UI_DEMO=1`** 下，用 Playwright 无头 Chromium 1248（headless shell）真实渲染 `http://127.0.0.1:5173/?ui=<scenario>` 得到的，视口 1440×900、DPR 1。
- 父级 `MolStudio` 目前只有 mock store（`src/stores/studioStore.ts`），没有已接入的 Mol* 引擎（仓库中尚无 `src/engine/`）。因此视口中的丝带/配体图形是 `src/components/viewport/DemoBackdrop.tsx` 的**静态装饰占位**，不是分子渲染结果；页面右上角始终显示 `UI DEMO · MOCK STORE` 徽标。这些截图验收的是布局、信息架构、组件、键盘/焦点与状态反馈，**不是** Mol* 3D 场景渲染质量。
- 本任务是绿地交付：基线提交 `272baa6` 没有任何既有 UI、design tokens 或 AGENTS.md，所以**无法提供改前截图**；全部截图均为新 UI 的改后状态。
- 截图与说明保存在本分支的 `docs/screenshots/`（按 Chief 要求）；尚未 push / 开 PR，由 Chief 统一发布。

## 设计规范依据

- `docs/plan-v0.4.md:47-73`（§3.1 页面结构与 ASCII 布局）
- `docs/plan-v0.4.md:75-90`（§3.2 区域职责与动线分流）
- `docs/plan-v0.4.md:92-143`（§4.1 工具轨、§4.2 Popover/工具状态、§4.3 典型工作流）
- `docs/plan-v0.4.md:144-160`（§4.4 Results 面板与 Active Overlays 联动）
- `docs/plan-v0.4.md:497-500`（§16.1 响应式：窄屏先折叠右面板）
- `docs/plan-v0.4.md:562-590`（§16.6 鼠标与快捷键矩阵）
- `docs/plan-v0.4.md:591-599`（§16.7 悬浮选择条、3D 右键菜单、磁性测量）
- `docs/plan-v0.4.md:600-605`（§16.8 抽屉、幽灵回显、1D 序列轨）
- `docs/plan-v0.4.md:606-628`（§16.9 Recipes）
- `docs/plan-v0.4.md:629-642`（§17.1 命令栏键盘与补全）
- `docs/plan-v0.4.md:643-668`（§17.2 命令与结果契约）
- 本仓基线无既有设计系统；`src/styles/tokens.css:2`、`:116-126` 是本任务建立的 token 系统（布局 token 在 `:116-126`），通用组件层在 `src/components/common/`。

## 1440×900 截图索引（场景 → 文件）

| 场景 URL | 文件 | 验收要点 |
| --- | --- | --- |
| `?ui=overview` | `ui-overview.png` | 整体布局：48px Header、48px 左工具轨、48px 序列栏、底 HUD（选 96 atoms / 12 res）、右侧 360px Objects & Overlays（ASHLC 字母、Rep chips、Active Overlays）、底部 PyMOL> 命令栏（42px + ghost echo） |
| `?ui=results` | `ui-results.png` | 抽屉展开（240px）显示 Results 宽表与结果切换/CSV/Save/Show sticks/Delete；视口同时保持可用 |
| `?ui=console` | `ui-console.png` | Console 日志、兼容性标签（EXACT）、时间戳 |
| `?ui=script` | `ui-script.png` | Script 会话 PML 列表与 Copy 按钮 |
| `?ui=measure` | `ui-measure.png` | 测量模式：mode strip（Distance/Pick 2 atoms）、已选 1/2 拾取、Snap 标签 `Snap → A:ASP25:CA`、X-Ray peek 指示；HUD 在测量时隐藏 |
| `?ui=pocket` | `ui-pocket.png` | Pocket 面板（cutoff 5.0、参考配体）、Results 含 pocket 行与 category 提示、Overlay 显示 |
| `?ui=interactions` | `ui-interactions.png` | Interactions 面板（4.0 Å）、Results 行（H-bond 等）与几何推断 caveat |
| `?ui=recipes` | `ui-recipes.png` | Recipes 面板：两可用 + pLDDT 不可用及原因说明 |
| `?ui=lighting` | `ui-lighting.png` | Lighting 面板 5 个预设、Dark/White 背景、自定义 hex 输入、Reset；面板内降级说明 |
| `?ui=pick` | `ui-pick.png` | Pick 面板（粒度/集合操作）、pick mode strip；抽屉折叠 |
| `?ui=more` | `ui-more.png` | More 搜索与 All/Available/Planned 过滤、P1 engine pending 标记 |
| `?ui=context` | `ui-context.png` | 3D 右键菜单（配体命中）：7 项动作、焦点在首项 |
| `?ui=toast` | `ui-toast.png` | Toast 提示及关闭按钮 |
| `?ui=palette` | `ui-palette.png` | 命令面板：PDB 结构/对象/工具/命令分组与相位/可用性徽标 |
| `?ui=capture` | `ui-capture.png` | Capture PNG 对话框；mock 模式下明确显示“不生成真实图像文件”的警示 |
| `?ui=multi` | `ui-multi.png` | 多结构状态：序列栏、Outliner 两个对象与各自链 |
| `?ui=empty` | `ui-empty.png` | 空状态：无结构时的引导卡片、白色视口、禁用 Fit、无 demo 占位背景 |

响应式抽拍：

- `ui-responsive-1024x768-overview.png`（1024×768）：右面板自动折叠为窄条，无页面溢出。
- `ui-responsive-390x844-overview.png`、`ui-responsive-390x844-results.png`（390×844）：Header 紧凑、左轨隐藏高级工具、HUD 图标化、右面板折叠、移动端结果抽屉标题不与标签重叠；结果表格/序列 markers 在各自容器内横向滚动。

## 已执行的验证

### 构建与类型检查

```
$ npm run typecheck    # tsc --noEmit，通过
$ npm run build
✓ 1632 modules transformed.
dist/index.html                   0.42 kB │ gzip:  0.29 kB
dist/assets/index-DFN54vsA.css   74.01 kB │ gzip: 12.06 kB
dist/assets/index-Cp7RE_Ir.js   301.93 kB │ gzip: 87.92 kB
✓ built in 2.52s
```

（`npm run build` 本身包含 `tsc --noEmit`。）

### Playwright 交互探针（`/tmp/ms-probe/interact.mjs`，非仓库交付物）

72 项 PASS、0 项 FAIL、`PAGE ERRORS: none`。覆盖：

- HUD Show 菜单：打开后焦点进入首项、ArrowDown 移动、Escape 关闭并把焦点还给触发按钮；Color 菜单 26 色板 + 5 主题、选色后关闭；Save as 空名校验文案 `Enter the name for the selection.`；清除选择后 HUD 消失。
- Pick 工具：模式条出现、Atom 粒度 `aria-pressed`；`S` 在非输入焦点时开关 Pick，输入框内不触发。
- 命令栏：补全列表 2 项、Enter 先接受补全为 `show `、Escape 关闭补全、Enter 执行、mock 引擎错误内联显示 `Mock: engine not ready` + `unverified` 兼容性徽标、命令文本保留；错误条显示时抽屉仍可点击展开/折叠；History 弹出与 Escape 关闭；ghost echo 点击回填。
- 命令面板：`Ctrl+K` 打开并聚焦输入框；输入 `deselect` 时精确命令排第一（不再被 RCSB fetch 占位抢先）；Enter 载入 `deselect ` 并聚焦 `#ms-cmd-input`；Escape 关闭且焦点回到 Header 搜索按钮。
- Capture 对话框：打开聚焦、Escape 关闭、提交后在 mock 模式关闭；mock 警示可见。
- 右面板：ASHLC 字母常驻可见（`opacity .72`）；行内 Color 弹层焦点/Escape；eye 按钮存在；拖拽分隔条键盘 Home/End 限制到 320/480、双击复位 360。
- 右面板折叠：视口 ≤1024 自动折叠；手动展开；≤900 展开时面板以 overlay 形式固定定位且页面无溢出；可再次折叠。
- 抽屉：展开高度 240px；Console/Results/Script 标签可点击切换。
- 右键菜单：7 个动作、首项聚焦、ArrowDown 移动、Escape 关闭。
- Toast：出现、关闭按钮、约 4.8s 自动消失。

### 响应式探测（`/tmp/ms-probe/responsive.mjs`）

视口 1440/1280/1024/900/768/640/390，场景 overview/results/more/palette/context/capture 全部：
`documentElement.scrollWidth <= clientWidth` 且 `scrollHeight <= clientHeight`，无页面级溢出；≤1024 时右面板自动折叠。宽度 390/640/768 时，超宽内容（Results 表、Sequence markers、More 列表）只在各自可滚动容器内部横向滚动。

## 交给引擎/契约层的已知缺口（需 Chief 或 Fixer 决策）

1. **Pick 粒度/集合操作的契约通道**：已按 main `04c5cf1` 的契约落地——`StudioViewState` 的 `pickGranularity`/`pickMode` 与 `StudioApi.setPickGranularity`/`setPickMode` 由 mock store 默认持有；Pick 面板与 Viewport HUD 均读取 `useStudio()`，不再写 uiStore/localStorage。真实引擎需在 3D 拾取时消费这两个字段。
2. **失败命令的 Console 记录**：mock 的 `executeCommand` 失败时没有向 `consoleLog` 追加错误条目，当前只有内联错误条和兼容性徽标；真实引擎需按 `docs/plan-v0.4.md:643-668` 在失败时写入 Console 日志。
3. **`Promise<void>` 类操作的失败上报**：`runPocket` / `runInteractions` / `runRecipe` / `capturePng` / `openProjectFile` 的签名是 `Promise<void>`，UI 以 reject 作为失败信号（`safeCall` 转 toast）。若引擎返回 resolved 却内部失败，UI 无法感知；引擎须在失败时 reject 并保持/回滚状态。`loadFile` 返回 `CommandOutcomeView`，UI 对 resolved `status === 'error'` 也会弹 toast。
4. **P1/P2/P3 范围**：Superpose / Clipping / Scenes 按 Chief 口径标记为 `P1 · not implemented`；More 中的 P2（SASA、find pockets、validation 等）和 P3（send to）显示为 planned/不可用，未实现。
5. **Label 动作**：HUD Label 菜单通过 `executeCommand('label ...')` 执行（无独立 label API）；mock 下会返回 `Mock: engine not ready` 错。
6. **真实 3D 场景**：仍待 Fixer 将 Mol* 引擎挂载到 `#molstudio-viewport`；本分支只保证容器为空且 overlay 不拦截画布交互（仅覆盖区域接收指针事件）。
7. **测试套件**：仓库当前无 `tests/` 目录/测试文件（`npm test` 会因无测试文件报错），所以未运行 vitest；交互验证由一次性 Playwright 探针（位于 `/tmp/ms-probe/`，不提交）完成。
8. **窄屏宽表**：Results 宽表在 390/640px 采用容器内横向滚动而非卡片化重排，这是保留“Chain/Residue/Min Dist/Actions”同屏对照的取舍；若要求窄屏卡片视图需另行设计。

# MolStudio UI 实拍与验证记录（feat/ui）

> 本目录截图已于 2026-12-20 由 PNG 转为 WebP（cwebp q85，尺寸与画面内容不变），仅为减小仓库体积；文件名保持一致，仅扩展名变化。
>
> 这些截图只作文档证据：仓库内没有任何测试、脚本或 CI 读取本目录做像素级回归对比（唯一的像素断言解码的是 Capture 对话框自己导出的 PNG），因此不保留无损原图。

## Light UI（当前主题，16a66a7）

当前官方主题截图为以下 14 张 `light-*.webp`（最终代码 `16a66a71a945ddd48e681690cac38a2770f4ae41`，真实 Chromium 1248 + 真实 Mol*，无 demo、无 mock，DPR 1；除 13/14 为 390×844 外均为 1440×900）。采集脚本为 `obs-molstudio/scripts/capture-light-baseline.mjs`；改前基线取自 `light-baseline/`（`21e619f`）同脚本同场景，量测与复核结论见 `obs-molstudio/reports/light-after-report.md` 与 `obs-molstudio/light-after/`。

| 场景 | 文件 | 视口 | 说明 |
| --- | --- | --- | --- |
| 空状态 | `light-01-empty-1440x900.webp` | 1440×900 | 空状态与引导卡片 |
| 载入 1HSG（无表示） | `light-02-loaded-no-reps-1440x900.webp` | 1440×900 | 载入结构后的无表示提示 |
| §13.1 脚本结果 | `light-03-section-13-1-1440x900.webp` | 1440×900 | §13.1 脚本结果、cartoon + sticks 与选区 HUD |
| 3D 右键菜单 | `light-04-context-menu-1440x900.webp` | 1440×900 | 配体右键菜单 |
| 命令面板 | `light-05-command-palette-1440x900.webp` | 1440×900 | 命令面板 |
| Lighting 面板 | `light-06-lighting-panel-1440x900.webp` | 1440×900 | 单一浅色主题；White/自定义 hex 与 Reset |
| Capture 对话框 | `light-07-capture-dialog-1440x900.webp` | 1440×900 | Capture PNG（Current scene / White） |
| Pocket 结果 | `light-08-results-pocket-1440x900.webp` | 1440×900 | Pocket 工具与 Results 抽屉 |
| Interactions 结果 | `light-09-results-interactions-1440x900.webp` | 1440×900 | Ligand interactions 结果与单行 Results 头部 |
| Recipes 面板 | `light-10-recipes-panel-1440x900.webp` | 1440×900 | Recipes 面板 |
| Measure | `light-11-measure-1440x900.webp` | 1440×900 | 磁吸 CA 距离测量与 overlay |
| Console 抽屉 | `light-12-console-drawer-1440x900.webp` | 1440×900 | Console 抽屉 |
| 390 空状态 | `light-13-empty-390x844.webp` | 390×844 | 窄屏空状态 |
| 390 载入状态 | `light-14-loaded-390x844.webp` | 390×844 | 窄屏载入状态 |

## 阶段 7：视觉与可用性收尾（MOL-24-7，当前实拍）

代码候选 `7091e42d194e5d9d496119da748f2b01c0b73d34`，改前基线 `97d3caadd1aba2c33e6a3fa3f925a84abeea61cd`。真实 Chromium 1248 + 真实 Mol*，无 demo、无 mock，DPR 1；每对同数据（同一 `1hsg.pdb` 与同组命令/步骤）、同视口、同一采集脚本，改前由 `97d3caa`、改后由 `7091e42` 提供。视口为 1440×900 与 390×844（另有 1024×768 Superpose 探针）；完整 31 组与采集/量测记录在仓库外 `obs-molstudio/designer-stage7/`，本仓库选取 10 组入库以控制体积（20 张，约 2.2 MB）。

### 逐项变化（元素 → 属性 → 改前值 → 改后值）

1. **工具面板打开时的左栏浮层**：工具面板开启时左栏按钮提示浮层由显示改为抑制，关闭面板后恢复；1440 Superpose/result-open、Clipping 与 390 Superpose 实拍中，浮层不再遮挡 Mobile 下拉或 Mode 选择控件，修改后的控件文字与标签完整可读。
2. **Superpose / Scenes 面板滚动与底部说明**：面板 body 滚动区与底部说明的边界调整，主操作按钮和底部说明落在面板内部；Superpose 量测 body 可见高度 372/444、footer note 位于 592–676 且面板底 676（说明在界内）；Scenes 面板底 792→767，列表滚动与底部说明完整可见。
3. **Superpose 空态**：完整禁用表单（空白下拉、disabled Preview/Apply/Restore + 浮层）→ `No structures yet` 紧凑引导卡片 + `Open PDB…` 可用 CTA；点击可加载 1HSG，页面无错误。
4. **Clipping 空态/布局**：Mode 标签恢复可见（改前被浮层遮挡）；`Fit all` / `Reset` / `Apply clipping` 由同一行排列改为 `Apply clipping` 独占一行并占满宽度，主次操作不再挤压。
5. **其它工具空态与禁用说明**：Pocket、Interactions 等空态不再展示不可用表单；Pick 保留的 5 个禁用控件补齐 `title` 原因说明，启用控件原有 `title` 保留。
6. **More 列表与触控尺寸**：1440×900 More 列表 19 项末项底 712、footer 顶 724，无重叠；`.ms-seg__btn` 增加 `min-width: 40px`，390×844 下 All 为 40×40、Clear filters 为 87×40 等紧凑控件达到 ≥40×40 触控目标。
7. **键盘焦点与 Escape**：工具面板内焦点停留（Tab 6 次不离开面板），Escape 返回左工具轨；Scenes 重命名内联编辑中第一次 Escape 取消并留在面板，第二次关闭面板。
8. **390×844 Script 抽屉**：逐行结果区与操作行重新分配高度/宽度，3/3 条结果完整可见（结果区 clientHeight 119.5），操作行右缘 336.2（≤342，无横向溢出）；改前仅首条结果部分可见。
9. **空态 CTA 与错误边界**：Empty Superpose 的 `Open PDB…` 与视口空态 `Fetch 1HSG` 等 CTA 可点并真实加载成功；采集与探针页面错误为空（`errors: []`），无 WebGL 错误。

### 截图索引（改前 / 改后同数据，DPR 1）

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| Superpose 应用结果 + Results 抽屉，1440×900 | `mol24-7-before-1440-superpose-result-open.webp` | `mol24-7-after-1440-superpose-result-open.webp` |
| Superpose 面板滚动，1440×900 | `mol24-7-before-1440-superpose-scrolled.webp` | `mol24-7-after-1440-superpose-scrolled.webp` |
| Clipping 空态/布局，1440×900 | `mol24-7-before-1440-clipping.webp` | `mol24-7-after-1440-clipping.webp` |
| Scenes 面板滚动，1440×900 | `mol24-7-before-1440-scenes.webp` | `mol24-7-after-1440-scenes.webp` |
| Script 抽屉，1440×900 | `mol24-7-before-1440-script.webp` | `mol24-7-after-1440-script.webp` |
| More 列表，1440×900 | `mol24-7-before-1440-more.webp` | `mol24-7-after-1440-more.webp` |
| Superpose 空态，1440×900 | `mol24-7-before-1440-empty-superpose.webp` | `mol24-7-after-1440-empty-superpose.webp` |
| Script 抽屉，390×844 | `mol24-7-before-390-script.webp` | `mol24-7-after-390-script.webp` |
| Scenes 面板，390×844 | `mol24-7-before-390-scenes.webp` | `mol24-7-after-390-scenes.webp` |
| Superpose 面板，390×844 | `mol24-7-before-390-superpose.webp` | `mol24-7-after-390-superpose.webp` |

### 证据边界

- 改前/改后为同一 headless Chromium 1248 + 真实 Mol* 数据，DPR 1；非真实移动设备、无触屏/软键盘、无 Safari/Firefox、无屏幕阅读器验证，390×844 为桌面 Chromium 视口模拟（另用 Playwright 键盘/鼠标探针验证焦点、Escape 与触控目标尺寸）。
- 阶段 7 代码候选 `7091e42` 在 `980f69f` 基础上仅追加 `.ms-seg__btn { min-width: 40px }` 一条 CSS；阶段 7 记录的类型检查 exit 0、19 文件/204 单测（23.1s）、阶段 6 E2E 5 passed 与完整 E2E 25 passed/16.8m 对应 `980f69f`，build 在最终候选 `7091e42` 上复核 exit 0，并在 390 More 探针复核该 CSS 改动；最终代码面全量门禁在阶段 8 章节。
- 完整 31 组中其余 21 组保存在 `obs-molstudio/designer-stage7/{before,after}`（仓库外），未纳入 Git；本目录只收录 10 组代表性场景，不代表逐像素视觉回归基线。
- 所有图仅覆盖浅色主题与 1HSG 真实场景；不包含 P2/P3 功能截图，也不改变任何 3D 数据/测量语义。

## 阶段 6：P1 Superpose / Clipping / Scenes / PML（MOL-24-6）

代码候选 `6c4a3be3adb0db7e43b02827abcfe320c5f5251c`，改前基线 `c02a49e93ba8a3f94c573374ef576ea8eb6d366a`（`MolStudio-align-p0`）。真实 Chromium 1248 + 真实 Mol*，无 demo、无 mock，DPR 1；每张改前/改后同数据（同一 `1hsg.pdb` 载入两次、同一组命令）、同视口、同一采集脚本 `/tmp/mol24-6-p1/capture-p1.mjs`（一次性脚本，不入库）。改前由 `MolStudio-align-p0` 的 Vite 5231 提供，改后由 `MolStudio-align-p1` 的 Vite 5232 提供。WebGL 使用 Chromium 默认软件渲染；早期误加 `--use-gl=swiftshader` 导致 WebGL 不可用报错的图已全部废弃重拍。

### 逐项变化（元素 → 属性 → 改前值 → 改后值）

1. **左栏 P1 工具入口（窄屏）**：`LeftToolRail.css` 的 `@media (max-width: 640px) .ms-rail__btn[data-advanced='true']` 由 `display: none` 删除该隐藏规则；`LeftToolRail.tsx` 移除 `NARROW_HIDDEN`/`data-advanced` 标记。390×844 下 Superpose / Clipping / Scenes 图标由不可见变为可见可点；1440 下三处入口由 ComingSoon 占位变为真实面板。
2. **Superpose 面板**：`ComingSoonPanel`（“P1 · not implemented / Not available in this build”）→ `SuperposePanel`（mobile/reference 下拉、Pairing method、Atoms used for fit、Pairs / Rejected / RMSD before / after / Aligned residues / Chain pair 统计、Matched atom pairs 表、Preview superpose / Apply superpose / Restore original coordinates）。1440 改后显示 RMSD 0.000 Å、aligned residues 99、chain pair A→A、matched atom pairs 396。
3. **Clipping 面板**：`ComingSoonPanel` → `ClippingPanel`（Mode off/near/far/slab、Near/Far 数值、Fit all、Reset、Apply clipping、当前状态）；改后 slab 5/18 真实裁剪结构，Domain 原子数不变。
4. **Scenes 面板**：`ComingSoonPanel` → `ScenesPanel`（New scene name、Capture current view、场景列表含 Recall / rename / export / delete、Import scene file）；改后列表含 `overview` 与 `binding site`。
5. **Script 抽屉**：单行命令历史 + Copy / PML / Import → 多行 `textarea` 脚本编辑器 + `Run script` + 逐行结果（line / status / message）；默认遇错停止并保留已提交前缀；勾选 Atomic 后错误批次整体回滚，前面成功行标 `rolled back`，一次 Undo 恢复；无任意 Python 执行。改后错误示例：`line 1:1 rolled back ...`、`line 2:1 error Unknown command 'bogus_command'`、toast 说明已回滚。
6. **P1 面板样式**：`panels.css` 新增 `.ms-p1-*` 统计/列表/表单样式与面板内滚动；保持全白浅色主题。

### 截图索引（改前 / 改后同数据，DPR 1）

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| Superpose 面板 1440×900 | `mol24-6-before-superpose-1440x900.webp` | `mol24-6-after-superpose-1440x900.webp` |
| Superpose 面板 390×844 | `mol24-6-before-superpose-390x844.webp` | `mol24-6-after-superpose-390x844.webp` |
| Superpose 预览/匹配对 1440×900 | （基线无预览功能） | `mol24-6-after-superpose-preview-1440x900.webp` |
| Superpose 预览/匹配对 390×844 | （基线无预览功能） | `mol24-6-after-superpose-preview-390x844.webp` |
| Clipping 面板 1440×900 | `mol24-6-before-clipping-1440x900.webp` | `mol24-6-after-clipping-1440x900.webp` |
| Clipping 面板 390×844 | `mol24-6-before-clipping-390x844.webp` | `mol24-6-after-clipping-390x844.webp` |
| Script 抽屉 1440×900 | `mol24-6-before-script-1440x900.webp` | `mol24-6-after-script-1440x900.webp` |
| Script 抽屉 390×844 | `mol24-6-before-script-390x844.webp` | `mol24-6-after-script-390x844.webp` |
| Script 错误/Atomic 回滚 1440×900 | （基线无脚本编辑器） | `mol24-6-after-script-error-1440x900.webp` |
| Script 错误/Atomic 回滚 390×844 | （基线无脚本编辑器） | `mol24-6-after-script-error-390x844.webp` |
| Scenes 面板 1440×900 | `mol24-6-before-scenes-1440x900.webp` | `mol24-6-after-scenes-1440x900.webp` |
| Scenes 面板 390×844 | `mol24-6-before-scenes-390x844.webp` | `mol24-6-after-scenes-390x844.webp` |

### 证据边界

- 改前 390×844 的 P1 工具入口在基线被 CSS 隐藏，采集脚本通过 `studioApi.openToolPanel()` 打开基线的 ComingSoon 占位，以便与改后真实面板配对；改后 390 直接点击左栏按钮。
- 对象名差异：基线第二次载入同名对象仍显示 `1hsg`，改后去重为 `1hsg-2`；两端均为同一 `1hsg.pdb` 载入两次（每次 1686 原子）。
- 所有图均为真实浏览器与真实 Mol* 渲染；`superpose-preview` 与 `script-error` 为改后新增状态，改前不存在对应功能，表中已注明。

> 以下 MOL-04b 与 MOL-02/02b 章节为旧主题/demo 时期的历史记录，不再代表当前主题；其中提到的 `src/app/demoSeed.ts`、`DemoBackdrop.tsx`、`VITE_UI_DEMO=1`、`ms-demo-badge` 等路径已在后续版本移除。

## MOL-04b：改前 / 改后实拍与验证（历史）

### 证据边界

- **改前**取自干净 HEAD `0cc9fa2` 的只读副本（`git archive HEAD` 到 `/tmp/molstudio-before`，Vite 5184）；**改后**取自 `feat/ui` 工作树（Vite 5183）。两端都设 `VITE_UI_DEMO=1`，同一 `?ui=<scenario>` 加载同一份 mock seed；同数据、同视口、DPR 1。
- Playwright 无头 Chromium 1248（headless shell）真实渲染；1440×900（另 390×844 成对）。两端均以 `ignoreDefaultArgs: ['--hide-scrollbars']` 启动，截图可见真实 10px 滚动条（`body.clientWidth 292 / offsetWidth 302`）。
- `?ui=<scenario>` 是临时 mock seed，不是 Mol* 3D 渲染；这些图只验收布局、可读性、对比度与交互呈现，**不验收 3D 场景**。
- demo 路径删除后的默认状态另拍 `mol04b-after-app-default-1440x900.webp`、`mol04b-after-app-default-390x844.webp`（无 `?ui`、无 seed、无徽标）。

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
| `?ui=recipes` 初始 | `mol04b-before-recipes-1440x900.webp` | `mol04b-after-recipes-1440x900.webp` |
| `?ui=recipes` 滚到底 | `mol04b-before-recipes-scrolled-1440x900.webp` | `mol04b-after-recipes-scrolled-1440x900.webp` |
| `?ui=more` 初始 | `mol04b-before-more-1440x900.webp` | `mol04b-after-more-1440x900.webp` |
| `?ui=more` 滚到底 | `mol04b-before-more-scrolled-1440x900.webp` | `mol04b-after-more-scrolled-1440x900.webp` |
| `?ui=context` 右键菜单 | `mol04b-before-context-1440x900.webp` | `mol04b-after-context-1440x900.webp` |
| `?ui=overview`（HUD + markers） | `mol04b-before-overview-1440x900.webp` | `mol04b-after-overview-1440x900.webp` |
| `?ui=empty`（空序列提示对比度） | `mol04b-before-empty-1440x900.webp` | `mol04b-after-empty-1440x900.webp` |
| `?ui=more` 390×844 | `mol04b-before-more-390x844.webp` | `mol04b-after-more-390x844.webp` |

删除 demo 后的默认 app（仅改后，不带 seed）：`mol04b-after-app-default-1440x900.webp`、`mol04b-after-app-default-390x844.webp`。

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
| `?ui=overview` | `ui-overview.webp` | 整体布局：48px Header、48px 左工具轨、48px 序列栏、底 HUD（选 96 atoms / 12 res）、右侧 360px Objects & Overlays（ASHLC 字母、Rep chips、Active Overlays）、底部 PyMOL> 命令栏（42px + ghost echo） |
| `?ui=results` | `ui-results.webp` | 抽屉展开（240px）显示 Results 宽表与结果切换/CSV/Save/Show sticks/Delete；视口同时保持可用 |
| `?ui=console` | `ui-console.webp` | Console 日志、兼容性标签（EXACT）、时间戳 |
| `?ui=script` | `ui-script.webp` | Script 会话 PML 列表与 Copy 按钮 |
| `?ui=measure` | `ui-measure.webp` | 测量模式：mode strip（Distance/Pick 2 atoms）、已选 1/2 拾取、Snap 标签 `Snap → A:ASP25:CA`、X-Ray peek 指示；HUD 在测量时隐藏 |
| `?ui=pocket` | `ui-pocket.webp` | Pocket 面板（cutoff 5.0、参考配体）、Results 含 pocket 行与 category 提示、Overlay 显示 |
| `?ui=interactions` | `ui-interactions.webp` | Interactions 面板（4.0 Å）、Results 行（H-bond 等）与几何推断 caveat |
| `?ui=recipes` | `ui-recipes.webp` | Recipes 面板：两可用 + pLDDT 不可用及原因说明 |
| `?ui=lighting` | `ui-lighting.webp` | Lighting 面板 5 个预设、Dark/White 背景、自定义 hex 输入、Reset；面板内降级说明 |
| `?ui=pick` | `ui-pick.webp` | Pick 面板（粒度/集合操作）、pick mode strip；抽屉折叠 |
| `?ui=more` | `ui-more.webp` | More 搜索与 All/Available/Planned 过滤（历史基线；当时 P1 工具为占位，阶段 6 已替换为真实面板） |
| `?ui=context` | `ui-context.webp` | 3D 右键菜单（配体命中）：7 项动作、焦点在首项 |
| `?ui=toast` | `ui-toast.webp` | Toast 提示及关闭按钮 |
| `?ui=palette` | `ui-palette.webp` | 命令面板：PDB 结构/对象/工具/命令分组与相位/可用性徽标 |
| `?ui=capture` | `ui-capture.webp` | Capture PNG 对话框；mock 模式下明确显示“不生成真实图像文件”的警示 |
| `?ui=multi` | `ui-multi.webp` | 多结构状态：序列栏、Outliner 两个对象与各自链 |
| `?ui=empty` | `ui-empty.webp` | 空状态：无结构时的引导卡片、白色视口、禁用 Fit、无 demo 占位背景 |

响应式抽拍：

- `ui-responsive-1024x768-overview.webp`（1024×768）：右面板自动折叠为窄条，无页面溢出。
- `ui-responsive-390x844-overview.webp`、`ui-responsive-390x844-results.webp`（390×844）：Header 紧凑、左轨隐藏高级工具、HUD 图标化、右面板折叠、移动端结果抽屉标题不与标签重叠；结果表格/序列 markers 在各自容器内横向滚动。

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
4. **P1/P2/P3 范围（历史基线记录）**：当时 Superpose / Clipping / Scenes 标记为 `P1 · not implemented`；阶段 6 已实现这三块与 PML 子集（见上文阶段 6/7 章节）。More 中的 P2（SASA、find pockets、validation 等）和 P3（send to）仍为 planned/不可用，未实现。
5. **Label 动作**：HUD Label 菜单通过 `executeCommand('label ...')` 执行（无独立 label API）；mock 下会返回 `Mock: engine not ready` 错。
6. **真实 3D 场景**：仍待 Fixer 将 Mol* 引擎挂载到 `#molstudio-viewport`；本分支只保证容器为空且 overlay 不拦截画布交互（仅覆盖区域接收指针事件）。
7. **测试套件**：仓库当前无 `tests/` 目录/测试文件（`npm test` 会因无测试文件报错），所以未运行 vitest；交互验证由一次性 Playwright 探针（位于 `/tmp/ms-probe/`，不提交）完成。
8. **窄屏宽表**：Results 宽表在 390/640px 采用容器内横向滚动而非卡片化重排，这是保留“Chain/Residue/Min Dist/Actions”同屏对照的取舍；若要求窄屏卡片视图需另行设计。

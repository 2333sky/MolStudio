# MolStudio 集成验证记录（MOL-04 / MOL-04b / MOL-07 / MOL-07b / feat/integration / MOL-15–17、MOL-20–22 浅色 UI / MOL-24-5 阶段 5 / MOL-24-6 阶段 6 / MOL-24-7 阶段 7 / MOL-24-8 最终收尾）

> 最新代码状态为 MOL-24-8-FINAL 最终收尾（分支 `feat/align-final`，代码/测试候选 `bb031c2ee8c8c49e8daf83d59f2a1ba4bb1c7ef9`，基线 `7091e42d194e5d9d496119da748f2b01c0b73d34`）：最终范围、阶段 1–7 交付总览、T01–T27 最终状态表、§19.2 11 条硬门禁最终对照、性能/内存/发布边界与最终门禁记录见文末「MOL-24-8-FINAL：阶段 8 最终收尾验证记录」。阶段 5/6/7 章节保留为各自代码候选上的阶段快照；未在最终表重述的既有限制仍然适用。下文 MOL-04/07/07b 与 Light UI 的命令、数字、T01–T27 表和已知缺口是当时提交上的历史快照，已被后续阶段取代；dark 断言仅保留作沿革参考。

## 范围与基线

- 仓库：`2333sky/MolStudio`（本地集成工作树 `MolStudio-integration`）
- 分支：`feat/integration`
- 上游基线：`main` = `04c5cf1c148db547605f4df4ef70a4cbd980c76b`
- 集成分支合并历史：
  - `feat/core` = `c6488f3e21d4bbe40c24e58df5bbb568a96cec59`（MOL-01 真实 Mol* 引擎层）
  - 首次 `feat/ui`（MOL-02 UI 层，原 `0cc9fa2`）→ 合并 `b7164f6` → MOL-04 集成提交 `4d256a2`
  - MOL-04b 引擎/会话修复 `4aeb848321233f6915b33557afd0c905dc8097fa`
  - 最终 `feat/ui` = `fcc5828a0ba089c7625498a0c2441e9c4faf9e17`（Designer 在提交后 amend 了一处 README，先前口头的 `9a1f405` 不再是实际分支头；合并使用的是 `fcc5828`）→ merge commit `2dd8e484fd94d02e60c2797ac89c265f7d6f3d8d`
  - 收尾提交 `83c8ecda3d1ec927354f5df7434f5b30f9cdccbc`（移除 E2E helper 的 `new Function`、README 与已删除 demo 路径对齐）
  - `ffcdf9e3462025c896fb25b5a4d38325914d450c`（把 openProjectFile 回滚单测改为 id 冲突场景）
  - MOL-07 `4d0a5121bd2ae44fc1b4199ebfa96b83d773012c`（3D overlay 标签碰撞避让；3 files，+351/−6）
  - MOL-07b `da0e4d91c982a1a5be7cf1aa5b06394dd4a2a376`（390 空态换行、无表示提示、Measure 类型切换；30 张改前/改后截图）→ `77ebacd59d137bb5e2de6d687ff501daa5c9ce83`（提示避让打开的工具面板；仅 CSS + 截图）
  - 合并 `fix/ui-mol07` → merge commit `aa2e1d28feb2123c7a2a8267e6898b3a8ff50e0a`
- **最终被测代码/测试 SHA：`aa2e1d28feb2123c7a2a8267e6898b3a8ff50e0a`**（`feat/integration`；本记录中的类型检查、单测、构建与两次完整 E2E 都在该提交上执行；其上仅追加 `docs/verification.md`、`README.md` 与 `docs/screenshots/mol07-*.webp` 的文档提交，不改变 `src/`、`tests/` 或 `package.json`）
- 任务：MOL-04b 收尾 → MOL-07（overlay 标签避让）→ MOL-07b（UI 三项修复与避让）→ MOL-07c（最终验证记录与 README 同步）。按约定不 push，由 Chief 统一发布。

## 环境

- 主机：2 核 AMD EPYC 9K65（无 GPU），Linux
- Node v22.22.2 / npm 10.9.7
- 浏览器：Playwright `@playwright/test` 1.66.0 驱动缓存 Chromium 1248，headless，`--no-sandbox --disable-dev-shm-usage`，1440×900，DPR 1
- 真实 Mol* 5.0.0 使用 SwiftShader 软件 WebGL，无硬件 GPU 加速
- 本地 fixture（RCSB 1HSG 下载）：`tests/e2e/fixtures/1hsg.pdb`（1686 atoms / 326 residues / MK1）、`tests/e2e/fixtures/1hsg.cif`

## 本次（MOL-07 / MOL-07b / MOL-07c）代码与文档改动

### MOL-07（`4d0a512`）：3D overlay 标签碰撞避让

1. **纯布局模块** `src/engine/overlayLayout.ts`：
   - 候选 `OverlayLabelCandidate { text, x, baseline, priority }`；优先级 `atom(0) < measurement(1) < pocketMarker(2) < interaction(3)`，固定 `gap = 3`。
   - 保守包围盒估算：`width = text.length * 7 + 2`、`top = baseline - 10`、`bottom = baseline + 4`；要求盒子完整位于 `OverlayLabelViewport` 内。
   - `boxesOverlap` 带 `gap` 判断；`layoutOverlayLabels` 按优先级、再按输入下标贪心放置，返回的 `accepted` / `rejected` 都恢复输入顺序，不修改入参，同状态输出确定。
2. **adapter 接入** `src/engine/molstarAdapter.ts`：`renderOverlay` 先按原顺序生成元素与标签候选（原子标签、measurement/pocket/interactions 标签）；`layoutOverlayLabels(labels, this.overlayViewport())` 后只跳过被拒绝的 `<text>` 标签。圆形 marker、`<line>`（含测量线、交互虚线）、`data-overlay-id` 与 `.ms-overlay-atom-label` / `.ms-overlay-marker-label` / `.ms-overlay-line-label` 类名保持不变。测量/二面角 overlay（`kind === 'measurement'`）的段标签使用 `measurement` 优先级，interactions 段标签使用 `interaction` 优先级；pocket marker 标签为 `pocketMarker`；`obj.labels` 原子标签为 `atom`。
3. **新增单测** `src/tests/unit/overlayLayout.test.ts`（12 个用例）：盒子估算、gap 边界（12 vs 13 / 垂直 12.5）、视口边界与零视口、空列表、空/非有限值拒绝、同盒优先级、不同优先级分层、同优先级输入顺序、水平/垂直碰撞、混合优先级保持输入顺序、确定性且不修改输入。
4. **真实浏览器证据**（`/tmp/mol07/capture.mjs` 一次性 Playwright 探针，1440×900、DPR 1、真实 1HSG、同一 fixture 与命令脚本；改前取自 `221fa24` 的 5250 服务，改后取自 5251 服务上的当前代码；两次采集不是同一时钟，场景与相机命令相同；截图已复制为 `docs/screenshots/mol07-before-*.webp` / `mol07-after-*.webp`）：

| 场景（1HSG，`show cartoon, polymer` + `interactions ligand, 4`；measure 追加 21.25 Å 两点测量） | 改前可见标签（atom / marker / line = 总数） | 改前重叠标签对 | 改后可见标签（atom / marker / line = 总数） | 改后重叠标签对 | 圆形 / 线段元素 |
| --- | --- | --- | --- | --- | --- |
| Pocket + Interactions | 0 / 33 / 26 = 59 | 98 | 0 / 17 / 3 = 20 | 0 | 33 / 26 → 33 / 26 |
| 上述 + Measure（`21.25 Å` 标签保留） | 0 / 33 / 27 = 60 | 98 | 0 / 17 / 4 = 21 | 0 | 33 / 27 → 33 / 27 |

   改前/改后均无页面错误。可见标签数量下降是保守尺寸估算下主动跳过重叠标签的结果（pocket 残基标签 33→17、interaction 类别标签 26→3），不是删除 overlay 数据；测量值标签、marker 与线段仍完整存在。原子标签在本次 1HSG 场景中未出现（0 个），其优先级仅由单测覆盖；390px 视口下的 overlay 未单独截图。

### MOL-07b（`da0e4d9` + `77ebacd`）：UI 三项修复与面板避让

1. **390 空态换行** `src/components/sequence/SequenceBar.css`：`.ms-seq:has(.ms-seq__empty)` 改为 `height:auto; min-height:var(--ms-sequence-h)`；`.ms-seq__empty` 允许换行（`white-space:normal; overflow-wrap:anywhere; line-height:var(--ms-lh-snug)`），文案不变。390×844 下 `scrollWidth == clientWidth == 231`，两行完整显示；1440×900 下 339=339 单行。
2. **无表示提示** 新增 `src/components/viewport/NoRepsHint.tsx` + `NoRepsHint.css`，并在 `Viewport.tsx` 挂载：当 `viewerReady && objects.length > 0` 且 outliner 中没有 `kind === 'object' && visible && activeReps.length > 0` 的行时显示 `Nothing shown yet` 卡片；按钮 `Show cartoon` 调用 `reportOutcome(() => studioApi.executeCommand('show cartoon, polymer'), 'Show cartoon')`，不自行改表示或选择。wrapper/card `pointer-events:none`、按钮可点击。工具面板打开时（`77ebacd`）：`≥900px` 通过左侧 334px 内边距避让（1024/1440 overlapX=0）；`<900px` 打开工具面板时整块 `visibility:hidden`，关闭面板后恢复。
3. **Measure 类型切换** `src/components/viewport/Viewport.tsx` / `Viewport.css`：标题改为 `Measure`，内嵌 `role="radiogroup"` 三个原生 radio `Distance / Angle / Dihedral`；激活项紫色 22% 底 + `text-1` semibold，`:has(input:focus-visible)` 使用焦点环；`onChange={() => studioApi.setMeasureKind(kind)}`，`setMeasureKind` 会清空已有 picks（`src/stores/session.ts:2418-2423`）。新增窄屏断点：`≤560px` 隐藏标题、`≤460px` 收紧 gap/padding、`≤350px` 隐藏 dot/count；480 行 270=270、320 条宽 193.9 且位于视口内。
4. **验证层级**（Designer 真实 Playwright 浏览器探针 + 改前/改后实拍；探针脚本为一次性、不在仓库内）：
   - 探针覆盖 7 个断点（1440/1024/768/480/390/360/320）：空态完整、hint 卡片在视口内、Measure 条在视口内、无页面级溢出、页面错误 0。
   - 1HSG：`hintBefore=1` → 点击 `Show cartoon` → `hintAfter=0` 且 outliner activeReps 为 `['cartoon']`；运行 `ligand-pocket-view` Recipe → hint 消失且 activeReps 变为 `['cartoon','sticks']`；`hide everything` → hint 重现；删除对象 → hint 消失并显示空态卡。
   - Measure：点击 Angle/Dihedral 后 `measureKind` 更新、提示变为 `Pick 3 atoms` / `Pick 4 atoms`、已有 `pickCount` 清零；方向键可切换 radio；radio 聚焦时按 `s` 不触发 Pick；无 picks 时 `Escape` 退出 measure；焦点环计算值可见。
   - 面板避让：1024/1440 面板打开时提示 `overlapX=0`；768/390/360 面板打开时提示 wrapper `visibility:hidden`，关闭后恢复。
   - Designer 在 `da0e4d9` 上运行 `core-flows.spec.ts` 4 passed（3.3m）与 `shortcuts-and-visibility.spec.ts` 1 passed（23.4s）；`77ebacd` 仅追加面板避让 CSS 与截图，未单独重跑全部 E2E；合并后的 `aa2e1d2` 由本记录的两次完整 E2E 覆盖。
5. **截图**：`docs/screenshots/mol07b-*.webp` 共 30 张（改前/改后在 1440×900、390×844、1024×768、768×900、480×800、320×740 的实拍），逐项实拍对照见 Designer 交付说明；仓库内另保存 MOL-07 的 4 张 `mol07-{before,after}-*.webp`。

### MOL-07c（本记录）：文档收尾

- 更新 `docs/verification.md`（最终被测 SHA、合并链、单测/构建/两次完整 E2E 结果、T01–T27 对照、已知缺口、截图索引）与 `README.md`（支持矩阵去掉“Measure 无类型切换控件”，补充 Measure 分段、无表示提示/390 空态与验证边界，并引用 `mol07b-*` / `mol07-*` 截图）。
- 仅新增/更新 `docs/verification.md`、`README.md`、`docs/screenshots/mol07-*.webp` 四张证据截图；未修改应用代码、E2E 测试或依赖。

## 历史：MOL-04b 代码改动

1. **S 快捷键单一来源**：删除 `src/stores/session.ts` 的 `handleKeyDown` 与 `makeViewerCallbacks` 的 `onKeyDown` 装配；删除 `src/engine/molstarAdapter.ts` 的 window `keydown` 监听；`src/engine/types.ts` 的 `ViewerCallbacks` 移除 `onKeyDown`。现在只有 `src/app/App.tsx` 处理 `s`（输入框/命令面板/截图弹层打开时不触发），按一次同时进入 Pick 与 Pick 工具面板，再按一次同时退出。
2. **`capturePng` 支持 `scale` 与 `background`**：`src/engine/molstarAdapter.ts` 新增 `captureImageDataUri(helper, options)`：
   - `scale`（有限正数且 ≠1）在出图前把 `helper.behaviors.values` 的 resolution 临时设为 `custom`（`getSizeAndViewport()` 的宽高 × scale），`finally` 恢复原值；
   - `background` 通过临时设置 `this.background` + `applyViewSettings()` 切换，出图后恢复原背景并重新应用；
   - 绘制抛错时 `finally` 同样恢复两项。
3. **空表示 mask 不可拾取/不可磁吸**：`pickInternal` 在 `visibleKeySet(objectId)` 返回空集合（对象可见但所有表示 mask 为空，例如 `hide everything`）时跳过整个对象；投影尚未就绪时返回 `undefined` 的既有语义保持不变（仍可拾取）。`findAtom`（Measure 磁吸）复用同一路径。
4. **`openProjectFile` 失败回滚**：新增 `recoverViewerAfterProjectFailure(viewer)`——清空 viewer（best-effort）、清空 `loadedViewerIds` 后强制 `requestViewerSync(this.domain)` 重载已提交的旧 domain。打开项目的 `clearObjects` 失败和解析/构建失败两条路径都会调用它，再抛出原错误。
5. **合并最终 `feat/ui`（`fcc5828`）**：34 files changed, +127/−733。包含 5 项视觉修复（工具面板避让 HUD、面板滚动+sticky 注记、对比度 `--ms-text-4`→`--ms-text-3`（3.24→4.90:1）、右键菜单副标题换行 + `title`、序列 marker 上限 150px→260px）以及删除已失效的 demo/mock 路径（`src/app/demoSeed.ts`、`src/app/env.ts`、`src/components/viewport/DemoBackdrop.tsx`、`DEMO_MODE`/`data-demo`/`.ms-demo-*`/`.ms-capture__demo`、`vite-env.d.ts` 声明）；`src/` 与 `dist/` 检索无 demo 残留。改前/改后 18 张实拍随提交进入 `docs/screenshots/mol04b-*.webp`，逐项对照与索引见 `docs/screenshots/README.md`。
6. **E2E helper 清理**：`tests/e2e/helpers.ts` 的 `getState` 以动态 `import('/src/stores/studioStore.ts')` 取代 `new Function`。
7. **文档**：`README.md` 移除 `VITE_UI_DEMO` mock 说明，声明默认即真实引擎、无 demo 分支；补充 E2E 8 条耗时、PNG 2× 能力与 `mol04b-*` 截图引用。

## 新增/更新的测试

- `src/tests/unit/overlayLayout.test.ts`（MOL-07，新文件，12 个用例）：包围盒估算、gap 边界、视口边界/零视口、空列表、空/非有限值、同盒优先级、跨优先级分层、同优先级输入顺序、水平/垂直碰撞、混合优先级输入顺序、确定性与不修改入参。MOL-07c 当时单测合计 **4 个文件 / 38 个用例**（session 13、adapter-picking-capture 9、overlayLayout 12、adapter-camera 4）；**MOL-17 当前为 5 个文件 / 45 个用例**（session 15、adapter-picking-capture 11、overlayLayout 12、adapter-camera 4、lighting 3）。
- `src/tests/unit/adapter-picking-capture.test.ts`（新文件，9 个用例）：空 mask 不可 pick/findAtom；无投影仍可拾取；非空 mask 限制；重复后缀 key 与 hidden 对象；scale+background 出图时生效且结束后恢复；默认参数不触碰 helper/背景；默认文件名与仅 background；绘制异常仍恢复；scale=1/非有限值不改变 resolution。
- `src/tests/unit/session.test.ts`：
  - 新增「restores loaded objects and the committed domain when opening a project fails」（第 676 行）：旧 domain 为 PDB `1hsg`，失败项目第一对象用冲突 id `1hsg`（mmCIF 有效）、第二对象 `broken`（解析抛错）；失败后断言 viewer 中 `1hsg` 的 format 回到 `pdb`、仅有 `1hsg` 被装载、投影仍是旧 domain。
  - **证伪**：把该用例放到未修复父提交 `4d256a2` 上运行 → `1 failed | 12 passed`，失败点 `expected 'mmcif' to be 'pdb'`；在最终代码 `ffcdf9e` 上 → `13 passed`。
- `tests/e2e/shortcuts-and-visibility.spec.ts`（新文件）：S 只切换一次 Pick 与 Pick 面板、在命令输入框内按 S 不触发、再按退出；`show cartoon, polymer` 后点击原子选中，`deselect` + `hide everything` 后点击原位置及 ±6px 均不再产生选区，Measure 磁吸无 `snap-label`。
- `tests/e2e/interactions-and-delivery.spec.ts` 最后一条（MOL-07c 时为 `scale=2` + `background=dark`；**MOL-15/17 后**先运行 `bg_color "#e2e8f0"` 设置自定义浅色背景，再在 Capture 选择 `scale=2`、白色背景覆盖）：断言输出 PNG 宽高 = 画布 drawing buffer ×2、左上角像素接近白色 `#ffffff`（RGB 各 ≥243）、下载文件名 `integrated-capture-2x.png`、对话框关闭、结束后 `lighting.background` 恢复为 `#e2e8f0`，随后 `bg_color white` 返回 `white`。
- `tests/e2e/helpers.ts`：`getState` 动态 import，无 `new Function`。

## 实际执行的命令与结果

### 类型检查（最终提交 `aa2e1d2`）

```text
$ npm run typecheck
> molstudio@0.1.0 typecheck
> tsc --noEmit
TSC_EXIT:0
```

### 单元测试（Vitest，最终提交 `aa2e1d2`，日志 `/tmp/mol07c/unit.log`）

```text
$ npm test
> molstudio@0.1.0 test
> vitest run

 RUN  v2.1.9 /home/agentuser/.dsh/bot/workspace/MolStudio-integration

 ✓ src/tests/unit/session.test.ts (13 tests) 186ms
 ✓ src/tests/unit/adapter-picking-capture.test.ts (9 tests) 7ms
 ✓ src/tests/unit/adapter-camera.test.ts (4 tests) 5ms
 ✓ src/tests/unit/overlayLayout.test.ts (12 tests) 4ms

 Test Files  4 passed (4)
      Tests  38 passed (38)
   Start at  21:18:19
   Duration  7.28s (transform 2.54s, setup 0ms, collect 6.46s, tests 203ms, environment 1ms, prepare 205ms)
TEST_EXIT:0
```

回滚用例证伪（MOL-04b 记录，相关实现与用例在最终提交中未变；临时 detached worktree `/tmp/mol04b-falsify` 已删除）：

```text
$ git worktree add --detach /tmp/mol04b-falsify 4d256a2
$ cp src/tests/unit/session.test.ts /tmp/mol04b-falsify/src/tests/unit/session.test.ts
$ npx vitest run src/tests/unit/session.test.ts   # worktree 内
 ❯ src/tests/unit/session.test.ts (13 tests | 1 failed) 210ms
   × StudioSession core > restores loaded objects and the committed domain when opening a project fails
     → expected 'mmcif' to be 'pdb' // Object.is equality
 Test Files  1 failed (1)
      Tests  1 failed | 12 passed (13)
EXIT:1
```

### 生产构建（最终提交 `aa2e1d2`，日志 `/tmp/mol07c/build.log`）

```text
$ npm run build
> molstudio@0.1.0 build
> tsc --noEmit && vite build
vite v6.4.6 building for production...
transforming...
✓ 3133 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html                              0.42 kB │ gzip:   0.29 kB
dist/assets/molstarAdapter-Cd3X4JXo.css     72.91 kB │ gzip:  16.44 kB
dist/assets/index-Bf-Sffq4.css              76.89 kB │ gzip:  12.59 kB
dist/assets/index-D2QkS9n0.js              437.24 kB │ gzip: 127.71 kB
dist/assets/molstarAdapter-Dh9vjDeY.js   3,219.45 kB │ gzip: 910.21 kB
✓ built in 9.94s
BUILD_EXIT=0
```

（仅有 molstarAdapter 分块 >2500 kB 的 Vite 体积警告，不影响构建。）

### 端到端测试（Playwright，真实 Chromium + 真实 Mol*）

完整套件在最终提交 `aa2e1d2` 上连续运行两次（`npm run test:e2e`，workers=1，无源码变更；日志 `/tmp/mol07c/e2e-1.log`、`/tmp/mol07c/e2e-2.log`）：

```text
=== RUN 1（提交 aa2e1d2，日志 /tmp/mol07c/e2e-1.log）===
> molstudio@0.1.0 test:e2e
> playwright test
Running 8 tests using 1 worker
  ✓  1 tests/e2e/core-flows.spec.ts:17:1 › loads local PDB/mmCIF and runs the §13.1 script against real Mol* (52.6s)
  ✓  2 tests/e2e/core-flows.spec.ts:74:1 › CLI completion, history, ghost echo and failed commands never commit (26.2s)
  ✓  3 tests/e2e/core-flows.spec.ts:153:1 › sequence/3D selection, HUD, ASHLC and named selection editing share one AtomSet (1.1m)
  ✓  4 tests/e2e/core-flows.spec.ts:255:1 › context menu, magnetised CA measure, local interactions and pocket stay in sync (1.5m)
  ✓  5 tests/e2e/interactions-and-delivery.spec.ts:54:1 › surface patch, pocket/interactions tools, CSV export and T26 parallel ASHLC (2.2m)
  ✓  6 tests/e2e/interactions-and-delivery.spec.ts:160:1 › T27 recipe, ghost echo and single-step undo/redo (23.0s)
  ✓  7 tests/e2e/interactions-and-delivery.spec.ts:227:1 › palette, lighting, project save/new/reopen and PNG capture (1.9m)
  ✓  8 tests/e2e/shortcuts-and-visibility.spec.ts:12:1 › S toggles Pick once and hidden atoms are not pickable or magnetised (17.3s)
  8 passed (8.7m)
exit=0 elapsed=520s
=== RUN 2（提交 aa2e1d2，日志 /tmp/mol07c/e2e-2.log）===
start_utc=2026-12-16T13:09:55Z
> molstudio@0.1.0 test:e2e
> playwright test
Running 8 tests using 1 worker
  ✓  1 tests/e2e/core-flows.spec.ts:17:1 › loads local PDB/mmCIF and runs the §13.1 script against real Mol* (1.1m)
  ✓  2 tests/e2e/core-flows.spec.ts:74:1 › CLI completion, history, ghost echo and failed commands never commit (25.0s)
  ✓  3 tests/e2e/core-flows.spec.ts:153:1 › sequence/3D selection, HUD, ASHLC and named selection editing share one AtomSet (40.8s)
  ✓  4 tests/e2e/core-flows.spec.ts:255:1 › context menu, magnetised CA measure, local interactions and pocket stay in sync (1.4m)
  ✓  5 tests/e2e/interactions-and-delivery.spec.ts:54:1 › surface patch, pocket/interactions tools, CSV export and T26 parallel ASHLC (2.2m)
  ✓  6 tests/e2e/interactions-and-delivery.spec.ts:160:1 › T27 recipe, ghost echo and single-step undo/redo (22.5s)
  ✓  7 tests/e2e/interactions-and-delivery.spec.ts:227:1 › palette, lighting, project save/new/reopen and PNG capture (1.6m)
  ✓  8 tests/e2e/shortcuts-and-visibility.spec.ts:12:1 › S toggles Pick once and hidden atoms are not pickable or magnetised (18.7s)
  8 passed (8.1m)
exit=0 elapsed=489s end_utc=2026-12-16T13:18:04Z
```

开发服务器由 Playwright webServer 启动（`npm run dev -- --port 5200 --strictPort`，真实 Mol*，无 mock/demo 分支）。两次运行都在 `aa2e1d2` 上进行，中间未修改任何代码/测试/文档。

## T01–T27 逐项对照（MOL-07c 历史快照）

> 本节为 MOL-07c 当时的状态；阶段 2–5 后的最新对照见文末「MOL-24-5」一节。

状态说明：✅ 已由集成 E2E/单元/真实截图验证；◐ 部分验证或仅单元/代理验证（详见备注）；✗ 未验证或有明确缺口。

| 编号 | 状态 | 证据与说明 |
| --- | --- | --- |
| T01 Header 不含传统菜单 | ✅ | E2E `palette, lighting...` 验证 Header 按钮与 Ctrl+K 命令面板；实拍 `integrated-13-1.webp` 显示 Header 仅 MolStudio/Open/Save/Undo/Redo/⌘K/Capture |
| T02 加载 PDB/mmCIF、多对象 | ✅ | E2E `loads local PDB/mmCIF...`：`1hsg.pdb` 为 1686/326，再载入 `1hsg.cif` 得 `1hsg` + `1hsg2`，`delete 1hsg2` 只删除第二对象；载入后默认直接显示 cartoon，只有在无可见表示时才显示 `Nothing shown yet` 提示与 `Show cartoon` 按钮（真实浏览器探针，E2E 未断言） |
| T03 3D / sequence / CLI 选择同一 AtomSet | ✅ | E2E `sequence/3D selection...`：Sequence 链 B 选中 885 atoms/183 res，与 CLI `select testB, chain B` 一致；单元测试覆盖 pick 粒度/模式 |
| T04 named selection 嵌套、重命名、删除 | ✅ | 同上 E2E：`foo` 16/2、嵌套 `bar` 16/2；右栏重命名 foo→foo2、删除 foo2，bar 仍可解析且当前选区不被清空 |
| T05 chain/resi/name/boolean/byres/within 与 PyMOL 原子集合一致 | ◐ | 已覆盖 chain/resi/resn/byres/within/嵌套命名选择与 1HSG 计数；**未执行固定 PyMOL oracle 原子级对照**，不能声明与 PyMOL 完全一致 |
| T06 insertion code、altloc、多模型 | ✗ | 集成 E2E/单元没有针对 insertion code、altloc、多模型的专用 fixture 与断言；本项未验证 |
| T07 show 同一目标两次幂等 | ◐ | 引擎 mask/表示层设计为幂等；集成 E2E 与现有单元测试未单独断言「同目标 show 两次无重复表示」，需补专门回归 |
| T08 show/hide 重叠选择与 Surface 局部补丁 | ◐ | E2E 验证 `show surface, pocket` 后 pocket 行 activeReps 含 surface、选区 236/33，实拍 `integrated-surface.webp` 显示局部 Surface 补丁；未逐一覆盖所有重叠 show/hide 集合差组合 |
| T09 color all 后局部覆盖 | ✅ | E2E 覆盖 `color yellow, ligand`、`color cyan, pocket`、`color red, all` 及右栏颜色核对；单元测试覆盖颜色主题/palette 契约 |
| T10 disable / enable | ✅ | E2E 验证 `disable 1hsg` 后对象不可见但表示保留、命名选择保留；`enable 1hsg` 恢复；与命名高亮分离 |
| T11 Selection HUD vs 右栏 ASHLC | ✅ | E2E 验证 HUD Show/Color 菜单操作后与右栏 activeReps/颜色一致；HUD 计数与右栏/序列同一选区一致 |
| T12 popover hover/pin/Esc/触屏键盘可达 | ◐ | 集成 E2E 直接点击菜单项并用 Escape 关闭右键菜单/补全；hover/pin/触屏与完整键盘焦点链路未在集成 E2E 中全面重验 |
| T13 measurement 2/3/4 picks 与独立计算一致 | ◐ | 交互 Measure 已验证 Distance 2 次 CA 磁吸拾取与 5.39 Å 结果/overlay；**工具条现已提供 Distance / Angle / Dihedral 分段切换**（原生 radio、键盘可切换、切换清空已有 picks），实测 `setMeasureKind` 状态与 1440/390/480/320 布局并附实拍 `mol07b-after-measure-*.webp`（MOL-07b 真实浏览器探针，非 E2E）；MOL-07b 时 8 条 E2E、MOL-17 后 10 条 E2E 均只覆盖默认 Distance；CLI `angle`/`dihedral` 在早前真实浏览器探针中通过（`Angle ang 103.7°`、`Dihedral dih -95.0°`）；**未做独立坐标公式对照测试** |
| T14 parser 括号、引号、列表、未知命令 | ✅ | E2E 验证未知命令报错、`unsupported` 兼容标记、脚本/选区/结果不提交；§13.1 覆盖括号嵌套、byres/within 与列表；单元测试覆盖 parser/命令失败路径 |
| T15 补全、历史、折叠、输入焦点 | ✅ | E2E 验证参数级补全、Escape 关闭、History 面板回填、ArrowUp 历史、ghost echo 点击回填；新 E2E `shortcuts-and-visibility` 验证 `s` 在命令输入框内输入不触发 Pick 切换、焦点不在输入框时单次切换；未单独构造其他快捷键/触屏输入法边界 |
| T16 async 执行失败、undo/redo | ✅ | E2E 验证异步失败不提交结果/overlay/script/selection；单元测试 `logs failures to Console and never commits partial state`；Recipe 单步 Undo/Redo 验证状态与 script 历史 |
| T17 左侧工具切换与底部 Results | ✅ | E2E 依次切换 Pocket / Interactions 面板并产生独立结果与 overlay；Results 宽表打开/切换/CSV/overlay 独立显隐/隐藏后结果保留 |
| T18 pocket/contacts/align 与已知方法对照、参数单位可追溯 | ◐ | Pocket 5 Å/byres 几何定义、33 行与首行 `ASP 25 B 2.63`；Interactions 79 contacts、`heavy-atom heuristic` 警告、CSV 含 Residue/ASP 25/1hsg；**未与外部已知方法/独立实现对拍**，align/Superpose 未实现（P1 未包含） |
| T19 坐标/拓扑改变后的测量与分析更新或 stale | ✗ | 本次集成 E2E/单元没有覆盖坐标或拓扑编辑/变换后 result revision/stale 行为的用例；未验证 |
| T20 保存/重载、PML 导出 | ✅ / ✗ | 项目 JSON 保存/新建/重载往返在 E2E 与探针中验证（恢复 objects/selection/named/results/overlays/照明/profile，script 历史不持久化）；**PML 导出未实现**（P1 明确缺口） |
| T21 高质量照明及 GPU 降级 | ◐ | E2E 验证 Lighting 预设切换与背景色并随项目保存/重载；测试环境为 SwiftShader 软件 WebGL；未做 GPU 路径对照与高质量 ray 质量验证 |
| T22 大结构、多次装载/卸载、资源释放 | ◐ | 1HSG 多对象加载/删除在 E2E 验证；MOL-01 早前在 `feat/core` 用探针验证过 unmount 后 canvas 数为 0、remount 后对象恢复（非本次集成 E2E 重跑）；**未做内存/GPU 泄漏基准与大结构压力测试** |
| T23 Modern / PyMOL Classic 预设切换与双击零延迟防冲突 | ◐ | 预设契约与双击聚焦/选择回滚**仅由单元测试覆盖**；集成 E2E 只断言默认预设 `modern` 与持久化字段。**PyMOL 预设切换与双击行为未做浏览器端验证**，不能作为 E2E 已验证项 |
| T24 Selection HUD 显隐与作用域一致 | ✅ | E2E 验证非空选区 HUD 显示 33 res/236 atoms，HUD Show/Color 与右栏一致，清除选择后 HUD 消失 |
| T25 3D 右键菜单 & Measure 磁吸/局部 X-Ray | ◐ | E2E 覆盖：右键配体 `MK1 B:902` → Interactions 面板打开且选区保持 45 atoms/1 res；再次右键口袋不污染结果；Measure 悬停 CA 原子显示 `snap-label` 并可拾取；新 E2E 覆盖隐藏后无磁吸。**未在 E2E 断言 Interactions 为 26 行**；**非 CA 骨架命中回退 48 px 查 CA** 仅由单元测试 `session.test.ts:443` 覆盖，非浏览器 E2E 验证；X-Ray 预取契约由单元测试覆盖 |
| T26 Results 抽屉与右栏 ASHLC 并行 | ✅ | E2E 在 Results 抽屉展开时用右栏 ASHLC 隐藏 Chain A、移除 1hsg Sticks Rep Chip、再恢复 Chain A Cartoon，期间 Results 表格保持可见且内容不变 |
| T27 Recipe、幽灵回显与单步 Undo | ✅ | E2E 独立用例：运行 `ligand-pocket-view` 后颜色与选区、classic/white、ghostEcho `bg_color white`、Script 含布置命令；单步 Undo 恢复 `#ff0000` 且 script 历史不变，Redo 恢复 `#cccccc` |
| — 新增：S 快捷键 / 隐藏原子不可拾取 | ✅ | 新 E2E `shortcuts-and-visibility`（RUN 2: 18.7s）与单元测试覆盖：S 单次切换 Pick+面板、输入框内不触发、`hide everything` 后点击原原子位置不产生选区且无磁吸；`adapter-picking-capture.test.ts` 覆盖空 mask/隐藏对象/无投影语义 |
| — 新增：openProjectFile 失败回滚 | ✅（单测） | `session.test.ts:676` 的 id 冲突用例在 `4d256a2` 上失败（`mmcif` vs `pdb`），在修复后通过；无浏览器端失败项目文件 E2E |
| — 新增：PNG capture scale/background | ✅（2× + white 覆盖 E2E） | MOL-07c 时第 7 条用例曾断言 2× + dark（1.9m / 1.6m）；**MOL-15/17 后**改为先 `bg_color "#e2e8f0"` 自定义浅色再 Capture `scale=2` + White，断言 2× 尺寸、左上接近白色 `#ffffff`（RGB 各 ≥243）、文件名、对话框关闭、背景恢复 `#e2e8f0`；MOL-17 该用例用时 2.3m。单元测试覆盖 scale/background、仅背景、默认不触碰、异常恢复、scale=1/NaN 及 legacy dark→white。**4× 未做 E2E**（仅代码路径与单测覆盖）；**不再提供或测试 dark 背景输出**（旧 capture background `dark` 由单测覆盖映射为 white） |
| — 新增：3D overlay 标签碰撞避让（MOL-07） | ◐（单测 + 真实浏览器探针） | 单测 `overlayLayout.test.ts` 12 项覆盖优先级/边界/确定性；真实 1HSG 场景改前→改后：Pocket+Interactions 可见标签 59→20、重叠对 98→0，加 Measure 60→21、98→0（`mol07-before/after-*.webp`）；原子标签在 1HSG 场景为 0，仅单测覆盖；390px overlay 未单独截图 |
| — 新增：390 空态换行 / 无表示提示 / Measure 分段（MOL-07b） | ◐（真实浏览器探针 + 实拍） | 探针覆盖 7 断点、390 空态 `sw=cw=231` 两行、提示卡片避让与 `<900px` 隐藏、点击 `Show cartoon` 后 hint 消失、Recipe/hide/delete 切换、Measure 类型切换清空 picks/方向键/`s` 不触发/焦点环；30 张 `mol07b-*.webp`；**MOL-07b 时未加入 8 条 E2E 断言；MOL-17 后为 10 条，仍未加入 E2E 断言**，提示失败 toast 分支未在浏览器中显式触发 |

## 已知缺口与未验证项（MOL-07c 历史快照）

> 以下为 MOL-07c 当时的缺口记录；阶段 2–5 已关闭或调整的项见文末「MOL-24-5」一节的当前对照与已知限制。

1. **T23 PyMOL 预设切换/双击**：仅单元测试，集成 E2E 只覆盖默认 `modern` 预设；未做真实浏览器 PyMOL 预设切换与双击验证。
2. **T25 的 26 行与 CA 回退**：E2E 未断言 Interactions 26 行；48 px CA 回退仅单测覆盖；X-Ray 只覆盖契约单测。
3. **T13 交互式 Measure 类型切换**：Distance/Angle/Dihedral 分段控件与键盘切换已实现并经真实浏览器探针验证；10 条 E2E 只覆盖默认 Distance，Angle/Dihedral 缺浏览器 E2E 与独立坐标公式对照。
4. **T05/T06/T07/T12/T19**：缺少固定 PyMOL oracle、altloc/insertion/multi-model fixture、重复 show 幂等专门用例、完整 popover 键盘/触屏回归、坐标/拓扑变更 stale 语义测试。
5. **T18/T21/T22**：Pocket/Interactions 为几何启发式，未与外部实现逐项对拍；无 GPU 路径与 ray 质量验证；无内存泄漏/大结构压力基准。
6. **P1 未包含项**：Superpose、Clipping、Scenes、PML 导出/导入未实现；Script 历史不随项目持久化。Angle/Dihedral 已具备引擎/CLI 与交互式类型切换 UI（验证边界见 T13）。
7. **Capture 限制**：仅在 SwiftShader 软件 WebGL 实测；MOL-17 后 E2E 实测 2× + White 覆盖（先设自定义浅色 `#e2e8f0`，第 7 条用例 2.3m，Capture 本身约 1–2 分钟），**未验证 4× 的浏览器端输出**；旧 capture background `dark` 只由单测验证映射为 white；`capturePng` 仍需 viewer 已挂载。
8. **项目打开失败回滚**：只有单元测试（id 冲突 + 第二对象解析失败），无 E2E；仅验证 viewer 对象重载与 loadedViewerIds 清理，不覆盖异步相机/UI 通知的更多组合。
9. **截图边界**：`docs/screenshots/mol04b-*.webp` 为 Designer 的 UI 改前/改后实拍，其中成对图依赖临时 mock seed 打开面板，seed 已在 `fcc5828` 删除；删除 demo 后的默认 app 只能提供「仅改后」空状态图（见 `docs/screenshots/README.md`）。`docs/screenshots/mol07-{before,after}-*.webp` 是 MOL-07 同一 1HSG fixture/脚本、1440×900、DPR 1 的改前（`221fa24`）与改后（`4d0a512`）实拍，两次采集不是同一时钟。`docs/screenshots/mol07b-*.webp`（30 张）是 MOL-07b 在真实 app（无 mock seed）上的改前（`221fa24` 基线）与改后实拍，覆盖 1440×900 / 390×844 / 1024×768 / 768×900 / 480×800 / 320×740。真实 3D 场景截图另见 `integrated-*.webp`（MOL-04 时采集，1HSG、1440×900、DPR 1）。
10. **性能数字只代表本机 SwiftShader**：MOL-07c 时完整 8 条 E2E 连续两次实测 8.7m / 8.1m；MOL-17 时 10 条 E2E 修复后实测 9.8m（修复前那次 9 通过 / 1 失败共 11.2m）；PNG 1× 单测探针约 24 秒，2× E2E 用例 MOL-17 为 2.3m；非通用性能承诺。
11. **overlay 标签避让边界**：按固定字符尺寸保守估算（7 px/字符 + 2 px、ascent 10、descent 4、gap 3 px），按 `atom > measurement > pocketMarker > interaction` 优先级贪心接受，只跳过重叠或越界文本，不移动标签、不合并文案；1HSG 场景下 pocket 残基标签 33→17、interaction 类别标签 26→3 属主动跳过。该场景原子标签为 0，`atom` 优先级仅由单测覆盖；390px 视口 overlay 未单独实拍；真实浏览器证据由一次性 `/tmp/mol07/capture.mjs` 采集，未纳入仓库 E2E。
12. **MOL-07b 验证边界**：390 空态换行、NoRepsHint（含 `<900px` 打开工具面板时隐藏、`Show cartoon`/Recipe/`hide everything`/删除对象状态切换）、Measure 分段切换及 480/320 断点由 Designer 一次性真实浏览器探针 + 30 张截图验证，未写成仓库 E2E 断言；提示失败 toast 分支复用既有 `reportOutcome`，未在浏览器显式触发；`77ebacd` 只改 CSS/截图，未单独跑完整 E2E（合并后 `aa2e1d2` 的全量 E2E 覆盖该 CSS）。

## 截图索引

| 文件 | 场景 |
| --- | --- |
| `docs/screenshots/integrated-13-1.webp` | §13.1 1HSG 脚本完成：灰卡通 + 黄色 MK1 sticks + 青色口袋 sticks，HUD `33 res · 236 atoms`，右栏 ASHLC/Rep Chips |
| `docs/screenshots/integrated-surface.webp` | `show surface, pocket` 局部 Surface 补丁 |
| `docs/screenshots/integrated-context-menu.webp` | 配体 3D 右键菜单 `MK1 B:902 · Ligand` 及动作 |
| `docs/screenshots/integrated-measure.webp` | Measure 磁吸 `B:ILE84:CA` / `B:ALA22:CA`，Results `Distance distance 1 5.39 Å` 与 overlay |
| `docs/screenshots/integrated-results-tools.webp` | Pocket（33 行）+ Interactions（79 行）宽表抽屉，右栏对象/Active Overlays 并行 |
| `docs/screenshots/integrated-recipe.webp` | `ligand-pocket-view` Recipe 运行后画面与 Script 面板（含 ghost echo） |
| `docs/screenshots/integrated-reopened.webp` | 保存项目后 New project + 重新载入恢复状态 |
| `docs/screenshots/mol04b-*.webp`（18 张） | MOL-04b 5 项视觉修复与前/后实拍 + 删除 demo 后默认 app；逐项属性对照、同一 seed/视口条件与文件清单见 `docs/screenshots/README.md` |
| `docs/screenshots/mol07-before-pocket-interactions-1440x900.webp` / `mol07-after-pocket-interactions-1440x900.webp` | MOL-07 改前/改后：Pocket + Interactions overlay；可见标签 59→20，重叠对 98→0 |
| `docs/screenshots/mol07-before-measure-1440x900.webp` / `mol07-after-measure-1440x900.webp` | MOL-07 改前/改后：上述场景 + 21.25 Å 测量；可见标签 60→21，重叠对 98→0 |
| `docs/screenshots/mol07b-*.webp`（30 张） | MOL-07b 改前/改后：390 空态换行、无表示提示及按钮/Recipe/隐藏/删除、Measure Distance/Angle/Dihedral 分段与 480/320 断点、工具面板打开时提示避让（1440/1024/768×900） |

## 验证后提交

- **被测代码/测试 SHA：`aa2e1d28feb2123c7a2a8267e6898b3a8ff50e0a`**（`feat/integration`；其上仅追加 `docs/verification.md`、`README.md` 与 `docs/screenshots/mol07-{before,after}-*.webp` 的文档提交，不改变 `src/`、`tests/` 或 `package.json`）。
- 验证结论（最终被测代码树）：`npm run typecheck` 退出 0；`npm test` 4 files / 38 tests passed；`npm run build` 退出 0（3133 modules）；`npm run test:e2e` 在同一提交上连续两次各 8 passed（8.7m / 8.1m，exit=0）。
- 未 push；PR/远端发布由 Chief 执行。

## Light UI 重设计（MOL-15/16/17）

### 范围与代码基线

- 需求与验收基线：`docs/ui-light-redesign-plan.md`（`MolStudio-light-integration` 提交 `c2384c6`）；全白浅色单主题、无暗色主题/选项，参考 heydamir/unslop 与 emilkowalski/skills 规范；14 张改前基线实拍由 Observer 采集于 `/home/agentuser/.dsh/bot/workspace/obs-molstudio/light-baseline`（复核截图与 PR 证据由 Chief/Observer 统一发布）。
- 分轨实现（来自基线 `21e619f4a1a961a06c1b5d3724d289736b0f5197`）：
  - MOL-15 Designer `feat/light-ui` = `5a0e2c8`（`src/styles/**`、`src/components/**`、`index.html`）：单浅色 token、字号/圆角/动效/触控与 390 布局、Lighting/Capture 去掉 Dark 选项等。
  - MOL-16 Fixer `feat/light-core` = `73560d2eb5455baa97b3caea80327e7c266fd0a9`（`src/domain/**`、`src/stores/**`、`src/engine/**`、`src/commands/**`、`src/persistence/**`、`src/tools/**`、`src/app/format.ts`、`src/tests/**`、`tests/e2e/**`）：白色默认背景、legacy dark→white、旧 overlay 颜色与测试。
- 合并进 `feat/light-ui-pr` 的 merge commit = **`deb822807c44f5ae6aea589eb440d658adbca9d9`**（父提交：`85584a0` `feat/light-ui` 与 `deb8228` `feat/light-core`）。该合并基线相对 `21e619f` 的 diff：56 files changed, +1512/−901。
- MOL-17 在本工作树的修改（相对合并基线 `deb8228`）：
  - `src/app/App.css`：删除 `.ms-app` 的 `height: 100vh;` 回退，仅保留 `height: 100dvh;`。
  - `src/components/viewport/Viewport.css`：修复浅色字号/内边距增大后 Selection HUD 与右下 View controls 在 1440 窗口 + 右栏打开时重叠；见下节。
  - `README.md`、`docs/verification.md`：同步浅色主题、E2E 条数/耗时、Capture/光照与 legacy 兼容说明及本验证记录。

### Background / legacy 兼容与外观行为（MOL-16/17）

- 新领域默认：`src/domain/lighting.ts` 导出 `DEFAULT_BACKGROUND = 'white'` 与 `normalizeBackgroundSetting(raw)`；缺失、`dark`、`white`、非字符串、未知值 → `white`，`#rgb`/`#rrggbb` 去空白并转小写保留。`src/domain/state.ts` 的空域默认 `lighting = { preset: 'classic', background: 'white' }`。
- 旧项目迁移：`src/persistence/project.ts` 的 `serializeProject`、`parseProjectJson`、`buildDomainFromProject` 均调用 `normalizeBackgroundSetting`；`PROJECT_SCHEMA_VERSION` 仍为 1。旧项目 lighting 缺失或为 `dark` 时打开为白、保存为白；自定义 `#hex` 保留（如 `#e2e8f0`）。
- 旧脚本兼容：`src/commands/handlers/display.ts` 的 `parseBackground` 把 `white` 与 legacy `dark` 都解析为 `white`；`bg_color dark`/`style background, dark` 静默置白，`bg_color white` 为 no-op；错误文案更新为 `Unknown background color '${raw}'. Use white, a palette name or #rrggbb.`；`src/commands/registry.ts` 的 usage/summary 更新；`src/app/format.ts` 的 `normalizeBackground` 对 `dark`→`white` 兼容。
- 3D 交互与引擎：`src/stores/session.ts` 空白视口右键菜单移除 `bg-dark`（保留 `bg-white`）及 action case；`src/engine/molstarAdapter.ts` 的 `backgroundHex` 与 `captureImageDataUri` 对旧 `dark` 背景归一化为白，自定义 hex 保持；`src/commands/handlers/analysis.ts` 的 overlay 颜色改为 Measurement `#6d28d9`、Pocket `#0f766e`、Interactions `#be185d`（数据调色板不变）。
- 浅色 UI（MOL-15）：单一浅色主题 `color-scheme: light`；默认背景白，Lighting 面板只有 White 与自定义 hex（无 Dark）、Reset to Classic · white；Capture 背景选项只有 `current` 与 `white`；旧 Capture `dark` 只由 adapter 单测覆盖归一化为白。

### HUD / View controls 重叠修复（MOL-17）

- 现象：MOL-15 提升字号（`--ms-fs-2xs` 10→11px、`--ms-fs-xs` 11→12px、`--ms-fs-sm` 12→13px）并增大 HUD 高度/内边距，HUD 变宽；原 `@media (max-width: 1419px)` 按**窗口**宽度隐藏 HUD 文字，在 1440×900 + 右侧面板打开（视口宽约 1020px）时文字仍显示，HUD 底栏与右下 `.ms-viewport__controls` 重叠，首次全量 E2E 的 `[data-hud-clear]` 点击被 View controls 拦截。
- 修复：`src/components/viewport/Viewport.css` 为 `.ms-viewport` 加 `container: ms-viewport / inline-size;`，将 HUD 文字/折叠箭头隐藏规则从窗口媒体查询改为 `@container ms-viewport (max-width: 1120px)`（隐藏 `.ms-hud__btn-label`、`.ms-hud__chevron`，按钮 padding `0 8px`）。阈值依据：完整 HUD（约 773px）+ View controls（约 143px）加边距需视口 ≥约 1099px；1120px 以上保留完整文案（如 1440 面板关闭约 1352px），以下折叠；未用 z-index 覆盖（遮挡仍存在，只是不隐藏）。不改 TSX/DOM。

### 新增 / 修改的测试

- `src/tests/unit/lighting.test.ts`（新文件，3 用例）：`normalizeBackgroundSetting` 处理 legacy `dark`/大小写/缺失/null/空串/未知值为 `white`、`#ABC`/`#E2E8F0` 保留并小写；legacy dark 与缺失 lighting 的项目解析与 build 归一化为白且 `schemaVersion` 保持 1；自定义 hex 保留且序列化 legacy dark 为 white。
- `src/tests/unit/session.test.ts`（15 用例）：首个 E2E 对应脚本结果的最后一个 `bg_color white` 改为 no-op 且 Undo 后背景为 `white`；新增默认背景白及 `bg_color white`/legacy `dark`/`style background, dark`/非法颜色文案用例；新增空白视口右键菜单含 `bg-white` 不含 `bg-dark` 用例。
- `src/tests/unit/adapter-picking-capture.test.ts`（11 用例）：scale+background 主用例改为自定义浅色 `#e2e8f0` 出图并恢复 `#ffffff`；新增 legacy `capturePng({ background: 'dark' })` 映射白色、`backgroundHex` 对 dark/white/`#abc`/`#E2E8F0` 的归一化用例。
- `src/tests/e2e/light-theme.spec.ts`（新文件，2 条 E2E）：
  - `light theme is the only theme: color-scheme, default white background, no dark options`：断言 `color-scheme: light`、body/app/header/rail/command-bar 表面亮色（RGB 各 ≥220）、viewport 纯白 `rgb(255,255,255)`、默认 `lighting` `{preset:'classic',background:'white'}`；命令 `bg_color "#e2e8f0"` → `#e2e8f0`，`bg_color dark` / `style background, dark` → `white`，自定义 `#d1d5db` 保留；空白视口右键菜单含 `White background` 不含 `Dark background`；Lighting 面板 `[data-lighting-bg="white"][aria-pressed="true"]`、无 `[data-lighting-bg="dark"]`、含 `Reset to Classic`/white；Capture 背景选项恰为 `['current','white']`；过程无 pageerror。
  - `legacy project with dark background opens as white and saves as white`：打开含 `lighting:{preset:'classic',background:'dark'}`、`schemaVersion:1` 的旧项目，断言状态白、viewport 计算背景 `rgb(255,255,255)`、Save 下载 JSON 的 `schemaVersion` 为 1 且 `lighting` 为 `{preset:'classic',background:'white'}`。
- `tests/e2e/interactions-and-delivery.spec.ts`（修改）：`expectDarkPixel`（旧 `#1f2937`）替换为 `expectWhitePixel`（RGB 各 ≥243）；最后一条 Capture 用例先 `bg_color "#e2e8f0"` 并轮询状态，再选 `scale=2`、背景 `white`，断言 2× PNG 尺寸、白像素、文件名、对话框关闭、结束后状态恢复 `#e2e8f0`，并运行 `bg_color white` 回到 `white`。
- 合计：单测 **5 文件 / 45 用例**；集成 E2E **10 条**（原 8 条 + `light-theme` 2 条）。

### 实际执行的命令与结果（MOL-17）

测试对象：`deb8228` 合并基线 + 上述 MOL-17 源码/文档修改（`App.css` 与 `Viewport.css` 在本次验证中都生效；文档提交不改变 `src/`、`tests/` 或 `package.json`）。工作树：`/home/agentuser/.dsh/bot/workspace/MolStudio-light-integration`，分支 `feat/light-ui-pr`（仅本地提交，未 push）。

#### 类型检查（最终树）

```text
$ npm run typecheck
> molstudio@0.1.0 typecheck
> tsc --noEmit
TYPECHECK_EXIT:0
```

日志：`/tmp/mol17/typecheck-final.log`。

#### 单元测试（最终树，Vitest 2.1.9）

```text
$ npm test -- --run
> molstudio@0.1.0 test
> vitest run --run
 ✓ src/tests/unit/session.test.ts (15 tests) 260ms
 ✓ src/tests/unit/adapter-picking-capture.test.ts (11 tests) 9ms
 ✓ src/tests/unit/adapter-camera.test.ts (4 tests) 5ms
 ✓ src/tests/unit/overlayLayout.test.ts (12 tests) 7ms
 ✓ src/tests/unit/lighting.test.ts (3 tests) 4ms
 Test Files  5 passed (5)
      Tests  45 passed (45)
   Duration  9.06s
UNIT_EXIT:0
```

日志：`/tmp/mol17/unit-final.log`。

#### 生产构建（最终树）

```text
$ npm run build
> molstudio@0.1.0 build
> tsc --noEmit && vite build
✓ 3134 modules transformed.
dist/index.html                              0.50 kB
dist/assets/molstarAdapter-Cd3X4JXo.css     72.91 kB
dist/assets/index-CO8nWbEN.css              82.29 kB
dist/assets/index-CCI8gokF.js              437.61 kB
dist/assets/molstarAdapter-5WWWIKxi.js   3,219.45 kB
✓ built in 11.94s
BUILD_EXIT:0
```

仅有既有的 chunk >2500 kB 提示；日志：`/tmp/mol17/build-final.log`。

#### 完整 E2E（Playwright，Chromium，1440×900，workers=1，SwiftShader）

命令：`npm run test:e2e`（`playwright test`，`webServer` 端口 5200）。

- **修复后最终全量**（日志 `/tmp/mol17/e2e-after-fix.log`，start_utc=2026-12-16T17:45:59Z，end_utc=2026-12-16T17:55:49Z）：

```text
  ✓   1 tests/e2e/core-flows.spec.ts:17:1 › loads local PDB/mmCIF and runs the §13.1 script against real Mol* (56.5s)
  ✓   2 tests/e2e/core-flows.spec.ts:74:1 › CLI completion, history, ghost echo and failed commands never commit (34.5s)
  ✓   3 tests/e2e/core-flows.spec.ts:153:1 › sequence/3D selection, HUD, ASHLC and named selection editing share one AtomSet (41.9s)
  ✓   4 tests/e2e/core-flows.spec.ts:255:1 › context menu, magnetised CA measure, local interactions and pocket stay in sync (1.5m)
  ✓   5 tests/e2e/interactions-and-delivery.spec.ts:53:1 › surface patch, pocket/interactions tools, CSV export and T26 parallel ASHLC (2.4m)
  ✓   6 tests/e2e/interactions-and-delivery.spec.ts:159:1 › T27 recipe, ghost echo and single-step undo/redo (28.7s)
  ✓   7 tests/e2e/interactions-and-delivery.spec.ts:226:1 › palette, lighting, project save/new/reopen and PNG capture (2.3m)
  ✓   8 tests/e2e/light-theme.spec.ts:28:1 › light theme is the only theme: color-scheme, default white background, no dark options (21.3s)
  ✓   9 tests/e2e/light-theme.spec.ts:134:1 › legacy project with dark background opens as white and saves as white (9.9s)
  ✓  10 tests/e2e/shortcuts-and-visibility.spec.ts:12:1 › S toggles Pick once and hidden atoms are not pickable or magnetised (19.7s)
  10 passed (9.8m)
  E2E_EXIT:0
```

- **修复前首次全量（已失败，保留作透明记录）**（日志 `/tmp/mol17/e2e.log`，start_utc=2026-12-16T17:31:58Z，end_utc=2026-12-16T17:43:13Z）：`9 passed, 1 failed`（11.2m，exit 1）。失败为上述第 3 条用例在 `[data-hud-clear]` 点击处超时 120s，`<div role="group" aria-label="View controls" class="ms-viewport__controls">` 拦截 pointer events；截图 `test-results/core-flows-sequence-3D-sel-8657f-n-editing-share-one-AtomSet/test-failed-1.png`。修复后针对性重跑：
  - `npx playwright test tests/e2e/core-flows.spec.ts -g "sequence/3D selection"` → `1 passed (43.7s)`，exit 0，日志 `/tmp/mol17/e2e-seq-fix.log`。
- 仓库**没有配置 CI**；以上全部为本地实际输出，不宣称 CI 通过，也未 push。

### MOL-20 / MOL-21 / MOL-22：终审后修复、终版复拍与最终全量验证（最终代码 `16a66a7`）

#### Reviewer 终审、MOL-19 复核与 MOL-20 修复

- Reviewer 对 `e544b3fc4e8a31a7f02a31f5ef5e9bb979838158` 给出正式 PASS：无阻断项，25 条检查项全部通过；Reviewer 本人重跑 `npm run typecheck`、45 条单元测试与 33 项浏览器检查，全部通过。
- Observer MOL-19 在 `e544b3f` 上发现两处浅色 UI 回退（基线 `21e619f` 不存在）：
  - **V1**：1440×900 下 Lighting 面板初始 `Reset to Classic · white` 被挤出可见区（面板 304×652，body `scrollHeight=651 > clientHeight=609`，Reset y≈772.6，`elementFromPoint` 命中 `CANVAS`，需向下滚动 42px 才可点击）。
  - **V2**：1440×900 下 Results 头部 `Delete` 被挤到第二行左侧（约 x62,y731），改前所有操作在同一行。
- Designer MOL-20 在 `16a66a71a945ddd48e681690cac38a2770f4ae41`（父 `e544b3f`）修复，只改 3 个文件（`src/components/panels/panels.css`、`src/components/drawer/BottomDrawer.css`、`src/components/drawer/BottomDrawer.tsx`，+119/−72）：
  - ToolPanel body `gap` 12→8、直接子项 `flex-shrink:0`；Lighting 列表 gap 4→2、选项 padding 8→6px 8px、文字 gap 1→0、背景按钮 padding 8→6px 8px，使 1440×900 下 Reset 初始可见且 body 仍可在窄/矮屏滚动。
  - Results 头部拆成 `.ms-results__lead`（tabs + 标题/副标题 + 状态徽章）与 `.ms-results__actions`（4 个操作按钮 gap 4、`margin-left:auto`、允许整组换行），移除 spacer，tab padding 0 8→0 6；≤640 下标题区占满一行、副标题按规则自然截断、操作区整组换行。
  - 未改变任何 `data-testid`、文案、role/aria、disabled/title 或点击逻辑；Designer 的 typecheck/build 与真实浏览器探针通过（`obs-molstudio/designer-light-fix/`）。

#### MOL-21 在 `16a66a7` 上的终版复拍

- Observer 于 2026-12-17 02:52–03:15（Asia/Shanghai）从 `16a66a7` 工作树启动新端口 5255 重拍 14/14 场景与 5 张专项图：`errors=0`、`groupFailures=0`、0 溢出、0 demo 残留；报告 `obs-molstudio/reports/light-after-report.md`，量测 JSON 与截图在 `obs-molstudio/light-after/`。14 张 `01..14-*.png` 复制并改名为本仓 `docs/screenshots/light-*.webp`（不含专项图和 JSON）。
- V1 通过：1440×900 右栏展开与折叠两种状态下 Lighting 面板 304×650.6，body 608=608 不可滚；`Reset to Classic · white`（157×24，y719.6–743.6）初始在可见区内，中心 (149.5,731.6) `elementFromPoint` 命中 `BUTTON`；滚到底后 scrollTop 仍为 0（06a=06b、06c=06d 哈希一致）。
- V2 通过：1440×900 右栏展开/折叠下 Results header 分别为 1022×48.2 / 1342×48.2，tabs、标题/副标题、Ready、CSV、Save as selection、Show sticks、Delete 全部同一行（中心线 675.5），Delete 最右对齐（到 actions 右缘 0px、到 header 右缘 12px）；390×844 header 292×162.2，操作区整组换成 2 行（CSV + Save as selection / Show sticks + Delete），无水平溢出，副标题按 ≤640 规则截断。
- HUD 回归通过：右栏展开（视口宽 1032）与折叠（视口宽 1352）时 HUD 与 View controls 重叠面积均为 0；展开态 HUD 图标化（0 标签），清空按钮点击命中 `path` 且选择由 236 atoms/33 res 清为 0/0；折叠态标签完整。
- 浅色项：14/14 `color-scheme: light`，0 个深色表面；132 个低亮度候选为 29 个强调色 + 103 个短边 ≤8px 微小指示点；捕获对话框背景选项为 `Current scene`/`White`；空白右键菜单白底无 Dark；原子类型行小写 `ligand`。
- 边界：MOL-21 仅做视觉/DOM 探针，未跑构建、类型检查或全量 E2E（由 MOL-22 补齐）；390×844 Lighting 面板未在 MOL-21 重测（Designer 记录需面板内滚动约 61px 才能看到 Reset）；390×844 Results 由 `pocket ligand, 5` 命令创建结果，测的是同一 Results header 组件；Chromium 1248 + SwiftShader，DPR 1；`BottomDrawer.tsx` diff 由运行时探针与截图验证，未逐行人工审读。

#### MOL-22：在 `16a66a7` 上的最终全量验证

测试对象：`/home/agentuser/.dsh/bot/workspace/MolStudio-light-integration`，分支 `feat/light-ui-pr`，HEAD `16a66a71a945ddd48e681690cac38a2770f4ae41`（MOL-20 之后未再改 `src/`、`tests/` 或配置）；四组命令均在任何文档/截图改动之前执行，日志写入 `/tmp/mol22/`。

- `npm run typecheck`：exit 0（日志 `/tmp/mol22/typecheck.log`）。
- `npm test -- --run`：exit 0，**5 个文件 / 45 个用例全部通过**（session 15、adapter-picking-capture 11、adapter-camera 4、overlayLayout 12、lighting 3），Vitest 2.1.9 Duration 9.68s（日志 `/tmp/mol22/unit.log`）。
- `npm run build`：exit 0，3134 modules transformed，built in 12.40s，仅有 chunk >2500 kB 提示（日志 `/tmp/mol22/build.log`）。
- `npm run test:e2e`：exit 0，**10 passed (9.8m)**（日志 `/tmp/mol22/e2e.log`，start_utc=2026-12-16T19:26:27Z，end_utc=2026-12-16T19:36:17Z；Playwright `webServer` 使用端口 5200，启动前 `ss` 未发现该端口监听，`workers=1`，Chromium 1440×900 DPR 1 + SwiftShader）。各条用例用时：1) 1.0m，2) 32.0s，3) 39.9s，4) 1.7m，5) 2.3m，6) 24.6s，7) 2.4m，8) 20.7s，9) 8.9s，10) 19.7s。
- 仓库没有配置 CI；以上为本地实际输出，不宣称 CI 通过。MOL-22 的文档/截图提交为 docs-only，不改变 `src/`、`tests/` 或配置；不 push，不合并 main。

### 未验证 / 已知边界

- E2E 仅 Chromium、1440×900、DPR 1、SwiftShader 软件 WebGL；390/320 触控布局与视觉改前/改后证据来自 Designer/Observer 的真实浏览器探针与截图（非本次 E2E 断言）；未跨浏览器（Safari/Firefox）验证 CSS 容器查询与浅色 token。
- 390/320 响应式、`:hover`/press/menu 动效、reduced-motion 等由 MOL-15 的探针/截图覆盖（详 plan §8 与 Observer 实拍），本次 E2E 未逐项断言像素级动效。
- Capture：仅实测 2× + White 覆盖（自定义 `#e2e8f0` 后恢复）；4× 仍仅有代码/单测，没有 E2E；旧 `capturePng background:'dark'` 只由单测验证映射为 white，UI 不再提供 dark 输出。`capturePng` 仍需 viewer 已挂载。
- HUD 重叠修复验证：MOL-17 修复后全量 10 条 E2E 通过；MOL-21 在 1032px（右栏展开）与 1352px（右栏折叠）视口宽实测 HUD 与 View controls 重叠面积均为 0，展开态清空按钮点击命中 `path` 且选择 236 atoms/33 res → 0/0；未做跨浏览器测试。
- 已知边界（不阻断）：
  - 1024×768 手动展开右栏时视口约 616px，HUD 仍可能与 View controls 重叠；这是既有窄视口布局边界，非本次回归（≤1024 默认折叠右栏无重叠），Reviewer 建议后续单开 issue。
  - 390×844 下 Lighting 面板仍需面板内滚动约 61px 才能看到 `Reset to Classic · white`（V1 验收范围为 1440×900）。
  - 390×844 下 Results header 变高、副标题按 ≤640 规则截断、操作区整组换行为两行，属设计行为，无水平溢出。
  - 自定义 `#hex`（含深色 hex）仍保留为科研出图参数；UI 不提供 Dark 预设。
- 其他既有缺口不因本次浅色 UI 改变：T13 交互 Measure 仅默认 Distance 有 E2E；Pocket/Interactions 启发式未与外部实现逐项对拍；T19 stale、T23 PyMOL 预设双击、T20 PML 导出/导入等仍缺（见上文 T01–T27 表与「已知缺口」）。
- 命令行输入中 `#` 被 PyMOL 风格 lexer 当注释，自定义背景 hex 必须用引号：`bg_color "#e2e8f0"`。
- 本记录最新状态位于 `feat/light-ui-pr` 的 MOL-22 本地 docs 提交中；不 push，不合并 main；PR 证据/截图由 Chief 统一发布。

## MOL-24-5：阶段 5（P0 硬门禁与 PyMOL oracle）验证记录

### 基线、环境与范围

> 本节是阶段 5 的验证记录（后续阶段 6/7/8 见文末），替代上文 MOL-07c 的 T01–T27 对照与旧「已知缺口」中已修复的项；未在本节重述的既有限制仍适用。

- 仓库 `/home/agentuser/.dsh/bot/workspace/MolStudio-align-p0`，分支 `feat/align-p0`，基线 `2333sky/MolStudio` main `f3fb4f106f976a79e88db607bc43ff64fe293b3c`。
- 本轮代码/测试提交 `e6abc16f59d28dee755b762317f274b89c133318`（下称“代码候选”）；本节文档追加提交之后不再改代码。未 push、未开 PR、未合并。
- 环境：2 核 CPU，Chromium 1440×900 DPR 1 + SwiftShader 软件 WebGL（Playwright `workers: 1`），Vitest 2.1.9 / Node 22。所有耗时均为本机 SwiftShader 测量，不是通用性能承诺。
- 范围：P0 硬门禁、固定 PyMOL oracle 对照、fixtures、E2E 边界、独立几何计算、X-Ray/Results/CLI 边界、T22 生命周期基准、兼容矩阵与文档；Superpose/Clipping/Scenes/PML 属阶段 6（P1），不在本轮实现。

### 固定 PyMOL oracle 与兼容矩阵

- 固定版本 PyMOL **3.2.0a（build 1794565746，commit `3250e7a3029ed734023c2c01890b0ca76f5579f6`）**，安装来源、wheel 与复现命令见 `tests/oracle/README.md`。
- 选择 oracle：`tests/oracle/selection_oracle.py` 生成 `selection-oracle.json`，覆盖 6 个 fixture 共 **125 条查询**（1hsg 56、1ubq 22、4hhb 26、altins 11、dist3 8、multimodel 2）；`selection-molstar-oracle.test.ts` 走真实 `loadTextInternal` 加载路径和 Mol* 键感知，125 条查询全部 Jaccard=1 且无缺失/多余（`neighbor`/`bound_to` 虽在真实 Mol* 路径匹配 20 个配位 N，仍按矩阵标 approximate）；key 格式统一为 `segi|chain|resi|name|altloc|elem|id`；`altins` 对象名由真实加载得到并断言真实 objectId 为 `altins`、`/altins/...` 路径命中一致。
- 命令 oracle：`tests/oracle/command_oracle.py` 生成 `command-oracle.json`，覆盖 **32 个场景 / 120 条命令**（5 个 fixture）；`command-oracle.test.ts` 逐场景比较 objects/atoms/reps/colors/labels/named selections/current selection/background/measurements 的计数与 SHA-256 快照，共 33 条测试（含版本与 fixture 哈希校验）。
- 参数级兼容矩阵：`docs/support-matrix.md`，四等级 exact / approximate / extension / unsupported，覆盖全部注册命令；`support-matrix.test.ts` 校验每条注册命令都有与 registry 一致的 phase/compat tag、只使用四等级、容错语法单列 extension、`beyond` 为 unsupported 显式报错。
- 已知差异：`neighbor`/`bound_to` 为 approximate，依赖解析到的共价键图，不推断金属配位。**4HHB HEM FE–N** 已知差异：PyMOL 返回 20 个配位 N（4 heme FE × 4 porphyrin N + proximal HIS NE2）；纯 headless PDB fallback 无金属配位推断返回 0，`selection.test.ts` 的 `KNOWN_DIVERGENCES` 固定 20 vs 0；真实 Mol* 路径当前得到并逐键匹配 20 个，但依赖 Mol* 键感知，因此不作 exact 声明，并在 oracle 负样本与文档中记录。
- 容错语法单列为 extension，不冒充 PyMOL exact：独立 `within 5 of (...)`、`<sel> near_to <Å> of <sel>`、4 段斜杠路径 `/obj/chain/resi/name`；`beyond ...` 为 unsupported 并显式报错。

### Fixtures（`tests/fixtures/selection/`）

| 文件 | 用途 | 事实 |
| --- | --- | --- |
| `1ubq.pdb` | 真实泛素对照 | 660 atoms；来源与 SHA-256 见 fixtures README |
| `4hhb.pdb` | 多链/血红素/金属配位已知差异 | 4779 atoms；chains A–D；`resn HEM` 172 atoms；FE–N 差异见上 |
| `alt_ins.pdb` | 人工 altloc + insertion code | 真实加载 objectId `altins`；alt A 选中 1 atom；`resi 2A` 2 atoms；`/altins/A/2A/CA` 1 atom |
| `dist3.pdb` | 3 点独立距离/角度/二面角对照 | oracle 命令快照 |
| `multimodel.pdb` / `multimodel.cif` | 多模型边界 | 只加载第一个模型并输出显式警告 `Multi-model file: only the first model is loaded (trajectory support is P2).` |

### 实际执行的命令与结果

在代码候选 `e6abc16f59d28dee755b762317f274b89c133318` 上（日志 `/tmp/mol24-stage5/`）：

- `npm run typecheck`：exit 0（无输出，`tsc --noEmit`；日志 `typecheck-final.log`）。
- `npm test`：exit 0，**15 files / 159 tests passed**，Duration 16.85s；其中 session 29、selection 19、selection-molstar-oracle 3、command-oracle 33、support-matrix 4、geometry 4、selection-hud.dom 8、adapter-mouse 12、adapter-picking-capture 11、overlayLayout 12、display-commands 3、lighting 3、navigation.dom 6、adapter-pointer.dom 5、adapter-camera 7（日志 `unit-final.log`）。
- `npm run build`：exit 0，3142 modules，built in 8.73s，仅 chunk >2500 kB 警告（日志 `build-final.log`）。
- `E2E_PORT=5289 npx playwright test --reporter=list`：exit 0，**20 passed (13.8m)**，20 条 / 7 个 spec，日志 `e2e-final.log`。新增/扩展的浏览器用例：
  - `stage5-fixtures-and-boundaries.spec.ts`（2 条）：1ubq/4hhb/altins/multimodel 真实加载与选择、altloc/inscode/多模型警告；T19 保存项目→改坐标→新建→重开项目后结果变为 `stale` 且 Results 显示 `Stale` 与重跑提示。
  - `core-flows.spec.ts` 交互 Measure 用例扩展 3 点 Angle、4 点 Dihedral 真实点击拾取，校验 measurePickCount、结果标题与带 `°` 的 overlay，并覆盖类型切换清空 picks。
  - 既有 T23 双鼠标预设/X-Ray、T25 右键菜单/磁吸、T26 并行 ASHLC 用例继续通过。
- 调色板对齐的视觉影响（改前/改后实拍）：`COLOR_PALETTE` 的 19 个 swatch hex 从旧值改为 PyMOL 3.2 的 8-bit 量化值（如 gray80 `#cccccc→#cecece`、blue `#0000cc→#0000ff`、orange `#ff8800→#ff8000`），配方里的 `color gray80, polymer` 随之变为 `#cecece`。同一 `1hsg.pdb`、同一 1440×900 / DPR 1 视口与同一 `Color for 1hsg` 菜单的改前（`298524e`，基线 worktree）与改后（代码候选）实拍见 `docs/screenshots/mol24-5-palette-before-page.webp` / `mol24-5-palette-after-page.webp` 与 `...-before-menu.webp` / `...-after-menu.webp`；采集使用 `/tmp/mol24-stage5/capture-palette.cjs`，两侧均输出 26 个 swatch 的 computed backgroundColor，共 19 项变化（gray80 `rgb(204,204,204)→rgb(206,206,206)`、blue `rgb(0,0,204)→rgb(0,0,255)`、orange `rgb(255,136,0)→rgb(255,128,0)`、lime `rgb(191,255,0)→rgb(128,255,128)`、teal `rgb(0,128,128)→rgb(0,191,191)`、lightblue `rgb(173,216,230)→rgb(191,191,255)`、marine、slate、purple、pink、salmon、wheat、brown、olive、forest、tv_green、hotpink、gold，日志 `palette-before.log` / `palette-after.log`）。
- T22 生命周期基准：`npx playwright test --config=playwright.bench.config.ts`（日志 `/tmp/mol24-bench/bench.log`）：exit 0，1 passed (52.2s)。5 轮 4HHB 4779-atom 加载/删除：load 201–2133 ms、delete 175–4051 ms（首轮 322/3911 ms）；空场景 canvas 恒为 1（viewer 自身的 WebGL canvas，不是泄漏的对象画布）；循环后 JS heap 32.96→41.01 MB（Δ+8.06 MB，含 undo 历史保留的域快照）；`newProject` 后 35.91 MB（Δ+2.96 MB）。四对象同时加载（1hsg+1hsg.cif+1ubq+4hhb，8811 atoms）deleteAll 692 ms 后空场景 heap 38.60 MB、canvas 1；viewer unmount/remount 两轮（unmount 860/201 ms，remount 6106/6296 ms）：unmount 后 canvas 0，remount 后 canvas 1、对象恢复 1，pageErrors 为空。该方法测 JS heap（CDP `collectGarbage` + `Runtime.getHeapUsage`），不提供 GPU 显存指标。
- 未运行项：无 CI（仓库无 CI 配置）；无 GPU 硬件路径、无 4× PNG E2E、无跨浏览器（Safari/Firefox）验证；这些仍是有意保留的边界，不声称通过。

#### T18/T21 收尾补充（测试候选 `437219269a9b8ed1c293a3edcd9276cc963a3656`）

- 范围：`tests/oracle/pocket_interactions_oracle.py`、`tests/oracle/pocket-interactions-oracle.json`、`tests/oracle/README.md`、`src/tests/unit/pocket-interactions-oracle.test.ts`（新增测试），以及本记录/README 的文档补充；**不改生产代码**。`git diff --name-status e6abc16..437219269a9b8ed1c293a3edcd9276cc963a3656 -- src` 输出仅为 `A src/tests/unit/pocket-interactions-oracle.test.ts`（+232 行，全部为测试代码），`src/app`、`src/components`、`src/domain`、`src/stores`、`src/tools`、`src/viewer` 等生产源码无 diff；其后的文档提交也不改代码。全量 E2E `20 passed (13.8m)` 对应代码候选 `e6abc16`，本轮按 Chief 要求未重跑全量 E2E。
- 独立重算命令：
  ```sh
  python3 tests/oracle/pocket_interactions_oracle.py \
    --pdb tests/e2e/fixtures/1hsg.pdb --object-name 1hsg \
    --reference-resn MK1 --pocket-cutoff 5 --interaction-cutoff 5 \
    --out tests/oracle/pocket-interactions-oracle.json
  ```
  输出（读取生成的 JSON）：pocket `row_count=33`、`selection_atom_count=236`、首行 `ASP 25 B 2.63`、末行 `LEU 76 B 4.96`；interactions `row_count=26`、`counts={Salt bridge candidate:4, H-bond candidate:2, Hydrophobic candidate:20}`、`overlay_atom_count=45`。重复生成到临时文件后 `cmp` 一致（确定性）。
- `npm run typecheck`：exit 0（日志 `/tmp/mol24-t18/typecheck.log`）。
- `npm test`：exit 0，`Test Files 16 passed (16)`、`Tests 161 passed (161)`，Duration 36.64s（日志 `/tmp/mol24-t18/unit.log`）；新增 `pocket-interactions-oracle.test.ts` 2 条（oracle 元数据/固定 fixture SHA-256/原子数；生产命令逐项对拍），总单测从 15 files/159 tests 增至 16 files/161 tests。
- 本轮未运行项：未重跑 build 与全量 E2E（无 `src/` 改动）；T21 证据来自 `e6abc16` 既有 E2E 断言，无 GPU 硬件边界不变。

### T01–T27 阶段 5 对照

状态：✅ 已验证（E2E/单测/oracle/基准）；◐ 已验证但存在明确环境或方法边界；⏳ 属阶段 6（P1）。

| 编号 | 状态 | 阶段 5 证据与边界 |
| --- | --- | --- |
| T01 | ✅ | 既有 E2E Header/⌘K；Header 无传统菜单 |
| T02 | ✅ | E2E 加载 PDB/mmCIF、稳定对象 ID、多对象删除；新 fixture E2E 覆盖 alt_ins/multimodel |
| T03 | ✅ | E2E sequence/3D/CLI 选区一致；pick 粒度单测 |
| T04 | ✅ | E2E 命名选择嵌套、重命名、删除与引用保留 |
| T05 | ✅ | 固定 PyMOL oracle 125 查询（6 fixtures）真实 Mol* 路径全部 Jaccard=1（20 配位 N 的 neighbor/bound_to 仍按矩阵标 approximate）；容错语法单列 extension，beyond unsupported |
| T06 | ✅ | `alt_ins.pdb` 真实加载 objectId `altins`、altloc 仅 A 选中 1、`resi 2A` 2；multimodel PDB/mmCIF 仅首模型 + 显式警告 |
| T07 | ✅ | `display-commands.test.ts`：同目标 show 两次幂等、无重复 undo |
| T08 | ✅ | `display-commands.test.ts` 重叠选区并/差集；E2E Surface 局部补丁（pocket 33/236，surface active） |
| T09 | ✅ | 单测与 E2E：color all 后局部覆盖保留最新颜色；PyMOL 调色板值已对齐（19 个 swatch，蓝 #0000ff、gray80 #cecece 等），改前/改后色板实拍见上 |
| T10 | ✅ | E2E disable 保留表示/命名选择、enable 恢复，与命名高亮无关 |
| T11 | ✅ | E2E HUD Show/Color 与右栏 ASHLC 一致、无作用域误操作 |
| T12 | ✅ | `selection-hud.dom.test.tsx` 8 项：hover/focus 预览、Esc、触屏 click-only、ArrowDown 固定、pin；E2E Escape 关闭命令补全/History 与对象 Actions 浮层；工具面板点击外部（如 Undo）关闭后 Pick 模式保留、再点 Pick 重开，builder E2E 验证关闭后草稿重置，而键盘清除选区时面板/草稿保留 |
| T13 | ✅ | 独立坐标公式单测 4 项 + 会话 T13（2/3/4 picks、取消、切换清空）；真实浏览器 E2E 完成 Distance、3 点 Angle、4 点 Dihedral 并校验结果/overlay（该 E2E 因 9 次磁吸点击设为 240s 超时，实测 2.2m） |
| T14 | ✅ | E2E 未知命令报错、unsupported 标记且不提交；parser 括号/引号/列表/未知命令单测 |
| T15 | ✅ | E2E 补全、Esc、History 回填、ArrowUp、ghost echo 点击不执行、输入框内快捷键不触发；DOM 单测覆盖焦点路径 |
| T16 | ✅ | E2E 异步失败不提交结果/overlay/script/selection；单测失败 partial state；Recipe undo/redo |
| T17 | ✅ | E2E Pocket/Interactions 工具切换、Results 宽表/CSV/overlay 独立显隐、隐藏 overlay 与删除结果后 overlay/结果相互独立；单测 `focusResultRow` 只调用 viewer.focusSelection 不改 `(sele)` |
| T18 | ✅ / ⏳ | Pocket/Interactions 参数、单位、几何启发式算法可追溯：独立 Python 标准库脚本 `tests/oracle/pocket_interactions_oracle.py`（不 import `src/`）按 5 Å heavy-atom/byres 与 4.0/3.5/4.0 Å 阈值从 `tests/e2e/fixtures/1hsg.pdb` 重算，冻结为 `tests/oracle/pocket-interactions-oracle.json`；`pocket-interactions-oracle.test.ts` 对生产 `pocket resn MK1, 5` / `interactions resn MK1, 5` 逐行对拍：pocket 33 行/236 原子（首行 `ASP 25 B 2.63`、末行 `LEU 76 B 4.96`），Interactions 26 条（Salt bridge candidate 4 / H-bond candidate 2 / Hydrophobic candidate 20，overlay 45 原子），行顺序、行值、行成员数、距离两端原子（按原子对复算 `distance_A`）、provenance/参数/单位/警告与 oracle 完全一致；PyMOL 无同名 pocket 算法，仍标 extension、非 exact；align/Superpose 属阶段 6（P1） |
| T19 | ✅ | 新增 E2E：保存项目→修改坐标文本→新建→重开，旧结果状态 `stale`、Results 显示 Stale 与重跑提示；单测覆盖 stale 判定 |
| T20 | ✅ / ⏳ | 项目 JSON 保存/新建/重载往返（E2E/单测，恢复 objects/selections/named/results/overlays/照明/鼠标预设，script 历史不持久化）；**PML 导出/导入属阶段 6 P1，未实现** |
| T21 | ◐ | Lighting 预设/背景保存重载 E2E；现有 `palette, lighting, project save/new/reopen and PNG capture` 用例断言 Capture PNG 输出为真实 2× PNG（IHDR 宽高 = canvas 尺寸 × 2）、左上角背景像素为白（RGB 三通道均 ≥ 243，捕获前背景设为 `#e2e8f0`，仅输出 PNG 使用 white override）、捕获后视口背景保持 `#e2e8f0`，并校验 PNG 签名与大小 >10 KB、捕获后模态关闭；无“假 ray”承诺；测试环境 SwiftShader，无 GPU 硬件降级路径与高质量 ray 质量对照（环境边界保留） |
| T22 | ✅ | 新增 T22 生命周期基准（5 轮 4HHB 加载/删除、4 对象 8811 atoms、delete all、viewer unmount/remount 2 轮）：canvas 计数 1→0→1、pageErrors 空、JS heap 数据见上；仅 JS heap，无 GPU 显存指标，SwiftShader 耗时非通用性能 |
| T23 | ✅ | 真实浏览器 E2E：Modern 单击原生聚焦/高亮不写 sele、空白重置相机、Shift+点击加入；PyMOL 单击切换 sele、250ms 双击回滚且不留多余 Undo；共享导航（左拖旋转/中键或 Shift+左拖平移/滚轮/右键菜单） |
| T24 | ✅ | E2E 非空选区 HUD 显示 33 res/236 atoms，HUD 操作与右栏一致，清空选择后隐藏 |
| T25 | ✅ | E2E 右键配体残基 MK1 B:902 打开 Interactions 且不改选区（45 atoms/1 res），右键口袋不改结果；Measure 悬停 Cartoon 磁吸 CA 标签、click 采纳；隐藏原子后无磁吸；X-Ray 预览在 `hide everything` 后立即清除（E2E 断言 xrayRefs=0）；48px CA 回退单测 |
| T26 | ✅ | E2E Results 抽屉展开时右栏 ASHLC 隐藏 Chain A、移除 Rep Chip、恢复 Cartoon，结果表保持可见且内容不变 |
| T27 | ✅ | E2E Recipe `ligand-pocket-view` 运行、颜色/选区、Classic/white、ghost echo `bg_color white`、Script 输出、单步 Undo/Redo 与 script 历史不变 |


### §19.2 11 条 MVP 硬门禁对照

| # | 闸门（plan §19.2） | 可复核证据 |
| --- | --- | --- |
| 1 | 实际加载 PDB 和 mmCIF，不使用静态蛋白质图片替代渲染 | E2E `core-flows` 打开真实 app，`viewerReady` 来自真实 Mol* 挂载，加载 1hsg.pdb（1686 atoms/326 res）与 1hsg.cif 为两个对象并执行 §13.1 脚本；`stage5-fixtures-and-boundaries` 再加载 1ubq/4hhb/alt_ins/multimodel；无静态图替代路径 |
| 2 | Domain Store 单向投影至 Mol*，无双权威状态同步死锁 | `src/stores/session.ts` 是 `DomainState` 唯一写点，`viewer.project(...)` 单向投影；`session.test.ts` 校验对象同步、失败回滚与 undo/redo 后重新投影；`adapter-mouse/adapter-picking-capture/adapter-pointer` 单测校验 viewer 回调只回传意图由 session 提交；20 条 E2E 全流程无死锁/挂起 |
| 3 | Selection HUD、右栏 ASHLC、CLI、Recipes、序列、3D 拾取共享同一 AtomSet 与命令系统 | E2E `sequence/3D selection, HUD, ASHLC and named selection editing share one AtomSet`（T03）与 HUD/右栏一致用例；`selection-hud.dom.test.tsx` 8 项；选择 oracle 125 查询；Recipe 单步撤销/重做 E2E |
| 4 | P0 声明兼容的表达式通过固定 PyMOL 版原子级对照；未通过者降级或禁用 | 固定 PyMOL 3.2.0a：`selection-oracle.json` 6 fixture/125 查询经真实 `loadTextInternal` 路径全部 Jaccard=1；`command-oracle.json` 32 场景/120 命令计数与 SHA-256 对照；`support-matrix.test.ts` 校验参数级四等级。`neighbor/bound_to` 标 approximate（4HHB HEM FE–N 已知差异），容错语法标 extension，`beyond` 标 unsupported 并显式报错 |
| 5 | show/hide/show_as（含 Surface 局部补丁）、overpaint、enable/disable 的画面与业务状态一致 | `display-commands.test.ts` 校验重复 show 幂等、重叠选区并/差集、Surface 单 mask 局部补丁；E2E `core-flows` §13.1 校验 `show surface, pocket` 后 pocket 行 surface active 与真实场景，`disable/enable` 保留表示与命名选择；`interactions-and-delivery` 校验 surface patch 工具流程。overpaint 由 `molstarAdapter.ts` 投影变换实现；未做逐像素回归采样（见已知限制） |
| 6 | Modern / PyMOL Classic 鼠标预设切换正常，双击零延迟防冲突通过 E2E | `mouse-presets.spec.ts` 真实浏览器 E2E（T23）：Modern 单击原生聚焦/高亮且不写 sele、空白重置相机、Shift+点击加入；PyMOL 单击按粒度切换 sele、250ms 内双击回滚且无多余 Undo；两预设共享导航 |
| 7 | CLI 参数级补全、历史、幽灵回显、错误位置、异步顺序与键盘焦点通过 E2E | `core-flows` CLI 用例：参数级补全、History 回填、ArrowUp、ghost echo、未知命令错误且不提交；`shortcuts-and-visibility` 验证输入框内快捷键不触发；CLI E2E 覆盖补全/History 键盘焦点流；解析错误带 `CommandParseError.position`，选择表达式错误单测断言 `at position N`（`selection.test.ts`） |
| 8 | 磁吸测量结果通过独立计算验证，Results 宽表支持定位、隐藏 overlay 和删除 | `geometry.test.ts` 4 项欧氏距离/夹角/二面角独立公式；`session.test.ts` T13 2/3/4 picks、取消/切换与 `focusResultRow`；E2E `core-flows` 真实磁吸完成 Distance/Angle/Dihedral 并校验结果与 `°` overlay；`interactions-and-delivery` 校验 Results 宽表、CSV、隐藏/恢复 overlay、删除结果后 overlay 独立；`session.test.ts` 校验 `deleteResult` |
| 9 | 保存、重载、撤销、重做和截图通过回归测试；限制写入文档 | E2E `interactions-and-delivery` 项目保存/新建/重开与 PNG 截图用例；`core-flows` Recipe 单步 undo/redo；`session.test.ts` 项目 round-trip、打开失败回滚、stale；`stage5-fixtures-and-boundaries` T19 stale E2E；限制写入本文件、README 与 `docs/support-matrix.md` |
| 10 | 在约定浏览器和测试硬件记录性能、内存及资源释放数据 | T22 生命周期基准（`/tmp/mol24-bench/bench.log`）：5 轮 4HHB 加载/删除、4 对象 8811 atoms、delete all、viewer unmount/remount、JS heap、canvas 计数与 pageErrors；全套 E2E 在 Chromium 1440×900 DPR1/SwiftShader 2 核上的实际耗时见上；无 GPU 显存指标（写入已知限制） |
| 11 | README 包含启动方法、支持矩阵、科学限制、示例脚本及第三方许可说明 | `README.md` 含启动/开发命令、测试说明、兼容矩阵链接 `docs/support-matrix.md`、§13.1 操作示例、科学限制与第三方许可说明；矩阵覆盖全部注册命令并带 PyMOL 版本/oracle 脚本 |

### 已知限制与未验证项（阶段 5）

1. **4HHB HEM FE–N**：PyMOL 20 配位 N vs 纯 headless PDB fallback 0，已作为 oracle 负样本与 `KNOWN_DIVERGENCES` 固定；真实 Mol* 路径依赖 Mol* 键感知得到 20，因此 `neighbor`/`bound_to` 仅标 approximate，不声明 exact。阶段 5 不增加金属配位推断。
2. **容错扩展**：独立 `within`、`near_to`、4 段斜杠路径是 MolStudio extension，不是 PyMOL exact；`beyond` 为 unsupported 显式报错；兼容矩阵明确标注。
3. **T18**：Pocket/Interactions 是几何启发式（extension，非 exact），已由独立 stdlib 脚本按公开定义逐项对拍 1HSG（pocket 33 行/236 原子、interactions 26 条）并锁定行值、参数、单位、警告与 provenance；PyMOL 无同名算法可对照，不覆盖其他结构或正式电荷/角度模型；align/Superpose 属阶段 6。
4. **T21/T22**：T21 的 Capture PNG 已由 E2E 断言 2× 尺寸、左上白像素与捕获后视口背景保持；无 GPU 硬件与 ray 质量对照；T22 无 GPU 显存指标，SwiftShader 墙钟耗时只代表本机 2 核软件渲染。
5. **阶段 6（P1）**：Superpose、Clipping、Scenes、PML 导出/导入尚未实现，主 UI 不放可点占位；T20 仅项目 JSON 已验证。
6. **浏览器环境**：E2E 仅 Chromium 1440×900 DPR 1；小屏/触控视觉证据来自前序探针截图；无 Safari/Firefox 跨浏览器验证。4× PNG 截图与旧 dark 背景映射仅有代码/单测，未做 E2E。
7. **Oracle 复现**：固定 wheel 已记录在 `tests/oracle/README.md`；`neighbor`/`bound_to` 在 oracle JSON 中有 `KNOWN_DIVERGENCES` 说明，不能作为纯 PDB fallback 的 exact 承诺。
8. **调色板对齐的视觉影响**：为与 PyMOL 3.2 一致，UI 色板与 `color`/`set_color` 命令共用同一组 19 个更新的 hex，属于数据级颜色对齐；改前/改后实拍见上，未重新拍摄其他页面截图。
9. **画面一致性边界**：§19.2 第 5 条的 show/hide/overpaint/enable/disable 以真实 Mol* E2E 的表示/颜色/可见性状态与既有实拍核对，未做逐像素截图对比或自动像素采样；颜色是经同一 `COLOR_PALETTE` 数据投影到 Mol*。

## MOL-24-6-P1：阶段 6（P1 Superpose / Clipping / Scenes / PML）验证记录

> 本节是阶段 6 的验证记录（后续阶段 7/8 见文末），替代阶段 5 一节中「阶段 6（P1）尚未实现」「T20 PML 未实现」及相关 T01–T27 条目；阶段 5 中未在本节重述的既有边界与证据仍然适用。

### 基线与范围

- 工作树 `/home/agentuser/.dsh/bot/workspace/MolStudio-align-p1`，分支 `feat/align-p1`，基线 `c02a49e93ba8a3f94c573374ef576ea8eb6d366a`（阶段 5 PASS 提交），代码候选 `6c4a3be3adb0db7e43b02827abcfe320c5f5251c`。
- 实现 P1 四块：Superpose（mobile/reference、序列或显式原子对、Horn 四元数刚体拟合、预览/应用、匹配对表、变换前后 RMSD、过少/共线/重合对拒绝、恢复/撤销、Results `superpose` 结果与 provenance）、Clipping（near/far/slab/off、Fit all、Reset，映射 Mol* 相机裁剪，不改 AtomSet/Domain）、Scenes（capture/recall/rename/delete、场景文件导入导出与校验、相机/裁剪/光照/可见性/表示/背景快照，项目持久化）、PML 白名单子集（多行脚本编辑器、逐行结果、默认遇错停止并提交前缀、Atomic 整体回滚且一次 Undo、导出 `.pml`、省略/近似事件以注释记录、JSON 事件日志、禁止任意 Python）。左栏 Superpose/Clipping/Scenes 的 ComingSoon 占位替换为真实面板；窄屏 640px 以下不再隐藏这三项入口。
- 命令/兼容矩阵：`superpose`（extension）、`set`/`unset`（approximate，白名单 `stick_radius`/`orthoscopic`/`bg_rgb`）、`clip`（approximate，映射 Mol* near/far/slab）、`scene`（approximate，store/recall/rename/delete/list）、`script` 相关行为；`orient`/`turn`/`move`/`bg`/`copy` 已实现（approximate），`view`/`save`/`align` 仍 unsupported（显式报错、不提交）；`super`/`cealign` 仍 P2 未注册（Unknown command）。`src/app/commandCatalog.ts`、`docs/support-matrix.md` 与 registry/handlers 同步，`support-matrix.test.ts` 校验参数级兼容等级。

### 实际执行的命令与结果

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run typecheck` | exit 0 | `/tmp/mol24-6-p1/typecheck-final.log` |
| `npm test -- --run` | exit 0；`Test Files 18 passed (18)`、`Tests 187 passed (187)`，19.07s（新增 `p1-domain.test.ts` 7 项、`p1-session.test.ts` 18 项，共 25 项 P1 单测） | `/tmp/mol24-6-p1/unit-final.log` |
| `npm run build` | exit 0；3154 modules，9.37s；仅 chunk 体积提示 | `/tmp/mol24-6-p1/build-final.log` |
| `E2E_PORT=5290 npx playwright test` | `25 passed，16.0m，exit 0` | `/tmp/mol24-6-p1/e2e-final.log` |
| 改前/改后实拍采集 | 1440×900 与 390×844 各 6 组（改前 4 组、改后 6 组，共 20 张），脚本断言页面无 WebGL 错误 | `/tmp/mol24-6-p1/capture-before-*.log`、`/tmp/mol24-6-p1/capture-after-*.log` |

### 阶段 6 新增测试覆盖

- **Superpose 独立单测**（`src/tests/unit/p1-domain.test.ts`）：已知旋转/平移数值精度恢复；含噪声部分重叠保留残差 RMSD；镜像目标不产生反射；过少/重合/共线原子对拒绝；刚体变换逆/复合一致；裁剪参数 clamp/默认值；canonical clip 行与设置比较。
- **Session 单测**（`src/tests/unit/p1-session.test.ts`）：`set`/`unset` 白名单与错误；`clip` 范围校验；场景 store/recall/rename/delete/list；场景文件 round-trip 与篡改/缺对象拒绝；P1 视觉状态与场景随项目保存重载；序列 superpose 已知刚体恢复与 Undo；显式原子对 preview/apply 及过少/歧义拒绝；`superpose` 注册命令记为 extension 事件；场景 capture/recall 相机；PML 导出可重放、遗漏事件注释、导入校验；GUI 操作写入事件与 PML；10 残基截断 mobile 链对齐与拒绝统计；匹配原子不足 3 个显式报错；遇错停止/前缀提交/Atomic 回滚；PML 导入 preflight 与默认前缀/Atomic 回滚；GUI→PML→Domain 等价往返；项目重开恢复 clipping/scenes/camera/styles 并 recall。
- **真实浏览器 E2E**（`tests/e2e/stage6-p1-tools.spec.ts`，5 项）：Superpose 面板 preview/apply/result/overlay/restore/undo-redo/命令与序列联动；Clipping 面板与 `set`/`unset`/`clip` 驱动真实相机裁剪且不改 Domain；Scenes capture/recall/rename/export/import/delete、序列联动与 PML/事件日志 UI；Script 编辑器逐行结果、遇错停止前缀提交、Atomic 回滚与一次 Undo；Script 抽屉 GUI/CLI PML 导出在干净会话重放后 Domain 等价。

### T01–T27 状态更新（相对阶段 5 表）

- **T20 关闭**：项目 JSON 保存/重载继续通过；PML 导出/导入与脚本编辑器已实现并由单测 + E2E 覆盖，阶段 5 的「PML 未实现」条目作废。
- **T18 补充**：Superpose 已实现，但为 MolStudio extension（序列对齐或显式原子对 + Horn 四元数刚体拟合，独立合成变换单测验证），不宣称 PyMOL `super`/`cealign`/`align` 等价；`super`/`cealign` 仍 P2 未注册，`align` 显式 unsupported。
- **T14/T15/T16/T27 扩展**：Script 编辑器提供逐行错误位置、默认遇错停止与已提交前缀、Atomic 整体回滚、一次 Undo、白名单命令拒绝任意 Python；GUI/CLI 成功操作记录为等价 PML 并写入 Script/事件日志；Recipe 既有行为与 E2E 保持通过。
- **T01–T13、T17、T19、T21–T26**：阶段 5 状态与证据不变；其中项目保存/重载与 Undo/Redo 相关回归由阶段 6 单测/E2E 继续覆盖。
- **未变的环境边界**：T21 仍无 GPU 硬件/ray 质量对照；T22 仍只有 JS heap、无 GPU 显存；E2E 仍只跑 Chromium 1440×900 DPR 1（另 390×844 为实拍验证）。

### §19.2 11 条硬门禁复核（阶段 6 增量）

阶段 5 的 11 条门禁仍全部满足；本次增量复核：

1. 真实加载与渲染：阶段 6 E2E 继续在真实 Mol* 上执行，Superpose/Clipping/Scenes 均通过真实 viewer 投影与相机/裁剪状态断言。
2. Domain 单向投影：Clipping/Scenes 不改 AtomSet/Domain；Superpose 通过 session 提交并重新投影，Undo/Redo 与项目重开恢复原始/变换后坐标；25 条 E2E 无死锁/挂起。
3. 共享 AtomSet/命令系统：P1 命令与 GUI 面板共用 registry/handlers，`set/unset/clip/scene` 与脚本导入导出均经同一命令路径。
4. 兼容等级：未新增 exact 声明；P1 命令按实测标 approximate/extension/unsupported，`super`/`cealign` 保持未注册，`support-matrix.test.ts` 通过。
5. 画面/业务状态：Clipping 真实裁剪渲染、Scenes 真实恢复相机/表示、Superpose 匹配对表与 Results 一致，E2E 校验。
6. 鼠标预设：阶段 5 E2E 继续通过，未改动 Modern/PyMOL 预设语义。
7. CLI 参数级体验：脚本编辑器逐行结果/错误位置、默认停止与 Atomic 回滚；既有 CLI 补全/历史/ghost echo E2E 继续通过。
8. 测量独立验证：阶段 5 证据不变。
9. 保存/重载/撤销/重做/截图：新增 clipping/scenes/camera/styles/superpose 元数据持久化与场景 recall 单测/E2E；PNG 截图沿用既有 Capture 路径并通过回归。
10. 性能/内存：未改动加载路径；阶段 5 T22 基准与 25 条 E2E 墙钟记录见日志，仍无 GPU 显存指标。
11. README/支持矩阵/科学限制：`README.md`、`docs/support-matrix.md`、`docs/verification.md`、`docs/screenshots/README.md` 已同步；P1 的 extension/approximate/unsupported 边界与 PML 白名单限制已写明。

### 已知限制与未验证项（阶段 6）

1. **Superpose 非 PyMOL 等价**：采用序列对齐或显式原子对 + Horn 四元数刚体拟合（不反射），是 MolStudio extension；未与 PyMOL `super`/`cealign`/`align` 做数值对照，`super`/`cealign` 为 P2 未实现，`align`/`view`/`save` 显式 unsupported；`orient` 已实现（按选择主轴对齐相机，approximate）。
2. **Clipping 映射边界**：near/far/slab 映射到 Mol* 相机裁剪，不改变 AtomSet/Domain 数据；未做与 PyMOL `clip` 数值/画面逐项对照，标 approximate。
3. **Scenes 范围**：快照相机、裁剪、光照、stick 半径、背景、对象可见性/表示/颜色/标签；不等价于 PyMOL `.pse` 全量场景；场景文件带 checksum 与对象指纹校验，缺对象拒绝导入；不含轨迹/动画/多状态。
4. **PML 子集**：仅白名单命令；禁止任意 Python；I/O 类命令不承诺可回滚（JSON 事件日志记录）；无法等价表达的扩展/近似操作在导出中以注释标注；不宣称覆盖完整 PyMOL PML 语法。
5. **场景文件/PNG**：场景文件与现有 Capture PNG 均可用；未新增 PyMOL 原生 `.pse` 导出或场景动画。
6. **环境**：无 GPU，真实渲染使用 Chromium 默认软件 WebGL；E2E 只跑 Chromium，无 Safari/Firefox；2 核全量 E2E 耗时以最终日志为准；无 CI 门禁，验证靠本地命令与 Reviewer/Tester 复核。
7. **未做**：PyMOL 固定版本对 Superpose/Clipping/Scenes 的 oracle 对照（P2 的 `super`/`cealign` 亦未做）；未改 CI/部署/密钥；未引入新依赖。

### 阶段 6 实拍证据

改前/改后同数据、同视口、同 DPR 的 20 张真实渲染截图位于 `docs/screenshots/mol24-6-*.webp`，逐项变化、索引与证据边界见 `docs/screenshots/README.md` 的阶段 6 章节。

## MOL-24-7：阶段 7（浅色 UI 视觉与可用性收尾）验证记录

### 基线与范围

- 工作树 `/home/agentuser/.dsh/bot/workspace/MolStudio-align-p1-ui`，分支 `feat/align-p1-ui`，基线 `97d3caadd1aba2c33e6a3fa3f925a84abeea61cd`（阶段 6 修复 PASS），代码候选 `7091e42d194e5d9d496119da748f2b01c0b73d34`。
- 范围仅限 UI/交互细节与视觉收尾：工具面板打开时抑制左栏提示浮层；Superpose/Scenes 面板滚动区与底部说明固定；Superpose/Clipping/Scenes/Pocket/Interactions 空态改为紧凑引导卡片与可用 CTA；More 列表与紧凑控件触控尺寸（`.ms-seg__btn { min-width: 40px }`）；Pick 禁用控件 `title` 说明；键盘焦点停留在工具面板、Escape 返回工具轨、Scenes 重命名两级 Escape；390×844 Script 抽屉逐行结果与操作行布局。
- 不改 Domain/session 数据语义、命令与选择语法、P1 功能边界；不引入新依赖；不修改 CI/部署配置。

### 实际执行的命令与结果（阶段 7 报告）

- `pnpm typecheck`：exit 0。
- `pnpm test -- --run`：exit 0，`19 files / 204 tests`，23.1s（日志 `/tmp/mol24-7-ui/logs/unit-final.log`，记录来自 `980f69f`）。
- `pnpm build`：exit 0（仅既有 chunk 体积提示，日志 `/tmp/mol24-7-ui/logs/build-final.log`，在最终候选 `7091e42` 上复核）。
- 阶段 7 报告在 `980f69f253ac43052b6131823721bd429bebd7df` 上的真实浏览器 E2E：阶段 6 用例 `5 passed`（2.4m）；完整 25 条 `25 passed`，16.8m（日志与逐项数据见仓库外 `obs-molstudio/designer-stage7/manifest.md`）。
- `7091e42` 相对 `980f69f` 仅追加 `.ms-seg__btn { min-width: 40px }` 一条 CSS；之后在 `7091e42` 上补跑 390×844 More 触控目标探针与 build 复核。最终 HEAD 上的完整 26 条 E2E 由阶段 8 统一重跑。

### 阶段 7 量测摘要（headless Chromium 1248 + 真实 Mol*，DPR 1）

- 工具面板打开时左栏提示浮层被抑制；1440×900 Superpose/result-open、Clipping 与 390×844 Superpose 中不再遮挡 Mobile/Mode 控件，关闭面板后恢复。
- Superpose 面板 body 可见高度 372/444，footer note 位于 592–676 且在面板底 676 内；Scenes 面板底由 792 降至 767，列表滚动与底部说明完整。
- 空态：Superpose 的 Empty 状态由完整禁用表单改为 `No structures yet` 卡片 + `Open PDB…` 可用 CTA，执行后真实加载 1HSG；Clipping/Pocket/Interactions/Scenes 等空态不再呈现不可用表单。
- 键盘：工具面板内 Tab 6 次焦点不离开面板；Escape 返回左工具轨；Scenes 重命名中第一次 Escape 取消并留在面板，第二次关闭面板。
- 触控/列表：1440×900 More 列表 19 项末项底 712、footer 顶 724（无重叠）；390×844 下 All 为 40×40、Clear filters 为 87×40；Pick 保留的 5 个禁用控件均有 `title` 说明。
- 390×844 Script 抽屉：3/3 条逐行结果完整可见（结果区 clientHeight 119.5），操作行右缘 336.2（≤342，无横向溢出）；改前仅首条结果部分可见。
- 全部探针 `errors: []`，无 WebGL/页面错误。

### 实拍与证据边界

- 仓库入库 10 组（20 张）`docs/screenshots/mol24-7-{before,after}-*.webp`（约 2.2 MB）：1440×900 的 Superpose 结果打开/滚动、Clipping、Scenes、Script、More、Superpose 空态，以及 390×844 的 Script/Scenes/Superpose；索引与逐项变化见 `docs/screenshots/README.md` 阶段 7 章节。
- 完整 31 组及采集脚本、量测原始记录保存在仓库外 `obs-molstudio/designer-stage7/`，未纳入 Git 以控制仓库体积；仓库内 10 组为代表性证据，不是逐像素视觉回归基线。
- 环境边界：headless Chromium 1248 + SwiftShader 软件 WebGL，无 GPU、无真实触屏/软键盘、无 Safari/Firefox、无屏幕阅读器；390×844 为桌面 Chromium 视口模拟，键盘/焦点/触控尺寸来自 Playwright 探针。
- 阶段 7 不改变 T01–T27 的功能判定或 §19.2 门禁结论；最终汇总见下节。

## MOL-24-8-FINAL：阶段 8 最终收尾验证记录

### 基线与最终改动

- 工作树 `/home/agentuser/.dsh/bot/workspace/MolStudio-align-final`，分支 `feat/align-final`，基线 `7091e42d194e5d9d496119da748f2b01c0b73d34`（阶段 7 收尾）。
- 代码/测试提交 `bb031c2ee8c8c49e8daf83d59f2a1ba4bb1c7ef9`（`5 files changed, 322 insertions(+), 4 deletions(-)`）；其后仅追加文档与 `docs/screenshots/mol24-7-*.webp`（最终 HEAD 与本记录由 Chief 统一发布，本地不 push、不开 PR、不合并）。
- 改动范围：
  1. **清理死占位文案**：`src/components/sequence/SequenceBar.tsx` 的 1D 轨道 `aria-label`/`title` 由“1D analysis track placeholder …”改为准确的只读说明（列出活跃 result/selection markers；sequence annotations 未实现）；非文档代码/测试全仓扫描 `engine pending` / `coming soon` / `placeholder`，除该处外仅剩表单输入 `placeholder` 属性与 CSS 伪元素类名，保留不动。
  2. **旧项目加载保护**：`superposeRun.ts` 导出 `superposeRewriteError`；`session.ts` 的 `openProjectFile` 在解析后、提交 `this.domain` 前对所有带 `superpose` 元数据的对象校验坐标源是否可改写，失败（如多模型 PDB/mmCIF）时抛出明确错误并保持当前项目/视图不变；`Header.tsx` 通过既有 `safeCall` 以 `Open project: <error>` toast 展示文案。`viewerSourceFor` 不再静默回退；此处只把已存在的 `viewerSourceFor` 抛错接到加载入口 UI，未改其他 session 逻辑。
  3. **回归测试**：`src/tests/unit/session.test.ts` 新增旧多模型项目对 Superpose 元数据的拒绝用例（单测 19 files / 205 tests）；`tests/e2e/stage6-p1-tools.spec.ts` 新增真实浏览器用例，覆盖①非恒等 Superpose 拟合后真实 viewer 坐标与 Domain 一致，②多模型 PDB 与 CIF 拒绝且 Domain/结果/事件/viewer 坐标均不变，③携带 Superpose 元数据的旧多模型项目加载显示 `toast-ui` 错误、当前项目与 viewer 坐标不变；该新增用例不含 Undo/Redo 断言，Superpose 的撤销/重做恢复由同 spec 第 1 条 `superpose panel: preview, apply, result, overlay, restore, undo/redo, command & sequence overlay` 覆盖；E2E 共 26 条（8 spec）。
  4. **文档与截图**：同步 `README.md`、`docs/verification.md`、`docs/screenshots/README.md`、`docs/support-matrix.md`；将阶段 7 的 10 组（20 张）改前/改后实拍纳入仓库。
- 上述改动不引入新依赖，不改变 P1 命令语义、选择语法、鼠标预设、测量/结果/项目格式（除加载前校验），P2/P3 仍不做。

### 阶段 1–7 交付总览

| 阶段 / 批次 | 交付内容 | 证代码候选 / 证据 |
| --- | --- | --- |
| 阶段 1–2：v0.4 集成与收尾（MOL-01/02/04/04b/07/07b/07c） | 真实 Mol* 引擎层、UI 层、§13.1 工作流、3D overlay 标签避让、空态/Measure/面板避让与文档收尾；删 demo 路径，浅色化前基线 | merge `2dd8e48` → 收尾 `aa2e1d2`；MOL-07c 时 4 files/38 单测、8 条 E2E（8.7m/8.1m）；历史快照见前文 MOL-07c 与 Light UI 章节 |
| 阶段 3–4：Light UI 重设计与终审（MOL-15/16/17/20/21/22） | 全白浅色主题、HUD/视图控制避让、甜点修复与终版复拍；10 条 E2E、45 条单测、build 通过 | `16a66a7`；日志 `/tmp/mol22/e2e.log`；14 张 `light-*.webp` |
| 阶段 5：P0 硬门禁与 PyMOL oracle（MOL-24-5） | 125 条选择 oracle、32 场景/120 命令 oracle、独立 pocket/interactions 几何 oracle、T01–T27/§19.2 对照、T22 生命周期基准、双鼠标预设 E2E、调色板对齐 | `e6abc16` + 测试候选 `4372192`；16 files/161 tests、20 E2E 13.8m；T18/T21 收尾见阶段 5 章节 |
| 阶段 6：P1 Superpose / Clipping / Scenes / PML（MOL-24-6-P1） | 四个 P1 模块与三个真实面板（移除 ComingSoon 占位）、场景/项目持久化、PML 白名单子集与 Script 编辑器；修复 B1/B2（不可改写源拒绝、未闭合引号/续行解析） | 实现 `6c4a3be`，修复 `97d3caa`；19 files/204 tests、阶段 6 5 E2E、完整 25 E2E 16.0m（`6c4a3be`）；20 张 `mol24-6-*.webp` |
| 阶段 7：浅色 UI 视觉/可用性收尾（MOL-24-7） | 浮层抑制、面板滚动/底栏、空态卡片与 CTA、触控目标 40×40、焦点/Escape、390 Script 抽屉；10 组实拍入库 | 候选 `7091e42`（基线 `97d3caa`）；`980f69f` 上 19 files/204 tests、build exit 0、25 E2E 16.8m；完整 31 组在仓库外 obs 目录 |
| 阶段 8：最终收尾（MOL-24-8-FINAL） | SequenceBar 占位文案清理、旧项目 Superpose 源预校验与 UI 提示、单测 + 真实浏览器回归、文档/截图同步、最终全量门禁 | 代码/测试 `bb031c2` + 文档提交；单测 19 files/205 tests、E2E 26 条（最终门禁日志 `/tmp/mol24-8-final/`，见 PR 正文） |

### T01–T27 最终状态表

状态：✅ 已验证；◐ 已验证但存在明确环境/方法边界。最终状态由阶段 5 基线 + 阶段 6/7/8 增量合并；未逐项重跑的历史证据见对应阶段章节与阶段 5 日志。

| 编号 | 最终状态 | 最终证据与边界 |
| --- | --- | --- |
| T01 | ✅ | Header/⌘K 与核心布局（E2E `core-flows`、`light-theme`）；Header 无传统菜单栏 |
| T02 | ✅ | 真实加载 PDB/mmCIF、稳定对象 ID、多对象删除；阶段 5 扩展 alt_ins/multimodel；阶段 8 旧多模型项目加载拒绝且原项目不变 |
| T03 | ✅ | Sequence/3D/CLI 选区一致（E2E）；125 条 PyMOL oracle 真实 Mol* 路径 Jaccard=1；共享 AtomSet 单测/会话测试 |
| T04 | ✅ | 命名选择嵌套、重命名、删除与引用保留（E2E） |
| T05 | ✅ | 6 fixtures / 125 选择查询 oracle 全部 Jaccard=1；`neighbor`/`bound_to` 按矩阵标 approximate（4HHB HEM FE–N 已知差异）；容错扩展标 extension，`beyond` unsupported |
| T06 | ✅ | `alt_ins.pdb` 真实加载 altloc 仅 A、`resi 2A`；多模型 PDB/mmCIF 仅首模型 + 警告；阶段 8 对 Superpose 不可改写源显式拒绝 |
| T07 | ✅ | `display-commands.test.ts`：同目标 show 幂等、无重复 undo |
| T08 | ✅ | 重叠选区并/差集单测；E2E Surface 局部补丁（pocket 33/236） |
| T09 | ✅ | `color all` 后局部覆盖保留；PyMOL 调色板 19 swatch 对齐（blue #0000ff、gray80 #cecece 等），改前/改后色板实拍 |
| T10 | ✅ | E2E disable 保留表示/命名选择、enable 恢复 |
| T11 | ✅ | E2E HUD Show/Color 与右栏 ASHLC 一致、无作用域误操作 |
| T12 | ✅ | `selection-hud.dom.test.tsx` 8 项；E2E Escape/外部点击/草稿重置与键盘清除选区保留 |
| T13 | ✅ | 独立坐标公式单测 4 项 + 会话 2/3/4 picks/取消/切换；真实浏览器 E2E Distance、3 点 Angle、4 点 Dihedral 结果与 overlay |
| T14 | ✅ | 未知命令/unsupported 不提交 + parser 单测；阶段 6 Script 逐行错误位置与停止/回滚；阶段 7 空态/提示边界 |
| T15 | ✅ | E2E 参数补全、Esc、History 回填、ArrowUp、ghost echo、输入框内快捷键不触发；DOM 焦点路径单测 |
| T16 | ✅ | 异步失败不提交结果/overlay/script/selection；失败 partial state、Recipe undo/redo；阶段 6 Atomic 回滚与一次 Undo |
| T17 | ✅ | Pocket/Interactions 工具切换、Results 宽表/CSV/overlay 独立显隐；`focusResultRow` 只聚焦不改 `(sele)` |
| T18 | ✅ / extension | 独立 stdlib Python oracle 逐项对拍 1HSG（pocket 33 行/236 原子、interactions 26 条 Salt bridge candidate 4/H-bond candidate 2/Hydrophobic candidate 20、overlay 45 原子）；Superpose 为 MolStudio extension（阶段 6/8 单测 + 真实 viewer 坐标 E2E），不对比 PyMOL `super`/`cealign` |
| T19 | ✅ | 保存项目→改坐标→新建→重开旧结果 `stale`、Results 显示 Stale 与提示；P1 项目持久化；阶段 8 旧项目非法 Superpose 源预校验 |
| T20 | ✅ | 项目 JSON 保存/重载与 PML 白名单子集导出/导入、Script 编辑器、逐行结果/回滚/一次 Undo；不承诺完整 PyMOL PML/PSE 语法 |
| T21 | ◐ | Capture PNG 2× 尺寸/左上白像素/捕获后背景恢复 E2E；无 GPU 硬件与 ray 质量对照；4× 仅单测/代码路径；环境边界保留 |
| T22 | ✅ | T22 生命周期基准（5 轮 4HHB、4 对象 8811 atoms、unmount/remount、JS heap、canvas 计数、pageErrors）；仅 JS heap，无 GPU 显存指标，SwiftShader 墙钟非通用性能 |
| T23 | ✅ | 真实浏览器 E2E：Modern 单击原生聚焦不写 sele/空白重置/Shift 加入；PyMOL 单击切换 sele、250ms 双击回滚无多余 Undo；共享导航 |
| T24 | ✅ | 非空选区 HUD 33 res/236 atoms；HUD 操作与右栏一致，清空选择后隐藏 |
| T25 | ✅ | 右键配体/口袋不改选区/结果；Measure 磁吸 CA、隐藏原子无磁吸、X-Ray 预览清除；48px CA 回退单测 |
| T26 | ✅ | Results 抽屉展开时右栏 ASHLC/Rep Chip 可并行操作且结果表内容不变（E2E） |
| T27 | ✅ | Recipe `ligand-pocket-view` 运行、颜色/选区/Classic/white、ghost echo、Script 输出、Undo/Redo 与脚本历史；阶段 6 Script/PML 回归通过 |

### §19.2 11 条 MVP 硬门禁最终对照

| # | 门禁（plan §19.2） | 可复核证据与边界 |
| --- | --- | --- |
| 1 | 实际加载 PDB 和 mmCIF，不用静态图片替代渲染 | 真实 Mol* 加载 1hsg.pdb/1hsg.cif 与 1ubq/4hhb/alt_ins/multimodel；阶段 6/8 Superpose 直接读取真实 viewer 投影坐标；无静态图替代路径 |
| 2 | Domain Store 单向投影至 Mol*，无同步死锁 | `session.ts` 是 Domain 唯一写点、`viewer.project` 单向投影；阶段 8 在提交 `this.domain` 前校验旧项目 Superpose 源，失败保持旧状态；26 条 E2E 无死锁/挂起 |
| 3 | HUD、ASHLC、CLI、Recipes、序列、3D 拾取共享同一 AtomSet/命令系统 | 选区一致性 E2E、HUD DOM 8 项、125 条 oracle、Pocket/Interactions/Recipe 用例；P1 面板共用同一 registry/session 路径 |
| 4 | P0 声明兼容表达式经固定 PyMOL 版原子级对照；未通过者降级/禁用 | PyMOL 3.2.0a 125 选择查询 Jaccard=1、32 场景/120 命令计数与哈希对照；`support-matrix.test.ts` 校验四等级；`neighbor/bound_to` approximate、扩展语法 extension、`beyond` unsupported；P1 未新增 exact 声明 |
| 5 | show/hide/show_as（含 Surface 局部补丁）、overpaint、enable/disable 画面与业务状态一致 | `display-commands.test.ts` 幂等/并差集/单 mask 补丁；E2E §13.1、Surface、disable/enable 保留表示与命名选择；阶段 7 人工实拍复核（非逐像素自动回归） |
| 6 | Modern/PyMOL Classic 预设切换与 250ms 双击零冲突通过 E2E | `mouse-presets.spec.ts` 4 条真实浏览器 E2E（T23）继续通过；阶段 5/6/7/8 未改变预设语义 |
| 7 | CLI 参数级补全、历史、幽灵回显、错误位置、异步顺序与键盘焦点通过 E2E | `core-flows` CLI 用例、`shortcuts-and-visibility` 输入框内快捷键、`CommandParseError.position` 单测；阶段 6 Script 逐行错误位置/停止/Atomic 回滚；阶段 8 回归通过 |
| 8 | 磁吸测量结果独立计算验证，Results 宽表定位/隐藏/删除 | `geometry.test.ts` 4 项独立公式；会话 T13；E2E Distance/Angle/Dihedral；Results 宽表/CSV/overlay/删除独立（`interactions-and-delivery`） |
| 9 | 保存、重载、撤销、重做和截图回归测试；限制写入文档 | 项目 round-trip（含 clipping/scenes/camera/styles/superpose）、stale、打开失败回滚、旧项目预校验单测/E2E；Capture 2×+white E2E；限制写入 README/verification/support-matrix/screenshots README |
| 10 | 约定浏览器与测试硬件记录性能、内存及资源释放 | T22 基准（4HHB 5 轮、4 对象 8811 atoms、unmount/remount、JS heap 32.96→41.01 MB、空场景 35.91/38.60 MB、canvas 1→0→1、pageErrors 空）；SwiftShader 2 核墙钟与截图耗时见阶段 5–8；无 GPU 显存/无 CI，已写入限制 |
| 11 | README 含启动、支持矩阵、科学限制、示例脚本、第三方许可 | README 启动/测试命令、§13.1 脚本、支持矩阵链接、科学限制、第三方许可；support-matrix 覆盖全部注册命令并标 exact/approximate/extension/unsupported；阶段 8 同步旧项目 Superpose 源拒绝边界 |

### 性能、内存、发布与已知限制

- **性能/内存**：2 核 AMD EPYC 9K65、无 GPU、Chromium 1248 + SwiftShader 软件 WebGL；T22 5 轮 4HHB（4779 atoms）加载/删除 load 201–2133 ms、delete 175–4051 ms，空场景 canvas 恒 1；循环后 JS heap 32.96→41.01 MB，`newProject` 后 35.91 MB；4 对象 8811 atoms deleteAll 692 ms 后堆 38.60 MB；viewer unmount 后 canvas 0、remount 后恢复 1；仅 JS heap，无 GPU 显存指标。阶段 5 全量 E2E 20 passed/13.8m；阶段 6 完整 25 passed/16.0m（`6c4a3be`）、阶段 6 单 spec 5 passed/2.1m（`97d3caa`）；阶段 7 完整 25 passed/16.8m（`980f69f`）；阶段 8 最终 26 条 E2E `26 passed (17.8m)`（日志 `/tmp/mol24-8-final/e2e.log`，结果见本文件最终门禁表）。PNG 截图 1× 约 20–25 秒、2× 约 1–2 分钟（软件渲染）。
- **发布**：仓库 `2333sky/MolStudio`；修复/文档在 `feat/align-final` 本地提交，由 Chief 经 GitHub API 推送、更新 PR/合并与发布；演示站 `https://2333sky.github.io/MolStudio/`（`gh-pages` 分支），最终版本需由 Chief 在合并后更新；本工作树不 push、不合并。无 CI 配置，验收依赖本地命令 + Reviewer/Tester 独立复核。
- **已知限制**：
  1. **环境**：无 GPU 硬件与 ray 质量对照；E2E 仅 Chromium（1440×900 DPR 1；390×844 为 headless 视口模拟与实拍，无真实触屏/软键盘/跨浏览器/屏幕阅读器）。无 CI 门禁。
  2. **P1 边界**：Superpose 为 extension（非 PyMOL `super`/`cealign`/`align` 等价），仅支持可改写 PDB/mmCIF 源，多模型/坐标行不匹配源被显式拒绝；Clipping 映射 Mol* 相机近似（非 PyMOL `clip` 数值/像素对照）；Scenes 快照范围有限（不含 `.pse` 全量/轨迹/动画）；PML 仅白名单子集、禁止任意 Python、I/O 不承诺回滚；`orient`/`turn`/`move`/`bg`/`copy` 已实现，`view`/`save`/`align` unsupported，`super`/`cealign` 为 P2 未注册。
  3. **P2/P3**：SASA、密度、轨迹、校验、突变、`send to` 等不做；主 UI 不提供可点占位（阶段 6 已移除 P1 ComingSoon 占位，阶段 8 清理最后死占位文案）。
  4. **视觉证据**：阶段 7 仓库只收录 10/31 组代表性实拍，其余在仓库外；人工逐项量测 + 改前/改后实拍，不是逐像素自动回归；画面一致性以状态断言与实拍核对（§19.2-5 边界）。
  5. **性能数字**：仅本机 2 核 SwiftShader 墙钟与 JS heap，不代表桌面 GPU 或通用性能；无 GPU 内存指标。

### 最终门禁

执行时间 2026-12-18 07:47–08:06（Asia/Shanghai），对象为代码/测试提交 `bb031c2ee8c8c49e8daf83d59f2a1ba4bb1c7ef9` 加上文档终稿工作树；随后追加的最终 HEAD 提交仅含文档与截图，不改动 `src/`、`tests/` 或构建配置。日志目录 `/tmp/mol24-8-final/`（原始输出）：

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `pnpm typecheck` | exit 0，`tsc --noEmit` 无错误 | `/tmp/mol24-8-final/typecheck.log` |
| `pnpm test -- --run` | exit 0，`Test Files 19 passed (19)`、`Tests 205 passed (205)`，`Duration 24.17s` | `/tmp/mol24-8-final/unit.log` |
| `pnpm build` | exit 0，`built in 10.19s`（仅既有 chunk >2500 kB 提示，无错误） | `/tmp/mol24-8-final/build.log` |
| `E2E_PORT=5293 npx playwright test --reporter=list` | exit 0，`26 passed (17.8m)`（1 worker，真实 Chromium + Mol*） | `/tmp/mol24-8-final/e2e.log` |

- E2E 第 26 条为阶段 8 新增回归：`superpose rewrites real viewer coordinates for a non-identity fit and rejects multi-model PDB/mmCIF without mutation`（16.3s），覆盖非恒等拟合后真实 viewer 坐标与 Domain 一致、多模型 PDB/mmCIF 拒绝且 Domain/结果/事件/viewer 坐标不变、携带 Superpose 元数据的旧多模型项目加载 toast 文案与项目/viewer 不变；该用例不含 Undo/Redo 断言，Superpose 撤销/重做恢复由同 spec 第 1 条覆盖。
- 文档提交后另在最终 HEAD 上复跑 `pnpm typecheck` 与 `pnpm test -- --run` 作为文档-only diff 的快速复核，输出记录在 PR 正文；全量 E2E 不因文档改动重跑。最终 HEAD SHA、`git status` 与四项状态在 PR 正文和群里给出。

## 深度 Review 修复批次（qoder/general-session-4qdo7a）

对象：`feat/align-final` 单提交 `b892a1e`（基线 `f3fb4f1`）的深度审查发现；修复提交在 outcome 分支 `qoder/general-session-4qdo7a` 上，由维护者合并进 PR。

### 修复清单

- **H1 lockfile**：`package-lock.json` 中 544 处 `resolved` 由私有镜像 `http://mirrors.tencentyun.com/npm/` 改写为 `https://registry.npmjs.org/`（版本与 integrity 不变）；改写后 `npm ci` exit 0 实测通过。
- **性能**：
  1. `cloneDomain`（`src/domain/state.ts`）改为结构共享：atoms/byKey/bonds/chains/ligandInstances 视为不可变直接共享，仅克隆 superpose.transform 与对象包装；配合 `applyTransformToAtoms`（`src/domain/rigid.ts`）改为 copy-on-write（返回新数组，不再原地改坐标），undo 历史不再每步深拷贝全部原子。
  2. `structureSignature` 增加以 atoms 数组引用为键的 WeakMap 缓存（bonds 引用复核），避免 stale 判定重复哈希。
  3. `groupPolymerResidues`（`src/domain/superpose.ts`）由 O(n²) 改单遍 O(n)，altloc 偏好语义不变。
  4. `maxCrossSection`（`src/domain/rigid.ts`）n≤32 保留精确三重循环，n>32 用 O(n) 最远点启发式（共线判定仍正确）。
  5. `distance` 多原子最近对（`src/commands/handlers/analysis.ts` `closestPairBetween`）由 O(n×m) 暴力改空间网格 + 扩环搜索，含稀疏网格回退；单测对拍随机点集与暴力最小距离一致。
  6. Mol* adapter（`src/engine/molstarAdapter.ts`）：对象节点改逐表示（per-kind）签名 diff，mask/颜色变化只重建受影响表示；加载时预建 `structureKeyIndex`（base key → unit/element），`lociForStructure` 走索引快路径；overlay 定时器在 `document.hidden` 时跳过重投影。
  7. 键推断网格 `GRID_CELL` 2.4→3.4（`src/domain/bonds.ts`），覆盖 I–I 最大键长阈值 3.30 Å，修复重元素跨胞漏键。
- **语义**：
  1. 选择算子 `protein` 不再等价 `polymer`：polymer 残基含 CA 原子视为蛋白残基（CA 启发式真子集），新增 AST/format/求值与单测（合成蛋白+核酸 fixture）；support-matrix 标 approximate（oracle 无核酸 fixture，未做 PyMOL 对照）。
  2. `resi` 负数区间（如 `resi -5--1`）解析修复；原“负数区间报错”单测断言更新为支持。
  3. `delete <命名选择>` 大小写不敏感解析（与 `select` 一致，精确匹配优先）。
  4. `label` 模板替换改函数 replacer，字段值中的 `$&` 等不再被 String.replace 展开。
  5. `parsePdbSegi` 只扫首模型，重复 serial 保留首个（与首模型加载语义一致）。
  6. 测量 overlay 标签按当前坐标实时重算（`src/stores/derive.ts`），superpose 等变换后不再显示过期数值；原子缺失/几何退化回退存储值。
  7. PML 导出头部改为 MolStudio 超集声明，含扩展命令时列出 `NOT valid PyMOL` 提示行；命令行本身不变，MolStudio 内回放与 E2E 断言保持。
- **小项**：删除无引用的 `inferElement` 与 `currentSelectionOrError` 死代码；`mountViewer` 首个 stale-token 分支 best-effort 释放孤儿 adapter；场景 checksum 错误文案收敛（FNV 防损坏不防篡改）；`stripDuplicateSuffix` 重复键局限注释文档化。

### 门禁（修复后全量重跑）

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm ci`（lockfile 改写后） | exit 0 | `/tmp/npmci-verify.log` |
| `npm run typecheck` | exit 0，`tsc --noEmit` 无错误 | 会话输出 |
| `npx vitest run` | exit 0，`Test Files 20 passed (20)`、`Tests 213 passed (213)`（基线 205 + 新增 8） | `/tmp/vitest3.log` |
| `npm run build` | exit 0，`built in 10.94s`（仅既有 chunk >2500 kB 提示） | `/tmp/build2.log` |
| `npx playwright test` | exit 0，`26 passed (14.7m)`（1 worker，真实 Chromium + Mol*） | `/tmp/e2e2.log` |

- 新增单测 `src/tests/unit/review-fixes.test.ts`（8 项）：protein 真子集、segi 首模型、closestPairBetween 与暴力对拍及边界、测量标签实时重算/回退、delete 大小写、label `$&` 字面量；`p1-session.test.ts` PML 用例补充头部/扩展提示断言。
- 已知边界：`protein` 为 CA 启发式（无 CA 的残基不识别，如仅骨架 N/C 的截断残基）；`polymer.protein`/`polymer.nucleic` 仍 unsupported；closestPairBetween 在精确浮点并列时可能选不同原子对（fixture 无此情形）；AtomKey `#N` 重复后缀在 Mol* 侧仍折叠到首个匹配（已注释文档化，未改键格式）。

## 深度 Review 第二批修复（qoder/general-session-4qdo7a）

对象：第一批修复后仍存在的 5 项问题（项目打开事务、mmCIF 改写、原子身份对账、Atomic 副作用、多链歧义与基准）。

### 修复清单

1. **`openProjectFile` 事务化**（`src/stores/session.ts`）：不再先清空 viewer 再解析。先读文件并 `parseProjectJson`；与已提交 Domain/viewer 冲突的 id 用临时 `__project_probe__<id>` 探针解析（加载后立即移除，不写簿记、不投影、不动相机），非冲突 id 直接以最终 id 加载并在成功后保留——常见路径每结构只加载一次。全部解析与 `buildDomainFromProject`、Superpose 改写预校验通过后才提交 Domain；失败时移除直载对象、显式恢复打开前相机并 `requestViewerSync` 回滚场景，删除了旧的异步 `recoverViewerAfterProjectFailure`。
2. **mmCIF 坐标改写重写**（`src/domain/sourceTransform.ts`）：由按物理行 tileize 改为全文位置追踪 CIF 1.1 tokenizer（引号串、行首 `;` 多行文本、`#` 注释、空白无结构意义），按 `loop_` 列数消费 token；跨行记录、一行多记录、空行不再误判循环结束，`;` 文本内的假 `loop_`/tag 被忽略，`save_`/`stop_`/`global_`/`data_` 保留字正确终止循环；行内出现 tag/保留字或截断即显式报错。坐标以 `{start,end,text}` 原位替换，其余字节逐字保留。
3. **原子身份逐行对账**：新增 `atomIdentity`（`chain|resi|resn|name|altloc`）；`transformSourceCoordinates` 增加可选 `expectedIdentities` 参数，PDB 按固定列、mmCIF 按 auth/label 候选组合（容忍 Mol* 属性回退）做多集合对账，行数相同但原子不同的源被拒绝。`superposeRewriteError` 与 `viewerSourceFor` 均传入已加载原子身份；行数检查文案保持既有断言。
4. **Atomic Script 历史与即时副作用**：atomic 脚本内 `undo`/`redo` 显式报错并整批回滚（单命令与非原子脚本路径不受影响）；`focusAtoms`/`resetCamera`/`capturePng`/`openFilePicker` 在 atomic 批中延迟到提交成功后执行，失败批丢弃，非 atomic 保持立即执行。
5. **多链 Superpose 并列歧义**：`matchSequencePairs` 记录同分链对（`ambiguousChainPairs`），经 `SuperposePlan`/`SuperposePreview.warnings` 传到命令 warnings、结果行 warnings 与 Superpose 面板提示，建议改用显式原子对；仍确定性取首个（不破坏 4hhb 类同源多链用例）。
6. **新增基准** `tests/bench/domain.bench.ts`：双份 4HHB 加载、序列 Superpose apply/undo/redo 计时、含身份对账的源改写计时、`cloneDomain` 与 `serializeProject` 快照计时、CDP heap 与 pageErrors。

### 门禁

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npm run typecheck` | exit 0 | 会话输出 |
| `npx vitest run` | exit 0，`Test Files 21 passed (21)`、`Tests 231 passed (231)`（基线 213 + 新增 18） | 会话输出 |
| `npm run build` | exit 0，`built in 13.09s`（仅既有 chunk 提示） | `/tmp/build3.log` |
| `npx playwright test --config=playwright.bench.config.ts tests/bench/domain.bench.ts` | exit 0，1 passed (16.6s)；4HHB×2 加载 455/380 ms，Superpose apply 189.5 ms、undo 10.3 ms、redo 57.9 ms，改写中位 15.8 ms，cloneDomain ≤0.1 ms，serialize 中位 2.6 ms，heap Δ+12.04 MB，pageErrors 空；4hhb 真实触发 4 并列链对 warning | `/tmp/bench-domain.log` |
| `npx playwright test`（全量 E2E） | exit 0，`26 passed (16.7m)`（1 worker，真实 Chromium + Mol*；含 mmCIF 真实坐标 Superpose 身份对账、Atomic 回滚、项目重开） | `/tmp/e2e3.log` |
| `npx playwright test --config=playwright.bench.config.ts tests/bench/lifecycle.bench.ts`（回归复核） | exit 0，1 passed (1.0m)；5 轮加载/删除、4 对象 deleteAll 750 ms、unmount/remount 两轮 canvas 0→1、pageErrors 空 | `/tmp/bench-lifecycle2.log` |

- 新增单测 `src/tests/unit/review-fixes-2.test.ts`（18 项）：CIF tokenizer 跨行/一行多记录/空行/`;` 文本/引号/save_/stop_/global_/注释/截断/行内 tag、身份对账拒绝与 auth/label 回退、PDB 身份对账、多链并列歧义 warning 传播与无歧义不告警、atomic 内 undo 拒绝与整批回滚、单命令/非原子 undo 保留、focus/reset/png 延迟与失败丢弃、openProjectFile 单次加载/失败保相机保场景/碰撞 probe+单次重载。

## PyMOL 菜单对齐、序列多位点选择与着色几何保持（2026-12）

代码溯源：功能提交 `5dee0f2`（合并 `8771954`）与 `26e713b`（合并 `090ba35`）。

### 变更范围

1. **C 菜单层级对齐开源 PyMOL**：新增 `src/components/common/colorMenuTree.ts`（`buildColorMenu`，移植 `menu.py` 的 `mol_color` / `all_colors` 层级与三位色码）与 `ColorCascadeMenu.tsx`（钻取式导航、面包屑返回、混色指示）；移除旧实现 `ColorMenuContent.tsx` / `colorMenu.css`。`by rep` 经新增 API `session.colorRep(target, kind, color)` 实现：与 `masks[kind]` 求交集后着色，Script 回显 `color <color>, <kind> of <expr>`。
2. **L 菜单与标签模板**：标签项对齐 PyMOL `mol_labels`；label 模板解析支持完整 printf 格式规格（如 `%1.2f`），b-factor / occupancy 模板可用。
3. **序列栏选择语义**：单击选中整残基；Shift+单击按锚点→点击做范围选择（`resi lo-hi`）；Ctrl/Cmd+单击残基或链标识为加选（选择 mode `add`）。链按钮 tooltip 文案同步更新，相关 E2E 断言随之修订。
4. **Interactions 原生渲染**：经 Mol* `extensions/interactions`（ComputeContacts → InteractionsShape → ShapeRepresentation3D）渲染接触；Results 表新增 Angle (°) 列（donor–H···acceptor），提供 3D 键长标签开关；ligand / cutoff / showLabels 随项目持久化。
5. **工具面板视觉修订**：`panels.css` / `common.css` / `SelectionBuilder.css` 统一面板壳层、头部、选项卡、分段控件、表达式预览、滑杆填充（`--ms-range-pct`，由 `ClippingPanel` 内联设置）与滚动条样式。Pick / Clipping / Lighting / Recipes / Scenes / More / C 菜单逐面板真实浏览器截图核验，pageErrors 与 console error 均为 0。

### 缺陷修复与根因

1. **着色导致表示消失**：投影同步此前将颜色签名并入表示重建判定，颜色变化触发表示细胞重建，几何在更新窗口内被删除。修复：`molstarAdapter` 将 kind 签名拆为 `maskSignature` 与 `colorSignature`；`syncProjection` 仅在 mask / stickRadius 变化时重建表示，颜色变化只调用 `updateOverpaint()` 原位更新（`b.to(ref).update({layers})` 或增删 overpaint cell）。验证：探针脚本确认 `ms/proj/1hsg/cartoon/rep` 在连续 3 次着色后仍存在；E2E 断言三次 `color` 后 rep cell 与 `activeReps` 均保持。
2. **`by ss` loop 着色空匹配**：1HSG 的 coil 残基二级结构多为未指派（`ss ''`），原实现 `ss L` 匹配 0 原子，原子批（atomic）整体回滚。修复：loop 选择器改为 `ss L+''`，与 PyMOL `util.cbss` 一致。修复后 1HSG 实测 H/S/L+'' 分别着色 70 / 694 / 922 个原子。

### 测试

- 单元测试新增：级联菜单树结构 ×3、`colorRep` ×1（`molstar-native-ui.test.ts`）；序列范围、C 菜单、Interactions 标签/Angle 列相关用例随功能提交 `5dee0f2` 引入。
- E2E 新增：级联 C 菜单导航与九个颜色组；Ctrl/Cmd 加选（1→2→3 位点、普通单击回 1）与着色后 cartoon 持久化。

### 门禁（合并前，功能提交 26e713b）

| 命令 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| `npx vitest run` | exit 0，21 files / 238 tests passed |
| `npm run build` | exit 0，built in 8.75s（仅既有 chunk >2500 kB 提示） |
| `npx playwright test`（全量 29 条） | 首轮 27 passed / 2 failed，失败均为过期断言（链 tooltip 文案、`ss L` 空匹配，见上）；修订后定向重跑 `core-flows.spec.ts` 7/7 passed（3.4m）、`right-panel-selection-builder.spec.ts` 4/4 passed（41.8s），其余 22 条首轮已通过且不受修订影响 |

### 部署

- gh-pages 提交 `c6cb399`：`/pr5/` 子路径部署功能构建（`vite build --base=/MolStudio/pr5/`），根路径同步刷新为同一代码；`/pr4/` 历史预览保留。
- 线上冒烟（curl）：`/MolStudio/`、`/MolStudio/pr5/` 及两者入口 JS/CSS 资产均 HTTP 200。
- 证据边界：浏览器内验证均在 CI 沙箱真实 Chromium + SwiftShader 完成；线上站点仅做 HTTP 冒烟，未做线上浏览器交互回归。

## PR #12（`feat/embedded-tmol-score`）阶段 1–3 验证记录

> 基线为 PR #11 的 `b3061e3`；本节记录叠加在其上的 5 个提交（`cd019b4` → `6c84199`）以及随后在 `qoder/general-session-ca443b` 上的修复。范围是架构路线图的阶段 1（Score）、阶段 3（Provider）与阶段 5 的 Workspace/pi-science 提前部分。

### 环境

- Linux x86-64，4 vCPU，无 GPU；Python 3.12.16，TMol 1.1.0，PyTorch 2.15.0+cpu；Node 22.23.2 / npm 10.9.8
- 服务：`TMOL_DEVICES=cpu`，单 Uvicorn 进程，临时 `TMOL_DATA_DIR`

### 实测

| 项目 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 11 tests，3 项真实计算用例在未设 `TMOL_LIVE` 时跳过 |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)` | 11 tests OK，23.9 s |
| `npm test` | 52 files / 490 tests passed |
| `npm run build`（`tsc --noEmit && vite build`） | exit 0 |
| 三残基 `gly.pdb`、seed 1 | beta2016 总分 7.46028，与阶段 1 记录的 7.460280659448472 一致 |
| 冷/热原生计算 | 首次约 9.6 s（含原生初始化），同进程第二次约 65 ms |

### 本轮修复（阶段 1–3 复查发现）

1. **拒绝输入不再重启 Worker**：`engine.Rejected` 区分确定性输入/一致性失败与运行期故障；`worker.py` 对前者返回 `fatal: false` 并保留进程，`pool.py` 只在 `fatal` 时回收。原先任何输入级错误都会杀掉常驻进程并丢失错误详情（只留异常类名）。新增 `test_worker.py` 用真实 Worker 断言：被拒任务后 PID 不变、错误含原因、且不计入回收计数。
2. **长轮询窗口契约不一致**：浏览器客户端把 `wait_s` 钳到 30 s，服务端 `le=10` 会让 >10 s 的等待返回 422；服务端放宽到 `le=30` 并加断言。
3. **共享结构名丢失**：`openWorkspace` 传给 iframe 的文件名恒为 `input.pdb`，与项目登记名不一致；`StudioBridge.loadPdb(text, name?)` 现在透传服务端名称，新增 `workspace-sdk.test.ts` 覆盖。
4. **未声明的构建依赖**：`integrations/pi-science/install.py` 调用 `node_modules/.bin/esbuild`，但 `esbuild` 不在 `package.json` 中（依赖 vite 的传递提升）；已显式声明 `esbuild@0.25.12` 并在缺失时给出明确报错。
5. **仓库卫生与文档漂移**：根 `.gitignore` 补 `.venv/`（部署手册要求在仓库根建虚拟环境）；`README.md`、`docs/support-matrix.md`、`docs/tmol.md` 仍描述「MolBridge 兼容后端」，已改为原生 `services/tmol` 服务。

### 未验证

- 真实 CUDA、systemd unit、开机自启、多卡与跨机 SSH 转发（阶段 3 的 GPU 验收仍未完成）
- pi-science 完整宿主会话与真实模型推理；DeepSeek Harness 联调
- 仓库无 CI（无 `.github/workflows`），以上结果均为本地执行

## PR #12 阶段 4（结构与计算）验证记录

> 分支 `qoder/general-session-ca443b`（源分支 `feat/embedded-tmol-score` @ `6c84199`）。范围是架构路线图的阶段 4：原生 mmCIF、auth/label/插入码映射、batch、group、gradients、edit、minimize、relax，以及参数契约与回写判定。阶段 1–3 的复查修复见上一节。

### 环境

- Linux x86-64，4 vCPU，无 GPU；Python 3.12.16，TMol 1.1.0，PyTorch 2.15.0+cpu，beta2016，seed 1；Node 22.23.2 / npm 10.9.8
- 服务：`TMOL_DEVICES=cpu`，单 Uvicorn 进程，临时 `TMOL_DATA_DIR`

### 实际执行的命令与结果

| 命令 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 24 tests，OK，8 项真实计算用例跳过 |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest -v)` | 24 tests，OK，48.650 s |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 52 files / 498 tests passed |
| `npm run build`（`tsc --noEmit && vite build`） | exit 0，3183 modules |

原生冷/热计算（同一 Worker 进程）：7269.93 ms / 62.76 ms。

### 固定参考结果

`services/tmol/fixtures/reference.json` 记录 19 个 case（环境、身份权威、总分、回写判定），由 `test_compute.py` 在 `TMOL_LIVE=1` 时逐项比对。节选：

| case | 总分 | 回写 |
| --- | --- | --- |
| `gly.score` | 7.46028 | — |
| `gly.gradients` | 总范数 35.808563，逐残基 [18.188341, 23.815582, 19.602442] | — |
| `gly.repack_all` | 7.101283 | safe |
| `gly.minimize` | 2.01957 | safe |
| `gly.relax` | 2.076 | safe |
| `frag.score` | 32.054111 | — |
| `frag.repack_subset` | 31.062557 | safe |
| `frag.minimize_all` | −3.22974 | safe |
| `cif.score`（label 权威） | 156.366275 | — |
| `cif.edit_cif` | 90.082902 | safe |
| `cif.edit_pdb` | 90.082902 | 拒绝：`PDB cannot carry label numbering` |

### 本轮改动

1. **协议升级为 `molstudio.compute/1`**（破坏性）：`services/tmol/server.py`、`agent.py`、浏览器客户端与命令层同步；命令层在提交前校验后端声明的协议，不符即拒绝。
2. **原生结构解析**：`engine.py` 解析 PDB 与 mmCIF，保留 auth/label 两套编号与插入码；权威编号优先 auth、缺失回退 label。
3. **七个操作**：score / gradients / repack / minimize / relax / edit / batch；参数契约按 operation 判定，不适用的参数直接拒绝。
4. **回写判定**：构件重新解析后逐残基比对编号与残基名；label 权威 + PDB 输出、身份未通过校验或残基数变化都拒绝；浏览器在 `writeback` 缺失或不安全时不改动场景。
5. **构件格式跟随输入**：命令未显式给 `format=` 时不降级 mmCIF。
6. **选择器语义变更（有意）**：残基选择器改为严格精确匹配；只有插入码不同的残基会被点名（`Unknown residue B:102; B:102A carries an insertion code`），不再宽松猜测。
7. **结果表 provenance**：三张表的 `provenance.parameters.operation` 记录实际运行的 operation（此前固定写成 `tmol.score`，导出时会把 repack/relax 误记为 score）。

### 未验证

- 真实 CUDA 设备、systemd unit、多卡与跨机 SSH 转发（阶段 3 的 GPU 验收仍未完成）。
- 新增操作在真实浏览器 + 真实后端上的端到端运行：本轮前端验证为类型检查、单元测试与构建，未重跑 Playwright。
- `tmol.batch` 仅在引擎层验证（含逐输入报告与全部被拒时整单失败），未通过 HTTP/MCP 走通。
- 仓库无 CI（无 `.github/workflows`），以上结果均为本地执行。

## PR #12 阶段 5（协同）验证记录

> 同一分支 `qoder/general-session-ca443b`。范围是架构路线图的阶段 5：Workspace、MCP Streamable HTTP、Pi-Science 与 DeepSeek 实机联调。本轮**没有**执行 Pi-Science / DeepSeek 实机联调（环境内无 pi-science 检出与 DeepSeek Harness），已验证的是服务、MCP 网关契约与 MolStudio 侧浏览器链路。

### 环境

- 同阶段 4：Linux x86-64，4 vCPU，无 GPU；Python 3.12.16，TMol 1.1.0，PyTorch 2.15.0+cpu，beta2016，seed 1；Node 22.23.2 / npm 10.9.8
- 浏览器链路：系统 Chromium（`CHROMIUM_PATH=/usr/bin/chromium`），provider 8788 + `TMOL_DEV_PROXY=1` 的 Vite 5173

### 实际执行的命令与结果

| 命令 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 28 tests，OK，12 项跳过，2.841 s |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)` | 28 tests，OK，56.522 s |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 53 files / 501 tests passed |
| `npm run build` | exit 0 |
| `python services/tmol/smoke.py`（对已运行的 8788 服务） | exit 0；`total 7.4602799441927345`、`device cpu`、`cache_hit true`（沿用上一轮缓存的 compute_ms 7472.82） |
| `CHROMIUM_PATH=/usr/bin/chromium node tests/live-score.mjs /tmp/score-job.json` | exit 0；attached/direct 均 `beta2016 total 7.46, 3 residues scored.`；color 13 atoms（range ±2.98）；results 6；disabled `TMol extension disabled`；mismatch `tmol score: Score input mismatch: the job ran on a different structure`；frames 0 |

### 真实 MCP Streamable HTTP 网关（`services/tmol/test_mcp_http.py`）

网关（`mcp_http:app`）与 API（`server:app`）是两个独立子进程，客户端是 MCP SDK 的 Streamable HTTP 传输，四个用例全部通过：

| 用例 | 结果 |
| --- | --- |
| 无凭据 | 网关 `/mcp` 与 API `/v1/capabilities` 均 401 |
| 工具与协议 | 工具集恰为 10 个；`protocol = molstudio.compute/1`；`ready`；含 `tmol.score` |
| 用户选区与旧版本冲突 | REST `origin="viewer"` 写入后 Agent 读到同一选区与 revision 1；持 revision 0 的 `workspace_select` 报 409 且选区未被合并；按 revision 1 写入返回 `{"revision": 2, "selection": ["A:2:GLY:CA"]}` |
| Agent 任务与跨项目 | `input_sha256 == sha`、`selection == ["A:1:GLY:CA"]`、`origin == "agent"`、`total_score ≈ 7.460280659448472`、同 `request_id` 幂等；另一项目 `workspace_read` 无任务无选区，`workspace_result` 404 |

### 本轮改动

1. **`services/tmol/smoke.py` 修复**：阶段 4 协议升级后该脚本已失效（仍传 `pdb=`、用旧冲突/inspect 请求体）。改为 `structure` + `input_format`，并新增 `protocol == "molstudio.compute/1"` 断言。
2. **摘要不符文案**：`src/commands/handlers/tmol.ts` 由 `The job ran on a different structure` 改为 `Score input mismatch: the job ran on a different structure`，恢复 `tests/live-score.mjs` 的 `/mismatch/i` 断言。
3. **新增 `services/tmol/test_mcp_http.py`**：真实网关 + 真实 API + 真实 MCP 传输的契约测试（`TMOL_LIVE=1` 门禁）。
4. **新增 `src/tests/unit/workspace-sync.test.ts`**：共享视图同步循环的三个用例（按读取 revision 写入、409 恢复服务端选区且不重发、Agent 完成的任务只 attach 一次）。桥接 mock 保留“最后一次应用的选区”，否则读取会返回过期键，测试会误判为重复写回。

### 未验证

- Pi-Science 检出内的联调（`integrations/pi-science/live.mjs` 未运行）、DeepSeek Harness 联调、真实 LLM 推理与宿主会话审批。
- 真实 CUDA 设备、systemd unit、多卡与跨机 SSH 转发（阶段 3 的 GPU 验收仍未完成）。
- `tmol.batch` 仍只在引擎层验证，未通过 HTTP/MCP 走通。
- 仓库无 CI（无 `.github/workflows`），以上结果均为本地执行。

## PR #12 阶段 6（交互与分析）验证记录

> 同一分支 `qoder/general-session-ca443b`。范围是架构路线图的阶段 6：径向菜单参数预览、版本树、双视口、能量图、稀疏对矩阵、梯度、收敛、导出。验收门槛是「表格、序列、结构、图表联动，比较时固定色标与方法，导出含来源」。

### 环境

同阶段 4/5：Linux x86-64，4 vCPU，无 GPU；Python 3.12.16，TMol 1.1.0，PyTorch 2.15.0+cpu，beta2016，seed 1。本轮**没有**运行 Playwright。

### 实际执行的命令与结果

| 命令 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 30 tests，OK，14 项跳过，25.763 s |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)` | 30 tests，OK，120.460 s |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 60 files / 592 tests passed |
| `npm run build` | exit 0（3192 modules；`dist/assets/analysis.worker-*.js` 4.01 kB） |

### 真实 MCP Streamable HTTP 网关新增用例

`test_batch_reports_every_input_and_pages_the_history`（`TMOL_LIVE=1` 门禁，真实网关 + 真实 API + MCP SDK 传输）：

| 断言 | 结果 |
| --- | --- |
| `tmol_batch` 同一结构提交三次 | `succeeded=3`、`failed=0`、`duplicates=2`；`results` 的 index 为 `[0,1,2]`；三个 `total_score` 都约等于固定参考 7.46028；`inputs_sha256` 三项相同 |
| `tmol_jobs(limit=1, offset=0)` | 返回刚提交的任务（最新在前），`operation == "tmol.batch"`；摘要**不含** `result` 与 `payload` |
| `tmol_jobs(limit=1, offset=total)` | `jobs == []` |
| `tmol_jobs(state="succeeded")` | 全部条目 `state == "succeeded"` |

工具集由阶段 5 的 10 个变为 12 个（新增 `tmol_batch`、`tmol_jobs`），`test_agent.py` 与 `test_mcp_http.py` 都按精确集合断言。

### 本轮改动

1. **服务端数据**：`engine._pair_matrix()`（阈值 0.05、最多 2048 对、严格上三角；`sum_intra + sum_pairs` 等于总分）、`_recorded()` 只读包装 `LBFGS_Armijo.step` 得到 `convergence`（不换优化器类，轨迹不变）、`parse_ms` 与 `peak_rss_bytes`。
2. **任务历史**：`GET /v1/jobs`（`Queue.page()`，摘要不含 payload/result）+ 旧库 `operation` 列迁移；MCP `tmol_batch` / `tmol_jobs`。
3. **命令层**：`tmol compare <object>, revision=<n>[, range=<v>]`（方法不同即拒绝、固定 Δ 色标、推比较结果表）、`tmol jobs` 写入 `jobPage`；每个 action 的快照补 `revisionIndex` 与 `result`——修复了「真实 job 跑完后分析区一直显示 No TMol result yet.」的缺陷。
4. **面板**：分析区（能量图、梯度图、稀疏对、收敛、分项表、逐残基表、CSV/JSON 导出）、比较控件与比较表、版本树、Provider job history（状态过滤 + 分页）、径向菜单参数预览。
5. **第二视口**：`CompareViewport` + `src/tmol/compareViewport.ts`，独立 `ViewerPort`（`COMPARE_OBJECT_ID = 'tmol-compare'`）、同一套 Δ 色标、`Match camera`；主场景不被写入。
6. **联动**：`studioApi.highlightResidues()` 作为唯一 hover 入口，序列视图状态新增 `hovered`；结构与序列不会各说各话。
7. **新增/扩展测试**：`tmol-analysis.test.ts`、`tmol-analysis.dom.test.tsx`、`tmol-analysis-worker.test.ts`、`tmol-text-pool.test.ts`、`tmol-compare-viewport.test.ts`、`tmol-compare-viewport.dom.test.tsx`、`tmol-batch-command.test.ts`；扩展 `tmol-command`、`tmol-panel.dom`、`tmol-wheel.dom`、`tmol-client`、`tmol-revisions`、`session`。

### 未验证

- **Playwright 未运行**：分析区、比较表、第二视口与联动只在 jsdom（假 viewer / 假 fetch）下验证，真实 Chromium + Mol* 的渲染与交互本轮没有看。
- 真实 CUDA、Pi-Science / DeepSeek 实机联调仍未完成；仓库无 CI。

## PR #12 阶段 7（性能与发布）验证记录

> 同一分支。范围是架构路线图的阶段 7：结构去重、预热、按规模批处理、分页、Web Worker、压力测试。验收门槛是「按设备及规模报告冷暖启动、排队、解析、计算、传输、峰值内存、吞吐与数值偏差」。

### 实际执行的命令与结果

| 命令 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 30 tests，OK，14 项跳过，25.763 s |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)` | 30 tests，OK，120.460 s |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 60 files / 592 tests passed |
| `npm run build` | exit 0；`analysis.worker` 作为独立 chunk 产出 |
| `(cd services/tmol && python stress.py --out /tmp/stress-fixtures-2.json)` | exit 0；冷启动 8859.1 ms，预热 7716.79 ms（ok=true）；gly.pdb 与 frag.pdb 两行 |
| `(cd services/tmol && python stress.py --structure /data/workspace/molstudio/tests/fixtures/selection/1ubq.pdb --structure /data/workspace/molstudio/tests/e2e/fixtures/1hsg.pdb --structure /data/workspace/molstudio/tests/fixtures/selection/4hhb.pdb --protein-only --concurrency 4 --out /tmp/stress-scales-2.json)` | exit 0；冷启动 9354.3 ms，预热 8046.16 ms（ok=true）；三行，并输出 `no byte-identical recorded reference for: 1ubq.pdb (protein only), 1hsg.pdb (protein only), 4hhb.pdb (protein only)` |

### 规模报告（device cpu，并发 4，seed 1，tmol 1.1.0 / torch 2.15.0+cpu）

冷启动＝进程启动到 `/v1/capabilities` 返回 `ready`（含预热）；首次 wall 含提交、排队与长轮询；缓存 wall 为同载荷第二次提交（`cache_hit=true`，只反映传输与缓存读取）；`Δ twin` 为只改 `output_format` 的独立重算与首次结果之差；`Δ reference` 只对字节完全相同的输入与 `fixtures/reference.json` 比对。

| 输入 | 原子/残基 | parse ms | 首次 compute ms | 首次 wall ms | 缓存 wall ms | 编辑 compute ms | 构件 B / 下载 ms | 排队 wall ms | 吞吐 /s | 结果 B | 峰值 RSS MiB | Δ reference | Δ twin |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gly.pdb | 13 / 3 | 0.07 | 222.45 | 406.8 | 4.7 | 582.83 | 2267 / 1.3 | 209.3 / 211.0 / 413.5 / 415.0 | 9.638 | 3260 | 2041.8 | 5.581e-08 | 0.0 |
| frag.pdb | 102 / 12 | 0.24 | 110.44 | 205.1 | 4.8 | 237.72 | 19115 / 1.4 | 212.5 / 214.6 / 417.3 / 419.4 | 9.536 | 10087 | 2069.7 | 4.416e-08 | 0.0 |
| 1ubq.pdb（仅蛋白） | 602 / 76 | 1.19 | 582.81 | 611.1 | 9.2 | 544.58 | 111860 / 2.4 | 219.8 / 426.6 / 632.2 / 838.3 | 4.772 | 29999 | 2052.7 | — | 0.0 |
| 1hsg.pdb（仅蛋白） | 1514 / 198 | 3.02 | 259.06 | 417.4 | 18.9 | 482.45 | 285119 / 2.0 | 434.9 / 658.5 / 867.7 / 1086.2 | 3.683 | 71476 | 2086.6 | — | 0.0 |
| 4hhb.pdb（仅蛋白） | 4384 / 574 | 7.94 | 790.63 | 835.3 | 39.0 | 901.18 | 802385 / 2.8 | 705.6 / 1323.5 / 1978.1 / 2597.0 | 1.540 | 157985 | 2184.1 | — | 0.0 |

- 总分：gly 7.4602799441927345、frag 32.054111044155434、1ubq 194.81933200359344、1hsg 213.3254359960556、4hhb 19476.80344247818。
- 五个规模全部 `artifact_verified=true`、`writeback_safe=true`；batch（两份相同输入）`duplicates=1`、`succeeded=2`。
- 三个大结构没有字节完全相同的固定参考，因此 `Δ reference` 为 `—`，不是 0。

### 本轮改动

1. **结构去重**：`src/tmol/textPool.ts` 按内容 intern 修订文本，上限 32 条、LRU 淘汰；被淘汰的修订仍持有自己的引用。
2. **预热**：`engine.warmup()` 在 Worker 宣布 ready 之前跑三甘氨酸 pose（build → score → pack），如实上报 `workers[].warmup{ok, error, ms}`；预热耗时排除在缓存签名之外（`pool.py`），避免重启让缓存全部失效。
3. **按规模批处理**：`planBatches()`（`max_batch`、`max_atoms`、`atoms=` 预算，语义为累加不超过）+ 服务端 batch 内相同输入只算一次并报 `duplicates`。
4. **分页**：分析表 25/页、图 400 柱、对矩阵 200 格（截断写明）、任务历史由后端分页。
5. **Web Worker**：`src/tmol/analysis.worker.ts` + `analysisClient.ts`；worker 与主线程共用 `runAnalysisRequest`，无 worker 或 worker 出错时回退主线程，`requestAnalysis()` 永不 reject。
6. **压力测试**：`services/tmol/stress.py`（自拉 provider、真实 Worker；参考值只与字节相同的输入比对）。

### 未验证

- 真实 CUDA 设备上的数值、吞吐与显存；多 Worker、多卡、并发 > 4、以及接近 10000 原子上限的规模均未测。
- 真实浏览器端到端未重跑；worker 路径在 Node 下走的是主线程回退（`typeof Worker === 'undefined'`），只由假 worker 单测与构建产物覆盖。
- 仓库无 CI，以上均为本地执行。

## PR #11 / #12 / #13 评审修复验证记录

> 分支 `qoder/general-session-ca443b`（PR #13 的 head）。范围是三条 PR 的全部评审意见：PR #11 的架构意见（MolBridge 只作源码参考、文件级迁移计划、自带 Python 后端、按设备档位验收）与它的 2 个 P1 + 1 个 P2，PR #12 的 409 冲突与幂等溯源，以及 PR #13 的四个 P1、探索性 / 受控比较和三条验收门禁。当时 PR #11 / #12 的 head 不是授权推送目标，修复都落在这条分支上。该记录仅反映当时的整合测试，不再是当前合并策略；见下方分支重整记录。

### 被测代码

- 评审 head：`bb42a1f`。
- 修复提交（按时间）：`3b0ebd7`、`3a8049a`、`d06c0c7`、`d274461`、`09bc070`、`3d83b4b`、`0d5400a`、`bfc141d`。
- 本记录与新增的 `tests/e2e/tmol-provider.spec.ts`、`src/tests/unit/doc-screenshots.test.ts` 白名单条目一起入库；这三处不改 `src/` 与 `services/tmol` 的运行代码。

### 环境

Linux x86-64、无 GPU；Python 3.12 venv、TMol 1.1.0、PyTorch 2.15.0+cpu、uvicorn、httpx；Node v22.23.2；headless Chromium `/usr/bin/chromium`（SwiftShader 软件 WebGL）。

### 实际执行的命令与结果

| 命令 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 60 files / 615 tests passed |
| `npm run build` | exit 0 |
| `(cd services/tmol && python -m unittest discover -p "test_*.py")` | 69 tests，OK（32 项跳过），32.210 s |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)` | 63 tests，OK（2 项跳过），227.144 s |
| `E2E_TMOL=1 E2E_TMOL_PYTHON=<venv>/bin/python E2E_CHROMIUM_PATH=/usr/bin/chromium npx playwright test tests/e2e/tmol-provider.spec.ts` | 5 passed，41.1 s |
| `E2E_CHROMIUM_PATH=/usr/bin/chromium npx playwright test tests/e2e/pymol-parity-tmol.spec.ts` | 3 passed，14.8 s（既有套件未回归） |

live 一栏的 63 是「收集到 69 个，其中 6 个被两个类级跳过吞掉」：`CudaAcceptance`（5 个）与 `MultiWorkerAcceptance`（1 个）在 `setUpClass` 里因本机没有 CUDA 设备抛 `SkipTest`，unittest 只记 2 条跳过、不逐个计入。因此 live 全程没有逐用例跳过——`test_acceptance` 的 CPU 档 5 个用例（设备与数值、中断后重跑且已完成任务不变、超时失败并由替代 worker 服务下一个任务、取消排队与运行中的任务、满 16 输入的 batch 与第 17 个被拒）和「无 CUDA 时 `cuda:0` 部署必须启动失败」都实跑通过。

### 门禁一：独立生成的上游 TMol 参考

- `services/tmol/upstream_reference.py` **不 import `engine`**：只用上游 `tmol` / `torch` API 重建 pose、自行聚合残基对矩阵，残基身份取自 `pose.pdb_info`，并拒绝写入分项或逐残基加不出总分的参考。`fixtures/upstream_reference.json` 记录 gly、frag、label_only、1crn 四个输入的 sha256、总分、加权分项、逐残基能量与残基身份（TMol 1.1.0 / PyTorch 2.15.0+cpu / cpu / seed 1 / beta2016）。
- 实测：frag 上游总分 32.054115，引擎上报 32.054111（差约 4e-6）；frag.pdb 的 sha256 `ec9ec066536cd8ced56e9523b1d5dfa15004f3b048cc3852f77e01282b2bed72` 与 fixture 一致。
- 覆盖范围只有计分分解。packer / minimizer 轨迹没有独立复现；编辑类结果靠「构件复算」覆盖——用上游 TMol 重新给引擎写出的构件计分（PDB 构件只保留三位小数坐标，容差 0.05 REU；mmCIF 构件 0.005 REU）。
- 记录的 TMol / PyTorch 构建或设备与本机不一致时，live 用例跳过，不把跳过算作证据。

### 门禁二：真实浏览器端到端

`tests/e2e/tmol-provider.spec.ts`（`E2E_TMOL=1` 门控，默认跳过）自启 provider（临时数据目录、令牌、固定 8788 端口）与 Vite 开发服务器（`/compute` 代理注入令牌），通过面板与命令栏驱动真实 Chromium，不打桩。5 个用例全部通过：

1. 面板经开发代理连到真实 provider：状态行显示 operations 与 `cpu`，`tmol inspect` 报 12 个残基。
2. 一次 score 任务填满 analysis 视图，总分对上上游参考（32.054115）；视图由 analysis worker 构建（页面 `worker` 事件里出现 `analysis.worker`）；再跑 gradients 后，provider 任务历史里有 `tmol.score` 与 `tmol.gradients` 两行。
3. 编辑回写成 v2（带 SHA-256 已验证标记并成为活动修订），undo 回到 v1、redo 回到 v2；每一步都用场景结构文本的 SHA-256 与显示的总分核对（v1 = 上游参考，v2 = `fixtures/reference.json` 的 `frag.minimize_subset` 27.830147）。
4. 两个已计分修订的比较打开第二视口（`v1 vs v2`、canvas、比较表、单位说明），缺省探索性，再切到 `mode=controlled`。
5. provider 无法证明的回写（label 编号权威 + PDB 构件，`PDB cannot carry label numbering`）被拒后报错，原子数、残基数与结构摘要都不变，修订列表不新增 v2。

套件调试中确认的两点（已写进套件）：共享 `runCommand` 用 Escape 收起补全弹窗，而 Escape 同时关闭工具面板，所以每条命令后重新打开面板再读面板断言；`tmol inspect` 不是任务，provider 历史为空，任务历史断言因此放在跑过 score / gradients 的用例里。

### 门禁三：CUDA 数值一致 / 多 worker / 超时 / 取消重启 / 大批量

- CPU 档已实测通过（见上表与 live 说明）：设备与数值对照上游参考、中断任务重启后重跑且已完成任务不变、超时失败并由替代 worker 服务下一个任务、取消排队与运行中的任务、满 16 输入的 batch 与第 17 个被拒。
- **CUDA 与多 worker 未验证**：本机无 CUDA 设备，两档在 `setUpClass` 跳过。CPU 结果不充当 CUDA 证据；CUDA 档还要求 worker 上报 cuda 设备、`peak_allocated_bytes` 为正、能量落在文档记录的跨设备漂移内，多 worker 档需要两张可见卡（配置拒绝重复或混合设备）。
- 大批量：batch 上限 16 的整批用例已过；未测接近 10,000 原子 / 1,024 残基上限的规模，本轮也没有重跑 `stress.py`。

### 评审意见逐条落点

| 意见 | 落点 |
| --- | --- |
| PR #11 #0：MolBridge 只能作源码参考 + 文件级迁移计划 | `docs/molbridge-migration.md`（上游 `d2deaf5557c7d0166770f454f2a963de8a1e4ced`，80 个文件逐条 copy / adapt / exclude；字节相同的只有 `services/tmol/LICENSE.MolBridge` 与 `services/tmol/gly.pdb`） |
| PR #11 #0：自带 Python 后端与任务生命周期、CPU 默认 GPU 可选、统一 revision / 结果 / 溯源 / Undo-Redo、真实 TMol 集成测试 | 既有实现 + `test_acceptance.py`、`test_upstream_reference.py`、`tests/e2e/tmol-provider.spec.ts` |
| PR #11 #1 P1：结果绑定到精确输入 revision | `3a8049a`（任务结束后核对活对象的 id、revision 与「今天会发送的结构文本」摘要） |
| PR #11 #1 P1：拒绝错配的编辑结果 | `3a8049a`（构件必须带调用方的残基与顺序，每个请求的替换都必须是被构建出来的残基，否则场景原样保留） |
| PR #11 #1 P2：取消必须停掉远端任务 | `3a8049a`（预检与提交响应 abort；应答丢失的提交用同一幂等键找回并取消；长轮询的每条退出路径都先取消远端任务） |
| PR #12 P1：409 冲突分支无条件应用 GET 快照 | `d06c0c7`（跨 await 统计本地编辑代数；`keepLocal()` / `takeShared()` / `CONFLICT`） |
| PR #12 P2：workspace 幂等与溯源 | `d274461`（提交前共享待定选区、冲突未解不提交；服务端在队列事务内记录 provenance；同 request id 改 provenance 返回原快照，改 payload 409） |
| PR #12 部署门禁：CPU vs CUDA | `0d5400a`（按设备档位验收；CUDA / 多 worker 缺设备即跳过） |
| PR #13 P1：引擎残基身份不符 fail closed | `3b0ebd7` |
| PR #13 P1：mmCIF loop 按 token stream 解析 | `3b0ebd7` |
| PR #13 P1：编号权威一致验证 | `3b0ebd7`（逐记录判定并存在每个残基上；同一残基的原子必须一致；auth 只部分存在时整体回退 label） |
| PR #13 P1：加强操作相关的回写后置条件 | `3b0ebd7`（构件必须带引擎构建的原子与坐标；未被操作触及的残基仍在预处理 pose 的位置，容差 `2e-3`） |
| PR #13 P2：区分探索性与受控比较 | `09bc070`（`mode=exploratory\|controlled`、`REU_CAVEAT`、行级变化类型） |

### 未验证

- 真实 CUDA 设备上的数值一致性、多 worker、多卡与显存。
- Pi-Science / DeepSeek 宿主实机联调。
- 接近 10,000 原子 / 1,024 残基上限的规模；本轮未重跑 `stress.py`。
- 浏览器端到端只在 CPU provider + headless Chromium（SwiftShader）下跑过；远程 provider 与带 GPU 的浏览器未测。
- 仓库无 CI，以上均为本地执行。

## 评审修复分支重整（2026-12-22）

保留 #11 → #12 → #13 的原始评审边界，不合并 PR。旧整合 head `537050b` 保留为备份；#11 迁移计划、旧协议取消、活对象校验和构件残基匹配检查前移，#12 共享选区冲突和事务内溯源前移。完整 `molstudio.compute/1`、batch、原生写回判定和依赖这些功能的验收仍属于 #13。重整后的最后一层另外在构件下载及解析后再次核对活对象，并拒绝已取消的成功轮询结果。历史测试数据仍属于旧 head，不作为重整后的全量验证。当前仅进行了 TS/Python 语法检查及三个阶段各四项独立 mock 客户端取消路径验证；没有运行仓库级 tsc/Vitest、真实 provider、Playwright 或 CUDA。#11 的历史外部协议不能证明服务端输入摘要及操作，原生架构验收未在 #11 单独完成；#12 的完整 CUDA/batch 验收仍依赖 #13。合并前必须重新运行阶段对应的测试。

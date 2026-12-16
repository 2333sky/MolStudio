# MolStudio 集成验证记录（MOL-04 / MOL-04b / MOL-07 / MOL-07b / feat/integration / MOL-15–17、MOL-20–22 浅色 UI）

> 当前代码状态（MOL-15/16/17 浅色 UI 重设计，合并基线 `deb822807c44f5ae6aea589eb440d658adbca9d9`）的完整验证见文末「Light UI 重设计（MOL-15/16/17）」。下文 MOL-04/07/07b 的命令与数字是当时提交上的历史记录；标注为已由 MOL-15/17 替代的 dark 断言仅保留作沿革参考。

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
- **最终被测代码/测试 SHA：`aa2e1d28feb2123c7a2a8267e6898b3a8ff50e0a`**（`feat/integration`；本记录中的类型检查、单测、构建与两次完整 E2E 都在该提交上执行；其上仅追加 `docs/verification.md`、`README.md` 与 `docs/screenshots/mol07-*.png` 的文档提交，不改变 `src/`、`tests/` 或 `package.json`）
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
4. **真实浏览器证据**（`/tmp/mol07/capture.mjs` 一次性 Playwright 探针，1440×900、DPR 1、真实 1HSG、同一 fixture 与命令脚本；改前取自 `221fa24` 的 5250 服务，改后取自 5251 服务上的当前代码；两次采集不是同一时钟，场景与相机命令相同；截图已复制为 `docs/screenshots/mol07-before-*.png` / `mol07-after-*.png`）：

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
5. **截图**：`docs/screenshots/mol07b-*.png` 共 30 张（改前/改后在 1440×900、390×844、1024×768、768×900、480×800、320×740 的实拍），逐项实拍对照见 Designer 交付说明；仓库内另保存 MOL-07 的 4 张 `mol07-{before,after}-*.png`。

### MOL-07c（本记录）：文档收尾

- 更新 `docs/verification.md`（最终被测 SHA、合并链、单测/构建/两次完整 E2E 结果、T01–T27 对照、已知缺口、截图索引）与 `README.md`（支持矩阵去掉“Measure 无类型切换控件”，补充 Measure 分段、无表示提示/390 空态与验证边界，并引用 `mol07b-*` / `mol07-*` 截图）。
- 仅新增/更新 `docs/verification.md`、`README.md`、`docs/screenshots/mol07-*.png` 四张证据截图；未修改应用代码、E2E 测试或依赖。

## 历史：MOL-04b 代码改动

1. **S 快捷键单一来源**：删除 `src/stores/session.ts` 的 `handleKeyDown` 与 `makeViewerCallbacks` 的 `onKeyDown` 装配；删除 `src/engine/molstarAdapter.ts` 的 window `keydown` 监听；`src/engine/types.ts` 的 `ViewerCallbacks` 移除 `onKeyDown`。现在只有 `src/app/App.tsx` 处理 `s`（输入框/命令面板/截图弹层打开时不触发），按一次同时进入 Pick 与 Pick 工具面板，再按一次同时退出。
2. **`capturePng` 支持 `scale` 与 `background`**：`src/engine/molstarAdapter.ts` 新增 `captureImageDataUri(helper, options)`：
   - `scale`（有限正数且 ≠1）在出图前把 `helper.behaviors.values` 的 resolution 临时设为 `custom`（`getSizeAndViewport()` 的宽高 × scale），`finally` 恢复原值；
   - `background` 通过临时设置 `this.background` + `applyViewSettings()` 切换，出图后恢复原背景并重新应用；
   - 绘制抛错时 `finally` 同样恢复两项。
3. **空表示 mask 不可拾取/不可磁吸**：`pickInternal` 在 `visibleKeySet(objectId)` 返回空集合（对象可见但所有表示 mask 为空，例如 `hide everything`）时跳过整个对象；投影尚未就绪时返回 `undefined` 的既有语义保持不变（仍可拾取）。`findAtom`（Measure 磁吸）复用同一路径。
4. **`openProjectFile` 失败回滚**：新增 `recoverViewerAfterProjectFailure(viewer)`——清空 viewer（best-effort）、清空 `loadedViewerIds` 后强制 `requestViewerSync(this.domain)` 重载已提交的旧 domain。打开项目的 `clearObjects` 失败和解析/构建失败两条路径都会调用它，再抛出原错误。
5. **合并最终 `feat/ui`（`fcc5828`）**：34 files changed, +127/−733。包含 5 项视觉修复（工具面板避让 HUD、面板滚动+sticky 注记、对比度 `--ms-text-4`→`--ms-text-3`（3.24→4.90:1）、右键菜单副标题换行 + `title`、序列 marker 上限 150px→260px）以及删除已失效的 demo/mock 路径（`src/app/demoSeed.ts`、`src/app/env.ts`、`src/components/viewport/DemoBackdrop.tsx`、`DEMO_MODE`/`data-demo`/`.ms-demo-*`/`.ms-capture__demo`、`vite-env.d.ts` 声明）；`src/` 与 `dist/` 检索无 demo 残留。改前/改后 18 张实拍随提交进入 `docs/screenshots/mol04b-*.png`，逐项对照与索引见 `docs/screenshots/README.md`。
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

## T01–T27 逐项对照

状态说明：✅ 已由集成 E2E/单元/真实截图验证；◐ 部分验证或仅单元/代理验证（详见备注）；✗ 未验证或有明确缺口。

| 编号 | 状态 | 证据与说明 |
| --- | --- | --- |
| T01 Header 不含传统菜单 | ✅ | E2E `palette, lighting...` 验证 Header 按钮与 Ctrl+K 命令面板；实拍 `integrated-13-1.png` 显示 Header 仅 MolStudio/Open/Save/Undo/Redo/⌘K/Capture |
| T02 加载 PDB/mmCIF、多对象 | ✅ | E2E `loads local PDB/mmCIF...`：`1hsg.pdb` 为 1686/326，再载入 `1hsg.cif` 得 `1hsg` + `1hsg2`，`delete 1hsg2` 只删除第二对象；载入后无可见表示时显示 `Nothing shown yet` 提示与 `Show cartoon` 按钮（真实浏览器探针，E2E 未断言） |
| T03 3D / sequence / CLI 选择同一 AtomSet | ✅ | E2E `sequence/3D selection...`：Sequence 链 B 选中 885 atoms/183 res，与 CLI `select testB, chain B` 一致；单元测试覆盖 pick 粒度/模式 |
| T04 named selection 嵌套、重命名、删除 | ✅ | 同上 E2E：`foo` 16/2、嵌套 `bar` 16/2；右栏重命名 foo→foo2、删除 foo2，bar 仍可解析且当前选区不被清空 |
| T05 chain/resi/name/boolean/byres/within 与 PyMOL 原子集合一致 | ◐ | 已覆盖 chain/resi/resn/byres/within/嵌套命名选择与 1HSG 计数；**未执行固定 PyMOL oracle 原子级对照**，不能声明与 PyMOL 完全一致 |
| T06 insertion code、altloc、多模型 | ✗ | 集成 E2E/单元没有针对 insertion code、altloc、多模型的专用 fixture 与断言；本项未验证 |
| T07 show 同一目标两次幂等 | ◐ | 引擎 mask/表示层设计为幂等；集成 E2E 与现有单元测试未单独断言「同目标 show 两次无重复表示」，需补专门回归 |
| T08 show/hide 重叠选择与 Surface 局部补丁 | ◐ | E2E 验证 `show surface, pocket` 后 pocket 行 activeReps 含 surface、选区 236/33，实拍 `integrated-surface.png` 显示局部 Surface 补丁；未逐一覆盖所有重叠 show/hide 集合差组合 |
| T09 color all 后局部覆盖 | ✅ | E2E 覆盖 `color yellow, ligand`、`color cyan, pocket`、`color red, all` 及右栏颜色核对；单元测试覆盖颜色主题/palette 契约 |
| T10 disable / enable | ✅ | E2E 验证 `disable 1hsg` 后对象不可见但表示保留、命名选择保留；`enable 1hsg` 恢复；与命名高亮分离 |
| T11 Selection HUD vs 右栏 ASHLC | ✅ | E2E 验证 HUD Show/Color 菜单操作后与右栏 activeReps/颜色一致；HUD 计数与右栏/序列同一选区一致 |
| T12 popover hover/pin/Esc/触屏键盘可达 | ◐ | 集成 E2E 直接点击菜单项并用 Escape 关闭右键菜单/补全；hover/pin/触屏与完整键盘焦点链路未在集成 E2E 中全面重验 |
| T13 measurement 2/3/4 picks 与独立计算一致 | ◐ | 交互 Measure 已验证 Distance 2 次 CA 磁吸拾取与 5.39 Å 结果/overlay；**工具条现已提供 Distance / Angle / Dihedral 分段切换**（原生 radio、键盘可切换、切换清空已有 picks），实测 `setMeasureKind` 状态与 1440/390/480/320 布局并附实拍 `mol07b-after-measure-*.png`（MOL-07b 真实浏览器探针，非 E2E）；MOL-07b 时 8 条 E2E、MOL-17 后 10 条 E2E 均只覆盖默认 Distance；CLI `angle`/`dihedral` 在早前真实浏览器探针中通过（`Angle ang 103.7°`、`Dihedral dih -95.0°`）；**未做独立坐标公式对照测试** |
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
| — 新增：3D overlay 标签碰撞避让（MOL-07） | ◐（单测 + 真实浏览器探针） | 单测 `overlayLayout.test.ts` 12 项覆盖优先级/边界/确定性；真实 1HSG 场景改前→改后：Pocket+Interactions 可见标签 59→20、重叠对 98→0，加 Measure 60→21、98→0（`mol07-before/after-*.png`）；原子标签在 1HSG 场景为 0，仅单测覆盖；390px overlay 未单独截图 |
| — 新增：390 空态换行 / 无表示提示 / Measure 分段（MOL-07b） | ◐（真实浏览器探针 + 实拍） | 探针覆盖 7 断点、390 空态 `sw=cw=231` 两行、提示卡片避让与 `<900px` 隐藏、点击 `Show cartoon` 后 hint 消失、Recipe/hide/delete 切换、Measure 类型切换清空 picks/方向键/`s` 不触发/焦点环；30 张 `mol07b-*.png`；**MOL-07b 时未加入 8 条 E2E 断言；MOL-17 后为 10 条，仍未加入 E2E 断言**，提示失败 toast 分支未在浏览器中显式触发 |

## 已知缺口与未验证项（必须如实告知）

1. **T23 PyMOL 预设切换/双击**：仅单元测试，集成 E2E 只覆盖默认 `modern` 预设；未做真实浏览器 PyMOL 预设切换与双击验证。
2. **T25 的 26 行与 CA 回退**：E2E 未断言 Interactions 26 行；48 px CA 回退仅单测覆盖；X-Ray 只覆盖契约单测。
3. **T13 交互式 Measure 类型切换**：Distance/Angle/Dihedral 分段控件与键盘切换已实现并经真实浏览器探针验证；10 条 E2E 只覆盖默认 Distance，Angle/Dihedral 缺浏览器 E2E 与独立坐标公式对照。
4. **T05/T06/T07/T12/T19**：缺少固定 PyMOL oracle、altloc/insertion/multi-model fixture、重复 show 幂等专门用例、完整 popover 键盘/触屏回归、坐标/拓扑变更 stale 语义测试。
5. **T18/T21/T22**：Pocket/Interactions 为几何启发式，未与外部实现逐项对拍；无 GPU 路径与 ray 质量验证；无内存泄漏/大结构压力基准。
6. **P1 未包含项**：Superpose、Clipping、Scenes、PML 导出/导入未实现；Script 历史不随项目持久化。Angle/Dihedral 已具备引擎/CLI 与交互式类型切换 UI（验证边界见 T13）。
7. **Capture 限制**：仅在 SwiftShader 软件 WebGL 实测；MOL-17 后 E2E 实测 2× + White 覆盖（先设自定义浅色 `#e2e8f0`，第 7 条用例 2.3m，Capture 本身约 1–2 分钟），**未验证 4× 的浏览器端输出**；旧 capture background `dark` 只由单测验证映射为 white；`capturePng` 仍需 viewer 已挂载。
8. **项目打开失败回滚**：只有单元测试（id 冲突 + 第二对象解析失败），无 E2E；仅验证 viewer 对象重载与 loadedViewerIds 清理，不覆盖异步相机/UI 通知的更多组合。
9. **截图边界**：`docs/screenshots/mol04b-*.png` 为 Designer 的 UI 改前/改后实拍，其中成对图依赖临时 mock seed 打开面板，seed 已在 `fcc5828` 删除；删除 demo 后的默认 app 只能提供「仅改后」空状态图（见 `docs/screenshots/README.md`）。`docs/screenshots/mol07-{before,after}-*.png` 是 MOL-07 同一 1HSG fixture/脚本、1440×900、DPR 1 的改前（`221fa24`）与改后（`4d0a512`）实拍，两次采集不是同一时钟。`docs/screenshots/mol07b-*.png`（30 张）是 MOL-07b 在真实 app（无 mock seed）上的改前（`221fa24` 基线）与改后实拍，覆盖 1440×900 / 390×844 / 1024×768 / 768×900 / 480×800 / 320×740。真实 3D 场景截图另见 `integrated-*.png`（MOL-04 时采集，1HSG、1440×900、DPR 1）。
10. **性能数字只代表本机 SwiftShader**：MOL-07c 时完整 8 条 E2E 连续两次实测 8.7m / 8.1m；MOL-17 时 10 条 E2E 修复后实测 9.8m（修复前那次 9 通过 / 1 失败共 11.2m）；PNG 1× 单测探针约 24 秒，2× E2E 用例 MOL-17 为 2.3m；非通用性能承诺。
11. **overlay 标签避让边界**：按固定字符尺寸保守估算（7 px/字符 + 2 px、ascent 10、descent 4、gap 3 px），按 `atom > measurement > pocketMarker > interaction` 优先级贪心接受，只跳过重叠或越界文本，不移动标签、不合并文案；1HSG 场景下 pocket 残基标签 33→17、interaction 类别标签 26→3 属主动跳过。该场景原子标签为 0，`atom` 优先级仅由单测覆盖；390px 视口 overlay 未单独实拍；真实浏览器证据由一次性 `/tmp/mol07/capture.mjs` 采集，未纳入仓库 E2E。
12. **MOL-07b 验证边界**：390 空态换行、NoRepsHint（含 `<900px` 打开工具面板时隐藏、`Show cartoon`/Recipe/`hide everything`/删除对象状态切换）、Measure 分段切换及 480/320 断点由 Designer 一次性真实浏览器探针 + 30 张截图验证，未写成仓库 E2E 断言；提示失败 toast 分支复用既有 `reportOutcome`，未在浏览器显式触发；`77ebacd` 只改 CSS/截图，未单独跑完整 E2E（合并后 `aa2e1d2` 的全量 E2E 覆盖该 CSS）。

## 截图索引

| 文件 | 场景 |
| --- | --- |
| `docs/screenshots/integrated-13-1.png` | §13.1 1HSG 脚本完成：灰卡通 + 黄色 MK1 sticks + 青色口袋 sticks，HUD `33 res · 236 atoms`，右栏 ASHLC/Rep Chips |
| `docs/screenshots/integrated-surface.png` | `show surface, pocket` 局部 Surface 补丁 |
| `docs/screenshots/integrated-context-menu.png` | 配体 3D 右键菜单 `MK1 B:902 · Ligand` 及动作 |
| `docs/screenshots/integrated-measure.png` | Measure 磁吸 `B:ILE84:CA` / `B:ALA22:CA`，Results `Distance distance 1 5.39 Å` 与 overlay |
| `docs/screenshots/integrated-results-tools.png` | Pocket（33 行）+ Interactions（79 行）宽表抽屉，右栏对象/Active Overlays 并行 |
| `docs/screenshots/integrated-recipe.png` | `ligand-pocket-view` Recipe 运行后画面与 Script 面板（含 ghost echo） |
| `docs/screenshots/integrated-reopened.png` | 保存项目后 New project + 重新载入恢复状态 |
| `docs/screenshots/mol04b-*.png`（18 张） | MOL-04b 5 项视觉修复与前/后实拍 + 删除 demo 后默认 app；逐项属性对照、同一 seed/视口条件与文件清单见 `docs/screenshots/README.md` |
| `docs/screenshots/mol07-before-pocket-interactions-1440x900.png` / `mol07-after-pocket-interactions-1440x900.png` | MOL-07 改前/改后：Pocket + Interactions overlay；可见标签 59→20，重叠对 98→0 |
| `docs/screenshots/mol07-before-measure-1440x900.png` / `mol07-after-measure-1440x900.png` | MOL-07 改前/改后：上述场景 + 21.25 Å 测量；可见标签 60→21，重叠对 98→0 |
| `docs/screenshots/mol07b-*.png`（30 张） | MOL-07b 改前/改后：390 空态换行、无表示提示及按钮/Recipe/隐藏/删除、Measure Distance/Angle/Dihedral 分段与 480/320 断点、工具面板打开时提示避让（1440/1024/768×900） |

## 验证后提交

- **被测代码/测试 SHA：`aa2e1d28feb2123c7a2a8267e6898b3a8ff50e0a`**（`feat/integration`；其上仅追加 `docs/verification.md`、`README.md` 与 `docs/screenshots/mol07-{before,after}-*.png` 的文档提交，不改变 `src/`、`tests/` 或 `package.json`）。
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

- Observer 于 2026-12-17 02:52–03:15（Asia/Shanghai）从 `16a66a7` 工作树启动新端口 5255 重拍 14/14 场景与 5 张专项图：`errors=0`、`groupFailures=0`、0 溢出、0 demo 残留；报告 `obs-molstudio/reports/light-after-report.md`，量测 JSON 与截图在 `obs-molstudio/light-after/`。14 张 `01..14-*.png` 复制并改名为本仓 `docs/screenshots/light-*.png`（不含专项图和 JSON）。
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

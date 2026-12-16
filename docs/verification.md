# MolStudio 集成验证记录（MOL-04 + MOL-04b / feat/integration）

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
- **被测代码/测试最终 SHA：`ffcdf9e3462025c896fb25b5a4d38325914d450c`**（单测、构建、第二次完整 E2E 都在该提交上；第一次 E2E 在 `83c8ecd` 上，两者之间只改了 `src/tests/unit/session.test.ts`，应用代码与 E2E 测试完全一致）
- 任务：MOL-04b（在 MOL-04 集成基础上收尾 Reviewer 阻断项、合并最终 `feat/ui`、重跑验证并更新文档）。按约定不 push，由 Chief 统一发布。

## 环境

- 主机：2 核 AMD EPYC 9K65（无 GPU），Linux
- Node v22.22.2 / npm 10.9.7
- 浏览器：Playwright `@playwright/test` 1.66.0 驱动缓存 Chromium 1248，headless，`--no-sandbox --disable-dev-shm-usage`，1440×900，DPR 1
- 真实 Mol* 5.0.0 使用 SwiftShader 软件 WebGL，无硬件 GPU 加速
- 本地 fixture（RCSB 1HSG 下载）：`tests/e2e/fixtures/1hsg.pdb`（1686 atoms / 326 residues / MK1）、`tests/e2e/fixtures/1hsg.cif`

## 本次（MOL-04b）代码改动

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

- `src/tests/unit/adapter-picking-capture.test.ts`（新文件，9 个用例）：空 mask 不可 pick/findAtom；无投影仍可拾取；非空 mask 限制；重复后缀 key 与 hidden 对象；scale+background 出图时生效且结束后恢复；默认参数不触碰 helper/背景；默认文件名与仅 background；绘制异常仍恢复；scale=1/非有限值不改变 resolution。
- `src/tests/unit/session.test.ts`：
  - 新增「restores loaded objects and the committed domain when opening a project fails」（第 676 行）：旧 domain 为 PDB `1hsg`，失败项目第一对象用冲突 id `1hsg`（mmCIF 有效）、第二对象 `broken`（解析抛错）；失败后断言 viewer 中 `1hsg` 的 format 回到 `pdb`、仅有 `1hsg` 被装载、投影仍是旧 domain。
  - **证伪**：把该用例放到未修复父提交 `4d256a2` 上运行 → `1 failed | 12 passed`，失败点 `expected 'mmcif' to be 'pdb'`；在最终代码 `ffcdf9e` 上 → `13 passed`。
- `tests/e2e/shortcuts-and-visibility.spec.ts`（新文件）：S 只切换一次 Pick 与 Pick 面板、在命令输入框内按 S 不触发、再按退出；`show cartoon, polymer` 后点击原子选中，`deselect` + `hide everything` 后点击原位置及 ±6px 均不再产生选区，Measure 磁吸无 `snap-label`。
- `tests/e2e/interactions-and-delivery.spec.ts` 最后一条：Capture 选择 `scale=2`、`background=dark`，断言输出 PNG 宽高 = 画布 drawing buffer ×2、左上角像素接近 `#1f2937`（RGB 31/41/55）、下载文件名 `integrated-capture-2x.png`、对话框关闭且结束后 `lighting.background` 仍为 `white`。
- `tests/e2e/helpers.ts`：`getState` 动态 import，无 `new Function`。

## 实际执行的命令与结果

### 类型检查

```text
$ npm run typecheck
> molstudio@0.1.0 typecheck
> tsc --noEmit
TSC_EXIT:0
```

### 单元测试（Vitest，最终提交 `ffcdf9e`）

```text
$ npm test
 RUN  v2.1.9 /home/agentuser/.dsh/bot/workspace/MolStudio-integration

 ✓ src/tests/unit/session.test.ts (13 tests) 171ms
 ✓ src/tests/unit/adapter-picking-capture.test.ts (9 tests) 8ms
 ✓ src/tests/unit/adapter-camera.test.ts (4 tests) 5ms

 Test Files  3 passed (3)
      Tests  26 passed (26)
   Start at  19:32:42
   Duration  6.58s (transform 2.52s, setup 0ms, collect 5.96s, tests 184ms, environment 0ms, prepare 131ms)
TEST_EXIT:0
```

回滚用例证伪（临时 detached worktree `/tmp/mol04b-falsify`，已删除）：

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

### 生产构建（最终提交 `ffcdf9e`）

```text
$ npm run build
> molstudio@0.1.0 build
> tsc --noEmit && vite build
vite v6.4.6 building for production...
✓ 3130 modules transformed.
dist/index.html                              0.42 kB │ gzip:   0.29 kB
dist/assets/molstarAdapter-Cd3X4JXo.css     72.91 kB │ gzip:  16.44 kB
dist/assets/index-DcfqvmaE.css              73.92 kB │ gzip:  12.13 kB
dist/assets/index-C2xGgVrJ.js               435.92 kB │ gzip: 127.37 kB
dist/assets/molstarAdapter-D10wA26k.js   3,217.95 kB │ gzip: 909.63 kB
✓ built in 9.90s
BUILD_EXIT=0
```

（仅有 molstarAdapter 分块 >2500 kB 的 Vite 体积警告，不影响构建。）

### 端到端测试（Playwright，真实 Chromium + 真实 Mol*）

完整套件连续运行两次（`npm run test:e2e`，workers=1，完成时间 UTC）：

```text
=== RUN 1（提交 83c8ecd，日志 /tmp/integ-e2e-mol04b-1.log）===
> molstudio@0.1.0 test:e2e
> playwright test
Running 8 tests using 1 worker
  ✓  1 tests/e2e/core-flows.spec.ts:17:1 › loads local PDB/mmCIF and runs the §13.1 script against real Mol* (48.7s)
  ✓  2 tests/e2e/core-flows.spec.ts:74:1 › CLI completion, history, ghost echo and failed commands never commit (23.7s)
  ✓  3 tests/e2e/core-flows.spec.ts:153:1 › sequence/3D selection, HUD, ASHLC and named selection editing share one AtomSet (33.8s)
  ✓  4 tests/e2e/core-flows.spec.ts:255:1 › context menu, magnetised CA measure, local interactions and pocket stay in sync (1.4m)
  ✓  5 tests/e2e/interactions-and-delivery.spec.ts:54:1 › surface patch, pocket/interactions tools, CSV export and T26 parallel ASHLC (2.2m)
  ✓  6 tests/e2e/interactions-and-delivery.spec.ts:160:1 › T27 recipe, ghost echo and single-step undo/redo (22.8s)
  ✓  7 tests/e2e/interactions-and-delivery.spec.ts:227:1 › palette, lighting, project save/new/reopen and PNG capture (1.9m)
  ✓  8 tests/e2e/shortcuts-and-visibility.spec.ts:12:1 › S toggles Pick once and hidden atoms are not pickable or magnetised (18.7s)
  8 passed (8.0m)
EXIT:0   2026-12-16T11:32:03Z

=== RUN 2（提交 ffcdf9e，日志 /tmp/integ-e2e-mol04b-2.log）===
> molstudio@0.1.0 test:e2e
> playwright test
Running 8 tests using 1 worker
  ✓  1 tests/e2e/core-flows.spec.ts:17:1 › loads local PDB/mmCIF and runs the §13.1 script against real Mol* (53.5s)
  ✓  2 tests/e2e/core-flows.spec.ts:74:1 › CLI completion, history, ghost echo and failed commands never commit (23.3s)
  ✓  3 tests/e2e/core-flows.spec.ts:153:1 › sequence/3D selection, HUD, ASHLC and named selection editing share one AtomSet (36.9s)
  ✓  4 tests/e2e/core-flows.spec.ts:255:1 › context menu, magnetised CA measure, local interactions and pocket stay in sync (1.3m)
  ✓  5 tests/e2e/interactions-and-delivery.spec.ts:54:1 › surface patch, pocket/interactions tools, CSV export and T26 parallel ASHLC (2.1m)
  ✓  6 tests/e2e/interactions-and-delivery.spec.ts:160:1 › T27 recipe, ghost echo and single-step undo/redo (22.3s)
  ✓  7 tests/e2e/interactions-and-delivery.spec.ts:227:1 › palette, lighting, project save/new/reopen and PNG capture (1.9m)
  ✓  8 tests/e2e/shortcuts-and-visibility.spec.ts:12:1 › S toggles Pick once and hidden atoms are not pickable or magnetised (17.9s)
  8 passed (7.9m)
EXIT:0   2026-12-16T11:40:48Z
```

开发服务器由 Playwright webServer 启动（`npm run dev -- --port 5200 --strictPort`，真实 Mol*，无 mock/demo 分支）。RUN 1 与 RUN 2 的应用代码与 E2E 文件完全相同，仅 `src/tests/unit/session.test.ts` 在两次之间变更。

## T01–T27 逐项对照

状态说明：✅ 已由集成 E2E/单元/真实截图验证；◐ 部分验证或仅单元/代理验证（详见备注）；✗ 未验证或有明确缺口。

| 编号 | 状态 | 证据与说明 |
| --- | --- | --- |
| T01 Header 不含传统菜单 | ✅ | E2E `palette, lighting...` 验证 Header 按钮与 Ctrl+K 命令面板；实拍 `integrated-13-1.png` 显示 Header 仅 MolStudio/Open/Save/Undo/Redo/⌘K/Capture |
| T02 加载 PDB/mmCIF、多对象 | ✅ | E2E `loads local PDB/mmCIF...`：`1hsg.pdb` 为 1686/326，再载入 `1hsg.cif` 得 `1hsg` + `1hsg2`，`delete 1hsg2` 只删除第二对象 |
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
| T13 measurement 2/3/4 picks 与独立计算一致 | ◐ | 交互 Measure 已验证 Distance 2 次 CA 磁吸拾取与 5.39 Å 结果/overlay；CLI `angle`/`dihedral` 在早前真实浏览器探针中通过（`Angle ang 103.7°`、`Dihedral dih -95.0°`）；**测量工具条没有类型切换 UI**（只能走 CLI/StudioApi），且未做独立坐标公式对照测试 |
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
| — 新增：S 快捷键 / 隐藏原子不可拾取 | ✅ | 新 E2E `shortcuts-and-visibility`（RUN 2: 17.9s）与单元测试覆盖：S 单次切换 Pick+面板、输入框内不触发、`hide everything` 后点击原原子位置不产生选区且无磁吸；`adapter-picking-capture.test.ts` 覆盖空 mask/隐藏对象/无投影语义 |
| — 新增：openProjectFile 失败回滚 | ✅（单测） | `session.test.ts:676` 的 id 冲突用例在 `4d256a2` 上失败（`mmcif` vs `pdb`），在修复后通过；无浏览器端失败项目文件 E2E |
| — 新增：PNG capture scale/background | ✅（2× + dark E2E） | E2E 在 RUN 2 用时 1.9m（含 Capture），断言 2× 尺寸、深色左上像素、文件名、背景恢复；单元测试覆盖 scale/background、仅背景、默认不触碰、异常恢复、scale=1/NaN。**4× 与 white 背景组合未做 E2E**，仅代码路径与单测覆盖 |

## 已知缺口与未验证项（必须如实告知）

1. **T23 PyMOL 预设切换/双击**：仅单元测试，集成 E2E 只覆盖默认 `modern` 预设；未做真实浏览器 PyMOL 预设切换与双击验证。
2. **T25 的 26 行与 CA 回退**：E2E 未断言 Interactions 26 行；48 px CA 回退仅单测覆盖；X-Ray 只覆盖契约单测。
3. **T13 交互式 Measure 类型切换**：测量工具条无 Angle/Dihedral 按钮，CLI/StudioApi 可用但无独立坐标公式对照。
4. **T05/T06/T07/T12/T19**：缺少固定 PyMOL oracle、altloc/insertion/multi-model fixture、重复 show 幂等专门用例、完整 popover 键盘/触屏回归、坐标/拓扑变更 stale 语义测试。
5. **T18/T21/T22**：Pocket/Interactions 为几何启发式，未与外部实现逐项对拍；无 GPU 路径与 ray 质量验证；无内存泄漏/大结构压力基准。
6. **P1 未包含项**：Superpose、Clipping、Scenes、PML 导出/导入未实现；Script 历史不随项目持久化；Angle/Dihedral 交互 UI 未实现。
7. **Capture 限制**：仅在 SwiftShader 软件 WebGL 实测；E2E 实测 2× + dark 的 PNG 输出（整个用例 1.9m，Capture 本身约数分钟级），未验证 4× 与 white 背景的浏览器端输出；`capturePng` 仍需 viewer 已挂载。
8. **项目打开失败回滚**：只有单元测试（id 冲突 + 第二对象解析失败），无 E2E；仅验证 viewer 对象重载与 loadedViewerIds 清理，不覆盖异步相机/UI 通知的更多组合。
9. **截图边界**：`docs/screenshots/mol04b-*.png` 为 Designer 的 UI 改前/改后实拍，其中成对图依赖临时 mock seed 打开面板，seed 已在 `fcc5828` 删除；删除 demo 后的默认 app 只能提供「仅改后」空状态图（见 `docs/screenshots/README.md`）。真实 3D 场景截图见 `integrated-*.png`（MOL-04 时采集，同一 1HSG fixture、1440×900、DPR 1）。
10. **性能数字只代表本机 SwiftShader**：E2E 完整 8 条约 8 分钟；PNG 1× 单测探针约 24 秒，2× E2E 用例 1.9 分钟；非通用性能承诺。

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

## 验证后提交

- **被测代码/测试 SHA：`ffcdf9e3462025c896fb25b5a4d38325914d450c`**（`feat/integration`；其上仅追加本 `docs/verification.md` 的文档提交，不改变应用/测试代码）。
- 验证结论（最终代码树）：`npm run typecheck` 退出 0；`npm test` 3 files / 26 tests passed；`npm run build` 退出 0；`npm run test:e2e` 在 `83c8ecd` 与 `ffcdf9e` 上各 8 passed（8.0m / 7.9m）。
- 未 push；PR/远端发布由 Chief 执行。

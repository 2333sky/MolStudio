# MolStudio

MolStudio 是一个基于 [Mol* 5.0.0](https://molstar.org/) 的浏览器分子可视化工作台，面向结构生物学用户提供现代 GUI 交互，同时保留可复现的 PyMOL 风格单行命令、Script 会话与 Recipes。界面采用单一浅色主题（`color-scheme: light`），默认白色背景，不提供暗色主题选项。方案与验收基线见 `docs/plan-v0.4.md`，本次集成的验证记录见 [`docs/verification.md`](docs/verification.md)。

在线演示：<https://2333sky.github.io/MolStudio/>（GitHub Pages 部署，与 main 分支同步）。

## 交互参考

### 序列选择

序列栏与命令行、3D 视图共享同一选择模型（AtomSet），操作语义如下：

| 操作 | 行为 |
| --- | --- |
| 单击残基 | 选中整个残基，替换当前选区 |
| Shift + 单击残基 | 以锚点残基到点击残基做范围选择（等价 `resi lo-hi`） |
| Ctrl/Cmd + 单击残基 | 加选：将该残基并入当前选区，支持多位点选择 |
| 单击链标识 | 选中整条链；配合 Ctrl/Cmd 为加选 |

### 着色（C 菜单）

右栏对象/选区的 `C` 菜单层级与开源 PyMOL `menu.py`（`mol_color` / `all_colors`）一致：

- **方案子菜单**：`by element`（CPK、碳原子预设与 set 2–6）、`by chain`、`by ss`、`by rep`、`spectrum`（rainbow / b-factors / pLDDT）、`auto`。
- **命名颜色组**：reds、greens、blues、yellows、magentas、cyans、oranges、tints、grays 共九组，逐项标注 PyMOL 三位色码与色样。
- `by ss` 与 PyMOL `util.cbss` 等价：helix 取 `ss H`，sheet 取 `ss S`，loop 取 `ss L+''`（包含未指派的 coil 残基）。
- `by rep` 仅着色指定表示中可见的原子，并在 Script 面板回显等价 PML 命令。

着色通过原位更新 Mol* overpaint 层实现，不重建表示几何；连续执行 `color` 不影响已存在的 cartoon 等表示（E2E 回归覆盖）。

### 标签（L 菜单）

`L` 菜单提供与 PyMOL `mol_labels` 一致的标签项；自定义标签模板支持完整 printf 格式规格（如 `%1.2f`）。

## 启动方法

要求：Node.js 20+（本次验证使用 Node v22.22.2 / npm 10.9.7）。

```bash
npm install
npm run dev        # http://127.0.0.1:5173，默认使用真实 Mol* 引擎
npm run build      # tsc --noEmit && vite build
npm run preview    # 预览 dist/
```

其他常用命令：

```bash
npm run typecheck  # tsc --noEmit
npm test           # Vitest 单元测试
npm run test:e2e   # Playwright 端到端测试（真实 Chromium + 真实 Mol*）
```

打开页面即加载真实 Mol* 引擎，没有 mock/demo 分支：MOL-04b 已移除 `VITE_UI_DEMO`、`demoSeed`/`DemoBackdrop` 与 `DEMO_MODE`，全部 UI 状态只来自真实 `StudioSession`。

E2E 测试说明：

- `playwright.config.ts` 会在 5200 端口复用或启动 `npm run dev -- --port 5200 --strictPort`，测试文件读取 `tests/e2e/fixtures/1hsg.pdb` 与 `1hsg.cif`（来自 RCSB 1HSG 下载的本地 fixture，不依赖测试时联网）：
  - `1hsg.pdb` SHA-256 `d430675c358060808ef614002cfdcfcfa824714d89f1240adf5749d2ba60fed2`（168,075 bytes）
  - `1hsg.cif` SHA-256 `d2ba73b5c4be05c45275571bbb4dd042347927f91c6c05038c0df5d1ce23c268`（212,124 bytes）
- 若本机 Playwright 自带浏览器版本缺失，会回退到 `~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome` 中最新的 Chromium；也可用 `E2E_CHROMIUM_PATH` 显式指定。
- 选择/加载 fixture 位于 `tests/fixtures/selection/`（`1ubq.pdb`、`4hhb.pdb`、人工 `alt_ins.pdb`、`dist3.pdb`、`multimodel.pdb`/`.cif`，来源与 SHA-256 见该目录 `README.md`）；固定 PyMOL oracle 与兼容等级见 [`docs/support-matrix.md`](docs/support-matrix.md)。
- 无 GPU 环境使用 SwiftShader 软件 WebGL，真实 Mol* 渲染很慢：完整 E2E 共 29 条（8 个 spec），覆盖结构加载与选择语言、双鼠标预设、Measure、Pocket/Interactions（含 Angle 列与 3D 标签）、Superpose/Clipping/Scenes、Script 编辑器与 PML 往返、序列范围与加选、级联 C 菜单，以及着色后表示持久化；单次实测耗时与完整日志见 [`docs/verification.md`](docs/verification.md)。PNG 截图 1× 约 20–25 秒，2× 约 1–2 分钟。建议单进程（`workers: 1`）运行，并给 Capture 用例留足超时。

## 操作示例（§13.1 / 1HSG）

加载 `tests/e2e/fixtures/1hsg.pdb` 后，在底部 `PyMOL>` 输入栏逐行输入（或从 Recipes 运行“配体结合口袋视图”）：

```pml
hide everything
show cartoon, polymer
color gray80, polymer
select ligand, resn MK1
show sticks, ligand
color yellow, ligand
select pocket, byres (polymer within 5 of ligand)
show sticks, pocket
color cyan, pocket
count_atoms pocket
zoom ligand, 8
bg_color white
```

该脚本在 1HSG 上选中 45 个原子的配体 MK1 与 236 个原子 / 33 个残基的 5 Å 口袋；同一命令系统同时服务于 GUI（Selection HUD、右栏 ASHLC、3D 右键菜单）、Sequence 操作、Recipes 与 CLI。

## 支持矩阵

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 加载本地 PDB / mmCIF、多对象 | ✅ | 稳定对象 ID（`1hsg`、`1hsg2`…），对象可独立删除；`fetch` 可从 RCSB 获取（需要网络） |
| 选择语言（链/残基/名称/布尔/`byres`/`within`/命名选择） | ✅ | CLI、Sequence、3D 拾取、HUD、ASHLC、Recipe 共用同一 AtomSet；命名选择支持嵌套、重命名、删除；序列栏支持整残基、范围与多位点加选（见「交互参考」） |
| 表示与颜色（cartoon/sticks/spheres/surface/lines） | ✅ | `show`/`hide`/`show_as`/`as`/`color`/`set_color`；Surface 以局部补丁投影，不产生子集气泡；着色原位更新 overpaint 层，不重建表示几何（E2E 回归覆盖） |
| Selection HUD 与右栏 ASHLC / Rep Chips | ✅ | 非空选区自动出现；右侧逐行/逐表示控制独立于当前选区；`C`/`L` 菜单层级与开源 PyMOL 一致（见「交互参考」） |
| 双鼠标预设（Modern / PyMOL Classic） | ✅ | 真实浏览器 E2E 验证 Modern 单击原生聚焦/高亮且不写 `(sele)`、空白重置、Shift+单击加入；PyMOL 单击按粒度切换 `(sele)`、250 ms 内双击回滚且不留下多余 Undo；两预设共享左拖旋转、中键/Shift+左拖平移、滚轮缩放、右键菜单；PyMOL 预设下中键**单击**以光标下残基质心居中相机（移动超过 4px 仍按平移处理），Modern 预设保持 Mol* 原生行为 |
| Modern 聚焦表示跟随 MolStudio 颜色 | ✅ | 聚焦（focus）时 Mol* 原生聚焦表示会在 MolStudio 掩码之外绘制原子；MolStudio 把原子颜色 / `stick_color` / 对象颜色同步到这些原生单元的 overpaint 层，因此对残基改色无需先手动 `show sticks`；相互作用圆柱（`structure-focus-surr-nci-repr`）不参与着色 |
| 磁吸 Measure 与类型切换 | ✅ | 工具条提供 Distance / Angle / Dihedral 分段（原生 radio、支持键盘切换、切换清空已有 picks），悬停 Cartoon 优先磁吸 `CA`；独立坐标公式单元测试覆盖距离/角度/二面角，T13 会话测试覆盖 2/3/4 picks、取消与切换，真实浏览器 E2E 通过同一拾取路径完成 Distance、3 点 Angle 与 4 点 Dihedral 并验证结果/overlay |
| 无表示提示与 390 窄屏空态 | ✅ / ◐ | 载入结构后默认直接显示 cartoon（无需再点一次）；只有在没有可见表示时（`hide everything` 之后，或结构不含聚合物）视口才居中显示 `Nothing shown yet` 卡片，`Show cartoon` 按钮经 `executeCommand('show cartoon, polymer')` 执行；工具面板打开时提示右移避让（`<900px` 暂时隐藏，关闭后恢复）。390px 空态标题自动换行完整显示，Measure 条在 480/320px 不溢出。以上由真实浏览器探针与改前/改后实拍验证，**未加入 E2E 断言** |
| 3D 右键菜单 | ✅ | 配体/残基/链/口袋等上下文动作，直接拉起 Pocket/Interactions 且不污染 `(sele)` |
| 底部 Results 抽屉与 Active Overlays | ✅ | 宽表 Results、CSV 导出、overlay 独立显隐、Focus/Sele/删除动作；展开时右栏 ASHLC 可并行操作 |
| Pocket / Interactions | ✅ | 口袋按配体 5 Å heavy-atom/byres 几何启发式；Interactions 为 heavy-atom 几何启发式（无氢原子时给出警告），经 Mol* 原生 `extensions/interactions` 渲染，Results 含参数、单位与 Angle (°) 列，可开关 3D 键长标签，ligand/cutoff/showLabels 随项目持久化 |
| Recipes 与 GUI 幽灵回显 | ✅ | 内置 `ligand-pocket-view`、`publication-cartoon`、`ligand-interactions`、`plddt-confidence`（无 pLDDT 数据时明确禁用并说明原因）；Recipe 为单步可撤销事务 |
| CLI 补全、历史、错误与 Script 面板 | ✅ | 单行 `PyMOL>`、参数级补全、历史、键盘导航、错误不提交、Script 面板输出完整命令序列 |
| 保存 / 重载项目与基础 Undo/Redo | ✅ | 项目 JSON 保存对象、选择、结果、overlay、光照、profile 与相机，阶段 6 追加裁剪、场景、相机模式、stick 半径与 Superpose 元数据；重载恢复状态；Script 历史不随项目持久化 |
| PNG 截图 | ✅ / ⚠️ | 输出真实视口 PNG（需已加载结构并挂载 Viewer），支持 1×/2×/4× 与当前场景/白色背景并在出图后恢复场景；E2E 实测 2× + White 覆盖（先设自定义浅色 `#e2e8f0`，出图后恢复），软件 WebGL 下较慢（1× 约 20–25 秒，2× 约 1–2 分钟） |
| 光照预设与背景 | ✅ | 单一浅色主题；Classic/Flat/Outline/Soft shadows/Publication 预设与背景切换，默认白色，Lighting 仅提供 White 与自定义 hex（无 Dark 选项）；旧项目/旧脚本中的 `dark` 自动映射为 `white`，自定义 `#hex` 保留用于科研出图 |
| Superpose / Clipping / Scenes、PML 导入导出 | ✅（阶段 6） | 左栏三处 ComingSoon 占位已替换为真实面板：Superpose（mobile/reference、序列或显式原子对、预览/应用、匹配对表、RMSD、恢复/撤销，标 MolStudio extension，不宣称 PyMOL `super`/`cealign` 等价）；Clipping（near/far/slab、Fit all、Reset，映射到 Mol* 相机裁剪，不改 Domain 原子）；Scenes（capture/recall/rename/delete/场景文件导入导出，快照相机/裁剪/光照/可见性/表示）；PML 白名单子集导出/导入与 Script 编辑器（逐行结果、默认遇错停止、Atomic 回滚一次撤销）；`orient`/`turn`/`move`/`bg`/`copy`/`delete all` 已实现（approximate），`view`/`save`/`align` 显式 unsupported，`super`/`cealign` 仍 P2 未注册；阶段 8 补齐旧项目加载对不可改写 Superpose 源的显式 UI 拒绝，以及非恒等变换/多模型拒绝的真实浏览器回归 |
| SASA、密度、轨迹、校验、突变等 P2/P3 | ❌ | 明确不在本次范围 |
| TMol 左栏工具与径向轮盘 | ✅ / ⚠️ | 左栏直接显示 TMol 图标（不进 More）；面板指向 MolStudio 自带的原生 Score 服务 `services/tmol`（REST + MCP，不依赖 MolBridge 运行时；地址存 `localStorage`，未配置时明确显示「No backend configured」且完全惰性，不发请求、不产生演示数据）；Score / Repack / Minimize / Mutate 四类作业、逐残基能量着色（蓝负红正）、已校验修订历史（产物 SHA-256 通过后才替换显示结构）、作业取消；命令面 `tmol <verb> [object, key=value ...]`；TMol 面板固定时在残基上右键打开径向轮盘（Score / Repack / Minimize 直接执行，Mutate 交给面板）。算法在服务端（RosettaCommons/tmol 无法在浏览器运行），真实计算由本地 CPU 或远程 CUDA 的原生服务完成，单元测试注入 fake fetch、真实回归走 `services/tmol` 与浏览器，详见 `docs/tmol.md` 与 `services/tmol/README.md` |

## 科学限制与已知边界

- **不是 PyMOL 的完整兼容实现**：只实现并验证了文档列出的确定性命令子集，不执行任意 Python，不承诺 PSE 兼容或 ray 像素级复刻。
- **Interactions 为几何启发式**：基于 3D 坐标与元素/残基分类推断 H-bond、Hydrophobic、Salt bridge；缺少氢原子时 H-bond/盐桥判定与质子化修正不精确，结果会附带明确警告。阈值、参考原子与单位记录在结果与 CSV 中。
- **Binding pocket 为几何定义**：默认以配体（或指定参考）为参考，`within 5 Å` 的 `byres` heavy atoms；不进行空腔检测、打分排序或可药性预测。
- **pLDDT** 仅在结构自身确携带置信度数据时启用；实验结构的 B-factor 不会被当作 pLDDT，缺失时 Recipe 明确禁用。
- **测量值**来自当前坐标的欧氏距离/角度/二面角；坐标或拓扑变化后是否更新取决于所选结果的 revision 语义（见验证记录）。
- **性能未做通用承诺**：本次验证环境为 2 核 CPU、无 GPU 的 SwiftShader 软件渲染，仅记录了端到端耗时与截图耗时，不代表桌面 GPU 下的性能指标。
- **项目持久化**：保存对象、选择、结果、overlay、光照、鼠标预设与相机；Script 行为会话记录，不写入项目文件，重载后为空。
- **交互式 Measure**：距离/角度/二面角的类型切换、键盘操作、2/3/4 点拾取、取消与独立坐标公式均有单元测试或真实浏览器 E2E 覆盖；浏览器 E2E 在同一真实 1HSG 场景完成 Distance、Angle、Dihedral 三种结果。

## 第三方许可说明

本项目源码以 MIT 许可声明（`package.json` 中 `"license": "MIT"`）。主要运行时与开发依赖的许可（依据已安装包的 `package.json`）：

| 依赖 | 已安装版本 | 许可 |
| --- | --- | --- |
| molstar | 5.0.0 | MIT |
| react / react-dom | 18.3.1 | MIT |
| zustand | 5.1.0 | MIT |
| lucide-react | 0.469.0 | ISC |
| typescript | 5.9.3 | Apache-2.0 |
| vite | 6.4.6 | MIT |
| vitest | 2.1.9 | MIT |
| @playwright/test | 1.66.0 | Apache-2.0 |
| jsdom | 25.0.1 | MIT |
| @testing-library/react | 16.3.3 | MIT |
| @vitejs/plugin-react | 4.7.0 | MIT |

传递依赖的版本锁定在 `package-lock.json`，其许可见各包自身 `node_modules/*/package.json` 或上游仓库；发布二进制/静态站点时请随分发保留相应许可文本。Mol* 及其子依赖的版权文本以 `node_modules/molstar` 内声明与上游仓库为准。

## 验证记录与集成截图

完整的命令、SHA、测试结果、T01–T27 对照、资源与耗时数据以及未验证项记录在 [`docs/verification.md`](docs/verification.md)；参数级 PyMOL 兼容矩阵（exact/approximate/extension/unsupported）见 [`docs/support-matrix.md`](docs/support-matrix.md)。

### 当前主题：Light UI（主题基线 `16a66a7`，阶段 7 视觉收尾 `7091e42`）

Light UI 主题的 14 张基线实拍位于 `docs/screenshots/light-*.webp`（真实 Chromium 1248 + 真实 Mol*，无 demo/无 mock，1440×900 或 390×844，DPR 1；采集于 `16a66a71a945ddd48e681690cac38a2770f4ae41`，改前基线为 `21e619f`）：

- `light-01-empty-1440x900.webp` — 空状态与引导卡片
- `light-02-loaded-no-reps-1440x900.webp` — 载入 1HSG、无表示提示
- `light-03-section-13-1-1440x900.webp` — §13.1 脚本结果与选区 HUD
- `light-04-context-menu-1440x900.webp` — 3D 配体右键菜单
- `light-05-command-palette-1440x900.webp` — 命令面板
- `light-06-lighting-panel-1440x900.webp` — Lighting 面板（White/自定义 hex 与 Reset）
- `light-07-capture-dialog-1440x900.webp` — Capture PNG 对话框（Current scene / White）
- `light-08-results-pocket-1440x900.webp` — Pocket 工具与 Results 抽屉
- `light-09-results-interactions-1440x900.webp` — Ligand interactions 结果与单行 Results 头部
- `light-10-recipes-panel-1440x900.webp` — Recipes 面板
- `light-11-measure-1440x900.webp` — 磁吸 CA 距离测量与 overlay
- `light-12-console-drawer-1440x900.webp` — Console 抽屉
- `light-13-empty-390x844.webp` — 390×844 空状态
- `light-14-loaded-390x844.webp` — 390×844 载入状态

逐场景说明与量测见 [`docs/screenshots/README.md`](docs/screenshots/README.md)；Light UI 期完整验证（MOL-22，`16a66a7`）的 typecheck、45 条单测、build 与 10 条 E2E（10 passed，9.8m，端口 5200，日志 `/tmp/mol22/e2e.log`）记录在 [`docs/verification.md`](docs/verification.md) 的 Light UI 章节。
- 阶段 7（MOL-24-7，代码候选 `7091e42d194e5d9d496119da748f2b01c0b73d34`，基线 `97d3caadd1aba2c33e6a3fa3f925a84abeea61cd`）是浅色 UI 的视觉与可用性收尾：工具面板打开时抑制左栏提示浮层；Superpose/Scenes 面板滚动区与底部说明固定；Superpose/Clipping/Scenes/Pocket/Interactions 空态改为紧凑引导卡片与可用 CTA（不再展示禁用表单）；More 列表、紧凑控件 40×40 触控尺寸、禁用控件 `title` 说明；键盘焦点停在面板内并由 Escape 返回工具轨（Scenes 重命名先取消再关闭）；390×844 Script 抽屉逐行结果完整可见。`docs/screenshots/mol24-7-*.webp` 收录 10 组（20 张）改前/改后同数据实拍，完整 31 组与量测在仓库外 `obs-molstudio/designer-stage7/`；阶段 7 验证与证据边界见 [`docs/verification.md`](docs/verification.md) 阶段 7 章节。
- 阶段 8（MOL-24-8-FINAL，代码/测试候选 `bb031c2ee8c8c49e8daf83d59f2a1ba4bb1c7ef9`，基线 `7091e42d194e5d9d496119da748f2b01c0b73d34`）为最终收尾：序列栏 1D 占位文案改为准确的只读说明；旧项目加载在提交前校验 Superpose 源可改写性，失败时保留原项目并通过 `Open project` 提示明确错误；新增旧项目单测与三条真实浏览器回归（非恒等 Superpose 真实坐标、多模型 PDB/mmCIF 拒绝、旧项目 UI 提示）；同步全部文档与 10 组阶段 7 截图。最终门禁命令与结果见 [`docs/verification.md`](docs/verification.md) 阶段 8 章节和 `/tmp/mol24-8-final/`。
- 阶段 6（MOL-24-6-P1，代码候选 `6c4a3be3adb0db7e43b02827abcfe320c5f5251c`）实现 P1 Superpose / Clipping / Scenes / PML 子集并移除左栏 ComingSoon 占位：typecheck/build exit 0、单测 18 files/187 tests、25 条真实浏览器 E2E（25 passed，16.0m，exit 0，端口 5290，日志 `/tmp/mol24-6-p1/e2e-final.log`）；20 张改前/改后实拍位于 `docs/screenshots/mol24-6-*.webp`。详见 [`docs/verification.md`](docs/verification.md) 的阶段 6 章节与 [`docs/screenshots/README.md`](docs/screenshots/README.md)。
- 阶段 5（MOL-24-5，代码候选 `e6abc16f59d28dee755b762317f274b89c133318`）的终版验证：typecheck/build exit 0、159 条单测、20 条真实浏览器 E2E（20 passed，13.8m，端口 5289，日志 `/tmp/mol24-stage5/e2e-final.log`）、固定 PyMOL 3.2.0a 的 125 条选择查询与 32 场景/120 条命令 oracle、T22 生命周期基准，以及调色板对齐的改前/改后实拍 `docs/screenshots/mol24-5-palette-*.webp`。T18/T21 收尾测试候选 `437219269a9b8ed1c293a3edcd9276cc963a3656`（不 import `src/` 的独立 pocket/interactions 几何 oracle + 2 条单测；T21 的 Capture PNG 2× 尺寸/左上白像素/捕获后视口背景断言写入证据行）使单测增至 16 files/161 tests，typecheck exit 0；该候选不改生产代码（`git diff --name-status e6abc16..4372192 -- src` 仅有新增测试文件 `src/tests/unit/pocket-interactions-oracle.test.ts`，生产源码无 diff），全量 E2E 20 passed 对应 `e6abc16`。详见 [`docs/verification.md`](docs/verification.md) 的阶段 5 章节。

### v0.4 历史记录（旧主题集成期）

以下 `integrated-*.webp`、`mol04b-*.webp`、`mol07-*.webp` / `mol07b-*.webp` 均为 v0.4 集成期的历史记录，不再代表当前浅色主题：

- `integrated-13-1.webp` — §13.1 1HSG 脚本结果
- `integrated-surface.webp` — 口袋局部 Surface 补丁
- `integrated-context-menu.webp` — 3D 配体右键菜单
- `integrated-measure.webp` — 磁吸 CA 距离测量与 Results 抽屉
- `integrated-results-tools.webp` — Pocket / Interactions 宽表与右栏并行
- `integrated-recipe.webp` — Recipe 运行后画面与 Script 面板
- `integrated-reopened.webp` — 项目保存后重新载入

MOL-04b 的 5 项视觉修复与 demo 路径删除的改前/改后实拍（1440×900、DPR 1）位于 `docs/screenshots/mol04b-*.webp`，逐条属性对照见 [`docs/screenshots/README.md`](docs/screenshots/README.md)。

MOL-07 的 3D overlay 标签避让改前/改后实拍（1440×900、DPR 1，同一 1HSG 场景）位于 `docs/screenshots/mol07-before-*.webp` 与 `docs/screenshots/mol07-after-*.webp`；MOL-07b 的空态换行、无表示提示、Measure 类型切换、窄屏断点与工具面板避让改前/改后实拍（30 张，1440×900 / 390×844 / 1024×768 / 768×900 / 480×800 / 320×740，DPR 1）位于 `docs/screenshots/mol07b-*.webp`。对应标签计数、重叠面积与验证层级见 [`docs/verification.md`](docs/verification.md)。

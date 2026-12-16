# MolStudio：PyMOL-compatible Web Molecular Workbench

> 版本：v0.4 · 2026-12-16\
> 状态：技术设计 / 待实施；替代 v0.3；整合双人群融合交互架构与底层状态流收紧\
> 技术基线：Mol\* v5.0.0、React、TypeScript（若使用 v6，先执行 API 验证）\
> 参考产品：PyMOL、ProteinIQ PDB Viewer；不是其代码移植或完整兼容承诺。

## 1. 产品定位与本版变化

基于 Mol\* 构建面向科研人员的浏览器分子可视化工作台，同时兼顾**偏 GUI 的结构生物学/湿实验用户**与**PyMOL 重度用户**。通过渐进式显露的现代界面、右侧视觉化 ASHLC 对象面板、视口悬浮选择条与底部确定性 PyMOL 命令行，使 GUI、CLI 与未来 AI 共用同一套类型化业务命令层。

| 模块 | v0.1 | v0.2 / v0.3 延续决策 | v0.4 升级与纠偏 |
| --- | --- | --- | --- |
| 顶部 | 传统 File/Edit/Select 等菜单 | 删除传统菜单，保留极简操作条 | 引入全局 `⌘K` 面板统一检索 PDB/工具/历史 |
| 左侧 | 基础鼠标工具 | 三组工具、情境菜单、分析结果联动 | 纯化为模式与分析工具轨；移除重复的常驻 Rep/Color，交由悬浮选择条承接 |
| 3D 视口 | 基础点击选择 | 默认单击切残基选择 | 引入 `InteractionProfile`（Modern / PyMOL 双鼠标预设）、悬浮选择条、3D 右键菜单、磁吸与局部 X-Ray 测量 |
| 右侧 | ASHLC 对象操作 | 保留 ASHLC，增加独立 Results 标签页 | 专注 Scene Outliner：视觉化 ASHLC + 交互式表示芯片（Rep Chips）+ 轻量 Active Overlays 开关 |
| 底部 | CLI 后续阶段 | 单行 CLI + 展开日志 | 升级为可折叠宽幅 Inspector 抽屉（`Console` / `Results` / `Script`）+ 常驻单行 `PyMOL>` 与 GUI 幽灵回显 |
| 科研工具 | 扩展方向 | P1 配体、口袋、比对、场景；P2 更多分析 | 新增透明 PML 一键场景配方（Recipes）与 Sequence 1D 分析导航轨 |
| 底层状态 | 允许独立表示所有权 | 原子掩码 + 双权威状态桥 | 收紧为 **Domain Store 单一真理源（SSOT）单向投影**；M0 强制验证完整上下文 `Surface` 局部补丁渲染 |

不 fork Mol\* 内核作为默认路径；不承诺完整 PyMOL Python API、PSE 兼容或像素级 ray 复刻。MVP 不做化学拓扑编辑、QM/MM 自动建模、任意 Python 执行和 AI Agent。优先解决科学正确性、交互流畅度与可复现操作。

## 2. ProteinIQ 调研与取舍

核对日期：2026-12-16。依据其官方 [PDB Viewer 使用文档](https://proteiniq.io/app/pdb-viewer)、[PyMOL 命令指南](https://proteiniq.io/guides/pymol-commands)、[Viewers](https://proteiniq.io/docs/viewers)、[Changelog](https://proteiniq.io/docs/changelog)。以下为公开文档报告的功能，不是对其私有源码的分析或实际运行测试。产品状态可能变化。

| 参考功能 | MolStudio 设计取舍 | 阶段 |
| --- | --- | --- |
| 结构/选择情境化的显示与颜色工具 | 通过视口悬浮选择条（Selection HUD）就地承接，右侧视觉化 ASHLC 作为精确对象入口 | P0 |
| 点选粒度、序列范围选择 | 统一 SelectionEngine，支持 Modern / PyMOL 双鼠标预设 | P0 |
| 光照风格和截图 | 全局渲染状态；明确实时和高质量输出的区别 | P0 |
| 几何测量 | 逐原子拾取、磁吸预览、局部 X-Ray 透视、结果存档 | P0 |
| Clipping 与 Scenes | 可恢复的视图、裁剪参数 | P1 |
| 配体相互作用与口袋 | 底部宽幅结果表、独立 3D overlay、右键快捷入口与命令入口 | P1 |
| Superpose | 匹配原子、报告算法及 RMSD，默认保留原结构 | P1 |
| SASA、静电、密度图、构象验证 | 独立分析插件，方法/单位/参数可追溯 | P2 |
| 口袋预测、MSA、属性映射、轨迹 | 可插拔计算服务与图表联动 | P2 |
| 突变、rotamer、结构编辑 | 先预览后应用，生成派生结构 | P2 |
| 相似结构搜索、电影、能量最小化、计算工具交接 | 按研究需求扩展 | P3 |
| VR/AR、任意 Python | 不进入近期路线 | 暂缓 |

借鉴交互而非照搬整套产品。ProteinIQ 已提供成熟度较高的浏览器命令工作流，不能再将“Mol\* + PyMOL 命令”本身视为无人实现的创新点。本项目差异化重点为：双人群无缝融合交互、视觉化 ASHLC 对象体验、可开源复用的确定性转译器、原子级兼容测试、科研分析插件和可复现性。

## 3. 整体 UI/UX 与双人群交互融合

### 3.1 页面结构（v0.4 布局规格）

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ MolStudio [Open][Save][Undo][Redo]   [⌘K Search PDB / Tools…]   [Capture]  │
├────┬────────────────────────────────────────────────┬──────────────────────┤
│Pick│ Seq A: M V L [S P A] D K T N ... (含分析色标轨)│ Objects & Overlays   │
│────│                                                │ all        A S H L C │
│Meas│                                                │ ▾ 1hsg     A S H L C │
│Pock│                 Mol* 3D Viewer                 │   [Cartoon×][Sticks×]│
│Intr│        (支持右键上下文菜单 + 磁吸拾取)          │   Chain A  A S H L C │
│Supr│                                                │   MK1      A S H L C │
│Clip│                                                │ (sele)     A S H L C │
│────│    ┌── (sele) 12 res · 96 atoms ─────────────┐ │ (pocket)   A S H L C │
│Lght│    │ [Show▾][Hide▾][Color▾][Label][Zoom][Save][×]│ ────────────────── │
│Scen│    └─────────────────────────────────────────┘ │ Active Overlays (2)  │
│Rcpe│                    [Mouse: Modern▾][Fit][Axis] │  👁 Pocket (5Å)   [×]│
│More├────────────────────────────────────────────────┤  👁 Distance 1    [×]│
│    │ [Console] [Results: Pocket (14) ●] [Script] [▾]│                      │
│    │ Chain │ Res    │ Min Dist (Å) │ Actions        │ Properties ▸         │
│    │ A     │ ASP 25 │ 2.84         │ [Focus][+Sele] │                      │
├────┴────────────────────────────────────────────────┴──────────────────────┤
│ PyMOL> _                        ↳ last: show sticks, pocket   [History][Run]│
└────────────────────────────────────────────────────────────────────────────┘
```

桌面设计以约 1440×900 CSS px 为初始验证视口：左侧工具轨约 48 px；右侧对象栏约 340–380 px（可拖动调整、折叠）；底部单行 `PyMOL>` 输入栏常驻（36–44 px），上方宽幅 Inspector 抽屉默认折叠（展开约 240 px，可拖动调整）。顶部不使用传统 File / Edit / Select / Display / Analysis / Render 菜单。窄屏优先折叠右栏，左栏高级工具收进 More；触屏不依赖 hover。以上为设计参数，需根据真实界面验证。

### 3.2 区域职责与双人群动线分流

不再拆分“新手版 / 专家版”两套割裂界面，而是让两类用户在同一工作台上沿各自最顺手的动线触发同一套 `Command Registry`：

| 区域 | 主要承接人群 | 职责边界 |
| --- | --- | --- |
| **Header + `⌘K` 面板** | 通用 | 加载/保存/撤销重做/截图；`⌘K` 统一入口搜索 PDB/UniProt、唤起工具、跳转对象与历史命令 |
| **3D 视口 + 右键菜单 + 悬浮选择条** | 偏 GUI / 湿实验用户首选 | 直接在分子上浏览、点选、右键触发常用分析；产生非空 `(sele)` 后在视口底部就地改表示与着色 |
| **Left Tool Rail（纯化后）** | 通用 | 仅保留场景级与分析级工具（Pick、Measure、Pocket、Interactions、Superpose、Clipping、Lighting、Scenes、Recipes、More）；移除重复的常驻 Rep/Color |
| **Right Objects & Overlays** | PyMOL 老手首选 / 全局管理 | 保留 ASHLC 精确对象控制 + 现代视觉弹层与表示芯片；底部常驻轻量 Active Overlays 显隐开关，不再被大表格覆盖 |
| **Bottom Inspector Drawer** | 通用 | 可折叠宽幅抽屉，切换 `Console` / `Results (N)` / `Script`；支持与右侧 ASHLC 并行操作 |
| **Bottom `PyMOL>` 单行栏** | PyMOL 老手 / 进阶过渡 | 常驻确定性命令输入与补全；右侧实时以淡灰色幽灵回显最新 GUI 操作对应的标准命令 |

悬浮选择条严格绑定非空 `(sele)`，空选时自动收起，从根源消除“空选择误操作全场景”的歧义；右栏直接对某行操作，不需要先改变 `(sele)`；全局渲染工具明确标注 Scene；昂贵分析须明确选定范围。AI 独立抽屉，后续开放。

## 4. 左侧工具栏与分析工作流

### 4.1 纯化后的工具轨与默认可见项

将高频样式操作（Representation / Color）移交至 **悬浮选择条（Selection HUD）** 与 **右侧视觉化 ASHLC** 后，左侧 48 px 工具轨按**选择与分析、场景与配方、扩展**组织，保持低心智负担：

| 组 | 图标建议（Lucide） | 工具 | 作用域与主要参数 | 阶段 |
| --- | --- | --- | --- | --- |
| Pick | mouse-pointer-2 | Selection (Pick) | Atom/Residue/Chain/Object；Toggle/Add/Subtract/Replace | P0 |
| Analysis | ruler | Measure | Distance/Angle/Dihedral，磁吸拾取 + 局部 X-Ray | P0 |
| Analysis | target | Binding pocket | ligand/sele，距离阈值、byres | P1 |
| Analysis | network | Interactions | 选择 ligand；相互作用类别、阈值 | P1 |
| Analysis | layers-2 | Superpose | Mobile/Reference、匹配方法 | P1 |
| View | scissors | Clipping | Near/Far/Slab，Fit selection | P1 |
| View | sun | Lighting | 场景；Classic/Flat/Outline/Soft shadows/Publication | P0 |
| View | panels-top-left | Scenes | 保存/恢复相机及样式，命名、删除 | P1 |
| View | list | Sequence | 开关顶部序列条与 1D 分析导航轨 | P0 |
| Recipes | sparkles | Recipes | 透明 PML 一键科研场景配方（口袋/发表级卡通/pLDDT 等） | P0/P1 |
| Analysis More | droplets | SASA | All/Chain/Sele、探针半径、采样参数 | P2 |
| Analysis More | search | Find pockets | 无配体口袋预测，算法、排序 | P2 |
| Analysis More | check-circle | Validation | clash、rotamer、Ramachandran（分模块） | P2 |
| Analysis More | dna | Mutate | residue、氨基酸、rotamer、预览/应用 | P2 |
| Analysis More | zap | Electrostatics | 近似估计 / 外部 APBS DX map | P2 |
| Analysis More | grid-3x3 | Density | CCP4/MRC、等值面、局部裁剪 | P2 |
| Analysis More | chart-line | MSA / Trajectory / Attributes | 序列映射、时间帧、属性着色 | P2 |
| Output More | send | Send to | 计算任务交接、输入文件预览 | P3 |

P0 默认常驻 Pick、Measure、Lighting、Sequence、Recipes 和 More；P1 增加 Pocket、Interactions、Superpose、Clipping、Scenes，具体常驻项可配置。Export（Capture）默认在 Header。

P0 的 Lighting 不承诺完整路径追踪；高质量光照取决于 Mol\* 版本与 GPU 支持，必要时降级至 SSAO。pLDDT 仅在来源确认时启用，不能把所有实验 B-factor 当作置信度。

### 4.2 Popover 与工具状态

* 悬停/键盘 focus 展示 tooltip；点击固定 popover，Escape 或点击外部关闭；参数编辑中避免鼠标移出误关。触屏只用点击。
* 左侧按钮突出显示当前 active tool；小圆点表示对应分析仍有 overlay，不能把它误解为运行状态；运行、失败、过期用独立状态提示。
* 选择模式与测量拾取互斥；关闭工具菜单不应自动删除已保存结果。提供明确 Cancel、Hide overlay、Delete result 三个操作。
* 工具菜单通过同一 SelectionEngine 捕获目标快照。运行期间改变选择不改变任务输入。
* 每个工具都支持无结构、空选择、无配体等禁用状态及提示。耗时分析有进度、取消与失败反馈。
* 所有快捷键在输入框聚焦时不劫持文本；Escape 优先按栈逐层关闭，而非清空整个场景。

### 4.3 典型工具工作流

**Selection**：支持 `Modern`（默认单击聚焦、`Shift`+单击选区、或进入 Pick 模式连续选区）与 `PyMOL Classic`（默认单击切换残基选择）双预设 → 3D/Sequence 同步 `(sele)` → 底部自动浮出 Selection HUD → 可选 Save as named selection。

**Measure**：Distance/Angle/Dihedral → 依次拾取 2/3/4 个真实原子 → 悬停 Cartoon 时实时磁吸高亮真实 `CA` 并跟随浮标 `Snap → A:ASP25:CA`，点击直接采纳（无打断式弹窗）；支持局部 X-Ray 侧链透视 → 计算 Å/度 → 保存为 measurement 对象 → 写入底部 Results 面板与右侧 Active Overlays。取消只清除当前 picks；已保存测量保留。坐标变化时重新计算或标记过期。

**Binding pocket**：在配体上右键直接触发，或从左栏打开 → 距离（默认 5 Å，可调）→ 计算距离邻域并扩展至完整残基 → 底部 Results 宽表展示残基 ID、最短原子距离、输入版本 → 支持 Save as selection、Show sticks、Color、CSV。几何邻域不是预测口袋，也不是自动催化位点识别。

**Ligand interactions**：指定明确的配体实例 → 计算并分类氢键、盐桥、疏水等 → 底部 Results 表格 hover 高亮，click 聚焦 → 勾选类别控制 overlay → 导出含阈值/算法/原子对的 CSV。Mol\* 默认 contacts 属几何推断；氢原子、质子化及金属配位处理可能影响结论。跨对象 docking pose 必须验证计算上下文，不能默认 Mol\* 单结构算法已处理跨对象。

**Superpose**：选择 mobile 与 reference → 选定序列匹配或明确原子配对 → 拟合 → 显示配对数、拟合前后 RMSD、剔除规则 → 预览/应用 → 保留原始坐标和刚体变换。不同算法不能只因命令名相同就标为 PyMOL 等价。

**Lighting/Export**：切换场景风格 → 高分辨率截图（背景、尺寸、DPI 元数据）→ 可保存相机和渲染参数；GPU 不支持高阶照明时给出降级提示。Ray-like 风格只是视觉近似，不保证 PyMOL ray 像素一致。

### 4.4 底部宽幅 Results 面板与右侧 Active Overlays 联动

分析完成后自动展开或高亮底部 Inspector 抽屉中的 `Results (N)` 标签（用户可关闭自动展开），右侧始终保留 Objects 列表与 ASHLC，允许研究人员一边翻看宽表格定位氢键，一边在右侧操作链的显隐与着色。

```text
Bottom Inspector Drawer:
[Console] [Results: Binding pocket (14) ●] [Script]          [Export CSV] [Remove] [▾]
Target: 1hsg / MK1 | cutoff: 5.0 Å | rev: #3
Chain  Residue   Min dist (Å)  Closest atom pair    Actions
A      ASP 25    2.84          A:ASP25:OD2 - MK1:O2 [Focus] [+Sele]
...
[Save as named selection] [Show sticks] [Color cyan]
```

不虚构测量结果。结果行 hover = transient highlight，click = focus（可显式加入选择）；overlay 与显示、颜色、命名选择分离。多工具可共存，各自管理 overlay，并在右侧 `Active Overlays` 区域提供一键显隐开关。结构坐标、拓扑或输入参数改变后，标记依赖结果 `stale`，支持重新计算。

## 5. 右侧视觉化 ASHLC 对象面板

```text
[eye] [▾] 1hsg          [A] [S] [H] [L] [C●]
          [Cartoon ×] [Sticks ×]
          Chain A       [A] [S] [H] [L] [C●]
          MK1           [A] [S] [H] [L] [C●]
          (sele)        [A] [S] [H] [L] [C ]
          (pocket)      [A] [S] [H] [L] [C●]
────────────────────────────────────────────
Active Overlays (2)
  [eye] Pocket (5 Å)                     [×]
  [eye] Distance 1                       [×]
Properties ▸ (collapsed)
```

| 菜单 | P0/P1 内容与视觉升级 |
| --- | --- |
| A Action | Zoom、Center、Rename、Delete、Enable/Disable、后续 Group/Extract |
| S Show | 带 16px 几何简图的视觉弹层：Cartoon、Sticks、Spheres、Surface、Lines、Show as |
| H Hide | 隐藏指定表示、Hide everything（新手也可直接点击行下方的表示芯片 `×` 一步隐藏） |
| L Label | 残基名称/编号、原子名、清除；P1 表达式子集 |
| C Color | 按钮自带当前色点（混合色显示多色环）；弹层含固定色板与 Chain、Element、SS、B-factor、pLDDT 色带预览 |

* **交互式表示芯片（Rep Chips）**：在对象/选择行下方渲染当前生效的表示芯片（如 `[Cartoon ×]`）。点 `×` 等价于 `hide <rep>, <target>`；点芯片本体弹出该表示的局部参数微调（透明度、半径等）。
* 对象、链、配体快捷行、组和命名选择不是同一种实体。`all` 为虚拟批量目标；`(sele)` 为当前临时选择。对象眼睛按钮控制整体可见性，不能删除原有表示；命名选择的高亮开关不应改变真实分子表示。双击行聚焦，右键管理；父子可见性三态。删除选择不删除其原子；删除结构须清理相关选择、测量、结果和引用。

## 6. Selection Engine（P0 核心）

使用 Mol\* PyMOL selection transpiler 作为起点；它处理选择表达式，不是完整命令解释器。对名称引用、插入码、跨对象查询、可见性和状态等需建立独立语义层。

```ts
import { Script } from 'molstar/lib/mol-script/script';
import type { Structure } from 'molstar/lib/mol-model/structure';

function evaluateBuiltinSelection(structure: Structure, expression: string) {
  return Script.toLoci({ language: 'pymol', expression }, structure);
}
```

这是 v5 单结构选择示例，未编译测试；包含命名选择的复合查询不能直接用字符串替换草率处理。解析为 AST 后在同一查询上下文内解析对象和原子集合；跨结构空间查询使用明确统一坐标系与空间索引。

| 语义 | 设计 |
| --- | --- |
| P0 表达式 | all、chain、resi、resn、name、elem、and/or/not、polymer、organic、solvent、byres、within、around |
| P0 命名 | `select pocket, ...`、`pocket or sele`；保存确定的原子成员，表达式用于追溯 |
| 选择集运算 | union、subtract、intersect、toggle；临时选择与 hover 分离 |
| P1 扩展 | altloc、插入码、slash notation、跨对象距离、编号映射等，逐项测试后声明支持 |
| 特殊语义 | `id` 与 `index`、visible、donors/acceptors、assembly 等不能假定已有实现等价 |

以稳定对象 ID + 结构资产校验值 + model/state + assembly/operator + author/label chain + author/label residue + insertion code + atom name + altloc + 必要的唯一标识构建 AtomKey。Mol\* ref、unit ID、element index、Bundle 只在已验证的加载上下文内使用；结构重载后重新映射。映射歧义或失败必须报错。坐标变化不自动重算静态命名选择；动态查询如需支持应作为不同类型明确标记。

## 7. PyMOL Command Console（P0 核心）

底部永久固定单行 `PyMOL>` 输入框与 History/Run 按钮，右侧实时以淡灰色幽灵回显最新 GUI 操作对应的标准命令（如 `↳ show sticks, pocket`）。Enter 执行；上下键召回历史；Tab 补全；Escape 折叠或关闭补全；错误就地显示。展开上方 Inspector 抽屉可切换查看 `Console` 日志、`Results` 宽表与 `Script` 可复现脚本。P1 支持多行、分号及 `.pml` 导入。

```text
PyMOL> show st
       sticks  — bonds as sticks
PyMOL> show sticks, po
       pocket  — named selection
```

建议 CodeMirror 6 负责补全、高亮、键盘交互，自定义 TypeScript parser 负责命令语义。不是 shell 终端，不使用 eval，不将用户文本交给操作系统。常见命令全在浏览器执行，无须远程 PyMOL 或 LLM。远程计算只在分析任务确有需要时使用。

### 7.1 命令支持矩阵

| 阶段 | 命令 | 备注 |
| --- | --- | --- |
| P0 | fetch, load, select, deselect, count_atoms | load 通过文件选择器/已授权浏览器文件，不读取任意本机路径 |
| P0 | show, hide, show_as, as, color, set_color | 原子集合语义，表示和颜色显式映射 |
| P0 | zoom, center, reset, bg_color, enable, disable, delete, set_name | reset 相机，不等于清场 |
| P0 | label（基础）, distance, angle, dihedral, png | 测量选择不唯一时给出错误或明确支持的多对模式 |
| P0 | help, undo, redo | registry 生成帮助，记录真实成功操作 |
| P1 | set/unset（白名单）, clip, orient, scene, view, save, align | 明确参数、算法和支持范围 |
| P1 扩展命令 | interactions, pocket, style | 本项目扩展；不是原生 PyMOL 命令 |
| P2 | super/cealign（需实际算法验证）, spectrum, get_area, frame, mutate | 非等价方法必须标明，不静默使用同名命令冒充 |
| P3 | movie, ray（近似）, create/extract/remove/alter, Python cmd.\* | 需单独安全和语义设计；MVP 不支持任意 Python |

每条命令维护 `exact / approximate / extension / unsupported / unverified` 标签。只有通过固定版本 PyMOL 对照测试后才能标 exact，按参数组合声明，不只是命令名称。未知命令或参数不返回成功。

### 7.2 解析及执行

```text
Raw PyMOL text → Lexer → Command AST → Schema validation
 → Target resolution (Selection AST / Registry) → Serial command queue
 → Domain Store (SSOT) → MolstarAdapter (Render Projection)
 → Verify render state → UI / Log / Ghost Echo / History / Undo
```

不能简单按逗号切分：`set_color myblue, [0.2, 0.5, 0.9]`、`label name CA, "%s-%s" % (resn, resi)` 等含嵌套参数。lexer 识别引号、括号、列表、转义和注释。P0 支持基础语法；标签表达式只执行安全白名单 AST。P1 支持脚本时，预解析、逐行结果及错误位置；默认遇错停止并报告已提交部分；可逆批次支持整体回滚及一次撤销，不声称所有 I/O 可回滚。

补全数据取自 CommandRegistry、参数 schema、ObjectRegistry、SelectionRegistry、ColorRegistry；显示兼容性与作用域。输入命令、点击 GUI、执行 Recipes、未来 Agent 均构造类型化 AST。GUI 自动记录等价 PML 至 `Script` 面板；不可等价的扩展记录在 JSON 事件日志，导出 PML 时标注遗漏或注释，不假装可跨软件重现。

### 7.3 表示与参数映射

| PyMOL | Mol\* 方向 | 限制 |
| --- | --- | --- |
| cartoon | cartoon | 几何截面、宽度等需标定 |
| sticks | ball-and-stick | 球/棒比例需调整 |
| spheres | spacefill | 半径比例差异 |
| surface | molecular-surface | **关键限制**：局部选择必须基于完整结构上下文渲染表面补丁，不可简单建子集气泡 |
| lines | line | 需验证版本与可用性 |
| ribbon | cartoon 变体 | 不精确等价，后续实现 |
| `set stick_radius` | representation size 参数 | 不直接假定数值等价 |
| `set orthoscopic` | camera mode | 校验相机设置 |
| `ray` | 高质量照明 + 离屏出图 | 非 PyMOL 光追等价 |

## 8. 数据模型与重叠选择

PyMOL 的表示作用于选择中的原子；Mol\* 是 Structure → Component → Representation。不能为每个命名选择盲目生成一套表示，否则重复几何、隐藏失败、颜色冲突。

```ts
type ObjectId = string;
type RepKind = 'cartoon' | 'sticks' | 'spheres' | 'surface' | 'lines';
interface AtomSet { objectId: ObjectId; topologyRevision: string; keys: string[]; }
interface NamedSelection {
  id: string; name: string; expression?: string;
  source: 'mouse' | 'sequence' | 'command' | 'ai' | 'analysis' | 'recipe';
  members: AtomSet[]; highlightEnabled: boolean;
}
interface RepresentationMask {
  objectId: ObjectId; kind: RepKind; atoms: AtomSet;
  params: Record<string, unknown>; stateRefs: string[];
}
interface AnalysisResult {
  id: string; tool: string; inputs: AtomSet[];
  coordinateRevisions: string[]; parameters: Record<string, unknown>;
  algorithm: string; version: string;
  status: 'running' | 'ready' | 'stale' | 'error' | 'cancelled';
  overlayRefs: string[]; data: unknown;
}
```

运行时 AtomSet 可优化为位图、Loci/Bundle，序列化才使用稳定身份映射。对每个结构实例、表示类型维护 mask：show = 并集，hide = 差集，show_as = 先移除目标的其他类型再添加。`disable` 是整体显示开关，不清 mask。Color 为每原子覆盖，后一次覆盖前一次；使用 Mol\* overpaint/主题适配。

**Surface / Cartoon 局部掩码专项约束（M0 必测）**：

* `show surface, pocket` 在 PyMOL 中显示的是完整蛋白表面中属于 `pocket` 的那一块补丁。如果在 Mol\* 中直接为 `pocket` 子集新建独立 Component 并生成 `molecular-surface`，会生成包裹这几个残基的“独立气泡”，科学语义错误。
* M0 必须验证基于完整结构的 Surface 透明度遮罩（Transparency overpaint）或 Mol\* Substructure 局部渲染方案，并在测试中明确边界；Cartoon 跨残基几何与 bond 两端同样需专项测试。Named Selection 不拥有原始坐标。

## 9. 系统架构与 Mol\* 集成

```mermaid
flowchart TD
  GUI[Selection HUD / ASHLC / Left Rail / 3D Menu / Sequence] --> CMD[Typed Command Registry]
  CLI[PyMOL Console / Recipes] --> PARSER[Lexer / Parser / AST]
  PARSER --> CMD
  AI[Future AI tool calls] --> CMD
  CMD --> SEL[Selection Engine / Atom Identity]
  CMD --> QUEUE[Validation / Transaction Queue]
  SEL --> QUEUE
  QUEUE --> STORE[Domain Store - SSOT]
  QUEUE --> ANALYSIS[Analysis Tool Registry]
  ANALYSIS --> STORE
  STORE --> ADAPTER[MolstarAdapter - One-way Projection]
  ADAPTER --> MOL[Mol* PluginUIContext]
  MOL --> VIEW[3D Canvas]
  MOL -.->|Camera / Hover / Pick Events only| EVENTS[Interaction Bridge]
  EVENTS --> GUI
  STORE --> UI[React UI / Results / Script / Ghost Echo]
  QUEUE --> HISTORY[History / Undo / Project]
```

**单向数据流（SSOT）原则**：

* **Domain Store 是唯一的逻辑真理源（SSOT）**：对象层次、命名选择、原子表示掩码、颜色覆盖、分析结果、Overlay 状态均以 Domain Store 为准。
* *Mol* State Tree 仅作为受控渲染投影\*：`MolstarAdapter` 负责将 Domain Store 的变更单向投影（diff & patch）至 Mol\* State Tree，避免“双权威状态源”引发的同步死锁与反馈循环。
* **瞬时渲染态单向回读**：仅相机姿态、Hover 高亮、鼠标拾取事件由 Mol\* 触发并经 `Interaction Bridge` 上报；保存 Scene 或导出项目时再单向采样相机参数写入 Store。
* 优先使用 `PluginUIContext` + 独立 React 布局（关闭原生控制面板），复用可验证的 viewport 组件。禁止 UI 直接散落调用 Mol\* 底层操作；更新串行执行；失败回滚 Domain Store 并重新同步投影；卸载时解除 RxJS 订阅并释放 GPU 资源。

| 能力 | Mol\* v5 接口入口（实施时核对签名） |
| --- | --- |
| 初始化/UI | `createPluginUI`, `DefaultPluginUISpec`, `PluginUIContext` |
| 加载 | `plugin.builders.data`, structure builders |
| 选择 | `Script.toLoci`, `StructureElement.Loci/Bundle`, selection manager |
| 交互 | `plugin.behaviors.interaction.click/hover`, interactivity manager |
| 分子组件/表示 | `plugin.managers.structure.component`, state transforms |
| 颜色与遮罩 | overpaint / transparency / ColorTheme / bundle transforms |
| 相机 | camera manager, `canvas3d` |
| 测量 | structure measurement manager |
| 状态 | state tree, snapshot manager |
| 渲染 | canvas3d props / representation params |

以上是接口定位，不是已经运行的 Adapter。M0 固定版本并验证实际参数和导出路径；不直接套用 v6。

### 9.1 工具插件契约

```ts
interface ToolDefinition<P, R> {
  id: string;
  title: string;
  group: 'view' | 'analysis' | 'output';
  canRun(context: ToolContext): { ok: boolean; reason?: string };
  run(params: P, context: ToolContext, signal: AbortSignal): Promise<R>;
  // Overlay creation and mutations go through typed commands.
}
```

ToolContext 为固定输入快照与受控查询接口。重计算通过 Web Worker 或计算后端（FastAPI 等）按需部署；GPU/内存限制与取消机制明确。每种分析附方法、版本、单位、参数、结构 revision 和警告。服务端任务需显式上传授权及提交，不自动将用户私有结构发给第三方。

## 10. 项目工程目录

```text
src/
  app/                    # layout / header / command-palette (Cmd+K)
  components/
    Viewer/ SequenceViewer/ SelectionHUD/ ContextMenu/
    LeftToolbar/ ObjectPanel/ BottomDrawer/ CommandConsole/ RenderSettings/
  domain/
    ObjectRegistry.ts SelectionRegistry.ts AtomIdentity.ts
    RepresentationMasks.ts ColorState.ts AnalysisResult.ts InteractionProfile.ts
  selection/
    parser.ts resolver.ts engine.ts picking.ts identity-map.ts
  commands/
    lexer.ts parser.ts ast.ts registry.ts executor.ts autocomplete.ts
    handlers/ mappings/ script-runner.ts compatibility.ts recipes/
  engine/
    MolstarAdapter.ts InteractionBridge.ts RenderPresets.ts
  tools/
    registry.ts measure/ pocket/ interactions/ superpose/ scenes/
    sasa/ validation/ density/ electrostatics/ trajectory/
  stores/ persistence/ workers/ agent/
  tests/
    unit/ integration/ e2e/ pymol-compatibility/ fixtures/
```

技术选择：React + TypeScript；Radix UI/shadcn 可选；CSS Grid + react-resizable-panels；CodeMirror 6；Zustand；IndexedDB（本地历史和项目元数据）；Vitest + Playwright；Python PyMOL 仅作为开发环境对照 oracle，不是生产依赖。

## 11. 持久化、Undo 与可复现性

* Project 文件包含 schema 版本、结构资产或可校验来源、结构变换、对象与选择、mask、颜色、标签、测量、相机、渲染参数及 `InteractionProfile`；大资产支持明确打包，不保存失效的临时 blob URL。
* MolViewSpec 可交换视觉场景；完整项目、命令历史、分析结果需额外业务数据。
* GUI、Recipes 与 CLI 共用 undo/redo；单次 Recipe 可合并为一步可撤销事务。P0 至少保证 show/hide/color/选择及对象操作一致性。视角浏览默认不入撤销栈，场景恢复作为显式操作。
* P1 导出 `.pml` 兼容子集、场景文件与 PNG；扩展指令或近似设置单独注明。PML 不是完整项目文件。
* 源结构文件、脚本和分析参数有校验值/版本。恢复时验证原子映射，不静默匹配错误对象。

## 12. 开发路线图

| 阶段 | 交付物 | 退出条件 |
| --- | --- | --- |
| M0 技术验证 | v5 固定版本、空 Viewer、真实 PDB、SSOT 单向投影、Surface 局部补丁验证 | 真实 3D 操作通过；Surface 补丁不产生子集气泡；明确 v6 是否迁移 |
| M1 / P0 底层 | AtomIdentity、SelectionEngine、Named Selection、mask、ColorState、Command AST、`InteractionProfile` | 基础选择 oracle 一致，重叠 show/hide/color 无重复几何 |
| M2 / P0 UI+CLI | 极简 Header、精简左栏、视觉化 ASHLC + Rep Chips、Selection HUD、底部抽屉 + 幽灵回显、磁吸 Measure、3 个基础 Recipes | GUI/CLI/Recipe 同步，最小脚本、错误与撤销测试通过 |
| M3 / P1 科研闭环 | 3D 右键菜单、`⌘K` 面板、局部 X-Ray 测量、Pocket、Interactions、Superpose、Clipping、Scenes、PML | 结果可回溯、定位、导出、独立 overlay；脚本批次测试通过 |
| M4 / P2 专业分析 | SASA、属性/MSA、Density、Trajectory、Validation、Mutate | 算法/单位/结构身份验证，按需交付 |
| M5 / P3 扩展 | AI、多模态出图、远程计算、电影、QM/MM 交接 | 明确权限、工具 schema、科学验证后独立立项 |

不要先把所有 UI 做完再补 Selection/CommandEngine。M1、M2 应以一个端到端操作闭环迭代。阶段是范围排序，不是人日或工期承诺。

## 13. 测试与验收

### 13.1 首个真实端到端脚本

使用 1HSG（HIV-1 protease / MK1）作为首个结构 fixture；固定下载文件或记录校验值，确认 residue/chain 范围。以下为拟支持脚本，不代表已实现：

```pml
fetch 1hsg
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

验收：实际原子集合与参考一致；界面同步；pocket 命名可复用；重复 show 不增加重复 sticks；PNG 输出正确；同样操作从 Selection HUD、ASHLC 与“配体结合口袋视图”Recipe 触发得到完全等价状态。

### 13.2 核心测试矩阵

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| T01 | Header 不含传统菜单 | 仅保留定义的工具及 `⌘K` 搜索 |
| T02 | 加载 PDB/mmCIF，多对象 | 稳定对象 ID、正确结构层次 |
| T03 | 3D / sequence / CLI 选择 | 相同 AtomSet；双向更新，不循环 |
| T04 | named selection 嵌套、重命名、删除 | 正确引用及清晰错误 |
| T05 | chain/resi/name/boolean/byres/within | 与 PyMOL 原子集合完全一致（支持子集） |
| T06 | insertion code、altloc、多模型 | 精确选择或明确不支持，不静默错误 |
| T07 | show 同目标两次 | 幂等，表示无重复 |
| T08 | show/hide 重叠选择（含 Surface 局部补丁） | 正确并/差集，Surface 无独立子集气泡 |
| T09 | color all 后局部覆盖 | 局部最新颜色正确 |
| T10 | disable / enable | 恢复原表示；命名高亮与对象可见性分离 |
| T11 | Selection HUD vs 右栏 ASHLC | 无作用域误操作；同目标同结果 |
| T12 | popover hover/pin/Esc/触屏 | 键盘可达，关闭不删除结果 |
| T13 | measurement 2/3/4 picks | 与独立坐标计算一致；取消行为正确 |
| T14 | parser 括号、引号、列表、未知命令 | 正确解析或明确报错，无任意执行 |
| T15 | 补全、历史、折叠、输入焦点 | 键盘行为正确；不触发 Viewer 快捷键 |
| T16 | async 执行失败、undo/redo | 状态一致，不虚报成功 |
| T17 | 左侧工具切换与底部 Results | overlay 独立；表格高亮、聚焦联动 |
| T18 | pocket/contacts/align | 与已知方法对照；参数、单位、算法可追溯 |
| T19 | 坐标/拓扑改变 | 测量和分析更新或 stale |
| T20 | 保存/重载、PML 导出 | 原子映射验证；不支持项明确标注 |
| T21 | 高质量照明及 GPU 降级 | 无假 ray 承诺，视口与图片设置一致 |
| T22 | 大结构、多次装载/卸载 | 无明显订阅、GPU、内存泄漏；记录基准硬件 |
| **T23** | **切换 `Modern` 与 `PyMOL Classic` 鼠标预设** | **左键单击行为立即切换并持久化；`PyMOL` 模式下双击聚焦零延迟且不残留多余选择切换与 Undo 记录** |
| **T24** | **悬浮选择条（Selection HUD）显隐与作用域** | **选区非空时自动出现并准确展示原子/残基计数；空选自动隐藏；修改样式后与右栏 ASHLC 完全一致** |
| **T25** | **3D 右键菜单 & Measure 磁吸/局部 X-Ray** | **右键配体直接拉起 Pocket/Interactions 且不污染 `(sele)`；Measure 悬停 Cartoon 显示 `CA` 磁吸标签，点击一次采纳无弹窗打断** |
| **T26** | **底部宽幅 Results 抽屉与右栏并行操作** | **展开底部 Results 表格查看相互作用的同时，可在右侧 ASHLC 正常切换链显隐、点击 Rep Chips `×` 隐藏表示** |
| **T27** | **执行内置 Recipe 与 GUI 幽灵回显** | **一键运行“配体结合口袋视图”后画面与 1HSG 手动脚本结果一致，`Script` 面板完整输出可复现 PML，且支持单步 Undo 回滚** |

PyMOL 对照测试：固定两端版本、输入文件、组装体、state、坐标与氢原子策略，比较规范化 AtomKey 集合。Jaccard = 1 才算非空集合严格通过；双空单独处理，另记录漏选/多选原子。覆盖 1HSG（配体、多链）、1UBQ（单链）、4HHB（多链及辅因子）、合成 insertion/altloc/多状态 fixture。

## 14. 风险与边界

| 风险 | 缓解 |
| --- | --- |
| Mol\* v5/v6 API 差异 | 固定版本，所有接口封装在 Adapter，M0 验证 |
| 双权威状态源同步冲突 | 确立 Domain Store 为 SSOT，Mol\* State Tree 仅作单向渲染投影 |
| Surface 局部选择语义失真 | M0 专项验证基于完整结构的 Surface 补丁方案，拒绝子集气泡 |
| 命令同名但语义不同 | 兼容性矩阵，PyMOL oracle；失败显式提示 |
| 多对象/assembly 编号冲突 | AtomIdentity 含实例及结构 revision，拒绝歧义 |
| 左侧按钮过多与两类用户习惯冲突 | 纯化左栏 + Selection HUD + 双鼠标预设 + Recipes |
| 科研算法误用 | 方法/单位/参数、输入范围、警告和对照测试 |
| 大结构计算卡顿 | worker/后端、取消、缓存、降级、资源释放 |
| 私有结构数据泄露 | 默认本地处理；外部上传需明确授权 |
| AI 幻觉或脚本执行 | 确定性 parser、白名单与权限；暂不开放任意 Python |

## 15. 参考资料与实施限制

* [ProteinIQ PDB Viewer](https://proteiniq.io/app/pdb-viewer) — 工具栏、分析、命令、导出公开说明。
* [ProteinIQ PyMOL command guide](https://proteiniq.io/guides/pymol-commands) — 兼容语法和工作流。
* [ProteinIQ publication figures](https://proteiniq.io/guides/protein-figures) — 风格及出图。
* [Mol\* repository](https://github.com/molstar/molstar) / [v5 Plugin Instance](https://molstar.org/docs/v5/plugin/instance/) / [v5 Selection API](https://molstar.org/docs/v5/plugin/selections/).
* [v5 UI spec](https://github.com/molstar/molstar/blob/v5.0.0/src/mol-plugin-ui/spec.ts) / [v5 PyMOL transpiler](https://github.com/molstar/molstar/tree/v5.0.0/src/mol-script/transpilers/pymol).
* [MolViewSpec](https://molstar.org/mol-view-spec-docs/) / [Mol\* Illumination](https://molstar.org/illumination/).
* [PyMOL command reference](https://pymol.org/pymol-command-reference/) / [Selection algebra](https://pymolwiki.org/Selection_Algebra).

本文档为技术设计与实施规格，未编译运行 Mol\* Adapter 或开展 PyMOL 对照测试。后续实施以实际仓库、Mol\* 版本和测试结果为准。

## 16. 交互与工具栏实施规格

### 16.1 布局与响应式行为

弹出工具面板与悬浮选择条覆盖局部视口而不触发 Canvas 频繁 resize；只有显式调整右栏宽度或底部抽屉高度时才改变视口尺寸。窗口较窄时优先折叠右栏，左栏高级工具收进 More；触屏不依赖 hover。默认不展示 AI 面板和传统菜单。

### 16.2 Tool interaction contract

| 工具 | 入口位置 | 点击后动作 | 主要控件 | 提交结果 | 阶段 |
| --- | --- | --- | --- | --- | --- |
| Pick | 左栏 | 进入连续拾取并打开粒度菜单 | Atom/Residue/Chain/Object、集合操作、Clear、Save | 更新 sele 或命名选择 | P0 |
| Representation | Selection HUD / 右栏 `S` | 打开当前目标样式弹层 | Show / Hide / Show as、带图标表示类型、Mixed 状态 | 更新 representation mask | P0 |
| Color | Selection HUD / 右栏 `C` | 打开颜色弹层 | 固定色板、主题色带预览、图例；混合色提示 | 更新颜色覆盖或主题 | P0 |
| Lighting | 左栏 | 打开 Scene 级设置 | 预设、背景、环境光、阴影、轮廓；重置 | 更新场景渲染配置 | P0 |
| Sequence | 左栏 | 切换顶部序列条与 1D 导航轨 | Chain、搜索、范围选择、分析色标点击聚焦 | 改变布局；选择走 SelectionEngine | P0 |
| Measure | 左栏 / 右键菜单 | 进入专用磁吸拾取模式 | 距离/角度/二面角、磁吸浮标、局部 X-Ray 开关、取消 | Measurement + Result overlay | P0 |
| Recipes | 左栏 / `⌘K` | 打开透明科研场景配方目录 | 配方列表、缺失配体目标选择器、预览 PML | 编译并执行标准命令序列 | P0/P1 |
| Clipping | 左栏 | 打开相机裁剪 | near/far/slab、fit target、reset | 更新视图裁剪，不改变 AtomSet | P1 |
| Scenes | 左栏 | 场景管理弹层 | Save / Recall / Rename / Delete | 保存或恢复受定义的场景快照 | P1 |
| Interactions | 左栏 / 右键菜单 | 参数面板 | ligand instance、作用域、类别及阈值 | 底部 Result 宽表 + 独立 overlay | P1 |
| Pocket | 左栏 / 右键菜单 | 参数面板 | reference ligand/selection、cutoff、byres、排除自身 | 邻域残基集合、底部 Results | P1 |
| Superpose | 左栏 | 双目标面板 | mobile/reference、匹配算法、预览/应用 | 刚体变换、匹配表、RMSD | P1 |
| More | 左栏 / `⌘K` | 可搜索工具目录 | 分组、可用性、收藏、阶段 | 打开对应工具，不直接执行分析 | P0 起 |
| Capture | Header | 截图设置弹层 | 尺寸、背景、质量、文件名 | PNG 下载；不修改选择 | P0 |

### 16.3 Target Resolver：统一作用域规范

```ts
type TargetSpec =
  | { kind: 'current-selection' }
  | { kind: 'object'; id: string }
  | { kind: 'named-selection'; id: string }
  | { kind: 'expression'; text: string }
  | { kind: 'all' }
  | { kind: 'scene' };
interface ResolvedTarget {
  target: TargetSpec;
  members: AtomSet[];
  atomCount: number;
  topologyRevisions: Record<string, string>;
  coordinateRevisions: Record<string, string>;
}
```

Selection HUD 始终绑定非空 `(sele)`；右栏行操作直接指定稳定 ID；3D 右键菜单捕获命中实体的目标快照；CLI 根据命令自身的 PyMOL 默认参数规则解析（例如省略 selection 时是否为 all），不沿用 GUI 默认目标。分析运行前冻结目标及结构 revision。命令目标为空时按兼容性契约返回空结果、no-op 或错误，绝不替换为全选。

### 16.4 拾取模式与预览状态机

```mermaid
stateDiagram-v2
  [*] --> Navigate
  Navigate --> Select: activate Pick
  Select --> Navigate: deactivate / Esc
  Navigate --> Measure: activate Measure
  Select --> Measure: suspend selection picking
  Measure --> Measure: magnetic snap / collect atom
  Measure --> Navigate: commit / cancel
  Navigate --> Preview: parameter tool preview
  Preview --> Navigate: apply / cancel
```

实际实现需保存进入工具前的模式，退出 Measure/Preview 时恢复此前合法模式。Hover highlight、临时 sele、分析 overlay、命名选择高亮四者独立。

### 16.5 参数预览、Apply 与取消

低成本颜色、表示芯片参数或光照滑块可以实时预览，但一次拖动仅提交一个历史记录；取消恢复进入预览前状态。昂贵工具参数变化只触发显式 Run 或受控、可取消的 preview。所有预览都有 token/revision，旧请求完成后不能覆盖新请求。关闭 popover 不删除已提交分析；Clear preview、Hide overlay、Delete result 是不同操作。

### 16.6 双人群鼠标与快捷键绑定矩阵（v0.4 新增）

```ts
type MousePreset = 'modern' | 'pymol';

interface InteractionProfile {
  mousePreset: MousePreset;          // 默认 'modern'，3D 视口右下角可一键切换并持久化
  autoExpandDrawerOnCliUse: boolean; // 用户连续使用 CLI >= 2 次后自动记住展开偏好
  showGhostCommandEcho: boolean;     // 默认 true，在输入行右侧回显 GUI 产生的标准命令
  enableXRayMeasurePeek: boolean;    // 默认 true，测量模式下悬停/按 Shift 局部透视侧链
}
```

| 输入动作 | `Modern` 预设（默认，偏 Mol\* / GUI 习惯） | `PyMOL Classic` 预设（老手一键切换） | 备注 |
| --- | --- | --- | --- |
| **左键拖动** | 旋转相机 | 旋转相机 | 始终不触发选择 |
| **中键拖动 / `Shift`+左键拖动** | 平移相机 | 平移相机 | 兼容无中键触控板 |
| **滚轮 / 双指捏合** | 缩放相机 | 缩放相机 | 始终由相机独占 |
| **左键单击（分子上）** | 聚焦高亮该残基/配体并展示瞬时邻域预览（不污染 `(sele)`） | 切换该残基/对象在 `(sele)` 中的选中态 | 处于 Pick 模式时，两种预设均按所选粒度切换 `(sele)` |
| **左键双击（分子上）** | 将目标设为旋转中心并 `zoom` | 将目标设为旋转中心并 `zoom` | 见下方零延迟防冲突规则 |
| **`Shift` + 左键单击** | 切换/追加目标至 `(sele)` | 向 `(sele)` 追加目标 | `Modern` 用户无需切模式即可快速多选 |
| **右键单击（移动 < 4px）** | 弹出 3D 上下文菜单 | 弹出 3D 上下文菜单 | 移动 ≥ 4px 仍交给相机缩放（若开启右键缩放） |
| **点击空白处** | 清除瞬时聚焦预览 | 保持 `(sele)` 不变（避免误清） | 清空 `(sele)` 需显式点 `Esc`、悬浮条 `[×]` 或 `deselect` |
| **`S` 键** | 临时切换进入/退出连续 Pick 模式 | 高亮提示当前已处于 Pick 态 | 输入框聚焦时禁用 |
| **`Cmd/Ctrl + K`** | 打开全局命令与检索面板 | 同左 | 任意焦点可用 |
| **`Esc`** | 按优先级退栈：补全菜单 → 弹层/右键菜单 → 测量当前 pick → Pick 模式 → 悬浮预览 | 同左 | 永不删除已提交结果或清空整个场景 |

**`PyMOL Classic` 模式下“单击选择 vs 双击聚焦”零延迟策略**：不使用 300ms 延迟等待双击。第 1 次点击**乐观立即执行**选择切换并记录临时事务 token；若 250ms 内同一目标触发第 2 次点击，先静默回滚该次选择变更（不写入 Undo 栈），随后执行 `zoom`。

### 16.7 悬浮选择条、3D 右键菜单与无打断测量（v0.4 新增）

* **悬浮选择条（Selection HUD）**：当 `(sele)` 原子数 > 0 且未处于 Measure 独占拾取态时，自动浮现于 3D 视口底部居中（Bottom Drawer 上方 12px），展示 `(sele) · N res (M atoms)` 与 `[Show ▾] [Hide ▾] [Color ▾] [Label] [Zoom] [Save as...] [×]`；`(sele)` 清空后自动收起。
* **3D 视口右键菜单**：
  * 命中配体：`Zoom`、`Show Sticks`、`Hide`、`Select Binding Pocket (5 Å)`、`Analyze Ligand Interactions`、`Measure Distance from here…`、`Copy Selection Expression`。
  * 命中蛋白残基：`Zoom`、`Select Residue / Chain`、`Show Sticks (Sidechain)`、`Color ▾`、`Label Residue`、`Measure from Atom…`。
  * 命中空白画布：`Reset Camera`、`Fit All`、`Background: White / Dark`、`Capture PNG`。
* **磁吸与局部 X-Ray 测量**：进入 Measure 模式后，悬停 Cartoon 自动磁吸高亮最近主链 `CA` 原子球并显示浮标 `Snap → A:ASP25:CA`，点击直接采纳无弹窗打断；开启局部 X-Ray 时，光标周围 5 Å 内（或按住 `Shift`）半透明浮现侧链 `sticks`，允许直接点选侧链原子，退出测量自动销毁临时视觉层。

### 16.8 底部 Inspector 抽屉、幽灵回显与 1D 序列导航轨（v0.4 新增）

* **底部三标签抽屉**：默认折叠，高度可拖曳，包含 `Console`（日志与兼容性标签）、`Results (N)`（宽幅分析表格与 CSV 导出）、`Script`（当前会话可复现 PML 汇总与一键复制）。
* **GUI → CLI 幽灵回显**：任何来自 Selection HUD、右键菜单、ASHLC 或 Recipes 的已提交命令，均在底部 `PyMOL>` 输入框右侧以低对比度文本短暂回显（如 `↳ show sticks, pocket`），点击可填入命令行修改再运行。
* **Sequence 1D 分析导航轨**：在顶部单字母序列主轨上方/下方增加 4px 装饰轨，实时映射 `(pocket)`、配体氢键位点、P2 Clash/突变位点色标，点击色标直接 3D 聚焦。

### 16.9 一键科研场景配方（Recipes，v0.4 新增）

```ts
interface WorkflowRecipe {
  id: string;
  title: string;
  category: 'publication' | 'ligand' | 'confidence' | 'comparison';
  requires: { minStructures: number; requiresLigand?: boolean; requiresPLDDT?: boolean };
  compile(context: RecipeContext): CommandInvocation[];
}
```

| 配方名称 | 阶段 | 编译生成的标准命令等价逻辑 | 适用场景 |
| --- | --- | --- | --- |
| **配体结合口袋视图** | M2 | 等价于 13.1 节 1HSG 脚本：灰卡通主体 + 黄色配体 sticks + 5 Å 青色口袋 sticks + `zoom` 配体 + 白底 | 药物结合位点快速展示与论文配图 |
| **发表级白底卡通** | M2 | `hide everything` → `show cartoon, polymer` → 按链柔和配色 → `bg_color white` → 柔和阴影/轮廓 Preset | 快速制作 PPT / 论文结构总览图 |
| **pLDDT 置信度视图** | M2 | 仅在来源确认为 AlphaFold/ESMFold 等置信度数据时启用：按标准 pLDDT 色带着色并打开图例 | 预测结构可信区域审视 |
| **配体相互作用总览** | M3 | 在“配体结合口袋视图”基础上追加 `interactions` 分析，自动打开底部 `Results` 表格并展示氢键/疏水 overlay | 结合模式深度分析与数据导出 |

执行任意 Recipe 后，底层生成的全部标准命令按序写入 `Script` 面板，并作为单步可撤销事务入栈；若结构存在多个配体或无配体，先弹出极简目标选择器确认，不静默猜测。

## 17. Command Console 的实现与验收细化

### 17.1 键盘和补全行为

| 操作 | 行为 |
| --- | --- |
| Enter | 补全菜单打开时按既定策略接受选中项，否则执行当前命令 |
| Tab | 补全当前 token；有多个匹配时展示候选，不直接执行 |
| Up / Down | 补全菜单中移动候选；否则单行输入中召回命令历史 |
| Shift+Enter | 展开多行编辑器（P1）；P0 仅单行 |
| Escape | 关闭补全或折叠抽屉；不清除结构 |
| History | 可搜索历史；选中后填入输入框，不自动执行 |
| Help | 展示命令签名、参数默认值、兼容等级、示例 |

补全应按光标位置解析命令、参数序号与选择表达式上下文。对象/选择名称与关键字冲突时提供显式引用语法，并以 PyMOL oracle 验证。未知语法返回错误位置；不使用 LLM 猜测替代命令。

### 17.2 命令与结果契约

```ts
interface CommandInvocation {
  id: string;
  source: 'gui' | 'cli' | 'script' | 'recipe' | 'agent';
  command: string;
  args: unknown; // must be schema-validated before dispatch
  rawText?: string;
  expectedRevision?: number;
}
interface CommandOutcome {
  id: string;
  status: 'ok' | 'noop' | 'error' | 'cancelled';
  compatibility: 'exact' | 'approximate' | 'extension' | 'unverified';
  message: string;
  warnings: string[];
  revisionBefore: number;
  revisionAfter: number;
  affectedObjectIds: string[];
  pml?: string;
}
```

Command Registry 是命令语法、参数校验、帮助、补全、执行和兼容性声明的单一来源。只有操作成功且实际状态确认后才记录为 committed；失败记录留在诊断日志但不进入可复现 PML。Undo/Redo 记录实际状态变更，no-op 不创建多余历史。执行队列处理 fetch/load 的异步顺序；长任务有取消信号与明确失败原因。

### 17.3 命令兼容性清单发布格式

每个命令发布参数级支持矩阵，包括签名、支持 selection/representation 范围、默认值、错误行为、对照 fixture、测试结果及已知差异。使用 `load` 时只访问用户选择的文件或明确授权的 URL/资产；拒绝任意本地路径和未经允许的远程脚本。`label` 表达式采用白名单解释器，禁止 eval/Python 执行。

## 18. Results / 分析插件的科学数据契约

### 18.1 结果结构与联动

```ts
interface ResultProvenance {
  toolId: string;
  algorithm: string;
  algorithmVersion: string;
  inputAssetHashes: string[];
  topologyRevisions: Record<string, string>;
  coordinateRevisions: Record<string, string>;
  parameters: Record<string, unknown>;
  units: Record<string, string>;
  warnings: string[];
}
interface ResultRow {
  id: string;
  members: AtomSet[];
  values: Record<string, string | number | boolean | null>;
}
```

分析结果必须拥有稳定 ID、结构来源、参数、单位、算法、数据行及独立 overlay。表格 hover 仅临时高亮；click 默认聚焦；Add to selection 显式改变 sele；Save as named selection 保存实际原子集合。图表与 CSV 共用数据源，不从屏幕标签反推数值。结果删除只清理自己的 overlay；对象删除或 revision 改变时依赖结果必须失效或更新。

### 18.2 优先分析工具的最低科学标准

| 工具 | 必须记录 | 核心验证 |
| --- | --- | --- |
| Measurement | 原子身份、坐标版本、距离 Å / 角度 ° | 独立坐标计算；零长度向量及二面角退化报错 |
| Pocket | reference 实例、cutoff、重原子/全原子策略、是否按残基扩展 | 与独立距离查询对照；排除参考集合，跨对象坐标统一 |
| Interactions | 分类算法、阈值、质子化/氢信息、原子对 | 已知几何案例与边界阈值；缺失氢时标注推断 |
| Superpose | 匹配方法、原子对、坐标变换、RMSD 定义、剔除策略 | 独立刚体拟合；原始坐标可恢复，不宣称 PyMOL 算法等价 |
| SASA（P2） | 探针半径、原子半径、采样、单位 Å²、目标上下文 | 独立算法对照与误差容限；孤立/复合物计算明确区别 |
| Electrostatics（P2） | 来源、网格、单位、插值、色标 | 确认数据空间对齐；不将原子电荷直接标成静电势 |

## 19. 面向开发 Agent 的增量实施清单

以下为建议执行顺序，不是已完成状态。每个任务应交付真实代码、测试和说明；UI mock 不算功能完成。

| Ticket | 优先级 | 任务 | 依赖 | 验收输出 |
| --- | --- | --- | --- | --- |
| CORE-01 | P0 | 锁定 Mol\* 与 React 版本，最小真实 Viewer，验证 SSOT 单向投影与 Surface 局部补丁 | 无 | 加载 fixture，Surface 局部补丁无气泡，卸载释放资源 |
| CORE-02 | P0 | AtomIdentity / ObjectRegistry / SelectionEngine / `InteractionProfile` | CORE-01 | PyMOL oracle 原子集合对照报告 |
| CORE-03 | P0 | mask / color state / adapter / InteractionBridge | CORE-02 | 重叠选择、重复 show、局部颜色测试 |
| CMD-01 | P0 | lexer / parser / registry / executor | CORE-02/03 | 基础 PyMOL 命令真实改变场景，错误不提交 |
| UI-01 | P0 | 极简布局、视觉化 ASHLC + Rep Chips、Selection HUD、序列联动 | CORE-03/CMD-01 | 无传统菜单，GUI/CLI 同目标等价，双鼠标预设生效 |
| UI-02 | P0 | 精简左栏（Pick/Lighting/Sequence/Recipes/More）+ 3 个基础 Recipes | UI-01 | 作用域显示、mixed 状态、Recipe 单步 Undo 与 PML 输出 |
| CLI-01 | P0 | 单行 console、幽灵回显、底部抽屉（Console/Script）、补全与历史 | CMD-01/UI-01 | 键盘测试、真实命令结果、无焦点冲突 |
| TOOL-01 | P0 | 磁吸 Measure 与底部 Results 宽表面板 + 右侧 Active Overlays | CORE-02/UI-02 | 独立几何测试、无弹窗磁吸采纳、结果定位与清理 |
| OUTPUT-01 | P0 | PNG、项目保存恢复、基础撤销重做 | CORE-03/CMD-01 | round-trip、资源清理、截图及历史测试 |
| TOOL-02 | P1 | 3D 右键菜单、`⌘K` 面板、局部 X-Ray 测量、Pocket / Interactions | TOOL-01 | 方法/参数/单位记录，右键快捷闭环，真实分析与 CSV |
| TOOL-03 | P1 | Superpose / Clipping / Scenes / Sequence 1D 分析导航轨 | TOOL-01 | 变换对照、场景恢复与 1D 轨迹联动测试 |
| CLI-02 | P1 | PML 多行/导入导出、批次错误与回滚 | CLI-01 | 脚本测试及兼容性报告 |
| SCI-01 | P2 | SASA、属性/MSA、轨迹、密度、验证 | TOOL-02 | 每工具单独科学验证 |
| AGENT-01 | P3 | AI tool calls、自动绘图、计算交接 | CMD-01 + 对应工具 | 明确权限、真实执行反馈和复现记录 |

### 19.1 首个 vertical slice（避免只做 UI）

先实现 `fetch` / `select` / `show` / `hide` / `color` 五个核心操作，串通 Domain Store → Mol\* 单向投影 → 序列 → 视觉化 ASHLC → Selection HUD → 命令日志。随后加双鼠标预设、磁吸测量和首个 Recipe。首个闭环必须包含失败命令测试和重叠选择（含 Surface）测试。

### 19.2 MVP 发布闸门

* \[ \] 实际加载 PDB 和 mmCIF，不使用静态蛋白质图片替代渲染。
* \[ \] Domain Store 单向投影至 Mol\*，无双权威状态同步死锁。
* \[ \] Selection HUD、右栏 ASHLC、CLI、Recipes、序列和 3D 拾取共享同一 AtomSet 与命令系统。
* \[ \] P0 声明兼容的表达式通过固定 PyMOL 版本原子级对照；未通过者降级或禁用。
* \[ \] show/hide/show_as（含 Surface 局部补丁）、overpaint、enable/disable 的实际画面及业务状态一致。
* \[ \] `Modern` / `PyMOL Classic` 鼠标预设切换正常，双击零延迟防冲突通过 E2E 测试。
* \[ \] CLI 参数级补全、历史、幽灵回显、错误位置、异步顺序与键盘焦点通过 E2E 测试。
* \[ \] 磁吸测量结果通过独立计算验证，底部 Results 宽表支持定位、隐藏 overlay 和删除。
* \[ \] 保存、重载、撤销、重做和截图通过回归测试；限制写入文档。
* \[ \] 在约定浏览器和测试硬件记录性能、内存及资源释放数据；没有测试数据不发布性能承诺。
* \[ \] README 包含启动方法、支持矩阵、科学限制、示例脚本及第三方许可说明。

## 20. v0.4 决策记录与后续范围

| 决策 | 依据 | 状态 |
| --- | --- | --- |
| 传统顶部菜单移除，引入 `⌘K` 面板 | 保持极简同时解决工具膨胀检索 | 已确定 |
| 双人群融合交互（Selection HUD + 视觉化 ASHLC + 双鼠标预设） | 同时兼顾偏 GUI 湿实验用户与 PyMOL 老手 | 已确定 |
| Results 移至底部宽幅 Inspector 抽屉，右栏保留 Active Overlays | 解决 360px 窄栏挤表格及与 ASHLC 互斥问题 | 已确定 |
| Domain Store 单向投影（SSOT）+ M0 验证 Surface 补丁 | 消除双权威同步冲突与子集气泡语义失真 | 已确定 |
| 透明 PML 配方（Recipes）+ GUI 幽灵回显 | 打通新手一键出图与老手可复现脚本工作流 | 已确定 |
| CodeMirror 6、Zustand、固定 Mol\* v5 | 降低初期实现复杂度 | 技术建议，M0 验证 |
| 分析及 AI 延后 | 优先保证选择和命令语义正确 | 路线建议 |

建议下一步直接进入 **CORE-01（M0 技术验证）**，优先在 Mol\* v5 中跑通 Domain Store 单向投影与完整上下文 `Surface` 局部补丁渲染验证。
# MolStudio 生产就绪度深度审计与优化方案

> 审计基准：`main` 分支（commit `5222ae1`，含 PR #15 / PR #16）  
> 审计维度：Mol\* 5.0 / PyMOL 复用度 · 科学性与准确性 · 实用性 · 工程架构 · 性能扩展性 · 安全与运维

---

## 一、总体评估与核心结论

### 1.1 项目亮点（已有扎实基础）

MolStudio 在 Web 分子工作台领域已经建立了相当可观的工程与科学基线：
- **科学诚实性与可审计性突出**：PR #15/#16 引入了引擎显式标注（`molstar-nci` vs `contacts-heuristic`）、`Audit CSV`（未舍入距离、端点原子 ID、stale 状态快照）、零命中显式语义，以及 TMol 写回前的 SHA-256 与残基映射校验。
- **测试体系完备**：具备 Vitest 单元测试（66+ 文件 / 700+ 用例）、PyMOL Oracle 对比测试（[`tests/oracle/`](file:///home/antigravity/2333sky/MolStudio/tests/oracle/README.md)）、真实 Chromium + Mol\* 的 Playwright E2E，以及带真实 TMol CPU 运行时的 GitHub Actions CI（[`.github/workflows/ci.yml`](file:///home/antigravity/2333sky/MolStudio/.github/workflows/ci.yml)）。
- **PR #16 已迈出复用 Mol\* 科学核心的关键一步**：新增了无 WebGL 依赖的 [`src/engine/molstarCore.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarCore.ts)，开始复用 Mol\* 的 PDB/mmCIF 解析、DSSP 二级结构、`ValenceModel`、非共价相互作用（NCI）与 `GridLookup3D`。

### 1.2 综合成熟度评估

| 维度 | 当前状态 | 主要瓶颈 | 距生产可用差距 |
| --- | --- | --- | --- |
| **科学准确性** | ★★★☆☆ | 存在 **5 个确定性化学/算法 Bug**（五价芳香碳、`color ss` β-折叠染灰、NCI cutoff 被放大、DSSP 被覆盖、跨 altloc 误成键） | 需立即修复（P0） |
| **Mol\* 复用度** | ★★☆☆☆ | 仍存在显著“双数据源”与重复造轮子（3 套 CIF 解析、CPU 全原子拾取、Overpaint 替代 ColorTheme、文本重写叠合、手写 SASA/Gotoh/5 份 Vec3） | 中高（P1 重构） |
| **科研实用性（PyMOL 范式）** | ★★★☆☆ | 缺 `fetch` mmCIF、**`A` 菜单 `Find`/`Modify` 过于简陋**、`remove`、`create`/`extract`、`save`、`align`/`super` 迭代去离群值、生物组装体/多模型、关键出图 `set` 与透明 PNG | 中高（P1–P2） |
| **性能与大体系扩展** | ★★☆☆☆ | >50k 原子下存在 O(N) CPU 拾取 + DOM 布局抖动、每帧 `JSON.stringify`、双倍 `cloneDomain`、无分包与 Worker 化 | 高（P1） |
| **可靠性与安全运维** | ★★☆☆☆ | 无 React ErrorBoundary、无 WebGL 上下文丢失恢复、无自动保存；个人版 TMol 服务存在 4 MB stdout 截断崩溃与同步 SQLite 阻塞；前端存在 CSV 注入 | 中（P0–P1） |

---

## 二、Mol\* 5.0 与 PyMOL 功能重复实现深度审计

尽管 PR #16 引入了 [`molstarCore.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarCore.ts)，但代码库中仍然保留了大量早期自研实现，导致 **“Mol\* `Structure`” 与 “MolStudio `AtomTable`” 双数据源（Dual Source of Truth）并存**，不仅带来维护负担，还直接触发了多个线上级 Bug 与性能瓶颈。

### 2.1 重复造轮子与 Mol\* 原生能力对照表

| 能力领域 | MolStudio 当前自研实现 | Mol\* 5.0 原生等价能力 | 引发的实际问题 / 开销 | 处置建议 |
| --- | --- | --- | --- | --- |
| **PDB / mmCIF 解析与模型数检测** | [`pdb.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/pdb.ts) `scanPdb` / `parsePdbStructureFallback`；[`mmcif.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/mmcif.ts) `tokenizeCifLine`；[`sourceTransform.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/sourceTransform.ts) `tokenizeCif`（**共 3 套 CIF 解析器**） | `parsePDB`、`CIF.parseText`、`trajectoryFromPDB/MmCIF`、`trajectory.frameCount`、`SecondaryStructureProvider` | 每次载入 PDB/mmCIF 均**全量解析两次**；[`mergePdbAnnotations`](file:///home/antigravity/2333sky/MolStudio/src/domain/pdb.ts#L307-L313) 直接**覆盖抹除**了 Mol\* 刚算好的 DSSP；无视口模式下 mmCIF 直接报错 | **替换为 Mol\***：统一走 `molstarCore` + `trajectory.frameCount`，仅保留轻量 `SEGID`/`REMARK` 元数据扫描且不覆盖 `ss` |
| **3D 鼠标悬停与原子拾取** | [`molstarAdapter.ts:pickInternal`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L2351-L2395) 在 `pointermove` 上遍历每个可见原子做 CPU `camera.project()` | GPU 拾取 `canvas3d.identify` / `canvas3d.getLoci` / `plugin.behaviors.interaction.hover` | **严重性能缺陷**：[`projectPoint`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L2318-L2331) 在**每个原子**上调用 `querySelector('canvas')` 和 `getBoundingClientRect()`，造成 DOM 强制回流；且**忽略 3D 遮挡**，会穿透表面拾取背面原子 | **替换为 Mol\***：全面改用 GPU `identify` / hover 流 |
| **着色主题渲染（保留 PyMOL 颜色体系）** | [`colorThemes.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/colorThemes.ts) 逐原子算 hex 映射 → [`molstarAdapter.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L1934-L1995) 生成大量 `OverpaintStructureRepresentation3DFromBundle` 层 + `syncFocusOverpaint` 监听同步 | 自定义 Mol\* `ColorTheme` Provider（`colorThemeRegistry.add`） | **100% 保留 PyMOL 的颜色设置与 `C` 菜单语义**，但当前用 Overpaint 实现会导致连续色标（`bfactor`/`spectrum`/`area_*`）生成数百至数千个 Bundle Overpaint 层、每次同步 `JSON.stringify` 全量颜色表，且 `#N` 重复原子键被 [`stripDuplicateSuffix`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L252-L254) 折叠丢失 | **优化为自定义 Mol\* `ColorTheme`**：保留全部 PyMOL 色板、逐表示着色与 `C` 菜单行为，仅把底层渲染从 Overpaint 换成直接查表的自定义 `ColorTheme` |
| **结构叠合坐标应用与导出** | [`sourceTransform.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/sourceTransform.ts)（625 行）手写文本替换坐标 → [`session.ts:1677-1706`](file:///home/antigravity/2333sky/MolStudio/src/stores/session.ts#L1677-L1706) **销毁并重新解析整个 Mol\* 对象** | `StateTransforms.Model.TransformStructureConformation`（原位 `Mat4` 变换）+ `to_mmCIF`（导出） | 叠合后重建全部轨迹/键图/DSSP/表示；PDB 8.3 列宽越界直接失败；多模型 PDB 因总行数不匹配失败 | **替换为 Mol\***：视口内用 `TransformStructureConformation` 瞬时变换；仅在用户导出 PDB/mmCIF 时序列化（mmCIF 用 `to_mmCIF`） |
| **溶剂可及表面积（SASA）** | [`colorThemes.ts:shrakeRupleyAreas`](file:///home/antigravity/2333sky/MolStudio/src/tools/colorThemes.ts#L118-L194) 手写 92 点 Shrake–Rupley | `AccessibleSurfaceAreaProvider` / `ShrakeRupley.compute`（`mol-model-props/computed/accessible-surface-area`） | 重复维护算法与采样逻辑，且未复用 Mol\* 缓存机制 | **替换为 Mol\***：直接复用并顺便开放 `get_area` 数值查询命令 |
| **序列比对（Gotoh DP）** | [`superpose.ts:alignResidueNames`](file:///home/antigravity/2333sky/MolStudio/src/domain/superpose.ts#L120-L221) 手写仿射空位 DP；[`THREE_TO_ONE`](file:///home/antigravity/2333sky/MolStudio/src/domain/superpose.ts#L47-L55) 与 [`AA3_TO_1`](file:///home/antigravity/2333sky/MolStudio/src/domain/constants.ts#L362-L368) 两份映射漂移 | `align`（`mol-model/sequence/alignment/alignment.js`）+ `MinimizeRmsd` / `alignAndSuperpose` | 维护重复代码与不一致的残基映射表 | **替换为 Mol\***：统一映射表并复用 Mol\* 序列比对，同时补充迭代去离群值 |
| **共价半径与成键推断** | [`bonds.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/bonds.ts) 硬编码仅 13 个元素的 `COVALENT_RADII` + `inferCovalentBondPairs` 并入 `AtomTable` | `CovalentRadius(ElementSymbol(...))`（全元素周期表）+ `Bond.ElementBondIterator` | 缺氘 `D` 及大量杂原子/金属；推断出的键与 Mol\* 渲染的 `sticks` 不一致；且导致跨 altloc 误成键 | **替换为 Mol\***：用 `CovalentRadius` 与 Mol\* 键图作为唯一真源 |
| **Focus 相互作用计算** | [`molstarAdapter.ts:computeFocusContacts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L3096-L3119) 每次点击聚焦都对整蛋白重算一次 `computeInteractions` | `InteractionsProvider.get(structure).value`（Mol\* Focus 表示已算好） | 点击残基聚焦时出现明显卡顿（尤其大蛋白） | **直接读取缓存** |
| **3D 向量与边界数学** | 5 处独立手写 `Vec3` 数学（`molstarAdapter.ts`、`rigid.ts`、`hydrogens.ts`、`geometry.ts`、`analysis.ts`）+ 手写 `visibleSceneSphere` | `mol-math/linear-algebra`（`Vec3`/`Mat3`/`Mat4`）+ `BoundaryHelper`（已导入） | 代码冗余、易出数值边界不一致 | **统一收口到 `mol-math`** |
| **鼠标导航拦截** | [`navigation.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/navigation.ts)（293 行）在捕获阶段拦截 DOM 指针事件重算平移 | `canvas3d.setProps({ trackball: { bindings } })` | 与 Mol\* 内部状态机耦合脆弱，且影响 StrictMode 幂等性 | **尽量通过 `TrackballControls` bindings 配置**，仅保留 PyMOL 双击回滚等 Mol\* 无原生的交互 |

### 2.2 应当保留并精炼的自研抽象层（非盲目删除）

并非所有自研模块都应替换为 Mol\*，以下模块体现了 MolStudio 的核心差异化价值，应**保留但精炼其对 Mol\* 的委托方式**：
1. **PyMOL 选择引擎（[`src/selection/`](file:///home/antigravity/2333sky/MolStudio/src/selection/evaluate.ts)）**：提供确定性 PyMOL 语法、多对象 `AtomSelection` 与清晰报错。*优化方向*：在 `DomainObject` 上缓存键邻接表（消除每次求值重建 [`buildBondGraph`](file:///home/antigravity/2333sky/MolStudio/src/selection/evaluate.ts#L432-L455)）与 `GridLookup3D`，并从 Mol\* 同步 `MoleculeType` 替代 `CA` 启发式。
2. **Float64 Horn-Kabsch 刚体拟合（[`src/domain/rigid.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/rigid.ts)）**：已复用 Mol\* `EVD`/`Matrix`，保留 Float64 精度与共线退化校验是合理的。
3. **3D 加氢坐标生成（[`src/tools/hydrogens.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/hydrogens.ts)）**：Mol\* 5.0 仅计算 `ValenceModel`（隐式氢数与理想几何）而不生成 3D 氢坐标，因此几何放置层需保留，但必须修复化学模板与碰撞问题。
4. **审计级 Pocket / 导出（[`src/tools/pocket.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/pocket.ts)、[`resultExport.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/resultExport.ts)）**：精确记录最近原子对与 stale 快照，已复用 `GridLookup3D`。
5. **PyMOL 命名色板、颜色语义与 3D 标注（[`constants.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/constants.ts)、[`annotations.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/annotations.ts)）**：完整保留开源 PyMOL `menu.py` 的 `C` 菜单颜色体系、逐表示着色与自定义 printf 标签，仅优化底层 Mol\* 渲染通道（Overpaint → 自定义 `ColorTheme`）。

---

## 三、科学性、准确性与实用性深度评估

### 3.1 必须立即修复的 5 个确定性科学/化学 Bug（P0）

> [!CAUTION]
> 以下 5 个问题会直接产出**错误的科学结果或错误的化学结构**，在用于科研论文制图或下游计算前必须全部修复。

1. **Bug #1：`color ss` 将所有 β-折叠错误染成灰色**
   - **位置**：[`src/tools/colorThemes.ts:237-242`](file:///home/antigravity/2333sky/MolStudio/src/tools/colorThemes.ts#L237-L242)
   - **成因**：[`atoms.ts:125`](file:///home/antigravity/2333sky/MolStudio/src/domain/atoms.ts#L125) 与 [`molstarCore.ts:130-134`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarCore.ts#L130-L134) 将所有 β-折叠统一归一化为 `'S'`，但 `ssColor()` 仅判断 `code.startsWith('E') || code.startsWith('B')`，从未判断 `'S'`。
   - **修复**：改为 `if (code.startsWith('S') || code.startsWith('E') || code.startsWith('B')) return '#f59e0b';`，并补充单元测试断言 β-折叠呈琥珀色。

2. **Bug #2：`h_add` 为苯丙氨酸（PHE）与酪氨酸（TYR）生成五价芳香碳**
   - **位置**：[`src/tools/hydrogens.ts:52, 57, 311`](file:///home/antigravity/2333sky/MolStudio/src/tools/hydrogens.ts#L52-L57)
   - **成因**：`AA_TEMPLATE` 错误地为 `PHE` 和 `TYR` 的四级芳香碳 `CG`（已连 `CB`/`CD1`/`CD2`）配置了 `CG: 1`，且 L311 按重原子数 `4 - 3 = 1` 而非键级之和计算，导致在芳香环平面外凭空插出一个五价氢 `HG`（因三方向和为零，退化到 `[-1, 0, 0]` 方向）。
   - **关联问题**：
     - 链断裂（缺失 loop）后的第一个残基被 L303–308 误判为带电 N 端（`-NH3+`）；
     - 核酸与修饰氨基酸（`MSE`/`SEP`/`TPO`/`PTR`）在 L321–322 直接 `continue`，零加氢；
     - 酰胺/胍基双氢命名不符合 PDB v3 标准（`ASN ND2` 产出 `HD22`/`HD23` 而非 `HD21`/`HD22`）；
     - 羟基/硫醇/水分子氢朝向完全随机，无空间位阻（clash）与氢键网络优化；
     - [`sourceTransform.ts:495`](file:///home/antigravity/2333sky/MolStudio/src/domain/sourceTransform.ts#L495) 将水分子氢写成了 `ATOM` 而非 `HETATM`。
   - **修复**：立即移除 `PHE`/`TYR` 的 `CG: 1`；链断裂用残基序号连续性 + `C–N` 肽键距离综合判断；非标准聚合物回退到 Mol\* `ValenceModel`；修正 PDB v3 命名；中长期引入旋转角碰撞/氢键评分优化。

3. **Bug #3：Mol\* 原生 NCI 引擎的 `distanceMax` 被错误放大而非截断**
   - **位置**：[`src/engine/molstarCore.ts:107`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarCore.ts#L107)
   - **成因**：`distanceMax: key === 'hydrogen-bonds' ? Math.min(cutoff, 3.5) : cutoff` 直接用用户传入的 `cutoff`（默认 `5 Å`，最大 `20 Å`）覆盖了其他所有 provider 的默认阈值。导致默认运行 `interactions` 时，**金属配位（`metal-coordination`）被从 3.0 Å 放大到 5.0 Å**（将第二壳层非配位原子误报为金属配位）、疏水与卤键被从 4.0 Å 放大到 5.0 Å；而 [`analysis.ts:871`](file:///home/antigravity/2333sky/MolStudio/src/commands/handlers/analysis.ts#L871) 的提示却宣称各 provider 使用自身阈值并以 `cutoff` 为上限。
   - **修复**：对所有 provider 改为 `Math.min(cutoff, onParams.distanceMax)`（或在显式高级模式下才允许放宽单类阈值）。

4. **Bug #4：`mergePdbAnnotations` 无条件抹除 Mol\* 计算的 DSSP 二级结构**
   - **位置**：[`src/domain/pdb.ts:307-313`](file:///home/antigravity/2333sky/MolStudio/src/domain/pdb.ts#L307-L313)（由 [`src/stores/session.ts:1314`](file:///home/antigravity/2333sky/MolStudio/src/stores/session.ts#L1314) 调用）
   - **成因**：Mol\* 在加载阶段已运行 `SecondaryStructureProvider`（`auto` 模式含 DSSP），但随后的 `mergePdbAnnotations` 无条件用 `secondaryStructureLookup(precheck.ssByResidue, ...)` 覆盖 `atom.ss`。对于所有不含 `HELIX`/`SHEET` 记录的 PDB（AlphaFold、ESMFold、Rosetta、TMol 输出），`ss` 全部被清空为 `''`，导致 `select ss H` / `color ss` 彻底失效。
   - **修复**：仅在 `precheck.ssByResidue.size > 0` 且命中时覆盖，否则保留 Mol\* 提取的 `atom.ss`（`secondaryStructureLookup(...) || atom.ss`）。

5. **Bug #5：共价键推断允许不同 altloc 构象间错误成键**
   - **位置**：[`src/domain/bonds.ts:82-95`](file:///home/antigravity/2333sky/MolStudio/src/domain/bonds.ts#L82-L95)
   - **成因**：未排除 `a.altloc && b.altloc && a.altloc !== b.altloc` 的原子对，缺少最小距离下限（如 `0.4 Å`），且 `COVALENT_RADII` 缺少氘 `D`。
   - **修复**：增加 altloc 互斥校验、最小距离下限，并改用 Mol\* `CovalentRadius`。

### 3.2 结构生物学与科研工作流的关键短板

| 领域 | 当前局限 | 科研影响 | 优化建议 |
| --- | --- | --- | --- |
| **PyMOL `A` 菜单（`Find` & `Modify`）** | [`ObjectPanel.tsx:767-820`](file:///home/antigravity/2333sky/MolStudio/src/components/object-panel/ObjectPanel.tsx#L767-L820) 中：`Find` 仅有一个扁平按钮 `Polar contacts`（对象行无配体时直接禁用，且实际跑全类 `interactions`）；`Modify` 混放了 Rename/Copy/加删氢，**完全缺失 PyMOL 最常用的 `around` / `expand` / `restrict` / `complement` 选区修改与 `remove atoms`** | 结构生物学家最依赖的“点选配体 → `A → modify → around → residues within 5 Å`”和“`A → find → polar contacts → to other atoms / excluding solvent`”均无法完成 | 复用级联菜单组件完整补齐 PyMOL `A → find`（极性接触分目标、任意接触、π 作用、空间冲突 clashes、二硫键）与 `A → modify`（`around` 4/5/6/8 Å、`expand` byres/bychain/bymol、`restrict`、`complement`、`hydrogens`、`remove atoms`） |
| **结构获取 (`fetch`)** | [`system.ts:100`](file:///home/antigravity/2333sky/MolStudio/src/commands/handlers/system.ts#L100) 硬编码 RCSB `.pdb` | >99,999 原子或 >62 链的大复合物/冷冻电镜结构直接 404；无法拉取 AlphaFold DB、生物组装体 | 默认改为 `.cif`（mmCIF），支持 `type=cif\|pdb\|bcif`、`fetch AF-P00533`（AlphaFold DB）及 RCSB 生物组装体切换 |
| **生物组装体与多模型** | 默认仅载入 model 0 与默认结构；无 `symexp`、无 NMR 状态/轨迹播放 | 同源多聚体看不到真实四级结构；NMR/MD 构象系综只能看第 1 帧 | 暴露 Mol\* 原生 `Model.Assembly` 切换器、晶体对称性（`StructureSymmetry`）与多模型帧滑块 |
| **实体与分子类型分类** | 糖链（`branched`）被归类为 `isOrganic` 小分子配体；无 `nucleic`/`dna`/`rna`/`inorganic`/`metals` 选择器 | 糖蛋白、核酸-蛋白复合物、金属酶分析不便 | 从 Mol\* `MoleculeType` 与 `entity.type` 精确映射，补齐核心 PyMOL 选择器（`backbone`/`sidechain`/`hetatm`/`inorganic`/`metals`/`hydro`/`nucleic`） |
| **结构叠合** | 单次全量拟合（无 `cycles=5, cutoff=2.0` 迭代去离群值）；仅单链配对；不支持核酸、选区级参数与结构比对（`super`/`cealign`） | 柔性 loop 或结构域摆动会严重拉偏整体叠合；多链抗体/复合物无法同时叠合；低序列同源蛋白失效 | 为 `superpose` 增加 `cycles` / `cutoff` 迭代剔除、选区参数与多链支持；新增 `align`（序列+迭代拟合）与 `super`/TM-align（结构对齐） |
| **TMol 结构准备悖论** | [`services/tmol/engine.py`](file:///home/antigravity/2333sky/MolStudio/services/tmol/engine.py) 严格拒绝所有 `HETATM`/水/altloc/缺失骨架原子，但前端**没有 `remove` 命令** | 90%+ 的真实 PDB 晶体结构直接被 TMol 拒绝，用户无法在工作台内清洗结构 | 实现 `remove <selection>`（如 `remove solvent`、`remove hetatm`、`remove not alt ''+A`）以及 TMol 面板“一键清洗为标准蛋白副本”向导 |
| **高价值 PyMOL 命令缺口** | 缺 `create` / `extract`、`remove`、`save`（导出变换后 PDB/mmCIF）、`get_area`、`set` 仅支持 3 个全局参数、`png` 不支持宽高/透明背景、`pml` 拒收 `fetch`/`set`/`util.*`/`align`/`h_add` | 真实科研 `.pml` 脚本大多无法导入；无法在工作台内提取配体/链、保存叠合或加氢后的结构、输出论文级透明高清图 | 按优先级补齐 `save`、`remove`、`create`/`extract`、`get_area`、高频出图 `set`（透明度、`valence`、卡通样式、标签大小）与透明 PNG；放宽并分级提示 `.pml` 导入 |
| **pLDDT / 静电势 / 密度图** | `hasPlddt` 仅匹配 PDB 文本 `/alphafold\|esmfold/i`（[`pdb.ts:189`](file:///home/antigravity/2333sky/MolStudio/src/domain/pdb.ts#L189)），漏掉 mmCIF `_ma_qa_metric_local` 及 ColabFold/Boltz/Chai；无电子密度图与静电势 | 现代预测结构无法用 pLDDT 着色；晶体学/冷冻电镜用户无法看密度图 | 解析 mmCIF `_ma_qa_metric_local` 并提供用户显式覆盖选项；中长期复用 Mol\* 原生体积数据（MRC/CCP4/DSN6）与等值面渲染 |

---

## 四、距离生产使用的工程、性能、安全与运维短板

### 4.1 架构与可维护性债务
1. **两大上帝类（God Objects）**：
   - [`src/stores/session.ts`](file:///home/antigravity/2333sky/MolStudio/src/stores/session.ts)（**3,895 行**）：混合了事务/撤销栈、命令调度、视口同步、指针/双击状态机、文件 I/O、科学分析编排与 Workspace 桥接。
   - [`src/engine/molstarAdapter.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts)（**3,876 行**）：混合了插件生命周期、DOM 事件拦截、表示投影、CPU 拾取、相机数学、截图、Focus 交互与标注形状。
   - 另有 5 个文件超过 1,000 行（`commands/handlers/tmol.ts` 1458L、`display.ts` 1274L、`tmol/client.ts` 1129L、`persistence/project.ts` 1085L、`services/tmol/engine.py` 1083L）。
2. **React `<StrictMode>` 被禁用（[`src/main.tsx:17-20`](file:///home/antigravity/2333sky/MolStudio/src/main.tsx#L17-L20)）**：因 `mountViewer`/`unmountViewer` 无法承受 React 18 开发态双挂载，暴露出底层异步挂载/卸载缺乏幂等取消机制。
3. **UI 与 CLI 逻辑分叉**：部分 GUI 操作走 `executeCommand`，部分直接克隆并修改 `DomainState`，导致校验、日志、历史记录行为偶发不一致。
4. **缺少静态质量门禁**：无 ESLint / Prettier、无依赖漏洞扫描（`npm audit` / `pip-audit`）、无包体积门禁。

### 4.2 性能与大体系扩展瓶颈（>50,000 原子 / 核糖体 / 冷冻电镜）
1. **每次变更双倍 `cloneDomain()`**：[`session.ts:763-764, 806-807, 857-858, 2427-2428`](file:///home/antigravity/2333sky/MolStudio/src/stores/session.ts#L763-L764) 每次事务都深拷贝两次 `masks`/`colors`/`repColors`/`labels`/`scenes`；且 `HISTORY_LIMIT = 100` 保留整份快照，`redoStack` 无上限，删除大对象后内存长期无法回收。
2. **同步热路径 O(N log N) + `JSON.stringify`**：[`molstarAdapter.ts:1543-1559`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L1543-L1559) 每次投影同步都对全部表示 mask 排序并序列化整个 `colors`/`repColors` 表。
3. **主线程阻塞**：全应用仅 TMol 分析用了 1 个 Web Worker（[`src/tmol/analysisClient.ts:74`](file:///home/antigravity/2333sky/MolStudio/src/tmol/analysisClient.ts#L74)）；结构解析、选择求值、SASA、叠合、项目 JSON 序列化全部阻塞 UI 主线程。
4. **打包未做代码分割**：[`vite.config.ts:27-30`](file:///home/antigravity/2333sky/MolStudio/vite.config.ts#L27-L30) 仅把 `chunkSizeWarningLimit` 调大到 `2500` KB，未配置 `manualChunks`（分离 `molstar`、`react` 与按需加载的 TMol/工具面板），首屏加载体积过大。
5. **基准测试脱离 CI 且规模偏小**：[`tests/bench/`](file:///home/antigravity/2333sky/MolStudio/tests/bench/domain.bench.ts) 仅测 `4hhb.pdb`（~5,850 原子），未覆盖 50k–200k 原子场景，也未接入 CI 回归。

### 4.3 可靠性、容错与持久化
- **零 React ErrorBoundary**：[`App.tsx`](file:///home/antigravity/2333sky/MolStudio/src/app/App.tsx) 无任何错误边界，任一渲染异常直接白屏并丢失未保存工作。
- **无 WebGL 上下文丢失恢复**：[`molstarAdapter.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts) 未监听 `webglcontextlost` / `webglcontextrestored`（打开对比视口 `CompareViewport` 创建第二个 WebGL 上下文时风险尤高）。
- **网络请求无超时/取消/大小上限**：[`system.ts:23-37`](file:///home/antigravity/2333sky/MolStudio/src/commands/handlers/system.ts#L23-L37) 的 `fetchText` 缺少 `AbortController` 超时与取消按钮。
- **无自动保存与离开提醒**：无 IndexedDB 自动快照恢复，也无 `beforeunload` 脏数据提醒；[`persistence/project.ts`](file:///home/antigravity/2333sky/MolStudio/src/persistence/project.ts) 未压缩原始 `sourceText` 与各 Scene 冗余原子表，且缺少 schema 版本迁移管道（目前仅硬拒绝 `version > 1`）。

### 4.4 个人版 TMol 后端与前端安全运维
- **个人单机定位下的 `services/tmol` 关键短板**（暂不引入多租户/RBAC/K8s 等重型设施，聚焦单机稳定与易用）：
  - **4 MB stdout 缓冲截断崩溃**：[`pool.py:83`](file:///home/antigravity/2333sky/MolStudio/services/tmol/pool.py#L83) 的 `stdout.readline` 限制为 4 MB，大批量任务返回 JSON 超过 4 MB 会直接导致 worker 崩溃。
  - **同步 SQLite 阻塞**：[`storage.py`](file:///home/antigravity/2333sky/MolStudio/services/tmol/storage.py) 在单 worker asyncio 线程内执行同步 `sqlite3` 且无 `busy_timeout`，大任务写入时易导致状态轮询卡顿。
  - **跨域与本机/局域网连接体验**：[`server.py:49-62`](file:///home/antigravity/2333sky/MolStudio/services/tmol/server.py#L49-L62) 无可选 `CORSMiddleware`（直连本机或个人远程 GPU 机器时必须额外架反代）；缺少简单的 `/healthz` 健康检查端点；systemd 建议补充 `MemoryMax` 防 OOM 拖垮整机。
- **前端安全**：无 DOM XSS 风险点（良好），但存在 **CSV 公式注入**（[`resultExport.ts:57-60`](file:///home/antigravity/2333sky/MolStudio/src/tools/resultExport.ts#L57-L60)、[`tmol/export.ts:51-53`](file:///home/antigravity/2333sky/MolStudio/src/tmol/export.ts#L51-L53)、[`session.ts:3825-3835`](file:///home/antigravity/2333sky/MolStudio/src/stores/session.ts#L3825-L3835) 未转义以 `= + - @ \t` 开头的值）以及 [`system.ts:90`](file:///home/antigravity/2333sky/MolStudio/src/commands/handlers/system.ts#L90) 允许非回环明文 `http://` 请求的混合内容风险。

### 4.5 UX 与工作流细节
- 缺少最基础的全局快捷键：**Undo (`Cmd/Ctrl+Z`)**、**Redo (`Cmd/Ctrl+Shift+Z`)**、**Save (`Cmd/Ctrl+S`)**、**聚焦命令行 (`/`)** 与 **快捷键速查 (`?`)**。
- 出图不支持透明背景 PNG（[`CaptureDialog.tsx:11`](file:///home/antigravity/2333sky/MolStudio/src/components/capture/CaptureDialog.tsx#L11) 仅 `current | white`）；不支持导出变换/加氢后的 PDB/mmCIF 或 3D 网格（glTF）。
- `OpenMenuContent.tsx` 仅有 3 个裸 PDB ID，缺少内置离线示例与新手引导；无国际化（i18n）。

---

## 五、分阶段优化方案与实施路线图

```mermaid
flowchart LR
    P0["P0 止血与科学正确性 (1-2 周)"] --> P1["P1 Mol* 深度复用与性能重构 (3-4 周)"]
    P1 --> P2["P2 科研实用性、A 菜单与 PyMOL 补齐 (3-5 周)"]
    P2 --> P3["P3 持久化、个人版 TMol 加固与体验打磨 (2-3 周)"]
```

### 阶段 P0：科学 Bug 清零与线上止血（1–2 周，最高优先级）

**目标**：消除所有确定性科学错误、前端崩溃白屏风险与低成本安全漏洞。

| 序号 | 优化项 | 关键文件 | 具体方案 | 验收标准 |
| --- | --- | --- | --- | --- |
| P0-1 | 修复 `color ss` β-折叠染灰 | [`src/tools/colorThemes.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/colorThemes.ts#L237-L242) | `ssColor` 增加 `code.startsWith('S')` 判断 | 单元测试验证 `H` 红、`S` 黄、coil 灰 |
| P0-2 | 修复 `h_add` 五价碳与基础化学 Bug | [`src/tools/hydrogens.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/hydrogens.ts#L38-L59), [`sourceTransform.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/sourceTransform.ts#L495) | 删除 `PHE`/`TYR` 的 `CG: 1`；修正 `ND2`/`NE2`/`NH1`/`NH2` 命名；非标准聚合物回退到 `valenceHints`；水分子氢写 `HETATM` | `1ubq`/`1hsg` 加氢后无五价碳、化学价校验 100% 通过 |
| P0-3 | 修复 Mol\* NCI cutoff 放大 | [`src/engine/molstarCore.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarCore.ts#L94-L111) | 将 `distanceMax` 改为 `Math.min(cutoff, onParams.distanceMax)` | `cutoff=5` 时 `metal-coordination` 保持 ≤3.0 Å、`hydrophobic` ≤4.0 Å |
| P0-4 | 修复 `mergePdbAnnotations` 抹除 DSSP | [`src/domain/pdb.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/pdb.ts#L307-L313) | 仅当 PDB 显式含 `HELIX`/`SHEET` 时覆盖，否则保留 Mol\* DSSP `atom.ss` | 无 `HELIX`/`SHEET` 的 AlphaFold PDB 载入后 `ss H`/`ss S` 命中正常 |
| P0-5 | 修复跨 altloc 误成键 | [`src/domain/bonds.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/bonds.ts#L31-L95) | 排除不同非空 altloc 配对、加 `d > 0.4 Å` 下限、用 Mol\* `CovalentRadius` | `alt_ins.pdb` 单元测试断言 A/B 构象零跨键 |
| P0-6 | 前端基础韧性与安全加固 | [`src/app/App.tsx`](file:///home/antigravity/2333sky/MolStudio/src/app/App.tsx), [`molstarAdapter.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts), [`system.ts`](file:///home/antigravity/2333sky/MolStudio/src/commands/handlers/system.ts), [`resultExport.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/resultExport.ts) | 添加 React `ErrorBoundary` + 状态导出急救按钮；监听 `webglcontextlost`/`restored`；`fetchText` 加超时与取消；CSV 导出转义 `= + - @ \t`；`beforeunload` 脏数据提醒；补齐 `Cmd/Ctrl+Z/S` 快捷键 | 模拟组件抛错与 WebGL 丢失可优雅恢复；CSV 注入单测通过 |

---

### 阶段 P1：消除重复造轮子，最大化复用 Mol\* 5.0 与性能重构（3–4 周）

**目标**：建立“Mol\* 为单一几何与化学真源”的架构，解决 10 万原子级大体系卡顿，拆分上帝类。

1. **统一结构解析管线（消除双重解析与 3 套 CIF 解析器）**
   - 浏览器与 headless 路径统一经由 [`molstarCore.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarCore.ts) 加载 PDB/mmCIF；通过 `trajectory.frameCount` 直接获取模型数，彻底移除 [`mmcif.ts`](file:///home/antigravity/2333sky/MolStudio/src/domain/mmcif.ts) 中的重复解析与 `pdb.ts` 的全原子回退解析器。
   - 从 Mol\* `StructureProperties` 同步提取 `moleculeType`（`Protein`/`RNA`/`DNA`/`Water`/`Ion`/`Small`）与 `_ma_qa_metric_local`（mmCIF pLDDT）。
2. **用 Mol\* GPU 拾取替代 CPU `pickInternal`**
   - 改造 [`molstarAdapter.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L767) 的 `pointermove` 与点击拾取，全面复用 `canvas3d.identify` / `plugin.behaviors.interaction.hover`，彻底删除逐原子 `projectPoint` + `getBoundingClientRect()` 循环。
3. **用自定义 Mol\* `ColorTheme` 优化 PyMOL 颜色渲染（完全保留 PyMOL 颜色体系）**
   - 向 `plugin.representation.structure.themes.colorThemeRegistry` 注册 `molstudio-pymol-color` 主题，直接读取 `domain.colors` / `domain.repColors`（100% 保留 PyMOL `C` 菜单、命名色板、逐表示着色与 `spectrum`/`bfactor` 语义），按 `unit + element` 索引返回色值（同时解决 `#N` 重复原子键问题），废弃数百至数千层的 `OverpaintStructureRepresentation3DFromBundle` 与 `syncFocusOverpaint` 监听器。
4. **用 Mol\* 原生能力替换剩余科学/数学轮子**
   - **叠合变换**：视口内改用 `StateTransforms.Model.TransformStructureConformation` 原位应用 `Mat4`，不再销毁重载对象；导出时 mmCIF 使用 Mol\* `to_mmCIF`，逐步淘汰 625 行的 `sourceTransform.ts` 中的第 3 套 CIF tokenizer。
   - **SASA**：[`colorThemes.ts`](file:///home/antigravity/2333sky/MolStudio/src/tools/colorThemes.ts#L118-L194) 改为调用 Mol\* `AccessibleSurfaceAreaProvider` / `ShrakeRupley.compute`。
   - **Focus 交互**：[`computeFocusContacts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts#L3096-L3119) 复用 `InteractionsProvider.get(structure).value` 缓存。
   - **序列比对与向量数学**：复用 `mol-model/sequence/alignment/alignment.js` 与 `mol-math/linear-algebra`，合并 5 份 `Vec3` 工具与 2 份氨基酸映射表。
5. **状态管理与大体系性能优化**
   - 消除每次事务的双倍 `cloneDomain()`，为 `DomainState` 改为基于 `revision` 递增版本号的细粒度脏标记（取代 `maskSignature`/`colorSignature` 的 O(N log N) 排序与 `JSON.stringify`）。
   - 为 `undoStack` 引入**命令级/差分快照（Structural Sharing / Delta）**与内存预算上限，给 `redoStack` 加 cap。
   - 在 `DomainObject` 上懒缓存 `bondNeighbors` 与 `GridLookup3D`。
   - [`vite.config.ts`](file:///home/antigravity/2333sky/MolStudio/vite.config.ts) 配置 `manualChunks` 拆分 `molstar`、`react-vendor` 与懒加载 TMol 面板；CI 新增 50k–100k 原子基准门禁。
6. **拆分上帝类并恢复 `<StrictMode>`**
   - 将 [`session.ts`](file:///home/antigravity/2333sky/MolStudio/src/stores/session.ts) 拆分为：`HistoryManager`、`StructureLoader`、`InteractionController`、`AnalysisRunner`、`ProjectPersistence`。
   - 将 [`molstarAdapter.ts`](file:///home/antigravity/2333sky/MolStudio/src/engine/molstarAdapter.ts) 拆分为：`ViewerLifecycle`（支持幂等挂载/取消以重新开启 React `StrictMode`）、`RepresentationSync`、`CameraController`、`PickingBridge`、`AnnotationRenderer`。

---

### 阶段 P2：科研实用性、PyMOL `A` 菜单与核心工作流补齐（3–5 周）

**目标**：覆盖结构生物学家 90% 的日常高频工作流，打通“载入 → 清洗 → 选区/发现 → 分析/叠合 → 出图/导出”闭环。

1. **完善 PyMOL `A` 菜单的 `Find` 与 `Modify` 子菜单（[`ObjectPanel.tsx`](file:///home/antigravity/2333sky/MolStudio/src/components/object-panel/ObjectPanel.tsx#L726-L851)）**
   - 将 `Rename` / `Copy` / `Delete` 归位为 `A` 顶层项，复用级联菜单组件完整实现：
   - **`A → Find`**：
     - `Polar contacts` → `to other atoms in object` / `to any atoms (excluding solvent)` / `involving side chains` / `involving solvent` / `within selection`（不再限定必须有 `hasLigand`，任意对象/选区可用，且真正按极性氢键/盐桥过滤）；
     - `All non-covalent interactions`（调用完整 Mol\* NCI，含 π–π、阳离子–π、卤键、金属配位、疏水）；
     - `Any contacts`（`within 4 Å` / `3.6 Å`）；
     - `Clashes`（重原子空间冲突检测，复用 `GridLookup3D` + Mol\* `VdwRadius`）；
     - `Disulfides`（`resn CYS and name SG` 键连对高亮）。
   - **`A → Modify`**：
     - `around` → `residues within 4 / 5 / 6 / 8 / 12 Å`、`atoms within 4 / 5 / 6 / 8 / 12 Å`（直接复用现有 `byres (... around X)` 引擎）；
     - `expand` → `by 4 / 5 / 6 / 8 Å`、`by residues (byres)`、`by chains (bychain)`、`by molecule (bymol)`；
     - `restrict` → `to polymer` / `to organic` / `to solvent` / `to backbone` / `to sidechain` / `to CA` / `to heavy atoms`；
     - `complement`（在对象内/全局取反选区）；
     - `hydrogens` → `add (h_add)` / `add polar` / `remove (h_remove)` / `remove nonpolar`；
     - `remove atoms`（对应 `remove <sele>`，支持直接删除溶剂/配体/备选 altloc）。
2. **`fetch` 升级与多模型/生物组装体支持**
   - `fetch <id>` 默认优先 mmCIF（支持 >99,999 原子大复合物），支持 `type=cif|pdb|bcif` 与 AlphaFold DB（`AF-*`）。
   - 暴露 Mol\* 原生**生物组装体（Biological Assembly）**切换、晶体对称性（`symexp`）与 **多模型（NMR/MD）帧切换/播放条**。
3. **高频 PyMOL 选择器与对象操作命令**
   - 选择器补齐：`backbone` (`bb.`)、`sidechain` (`sc.`)、`hetatm`、`inorganic`、`metals`、`hydro` (`h.`)、`nucleic`/`dna`/`rna`、`bymolecule` (`bymol`)、`pepseq` (`ps.`)。
   - 对象编辑命令：
     - `remove <selection>`（同时解决 TMol 准备悖论，并在 TMol 面板提供“一键生成标准蛋白清洗副本”）；
     - `create <name>, <selection>` / `extract <name>, <selection>`；
     - `save <filename>, <selection>`（导出叠合/加氢/清洗后的 PDB 或 mmCIF）；
     - `get_area <selection>`（基于 Mol\* `AccessibleSurfaceAreaProvider` 输出精确 Å² 与界面 ΔSASA）。
4. **专业级结构叠合**
   - `superpose` 与新增 `align` 支持选区参数（`align mobile and chain A, ref and chain B`）、多链配对，以及 PyMOL 标准 `cycles=5, cutoff=2.0` 迭代去离群值（并报告初始/最终 RMSD 与参与拟合原子数）。
   - 增加结构比对模式（无需序列同源性，支持远缘同源蛋白与核酸骨架 `P`/`C4'`）。
5. **论文级出图与 PML 互操作性**
   - 扩充 `set` 高频出图参数：`transparency` / `cartoon_transparency` / `surface_transparency`、`valence`（显示双键/芳香键）、`sphere_scale`、`label_size`、`depth_cue`、暗色/自定义背景色。
   - `png` 支持 `width, height` 与 **透明背景** 导出；支持导出 3D 网格（glTF/OBJ）用于 Blender/Keynote。
   - 升级 `.pml` 导入器：补齐 `h_add`/`color_deep`/`set_object_color` 白名单，对不支持的装饰性 `set` 提供“跳过并告警（best-effort）”模式，大幅提高现实世界 `.pml` 脚本的可用率。
6. **进阶科学能力（按需规划）**
   - 复用 Mol\* 原生体积数据渲染加载 **电子密度图（CCP4/MRC/MTZ via RCSB Volume Server）** 与等值面裁剪。
   - `h_add` 升级：增加旋转角碰撞检测与氢键网络优化，支持 pH/组氨酸互变异构选择。

---

### 阶段 P3：持久化、个人版 TMol 加固与体验打磨（2–3 周）

**目标**：完善本地/个人生产使用体验，保证数据不丢失、单机 TMol 稳定可靠。

1. **持久化与离线恢复**
   - 引入 **IndexedDB 自动保存**（节流写入最新项目快照，崩溃/刷新后提示恢复）。
   - 项目文件升级为 Schema v2：采用 **gzip 压缩容器（或 `.molstudio.zip`）** + 增量 Scene 存储（避免每个 Scene 重复拷贝全原子表）+ 版本迁移管线（v1 → v2）。
2. **个人版 `services/tmol` 稳定性与易用性加固**
   - **解除 4 MB stdout 截断**：修复 [`pool.py:83`](file:///home/antigravity/2333sky/MolStudio/services/tmol/pool.py#L83) 的 4 MB 行缓冲上限（改为长度前缀帧或临时文件交换大结果），避免批量作业崩溃。
   - **SQLite 非阻塞与容错**：为 [`storage.py`](file:///home/antigravity/2333sky/MolStudio/services/tmol/storage.py) 开启 `WAL` + `busy_timeout`，将重读写移至线程池；大结果构件落盘存储。
   - **单机/远程个人 GPU 易用性**：增加可选 `TMOL_CORS_ORIGINS` 配置与免认证 `/healthz` 端点；systemd 模板补充 `MemoryMax` 保护；提供一键启动脚本与个人 Docker 镜像（CPU/CUDA）。
3. **工程门禁与体验打磨**
   - CI 接入 ESLint + Prettier、`npm audit` / `pip-audit`、打包体积预算检查与 50k 原子性能基准回归。
   - 补充全局快捷键速查面板（`?`）、内置离线示例结构与 60 秒交互引导、中英文 i18n 支持，以及可选暗色主题/自定义画布背景。

---

## 六、关键量化验收指标（KPI）

| 指标 | 当前状态 | 优化目标（P1–P2 完成后） |
| --- | --- | --- |
| 确定性科学 Bug（P0 5 项） | 5 个未修复 | **0 个**（全部纳入单元/Oracle 回归） |
| 100k 原子结构鼠标悬停帧率 | CPU 逐原子投影 + DOM 回流（严重掉帧） | **≥ 55 FPS**（GPU `identify` O(1) 拾取） |
| 连续着色主题（`bfactor`/`area`）同步耗时 | 生成数百~数千 Overpaint 层 + `JSON.stringify` | **< 30 ms**（自定义 Mol\* `ColorTheme`，100% 保留 PyMOL 配色） |
| 叠合操作耗时（5k 原子） | 文本重写 + 销毁重建 Mol\* 对象 | **< 20 ms**（原位 `TransformStructureConformation`） |
| PyMOL `A` 菜单 `Find` / `Modify` 覆盖率 | 仅 1 个受限 Polar contacts + 无选区修改 | 完整支持极性接触分目标、clashes、around/expand/restrict/complement/remove |
| 核心上帝类单文件行数 | `session.ts` 3,895L / `molstarAdapter.ts` 3,876L | 单模块均 **< 800 行**，React `<StrictMode>` 恢复启用 |
| 个人版 `services/tmol` 稳定性 | 4 MB stdout 截断风险、无 `remove` 清洗流 | 无大批量截断、支持一键清洗蛋白副本与 `/healthz` |

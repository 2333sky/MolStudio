# MolStudio 命令与选择表达式支持矩阵（参数级）

本文件是 `docs/plan-v0.4.md` §7.1 / §17.3 要求的参数级兼容矩阵，数据来源是 `src/commands/registry.ts` 的 `CommandSpec.compatibility`、`src/commands/handlers/**`、`src/selection/**` 与 `src/tools/**`，并与固定版本 PyMOL oracle 逐项对照。

## 约定

- **exact**：该参数组合已在固定版本 PyMOL（`pymol-open-source==3.2.0a0.post5859`，`cmd.get_version()` = `3.2.0a` build `1794565746` commit `3250e7a3029ed734023c2c01890b0ca76f5579f6`）上做过状态级对照，Mol 路径结果逐原子键一致（或数值在 0.01 显示精度内一致）。仅有单元测试不算 exact。
- **approximate**：实现了同一命令/语法，但至少有一个已记录差异（键感知、表现方式、几何、默认命名、或未做 oracle 对照），不会静默声称与 PyMOL 完全一致。
- **extension**：PyMOL 没有的 MolStudio 行为（浏览器文件选择器、命令历史撤销、Help 文本、Pocket/Interactions/Style 等），或有意扩展的容错语法。容错语法单独列出，不计入 PyMOL exact。
- **unsupported**：显式拒绝并报错（`unsupported` 命令注册项、未知命令/参数、选择语法中的 `beyond` 等），不会当成成功执行或 no-op。

命令级摘要表的 Registry tag 与 `CommandSpec.compatibility` 一致；参数级差异在下文逐行列出，取该参数组合自己的标签。测试 `src/tests/unit/support-matrix.test.ts` 校验所有注册命令在本表出现且标签/阶段与注册表一致。

## 命令级摘要

| Command | Phase | Registry tag | PyMOL 主形式 | 说明 |
| --- | --- | --- | --- | --- |
| `fetch` | p0 | approximate | `fetch <pdbId\|url>` | 从 RCSB 或 http(s) URL 下载并新建对象；网络异步、不自动对齐，未做 PyMOL 状态对照 |
| `load` | p0 | extension | `load` / `load <url>` | 浏览器构建没有本地文件系统路径；无参数打开文件选择器，URL 形式下载，均拒绝本地路径 |
| `select` | p0 | exact | `select [name,] <selection>` | PyMOL 选择语法求值与 `select`/命名选择快照经命令级 oracle 对照；容错语法与命名选择动态语义见参数表 |
| `deselect` | p0 | extension | `deselect [selection]` | PyMOL 的 `deselect` 只隐藏 `sele`，MolStudio 清空 `(sele)` 或从其中减去选区 |
| `count_atoms` | p0 | exact | `count_atoms [selection]` | 无参数默认 all（与 PyMOL 一致），输出 atom 数与 residue 数 |
| `show` | p0 | approximate | `show <rep>[, <selection>]` | 表示分配是 mask 并集；未纳入 oracle 的表示/局部 surface 投影有差异。支持的表示：`cartoon` / `sticks` / `spheres` / `surface` / `lines` / `ribbon` / `labels` / `dots` / `mesh`（后四种为 Mol* 近似，见参数表） |
| `hide` | p0 | exact | `hide <rep\|everything>[, <selection>]` | 从 mask 移除表示；`hide everything` 的场景级对照通过 |
| `show_as` | p0 | approximate | `show_as <rep>[, <selection>]` | 替换选中原子的全部表示；与 PyMOL 同义但表示语义/局部 surface 不完全一致 |
| `as` | p0 | approximate | `as <rep>[, <selection>]` | `show_as` 的兼容别名 |
| `color` | p0 | exact | `color <color>[, <selection>]` | 调色板、主题色、自定义颜色与命名颜色经 oracle 对照；包含扩展颜色名 |
| `color_deep` | p0 | exact | `color_deep <color\|theme>[, <selection>]` | 与 PyMOL `color_deep` 同义：先 `unset_deep` 选区内原子级 `<rep>_color`，再按 `color` 上色 |
| `spectrum` | p0 | approximate | `spectrum [expression [, palette [, selection [, minimum [, maximum [, byres ]]]]]]` | PyMOL 双路径对齐（`palette_dict` 离散路径与 `spectrumany` 连续插值）；支持 `count`/`b`/`q`/`resv`/`id`/`index`/`chain`/`resn`/`name`/`elem`/`segi`/`alt`/`ss`/`model`，不支持 `pc`/`fc` 电荷表达式 |
| `set_object_color` | p0 | approximate | `set_object_color <object>, <color\|none\|-1>` | PyMOL 对象级颜色层（CObject::Color）：无原子颜色的原子继承它，原子颜色与 `<rep>_color` 覆盖优先；`none`/`-1`/`default` 清除；浏览器持久化与 PyMOL 不完全一致 |
| `set_color` | p0 | approximate | `set_color <name>, <rgb\|hex\|copy>` | RGB 0..1 元组、`#rrggbb` 与复制已有颜色；浏览器命名/存储与 PyMOL 不完全一致 |
| `zoom` | p0 | approximate | `zoom [selection[, buffer]]` | 相机包围盒由 Mol* 实现，buffer 单位 Å；相机数值未做 PyMOL 像素级对照 |
| `center` | p0 | approximate | `center [selection]` | 相机中心由 Mol* 实现，未做相机数值 oracle |
| `reset` | p0 | approximate | `reset` | 恢复会话初始相机快照；不是 PyMOL 的 `reset` 全状态语义 |
| `bg_color` | p0 | exact | `bg_color <color>` | 单一浅色主题；PyMOL 调色板/hex 取色与 oracle `background` 字段一致，legacy `dark` 映射为 `white` |
| `bg` | p0 | approximate | `bg <color>` | PyMOL `bg` 别名：与 `bg_color` 注册同一个 handler，参数形式与报错完全一致；未单独做 PyMOL oracle 对照 |
| `enable` | p0 | exact | `enable <object\|selection>` | `enable <object>` 对象级对照通过；`enable <selection>` 为扩展参数形式 |
| `disable` | p0 | exact | `disable <object\|selection>` | `disable <object>` 对象级对照通过；`disable <selection>` 为扩展参数形式 |
| `delete` | p0 | approximate | `delete <object\|named selection>` | 对象删除经 oracle 对照；删除命名选择只删定义而非像 PyMOL 那样删除选中原子；`delete all` 删除全部对象与命名选择（连同测量/overlay/结果） |
| `copy` | p0 | approximate | `copy <target>, <source>[, zoom]` | 复制对象（含表示/颜色/`<rep>_color`/对象级颜色/标签），新对象独立且默认可见；测量、结果与命名选择不复制；未做 oracle 对照 |
| `set_name` | p0 | approximate | `set_name <old>, <new>` | 对象重命名对照通过；内部稳定对象 ID 不随 `set_name` 变化（PyMOL 选择路径会变） |
| `label` | p0 | approximate | `label <selection>, <format>` | 白名单格式字段（`resn`/`resi`/`chain`/`name`/`elem`/`object`），禁用任意 Python；未做全格式 oracle |
| `distance` | p0 | exact | `distance [name,] <selection1>, <selection2>` | 独立坐标公式对照 + PyMOL oracle 数值（2 位小数）；无名字时自动命名格式为差异 |
| `angle` | p0 | exact | `angle [name,] <sel1>, <sel2>, <sel3>` | 单原子三选择经 PyMOL oracle 数值对照；多原子选择报错 |
| `dihedral` | p0 | exact | `dihedral [name,] <sel1>, <sel2>, <sel3>, <sel4>` | 单原子四选择经 PyMOL oracle 数值对照；多原子选择报错 |
| `png` | p0 | approximate | `png filename [, width [, height [, dpi [, ray]]]]` | 浏览器 WebGL 视口截图；支持像素宽高（单边保持视口宽高比）与 `in`/`mm`/`cm`+`dpi` 换算，`dpi>0` 写入 PNG `pHYs` 分辨率块；不支持 `ray=1` 光线追踪 |
| `help` | p0 | extension | `help [command]` | MolStudio 帮助文本与兼容等级展示，PyMOL 无同名内置行为 |
| `undo` | p0 | extension | `undo` | MolStudio 命令历史撤销，不是 PyMOL 构象 undo |
| `redo` | p0 | extension | `redo` | MolStudio 命令历史重做，不是 PyMOL 构象 redo |
| `pocket` | extension | extension | `pocket [selection[, cutoff]] [scope=reference-objects / all-objects]` | MolStudio 配体邻域扩展（5 Å heavy-atom/byres）；`scope=reference-objects`（默认）只在参考对象内搜索，`scope=all-objects`（或裸 `all_objects`）回到全部对象并提示共享坐标系；每行记录距离两端的原子（最近参考原子 + 最近环境原子） |
| `interactions` | extension | extension | `interactions [selection[, cutoff]] [engine=native / geometric] [scope=reference-objects / all-objects]` | MolStudio 相互作用扩展：`engine=native` 用 Mol* 原生 NCI 引擎（需视口），`engine=geometric` 用 heavy-atom 几何筛选（无氢原子时警告）；结果标注实际引擎；几何筛选每类都标为 candidate，默认不跨对象配对，`scope=all_objects` 需同时 `engine=geometric` |
| `style` | extension | extension | `style ...` | MolStudio 外观扩展 |
| `lighting` | extension | extension | `lighting [default\|simple\|full\|soft\|gentle\|flat]` | ChimeraX 光照预设扩展（6 个关键字；无参输出当前光照摘要） |
| `h_add` | extension | extension | `h_add [selection][, protonation=<rules>][, n_terminus=<policy>]` | MolStudio 加氢扩展（pH 7 氨基酸模板 + 金属配位启发式 + 可选质子化态覆盖 + `n_terminus=<auto/force-terminal/non-terminal>` N 端策略与 `auto` 歧义告警 + 价键规则）；启发式而非 pKa 求解器，非 PyMOL 同一质子化引擎 |
| `superpose` | extension | extension | `superpose <mobile>, <reference>[, fit=backbone 或 ca]` | MolStudio 刚体叠合扩展（Horn 四元数 + 序列配对）；不是 PyMOL `super`/`align` 等价物 |
| `tmol` | extension | extension | — | MolStudio Rosetta TMol 扩展（score / gradients / repack / minimize / relax / mutate / batch / attach / inspect / capabilities / backend / cancel / undo / redo / show / revisions / color / jobs / compare，连接 MolStudio 原生 `services/tmol` 服务，协议 `molstudio.compute/1`）；无 PyMOL 对应命令，详见 `docs/tmol.md` |
| `set` | p1 | approximate | `set <setting>, <value>[, <selection>]` | 全局白名单 `stick_radius` / `orthoscopic` / `bg_rgb`；原子级 `<rep>_color`（`cartoon_color` / `stick_color` / `sphere_color` / `surface_color` / `line_color` / `ribbon_color` / `label_color` / `dot_color` / `mesh_color`）可带选区，`-1` 表示跟随原子颜色 |
| `unset` | p1 | approximate | `unset <setting>[, <selection>]` | 全局白名单恢复默认值（`stick_radius` 0.25、`orthoscopic` off、`bg_rgb` [1,1,1]）；`unset <rep>_color[, <selection>]` 撤销原子级覆盖，表示重新跟随原子颜色 |
| `clip` | p1 | approximate | `clip off` / `clip near, d` / `clip far, d` / `clip slab, n, f` | 映射到 Mol* 相机裁剪范围；状态级单元/E2E 验证，未做 PyMOL 相机数值 oracle |
| `orient` | p1 | approximate | `orient [selection]` | Mol* 主轴定向 + 取景（默认 all）；仅支持 selection 参数，PyMOL 的 state/animate 显式报错；未做 PyMOL 相机矩阵 oracle |
| `turn` | p1 | approximate | `turn <axis>, <degrees>` | 绕屏幕轴旋转相机（x 右 / y 上 / z 朝向观察者），保持 target 与相机距离；0° 为 no-op；Mol* 相机实现，未做 oracle |
| `move` | p1 | approximate | `move <dx>, <dy>, <dz>` | 相机自身坐标系平移（Å）：+x 右、+y 上、+z 视线方向，target 随 eye 平移；另接受 PyMOL 的 `move <axis>, <distance>` 简写；零偏移为 no-op；未做 oracle |
| `scene` | p1 | approximate | `scene store/recall/rename/delete/list[, names]` | 场景快照含相机/裁剪/光照/样式；与 PyMOL scene 数据模型不同，未做 oracle |
| `view` | p1 | unsupported | — | 未实现，显式报错 |
| `save` | p1 | approximate | `save <filename.pdb\|filename.cif>[, <selection>]` | 浏览器下载所选原子的当前坐标系 PDB（含 CONECT）或 mmCIF（`.cif`/`.mmcif`）文件（含叠合变换与加氢）；PDB 超出 99999 原子序号或 resSeq `[-999, 9999]` 范围时拒绝并提示改用 `.cif` |
| `align` | p1 | approximate | `align <mobile>, <target>[, cycles=5][, cutoff=2.0][, fit=backbone 或 ca]` | BLOSUM62 序列比对 + 迭代 Horn-Kabsch 去离群值刚体叠合 |
| `remove` | p1 | approximate | `remove <selection>` | 从所属对象中删除选中原子（如 `remove solvent`、`remove hetatm`） |
| `create` | p1 | approximate | `create <name>, <selection>` | 将选中原子复制为新的结构对象（复制语义：源对象及其内部共价键保持不变，默认不自动建立“副本 ↔ 源对象”跨对象共价 link；需要时可用 `addInterObjectCovalentLink` 显式登记） |
| `extract` | p1 | approximate | `extract <name>, <selection>` | 将选中原子提取为新对象并从源对象中移除；被切断的显式共价键（不含 `metal-coordination` 配位边）自动记录为运行时跨对象共价 link（`source: 'cut-bond'`，存于 `DomainState.interObjectBonds`，不写入任一对象的 `obj.bonds`） |
| `get_area` | p1 | approximate | `get_area [selection][, solvent 或 molecular]` | Shrake–Rupley 表面积计算（Å²，默认 1.4 Å 探针 SASA，附极性/非极性分解） |
| `clashes` | extension | extension | `clashes [selection][, cutoff=2.2]` | 非键重原子空间冲突检测（排除共价 1–2 / 1–3 对与冲突 altloc；1–2/1–3 按统一共价拓扑图计算：各对象共价 `obj.bonds` + 已记录跨对象共价 link，含跨对象混合路径；绝不按距离猜跨对象共价 link） |

跨对象共价 link 说明（#32）：

- 数据模型：`DomainState.interObjectBonds`（`InterObjectCovalentLink[]`，端点顺序规范化、去重、幂等添加）；仅跨对象边，同对象共价键仍存于各对象 `obj.bonds`。`metal-coordination` 金属配位键既不会由 `extract` 生成共价 link，也不进入 clash 的共价 1–2/1–3 邻接图。
- 显式入口：`addInterObjectCovalentLink(state, link)`（`source: 'explicit'` 或 `'metadata'`）以及 `session.addInterObjectCovalentLink(a, b, options?)` 方法；支持分别独立加载的蛋白与共价抑制剂对象之间显式登记。未新增 CLI 命令名。
- 排除与限制：1–2 = 共价拓扑距离 1 条键，1–3 = 共价拓扑距离 2 条键（跨对象 link 与对象内共价键可混合成 2 跳路径）；1–4（3 跳）及普通非键跨对象接触仍照常报告。若场景有多个对象但没有有效跨对象 link，subtitle 注明已应用的 link 数（0）并在结果 warnings 中明确提示“独立加载对象之间的共价键不会仅凭距离推断”。跨对象 altloc/同名残基排除保持原有行为（仅同对象内排除）。
- 生命周期：`cloneDomain` 深拷贝（undo/redo 与命令事务自动保留）；`removeObject` 及 `remove`/部分移除后会 prune 失效 link；与 `obj.bonds` 一致属于运行时拓扑，**不写入 v1 project 文件**（重开 project 时从各对象 `sourceText` 重解析 `obj.bonds`，`extract`/显式建立的跨对象 link 不持久化）。Scene 快照只保存相机/样式，不影响该拓扑。

## 选择表达式矩阵

PyMOL oracle：`tests/oracle/selection_oracle.py` → `tests/oracle/selection-oracle.json`，固定 PyMOL 版本见上。共 **125 条查询**，覆盖 `1hsg`（56）、`1ubq`（22）、`4hhb`（26）、`altins`（11）、`dist3`（8）、`multimodel`（2）。对照路径：

- headless：`src/tests/unit/selection.test.ts`（纯 PDB fallback，逐查询比较 `count` 与 `key_sha256`）
- 生产路径：`src/tests/unit/selection-molstar-oracle.test.ts`（真实 Mol* `parseTrajectory` + 生产 `extractRawAtoms`，逐查询比较完整排序原子键集合与 Jaccard=1，非空查询 0 missing/0 extra）
- 命令级状态对照：`tests/oracle/command_oracle.py` → `tests/oracle/command-oracle.json`，32 个场景 / 120 条命令，`src/tests/unit/command-oracle.test.ts` 全部通过（32/32 场景，共 33 条用例）

| 语法 / 关键字 | 参数形式 | 标签 | 证据 | 已知差异 / 备注 |
| --- | --- | --- | --- | --- |
| `all` | `all` | exact | 全 6 个 fixture 查询（含 multimodel） | — |
| `polymer` / `organic` / `solvent` | 单独使用或与其他条件布尔组合 | exact | 1hsg/1ubq/4hhb/multimodel 查询 | 分类基于 PDB/MMCIF 记录与拓扑 |
| `protein` | 单独使用或与其他条件布尔组合 | approximate | 单元测试（合成蛋白+核酸 fixture，真子集断言） | CA 启发式：polymer 残基含 `CA` 原子视为蛋白残基；oracle fixture 无核酸结构，未做 PyMOL 状态对照，故不标 exact |
| `chain` / `segi` / `alt` / `ss` | `chain A`、`segi A`、`alt A`、`alt ""`、`ss H` 等 | exact | 1hsg/1ubq/4hhb/altins 查询 | 值大小写敏感；`alt ""`/`ss ""` 为无值 |
| `resi` | 单值、插入码 `resi 2A`、区间 `resi 10-20`（支持负数如 `resi -5-10`） | exact | 1hsg/altins/4hhb/1ubq 查询 | 插入码严格匹配；`resi 2` 不命中 `2A`；负数区间为解析器修复（单元测试覆盖），未单独 oracle 对照 |
| `resn` / `name` / `elem` | 单值、`+` 列表、空格分隔列表 | exact | 1hsg/1ubq/4hhb 查询（`name CA+CB`、`resn HOH` 等） | 值大小写敏感；`name CA name CB` 隐式 OR |
| `id` | `id 2`、`id 1-10` | exact | 1hsg/1ubq/altins 查询 | 使用原始原子 ID |
| `b` / `q` 比较 | `b > 15`、`b >= 15`、`b < 15`、`b <= 15`、`b = 15`、`q = 1`、`q > 1`、`q >= 1`、`q < 1`、`q <= 1` | exact | 1hsg 全部 10 种形式查询；其余 fixture 覆盖 `b > 15`、`q = 1` | — |
| `object` / `model` / `obj` | `object <id>` | exact | 命名对象引用/通配路径查询；单元测试覆盖 | 对象 ID 大小写不敏感；对象名来自真实加载 ID |
| 布尔与优先级 | `and` / `or` / `not`、隐式 OR、括号 | exact | 1hsg/1ubq/4hhb 查询 + 单元测试 | 与 PyMOL 优先级一致（`not` > `and` > `or`，隐式 OR） |
| `byres` / `bychain` / `byobject` | 带括号或弱绑定前缀 | exact | 1hsg/1ubq/4hhb/altins 查询 | 弱绑定语义与 PyMOL 一致，单元测试对照显式括号 |
| `around` / `expand` | `<sel> around <Å>`、`<sel> expand <Å>` | exact | 1hsg/1ubq/4hhb/dist3 查询 | 距离单位 Å；包含语义由 oracle 键集合确认 |
| `within ... of ...` | `<sel> within <Å> of <sel>` | exact | 1hsg/1ubq/4hhb/dist3 查询 | 需要 `of`；缺少 `of` 报 `Expected 'of'` |
| `near_to ... of ...` | `<sel> near_to <Å> of <sel>` | extension | 1hsg/dist3 查询（tolerant 对照） | 容错别名，按 PyMOL oracle 计数核对但按约定**不标 exact** |
| 独立 `within` | `within 5 of (...)`（省略左侧选区） | extension | 单元测试 | 容错语法：省略左侧等价于 `all within ...`；**不标 exact**，不是 PyMOL 语法 |
| `neighbor` / `bound_to` | `neighbor <sel>`、`bound_to <sel>` | approximate | 1hsg/1ubq/4hhb oracle 计数；Mol* 路径键集合；fallback 单元测试 | 依赖解析到的键图，不额外推断金属配位；**4HHB HEM FE–N 为已知差异/oracle 负样本**：PyMOL 返回 20 个配位 N（4 heme FE × 4 porphyrin N + proximal HIS NE2）；纯 headless PDB fallback 无金属配位推断，返回 0（`selection.test.ts` 的 `KNOWN_DIVERGENCES` 固定 20 vs 0）；真实 Mol* 路径当前从 Mol* 键图得到 20 并逐键匹配，但依赖 Mol* 的键感知，不作 exact 声明 |
| 5 段斜杠路径 | `/obj//chain/resi/name`（PyMOL 全式，支持 `*` 通配） | exact | 1hsg/altins 查询（`/1hsg//A/10/CA`、`/1hsg//A/10`、`/*/*/*/*`） | 空字段语义与 PyMOL 一致 |
| 4 段斜杠路径 | `/obj/chain/resi/name` | extension | 单元测试（`/1hsg/A/10/CA`、`/altins/A/2A/CA`） | 已确认保留的简写扩展，补全省略的空段；**不标 exact**；2–3 段报 `Slash path needs 4 fields` |
| 命名选择 | `(sele)`、用户命名选择、嵌套引用、`select` 同名 | approximate | 命令级 oracle 快照对照（`select`/`select named`/`select-named-and-use`/`select-sele-name`） | 名称解析大小写不敏感；成员是创建时冻结的快照（plan §6），PyMOL 命名选择会随结构变化动态重算，故整体标 approximate |
| 容错别名 | `near_to`、弱绑定 `byres`/`bychain`/`byobject`、隐式 OR、值列表 `+` | extension（仅非 PyMOL 语法部分） | 见上逐行 | `byres`/`bychain`/`byobject` 弱绑定和隐式 OR/`+` 列表已在 PyMOL 对照中验证的部分按 exact 行计；`near_to` 与独立 `within` 单独 extension |
| `beyond` | `beyond ...` | unsupported | 单元测试断言 `Unsupported selection token 'beyond'` | 显式报错，不静默当成其他算子 |
| 其他未实现 token | `bymolecule`、`byring`、`gap`、`index`、`p.prop`、`p.stick`、`%foo`、`polymer.protein`、`polymer.nucleic` 等 | unsupported | 单元测试逐 token 报 `Unsupported selection token '<tok>' at position N.` | 语法位置明确报错 |

## 命令参数级矩阵

| 命令 | 参数形式 | 标签 | 证据 | 已知差异 / 说明 |
| --- | --- | --- | --- | --- |
| `fetch` | `fetch <4-char PDB ID>` | approximate | 单元测试/系统处理 | 联网异步，不自动对齐；对象名取小写 ID |
| `fetch` | `fetch <http(s) URL>` | extension | 系统处理 | 浏览器下载扩展；返回内容按格式探测，HTML 拒绝 |
| `load` | `load`（无参数） | extension | 单元测试 | 打开浏览器文件选择器，PyMOL 无此交互 |
| `load` | `load <http(s) URL>` | extension | 单元测试 | 下载并解析；本地路径显式拒绝 |
| `load` | `load <本地路径>` | unsupported | 错误路径测试 | 浏览器无法读本地路径，报错提示改用文件选择器或 URL |
| `select` | `select <selection>` | exact | command-oracle `select-current`；selection oracle 125 查询 | 设置 `(sele)` 为选中原子 |
| `select` | `select <name>, <selection>` | exact（快照）/ approximate（动态） | command-oracle `select-named`、`select-named-and-use`；单元测试 | 创建时成员与 oracle 一致；名称冻结为快照（plan §6），后续结构变化不动态重算 |
| `select` | `select sele, ...` | exact | command-oracle `select-sele-name` | 重建 `(sele)` |
| `select` | 4 段简写 / 独立 `within` / `near_to` | extension | selection oracle tolerant 查询 + 单元测试 | 见选择矩阵，不计 exact |
| `deselect` | `deselect` / `deselect all` | extension | 单元测试 | 清空 `(sele)`；PyMOL 只隐藏选择、保留成员 |
| `deselect` | `deselect <selection>` | extension | 单元测试 | 从当前选区减去；PyMOL 无此参数语义 |
| `count_atoms` | `count_atoms` | exact | command-oracle `count-atoms-all` | 默认 all（修正前默认选区，已对齐 PyMOL） |
| `count_atoms` | `count_atoms <selection>` | exact | command-oracle `count-atoms-selection` | 输出原子数与残基数 |
| `show` | `show <rep>` | approximate | command-oracle `show-sticks-default` | 无可选表示 subset 细节；Surface 为局部投影 |
| `show` | `show <rep>, <selection>` | approximate | command-oracle `show-sticks-chainA`、`show-cartoon-all` | 表示写入 mask，不改变其他表示 |
| `show` | `show sticks[, selection]` 键几何与球体 | approximate | 单元测试（adapter `rebuildKind` Mol* 参数断言） | `ball-and-stick` 的 `visuals` 限定为 `intra-bond` / `inter-bond`（不画球，对齐 PyMOL `stick_ball=false`，`layer1/SettingInfo.h:365`），uniform sizeTheme 圆柱半径等于 `stick_radius` Å（默认 `0.25`）；多键子棒偏移与芳香键表现仍为 Mol* 近似 |
| `hide` | `hide <rep>[, <selection>]` | exact | command-oracle `hide-sticks-chainA` | 从 mask 移除指定表示 |
| `hide` | `hide everything[, <selection>]` | exact | command-oracle `hide-everything` | 场景级对照通过 |
| `show_as` | `show_as <rep>[, <selection>]` | approximate | command-oracle `show-as-lines-chainA` | 替换所有其他表示 |
| `as` | `as <rep>[, <selection>]` | approximate | command-oracle `as-lines-chainA` | `show_as` 别名 |
| `show` / `show_as` / `as` | `<ribbon / labels / dots / mesh>[, <selection>]` | approximate | 单元测试 `src/tests/unit/pymol-reps.test.ts`（show/hide/mask/持久化） | 均为 Mol* 近似：`ribbon` → Mol* `backbone`（`polymer-backbone-cylinder` 视觉，无 PyMOL 平滑样条带/箭头）；`labels` → 原生 annotation 文本层（Mol* `label` 表示无法逐原子自定义文本，`label` 命令即 PyMOL 的 `show labels`）；`dots` → Mol* `point`（每原子一个点，非 PyMOL 点面密度）；`mesh` → `molecular-surface` 的 `molecular-surface-wireframe` 视觉（线框，非 PyMOL 网格细分）。未做 PyMOL oracle 对照 |
| `color` | `color <palette>` | exact | command-oracle `color-red-all` | 默认选区 target 行为与 oracle 一致 |
| `color` | `color <palette>, <selection>` | exact | command-oracle `color-chainA-ca-yellow`、`color-resn-salmon` | 支持 PyMOL 调色板与主题色名 |
| `color` | `color <custom name>, <selection>` | exact | command-oracle `color-set-color`（配 `set_color`） | — |
| `color` | `color #rrggbb, <selection>` / 扩展颜色名 | extension | 单元测试 + 常量表 | PyMOL 的 hex 语法/扩展颜色名并非完全同名同义 |
| `color` | `color area_molecular` / `color area_solvent[, <selection>]` | approximate | 单元测试 `src/tests/unit/pymol-spectrum-area.test.ts` | PyMOL 菜单 `spectrum → area (molecular)` / `area (solvent)`（`util.color_by_area`）的等价主题：按 Shrake–Rupley 可及面积在 `spectrum b, rainbow` 色带上着色，探针半径 0（molecular）/1.4 Å（solvent），遮挡原子取目标对象全部非溶剂原子；纯溶剂选区报错、含溶剂时跳过并告警。未做 PyMOL oracle 数值对照 |
| `color_deep` | `color_deep <color 或 theme>, <selection>` | exact | 单元测试（覆盖保留 → `color_deep` 清除） | 先对选区做 PyMOL `unset_deep` 等价的原子级 `<rep>_color` 清除，再执行 `color`；未选中的原子保留覆盖 |
| `spectrum` | 离散路径（expression 去 `_` 后为纯字母且 palette 命中 `palette_dict` 键或唯一缩写） | approximate | 单元测试（60 个调色板表、shortcut 解析、分桶 clamp、min/max 自动规则、枚举首见编号） | 对齐 `viewing.py:2065-2151`、`Executive.cpp:4795-4985` 与 `ObjectMolecule.cpp:9735-9780`（`OMOP_Spectrum`）：`count` 取 1..N，数值/字符串枚举映射，颜色 clamp 到 `[0, nColor-2]`，任一 min/max 省略或 `max<min` 自动取数据范围且 `range=0` 置 1；未跑真实 PyMOL 命令 oracle，float RGB 量化为 8 位 hex（最大误差 1/255），忽略 `interpolation` 与 PyMOL C 路径一致 |
| `spectrum` | 连续路径 `spectrumany`（expression 非纯字母或 palette 未命中 `palette_dict`） | approximate | 单元测试（空格色表、rgb/hls/hsv 插值、`sorted(set)` 字符串枚举、`val_range=0` 第一色、min/max 独立默认） | 对齐 `viewing.py:1978-2063`：颜色列表至少 2 色且均须为已知色，支持 `rgb`/`hls`/`hsv` 插值与 Python `int(0xFF*v)` 截断；字符串属性按 `sorted(set(...))` 字典序映射索引（区别于离散路径首见顺序）；`minimum`/`maximum` 各自独立默认且不做 `max<min` 交换；`byres` 在此路径忽略与 PyMOL 一致；`expression` 仅支持列出的属性名与 `count`，不支持 PyMOL `iterate` 的任意 Python 算术表达式；未跑 PyMOL 命令 oracle |
| `spectrum` | `byres` 与写色层行为 | approximate | 单元测试（同残基未选中原子扩展、跨对象 `idx` 连续与每对象 `ai0` 重置、不清 `<rep>_color`） | `byres` 仅离散路径生效，以种子原子向前后扩展染色同对象同残基所有原子（含未选中原子），每对象重置上一个残基引用、选中计数 `idx` 跨对象连续（对齐 `OMOP_Spectrum`）；残基同一性以 `chain + resi`（含插入码）近似 `AtomInfoSameResidue`；只写原子颜色层并后插入保证 overpaint 最新优先 |
| `spectrum` | `pc` / `partial_charge` / `fc` / `formal_charge` 表达式，或未知表达式 / 少于 2 色 / 未知颜色 / 非法 `interpolation` | unsupported | 单元测试（显式报错，状态不变） | MolStudio `AtomRecord` 不携带 partial charge / formal charge 字段，`pc`/`fc` 显式抛错（绝不静默染 0）；未知表达式、未知颜色、色数 <2 与非法插值方式同样显式报错且不改动任何颜色 |
| `set_color` | `set_color <name>, [r,g,b]` | exact | command-oracle `color-set-color` | RGB 分量 0..1，按 8-bit 取整；与随后 `color <name>` 的状态快照一起对照 |
| `set_color` | `set_color <name>, #rrggbb` | extension | 单元测试 | PyMOL 不接受的简写扩展 |
| `set_color` | `set_color <name>, <existing name>` | approximate | 单元测试 | 复制已有颜色 |
| `zoom` | `zoom [selection[, buffer]]` | approximate | 单元测试/浏览器验证 | Mol* 相机包围盒；未做 PyMOL 相机矩阵数值对照 |
| `center` | `center [selection]` | approximate | 单元测试/浏览器验证 | 只改相机中心，不改缩放 |
| `reset` | `reset` | approximate | 单元测试 | 恢复初始相机快照，不是 PyMOL 全状态 reset |
| `bg_color` | `bg_color <color>` | exact | command-oracle `bg-color-teal`、`bg-color-red` | 调色板/hex 取色一致 |
| `bg_color` | `bg_color dark`（legacy） | extension | 单元测试 | 映射为 `white`（单一浅色主题兼容旧项目/脚本） |
| `bg_color` | `bg_color white`（已是白色） | exact/no-op | 单元测试 | 对齐 PyMOL no-op 结果 |
| `bg` | `bg <color>` | approximate | 单元测试（与 `bg_color` 逐条对照） | PyMOL `bg` 别名：同一个 handler，white / legacy `dark` / 调色板 / `#rrggbb` 与 no-op 行为一致；参数个数与未知颜色的报错文本沿用 `bg_color`；未单独做 oracle 对照 |
| `enable` | `enable <object>` | exact | command-oracle `enable-object` | 对象级可见性 |
| `enable` | `enable <selection>` | extension | 单元测试 | 按选区启用对应对象 |
| `disable` | `disable <object>` | exact | command-oracle `disable-object` | 对象级 |
| `disable` | `disable <selection>` | extension | 单元测试 | 按选区禁用对应对象 |
| `delete` | `delete <object>` | approximate | command-oracle `delete-object` | 对象删除状态对照通过；同时清理掩码、颜色、标签、测量与依赖结果（PyMOL 部分对象自动清理但表达不同） |
| `delete` | `delete <named selection>` | approximate | 单元测试 | 只删除命名选择定义，不删除其原子；PyMOL `delete <selection>` 会删除选中原子 |
| `delete` | `delete all` | approximate | 单元测试 | 删除全部对象、命名选择、测量、overlay 与结果并清空 `(sele)`；设置（光照/裁剪/相机模式/stick 半径）、自定义颜色与已存场景保留；空会话为 no-op；一次 undo 恢复整份状态 |
| `copy` | `copy <target>, <source>` | approximate | 单元测试 | 新对象拥有独立 id/名称与独立的表示/颜色/`<rep>_color`/对象级颜色/标签副本，后续命令互不影响；新对象默认可见；测量、结果与命名选择不复制；同名对象与未知源对象显式报错 |
| `copy` | `copy <target>, <source>, <zoom>` | approximate | 单元测试 | 尾随 zoom 标志（0/1，另接受 on/off/true/false/yes/no）为 1 时对新对象执行 zoom（无 viewer 时为空操作）；其他取值显式报错 |
| `set_name` | `set_name <object>, <new>` | approximate | command-oracle `set-name-object` | 显示名改变，稳定 object ID 不变；PyMOL 选择路径按新名 |
| `set_name` | `set_name <selection>, <new>` | extension | 单元测试 | 命名选择重命名扩展 |
| `label` | `label <selection>, <format>` | approximate | 单元测试（含清空） | 白名单字段 `resn`/`resi`/`chain`/`name`/`elem`/`object`、模板 `%field` 与字面量；不使用 Python eval；PyMOL 完整格式语法不支持；写入标签同时把原子加入 `labels` 表示 mask（等价 PyMOL `show labels`），`hide labels` 隐藏文本但保留标签内容 |
| `distance` | `distance <sel1>, <sel2>` | approximate | 单元测试 | 自动命名 `distance <n>`，PyMOL 为 `dist01` 全局计数；多原子选区取最近一对并给 warning（PyMOL `distance` 通常要求单原子） |
| `distance` | `distance <name>, <sel1>, <sel2>` | exact | command-oracle `distance-single`、`distance-multi`；独立坐标公式单元测试 | 数值四舍五入 2 位；多原子距离 oracle 使用 PyMOL 坐标最近对公式 |
| `angle` | `angle <sel1>, <sel2>, <sel3>` | approximate | 单元测试 | 自动命名格式差异（`angle <n>` vs `angle02`）；多原子选区显式报错 |
| `angle` | `angle <name>, <sel1>, <sel2>, <sel3>` | exact | command-oracle `angle-single`；独立坐标公式单元测试 | 每选区必须恰好 1 个原子，否则报错 |
| `dihedral` | `dihedral <sel1>, <sel2>, <sel3>, <sel4>` | approximate | 单元测试 | 自动命名格式差异 |
| `dihedral` | `dihedral <name>, <sel1>, <sel2>, <sel3>, <sel4>` | exact | command-oracle `dihedral-single`；独立坐标公式单元测试 | 每选区必须恰好 1 个原子，否则报错 |
| `png` | `png [filename [, width [, height [, dpi [, ray]]]]]` | approximate | 单元测试（参数解析、宽高比推导、pHYs CRC32、adapter custom resolution 恢复）与 E2E 2× 实拍 | 浏览器 WebGL 视口 PNG（非 PyMOL 光线追踪）；像素宽高省略或为 0 表示当前视口尺寸，仅给单边按视口宽高比推导另一边；文件名非 `.png` 结尾自动追加 `.png`；像素上限 16384 |
| `png` | `width` / `height` 带 in、mm、cm 单位并给 `dpi` | approximate | 单元测试（`_unit2px` 公式与报错边界） | 按 PyMOL `exporting.py` `_unit2px` 公式 `int(value*dpi/upi + 0.5)`（in=1、mm=25.4、cm=2.54）换算；有物理单位但 `dpi < 1` 显式报错；`dpi > 0` 时按 `round(dpi/0.0254)` 像素/米写入或替换 PNG `pHYs` chunk（含 CRC32） |
| `png` | `ray` 非 0 / `prior` 非 0 / `format` 非 png / 非法单位或超上限尺寸 | unsupported | 单元测试（显式错误） | 显式报错说明 WebGL 渲染器不支持光线追踪、历史帧复用、非 PNG 格式或尺寸越界；绝不静默忽略参数 |
| `help` | `help [command]` | extension | 单元测试/E2E | MolStudio 帮助，含兼容标签 |
| `undo` / `redo` | `undo` / `redo` | extension | 单元测试 | MolStudio 命令历史，与 PyMOL 构象历史不同；Atomic 脚本内显式拒绝（整批回滚），单命令与非原子脚本可用 |
| `pocket` | `pocket [selection[, cutoff]] [scope=reference-objects / all-objects]` | extension | 单元测试/E2E/验证记录 | 重原子邻域几何；默认参考对象内，`all_objects` 回到全部对象；每行记录距离两端原子；详见 `docs/verification.md` |
| `interactions` | `interactions [selection[, cutoff]] [engine=native / geometric] [scope=reference-objects / all-objects]` | extension | 单元测试/E2E/验证记录 | 两种引擎（`native` / `geometric`）分别标注；几何筛选每类标为 candidate、无氢时警告、默认不跨对象；原生记录请求 cutoff 与各 provider 阈值，空数组是零命中结果 |
| `style` | `style <property>, <value>` | extension | 单元测试 | MolStudio 外观，legacy `dark`→`white`；`style lighting, flat` 映射 ChimeraX Flat（`lighting default/simple/full/soft/gentle/flat`），legacy flat 仅经 Legacy UI `Flat (legacy)` |
| `lighting` | `lighting [default/simple/full/soft/gentle/flat]` | extension | 单元测试/E2E/视觉基线（[lighting-visual-baselines.md](graphics/lighting-visual-baselines.md)） | ChimeraX `lighting` 命令子集：6 个官方关键字；其他参数报错 |
| `h_add` | `h_add [selection][, protonation=<rules>][, n_terminus=<policy>]` | extension | 单元测试（模板计数/几何/命名、金属配位 HIS/CYS、HID/HIE/HIP 与 ASP/GLU/CYS/LYS 覆盖、N 端 auto/force-terminal/non-terminal 策略与截断片段 fixture、形式电荷写回、report、PDB/mmCIF 源追加、undo、noop、选区过滤） | 默认 20 种标准氨基酸 pH 7 启发式模板 + 金属配位感知（His 避开配位 N 选 HID/HIE，Cys 配位默认 thiolate 0 H）+ 水 2 H + 配体价键规则；`protonation=<selector>:<state>[;...]` 覆盖可滴定残基并重建这些残基的 H 与形式电荷；`n_terminus`（`<policy>` 为 `auto` / `force-terminal` / `non-terminal`）配置 N 端归属，`auto` 在非 1 编号首残基边界发歧义 warning，`nTerminusReport` 记录逐 N 决策；结果带 `protonationReport`；无覆盖的默认追加路径已饱和时 noop（warning 与 `nTerminusReport` 仍返回） |
| `set` | `set stick_radius, <0.02..3>` | approximate | 单元测试（默认值、set/unset、Mol* uniform sizeTheme 参数断言） | 全局 stick 键圆柱半径（Å），默认 `0.25 Å`（PyMOL `layer1/SettingInfo.h:105` `0.25F`）；`sticks` 表示用 `uniform` sizeTheme + `sizeFactor=1` + `sizeAspectRatio=1` 使圆柱半径精确等于该值，且 `visuals` 仅 `intra-bond`/`inter-bond` 无球体（对齐 PyMOL `stick_ball=false`，`layer1/SettingInfo.h:365`）；非 PyMOL 全局 setting 栈，多键/芳香键子棒偏移与 PyMOL 仍有细节差异 |
| `set` | `set orthoscopic, on 或 off` | approximate | 单元测试 | 映射到 Mol* 透视/正交相机模式；不是 PyMOL `orthoscopic` 数值等价 |
| `set` | `set bg_rgb, [r, g, b]` | approximate | 单元测试 | 每分量 0..1，转 hex 写入浅色主题背景；不改变主题明暗 |
| `set` | `set <rep>_color, <color>, <selection>` | approximate | 单元测试（覆盖/清除/`-1`/未知颜色/空选区） | 原子级 PyMOL 表示颜色覆盖：该表示在这些原子上忽略原子颜色；cartoon 取残基 trace 原子的覆盖，与 PyMOL `cartoon_color` 语义一致 |
| `set` | `set ribbon_color / label_color / dot_color / mesh_color, <color 或 -1>[, <selection>]` | approximate | 单元测试 `src/tests/unit/pymol-reps.test.ts` | PyMOL 存在的四种表示颜色设置（`label_color`/`mesh_color`/`dot_color`/`ribbon_color`）；`label_color` 作用于标签文本颜色，未覆盖时保持默认墨色 `#1f2937`；其余三种走同一原子级覆盖通道 |
| `set` | 未知 setting / 全局 setting 带选区 | unsupported | 单元测试 | 显式报错，列出白名单；不静默忽略 |
| `unset` | `unset <setting>`（stick_radius / orthoscopic / bg_rgb） | approximate | 单元测试 | 恢复默认值（`stick_radius` 0.25 Å、`orthoscopic` off、`bg_rgb` [1,1,1]）并记为一次可撤销变更 |
| `unset` | `unset <rep>_color[, <selection>]` | approximate | 单元测试 | 撤销原子级覆盖，表示重新跟随原子颜色 |
| `clip` | `clip off`、`clip near, d`（0.1–500）、`clip far, d`（0–1000） | approximate | 单元测试 + E2E 相机状态 | `clip off` 恢复完整裁剪；距离越界显式报错 |
| `clip` | `clip slab, near, far`（near ≥ 0.1，far ≥ near，far ≤ 1000） | approximate | 单元测试 + E2E 相机状态 | 近/远平面同时生效；与 PyMOL `clip slab` 参数顺序一致但相机实现不同；Side View 6 键平面语义、`near > far`/`near == far`/负值边界与 rAF 批量提交详见 [Side View two-plane clipping](graphics/side-view-clipping.md) |
| `scene` | `scene store, name` / `scene recall, name` | approximate | 单元测试（含挂载 viewer 相机恢复） | 保存/恢复相机、裁剪、光照、stick 半径、对象可见性/表示/颜色/标签；重复名与未知名报错 |
| `scene` | `scene rename, old, new` / `scene delete, name` / `scene list` | approximate | 单元测试 | 重命名保持稳定 scene id；删除与列出为 MolStudio 扩展行为 |
| `scene` | `scene` 其他动作/参数 | unsupported | 单元测试 | 显式报错 `Usage:` |
| `superpose` | `superpose mobile, reference[, fit=backbone 或 ca]` | extension | 单元测试（已知刚体变换恢复、undo/redo、restore、provenance）+ 真实浏览器 E2E | 序列配对自动选择链对，并列同分歧义以 warning 提示改用显式原子对（仍确定性取首个）；不足 3 对报错；显式原子对仅面板/API；源必须为 PDB/mmCIF 且坐标行与已加载原子逐行身份对账（chain/resi/resn/name/altloc 多集合），多模型/不可改写源及携带此类元数据的旧项目在提交前显式拒绝（旧项目通过 `Open project` 提示错误，原项目不变） |
| `orient` | `orient [selection]` | approximate | 单元测试 | 选区主轴对齐屏幕轴并取景；空选区显式报错；无 viewer 时为空操作（与 `zoom`/`center` 一致）；state/animate 参数显式报 `Usage: orient [selection]` |
| `turn` | `turn <axis>, <degrees>` | approximate | 单元测试 | 轴仅接受 x/y/z，角度必须是有限数；0° 为 no-op；非 x/y/z 轴与非数字角度显式报错 |
| `move` | `move <dx>, <dy>, <dz>` | approximate | 单元测试 | 三个分量均为有限数；全零为 no-op；非数字分量显式报错 |
| `move` | `move <axis>, <distance>` | approximate | 单元测试 | PyMOL 原生简写：轴 x/y/z 加距离映射为对应分量；第一个参数不是轴时显式报错 |
| `view` / `save` / `align` | 任意参数 | unsupported | 单元测试 | 显式报错「not available in this build」；不写入 Script |
| `tmol` | `tmol <verb> [object, key=value ...]`（verb：score / gradients / repack / minimize / relax / mutate / attach / inspect / capabilities / backend / cancel / undo / redo / show / revisions / color） | extension | 单元测试（注入 fake fetch，无网络）+ 原生服务回归（`services/tmol`，含固定参考结果） | 需要 MolStudio 原生服务（`services/tmol`）；后端声明的协议不是 `molstudio.compute/1` 时显式拒绝提交；未配置后端时每个动词显式报「no backend configured」且不改动场景；编辑类结果仅在服务端判定 `writeback.safe` 且产物 SHA-256 校验通过后才替换显示结构；PDB 与 mmCIF 原样发送（保留 auth/label 与插入码）；上限 10,000 原子、1,024 残基、单模型 ASU；携带 Superpose 拟合的对象拒绝任务 |
| 未知命令 | 任意 | unsupported | parser/命令测试 | 报 `Unknown command`，不提交状态、不写 Script |
| 参数数量/类型错误 | 任意命令的非法参数 | unsupported（错误路径） | 单元测试 | 显式 `Usage:` / 类型错误信息，不静默修正 |

### `h_add` 质子化 / 互变异构微观态模型（#27，#24）

**科学边界（必读）**：默认 pH 7 侧链模板与金属配位启发式都是**化学启发式（chemical heuristic），不是 pKa 求解器**，也不求解局部静电、氢键网络、溶剂化或氧化还原平衡，**不保证给出蛋白环境中真实/生物学上占主导的微观态**。外部 pKa/质子化工具给出的建议同样作为带溯源信息的模型假设记录，而不是 ground truth。

- **三层解耦**（`src/tools/protonation.ts` + `src/tools/hydrogens.ts`）：
  1. 配位感知 `perceiveCoordination(atoms, bonds)`：识别显式 `kind: 'metal-coordination'` 键（任意距离，`source: 'typed-bond'`）与几何证据（N/O/S 供体距金属 1.5–3.0 Å，`source: 'geometry-heuristic'`）；配位键在共价键/价态计算中被排除（`entry.kind === 'metal-coordination'` 或金属元素邻居不计入共价重原子邻居）。
  2. 微观态判定 `assignProtonationStates(atoms, bonds, options?)`：纯函数，输出 `ProtonationDecision[]`（`stateId`、`perAtomTargets`（目标总 H 数）、`perAtomValences`、`perAtomFormalCharges`、`formalCharge` 净形式电荷期望、`source`、`assumptions`、`warnings`、可选 `ambiguous` / `unsupportedReason`）。优先级：`user-override` > `external-provider` > `coordination-heuristic`（`coordinationPolicy: 'auto'` 默认）> `default-template`。
  3. 3D 放置 `computeHydrogens(..., { protonation })`：只消费 Layer 2 的 `perAtomTargets` 与几何模板放置 H（O–H 约 0.97 Å、N–H 约 1.01 Å），不自行重新决定互变异构。纯 `computeHydrogens` 保持 append-only（不删除已有 H）；命令层 `h_add` 在用户覆盖残基上先定点剥离旧 H/D、写回形式电荷、再追加新 H。
- **默认配位启发式（`coordinationPolicy: 'auto'`，可用 `coordination=off` 关闭）**：
  - HIS 仅 NE2 配位金属 → `HID`（ND1 加 `HD1`、NE2 为 0 H）；仅 ND1 配位 → `HIE`（NE2 加 `HE2`、ND1 为 0 H）；ND1 与 NE2 同时配位 → 保守双 0 H，标记 `ambiguous: true` 与 `unsupportedReason` 并发出 warning。
  - CYS 的 SG 配位金属 → 默认按 `thiolate`（0 H）处理并给出 thiolate 假设 warning；期望 SG 形式电荷 -1 记录在 `protonationReport`，同时明确提示中性 Cys–SH 金属配体也存在，可用 `thiol` 覆盖。
  - 非配位 His/Cys 保持默认模板（HIE / thiol），金属本身不加 H，水分子保持 104.5° / 0.97 Å 并避开附近金属。
- **命令语法**：`h_add [selection][, protonation=<rules>][, n_terminus=<policy>]`（另支持可选 `coordination=off`；`n_terminus` 与 `protonation` 可按任意顺序组合，也支持省略 selection 直接写 `h_add n_terminus=non-terminal`）。
  - `<rules>` 为分号分隔的 `<selector>:<state>`（例：`h_add chain A, protonation=chain A and resi 94:HID; resi 96:HIE`）。`<selector>` 支持选择表达式、`chain|resi` 键或纯残基号；简写 `protonation=HIE` 作用于选区内所有匹配残基。
  - 支持残基与状态名（`stateId` 与别名）：
    - HIS：`HID` / `HIE` / `HIP`（净电荷分别为 0 / 0 / +1；HIP 的 +1 按 CCD 约定记在 NE2）。
    - ASP：`protonated`（别名 `ASH`，OD2 1 个 `HD2`、OD1 0 H，净 0）/ `deprotonated`（`ASP`/`ASP-`，0 H，参考 O 上净 -1）。
    - GLU：`protonated`（别名 `GLH`，OE2 1 个 `HE2`，净 0）/ `deprotonated`（`GLU`/`GLU-`，净 -1）。
    - CYS：`thiol`（`CYS`/`SH`，SG 1 个 `HG`，净 0）/ `thiolate`（`CYM`/`S-`，SG 0 H，SG -1）。
    - LYS：`protonated`（`LYS`，NZ 3 H，净 +1）/ `neutral`（别名 `LYN`，NZ 2 H `HZ2`/`HZ3`，净 0）。
  - 未知状态名（如 `XYZ_BAD`）或不匹配残基类型的状态直接报错（`status: 'error'`），不静默忽略；0 匹配、落在选区外、多规则命中同一残基的覆盖均在 `warnings` 中说明（多规则按后写优先）。
- **形式电荷与结果报告**：
  - 每次 `h_add` 的 outcome（`CommandOutcomeView.protonationReport`）携带 JSON 可序列化的 `ProtonationDecision[]`；无覆盖的默认运行只在报告中记录形式电荷期望，不改动源文件电荷列，保证二次默认 `h_add` 幂等。
  - 带用户覆盖（`user-override`）的残基会把 `perAtomFormalCharges`（包括用于清除旧电荷的 `0`）写回源文本：mmCIF 写 `_atom_site.pdbx_formal_charge`（整数 token `'1'`/`'-1'`/`'0'`，缺列时自动插入 tag 和 `'?'` 默认值，Mol* 可正确读回），PDB 按规范写第 78–80 列（`[78:80]`，`1+`/`1-`/` 0`；注意 Mol* 的 PDB 解析器忽略该列，故 PDB 断言应检查源文本列，mmCIF 可检查解析后的属性）。这些变更正常进入 undo/redo 与 `markChanged`。
- **外部 pKa / 质子化工具扩展点**（不内置外部二进制依赖）：实现 `ExternalProtonationProvider`（`name` + `assign(input)`，支持异步），先 `await suggestProtonationWithProvider(provider, atoms)` 得到 `ExternalProtonationSuggestion[]` 再传给 `ProtonationOptions.externalSuggestions`（或同步 `externalProvider`）。不支持的外部状态会回退默认模板并在 `unsupportedReason` / `warnings` 中记录。
- **N 端质子化策略（#36，`ComputeHydrogensOptions.nTerminus`）**：
  - `nTerminus?: 'auto' | 'force-terminal' | 'non-terminal'`（默认 `'auto'`；非法值抛 `Error`），配套 `nTerminusReport?: NTerminusDecision[]` 收集器、可选 `nTerminusWarnings` 收集器与只读检查函数 `inspectNTerminalAssignments`（纯 `computeHydrogens` 仅在显式传入 `nTerminus` 时把 N 端 warning 写入 `options.warnings`，以免污染旧有仅收集质子化 warning 的调用方；`h_add` 始终显式传入并汇入 outcome warnings/consoleLog）；CLI `n_terminus=<policy>` 同步把 `NTerminusDecision[]` 放进 `outcome.nTerminusReport`（同时写入 `warnings` → `consoleLog`），并在可滴定残基的 `ProtonationDecision.metadata` 记录 `nTerminusPolicy` / `nTerminusTerminal` / `nTerminusAmbiguous`。
  - 三种策略语义：
    - `auto`：严格保持旧 `isTrueNTerminus` H 数量与命名（完整链真 N 端、缺失 loop 内部断链、链 B resSeq=5 的 `b5` 均不变）。歧义判定：`terminal === true` 且序列起始位置非 1（优先用 mmCIF `_atom_site.label_seq_id` 即 `AtomRecord.labelSeqId === 1`；PDB 无 `labelSeqId` 时回退 `resSeq === 1`）时 `ambiguous = true` 并发一条 warning（按 `residueKey` 去重）。因此：resSeq=1 起始或 mmCIF `label_seq_id=1`（即便 `auth_seq_id=101`）的真 N 端不告警；截断片段首残基 resSeq/label_seq_id=20、或链 B 首残基 resSeq=5 告警但 H 仍为末端胺；有前驱残基的缺失 loop 断链内部 N（`a10` VAL 等）保持酰胺 `H` 且不告警。
    - `force-terminal`：仅对局部无跨残基共价重原子邻居且无几何肽 C 邻居（0.4–1.95 Å）的 N（`localBoundaryCandidate`）强制末端胺；若链内存在更早残基（缺失 loop 断链），发覆盖保护 warning。已连肽键的内部酰胺 N 不强制。
    - `non-terminal`：全部 backbone N 强制非末端（普通氨基酸取 `AA_TEMPLATE` 默认 `N: 1` 得 `'H'`，PRO 为 `N: 0` 得 0 个 H，不硬写 target=1）；report/warning 在 `k === 0` 早退之前发射，二次 `h_add` noop 仍带 warning 与 report。
  - `labelSeqId` 元数据贯通：仅在 `format === 'mmcif' && entityType === 'polymer'` 时由 `extractStructureData` 读取 `label_seq_id`（≥1 整数）并经 `finalizeAtoms` 写入 `AtomRecord.labelSeqId`；PDB 一律不填（Mol* 会把 PDB `label_seq_id` 线性化重置为 1，不可作为序列上下文）。

## P2 明确不做：`super` / `cealign`

阶段 6 的 P1 范围只实现 MolStudio 自己的 `superpose` 扩展；计划 §7.1 归入 P2 的 PyMOL `super` / `cealign` 本阶段**不实现、不注册、不伪装成等价命令**。用户输入或 PML 导入这两个命令时由 parser 明确报 `Unknown command`（失败、不提交状态、不写 Script），不会静默成功。

| `super` | `super <mobile>, <target>` | unsupported | 计划 §7.1（P2）；未注册 | 本阶段不实现；PyMOL 的 `super` 需要真实的结构对齐算法验证，不能与 `superpose` 混用同名入口 |
| `cealign` | `cealign <target>, <mobile>` | unsupported | 计划 §7.1（P2）；未注册 | 本阶段不实现；CE 对齐算法与 PyMOL 参数语义尚未验证，不宣称等价 |

## 表达为 exact 之前的门禁

1. 该参数组合必须在固定版本 PyMOL oracle 中有记录，并由 `src/tests/unit/**` 在真实加载路径或受控状态上逐项比较（selection 键集合 / command 状态快照 / 数值）。
2. `npm run typecheck`、`npm test` 与对应 E2E 通过。
3. 有任何已知差异（包括 fallback 与 Mol* 加载差异、默认命名、键感知限制）时降级为 approximate，并在上表与 `docs/verification.md` 的已知限制中写明。

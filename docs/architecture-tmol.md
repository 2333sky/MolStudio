# MolStudio 可嵌入工作台与 TMol 开发路线

基线为 PR #11 的 b3061e3。本文件记录目标与验收门槛。各版本的实际可用接口以对应服务 README 和测试为准。保留 PR 的显示、PyMOL 命令和焦点交互改动。现有编辑命令只对声明兼容的服务开放。

## 责任边界

|层|职责|约束|
|---|---|---|
|宿主|独立网页、Pi-Science、DeepSeek Harness|持有身份、凭据、模型、工具授权和工作区|
|SDK|创建和释放视口、加载结构、读取状态、接收事件|先用同源 iframe 隔离 CSS、快捷键、WebGL 和模块单例。后续抽出实例级 StudioSession 与 React 封装|
|Runtime|命令、选区、历史、项目、结果|视觉操作可离线。无界面只提供有领域实现的命令|
|Extension Host|注册操作、工具栏、菜单、可视化和生命周期|本地可信代码注册，远端只返回数据和能力|
|Provider|预检、任务、结果、取消、资源限制|REST 为传输接口，MCP 为工具适配，同一任务 ID 与业务校验|
|Worker|TMol、PyTorch、CPU 或指定 CUDA 设备|独立安装，无 MolBridge 或 OpenMM 运行依赖|

初期保留 src 和 services/tmol。依赖方向为宿主 → SDK → Runtime 接口 ← 扩展 → 计算客户端。逐步提取 packages/core、sdk、extension-sdk、viewer-molstar、compute-client 和 extensions/tmol。当前没有必要发布远端脚本插件或要求所有宿主使用 React。

## 第一条可运行链路

1. 宿主创建独立视口并选择是否启用 TMol。发现服务能力后只开放支持的操作。浏览器与 MCP 共用 REST 服务。
2. 以原始输入字节的 SHA-256 绑定任务。先支持可无损映射的单模型蛋白 PDB。遇到不支持的格式、替代构象、重复标识或缺失主链应返回诊断。不得把转换后的坐标冒充原文件。
3. inspect → submit → job ID → wait/status → result。幂等键绑定请求内容，冲突拒绝。Agent 可先提交，宿主用任务 ID 找回同一结果。前端只对匹配的输入应用着色。Score 保留坐标。
4. 记录版本、设备、种子、评分函数、总分、加权项和逐残基分解。双向残基对贡献平分，检查矩阵和与总分的一致性。分数不能解释为实验自由能。失败、取消、超时和过期必须区分。
5. 验收用真实 CPU 引擎、HTTP、MCP stdio 和浏览器。验证两个实例、禁用、释放、错误输入、幂等及错配防护。CUDA 单独验收，不用 CPU 成绩代替。

## 项目与共享状态

Project 保存 object、selection、revision、result 和 artifact 引用。Session 只持有视口与临时交互。每个不可变 revision 记录父节点、输入摘要、格式、身份映射、参数与来源 job。Job 从输入快照启动，提交后释放编辑事务。成功产生候选版本，Preview / Overlay / Branch / Apply 由用户或授权策略决定。Apply 校验当前父版本并进入一次 Undo。旧结果只挂回父版本。Undo 不删除计算产物。

后续 Workspace Service 按项目持久化命令日志，事件带 projectId、sessionId、sequence、origin、eventId。客户端按序号重连补发和去重。高频相机事件留在本地。Pi-Science 复用项目身份、代理和 Artifact 存储，DeepSeek Harness 先用 MCP 工具，支持 MCP Apps 的客户端再增加轻量视图。默认只暴露一组工具，避免同一任务被重复提交。

## 部署与信任

首版为单用户受信任环境，服务监听回环地址。远程用 SSH 转发或宿主认证反代，同源转发 API。不得向网页下发服务器长期令牌。MCP 进程只连接管理员配置的地址。共享部署前完成项目 ACL、短期凭据、配额、限流、日志脱敏、保留策略和取消授权。计算结果按用户与输入隔离。禁止未授权上传。生产目标是单 SQLite 队列拥有者和每 GPU 一个可回收进程，CPU 独立池。断电后回收租约，超时终止子进程，取消与完成以原子终态为准。

## 后续交付顺序

|阶段|开发内容|验收|
|---|---|---|
|1 Score|独立服务、可选扩展、嵌入、Agent、结果着色|同一任务在浏览器和 MCP 中得到相同结果|
|2 Runtime|去全局状态、实例级快捷键和扩展注册、无界面命令、异步事务|双实例交叉操作、卸载重建、离线无请求|
|3 Provider|持久队列、进程回收、SSE 回退、OpenAPI 客户端、结构和产物引用、CPU/GPU 镜像|断线重连、重启、取消、OOM 恢复、设备实测|
|4 结构与计算|原生 mmCIF、auth/label/插入码映射、batch、group、gradients、edit、minimize、relax|与固定参考结果比较，映射不可靠时拒绝回写，参数契约覆盖 replacements、repack、repack_all|
|5 协同|Workspace、MCP Streamable HTTP、Pi-Science 与 DeepSeek 实机联调|用户选区可读、Agent 任务可见、旧版本冲突和跨项目访问测试|
|6 交互与分析|径向菜单参数预览、版本树、双视口、能量图、稀疏对矩阵、梯度、收敛、导出|表格、序列、结构、图表联动，比较时固定色标与方法，导出含来源|
|7 性能与发布|结构去重、预热、按规模批处理、分页、Web Worker、压力测试|按设备及规模报告冷暖启动、排队、解析、计算、传输、峰值内存、吞吐与数值偏差|

每阶段保留 TypeScript、单元、契约、真实科学回归和浏览器测试。缓存键必须包含输入、引擎版本、预处理、种子和全部参数。先采集基线再决定缓存和调度优化。禁止把模拟响应计为真实计算通过。

## 阶段 1 验收记录

在 Linux、Python 3.12、TMol 1.1.0、PyTorch 2.15.0+cpu 上，用 [运行说明](../services/tmol/README.md) 中的三残基 gly.pdb 和 seed 1 实测。以下仅记录本次运行，不是性能承诺。

|路径|观测|
|---|---|
|MCP Client → stdio 子进程 → HTTP → 独立原生计算进程|beta2016 总分 7.460280659448472，分项和与逐残基和通过一致性检查|
|Chromium → SDK → 同一任务 ID|显示 7.46，3 个残基共 13 个原子着色|
|SDK 重新提交 → 后台等待 → 短命令导入|得到另一个任务 ID，显示同样的 7.46|
|隔离和失败路径|禁用实例无对象、拒绝命令。改动一个坐标后拒绝旧结果。释放后剩余实例 iframe 数为 0|
|服务测试|重复请求复用 ID，内容冲突返回 409。排队及运行中取消、无效输入和不支持操作均已测试|

MCP 使用真实协议客户端，未启动具体大模型或第三方 Harness。通过宿主传递 job ID 实现结果共享。任务表为进程内有界缓存，尚无跨重启工作区。GPU、原生 mmCIF、分布式部署和真实宿主适配保留为后续验收项。

## 第二阶段交付 · 远程计算基础设施

按部署优先级提前实现 Provider 层。上方第一阶段的内存队列和无认证部署说明仅为历史记录。当前实现与启动方式见[服务入口](../services/tmol/README.md)、[部署手册](tmol-deploy.md)和[测试手册](tmol-testing.md)。

API 单进程持有私有 SQLite 队列和独占锁。每个指定 CUDA 设备一个常驻子进程，或单独运行 CPU。启动验证原生依赖与设备，失败不回退。串行 Worker 复用运行时，每次使用新输入，设置种子并核对结果摘要和设备。取消、超时、原生错误和周期回收触发 Worker 重建。MCP 与浏览器代理在服务端附加凭据。认证域、任务历史和缓存按服务实例隔离。

任务 ID 标识一次请求，幂等键处理传输重试，内容签名处理结果复用。成功结果缓存使用设备和版本签名并受 TTL 限制。中断任务允许有限重试，非恰好一次执行。当前不含多租户 ACL、分布式调度、SSE 与 Workspace 持久化。后续 Runtime 和科学分析仍按上表推进。

## 第三阶段交付 · Workspace Runtime 与 pi-science

[安装、SDK 和验收手册](workspace-pi-science.md)覆盖原生检查器、六个工作区工具和跨会话数据模型。已交付的是同源隔离视口、原子级版本选区、项目任务与结果持久化、轮询同步和 Streamable HTTP MCP。项目使用不可变 PDB 快照，独立运行的任务保持原有生命周期。工作区 Score 在入队事务内对选区修订做比较并置：客户端先刷新选区并随请求带上服务端确认的修订号，服务端先查幂等行再比对修订，陈旧的新提交以 409 stale_revision 拒绝且不入队。上方事件日志、原生多实例、分支编辑、细粒度权限和其他科学格式仍是后续路线。

## 第四阶段交付 · 原生结构与计算

协议标识升级为 `molstudio.compute/1`（破坏性变更，浏览器、命令层与服务端同步）。`services/tmol/engine.py` 现在原生解析 PDB 与 mmCIF，保留 auth/label 两套编号与插入码，并实现七个操作：`tmol.score`、`tmol.gradients`、`tmol.repack`、`tmol.minimize`、`tmol.relax`、`tmol.edit`、`tmol.batch`。参数契约由 `engine.PARAMETERS` 与 `engine.DEFAULTS` 判定：不适用的参数直接拒绝，值等于默认即惰性；`repack` 与 `repack_all` 互斥，`tmol.edit` 必须带 `replacements`，`shell_angstrom` 与 `repack`/`repack_all` 互斥，`groups` 仅用于 score/gradients，`space`/`max_iterations` 仅用于 minimize（relax 另接受 `max_iterations` 与 `num_repeats`）。

回写安全由服务端判定：权威编号优先 auth、缺失时回退 label；构件重新解析后逐残基比对编号与残基名；label 权威且输出 PDB 时直接拒绝；引擎内残基身份未通过校验（`identity.verified` 为假）也拒绝。浏览器在 `writeback` 缺失或不安全时不改动场景。命令未显式给 `format=` 时构件格式跟随输入格式，避免 mmCIF 被静默降级为 PDB。

**选择器语义变更**：残基选择器改为严格精确匹配。写 `B:102` 而结构中只有 `B:102A` 时报 `Unknown residue B:102; B:102A carries an insertion code`，不再猜测。

### 验收记录

环境：Linux x86-64、4 vCPU、无 GPU；Python 3.12.16、TMol 1.1.0、PyTorch 2.15.0+cpu、beta2016、seed 1。固定参考结果在 `services/tmol/fixtures/reference.json`（19 个 case，记录 environment 与每个 case 的 `identity`/`total_score`/`writeback`）。

| 命令 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 24 tests，OK（8 项真实计算用例在未设 `TMOL_LIVE` 时跳过） |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest -v)` | 24 tests，OK，48.650 s；冷/热原生计算 7269.93 ms / 62.76 ms |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 52 files / 498 tests passed |
| `npm run build` | exit 0（3183 modules） |

参考数值（节选）：`gly.score` 7.46028；`gly.gradients` 总范数 35.808563；`gly.repack_all` 7.101283；`gly.minimize` 2.01957；`gly.relax` 2.076；`frag.score` 32.054111；`frag.minimize_all` −3.22974；`cif.score` 156.366275；`cif.edit_cif` 90.082902（writeback safe）；`cif.edit_pdb` 90.082902（writeback 拒绝，原因 `PDB cannot carry label numbering`）。除该 case 外参考集中所有编辑的 writeback 均为 safe。

### 未验证

- 真实 CUDA 设备上的数值与吞吐（阶段 3 的 GPU 验收仍未完成）。
- 新增操作在真实浏览器 + 真实后端上的端到端运行：本轮前端验证为类型检查、单元测试与构建，没有重跑 Playwright。
- `tmol.batch` 只在引擎层验证（含逐输入报告与全部被拒时整单失败），未通过 HTTP/MCP 走通。
- 仓库无 CI，以上均为本地执行。

## 第五阶段交付 · 协同

本阶段把验收门槛落在真实链路上：MCP Streamable HTTP 网关与 API 作为两个独立进程运行，客户端使用 MCP SDK 自带的 Streamable HTTP 传输，没有进程内捷径，也没有模拟工具应答；返回的分数是 TMol 实际计算的结果。

新增 `services/tmol/test_mcp_http.py`（`TMOL_LIVE=1` 门禁，因为要拉起真实原生 Worker），四个用例：

| 用例 | 验证内容 |
| --- | --- |
| 无凭据 | 网关 `/mcp` 与 API `/v1/capabilities` 都返回 401 |
| 工具与协议 | 工具集恰为 10 个（4 个 `tmol_*` + 6 个 `workspace_*`），`protocol` 为 `molstudio.compute/1`，`ready` 为真且含 `tmol.score` |
| 用户选区 | 浏览器写入路径（REST，`origin="viewer"`）写入后 Agent 可读；持有旧 revision 的 `workspace_select` 返回 409 且不合并；按新 revision 写入返回 `{"revision": 2, "selection": [...]}` |
| Agent 任务与跨项目 | `workspace_score` 的结果 `input_sha256` 等于结构摘要、提交选区与 `origin="agent"` 一致、总分约 7.460280659448472、同 `request_id` 幂等；另一项目中相同文本的结构既不列出该任务也不解析该结果（`workspace_result` 404） |

同时修复两处阶段 4 遗留：

- `services/tmol/smoke.py` 在协议升级后已失效，改为 `tmol_score(structure=…, input_format="pdb", …)`、冲突 POST 用 `{operation, structure, input_format, seed: 2}` 断言 409、inspect 用 `{"structure": "invalid", "input_format": "pdb"}`，并新增 `caps["protocol"] == "molstudio.compute/1"` 断言。
- `src/commands/handlers/tmol.ts` 的摘要不符错误文案改为 `Score input mismatch: the job ran on a different structure`，恢复 `tests/live-score.mjs` 的 `/mismatch/i` 断言。

前端新增 `src/tests/unit/workspace-sync.test.ts`（3 个用例）：按读取到的 revision 写入选区；写入被 409 拒绝时恢复服务端的选区且不重发旧键；Agent 完成的任务只 attach 一次。

### 验收记录

环境同阶段 4（Linux x86-64、4 vCPU、无 GPU；Python 3.12.16、TMol 1.1.0、PyTorch 2.15.0+cpu、beta2016、seed 1）。

| 命令 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 28 tests，OK（12 项需要真实原生运行时的用例跳过），2.841 s |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)` | 28 tests，OK，56.522 s |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 53 files / 501 tests passed |
| `npm run build` | exit 0 |
| `python services/tmol/smoke.py`（对已运行的 8788 服务） | exit 0，stdout 仅结果 JSON：总分 7.4602799441927345、device cpu |
| `CHROMIUM_PATH=/usr/bin/chromium node tests/live-score.mjs /tmp/score-job.json` | exit 0；attached/direct 均为 `beta2016 total 7.46, 3 residues scored.`；着色 13 个原子（range ±2.98）；results 6；disabled 与 mismatch 分支报错正确；frames 0 |

### 未验证

- **Pi-Science 与 DeepSeek 实机联调未执行**：本环境没有 pi-science 检出，也没有 DeepSeek Harness，`integrations/pi-science/live.mjs` 未运行。已验证的是服务、MCP 网关契约与 MolStudio 侧的浏览器链路，不等同于宿主内联调通过。
- 未运行真实 LLM 推理或宿主完整会话审批。
- 真实 CUDA 设备（阶段 3 的 GPU 验收仍未完成）。
- 仓库无 CI，以上均为本地执行。

## 第六阶段交付 · 交互与分析

服务端先补齐分析所需的数据，再由面板把它们画出来；没有数据的地方不画图，也不填 0。

**服务端**（`services/tmol/engine.py`、`worker.py`）：

- `pair_matrix`：score 结果带稀疏残基对矩阵。阈值 0.05 REU、最多保留 2048 对（按绝对值取最大），超出标记 `truncated`。`values` 只是严格上三角，所以 `sum_intra`（对角线一半）与 `sum_pairs` 相加等于总分，`sum_kept` 是被保留项之和。
- `convergence`：minimize / relax 每次 run 一条 best-so-far 曲线。记录方式是 `_recorded()` 上下文管理器临时包装 `LBFGS_Armijo.step` 的 `closure`，**只读**优化器已经算出的 loss；不替换优化器类，因此 relax 的调度与轨迹不变（`test_compute.py` 用坐标位移与固定参考双重确认）。每次 run 最多 512 点、最多 16 个 run，超出标记 `truncated`。
- `parse_ms` 与 `compute_ms` 分开上报，每个结果带 `peak_rss_bytes`（`ru_maxrss`）。
- 新增 `GET /v1/jobs?limit=&offset=&state=`：最新在前的任务摘要分页，**不含 payload 与 result**（`Queue.page()`）；旧队列库缺 `operation` 列时自动 `ALTER TABLE` 迁移。MCP 工具新增 `tmol_batch` 与 `tmol_jobs`，工具集由 10 个变为 12 个。

**浏览器端**：

- 分析区（`src/components/tmol/TmolAnalysis.tsx`）：逐残基能量图、逐残基梯度范数图、稀疏对列表、收敛曲线、加权分项表、逐残基表（每页 25）。图最多 400 根柱、对矩阵最多 200 格，被截断的数量都写在界面上。
- **联动**：悬停任一柱、单元格或表行，同一残基在表格、序列栏与结构里同时高亮；`studioApi.highlightResidues()` 是唯一入口，结构（瞬时 X-ray）与序列（视图状态 `hovered`）不会各说各话，悬停不改动选区。
- **固定色标**：每个视图一个对称色标（`symmetricRange()`）。
- **导出**（`src/tmol/export.ts`）：CSV 与 JSON 都带来源行（object、operation、score_function、total_score、device、seed、input_sha256、tmol、torch、job_id、revision、object_id、exported_at）；后端没给的字段留空。
- 径向菜单参数预览（`tmol-wheel-preview`，`role="status"`）；面板按**版本树**渲染修订（`revisionTree()`），结果按修订归档（`resultKey(objectId, revision)`）。
- **比较与第二视口**：`compareResults()` 要求两侧同一 `score_function` 与同一 `operation`，否则拒绝并给出原因；`mode=exploratory`（缺省）保留 device / seed / tmol / torch 版本与编号权威不同的配对并把差异写成 notes，`mode=controlled` 要求这些也一致且两侧残基身份已验证。Δ 色标可固定；每张比较都带 `REU_CAVEAT`（REU 不是实验 ΔG，也不是结合亲和力）。第二视口是独立的 `ViewerPort`（`COMPARE_OBJECT_ID = 'tmol-compare'`），显示被固定的修订并用同一套 Δ 色标，`Match camera` 用主视口相机快照对齐；主场景不被写入。命令 `tmol compare <object>, revision=<n>[, range=<v>][, mode=<exploratory|controlled>]` 与面板同一套判定，不需要后端。

### 验收记录

环境同阶段 4（Linux x86-64、4 vCPU、无 GPU；Python 3.12.16、TMol 1.1.0、PyTorch 2.15.0+cpu、beta2016、seed 1）。

| 命令 | 结果 |
| --- | --- |
| `(cd services/tmol && python -m unittest)` | 30 tests，OK（14 项需要真实原生运行时的用例跳过），25.763 s |
| `(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)` | 30 tests，OK，120.460 s |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 60 files / 592 tests passed |
| `npm run build` | exit 0（3192 modules；`analysis.worker` 独立 chunk 4.01 kB） |

真实 MCP Streamable HTTP 网关新增用例 `test_batch_reports_every_input_and_pages_the_history`：同一结构提交三次，`succeeded=3`、`duplicates=2`，三个 `total_score` 都约等于固定参考 7.46028；`tmol_jobs` 最新在前、摘要不含 `result`/`payload`、`offset` 越界返回空页、`state=succeeded` 只返回成功任务。

### 未验证

- **真实浏览器端到端未重跑**：本轮前端验证为类型检查、单元测试（含 jsdom 面板/分析/第二视口用例）与构建，没有执行 Playwright，也没有在真实 Chromium 里看第二视口与图表联动。
- 第二视口的 WebGL 渲染、相机对齐与 Mol* 着色仅由单元测试（假 viewer）与类型检查覆盖。
- 真实 CUDA、Pi-Science / DeepSeek 实机联调仍未完成；仓库无 CI。

## 第七阶段交付 · 性能与发布

- **结构去重**（`src/tmol/textPool.ts`）：修订文本按**内容** intern，字节相同才共享同一实例；池上限 32 条、最久未用先淘汰，淘汰后各修订仍持有自己的引用。
- **预热**（`engine.warmup()`）：Worker 在宣布 ready **之前**用三甘氨酸 pose 走一遍 build → score → pack，结果如实上报 `workers[].warmup{ok, error, ms}`，失败不会阻止服务启动但会被看见。预热耗时**排除在缓存签名之外**（`pool.py`），否则每次重启都会让全部缓存失效。
- **按规模批处理**：`planBatches()` 用后端 `max_batch`、`max_atoms` 与可选 `atoms=` 预算分批（累加不超过预算），内容相同的输入合并为一次计算，超限输入点名而不提交；服务端 batch 内同样去重并报 `duplicates`。
- **分页**：分析表 25/页、任务历史由后端分页（`limit` 1..100、`offset` ≥ 0、可按状态过滤）。
- **Web Worker**：`src/tmol/analysis.worker.ts` + `analysisClient.ts`；worker 与主线程共用纯函数 `runAnalysisRequest`，无 worker 或 worker 出错时回退主线程，数值一致；`requestAnalysis()` 永不 reject。
- **压力测试**：`services/tmol/stress.py` 为每个设备自拉一个 provider 进程，只通过 HTTP 驱动真实 Worker，从不代替它作答。

### 验收记录（按设备与规模）

同环境，CPU 单设备，并发 4，两次独立运行（仓库小结构一次、真实蛋白规模一次）。冷启动＝进程启动到 `/v1/capabilities` 返回 `ready`（含预热）；`first wall` 含提交、排队与长轮询；`cached wall` 是同载荷第二次提交，只反映传输与缓存读取；`Δ twin` 是只改 `output_format` 后的独立重算与首次结果的差；`Δ reference` 只对**字节完全相同**的输入与 `fixtures/reference.json` 比对。

| 运行 | 冷启动 ms | 预热 ms（ok） |
| --- | --- | --- |
| 仓库小结构 | 8859.1 | 7716.79（true） |
| 真实蛋白规模 | 9354.3 | 8046.16（true） |

| 输入 | 原子/残基 | parse ms | 首次 compute ms | 首次 wall ms | 缓存 wall ms | 编辑 compute ms | 构件 B / 下载 ms | 排队 wall ms | 吞吐 /s | 结果 B | 峰值 RSS MiB | Δ reference | Δ twin |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gly.pdb | 13 / 3 | 0.07 | 222.45 | 406.8 | 4.7 | 582.83 | 2267 / 1.3 | 209.3 / 211.0 / 413.5 / 415.0 | 9.638 | 3260 | 2041.8 | 5.581e-08 | 0.0 |
| frag.pdb | 102 / 12 | 0.24 | 110.44 | 205.1 | 4.8 | 237.72 | 19115 / 1.4 | 212.5 / 214.6 / 417.3 / 419.4 | 9.536 | 10087 | 2069.7 | 4.416e-08 | 0.0 |
| 1ubq.pdb（仅蛋白） | 602 / 76 | 1.19 | 582.81 | 611.1 | 9.2 | 544.58 | 111860 / 2.4 | 219.8 / 426.6 / 632.2 / 838.3 | 4.772 | 29999 | 2052.7 | — | 0.0 |
| 1hsg.pdb（仅蛋白） | 1514 / 198 | 3.02 | 259.06 | 417.4 | 18.9 | 482.45 | 285119 / 2.0 | 434.9 / 658.5 / 867.7 / 1086.2 | 3.683 | 71476 | 2086.6 | — | 0.0 |
| 4hhb.pdb（仅蛋白） | 4384 / 574 | 7.94 | 790.63 | 835.3 | 39.0 | 901.18 | 802385 / 2.8 | 705.6 / 1323.5 / 1978.1 / 2597.0 | 1.540 | 157985 | 2184.1 | — | 0.0 |

- 总分：gly 7.4602799441927345、frag 32.054111044155434、1ubq 194.81933200359344、1hsg 213.3254359960556、4hhb 19476.80344247818；三个大结构没有字节相同的固定参考，因此 `Δ reference` 为 `—`（不是 0）。
- 五个规模全部 `artifact_verified=True`、`writeback_safe=True`；batch（两份相同输入）`duplicates=1`、`succeeded=2`。
- 观察：预热把「首次调用包含导入与参数库构建」的成本从调用方任务里移到了进程启动（阶段 4 记录过冷/热原生计算 7269.93 ms / 62.76 ms）。首次 compute 在这份样本里不随原子数单调变化（1hsg 1514 原子 259.06 ms 低于 1ubq 602 原子 582.81 ms）；报告只记录实测值，不解释也不外推。

### 未验证

- 真实 CUDA 设备上的数值、吞吐与显存（阶段 3 的 GPU 验收仍未完成）。
- 真实浏览器端到端（Playwright）未重跑；worker 路径只在 Node（无 `Worker`，走回退）与假 worker 单测中验证，构建产物确认生成了独立 worker chunk。
- 压力测试只覆盖单设备单 Worker（`TMOL_DEVICES=cpu`）、最大 4384 原子；未测多 Worker、多卡、并发高于 4、以及 10000 原子上限附近的规模。
- 仓库无 CI，以上均为本地执行。


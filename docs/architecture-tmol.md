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

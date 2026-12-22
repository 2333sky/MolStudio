# TMol Score 测试、验收与排障

先读[部署手册](tmol-deploy.md)。测试环境与生产使用不同数据目录、端口和令牌。下列命令从仓库根目录运行，假设 Python 3.12 环境已经按[快速开始](../services/tmol/README.md)装好。不要加 python -O，smoke.py 使用 Python 断言。

## 一、离线与 CPU 回归

```sh
. .venv/bin/activate
(cd services/tmol && python -m unittest -v)
(cd services/tmol && OMP_NUM_THREADS=2 TMOL_LIVE=1 python -m unittest -v)
npm ci
npm test
npm run build
```

第一条测试使用临时 SQLite、临时凭据和 CPU Worker，跳过需要真实原生计算的用例（解析、身份、契约与回写判定不需要原生运行时）。第二条在 `TMOL_LIVE=1` 下跑全套，包括与 `services/tmol/fixtures/reference.json` 的逐项比对（`test_compute.py`，19 个 case，seed 1）、子集最小化冻结其余残基、batch 逐输入报告与全部被拒时整单失败，以及 `test_mcp_http.py`：以两个独立子进程启动 API 与 MCP Streamable HTTP 网关，用 MCP SDK 的 Streamable HTTP 传输核对 12 个工具（6 个 `tmol_*` + 6 个 `workspace_*`）、协议标识 `molstudio.compute/1`、用户选区可读、旧 revision 409 不合并、Agent 任务可见、跨项目隔离、batch 逐输入报告与任务历史分页。即使生产配置为 GPU，单元测试也强制 CPU。测试目录必须可写，Linux 需有可用临时目录。

两个验收模块只在 `TMOL_LIVE=1` 下做真实计算，跳过时不会伪装成通过：

- `test_upstream_reference.py` 对照 `fixtures/upstream_reference.json`。该文件由 `upstream_reference.py` 生成，而该脚本**不 import `engine`**：只用上游 `tmol` / `torch` API 重建 pose、自行聚合残基对矩阵，残基身份取自 `pose.pdb_info`，覆盖范围是计分分解（总分、加权分项、逐残基能量）。live 用例核对引擎上报的数值，并用上游 TMol 重新给引擎写出的构件计分（PDB 构件只保留三位小数坐标，容差 0.05 REU；mmCIF 构件 0.005 REU）；记录的 TMol / PyTorch 版本与本机不一致时跳过，因为另一个构建的数字什么也证明不了。重新生成参考：`OMP_NUM_THREADS=2 python upstream_reference.py --write`。packer / minimizer 轨迹不在独立参考范围内，编辑类结果靠「构件复算」覆盖。
- `test_acceptance.py` 按**设备档位**验收一个真实 provider 进程（uvicorn、独立数据目录、令牌与端口，只走 HTTP，不代替它作答）。CPU 档在任何装有 CPU 构建的机器上跑；CUDA 档需要 CUDA 构建与可见设备，否则跳过——**CPU 结果不能充当 CUDA 证据**，CUDA 用例还会断言 worker 上报的是 cuda 设备、`peak_allocated_bytes` 为正、且能量落在文档记录的跨设备漂移内。多 worker 用例需要两张可见 CUDA 卡（配置拒绝重复或混合设备）。超时与取消用例需要一个跑超过 1 秒的探针任务，探针更快时连同实测耗时一起跳过。另有一条独立用例：无 CUDA 时配置 `cuda:0` 必须启动失败，不得静默降级。


|检查|通过标准|
|---|---|
|配置|禁止弱或缺失凭据、非回环明文远端、重复或混合设备|
|认证与取消|未认证及错误令牌 401，非法操作 422，队列满 429。queued 和 running 可取消|
|SQLite 所有权|第二个所有者拒绝启动。恢复后等待项仍在，连续中断到上限后失败。已有终态不可改写|
|缓存|禁用、不同签名或 TTL 到期不复用。记录过期后不可读取|
|原生计算|不同 seed 在同一进程各执行一次。服务重建后原幂等键返回原 ID，新键复用相同输入，计算计数保持零|
|恢复与超时|关闭时正在执行的任务可再次领取。强制短超时后任务失败，Worker PID 更新且 ready 恢复|

## 二、完整 MCP、HTTP、浏览器链路

终端 A 启动本地服务或 SSH 转发。终端 B 按快速开始启动 Vite。终端 C 使用相同认证文件，确保所有客户端连接同一实例。

```sh
. .venv/bin/activate
export TMOL_TOKEN_FILE="$HOME/.config/molstudio/provider.token"
export TMOL_URL=http://127.0.0.1:8788
export NO_PROXY=127.0.0.1,localhost
curl -s -o /dev/null -w '%{http_code}\n' "$TMOL_URL/v1/capabilities"
python services/tmol/smoke.py > score-job.json
cat score-job.json
npx playwright install chromium
node tests/live-score.mjs score-job.json
```

未认证 curl 应返回 401。smoke.py 通过 MCP stdio 子进程提交 gly.pdb，检查协议标识、幂等重试、409 冲突、非法输入、加权分项总和及逐残基贡献总和。stdout 只有结果 JSON。已有 Chromium 可改设 CHROMIUM_PATH 指向二进制文件。浏览器使用 5173 端口，验证导入、着色、独立任务、输入错配、禁用和销毁。首次使用空目录时，CPU 任务应为 cache_hit=false，单 Worker 且缓存有效时相同结构和 seed 的新任务应为 true。任务 ID 不同。新 ID 的缓存命中不会刷新原缓存有效期。

在工作站检查认证过的状态，避免在命令行打印令牌。

```sh
PYTHONPATH=services/tmol python - <<'PY'
import json
from pathlib import Path
import httpx
from credentials import endpoint, token
with httpx.Client(headers={"Authorization": "Bearer " + token()}) as c:
    base = endpoint() + "/v1"
    print(c.get(base + "/capabilities").raise_for_status().json())
    job = json.loads(Path("score-job.json").read_text())["job_id"]
    row = c.get(base + "/jobs/" + job).raise_for_status().json()
    print({k: row[k] for k in ("job_id", "state", "device", "attempts", "cache_hit")})
PY
```

### 浏览器端到端（自动化，`tests/e2e/tmol-provider.spec.ts`）

套件自己拉起 provider（临时数据目录、令牌、**固定 8788 端口**——开发代理的目标端口是写死的，端口被占用时直接报错并说明原因）与 Vite 开发服务器（`TMOL_DEV_PROXY=1` 由代理注入令牌，浏览器看不到令牌），再通过面板与命令栏驱动真实 Chromium，全程不打桩。默认跳过，未设 `E2E_TMOL=1` 时不启动任何进程。

```sh
E2E_TMOL=1 E2E_TMOL_PYTHON=/path/to/venv/bin/python E2E_CHROMIUM_PATH=/usr/bin/chromium \
  npx playwright test tests/e2e/tmol-provider.spec.ts
```

五个用例：

1. 面板经开发代理连到真实 provider：状态行显示 operations 与 `cpu`，`tmol inspect` 报 12 个残基。
2. 一次 score 任务填满 analysis 视图（摘要、逐残基能量图、对矩阵、分项表、逐残基表），总分对上 `fixtures/upstream_reference.json` 里上游 TMol 独立算出的值；视图由 analysis worker 构建（页面 `worker` 事件里出现 `analysis.worker`）；再跑一次 gradients 后在 provider 任务历史里看到 `tmol.score` 与 `tmol.gradients` 两行。
3. 编辑回写成已验证修订（v2 带 SHA-256 校验标记、成为活动修订），undo 回到 v1、redo 回到 v2，每次都用场景结构文本的 SHA-256 与显示的总分核对。
4. 两个已计分修订的比较打开第二视口（`v1 vs v2`、canvas、比较表、单位说明），默认探索性模式，再切到 `mode=controlled`（同 device / seed / tmol / torch / 编号权威且两侧身份已验证）。
5. provider 无法证明的回写（label 编号权威 + PDB 构件，`PDB cannot carry label numbering`）被拒后报错、场景原子/残基数与结构摘要都不变，修订列表不新增。

注意：命令栏助手用 Escape 收起补全弹窗，而 Escape 同时会关闭工具面板，因此套件在每条命令后重新打开面板再读面板断言。

## 三、GPU 验收

在目标 Linux 机器完成部署检查。先只暴露一张 GPU，禁用缓存，设置 TMOL_DEVICES=cuda:0，重启服务。工作站通过 SSH 转发执行以下命令。

```sh
python services/tmol/smoke.py --require-gpu > score-job.json
cat score-job.json
node tests/live-score.mjs score-job.json
```

必须看到真实 cuda:N、cache_hit=false、正数 peak_allocated_bytes、有限总分和通过分解检查。禁用缓存是为了排除读取旧结果。compute_ms 为 Worker 内计算耗时，包含第一次原生初始化，不含服务端排队与 HTTP 传输。缓存命中时返回原始值，不能拿它衡量缓存耗时。

多卡时逐张设置 CUDA_VISIBLE_DEVICES 为对应物理编号，再按上述步骤测试可见 cuda:0。最后启用全部目标卡并设 TMOL_DEVICES=cuda:0,cuda:1，重启后同时发起两份 smoke.py --require-gpu，检查每个 Worker 的 busy、processed 和设备。单次成功不代表所有 GPU 都已验证。通过后恢复 TMOL_CACHE_S，提交同设备同输入两次，核查第二次缓存命中。跨设备会分别建立缓存。

自动化对应物是 `test_acceptance.py` 的 `CudaAcceptance` 与 `MultiWorkerAcceptance`（`TMOL_LIVE=1 python -m unittest test_acceptance -v`）：它按运维方式拉起真实 provider 进程并走 HTTP，CUDA 档在没有 CUDA 构建或没有可见设备时**跳过**，多 worker 档需要两张可见卡。在 CPU 机器上跑出的绿灯只是 CPU 档的证据，不能写成 CUDA 已验证。

## 四、运维演练

仅对测试实例操作。先记录 job_id，再执行以下检查。

1. 关闭缓存，提交任务后在 running 时执行 sudo systemctl restart molstudio-tmol。恢复后用同一 ID 查询，确认 attempts 增加。对已完成任务重启，结果与 ID 应保持不变。
2. 排队时取消一个任务，再取消一个运行任务，观察状态均为 cancelled。等待 Worker 重建，下一次评分应成功。不要将进程重启时间计入原生计算时间。
3. 暂设 TMOL_TIMEOUT_S=1，冷启动提交，若执行超过一秒应得到 failed 和 Worker timeout。恢复配置并重新验收。检查磁盘余量、目录所有者与日志，禁止对线上数据库直接改表。
4. 轮换令牌后检查旧令牌 401，新令牌通过。测试跨来源请求被本机开发代理拒绝。生产反向代理另行验收权限、限流和 TLS。

|现象|排查|
|---|---|
|服务启动失败|查看 journalctl，核实凭据可读、数据目录独占、本地文件系统、Python 解释器位置与设备权限|
|CUDA unavailable|检查 nvidia-smi、torch.version.cuda、tmol.has_cuda()、驱动和可见索引，核实安装环境。需要 CPU 时显式切换|
|401 或代理拒绝|核实两个终端的凭据路径、重启代理、确认浏览器地址和 Origin 一致。不要把凭据放在 URL|
|404|核实连接实例、路径前缀、记录保留期和最近 128 条终态上限|
|409 或 429|检查请求 ID 与内容。新输入使用新键。满载时退避并重试原请求|
|分解或摘要错误|确认同一原始文本、换行、seed、结构标识和变换状态，保留失败数据排查，不绕过校验|
|GPU 内存不足|减少同卡竞争和输入规模，确认后续 Worker 已恢复。必要时调整回收次数并重跑|
|MCP 连接失败|确认宿主使用正确 Python、mcp 1.x、绝对脚本路径、文件权限和代理设置，查看 stderr|

## 五、规模、排队、内存与数值偏差（`stress.py`）

`services/tmol/stress.py` 为每个设备**自己拉起一个 provider 进程**（临时数据目录、临时令牌、独立端口），只通过 HTTP 驱动真实原生 Worker，从不代替 provider 作答。报告里的每个数字都来自那次运行。

```sh
(cd services/tmol && python stress.py)                                   # 仓库自带的 gly.pdb 与 fixtures/frag.pdb
(cd services/tmol && python stress.py --structure 1ubq.pdb --protein-only \
    --devices cpu --concurrency 4 --out /tmp/stress.json)                # 真实蛋白规模
```

每个规模测以下内容：

| 项 | 含义 |
| --- | --- |
| 冷启动 | 进程启动到 `/v1/capabilities` 返回 `ready` 的墙钟 |
| 引擎预热 | `workers[0].warmup{ok, error, ms}`，Worker 启动时预热原生运行时 |
| 首次计算 | `parse_ms`、`compute_ms`（Worker 内）与整次提交到终态的 `wall_ms` |
| 缓存命中 | 同一载荷再提交一次；只反映传输与缓存读取，不代表计算耗时 |
| Δ twin | 只改一个惰性参数（`output_format`）后的独立重算，用于衡量两次独立运行的最大漂移 |
| 编辑与构件 | 一次 `tmol.minimize` 的 `compute_ms`、构件字节数、下载耗时、`X-Artifact-SHA256` 校验与 `writeback.safe` |
| batch | 两份相同输入的一次 `tmol.batch`，核对 `duplicates` 与 `succeeded` |
| 排队与吞吐 | 连续提交 `concurrency` 个不同 seed 的任务，记录每个的墙钟与整体吞吐 |
| 内存与传输 | `peak_rss_bytes`（报告换算为 MiB）与结果字节数 |

数值偏差的做法：固定参考值（`fixtures/reference.json`）**只与字节完全相同的输入比对**——按提交文本的 sha256 查表；没有字节相同参考的规模写 `—`，绝不写 0。`--protein-only` 先丢掉非蛋白记录（`ATOM`/`TER`/`END`/`MODEL`/`ENDMDL` 之外），因为引擎本来就只要蛋白。

## 本次验证范围

Linux CPU、Python 3.12、TMol 1.1.0、PyTorch 2.15.0+cpu。认证后的 MCP/HTTP 与 Chromium 联调通过，三残基总分约 7.46028，13 个原子着色。两次不同 seed 的进程内计算在一次测试中分别约 8.80 秒和 76 毫秒。三残基样本只验证链路，无法外推到真实蛋白或 GPU。无 CUDA 时配置 cuda:0 触发启动失败。CUDA 13 安装组合仅做依赖解析。当前容器无法建立 systemd-analyze 工作目录，未完成目标机 unit 校验、开机启动、真实 GPU、跨机 SSH 与多卡验收。

阶段 6/7 那一轮（同一环境）的实测：`python -m unittest` 30 tests / OK（14 项跳过）25.763 s；`TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest` 30 tests / OK 120.460 s。`stress.py` 两次独立运行：冷启动 8859.1 ms 与 9354.3 ms，预热 7716.79 ms 与 8046.16 ms（均 ok=true）；gly 13 原子、frag 102 原子、1ubq 602 原子、1hsg 1514 原子、4hhb 4384 原子五个规模的 parse / compute / wall / 缓存 wall / 排队 / 吞吐 / 峰值 RSS / Δ reference / Δ twin 见 [架构路线图](architecture-tmol.md) 第七阶段与 [验证记录](verification.md)。那一轮前端只跑了类型检查、单元测试与构建，**没有**重跑 Playwright。

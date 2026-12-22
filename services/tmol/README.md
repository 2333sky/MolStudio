# MolStudio TMol 计算服务 · Linux

[架构与开发计划](../../docs/architecture-tmol.md) · [部署手册](../../docs/tmol-deploy.md) · [测试、验收与故障演练](../../docs/tmol-testing.md)

独立的 TMol beta2016 服务（协议 `molstudio.compute/1`），同时提供 REST、stdio MCP 和浏览器接入。每个设备一个常驻子进程，单个 ASGI 进程持有 SQLite 队列。支持本地 CPU 或远程 Linux CUDA。无需安装 MolBridge 或 OpenMM。残基对计分和 gly.pdb 源自 [MolBridge](https://github.com/2333sky/MolBridge)，见 [MIT 声明](LICENSE.MolBridge)；文件级 copy / adapt / exclude 计划见[迁移计划](../../docs/molbridge-migration.md)。

**升级注意**：所有 HTTP 接口现在都要求 Bearer 认证。旧版内存任务无法迁移。一个服务使用一个共享身份，持有凭据的人可以访问该实例的全部任务。各团队请使用独立数据目录、端口和凭据。

## 本地 CPU 快速开始

在 Linux 仓库根目录执行。凭据文件保存在仓库外，已有文件不覆盖。

```sh
uv venv --python 3.12
. .venv/bin/activate
uv pip install --torch-backend cpu 'torch==2.15.0+cpu' -r services/tmol/requirements.txt
umask 077
mkdir -p "$HOME/.config/molstudio"
export TMOL_TOKEN_FILE="$HOME/.config/molstudio/provider.token"
test -e "$TMOL_TOKEN_FILE" || openssl rand -hex 32 > "$TMOL_TOKEN_FILE"
TMOL_DEVICES=cpu OMP_NUM_THREADS=2 python -m uvicorn server:app --app-dir services/tmol --host 127.0.0.1 --port 8788 --workers 1
```

在另一个终端进入同一目录，沿用相同凭据。先测试 MCP，再启动网页。

```sh
. .venv/bin/activate
export TMOL_TOKEN_FILE="$HOME/.config/molstudio/provider.token"
export NO_PROXY=localhost,127.0.0.1
python services/tmol/smoke.py
npm ci
TMOL_DEV_PROXY=1 npm run dev
```

打开 http://127.0.0.1:5173 ，载入 services/tmol/gly.pdb。通过左栏 TMol 保存 http://127.0.0.1:5173/compute ，或逐行执行以下命令。

```text
tmol backend http://127.0.0.1:5173/compute
tmol score
tmol color
```

## 嵌入和 Agent

SDK 是源码接口。受信任的宿主页和 MolStudio 必须同源，容器需要明确尺寸，url 指向工作台页面。开发代理仅限本机。生产环境由宿主认证并通过服务端代理转发 /compute/v1/*，详见部署手册。

```ts
import { createMolStudio } from './src/sdk'

const studio = await createMolStudio({
  container: document.querySelector<HTMLElement>('#viewer')!,
  url: '/index.html',
  tmol: { provider: '/compute' }
})
await studio.loadPdb(pdbText)
const unsubscribe = studio.subscribe(() => console.log(studio.view().selection))
const outcome = await studio.score(studio.view().objects[0].id, id => console.log(id))
if (outcome.status === 'ok') await studio.execute('tmol color')
// 宿主卸载时
unsubscribe()
studio.dispose()
```

tmol: false 禁用工具。每个 iframe 同时执行一个交互任务。面板与 SDK 在编辑事务外等待，CLI 和轮盘沿用 PR #11 的同步命令语义。卸载组件不取消服务器任务。

宿主注册 MCP stdio，command 使用环境的 Python 绝对路径，args 包含 agent.py 的绝对路径。仅运行客户端可单独安装 mcp 和 httpx，版本见 requirements.txt。示例配置按宿主实际格式调整。

```json
{
  "mcpServers": {
    "molstudio-score": {
      "command": "/opt/molstudio/.venv/bin/python",
      "args": ["/opt/molstudio/services/tmol/agent.py"],
      "env": {
        "TMOL_URL": "http://127.0.0.1:8788",
        "TMOL_TOKEN_FILE": "/home/researcher/.config/molstudio/provider.token",
        "NO_PROXY": "localhost,127.0.0.1"
      }
    }
  }
}
```

调用 tmol_capabilities 检查 ready，tmol_score 提交原始结构文本（PDB 或 mmCIF，由 input_format 指定）、seed 与用于重试的 request_id。tmol_job_get 使用 job_id 和 wait_s 轮询，tmol_job_cancel 取消。tmol_batch 把一个只读操作跑在最多 16 个结构上（相同结构只算一次并逐输入报告），tmol_jobs 读取任务历史的一页（limit / offset / state，摘要不含 payload 与 result）。宿主转交完成的 ID 给 studio.attachScore(jobId)，或执行 tmol attach JOB_ID, object_name，再执行 tmol color。相同任务必须使用完全一致的输入文本。以上为独立模式。需要自动同步与跨会话恢复，请使用 [Workspace 与 pi-science 集成](../../docs/workspace-pi-science.md) 的 workspace_* 工具。

## 科学边界

协议为 `molstudio.compute/1`。开放的操作：`tmol.score`、`tmol.gradients`、`tmol.repack`、`tmol.minimize`、`tmol.relax`、`tmol.edit`、`tmol.batch`（≤ 16 个输入，逐输入报告成功或拒绝，内容相同的输入只算一次并报 `duplicates`）。输入为未叠合变换、单模型、标准蛋白的 ASCII PDB 或原生 mmCIF，最多 1 MB、10,000 个原子、1,024 个残基。mmCIF 保留 auth/label 两套编号与插入码，权威编号优先 auth、缺失时回退 label。预检拒绝替代构象、缺失主链、非标准组分和歧义标识；残基选择器必须精确匹配，只有插入码不同的残基会被点名而不是猜测。预检不保证化学合理性。TMol 可能补原子并优化氢位置。

结果含加权分项、逐残基分解、按绝对值排序的前 20 个残基对、稀疏残基对矩阵 `pair_matrix`（阈值 0.05、最多 2048 对，`sum_intra + sum_pairs` 等于总分）、可选分组（链与用户分组）、逐残基梯度与总范数、minimize / relax 的收敛曲线 `convergence`（每次 run 的 best-so-far，只读记录优化器已算出的 loss）、`parse_ms` 与 `compute_ms` 分开的时间、`peak_rss_bytes`，以及编辑构件的回写判定 `writeback{safe, reason, identity, notes, residues}`。回写不安全时（label 权威 + PDB 输出、构件残基数或编号与输入不一致、引擎内残基身份未通过校验）客户端不得替换结构。评分不代表实验自由能。固定参考结果见 `fixtures/reference.json`，由 `test_compute.py` 在 `TMOL_LIVE=1` 时逐项比对；另有一份**不经过 engine** 的独立参考 `fixtures/upstream_reference.json`（由 `upstream_reference.py` 只用上游 tmol / torch 生成，覆盖范围是计分分解），由 `test_upstream_reference.py` 核对，并用它重新给引擎写出的构件计分。部署与恢复验收按设备档位在 `test_acceptance.py`：CPU 档可在任何 CPU 构建上跑，CUDA 与多 worker 档需要可见设备，否则跳过（CPU 绿灯不是 CUDA 证据）。真实浏览器端到端见 `tests/e2e/tmol-provider.spec.ts`（`E2E_TMOL=1` 开启）。项目级 ACL 仍不提供。

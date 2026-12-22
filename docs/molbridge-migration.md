# MolBridge 文件级迁移计划

> 分阶段说明：本文件是整条 TMol 集成路线的迁移计划，不代表当前 PR 已包含全部实现。#11 保留客户端基础；#12 引入原生 Score 与共享工作区；完整计算协议、操作级校验和验收位于 #13。

本文回应 PR #11 评论 #0：MolBridge 只能作为**源码参考**，MolStudio 自带 Python 后端、API、任务生命周期、依赖与部署；需要一份文件级的 copy / adapt / exclude 计划，并保留许可。

## 复核基线与口径

| 项 | 值 |
| --- | --- |
| 上游 | `2333sky/MolBridge`，`main` @ `d2deaf5557c7d0166770f454f2a963de8a1e4ced`（2026-12-15），`pyproject.toml` version 0.4.0，MIT |
| 上游规模 | 80 个文件（`gh api repos/2333sky/MolBridge/git/trees/main?recursive=1`） |
| 本仓库 | `2333sky/molstudio`，分支 `qoder/general-session-ca443b` |
| 判定 | **copy**＝字节相同；**adapt**＝按上游做法自行实现，不 import、不整段照抄；**exclude**＝不进入本仓库（仅参考或无关） |

## 复核方法与本次结果

1. **字节相同判定**：本仓库比对当时的 446 个已跟踪文件的 git blob 与上游 tree 的 blob 比对。

   ```sh
   git ls-files -s | awk '{print $2"\t"$4}' > /tmp/ms_blobs.tsv
   gh api repos/2333sky/MolBridge/git/trees/main?recursive=1 \
     --jq '.tree[] | select(.type=="blob") | "\(.sha)\t\(.path)"' > /tmp/mb_tree.tsv
   awk -F'\t' 'NR==FNR{mb[$1]=$2; next} ($1 in mb){print $2"  <-  "mb[$1]}' /tmp/mb_tree.tsv /tmp/ms_blobs.tsv
   ```

   结果只有两处：`services/tmol/LICENSE.MolBridge` ← `LICENSE`，`services/tmol/gly.pdb` ← `examples/gly.pdb`。

2. **运行时独立**：`services/tmol/requirements.txt` 为 `tmol==1.1.0`、`fastapi`、`uvicorn`、`httpx[socks]`、`mcp`，没有 `molbridge`、`gemmi`、`openmm`、`pdbfixer`、`biotraj`；`services/tmol` 与 `src` 中没有任何 `import molbridge`（`grep -rn "molbridge" services/tmol src` 只命中注释与文案）。

3. **逐行重叠分析**：把上游 `src/molbridge/*.py` 与本仓库 `services/tmol/*.py`、`src/**/*.{ts,tsx}` 按空白归一化后比对。≥30 字符的行**零命中**；≥16 字符的行只命中惯用语句（`from pathlib import Path`、`with torch.no_grad():`、`@app.post("/v1/jobs", status_code=202)`、`fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)` 等），以及下面「已 adapt」一节列出的配方行。

4. **数据来源**：`services/tmol/fixtures/1crn.cif` 与 RCSB 的 `https://files.rcsb.org/download/1CRN.cif` 字节相同（sha256 `23787562c427d7c1abe5420e86d5f1d0a6c7007dec1e8ce85645a6d69c32e8ba`，CC0），**不是** MolBridge 文件；它与上游 `tests/data/1CRN.pdb` 坐标一致只是因为两者同出 RCSB 1CRN。`fixtures/frag.pdb`、`fixtures/label_only.cif`、`fixtures/reference.json`、`fixtures/upstream_reference.json` 在上游没有对应文件。

## 文件级决策

### 仓库根

| MolBridge 文件 | 决策 | 落点 / 理由 |
| --- | --- | --- |
| `.dockerignore` | exclude | 本仓库不使用 Docker 部署 |
| `.github/workflows/cpu.yml` | exclude | 本仓库无 CI；验收命令写在 `docs/tmol-testing.md` |
| `.gitignore` | exclude | 本仓库自有 `.gitignore` |
| `Dockerfile` | exclude | 安装方式见 `services/tmol/README.md` 与 `docs/tmol-deploy.md` |
| `LICENSE` | **copy** | `services/tmol/LICENSE.MolBridge`（blob 相同） |
| `README.md` | exclude（参考） | 本仓库文档独立 |
| `README.zh-CN.md` | exclude（参考） | 同上 |
| `compose.studio.yaml` | exclude | 不采用 compose 部署 |
| `compose.yaml` | exclude | 同上 |
| `constraints-cpu.txt` | exclude（参考） | 依赖以 `services/tmol/requirements.txt` 与部署手册的安装命令为准 |
| `pyproject.toml` | exclude（参考） | 本仓库服务不是可安装包；不引入 gemmi / openmm / pdbfixer / biotraj |

### docs/

| MolBridge 文件 | 决策 | 落点 / 理由 |
| --- | --- | --- |
| `docs/api.md` | exclude（参考） | 本仓库接口文档为 `docs/tmol.md`、`services/tmol/README.md` |
| `docs/deploy.md` | exclude（参考） | 本仓库为 `docs/tmol-deploy.md` |
| `docs/development.md` | exclude（参考） | 本仓库为 `docs/architecture-tmol.md` |
| `docs/editing.md` | exclude（参考） | OpenMM 键图编辑，本仓库无此功能 |
| `docs/research.md` | exclude（参考） | 上游研究记录 |
| `docs/studio.md` | exclude（参考） | 上游 Studio 前端文档 |
| `docs/studio.png` | exclude | 上游截图 |
| `docs/v0.4.md` | exclude（参考） | 上游版本记录 |

### examples/

| MolBridge 文件 | 决策 | 落点 / 理由 |
| --- | --- | --- |
| `examples/check_devices.py` | exclude（参考） | 设备检查在 `docs/tmol-deploy.md`、`engine._device()` 与 `pool.Worker.start()` |
| `examples/client.py` | exclude | 客户端是 `src/tmol/client.ts` 与 `services/tmol/agent.py` |
| `examples/gly.pdb` | **copy** | `services/tmol/gly.pdb`（blob 相同）；最小可运行样例、warmup 与参考用例输入 |
| `examples/molbridge.service` | exclude（参考） | 本仓库自有 `services/tmol/deploy/molstudio-tmol.service` |
| `examples/molstar.mjs` | exclude | 本仓库用自有 SDK 与同源 iframe 嵌入 |
| `examples/pymol_editor.py` | exclude | PyMOL 编辑脚本，与本仓库无关 |
| `examples/research.py` | exclude | 上游研究脚本 |
| `examples/viewer.mjs` | exclude | 同 `molstar.mjs` |

### src/molbridge/

| MolBridge 文件 | 决策 | 落点 / 理由 |
| --- | --- | --- |
| `src/molbridge/__init__.py` | exclude | 不安装上游包 |
| `src/molbridge/amber.py` | exclude | Amber 拓扑（OpenMM），本仓库无此功能 |
| `src/molbridge/api.py` | **adapt**（形状） | `services/tmol/server.py`：`/v1/capabilities`、`/v1/inspect`、`POST /v1/jobs`（202）、lifespan 启动 Worker；本仓库另加 Bearer 认证、构件下载、任务分页、Workspace 路由 |
| `src/molbridge/cif.py` | exclude | 依赖 gemmi；本仓库在 `engine.py` 自写 token-stream 解析 |
| `src/molbridge/client.py` | exclude | Python 客户端，本仓库不需要 |
| `src/molbridge/editing.py` | exclude | OpenMM 键图编辑（rotate / set atom）；本仓库的编辑是 `tmol.edit`（堆积设计） |
| `src/molbridge/engines.py` | exclude | openmm/tmol 引擎注册表；本仓库只有 TMol |
| `src/molbridge/geometry.py` | exclude | 几何测量与 CSV 输出，本仓库无此功能 |
| `src/molbridge/inspection.py` | exclude | 本仓库自写 `parse()` / `inspect()` / `_validate_selectors()`：20 种标准氨基酸、严格精确选择器、身份 fail closed |
| `src/molbridge/mcp.py` | exclude | 本仓库自有 `agent.py`（stdio）与 `mcp_http.py`（Streamable HTTP），12 个工具 |
| `src/molbridge/models.py` | **adapt**（形状） | `services/tmol/server.py` 的 pydantic 模型（`Structure`、`ResidueRef`、`Replacement`、`Group`、`BatchInput`、`Task`，`extra="forbid"`）；不含上游的 OpenMM / Amber / 动力学 / 几何模型 |
| `src/molbridge/openmm_engine.py` | exclude | 计算依赖只有 TMol 与 PyTorch |
| `src/molbridge/packing.py` | **adapt** | `engine._pack()`、`engine._minimize(space="chi")`、`engine._gradients()`、`engine._neighbourhood()` |
| `src/molbridge/queue.py` | **adapt**（形状） | `services/tmol/storage.py` 与 `pool.py`：单 SQLite 所有者、`fcntl` 独占锁、原子领取、可杀 Worker；本仓库另加幂等键与 409、构件表、项目任务、保留与分页、超时与回收 |
| `src/molbridge/restraints.py` | exclude | OpenMM 约束 |
| `src/molbridge/tmol_engine.py` | **adapt** | `engine._score()` / `engine._pair_matrix()`、`engine._device()`、`services/tmol/worker.py` 的 CUDA 守卫与显存统计；不取的部分见「有意不同」 |
| `src/molbridge/worker.py` | **adapt**（形状） | `services/tmol/worker.py`：常驻子进程、stdout 帧式 JSON、结果回显请求摘要 |

### studio/

| MolBridge 文件 | 决策 | 落点 / 理由 |
| --- | --- | --- |
| `studio/index.html` | exclude | 上游自带 React Studio 前端；本仓库工作台（`src/`、`integrations/`）为自有实现 |
| `studio/package-lock.json` | exclude | 同上 |
| `studio/package.json` | exclude | 同上 |
| `studio/src/Analysis.tsx` | exclude | 同上；本仓库为 `src/components/tmol/TmolAnalysis.tsx` |
| `studio/src/Editor.tsx` | exclude | 同上 |
| `studio/src/bootstrap.ts` | exclude | 同上 |
| `studio/src/core.ts` | exclude | 同上 |
| `studio/src/main.tsx` | exclude | 同上 |
| `studio/src/model.ts` | exclude | 同上 |
| `studio/src/native-model.ts` | exclude | 同上 |
| `studio/src/native.css` | exclude | 同上 |
| `studio/src/native.tsx` | exclude | 同上 |
| `studio/src/protocols.ts` | exclude | 同上；本仓库协议为 `molstudio.compute/1` |
| `studio/src/scene.ts` | exclude | 同上 |
| `studio/src/score-theme.ts` | exclude | 同上；本仓库色标在 `src/tmol/` |
| `studio/src/style.css` | exclude | 同上 |
| `studio/tests/live.mjs` | exclude | 同上 |
| `studio/tests/model.test.ts` | exclude | 同上 |
| `studio/tests/native.mjs` | exclude | 同上 |
| `studio/tsconfig.json` | exclude | 同上 |
| `studio/vite.config.ts` | exclude | 同上 |

### tests/

| MolBridge 文件 | 决策 | 落点 / 理由 |
| --- | --- | --- |
| `tests/amber_roundtrip.py` | exclude | Amber / OpenMM 测试 |
| `tests/data/1BNA.pdb` | exclude | RCSB CC0 数据；本仓库未使用 |
| `tests/data/1CRN.pdb` | exclude | RCSB CC0 数据；本仓库用 RCSB 的 `1CRN.cif`（见上） |
| `tests/data/1UBQ.pdb` | exclude | RCSB CC0 数据；本仓库未使用 |
| `tests/data/4HHB.pdb.gz` | exclude | RCSB CC0 数据；本仓库未使用 |
| `tests/data/README.md` | exclude（参考） | 上游数据来源说明 |
| `tests/gradient_check.py` | exclude（参考） | 有限差分梯度检查思路；本仓库梯度由 `test_compute.py` 与固定参考比对 |
| `tests/live.sh` | exclude | 上游联调脚本 |
| `tests/molstar_roundtrip.mjs` | exclude | 上游前端往返测试 |
| `tests/pymol_roundtrip.py` | exclude | 上游 PyMOL 往返测试 |
| `tests/test_editing.py` | exclude | 上游测试；本仓库测试为 `services/tmol/test_*.py` 与 `src/tests/**` |
| `tests/test_integrity.py` | exclude | 同上 |
| `tests/test_mcp.py` | exclude | 同上；本仓库为 `test_mcp_http.py`、`test_agent.py` |
| `tests/test_service.py` | exclude | 同上；本仓库为 `test_server.py`、`test_acceptance.py` |
| `tests/viewer.mjs` | exclude | 上游查看器脚本 |

## 已 adapt 的具体点

上游行号以 `main@d2deaf5` 为准；本仓库落点以函数名标注。

| 做法 | MolBridge | MolStudio | 说明 |
| --- | --- | --- | --- |
| 残基对分解与一致性 | `tmol_engine.decompose()`（L29–92）：`pairs = matrix + matrix.T`、`scores = (pairs.sum(1) / 2)`、`abs(matrix.sum() - total) > 0.005 + abs(total) * 1e-4` 拒绝、上三角 top-k | `engine._score()`、`engine._pair_matrix()` | 同一约定与同一阈值；本仓库另加稀疏矩阵（阈值 0.05、最多 2048 对、`sum_intra + sum_pairs` 等于总分） |
| 堆积任务配方 | `packing.pack()`（L54–112）：`PackerTask` + `PackerPalette`、`disable_packing_by_block_mask`、`restrict_absent_name3s`、dunbrack / `FixedAAChiSampler` / `IncludeCurrentSampler`、`pack_rotamers(seed)` | `engine._pack()` | 同一上游配方；本仓库按 `blocks` 与 `design` 构造掩码，不做上游的 CYD 特判与 `chi_iterations` 二次最小化 |
| 壳层选择 | `packing.expand_shell()`（L16–35） | `engine._neighbourhood()` | 同一「选中残基周围 radius 内残基」的语义；本仓库用 `torch.cdist` 逐残基判定 |
| chi 最小化 | `packing.chi_min()`（L37–52）：`FoldForest.reasonable_fold_forest` + `MoveMap.set_move_all_sc_tors_for_blocks` + `run_kin_min` | `engine._minimize(space="chi")` | 同一上游调用；上游把冻结原子坐标拷回，本仓库不拷回，而是在无 chi 扭转时报 `The selected residues have no side-chain torsions to minimize`，并由回写后置条件用 `WRITEBACK_TOLERANCE = 2e-3` 判定冻结残基是否移动 |
| 笛卡尔最小化 / relax | `tmol_engine.tmol_task()`：`run_cart_min`、`tmol.fast_relax` + `CartesianRelaxMinimizer` | `engine._minimize(space="cartesian")`、`engine._relax()` | 同一上游调用；本仓库用 `task_operations` 冻结未选残基，并只读记录优化器已算出的 loss（`convergence`） |
| 梯度 | `packing.score_with_gradients()`（L113 起）：`autograd.grad` | `engine._gradients()` | 同一 autograd 路径；本仓库上报逐残基范数与总范数，不写 `gradients.csv` |
| CUDA 守卫与显存 | `tmol_engine.tmol_task()`（L100–108、L198–201）：`torch.cuda.is_available()` + `tmol.has_cuda()`、`reset_peak_memory_stats` / `max_memory_allocated` | `engine._device()`、`services/tmol/worker.py` | 同一守卫；不可用时启动失败，不降级到 CPU |
| 队列与进程池 | `queue.py`：`Worker`（L34）、`Queue`（L92），单 SQLite 所有者 + `fcntl` 锁 + 原子领取 + 可杀 Worker | `services/tmol/pool.py`、`services/tmol/storage.py` | 同一设计；本仓库另加幂等键、构件表、项目任务、保留与分页、超时与回收 |
| REST 形状 | `api.py`（`/v1/capabilities`、`/v1/inspect`、`POST /v1/jobs` 202、lifespan）、`models.py` | `services/tmol/server.py` | 同一路径形状；本仓库另加认证、构件、任务历史与 Workspace 路由 |
| Worker 协议 | `worker.py`：常驻子进程 + 帧式 JSON | `services/tmol/worker.py` | 同一做法；本仓库的结果回显请求摘要，API 据此拒收错配结果 |

## 有意不同（不得回退）

- **解析与身份**：本仓库自写 PDB 与 mmCIF token-stream 解析（拒绝非 loop 的 `_atom_site`、`_atom_site` 内的 `;` 多行值、重复 loop、歧义标识），并在计算前后校验引擎内残基身份，不符即 fail closed；上游用 gemmi 加自己的诊断。
- **batch**：本仓库逐输入计算并按内容去重（`duplicates`），不用上游按原子数分桶的 `PoseStackBuilder`。
- **不产生副作用文件**：不写 `residues.csv`、`pairs.csv`、`gradients.csv`、`mapping.json`；结果只在响应与构件里。
- **不提供的上游能力**：`interaction` 选择（`score_interactions`）、`initial_score` / `initial_weighted_terms`、progress 回调、OpenMM / Amber / 约束 / 几何 / 动力学。
- **编辑语义**：本仓库的 `tmol.edit` 是堆积设计（`replacements`、`shell_angstrom`），并带 `writeback{safe, reason, identity, notes, residues}` 后置条件；上游的键图编辑（rotate / set atom）不迁移。
- **依赖**：TMol 与 PyTorch 是唯一计算依赖；不引入 gemmi、openmm、pdbfixer、biotraj。

## 许可与署名

- 上游为 MIT。全文保留在 `services/tmol/LICENSE.MolBridge`，与上游 `LICENSE` 字节相同。
- `services/tmol/engine.py` 文件头与 `services/tmol/README.md` 标注来源（残基对计分与 `gly.pdb`）。
- 后续若从 MolBridge 复制任何代码或数据：保留版权与许可声明、在该文件头注明来源与上游版本、并在本文件的表格登记。

## 后续守卫

1. 不得新增 `molbridge`、`gemmi`、`openmm`、`pdbfixer`、`biotraj` 依赖；不得 `import molbridge`。
2. 新增的上游来源文件必须在本文件登记决策与落点。
3. 复核脚本（第一节）可随时重跑；出现新的字节相同文件或新的整段重叠时必须重新评估。

## 评论 #0 各项要求的落点

| 要求 | 落点 |
| --- | --- |
| MolBridge 只作源码参考 | 本文件；`services/tmol/requirements.txt` 无上游依赖；仓库内无 `import molbridge` |
| 文件级 copy / adapt / exclude 计划与许可 | 本文件；`services/tmol/LICENSE.MolBridge` |
| 自带 Python 后端、API、任务生命周期、依赖与部署 | `services/tmol/{engine,server,pool,worker,storage,workspace,agent,mcp_http,credentials}.py`、`requirements.txt`、`deploy/molstudio-tmol.service`、`deploy/provider.env`、`docs/tmol-deploy.md` |
| 本地 CPU 默认、GPU 可选 | `pool.devices()` 默认 `cpu`；`TMOL_DEVICES=cuda:0` 可选；无 CUDA 时 cuda:0 启动失败（`test_acceptance.NoSilentDowngradeTest`），CUDA 验收独立成类（`test_acceptance.CudaAcceptance`） |
| 保留面板、径向菜单、命令、能量可视化 | `src/components/tmol/{TmolPanel,TmolWheel,TmolAnalysis,CompareViewport}.tsx`、`src/components/tmol/useTmolWheel.ts`、`src/commands/handlers/tmol.ts`、`src/tmol/analysis.ts` |
| 统一 revision、结果、溯源与 Undo/Redo | `src/tmol/revisions.ts`（已校验修订历史）、`src/tmol/textPool.ts`、`src/commands/handlers/tmol.ts` 的 `undo` / `redo` / `show` / `revisions`、`src/tmol/export.ts`（导出带来源）、`src/workspace.ts`（冲突保留本地草稿） |
| scoring / repacking / minimization / mutation 的真实 TMol 集成测试 | `services/tmol/test_compute.py`（`TMOL_LIVE=1` 固定参考：score、gradients、repack、minimize、relax、edit、batch）、`services/tmol/test_upstream_reference.py`（不 import 引擎的上游参考与构件复算）、`test_server.py`、`test_mcp_http.py`、`test_acceptance.py` |

## 限制

- 本计划只覆盖上游 `main@d2deaf5` 的 80 个文件；`studio/**` 与 `docs/**` 按路径与用途判定为 exclude，没有逐行审阅内容（字节相同判定已覆盖全部 80 个文件，结果仍只有两处 copy）。
- 未与上游作者另行确认授权范围；依据是仓库内的 MIT `LICENSE`。
- 上游默认分支后续变更不在本计划内；复核时以当时 tree 为准。

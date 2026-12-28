# TMol 工具（左工具轨扩展）

> 独立服务、嵌入 SDK 与 MCP 实测步骤见 [服务说明](../services/tmol/README.md)。下文记录浏览器端客户端；后端契约以协议 `molstudio.compute/1` 为准。

> 代码：`src/tmol/**`、`src/components/tmol/**`、`src/commands/handlers/tmol.ts`
> 测试：`src/tests/unit/tmol-*.test.ts(x)`

TMol（[RosettaCommons/tmol](https://github.com/RosettaCommons/tmol)）是基于 PyTorch 的 Rosetta 能量/堆积引擎（Python + C++），**无法在浏览器内运行**。MolStudio 自带原生 Python 服务 `services/tmol`（REST、stdio MCP 与回环 HTTP MCP），计算、任务生命周期、依赖与部署都由本仓库负责，**不依赖 MolBridge 运行时**；MolBridge 只作为残基对计分与 `gly.pdb` 样例的来源保留（见 `services/tmol/LICENSE.MolBridge` 与[迁移计划](molbridge-migration.md)）。浏览器端通过 REST 与该服务通信，协议标识为 `molstudio.compute/1`；命令层在提交前校验后端声明的协议，不符即拒绝（`Unsupported provider protocol '…' ; MolStudio speaks molstudio.compute/1.`）。

未配置后端时，工具明确显示「No backend configured」并且完全惰性：不发任何请求，不产生任何演示数据。

## 1. 能做什么

| 动作 | 任务 operation | 说明 |
| --- | --- | --- |
| Score | `tmol.score` | 只读：beta2016 总分、加权项、逐残基分解、top 残基对。不改变坐标，不新增修订。 |
| Gradients | `tmol.gradients` | 只读：逐残基梯度范数与总梯度范数。 |
| Repack | `tmol.repack` | 侧链旋转异构体重堆积；`residues=` 限定残基，`all=true` 全部（缺省即全部）。 |
| Minimize | `tmol.minimize` | 能量最小化（`space=cartesian\|chi`、`iterations=`，可选 `residues=`/`all=`）。 |
| Relax | `tmol.relax` | 快速松弛（`repeats=`、`iterations=`，可选 `residues=`/`all=`）。 |
| Mutate | `tmol.edit` | 点突变 + 重堆积（`mutations=`，`shell=` 或 `residues=`/`all=`，二者互斥）。 |

输出：

- 结果表写入**现有 Results 面板**（与 `src/commands/handlers/analysis.ts` 相同的 `makeResult` / `addResult` 路径）：能量项表、逐残基表（行可点选/聚焦）、残基对表。每张表的 provenance 记录**实际运行的 operation**，不是固定的 `tmol.score`。
- 编辑类任务返回 `final.pdb` / `final.cif` 构件；只有服务端判定 `writeback.safe` 且构件 SHA-256 校验通过后才会替换场景中显示的结构。
- 每次任务是一个独立的 undo 步骤（命令层事务）。

## 2. 指向后端

三种方式（后写入者胜）：

1. **面板**：TMol 面板 → Backend 输入框 → Save。地址保存在浏览器本地（`localStorage['molstudio.tmol.backendUrl']`），并立即 ping 一次 `/v1/capabilities`。
2. **命令**：`tmol backend http://127.0.0.1:8000`；`tmol backend off` 清除。
3. **构建期默认值**：`VITE_TMOL_BACKEND_URL`（未本地保存时使用）。

要求：后端需允许该来源的 CORS（`Access-Control-Allow-Origin`、`Idempotency-Key` 头）。地址必须是 `http(s)`，其余协议会被拒绝。

面板状态行含义：未配置 / Checking… / `<version> · <device> · N operations` / 不可达原因。

## 3. 命令表面

```
tmol <score|gradients|repack|minimize|relax|mutate|batch|attach|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color|jobs|compare> [object[, key=value ...]]
```

| 动词 | 作用 |
| --- | --- |
| `score` / `gradients` / `repack` / `minimize` / `relax` / `mutate` | 提交任务（inspect → submit → 长轮询）。 |
| `batch [obj, obj, …]` | 一个**只读**操作跑多个输入（`action=score\|gradients`）；按后端 `max_batch`/`max_atoms` 与可选 `atoms=` 预算分批，内容相同的结构只算一次、每个重复位置都指向同一结果，超过原子上限的输入被点名而不提交。编辑类操作永不入批（每个构件都要各自决定是否回写）。 |
| `attach <job_id>` | 导入一个已完成的 Score 任务结果（要求结果带输入摘要且与当前结构一致）。 |
| `inspect [object]` | 只做预检（`POST /v1/inspect`），不提交任务；blockers 会写进消息与 warnings。 |
| `capabilities` | 读取并缓存后端能力。 |
| `backend [<url>\|off]` | 查看/设置/清除后端地址。 |
| `cancel` | 取消正在运行的任务（命令事务随之回滚）。 |
| `undo` / `redo` / `show <object>, revision=<n>` | 在修订历史中切换显示版本（切换前重新校验 SHA-256）。 |
| `revisions [object]` | 列出修订。 |
| `color [object[, range=<v>]]` / `color off[, object]` | 按逐残基分数着色 / 还原。 |
| `jobs [limit=, offset=, state=]` | 读取后端自己的任务历史（`GET /v1/jobs`），分页、可按状态过滤。 |
| `compare <object>, revision=<n>[, range=<v>][, mode=<exploratory\|controlled>]` | 把**当前显示的修订**与另一个修订逐残基比较并推出一张结果表；两侧方法不同即拒绝。纯本地读取，不需要后端。 |

对象参数省略时：只有一个对象就用它；否则用 `(sele)` 唯一命中的对象；否则报错并列出对象名。

| 选项 | 适用动词 | 含义 |
| --- | --- | --- |
| `seed=<uint32>` | 全部任务 | 随机种子（缺省 `1`）。 |
| `residues=[A:25, B:102A]`（别名 `repack=`） | repack / minimize / relax / mutate | 限定可动残基；带插入码的残基必须写全（`B:102A`）。 |
| `all=true`（别名 `repack_all=`） | repack / minimize / relax / mutate | 全部残基；与 `residues` 互斥。 |
| `shell=<Å>` | mutate | 堆积壳半径（0–30）；与 `residues`/`all` 互斥。 |
| `space=cartesian\|chi` | minimize | 最小化空间。 |
| `iterations=<n>` | minimize / relax | 迭代上限（1–100000）。 |
| `repeats=<n>` | relax | 松弛重复次数（1–8）。 |
| `mutations=[A:25:VAL, B:30:LEU]`（别名 `substitutions=`） | mutate | 替换列表；也接受 `A25V` / `A25VAL` 紧凑写法（紧凑写法不支持插入码）。 |
| `format=pdb\|cif` | 全部任务 | 请求的构件格式；缺省**跟随输入格式**，mmCIF 不会被静默降级为 PDB。 |
| `idempotency=<key>` | 全部任务 | 显式 Idempotency-Key。 |
| `range=<v>` | color / compare | 固定对称色标；缺省取数据最大绝对值（compare 缺省取 Δ 的最大绝对值）。 |
| `revision=<n>` | show / compare | 要显示或比较的修订号。 |
| `mode=exploratory\|controlled` | compare | 缺省 `exploratory`：device、seed、tmol / torch 版本与编号权威不同的配对照常比较，差异写成 notes；`controlled` 要求这些也一致，且两侧残基身份都由 provider 验证过，否则整张表被拒绝（`not a like-for-like comparison`）。 |
| `action=score\|gradients`（别名 `operation=`） | batch | 批内操作；只读，编辑类操作被拒绝。 |
| `atoms=<n>`（别名 `budget=`、`max_atoms=`） | batch | 单个任务携带的原子预算（客户端策略，语义为「累加不超过」）；缺省不设预算，只受后端 `max_batch`/`max_atoms` 约束。 |
| `limit=<1..100>` / `offset=<n>` / `state=<queued\|running\|succeeded\|failed\|cancelled>` | jobs | 分页与状态过滤（缺省 20 / 0 / 不过滤）。 |

不适用的选项会明确报错（例如 `tmol score, x, shell=8` → “option 'shell' does not apply to score. score accepts: seed, format, idempotency.”），不会静默忽略。`chi=` 不再是选项：重堆积采样由 `seed` 决定。

**注册用 spec**（`src/commands/handlers/tmol.ts` 导出 `tmolCommandSpec`；`src/commands/registry.ts` 由他人维护，集成时把该条目加入 `COMMAND_SPECS`，并在 `docs/support-matrix.md` 补一行）：

```ts
{
  name: 'tmol',
  usage: 'tmol <score|gradients|repack|minimize|relax|mutate|batch|attach|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color|jobs|compare> [object[, key=value ...]]',
  summary: 'Run Rosetta TMol jobs (score, gradients, repack, minimize, relax, mutate) on the MolStudio provider; an edit only replaces the displayed structure when the provider proves the residue mapping and the artifact passes a SHA-256 check.',
  compatibility: 'extension',
  phase: 'extension',
}
```

## 4. 客户端 API（`src/tmol/client.ts`）

```ts
const client = new TmolClient({ baseUrl, fetch?, timeoutMs?, headers? });

client.request(path, method, body?, idempotencyKey?, signal?): Promise<unknown>
client.capabilities(): Promise<TmolCapabilities>                     // GET  /v1/capabilities
client.inspect(structure, inputFormat = 'pdb'): Promise<TmolInspectReport> // POST /v1/inspect
client.submit(task, idempotencyKey?): Promise<string>                // POST /v1/jobs
client.status(jobId, waitSeconds = 2, signal?): Promise<TmolJobStatus> // GET /v1/jobs/{id}?wait_s=2
client.jobs({ limit?, offset?, state? }): Promise<TmolJobPage>       // GET  /v1/jobs?limit=&offset=&state=
client.cancel(jobId): Promise<void>                                  // POST /v1/jobs/{id}/cancel
client.artifact(jobId, name, expectedSha256): Promise<{ text, sha256 }>
client.submitBatch(task, idempotencyKey?): Promise<string>           // POST /v1/jobs（tmol.batch）
client.execute(task, { signal, onProgress, onJobId, idempotencyKey, waitSeconds, maxPollMs })
client.executeBatch(task, { … })                                     // submitBatch + 长轮询，解析 batch 结果
```

- 响应解析是具名函数，便于单测：`parseCapabilities()`、`parseInspect()`、`parseJobStatus()`、`parseBatchResult()`。
- `jobs()` 的 `limit` 夹到 1..100、`offset` 不小于 0；`state` 只接受五种任务状态；页内每条只读 `job_id / state / operation / created / finished / attempts / device / cache_hit / error`，缺字段留空而不猜。
- `executeBatch()` 与 `execute()` 共用同一个 `awaitTerminal()`：只有 `succeeded` 才 resolve。

- `fetch` 可注入（构造函数或 `setTmolFetch()`），测试完全不联网。
- 超时与取消覆盖完整响应周期：`request()` 的超时计时器与外部 `signal` 监听一直保持到响应体 `text()` 读取、JSON 解码与 `TmolHttpError` 抛出完成之后（`finally` 中清理），因此响应头到达后 body 停滞同样会超时或被取消。超时抛 `TmolError`（消息含 `timed out after <ms> ms`），外部取消抛 `TmolCancelledError`，HTTP 错误仍抛原样 `TmolHttpError`（保留 `status`/`body` 供 stale 检测使用）。
- 长轮询余量：`status(jobId, waitSeconds)` 的 `waitSeconds` 仍夹到 `[0, 30]`。当构造函数未显式传入 `timeoutMs`（使用默认 30 秒）且 `wait > 0` 时，若 `wait * 1000 + LONG_POLL_MARGIN_MS`（5 秒，从 `client.ts` 导出）超过默认超时，本次请求超时自动放宽到该值（如 `waitSeconds=30` → 35 秒），避免服务端满窗口返回时与客户端零网络余量同时超时；显式传入的 `timeoutMs` 绝不放大。
- `execute()` = inspect → submit → 长轮询；只有 `succeeded` 才 resolve，其余抛错。
- 错误类型：`TmolHttpError`（含状态码）、`TmolBlockedError`（预检拒绝，带 blockers）、`TmolJobError`、`TmolCancelledError`（后端已确认取消）、`TmolCancelUnconfirmedError`（**后端没有确认取消**，任务可能仍在运行）、`TmolIntegrityError`（构件摘要不符）。
- 取消不是尽力而为：`/cancel` 返回非 2xx（且不是 404/409「任务已结束」）时抛 `TmolCancelUnconfirmedError`，调用方因此**不会**把任务说成已停止。
- 摘要用 WebCrypto：`sha256Hex()`（`src/tmol/sha256.ts`）。上下文缺少 `crypto.subtle` 时直接报错，绝不回退到弱哈希。
- 绑定 Workspace（`src/tmol/workspace.ts` 的 `binding`）时，`tmol.score` 改走项目端点，并要求输入文本摘要与共享结构一致，否则报 `Workspace input or provider changed`。

### 任务形状

```ts
{
  operation: 'tmol.score' | 'tmol.gradients' | 'tmol.repack' | 'tmol.minimize'
           | 'tmol.relax' | 'tmol.edit' | 'tmol.batch',
  seed: number,                 // 每个任务都带
  structure: string,            // 原始输入文本
  input_format: 'pdb' | 'cif',
  output_format: 'pdb' | 'cif',
  replacements?: { chain, resi, to }[],        // tmol.edit
  repack?: { chain, resi }[],                   // repack / minimize / relax / edit
  repack_all?: boolean,
  shell_angstrom?: number,                      // tmol.edit
  groups?: { name, residues: { chain, resi }[] }[], // score / gradients
  space?: 'cartesian' | 'chi',                  // minimize
  max_iterations?: number,                      // minimize / relax
  num_repeats?: number,                         // relax
  batch_operation?: …, inputs?: { structure, input_format }[] // tmol.batch
}
```

服务端按 operation 判定参数是否适用：不适用的参数直接拒绝（422），值等于默认值的参数视为惰性。`tmol.repack` / `minimize` / `relax` 不给选择器时默认全部残基；`tmol.edit` 默认只打包被替换的残基。

### 后端契约（`molstudio.compute/1`）

| 端点 | 请求 | 响应（读取字段） |
| --- | --- | --- |
| `GET /v1/capabilities` | — | `version`、`operations[]`、`tmol_device`、`ready`、`workers[]`、`formats[]`、`protocol`、`max_residues`、`max_atoms`、`max_batch` |
| `POST /v1/inspect` | `{ structure, input_format }` | `ok`、`blockers[]`、`atom_count`、`residue_count`、`chains[]`、`identity`（`auth` 或 `label`） |
| `POST /v1/jobs` | 任务 + `Idempotency-Key` 头 | `job_id`；契约或选择器错误返回 422 |
| `GET /v1/jobs?limit=&offset=&state=` | — | `{ total, limit, offset, jobs[{ job_id, state, operation, created, finished, attempts, error, device, cache_hit }] }`，最新在前 |
| `GET /v1/jobs/{id}?wait_s=2` | — | `state`（queued/running/succeeded/failed/cancelled）、`progress`、`message`、`error`、`result` |
| `POST /v1/jobs/{id}/cancel` | — | 任务行 |
| `GET /v1/jobs/{id}/artifacts/{name}` | — | 构件字节 + `X-Artifact-SHA256` 头 |

单操作 `result`：`operation`、`input_sha256`、`input_format`、`seed`、`device`、`tmol`、`torch`、`parameters{…}`（该 operation 接受的全部参数，未给出者按默认值回显）、`identity{authority, verified, reason}`、`total_score`、`score_function`、`terms[{name,value,weight}]`、`residues[{chain,resi,resn,ins_code,auth_chain,auth_seq,label_chain,label_seq,block,score}]`、`pairs[{a,b,score}]`、`groups[{name,kind,residues,score}]`、`gradients[{…,gradient}]` + `total_gradient_norm`、`writeback{safe,reason,identity,notes,residues}`、`artifacts[{name,sha256,size}]`、`pair_matrix{size,threshold,kept,total,truncated,sum_kept,sum_pairs,sum_intra,entries:[[i,j,value]]}`、`convergence{kind,runs:[{index,iterations,evaluations,points:[[step,best]]}],truncated}`、`peak_rss_bytes`、`peak_allocated_bytes`、`compute_ms`、`parse_ms`。

`result` 的解析是宽松的，但信任规则不是：`writeback` 缺失或 `safe !== true` 时命令层拒绝写入场景并报错（`the provider refused to write the result back (…)`）。

`resi` / `chain` 接受字符串或数字（数字按十进制文本读取），缺失时才丢弃该残基。

## 5. 修订历史与校验

- 每个对象第一次参与任务时，把输入结构记为 `v1 Input`。
- 每次**编辑**任务（repack / minimize / relax / mutate）在构件校验通过后追加一条修订，并替换场景中的对象（保留对象 id、表示、颜色、标签）。
- **只读**任务（score / gradients）不追加修订，也不改动坐标。
- `undo` / `redo` / `show` 切换前会重新计算所存文本的 SHA-256 并与记录的摘要比对；不一致则报错且**不改动场景**。
- `undo` / `redo` / `show` 还要求**当前显示的对象仍等于历史当前修订的文本**。对象在工具之外被改动过（重新载入、`h_add`、其他命令改写 `sourceText`）时拒绝切换，因为切换会静默丢掉那次改动；重跑任务即可开始新的历史。
- 替换对象源时，按 `chain:resi:name` 重映射该对象的表示掩码、原子颜色、`rep_color` 与标签（原子键含残基名，突变后残基名变化会让这些状态全部失效），无法映射到新结构的键被丢弃。
- 每个对象最多保留 12 条修订（`TMOL_HISTORY_LIMIT`），旧的从头部丢弃，修订号保持稳定。
- 面板的 Revisions 区块按**版本树**渲染（`revisionTree()`）：分支缩进、父修订写在 title 里、已通过 SHA-256 校验的修订带标记；点击任一节点走 `tmol show, <object>, revision=<n>`。
- 修订文本按**内容**去重（`src/tmol/textPool.ts`，`internStructureText()`）：字节相同才共享同一实例，池上限 32 条、最久未用先淘汰（`TMOL_TEXT_POOL_LIMIT`）；淘汰后各修订仍持有自己的引用，只是失去共享。
- **结果按修订归档**：每个修订一条快照，键为 `resultKey(objectId, revisionIndex)`；每个对象最多保留最近 8 个修订的结果（`TMOL_RESULT_LIMIT`），更旧的修订先被丢弃，被丢弃的结果只是不再可比。面板与命令 `tmol compare` 读的都是「显示中的那个修订」的结果，undo 之后不会把另一个修订的数字留在结构旁边。

## 6. 分数着色（不改 Mol* 适配层）

`tmol color` 把逐残基分数写进 MolStudio 现有的原子颜色状态（`state.colors`），因此走的是既有着色管线：

- 蓝色 = 负值（稳定），红色 = 正值（不稳定），零 = 中性灰（`#d4d4d8`）。
- 对称色标：缺省取数据最大绝对值，`range=<v>` 固定。
- 着色前会快照被覆盖的原子颜色；`tmol color off` 还原（原本无颜色的原子直接删除颜色）。
- 分数来自该对象最近一次任务；若对象修订已变化则拒绝着色并要求重跑。
- 对象当前没有任何表示时给出提示（颜色要等表示显示后才可见）。

## 7. 分析视图（`src/components/tmol/TmolAnalysis.tsx`）

面板在 Revisions 之后渲染**当前显示修订**的分析区。所有派生视图由 `runAnalysisRequest()`（`src/tmol/analysis.ts`）在 Web Worker 中构建（`src/tmol/analysis.worker.ts` + `analysisClient.ts`）；平台没有 module worker 时同一纯函数在主线程执行，数字不变。

- 摘要行：operation、`score_function`、总分、device、seed、tmol 版本、parse / compute ms、峰值 RSS（`formatBytes()`）。
- 逐残基能量图（`tmol-energy-chart`）：最多画 400 根柱，超出时写明「前 400 / 共 N」，其余由表格分页可达；不静默截断。
- 逐残基梯度范数图（`tmol-gradient-chart`）与总梯度范数。
- 稀疏残基对（`tmol-pair-matrix`）：只列服务端保留的对（`kept / total`，截断有标记），按 |值| 取最强的 200 个，并给出 pairs / intra / kept 三项和与阈值。
- 收敛曲线（`tmol-convergence`）：每次 run 一条折线，标注迭代数、评估数与起止值。
- 加权分项表（`tmol-terms`）与逐残基表（`tmol-residue-table`，每页 25）。
- **联动**：悬停任一柱、单元格或表行 → 同一残基在表格、序列栏（视图状态 `hovered`）与结构（瞬时 X-ray 高亮）同时高亮；`studioApi.highlightResidues()` 是唯一入口，结构与序列不会各说各话。悬停不改动选区。
- **固定色标**：每个视图一个对称色标（`symmetricRange()`），同一视图里同一颜色永远代表同一量级。
- **导出**（`src/tmol/export.ts`）：`Export residues (CSV)` / `Export result (JSON)`，文件名 `<object>_<operation>_residues.csv` 与 `<object>_<operation>.json`。来源行（object、operation、score_function、total_score、device、seed、input_sha256、tmol、torch、job_id、revision、object_id、exported_at）写在 CSV 的 `# ` 注释头与 JSON 的 `provenance` 里；后端没给的字段留空，不猜。

## 8. 修订比较与第二视口

- 面板比较控件（`tmol-compare-revision` + `tmol-compare-mode` + `tmol-compare-range`）：选另一个修订、选比较模式，并可固定 Δ 色标（缺省取 Δ 的最大绝对值）。控件在分析重建期间保持渲染，不会从指针下消失。
- `compareResults()`（`src/tmol/analysis.ts`）：两侧必须是同一 `score_function` 与同一 `operation`，否则 `comparable=false` 并给出原因，比较表与第二视口都拒绝。
- **探索性与受控**（`mode=`）：缺省 `exploratory` 保留 device、seed、tmol / torch 版本与编号权威不同的配对，把每一项差异写成 notes 显示在方法行下面。`controlled` 只有在两侧都满足下列全部条件时才成立：provenance 完整（device、seed、tmol、torch 缺任一项即为缺失，不算相等）、`identity.verified` 为真且编号权威相同、回显的 `parameters` 规范化后整体一致、两侧残基在完整标识（权威、链、序号、插入码）上无重复且顺序一一对应。任何一条不满足，比较会降级为 `exploratory`（`mode` 字段如实写成 `exploratory`）并被拒绝（`comparable=false`），每一条原因写入 `reasons`，绝不标记为 `controlled`。
- 比较表（`tmol-comparison-table`）：Residue / v{base} / v{other} / Δ，每页 25，Δ 带固定色标的色块；序列变化（`A → B`）、新增与缺失的残基在行内标出，构象变化不标。
- 方法行（`tmol-comparison-method`）写明两侧修订、score function、operation、模式、Δ 色标与总分变化；不可比时给出 `role="alert"` 的原因。单位说明（`tmol-comparison-caveat`，`REU_CAVEAT`）**始终**显示：REU 是 provider 报告的能量函数的计分单位，不是实验 ΔG，也不是结合亲和力。
- **第二视口**（`src/components/tmol/CompareViewport.tsx` + `src/tmol/compareViewport.ts`）：主视口继续显示当前修订，第二视口（第二个 `ViewerPort` 实例，`COMPARE_OBJECT_ID = 'tmol-compare'`）显示被固定的那个修订，着色用同一套 Δ 色标，所以同一个颜色在表与两个结构里含义一致；`Match camera` 用主视口相机快照对齐。主场景不被写入。
- 命令 `tmol compare <object>, revision=<n>[, range=<v>][, mode=<exploratory\|controlled>]`：与面板同一套判定，往 Results 面板推一张 `TMol compare v{a} vs v{b}` 结果表（provenance 记录 `action=compare`、`mode` 与两侧修订号）。纯本地读取，不需要后端。

## 9. 任务历史与性能

- **任务历史**：面板 Provider job history 区块带状态过滤、Refresh 与上一页/下一页（每页 10 条），全部走命令层 `tmol jobs, limit=10, offset=…, state=…`；未配置后端时整块惰性（`Not read yet.`），不发请求。
- **预热**：后端 Worker 启动即预热原生运行时，`/v1/capabilities` 的 `workers[].warmup{ok, error, ms}` 如实上报，面板状态行显示；预热失败不会被当作成功。
- **按规模批处理**：`planBatches()` 用后端 `max_batch`、`max_atoms` 与可选 `atoms=` 预算分批（累加不超过预算），内容相同的输入合并为一次计算，超限输入点名而不提交。
- **分页**：分析表每页 25、图最多 400 根柱、对矩阵最多 200 格（被截断的部分都写明）；任务历史由后端分页。
- **结构去重与结果上限**：见 §5。
- **Web Worker**：`requestAnalysis()` 永不 reject；worker 启动失败或抛错时回退主线程并停止再问同一个 worker。

## 10. 径向菜单

TMol 面板打开时，在 3D 视图里右键点击残基会打开径向菜单（`src/components/tmol/TmolWheel.tsx`，由另一位同事维护）而不是标准右键菜单：

- 四个动作：Score / Repack / Minimize / Mutate（Gradients 与 Relax 目前只在面板与命令中）。
- 目标残基由菜单标题（`ASP A:25`）与序列视图解析；**存在歧义（多个对象含同一残基）时动作全部禁用**，不做猜测。
- 未配置后端或有任务在跑时同样禁用。
- Score / Repack / Minimize 直接以面板当前设置执行；Mutate 只把残基带进面板（目标残基类型由用户选择），不会替用户决定。
- **参数预览**：悬停或聚焦任一扇区时，在轮盘旁显示该动作的参数预览（`data-testid="tmol-wheel-preview"`，`role="status"`），不改变任何状态；预览是轮盘的兄弟节点，不放进扇区或中心按钮里。位置自适应：下方放不下时翻到上方。

## 11. 限制与边界

- 后端限制：单模型不对称单元、≤ 10,000 原子、≤ 1,024 残基、`tmol.batch` ≤ 16 个输入。原子数超限在提交前就会报错。
- 发送的结构：PDB 与 mmCIF 对象原样发送 `sourceText`（mmCIF 走服务端原生解析，保留 auth/label 与插入码）；其他格式按原子序列化为 PDB（`src/tmol/pdbText.ts`），链名超过 1 字符或残基名超过 3 字符时明确报错。
- 带 Superpose 拟合的对象**拒绝**任何任务与修订切换（请先 Restore coordinates）。
- 构件必须是 PDB/mmCIF；`tmol.score` / `tmol.gradients` 不返回构件时不会改动场景。
- 回写被拒绝的典型原因：`PDB cannot carry label numbering`（label 权威 + PDB 输出）、构件残基数或编号与输入不一致、引擎内残基身份未通过校验。
- 工具历史是工具自己的（面板里的 undo/redo），与全局 `undo`/`redo` 相互独立。
- 内存边界：修订 12 条 / 对象、结构文本池 32 条、每对象最近 8 个修订的结果；被淘汰的内容只是不再显示或不再可比，不会算错。
- 第二视口只显示被固定的修订，不参与选择、命令与 Undo/Redo；方法不同的比较在表与视口里都被拒绝，`mode=controlled` 拒绝得更多（见 §8）。
- **任务运行期间场景被改动**：命令事务的 `ctx.state` 是提交前克隆的私有工作副本，看不到并发提交（另一个命令、PyMOL 点击、载入）。会话因此维护提交纪元（commit epoch，每次写入 `domain` 都自增）：任务结束后命令层先用 `ctx.isStale()` 快速失败（“the scene changed while the job ran; nothing was changed”，不下载构件、不写回），会话层的 `flush()` 也会拒绝写入被超越的工作副本——宁可丢掉该批次的部分改动，也不覆盖已提交的状态。

异质组分的运行时策略与支持矩阵（#26 PR-F1）见 [TMol 组分支持矩阵](tmol-component-support.md) §0（其中 §1–§4 保留 F0 未改 `engine.py` 时的基线实测）：标准蛋白全部操作不变；严格双射且原子身份核验通过的规范 DNA（`DA/DC/DG/DT`，单独或与蛋白共存）以及蛋白复合物中的单物种冻结 `ZN`/`CA` 离子仅支持 `score`/`gradients`，异质组分上的 `repack`/`minimize`/`relax`/`edit` 一律以明确原因拒绝；水、配体（如 MK1）、辅因子（HEM/ATP）、修饰残基（MSE/SEP/PTR）、RNA 及其他离子（CL/NA/MG、混金属、DNA+离子）在解析/预检阶段以保留旧基串并附具体原因的信息拒绝（REST 422 或 `inspect` `ok:false`），绝不静默丢弃后返回冒充复合物的分数。异质分数带 `score_scope`/`energy_coverage`/`score_caveat`：数值为映射后位势的 REU 势能量（不含溶剂水），**不估计复合物结合热力学**（`not a binding affinity`）；虚拟 `V*` 原子不外泄，mmCIF 输出保留源 `_struct_conn` `metalc` 配位记录并通过写回核验。前端 `src/tmol/`（types/client/analysis）解析 `componentSupport`、异质覆盖元数据与后端错误原因，`tmol score` 命令与面板后台打分均原样提交 `sourceText`（保留 HETATM）；面板内专门的异质覆盖卡片展示由 TMOL-UI 合并后的后续工作承接。

## 12. 测试

```bash
npx vitest run src/tests/unit/tmol-*.test.ts src/tests/unit/tmol-*.test.tsx
```

全部使用假 `fetch`，无网络访问：客户端生命周期与协议校验、参数语法、PDB 序列化往返、修订历史、命令处理器（无后端 inert、只读保坐标、构件校验通过/失败、writeback 拒绝、undo/redo、颜色、batch 分批与逐修订结果、compare 判定）、分析视图与比较（`tmol-analysis*`）、worker 与回退路径（`tmol-analysis-worker`）、文本池（`tmol-text-pool`）、第二视口（`tmol-compare-viewport*`）、面板与径向菜单目标解析（`tmol-panel.dom`、`tmol-wheel.dom`）。真实计算与固定参考结果见 [服务说明](../services/tmol/README.md) 与 `services/tmol/test_compute.py`；规模、排队、内存与数值偏差报告见 [测试、验收与排障](tmol-testing.md) 的压力测试一节。

真实浏览器 + 真实 provider 的端到端套件是 `tests/e2e/tmol-provider.spec.ts`（默认跳过，`E2E_TMOL=1` 开启；`E2E_TMOL_PYTHON` 指定带 tmol / torch / uvicorn / httpx 的 Python）。它自己拉起 provider（独立数据目录、令牌、8788 端口）与 Vite 开发服务器（`/compute` 代理注入令牌），通过面板与命令栏驱动，核对 provider 任务历史、analysis worker 构建的视图、修订比较与第二视口、回写后的 undo/redo，以及回写被拒时场景不变；数字对照 `services/tmol/fixtures/upstream_reference.json`（上游 TMol 独立生成）与 `fixtures/reference.json`。命令与验收标准见 [测试、验收与排障](tmol-testing.md) 第二节。

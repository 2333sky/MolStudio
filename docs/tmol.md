# TMol 工具（左工具轨扩展）

> 独立 Score 服务、嵌入 SDK 与 MCP 实测步骤见 [Score v1](../services/tmol/README.md)。下文记录 PR #11 的兼容客户端，编辑操作需要另行支持。


> 代码：`src/tmol/**`、`src/components/tmol/**`、`src/commands/handlers/tmol.ts`
> 测试：`src/tests/unit/tmol-*.test.ts(x)`

TMol（[RosettaCommons/tmol](https://github.com/RosettaCommons/tmol)）是基于 PyTorch 的 Rosetta 能量/堆积引擎（Python + C++），**无法在浏览器内运行**。MolStudio 自带原生 Python 服务 `services/tmol`（REST、stdio MCP 与回环 HTTP MCP），计算、任务生命周期、依赖与部署都由本仓库负责，**不依赖 MolBridge 运行时**；MolBridge 只作为残基对计分与 `gly.pdb` 样例的来源保留（见 `services/tmol/LICENSE.MolBridge`）。浏览器端通过 REST 与该服务通信，协议标识为 `molstudio.score/1`。

未配置后端时，工具明确显示「No backend configured」并且完全惰性：不发任何请求，不产生任何演示数据。

## 1. 能做什么

| 动作 | 任务 operation | 说明 |
| --- | --- | --- |
| Score | `tmol.score` | 只读：beta2016 总分、加权项、逐残基分解、top 残基对。不改变坐标，不新增修订。 |
| Repack | `tmol.edit` | 旋转异构体重堆积（`shell_angstrom` / `chi_iterations`）。 |
| Minimize | `tmol.minimize` | 能量最小化（`space=cartesian\|chi`、`max_iterations`）。 |
| Mutate | `tmol.edit` + `substitutions` | 点突变 + 重堆积。 |

输出：

- 结果表写入**现有 Results 面板**（与 `src/commands/handlers/analysis.ts` 相同的 `makeResult` / `addResult` 路径）：能量项表、逐残基表（行可点选/聚焦）、残基对表。
- 编辑类任务返回 `final.pdb` / `final.cif` 构件；**只有 SHA-256 校验通过后才会替换场景中显示的结构**。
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
tmol <score|repack|minimize|mutate|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color> [object[, key=value ...]]
```

| 动词 | 作用 |
| --- | --- |
| `score` / `repack` / `minimize` / `mutate` | 提交任务（inspect → submit → 长轮询）。 |
| `inspect [object]` | 只做预检（`POST /v1/inspect`），不提交任务；blockers 会写进消息与 warnings。 |
| `capabilities` | 读取并缓存后端能力。 |
| `backend [<url>\|off]` | 查看/设置/清除后端地址。 |
| `cancel` | 取消正在运行的任务（命令事务随之回滚）。 |
| `undo` / `redo` / `show <object>, revision=<n>` | 在修订历史中切换显示版本（切换前重新校验 SHA-256）。 |
| `revisions [object]` | 列出修订。 |
| `color [object[, range=<v>]]` / `color off[, object]` | 按逐残基分数着色 / 还原。 |

对象参数省略时：只有一个对象就用它；否则用 `(sele)` 唯一命中的对象；否则报错并列出对象名。

| 选项 | 适用动词 | 含义 |
| --- | --- | --- |
| `seed=<uint32>` | 全部任务 | 随机种子（缺省 `1`）。 |
| `shell=<Å>` | repack / mutate | 堆积壳半径（0–30）。 |
| `chi=<n>` | repack / mutate | chi 采样迭代数（1–1000）。 |
| `space=cartesian\|chi` | minimize | 最小化空间。 |
| `iterations=<n>` | minimize | 迭代上限。 |
| `mutations=[A:25:VAL, B:30:LEU]` | mutate | 替换列表；也接受 `A25V` / `A25VAL` 紧凑写法（紧凑写法不支持插入码）。 |
| `format=pdb\|cif` | 全部任务 | 请求的构件格式（缺省 `pdb`）。 |
| `idempotency=<key>` | 全部任务 | 显式 Idempotency-Key。 |
| `range=<v>` | color | 固定对称色标；缺省取数据最大绝对值。 |
| `revision=<n>` | show | 要显示的修订号。 |

不适用的选项会明确报错（例如 `tmol score, x, shell=8` → “option 'shell' does not apply to score”），不会静默忽略。

**注册用 spec**（`src/commands/handlers/tmol.ts` 导出 `tmolCommandSpec`；`src/commands/registry.ts` 由他人维护，集成时把该条目加入 `COMMAND_SPECS`，并在 `docs/support-matrix.md` 补一行）：

```ts
{
  name: 'tmol',
  usage: 'tmol <score|repack|minimize|mutate|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color> [object[, key=value ...]]',
  summary: 'Run Rosetta TMol jobs (score, repack, minimize, mutate) on a MolBridge backend; an edit only replaces the displayed structure after its artifact passes a SHA-256 check.',
  compatibility: 'extension',
  phase: 'extension',
}
```

## 4. 客户端 API（`src/tmol/client.ts`）

```ts
const client = new TmolClient({ baseUrl, fetch?, timeoutMs?, headers? });

client.request(path, method, body?, idempotencyKey?, signal?): Promise<unknown>
client.capabilities(): Promise<TmolCapabilities>          // GET  /v1/capabilities
client.inspect(pdb): Promise<TmolInspectReport>           // POST /v1/inspect
client.submit(task, idempotencyKey?): Promise<string>      // POST /v1/jobs
client.status(jobId, waitSeconds = 2): Promise<TmolJobStatus> // GET /v1/jobs/{id}?wait_s=2
client.cancel(jobId): Promise<void>                        // POST /v1/jobs/{id}/cancel
client.artifact(jobId, name, expectedSha256): Promise<{ text, sha256 }>
client.execute(task, { signal, onProgress, onJobId, idempotencyKey, waitSeconds, maxPollMs })
```

- `fetch` 可注入（构造函数或 `setTmolFetch()`），测试完全不联网。
- `execute()` = inspect → submit → 长轮询；只有 `succeeded` 才 resolve，其余抛错。
- 错误类型：`TmolHttpError`（含状态码）、`TmolBlockedError`（预检拒绝，带 blockers）、`TmolJobError`、`TmolCancelledError`、`TmolIntegrityError`（构件摘要不符）。
- 摘要用 WebCrypto：`sha256Hex()`（`src/tmol/sha256.ts`）。上下文缺少 `crypto.subtle` 时直接报错，绝不回退到弱哈希。

### 任务形状（与 MolBridge 脚本表面一致）

```ts
{
  operation: 'tmol.score' | 'tmol.edit' | 'tmol.minimize' | ...,
  seed: number,                 // 每个任务都带
  output_format: 'pdb' | 'cif',
  pdb: string | { job_id, artifact },
  shell_angstrom?, chi_iterations?, space?, max_iterations?, substitutions?
}
```

### 后端契约（本客户端所说的协议）

| 端点 | 请求 | 响应（读取字段，宽松匹配） |
| --- | --- | --- |
| `GET /v1/capabilities` | — | `version`、`operations[]`、`platform`、`tmol_device` |
| `POST /v1/inspect` | `{ pdb }` | `ok`（缺省看 blockers 是否为空）、`blockers[]`、`warnings[]`、`atom_count`、`residue_count`、`chains[]` |
| `POST /v1/jobs` | 任务 + `Idempotency-Key` 头 | `job_id` |
| `GET /v1/jobs/{id}?wait_s=2` | — | `state`（queued/running/succeeded/failed/cancelled）、`progress`、`message`、`error`、`result` |
| `POST /v1/jobs/{id}/cancel` | — | — |
| `GET /v1/jobs/{id}/artifacts/{name}` | — | 构件字节 |

`result` 读取：`total_score`、`score_function`、`terms[{name,value,weight}]`、`residues[{chain,resi,resn,score}]`、`pairs[{a,b,score}]`、`artifacts[{name,sha256,size}]`。

## 5. 修订历史与校验

- 每个对象第一次参与任务时，把输入结构记为 `v1 Input`。
- 每次**编辑**任务在构件校验通过后追加一条修订（`v2 Repack` …），并替换场景中的对象（保留对象 id、表示、颜色、标签）。
- **只读**任务（score）不追加修订，也不改动坐标。
- `undo` / `redo` / `show` 切换前会重新计算所存文本的 SHA-256 并与记录的摘要比对；不一致则报错且**不改动场景**。
- 每个对象最多保留 12 条修订（`TMOL_HISTORY_LIMIT`），旧的从头部丢弃，修订号保持稳定。

## 6. 分数着色（不改 Mol* 适配层）

`tmol color` 把逐残基分数写进 MolStudio 现有的原子颜色状态（`state.colors`），因此走的是既有着色管线：

- 蓝色 = 负值（稳定），红色 = 正值（不稳定），零 = 中性灰（`#d4d4d8`）。
- 对称色标：缺省取数据最大绝对值，`range=<v>` 固定。
- 着色前会快照被覆盖的原子颜色；`tmol color off` 还原（原本无颜色的原子直接删除颜色）。
- 分数来自该对象最近一次任务；若对象修订已变化则拒绝着色并要求重跑。
- 对象当前没有任何表示时给出提示（颜色要等表示显示后才可见）。

## 7. 径向菜单

TMol 面板打开时，在 3D 视图里右键点击残基会打开径向菜单（`src/components/tmol/TmolWheel.tsx`，由另一位同事维护）而不是标准右键菜单：

- 四个动作：Score / Repack / Minimize / Mutate。
- 目标残基由菜单标题（`ASP A:25`）与序列视图解析；**存在歧义（多个对象含同一残基）时动作全部禁用**，不做猜测。
- 未配置后端或有任务在跑时同样禁用。
- Score / Repack / Minimize 直接以面板当前设置执行；Mutate 只把残基带进面板（目标残基类型由用户选择），不会替用户决定。

## 8. 限制与边界

- 后端限制：单模型不对称单元、≤ 10,000 原子；逐残基分解 ≤ 1024 残基。原子数超限在提交前就会报错。
- 发送的结构：PDB 对象且未做 Superpose 时原样发送 `sourceText`；mmCIF 或带刚体拟合的对象按原子序列化为 PDB（`src/tmol/pdbText.ts`），链名超过 1 字符或残基名超过 3 字符时明确报错。
- 带 Superpose 拟合的对象**拒绝**编辑类任务与修订切换（请先 Restore coordinates）。
- 构件必须是 PDB/mmCIF；`tmol.score` 之类不返回构件时不会改动场景。
- 工具历史是工具自己的（面板里的 undo/redo），与全局 `undo`/`redo` 相互独立。

## 9. 测试

```bash
npx vitest run src/tests/unit/tmol-*.test.ts src/tests/unit/tmol-*.test.tsx
```

全部使用假 `fetch`，无网络访问：客户端生命周期、参数语法、PDB 序列化往返、修订历史、命令处理器（无后端 inert、只读保坐标、构件校验通过/失败、undo/redo、颜色）、面板与径向菜单目标解析。

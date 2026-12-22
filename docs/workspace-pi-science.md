# MolStudio Workspace 与 pi-science

## 接入边界

本阶段提供可嵌入的工作区客户端、SQLite 项目数据、原生 React 检查器和 MCP 工具。pi-science 的工作目录标识项目，聊天 session ID 不参与寻址。以 pi-science 提供的 cwd 原字符串的 UTF-8 SHA-256 加 pi- 前缀作为项目 ID，原路径不上传。目录移动、别名或不同机器路径会得到不同 ID。自定义宿主可传固定项目 ID。项目下用原始 ASCII PDB 文本 SHA-256 标识不可变结构。修改一个坐标或换行会得到新结构。同一项目重复分享相同文本复用原名、选区和任务。

用户打开文件时仍使用本地 Mol*。只有点击 **Share PDB with MolStudio & project agents** 才上传完整 PDB 和文件名。请先确认允许持久化。切回 Local preview 仅停止共享视图。凭据持有者可枚举本实例的所有项目、读回结构、修改选区和提交计算。项目 ID 用于区分数据，不提供权限隔离。不同信任域必须分开部署。不要将此端口暴露到公网。

## 安装

在 MolStudio 仓库根目录运行。需要 Node 24、pnpm 11、Python 3.12。测试使用的 [pi-science 版本](https://github.com/2333sky/pi-science/tree/292d0ec68c000ad9734d9d1951f582c1f1d9811a) 为 292d0ec。使用单独的 pi-science 检出或开发分支。安装器会修改指定检出中的 frontend/vite.config.ts 和 FilePreviewInspector.tsx，生成 SharedMolecule.tsx、molstudio-proxy.ts、src/lib/molstudio-runtime.js 及其类型声明，以及 public/molstudio 的构建产物。重新运行会更新这些生成文件。安装器不提交或推送 pi-science。

```sh
export PI=/absolute/path/to/pi-science
npm ci
(cd "$PI" && pnpm install --frozen-lockfile && pnpm --filter @pi-science/contracts build)
python integrations/pi-science/install.py "$PI"
(cd "$PI" && pnpm --filter frontend build)
```

开发时使用以下三个终端。每个终端先执行相同的环境设置，凭据与虚拟环境创建见[服务快速开始](../services/tmol/README.md)。

```sh
. .venv/bin/activate
export TMOL_TOKEN_FILE="$HOME/.config/molstudio/provider.token"
export TMOL_URL=http://127.0.0.1:8788
export NO_PROXY=127.0.0.1,localhost
```

1. 终端 A 启动原生评分与 Workspace API。

```sh
TMOL_DEVICES=cpu OMP_NUM_THREADS=2 python -m uvicorn server:app --app-dir services/tmol --host 127.0.0.1 --port 8788 --workers 1
```

使用远程 GPU 时改为[部署手册](tmol-deploy.md)中的 SSH 转发，服务器端必须更新至本分支。SQLite 位于运行 API 的机器。不要在本地重复启动第二个 API。

2. 终端 B 启动本机 MCP Streamable HTTP 网关。它复用 agent.py 的工具和认证，向 TMOL_URL 发请求。也可继续使用原有 stdio 模式。

```sh
python -m uvicorn mcp_http:app --app-dir services/tmol --host 127.0.0.1 --port 8789
```

3. 终端 C 在已运行的 pi-science 控制面旁启动前端。控制面默认 8787，使用 pi-science 自身的启动与身份配置。请勿同时运行占用 5173 的 MolStudio 独立开发网页。

```sh
(cd "$PI/frontend" && TMOL_DEV_PROXY=1 pnpm exec vite --host 127.0.0.1 --strictPort)
```

生产构建包含 /molstudio/index.html 和静态资源。部署到同源站点根路径，确保工作台入口不会被宿主 SPA 重写。生产环境必须另行配置经身份校验的 /compute/v1/* 到 API /v1/* 的服务端代理。Vite 插件只用于单用户本地开发。凭据不能放进 VITE_* 或网页。

## pi-science 的 MCP 设置

在 Settings → MCP 新建 Streamable HTTP 连接，URL 为 http://127.0.0.1:8789/mcp。按宿主策略明确允许这个私有回环地址。Authorization 使用宿主的凭据绑定并加 Bearer 前缀，或引用包含完整 Bearer 值的宿主环境变量。不要把明文令牌写入项目。使用宿主的连接测试刷新工具列表，按项目审批写入和计算权限。受限沙箱必须按现有网络策略允许该连接，不能通过关闭隔离解决。

工作区工具与原有四个 tmol_* 工具共用服务。需要共享结果时请使用 workspace_score，独立 tmol_score 不关联项目。

|工具|输入与行为|
|---|---|
|workspace_list|不传 project 列出项目，传 project 列出结构摘要和文件名|
|workspace_add|project、name、pdb。注册结构，返回 sha，用户点 Refresh structures 后可切换|
|workspace_read|project、sha。返回 revision、selection、origin 和最近 100 个任务摘要，include_pdb 默认关闭|
|workspace_select|project、sha、revision、keys。替换选区，空数组清空。409 时重读再决策|
|workspace_score|project、sha、request_id、revision（必填，传 workspace_read 读到的那个）、可选 seed。固定提交时的选区与版本，计算整结构 beta2016。修订已被别处替换时返回 409 stale_revision 且不入队，需重读后再提交；同一 request_id 的重试返回原任务|
|workspace_result|project、sha、job_id。返回状态、原提交选区和结果。取消沿用 tmol_job_cancel|

在预览中点击 **Copy agent reference** 获得 project 和 sha，不必让模型猜测当前文件。可在对话中要求 Agent 读取该引用的选区并报告原子数。再让 Agent 使用最新 revision 选择 A:1:GLY:CA，或用唯一 request_id 评分。例子对应 services/tmol/gly.pdb。任务列表区分 Agent 和 Viewer。点击完成的任务可重新导入，Color 应用当前结果的逐残基着色。

## SDK 与同步语义

```ts
import { openWorkspace } from './src/workspace'

const shared = await openWorkspace({
  project: 'lab-A',
  structure: { name: 'gly.pdb', pdb: pdbText }, // 已注册时可改为 { sha }
  container, url: '/molstudio/index.html', provider: '/compute',
  onState: state => console.log(state.revision, state.jobs),
  onError: message => console.warn(message),
})
await shared.studio.execute('select sele, resi 2')
await shared.flush()
await shared.studio.score(shared.studio.view().objects[0].id)
await shared.dispose()
```

- 独立 SDK 宿主应自行打包 src/workspace.ts。一个共享视图绑定一个 PDB。切换时销毁旧视图，按另一摘要重建。不要在绑定的 iframe 内替换输入文件。
- 选区使用精确 atom key，格式为链:编号含插入码:三字母残基:原子名。服务器验证存在性。每次更新比较 revision 并原子递增。遇到并发修改，浏览器提示冲突并恢复服务器的选择。没有自动合并。
- 本地选区变化触发写入，每秒轮询远程快照。串行处理请求并防止写入回声。重要操作后等待 flush 或界面版本号更新再退出。突然断网或关闭页面时尚未提交的修改可能丢失。没有离线编辑日志。
- 任务与发起者、结构、提交时选区一起事务落库。任务完成时视图自动导入最新成功结果，核对输入摘要。快照包含最近 100 个任务，更早的记录按 ID 查询。任务状态不依赖浏览器进程。新页面再次点击共享会恢复同一项目和结构，不会偷偷上传其他文件。
- 工作区结构、选区、项目任务和结果保存在同一 SQLite，项目任务不受普通任务 TTL 和 128 条淘汰规则影响。项目记录会持续增长，须监控磁盘并备份整个状态目录。当前无自动项目清理。不要将老版本程序直接指向升级后的库，它不认识保留规则。相机、临时悬停、手动显示样式、编辑 Undo 栈和聊天内容不在同步范围内。

## 测试与复现

在专用测试实例执行。脚本创建随机测试项目并持久保存两个小型 PDB；使用临时 TMOL_DATA_DIR 避免写入生产库。执行前完成上面的安装。前三项可在不启动服务时运行。

```sh
(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest -v)
npm test
npm run build
(cd "$PI" && pnpm --filter frontend exec vitest run src/components/inspector/MoleculeView.test.tsx src/components/inspector/FilePreviewInspector.test.tsx)
```

服务端 `test_mcp_http.py` 不需要 pi-science：它以两个独立子进程启动 API 与 MCP Streamable HTTP 网关，用 MCP SDK 的 Streamable HTTP 传输核对 10 个工具、协议标识、用户选区可读、旧 revision 409 不合并、Agent 任务可见与跨项目隔离。`npm test` 中的 `src/tests/unit/workspace-sync.test.ts` 覆盖共享视图同步循环（按读取 revision 写入、冲突后恢复服务端选区且不重发、Agent 完成的任务只 attach 一次）。

启动 A、B、C。浏览器测试无需模型密钥或完整聊天服务。使用 Playwright 的 Chromium，或设置 CHROMIUM_PATH 指向兼容浏览器。脚本会在 pi-science/frontend 临时创建测试入口，结束后移除。建议使用独立测试检出并关闭其他热更新客户端。

```sh
npx playwright install chromium
node --import "$PI/apps/server/node_modules/tsx/dist/loader.mjs" integrations/pi-science/live.mjs "$PI"
```

测试直接挂载 pi-science 的 FilePreviewInspector，使用其 connectAndListMcpTools 和 createMcpFetch 调用 MCP SDK。验证工具发现、选区双向同步、Agent 提交、关闭页面后继续评分、新浏览器恢复、用户提交后 Agent 读取结果、Agent 注册新结构与用户切换。通过标志为 PASS: workspace round trip。另有服务端测试验证重启恢复、过期清理保护、冲突、无效原子、幂等、跨项目错误引用。测试没有运行真实 LLM 推理或宿主完整会话审批。

若出现 401，分别检查网关、API 与浏览器代理凭据。若出现 409，重读 revision。若提示 provider 路由未配置（The MolStudio provider route is not configured），说明开发代理未开启，本地需设 TMOL_DEV_PROXY=1。若显示连接失败，确认 5173 服务来自安装后的 pi-science，/molstudio/index.html 实际返回 MolStudio，代理转向正确的 8788。无法发现工具时检查 8789/mcp、私网访问授权、环境绑定与宿主工具缓存。

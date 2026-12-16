# MolStudio — 团队协作约定（执行期）

## 仓库与本地路径
- GitHub: https://github.com/2333sky/MolStudio （空仓库，Chief 已推送 scaffold 到 `main`；当前 token 对 MolStudio **无写权限**，推送由 Chief 统一处理，其他 Bot 不要 push。）
- 主工作树: `/home/agentuser/.dsh/bot/workspace/MolStudio`（`main`，只读基准）
- Core 工作树: `/home/agentuser/.dsh/bot/workspace/MolStudio-core`（分支 `feat/core`，Fixer 专用）
- UI 工作树: `/home/agentuser/.dsh/bot/workspace/MolStudio-ui`（分支 `feat/ui`，Designer 专用）
- 依赖已装好在主工作树 `node_modules`；两个工作树里已建软链接 `node_modules -> ../../MolStudio/node_modules`，不要重复 npm install。
- 磁盘剩余约 2GB：不要下载大型 fixture 或浏览器；Playwright 浏览器用 `~/.cache/ms-playwright` 现有版本。
- 环境注意：每条 git 命令前先 `unset GIT_CONFIG_COUNT`（该环境变量残缺会让 git 报错）；每条命令在独立 PID namespace 运行，后台进程靠端口访问。

## 运行命令
- `npm run dev` → http://127.0.0.1:5173
- `npm run build`（`tsc --noEmit && vite build`）
- `npm test`（Vitest）
- `npm run test:e2e`（Playwright，配置由集成阶段补）

## 设计文档
- 方案原文: `docs/plan-v0.4.md`（v0.4，2026-12-16）
- 执行范围：方案 MVP 发布闸门（§19.2）+ T01–T27（§13.2），即 P0 全部 + v0.4 的 T23–T27 交互闭环（双鼠标预设、Selection HUD、3D 右键菜单、磁吸 Measure、底部 Results 抽屉、Recipes、幽灵回显、Pocket、Interactions）+ 基础 P1（Clipping/Scenes/Superpose 视时间）。

## 共享契约（只读，改动需经 Chief）
- `src/domain/types.ts` — `StudioViewState`、`StudioApi`、`TargetRef` 等 UI/引擎共用类型
- `src/domain/constants.ts` — 色板 `COLOR_PALETTE`、`REP_INFO`、`LIGHTING_PRESETS` 等

## 文件所有权
- Fixer（`feat/core`）: `src/domain/**`（可追加类型与常量，但不改已有导出字段/名称）、`src/selection/**`、`src/commands/**`、`src/engine/**`、`src/stores/**`（替换临时 mock 为真实 store）、`src/tools/**`、`src/persistence/**`、`src/workers/**`、`src/tests/unit/**`、`src/engine/**` 相关的测试脚本。
- Designer（`feat/ui`）: `src/app/**`、`src/components/**`、`src/main.tsx`、`src/styles/**`、`public/**`、`src/vite-env.d.ts`。可读 `src/domain/types.ts`、`src/domain/constants.ts`、`src/stores/studioStore.ts`（mock 版）。
- 双方都不要改对方目录。UI 只能通过 `useStudio()` 读状态、`studioApi.*` 触发操作，不得直接触碰 Mol* 或引擎内部。

## UI/引擎边界
- App 负责渲染一个稳定的视口容器 `<div id="molstudio-viewport">`，在 `useEffect` 中 `await studioApi.mountViewer(el)`，卸载时 `unmountViewer()`。引擎往该元素里挂 Mol* canvas；UI 不要清空/覆盖其内部 DOM（悬浮层、菜单请放在同级/上层，`pointer-events` 控制）。
- 所有目标作用域用 `TargetRef`（all / current-selection / object / chain / ligand / named-selection / result-row）。
- 右栏行数据来自 `state.outliner`；每行 `target` 直接传给 `studioApi.showRep/hideRep/setColor/selectTarget/...`。
- 视觉约束：桌面基准 1440×900；左工具轨约 48px；右栏 340–380px 可拖动/折叠；底部 `PyMOL>` 单行常驻 36–44px，上方 Inspector 抽屉默认折叠（展开约 240px）；顶部无传统 File/Edit/Select 菜单，保留 Open/Save/Undo/Redo、⌘K 搜索、Capture；窄屏优先折叠右栏；触屏不依赖 hover。

## 进程
- 各自分支完成并自测后回报 Chief（附 commit SHA、命令原文、截图路径）。
- Chief 负责集成 `feat/core` + `feat/ui` → `main`，跑统一验证，再交 Reviewer/Observer。

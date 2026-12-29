# MolStudio

[![CI](https://github.com/2333sky/MolStudio/actions/workflows/ci.yml/badge.svg)](https://github.com/2333sky/MolStudio/actions/workflows/ci.yml)

基于 [Mol\*](https://molstar.org/) 的浏览器分子可视化工作台：现代 GUI 交互 + 可复现的 PyMOL 风格单行命令、Script 会话与 Recipes，并内置原生 TMol 能量计算服务。单一浅色主题，默认白色背景，不提供暗色主题。

在线演示：<https://2333sky.github.io/MolStudio/>（GitHub Pages，与 `main` 同步）

## 快速开始

要求 Node.js 20+。

```bash
npm install
npm run dev         # http://127.0.0.1:5173
npm run build       # tsc --noEmit && vite build
npm run preview     # 预览 dist/
```

`npm install` / `npm ci` 会通过 `postinstall` 自动为精确锁定的 `molstar@5.14.0` 应用 PickHelper 同步拾取补丁并清理 Vite 预打包缓存；若使用 `--ignore-scripts` 跳过安装脚本，需手动执行 `node scripts/patch-molstar-pick.mjs`（详见 [`docs/molstar-pick-patch.md`](docs/molstar-pick-patch.md)）。

打开页面即加载真实 Mol\* 引擎，没有 mock 或 demo 分支：所有 UI 状态只来自真实的 `StudioSession`。

## 功能概览

| 能力 | 说明 |
| --- | --- |
| 结构载入 | 本地 PDB / mmCIF、多对象；`fetch` 可从 RCSB 获取（需联网）。载入后直接显示 cartoon，无需再点一次 |
| 选择语言 | 链 / 残基 / 名称 / 布尔 / `byres` / `within` / 命名选择；CLI、序列栏、3D 拾取、Recipes 共用同一 AtomSet |
| 表示与着色 | cartoon / sticks / spheres / surface / lines；着色原位更新 Mol\* overpaint 层，不重建表示几何 |
| 序列栏 | 单击选整残基、Shift+单击范围选择、Ctrl/Cmd+单击加选、单击链标识选整链 |
| 鼠标预设 | Modern（Mol\* 原生聚焦）与 PyMOL Classic（单击切换 `(sele)`、250 ms 内双击回滚）；两种预设下滚轮（中键）单击都把点击处设为视图中心：命中原子取该原子位置，空白处取点击的屏幕位置，相机距离与裁剪不变 |
| 测量 | Distance / Angle / Dihedral，悬停 cartoon 优先磁吸 `CA` |
| Pocket / Interactions | 配体邻域：参考对象内 5 Å `byres` 重原子邻域（`all_objects` 可回到"共同坐标系中的全部对象"），每行同时记录最近参考原子与最近环境原子；相互作用分两种引擎并各自标注：Mol\* 原生 NCI 引擎（记录请求 cutoff 与各 provider 阈值，不写单一"生效 cutoff"）与 heavy-atom 几何筛选（每一类都标为 candidate，默认不跨对象配对） |
| 结果导出 | 表格 CSV 保持不变；"Audit CSV" 另附清单（引擎、版本、请求 cutoff 与 provider 阈值、计算时输入快照与当前状态、已解析的输入选择）与机器列（两端原子的 objectId + atom key、未舍入距离）；零命中结果也能导出（`identity_source: no_rows`），它是审计轨迹而不是可复算包 |
| Superpose / Clipping / Scenes | 叠合预览与应用、相机裁剪、场景快照与导入导出 |
| Script 与 PML | 逐行执行、遇错停止、原子回滚一次撤销；PML 白名单子集导入导出 |
| 项目与历史 | 项目 JSON 保存对象、选择、结果、overlay、光照、预设与相机；Undo / Redo |
| 出图 | 真实视口 PNG，1× / 2× / 4×，当前场景或白色背景 |
| TMol 工具 | 左栏直接可见的工具与残基右键径向轮盘；Score / Gradients / Repack / Minimize / Relax / Mutate 作业、逐残基能量着色、已校验修订历史、分析与版本比较 |

参数级 PyMOL 兼容等级（exact / approximate / extension / unsupported）见 [`docs/support-matrix.md`](docs/support-matrix.md)。

### 交互参考

序列栏操作语义：

| 操作 | 行为 |
| --- | --- |
| 单击残基 | 选中整个残基，替换当前选区 |
| Shift + 单击残基 | 锚点到点击残基的范围选择（等价 `resi lo-hi`） |
| Ctrl/Cmd + 单击残基 | 把该残基并入当前选区 |
| 单击链标识 | 选中整条链，配合 Ctrl/Cmd 为加选 |

`C` 菜单层级与开源 PyMOL `menu.py` 一致：方案子菜单（`by element` / `by chain` / `by ss` / `by rep` / `spectrum` / `auto`）与九个命名颜色组；`L` 菜单提供与 `mol_labels` 一致的标签项，自定义模板支持完整 printf 格式规格。

### 命令示例

载入 `tests/e2e/fixtures/1hsg.pdb` 后在底部 `PyMOL>` 输入栏逐行执行：

```pml
hide everything
show cartoon, polymer
color gray80, polymer
select ligand, resn MK1
show sticks, ligand
color yellow, ligand
select pocket, byres (polymer within 5 of ligand)
show sticks, pocket
color cyan, pocket
count_atoms pocket
zoom ligand, 8
bg_color white
```

## TMol 计算服务

`services/tmol` 是 MolStudio 自带的原生 TMol（beta2016）服务，协议 `molstudio.compute/1`，同时提供 REST、stdio MCP 与浏览器接入。算法无法在浏览器运行，因此计算在服务端完成：单个 ASGI 进程持有 SQLite 队列，每个设备一个常驻子进程，支持本地 CPU 或远程 Linux CUDA。不需要安装 MolBridge 或 OpenMM。

未配置后端时 TMol 面板明确显示 `No backend configured`，完全惰性，不发请求也不产生演示数据。

命令面：

```text
tmol <score|gradients|repack|minimize|relax|mutate|batch|attach|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color|jobs|compare> [object[, key=value ...]]
```

本地 CPU 快速开始（Linux，完整说明见 [`services/tmol/README.md`](services/tmol/README.md)）：

```sh
uv venv --python 3.12 && . .venv/bin/activate
uv pip install --torch-backend cpu 'torch==2.15.0+cpu' -r services/tmol/requirements.txt
umask 077 && mkdir -p "$HOME/.config/molstudio"
export TMOL_TOKEN_FILE="$HOME/.config/molstudio/provider.token"
test -e "$TMOL_TOKEN_FILE" || openssl rand -hex 32 > "$TMOL_TOKEN_FILE"
TMOL_DEVICES=cpu OMP_NUM_THREADS=2 python -m uvicorn server:app --app-dir services/tmol --host 127.0.0.1 --port 8788 --workers 1
```

另开终端启动前端并把面板指向本地代理：

```sh
TMOL_DEV_PROXY=1 npm run dev     # 面板保存 http://127.0.0.1:5173/compute
```

所有 HTTP 接口都要求 Bearer 认证；一个服务使用一个共享身份，持有凭据的人可访问该实例的全部任务，团队之间请使用独立的数据目录、端口与凭据。

## 测试

```bash
npm run typecheck            # tsc --noEmit
npm test                     # Vitest 单元测试
npm run test:e2e             # Playwright 端到端（真实 Chromium + 真实 Mol*，Vite dev server）
npm run test:e2e:prod        # 生产构建 smoke（vite build --base=/ + vite preview，tests/e2e-prod/，纯 DOM 断言）
(cd services/tmol && python -m unittest)                       # 服务测试
(cd services/tmol && TMOL_LIVE=1 OMP_NUM_THREADS=2 python -m unittest)   # 需要真实 TMol 运行时
```

端到端相关环境变量：

| 变量 | 作用 |
| --- | --- |
| `E2E_PORT` | dev server 端口，默认 5200（复用已运行实例）；prod smoke 未设 `E2E_PROD_PORT` 时取其 +1 |
| `E2E_PROD_PORT` | prod smoke 的 `vite preview` 端口（默认 5421，始终新建 preview 进程、`reuseExistingServer: false`） |
| `E2E_CHROMIUM_PATH` | 指定 Chromium 可执行文件；本机缓存不在 Playwright 默认位置时必需 |
| `E2E_TMOL=1` / `E2E_TMOL_PYTHON` | 启用真实 provider 的 5 条用例（默认跳过），并指定装有 tmol、torch、uvicorn、httpx 的解释器 |

服务测试必须运行在装了依赖的独立虚拟环境里；只装服务依赖、未装 TMol 引擎时，常驻 worker 启动失败会让部分用例报错。

## 文档

| 文档 | 内容 |
| --- | --- |
| [`docs/support-matrix.md`](docs/support-matrix.md) | 参数级 PyMOL 兼容矩阵 |
| [`docs/tmol.md`](docs/tmol.md) | TMol 客户端契约、命令面与结果解析 |
| [`docs/tmol-deploy.md`](docs/tmol-deploy.md) | 服务部署、环境变量与远程访问 |
| [`docs/tmol-testing.md`](docs/tmol-testing.md) | 服务测试、验收与故障演练 |
| [`docs/architecture-tmol.md`](docs/architecture-tmol.md) | 架构、阶段交付与验收记录 |
| [`docs/architecture/surface-graphics-modules.md`](docs/architecture/surface-graphics-modules.md) | Surface / Graphics 模块边界、依赖注入与生命周期清理 |
| [`docs/molbridge-migration.md`](docs/molbridge-migration.md) | MolBridge 文件级迁移计划（仅作源码参考） |
| [`docs/workspace-pi-science.md`](docs/workspace-pi-science.md) | 工作区共享、Agent 工具与 pi-science 接入 |
| [`docs/rail-extensions.md`](docs/rail-extensions.md) | 左栏工具扩展注册表 |
| [`docs/graphics/electrostatics.md`](docs/graphics/electrostatics.md) | Electrostatic potential surface (PDB2PQR + APBS) deployment, parameters, units, legend and limitations |
| [`docs/graphics-hydrophobicity.md`](docs/graphics-hydrophobicity.md) | Kyte–Doolittle 疏水性表面着色（刻度、未映射规则、缓存与颜色恢复） |
| [`docs/verification.md`](docs/verification.md) | 历次验证记录、命令与耗时 |
| [`docs/molstar-pick-patch.md`](docs/molstar-pick-patch.md) | Mol* PickHelper 私有补丁根因、升级核对清单与上游跟踪 |
| [`docs/screenshots/README.md`](docs/screenshots/README.md) | 集成截图说明 |

## CI（GitHub Actions）

向 `main` 提交、面向 `main` 的 Pull Request 或手动触发时，[CI](https://github.com/2333sky/MolStudio/actions/workflows/ci.yml) 会在 GitHub 托管的 Ubuntu runner 上执行：

- **Frontend**：锁定 npm 依赖（`npm ci`）、TypeScript 类型检查、Vitest、生产构建。
- **Browser E2E**：真实 Chromium + 软件 WebGL 的 Playwright 回归（TMol provider 专用套件另跑），并执行 `test:e2e:prod` 对 `vite build --base=/` 产物跑 `vite preview` 生产 smoke。
- **TMol CPU**：Python 3.12、TMol 1.1.0、PyTorch 2.15.0+cpu；检查参考环境一致性，启用 `TMOL_LIVE=1` 的 Python/REST/MCP 回归，以及 `E2E_TMOL=1` 的真实 CPU provider 浏览器测试。测试日志与浏览器失败证据保留 7 天。

所有检查使用只读仓库权限、临时测试凭据和 GitHub 托管 runner，不依赖生产数据或 Secrets。旧的同分支/PR 运行会取消。CPU CI 不覆盖 CUDA、多卡或真实宿主 LLM；请按 [GPU 验收手册](docs/tmol-testing.md#三gpu-验收) 单独在 GPU 机器执行验收，不要用 CPU 通过代替 GPU 验证。

CI 状态以实际 workflow 运行记录为准；如需强制禁止红灯合并，可在 GitHub Settings → Rules 中将上述三个 job 检查设为 main 的 required status checks。

## 验证状态

以下为 CI 建立前的历史本地执行结果（2026-12-22）。PR #15 合并前于 2026-12-23 在本分支重新执行了 `npx tsc --noEmit`（通过）与 `npx vitest run`（66 files / 700 tests 通过）；其余门禁以 CI 运行记录为准：

| 门禁 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过 |
| `npx vitest run` | 65 files / 684 tests 通过 |
| `npm run build` | 通过 |
| `python -m unittest`（`services/tmol`） | 81 通过，33 跳过 |
| `TMOL_LIVE=1 python -m unittest` | 75 通过，5 跳过 |
| `npx playwright test` | 30 通过 |
| `E2E_TMOL=1 npx playwright test` | 额外 5 条真实 provider 用例通过 |

验证环境：macOS arm64、Node 26.0.0 / npm 11.12.1、Python 3.14.6、tmol 1.1.0、torch 2.16.0，无 GPU（软件 WebGL）。服务 README 的参考环境是 Linux + Python 3.12。

未验证：

- 真实 CUDA 设备、多卡与多 worker 恢复，以及接近 10,000 原子上限的规模。
- pi-science / DeepSeek 宿主实机联调与真实 LLM 推理。
- 独立上游参考只覆盖 score 分解，不含独立的 packing / minimization 轨迹。

## 科学限制与已知边界

- **`h_add` 质子化/互变异构默认模型是化学启发式，不是 pKa 求解器**：固定 pH 7 模板与金属配位启发式（His 避开配位 N 的 `HID`/`HIE`、配位 Cys 默认 `thiolate` 0 H）不保证生物主导微观态。可用 `h_add [selection], protonation=<selector>:<state>[;...]`（支持 `HID`/`HIE`/`HIP`、ASP/GLU `protonated`/`deprotonated`、CYS `thiol`/`thiolate`、LYS `protonated`/`neutral` 及 `ASH`/`GLH`/`CYM`/`LYN` 等别名）显式覆盖，结果通过 `protonationReport` 返回每残基状态、形式电荷期望、假设与 warning；外部 pKa 工具可经 `ExternalProtonationProvider` / `externalSuggestions` 接入。详见 `docs/support-matrix.md`。

- **不是 PyMOL 的完整兼容实现**：只实现并验证了文档列出的确定性命令子集，不执行任意 Python，不承诺 PSE 兼容或 ray 像素级复刻。
- **Interactions 有两种引擎，不是同一种计算**：挂载 3D 视口时默认使用 Mol\* 原生非共价相互作用引擎（`molstar-nci`，按对象独立计算、从不跨对象配对，距离为两端特征代表原子的最近距离）；无视口或显式 `engine=geometric` 时使用 heavy-atom 几何筛选（`contacts-heuristic`，无形式电荷、无取向/角度判定）。结果标题、参数与警告会标明实际使用的引擎；原生返回空数组是"零命中"结果，不会静默回退到几何筛选。
- **原生 cutoff 不是统一分类标准**：请求的 cutoff 只是交给每个 provider 的上限，各 provider 用自己的阈值分类（例如 hydrogen-bonds 为 3.5 Å），所以结果记录 `cutoffRequested` + `cutoffProviderCap` + `threshold.*` 与语义说明，不再写单一的"生效 cutoff"；报告的距离是两个特征代表原子的最近距离，可能与 provider 的特征距离不同。接触角会记录方法：显式 D–H···A 角（`explicit-hydrogen`）或重原子替代角（`heavy-atom-surrogate`）。
- **几何筛选的每一类都只是 candidate**：salt bridge / H-bond / hydrophobic 由重原子几何推断，不建立形式电荷、质子化或供受体取向；默认只在携带配体原子的对象内配对（两个独立载入的对象不共享坐标系），跨对象筛选需要显式 `scope=all_objects` 并会提示该假设；原生引擎无法跨对象，因此 `scope=all_objects` 必须同时给 `engine=geometric`，否则直接报错而不是悄悄收窄。
- **Pocket 是重原子邻域，不是空腔**：环境默认只在携带参考原子的对象内搜索（同一对象内的参考原子才被排除，别的对象里同名的原子仍是候选），`all_objects` 回到旧行为并提示它假设对象处于同一坐标系。每行记录距离两端的原子（最近参考原子 + 最近环境原子），`distance_A` 可按原子对复核。结果记录所有参与搜索的对象（含零命中），移动其中任一对象都会让结果变为 stale。它不做空腔检测、打分或可药性预测。
- **表格 CSV 与审计导出**：表格 CSV 仍是当前显示列；审计导出追加清单与机器列，机器列使用未舍入数值。它是审计轨迹，不是可复算包（不导出坐标与命令）。零命中结果照样导出并标记 `identity_source: no_rows`；缺端点、角色重复或距离非法的行身份标记 `incomplete` 并写明原因；旧项目里没有行身份的结果标记 `not_recorded`，不会伪装成完整记录。stale 结果仍可导出：清单同时写计算时的输入快照与当前修订/结构签名，并标记 `result_status: stale`。
- **pLDDT** 仅在结构自身携带置信度数据时启用；实验结构的 B-factor 不会被当作 pLDDT。
- **TMol 分数是 REU**，不是实验 ΔG，也不是结合亲和力；比较视图固定色标并标注口径。
- **写回是校验后才生效**：编辑类作业的构件必须通过 SHA-256 与残基映射校验才会替换显示结构；校验失败、映射不可证明或作业期间场景被改动时，场景保持原样。
- **性能未做通用承诺**：仅记录了软件 WebGL 环境下的端到端与截图耗时，不代表桌面 GPU 表现。

## 许可

本项目源码以 MIT 许可声明（`package.json` 的 `"license": "MIT"`）。主要依赖的已安装版本与许可：

| 依赖 | 版本 | 许可 |
| --- | --- | --- |
| molstar | 5.0.0 | MIT |
| react / react-dom | 18.3.1 | MIT |
| zustand | 5.1.0 | MIT |
| lucide-react | 0.469.0 | ISC |
| typescript | 5.9.3 | Apache-2.0 |
| vite | 6.4.6 | MIT |
| vitest | 2.1.9 | MIT |
| @playwright/test | 1.66.0 | Apache-2.0 |
| jsdom | 25.0.1 | MIT |
| @testing-library/react | 16.3.3 | MIT |
| @vitejs/plugin-react | 4.7.0 | MIT |
| esbuild | 0.25.12 | MIT |

传递依赖的版本锁定在 `package-lock.json`，许可见各包自身声明。`services/tmol` 中源自 MolBridge 的部分保留其 MIT 声明（`services/tmol/LICENSE.MolBridge`）。发布静态站点或二进制时请随分发保留相应许可文本。


### GitHub Pages 自动预览

- 正式站点：<https://2333sky.github.io/MolStudio/>
- 同仓库 PR：`https://2333sky.github.io/MolStudio/pr<number>/`，PR 评论自动给出链接与实际已测试 SHA。
- CI 对 PR 的 GitHub 合并测试提交构建带相应 base 的静态产物；所有 CI job 成功后才允许部署。主站只允许当前 main push 的绿色产物更新。
- 新提交 CI 中或失败时保留上次成功的预览与主站，而非删除或回滚；`deployment.json` 显示 current / last-good / pending / legacy-unverified。旧站点若没有可验证 CI 记录，明确标注 legacy-unverified。
- PR 关闭或合并后，预览目录自动移除；重新打开后按 CI 状态恢复。只读 Preview Lifecycle 工作流通知发布任务（避免启用公开仓库的 pull_request_target）；发布任务串行重整全站，每 6 小时补偿一次遗漏事件，也可手动触发。
- 构建仅发生在非特权 CI 中，发布任务不会执行下载的 PR 代码。只允许同仓库 PR（预览共享主站 origin，不能给不受信任的贡献者写权限）。产物保留 30 天；已发布内容缓存在 gh-pages，不因产物过期而消失。
- 首次启用：Settings → Pages → Build and deployment → Source 选择 **GitHub Actions**，保留现有 gh-pages 分支作为上次成功发布的静态快照。必须允许 github-pages 环境从 main 发布。切换后手动运行 Deploy Demo (GitHub Pages) 进行核验。

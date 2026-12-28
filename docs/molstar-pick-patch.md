# Mol* PickHelper 同步拾取补丁维护手册

本文说明 MolStudio 为什么维护 `scripts/patch-molstar-pick.mjs` 这个私有依赖补丁、它修正了 Mol* 5.14.0 的什么上游行为、补丁如何被 `postinstall` / `pretest` / CI 强制执行、如何升级 `molstar` 以及何时可以退役补丁。文末 `## Upstream tracking` 提供英文上游跟踪记录与可直接粘贴的 GitHub issue / PR 草稿（未获仓库 owner 授权前，绝不向 `molstar/molstar` 提交任何内容）。

关键事实速查：

- 依赖精确锁定：`package.json` 中 `"molstar": "5.14.0"`（无 `^` / `~`），脚本常量 `EXPECTED_MOLSTAR_VERSION = '5.14.0'`。
- 补丁脚本：`scripts/patch-molstar-pick.mjs`（纯顶层副作用脚本，**不要**在 Vitest 或业务代码里 `import` 它，见下文隔离测试说明）。
- 根因修复提交：`b70f115ee4f0e69beda37bf189643a362d5cda9c`（短 hash `b70f115`），subject：`fix(pick): re-sync PickHelper.identify when async PBO read leaves buffers unready`。
- CI 门禁加固提交：`094f72ad9a05807c649b35c6c556b6555e06e07b`（短 hash `094f72a`），subject：`ci(pick): enforce Mol* pick patch verification via postinstall and pretest`（同时把此前允许跳过 CJS 的逻辑移除，CJS 目标缺失或未打补丁一律失败）。
- 补丁单测：`src/tests/unit/molstar-pick-helper-patch.test.ts`。

## 1. 根因：为什么需要补丁（上游行为与完整故障链）

### 1.1 涉及的 Mol* 源码位置（以 Mol* 5.14.0 未压缩 lib 文件核对）

以下行号对应 `molstar@5.14.0` 的 ESM 构建（`node_modules/molstar/lib/...`），CJS 构建（`node_modules/molstar/lib/commonjs/...`）结构完全一致，仅模块级工具引用写成 `debug_1.*` / `pick_1.*`：

| 文件 | 符号与关键行 | 行为 |
| --- | --- | --- |
| `mol-canvas3d/canvas3d.js` | `function identify(target)` `:702-712`（`:711` 委托 `pickHelper.identify(target[0], target[1], cam, frame)`） | 公开的同步拾取入口 `canvas3d.identify(...)` |
| `mol-canvas3d/helper/pick-helper.js` | `render(camera, frame)` `:40-65`（`:61` `this.dirty = false`） | 同步绘制 pick pass 并清 `dirty` |
| 同上 | `identify(x, y, camera, frame)` `:118-130` | 未打补丁时只在 `if (this.dirty)`（`:120`）为真时执行 `:123` `finalizePrograms(['pick'], true)`、`:124` `this.render(camera, frame)`、`:125` `this.buffers.read()`，最后 `:129` `return this.getPickData(x, y, camera)` |
| 同上 | `asyncIdentify(x, y, camera, frame)` `:131-155` | 当 `this.dirty` 为真时（`:133`）：`:136` 同步 `this.render(...)`（清 `dirty=false`），`:137` `this.buffers.asyncRead()` 发起非阻塞 PBO 读取；返回 `{ tryGet }`，由调用方轮询 `:143` `this.buffers.check()`，返回 `Resolved` / `'pending'` / `Failed`（`Failed` 时置 `this.dirty = true`）。若 `dirty` 已为 `false`，再次调用 `asyncIdentify` 不会重绘，只返回继续轮询同一批 pending buffer 的 `tryGet` |
| 同上 | 构造函数 `:173-177` | 不支持 async PBO（非 WebGL2）时，`asyncIdentify` 回退为 `tryGet: () => this.identify(x, y, camera, frame)` |
| `mol-canvas3d/passes/pick.js` | `PickBuffers.read()` `:255-270`（`:267` `this.ready = true`） | 同步 `readPixels` 读取 object/instance/group/depth 四个 buffer 后置 `ready = true` |
| 同上 | `PickBuffers.asyncRead()` `:271-295`（`:289` `gl.fenceSync(...)`，`:292` `this.ready = false`） | 把像素异步读入 PBO，创建 GPU fence，立即把 `ready` 置为 `false` |
| 同上 | `PickBuffers.check()` `:296-336` | `ready` 已为真直接返回 `Resolved`（`:297-298`）；fence 未信号（`gl.TIMEOUT_EXPIRED`）时返回 `Pending`（`ready` 保持 `false`）；fence 信号完成后 `:325-331` 才把 PBO `getSubData` 拷回 CPU 数组并设 `ready = true` |
| 同上 | `getDepth` `:338-342`、`getId` `:345-349` | 开头均为 `if (!this.ready) return -1;`（`:339-340`、`:346-347`） |
| 同上 | `getPickingId` `:360-374` | 任一 `getObjectId` / `getInstanceId` / `getGroupId` 返回 `-1`（或 `PickingId.Null`）时返回 `undefined`（表示“未命中”） |
| `mol-canvas3d/helper/interaction-events.js` | `Canvas3dInteractionHelper`：`handleMove()` `:37-43`、`handleClick()` `:45-50`、`tick(t)` `:59-83`、`leave()` `:84-91` | hover 移动在 `:39` 调 `this.canvasAsyncIdentify(...)` 并保存到 `this.pickData`；`tick` 开头 `:60-61` 是 `if (!this.inside) return;`，`leave()` 在 `:85` 设 `this.inside = false`；只有指针仍在 canvas 内且 `tick` 被调用时，`:63-64` 才调用 `this.pickData.tryGet()` 推进 fence 轮询；`handleClick` 在 `:46` 同步调用 `this.canvasIdentify(...)` |

### 1.2 故障链（同步 `identify` 假 miss）

1. 指针在视口内移动（hover）触发 `asyncIdentify` → 同步 `render()` 令 `this.dirty = false`，同时 `buffers.asyncRead()` 令 `buffers.ready = false` 并挂上 GPU `fenceSync`。
2. 在 fence 尚未 resolve 的窗口内（GPU 仍 `TIMEOUT_EXPIRED`，PBO 数据还没拷回 CPU），或者指针直接移出 canvas（`leave()` 使 `inside = false`，`tick()` 在 `:60-61` 直接 `return`，**不再轮询 `tryGet` / `buffers.check()`**），`buffers.ready` 一直保持 `false`，且 `dirty` 保持 `false`。
3. 此时任何同步调用方执行 `canvas3d.identify(x, y)`（`canvas3d.js:711` 委托到 `PickHelper.identify`）：上游原生判断只有 `if (this.dirty)`，因为 `dirty === false` 而**跳过 `render()` 与 `buffers.read()`**。
4. 接着 `getPickData` → `identifyInternal` → `buffers.getPickingId` → `getId` / `getDepth` 因 `!this.ready` **对每个像素都返回 `-1`**，`getPickingId` 把它翻译成 `undefined`（无命中）。
5. 结果：**明明光标下有原子，同步拾取却返回假空（false miss）**。受影响的路径包括：
   - MolStudio 适配器同步指针链路：`MolstarAdapter.pointerInfo`（`src/engine/molstarAdapter.ts:775-799`）与 `identifyHit`（`src/engine/molstarAdapter.ts:1254-1269`，调用 `canvas3d.identify(...)` 后 `getLoci`），进而影响 `handlePointerMove`、点击选择、框选/右键上下文菜单目标判定；
   - Mol* 自己的 `Canvas3dInteractionHelper.handleClick`（`interaction-events.js:45-50`）在 pending hover 未 resolve 时点击也会走同一条同步 `canvasIdentify`；
   - E2E 测试辅助函数 `findAtomPointByHit`（`tests/e2e/mouse-presets.spec.ts:212`，内部通过 `viewer.identifyHit` → `canvas3d.identify` 扫描画布找可点击原子点）。`b70f115` 修复的正是该竞态导致的 `shared navigation` 用例（`tests/e2e/mouse-presets.spec.ts:608`）无重试重复运行时的失败。注意它与 PR #21 排查过的其它 `:488` 定位 flake 不是同一个根因。

```text
Hover / pointer move (or repeated hover while dirty=false)
  │  PickHelper.asyncIdentify()
  ├─ if (this.dirty): this.render() ────────► this.dirty = false
  └─ if (this.dirty): this.buffers.asyncRead() ─► buffers.ready = false, fenceSync created
  │
  ├─ Case A: GPU fence still TIMEOUT_EXPIRED ──► buffers.check() returns Pending, ready stays false
  └─ Case B: pointer leaves canvas (leave()) ──► inside = false, tick() early-returns, tryGet never polled
  │
  ▼
Synchronous caller: canvas3d.identify(x, y)  (pointerInfo / identifyHit / handleClick / findAtomPointByHit)
  │  upstream PickHelper.identify: if (this.dirty)  ──► FALSE, skip render() and buffers.read()
  ▼
getPickData() → getPickingId() → getId()/getDepth(): if (!this.ready) return -1
  ▼
getPickingId() returns undefined  ──► FALSE MISS even though an atom is under the cursor
```

### 1.3 为什么补丁有效

打上补丁后，`identify` 的条件变为 `if (this.dirty || !this.buffers.ready)`：只要 buffer 尚未就绪（包括 `asyncIdentify` 遗留的 pending / 未轮询 fence，或 `PickBuffers.reset()` 后的 `ready=false`），同步 `identify` 就会强制走一遍原有的 `finalizePrograms(['pick'], true)` + 同步 `render(camera, frame)` + 同步 `buffers.read()`（`readPixels` 直接把像素读进 CPU 数组并设 `ready = true`），随后 `getPickData` 读到的是刚刚同步渲染并读回的有效像素，当次调用立即返回确定性结果。

## 2. 补丁精确转换行为与锚点契约

### 2.1 双目标与精确锚点

脚本只改写以下两个文件（两个都必须存在、都必须能被补丁覆盖，**绝不静默跳过 CJS**）：

- ESM：`node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js`
- CJS：`node_modules/molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js`

锚点（`anchor`，含精确 4 空格方法缩进与 8 空格函数体缩进）：

```js
    identify(x, y, camera, frame) {
        this.prepare();
        if (this.dirty) {
```

替换文本（`replacement`）：

```js
    identify(x, y, camera, frame) {
        this.prepare();
        if (this.dirty || !this.buffers.ready) {
```

等价 unified diff（对 ESM 与 CJS 两个文件各执行一次 `source.replace(anchor, replacement)`，只替换第一处匹配）：

```diff
--- a/node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js
+++ b/node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js
@@
     identify(x, y, camera, frame) {
         this.prepare();
-        if (this.dirty) {
+        if (this.dirty || !this.buffers.ready) {
```

### 2.2 未改动的部分与性能语义

- 除这一行 `if` 条件外，`identify` 方法体**一字不改**：`this.prepare()`、`if (isTimingMode) this.webgl.timer.mark(...)`（CJS 为 `debug_1.isTimingMode`）、`this.webgl.resources.finalizePrograms(['pick'], true)`、`this.render(camera, frame)`、`this.buffers.read()`、`this.webgl.timer.markEnd` 和 `return this.getPickData(x, y, camera)` 全部保持 Mol* 原样。
- `dirty=false && buffers.ready=true`（干净且已就绪）时：只多算一次 `!this.buffers.ready` 布尔判断，`render` 与 `read` 调用次数为 **0**，与上游完全一致，对普通无 async 竞争路径零额外 GPU/IO 开销。
- `dirty=true`（无论 `ready` 真假）时：与上游 `dirty=true` 分支完全相同，多出的 `!this.buffers.ready` 不影响短路求值结果。
- 不支持 async PBO 的环境：`asyncIdentify` 回退到 `this.identify`，`buffers.ready` 本来就由同步 `read()` 维护，行为不变。
- 脚本根目录按脚本自身位置解析（`resolve(dirname(fileURLToPath(import.meta.url)), '..')`），**不依赖 `process.cwd()`**。把脚本复制到 `<tmp>/scripts/patch-molstar-pick.mjs` 运行时，`root` 是 `<tmp>`，只会读写 `<tmp>/node_modules/...` 并删除 `<tmp>/node_modules/.vite`。单测正是利用这一点做完全隔离的子进程测试。

### 2.3 失败矩阵（严格 version / anchor 校验）

版本守卫在循环写任何目标文件**之前**执行；任一检查失败都会 `throw`，Node 以非零退出码结束，`npm ci` / `npm test` 随之失败：

| 场景 | 非 verify 模式（patch） | `--verify` 模式 | 是否改写文件 / 删 `.vite` |
| --- | --- | --- | --- |
| `node_modules/molstar/package.json` 不存在 | throw（提示先 `npm ci`） | throw | 不写文件、不删 `.vite` |
| `molstar` 版本 `!== '5.14.0'` | 立即 throw（在任何文件写入之前） | 立即 throw（在任何文件写入之前） | 不写文件、不删 `.vite`（mtime 也不变） |
| ESM 或 CJS 目标文件缺失 | throw | throw | 不写缺失目标；不删 `.vite` |
| 目标已含 `replacement`（已打补丁） | `continue`（幂等跳过） | 继续检查下一个目标 | 该目标不写；全已补丁则 `changed=false`，不删 `.vite` |
| 未打补丁且含精确 `anchor` | 替换并写回，`changed=true` | 立即 throw（`--verify failed`） | `--verify` 绝不写文件、绝不删 `.vite` |
| 未打补丁且不含 `anchor`（上游源码结构/缩进变了） | throw（`Unrecognized PickHelper.identify implementation`） | 以 `--verify failed` throw | 抛错中断，不执行末尾 `.vite` 删除 |

注意两点边界：
1. `anchor` 校验按目标循环逐个处理，若 ESM 需要先打补丁、随后处理 CJS 时才发现 CJS 锚点异常，ESM 可能已被写回（非跨文件事务回滚），但进程仍非零退出失败，且 `.vite` 不会被清理，下一次正常 `npm ci` / 修复源码后重跑脚本即可收敛到全补丁状态。
2. 脚本**没有 `import.meta.url` main 守卫**，所有逻辑在模块顶层执行。测试或工具里 `import './patch-molstar-pick.mjs'` 会立刻对真实仓库执行 patch/verify！测试必须复制脚本到 `mkdtempSync` 临时目录的 `scripts/` 下，用 `execFileSync(process.execPath, [scriptPath, ...])` 子进程运行，并在 `finally` 中 `rmSync(tmp, { recursive: true, force: true })`。

## 3. 为什么保留同步契约，而不是全面改用 `asyncIdentify`

`MolstarAdapter` 的指针与选择链路（`pointerInfo` `src/engine/molstarAdapter.ts:775`、`identifyHit` `:1254` 以及点击选择、`handlePointerMove` 和上层 `ViewerAdapter` 调用方）都是**同步签名**：调用方期望当次函数调用立刻拿到确定的 `hit` 或 `undefined`。

若改用 `asyncIdentify` 替代补丁：
- `asyncIdentify` 返回的是带 `tryGet` 轮询句柄的异步结果（Promise/跨帧 fence 语义），必须把公开/内部 adapter 接口改成异步并改动大量调用方与现有单测；
- 点击、拖拽、菜单等离散事件若依赖跨帧异步回调返回时再应用，会引入“点击时的像素位置/相机姿态”与“异步回调触发时的场景状态”之间的时序竞争；
- `asyncIdentify` 本身同样依赖 `buffers.ready` 才能产出 `getPickData`（见 `asyncIdentify` 内 `tryGet` 只在 `AsyncPickStatus.Resolved` 时调 `getPickData`），并没有消除未就绪状态，只是把等待外包给调用方。

补丁只给同步 `identify` 增加一个就绪守卫，语义等价于原生 `identify` 在干净状态下的行为，不改任何接口。

## 4. Vite 预打包缓存失效（`node_modules/.vite`）

Vite dev server（`npm run dev`，以及 Playwright E2E 拉起的 Vite server）会先用 esbuild 对 `node_modules` 依赖做 **optimizeDeps 预打包**，产物缓存在 `node_modules/.vite/deps` 下。Vite 判断预打包缓存是否可复用主要依据 lockfile、Vite 配置、环境变量等哈希，而**不会因为 `node_modules/molstar/lib/...` 里的某个 `.js` 文件内容被 `postinstall` 改写就自动重算哈希**。

因此：
- 如果 `npm ci` 之后脚本修改了 Mol* 源码，但不清 `node_modules/.vite`，dev server 或 E2E 可能继续加载 `.vite` 里缓存的**未打补丁** Mol* bundle，导致本地/E2E 出现“单测里 `PickHelper.prototype.identify` 已打补丁、浏览器里却没打补丁”的分裂状态。
- 脚本末尾只有在 **`changed && !verifyOnly`**（本次运行确实改写了至少一个目标文件，且不是 `--verify` 模式）时才执行 `rmSync(resolve(root, 'node_modules/.vite'), { recursive: true, force: true })`。
- 幂等重跑（两个文件早已是 `replacement` 状态）时 `changed === false`，**不会**删除 `.vite`，避免每次 `npm test` 或重复 `postinstall` 都触发昂贵的全量重新预打包；`--verify` 模式也绝不删除 `.vite`。

## 5. `postinstall` / `pretest` / `--verify` 与 CI 强制执行机制（无需改 workflow）

### 5.1 `package.json` 脚本钩子

`package.json` 当前精确配置（`src/tests/unit/molstar-pick-helper-patch.test.ts` 中有精确字符串断言锁死）：

```json
"test": "vitest run",
"pretest": "node scripts/patch-molstar-pick.mjs --verify",
"postinstall": "node scripts/patch-molstar-pick.mjs"
```

- `postinstall`：任何 `npm install` / `npm ci`（不带 `--ignore-scripts`）安装完依赖后自动执行：校验 `molstar@5.14.0` 版本守卫 → 检查/应用 ESM+CJS 双目标补丁（未识别锚点即非零失败）→ 有实际写入时清除 `node_modules/.vite`。
- `pretest`：只有执行 `npm test` 或 `npm run test` 时，npm 才会在 `test` 脚本前自动运行 `pretest` → 执行 `node scripts/patch-molstar-pick.mjs --verify`（只读校验版本与双目标均已补丁，不改写任何文件、不删 `.vite`）。
- **重要：`npm run test:e2e` 不会触发 `pretest`！** npm 对 `npm run <name>` 只运行 `pre<name>` / `post<name>`。`npm run test:e2e` 查找的是 `pretest:e2e`（不存在），不会运行 `pretest`。同样，直接运行 `npx vitest run ...` 也不会触发 `pretest`（只跑 Vitest）。浏览器 E2E 的补丁保障来自安装阶段的 `npm ci` → `postinstall`。

### 5.2 CI 真实链路（引用 job / step 名称，不依赖易漂移的 step 编号）

`.github/workflows/ci.yml` 的 workflow 名为 `CI`，包含三个 job：

1. **`frontend`（job `name: Frontend (typecheck, unit, build)`）**
   - `npm ci`：触发 `postinstall`，全新安装上游未补丁文件后立即打补丁并清 `.vite`。
   - `npm run typecheck`
   - `npm test`：自动先执行 `pretest`（`--verify` 二次校验补丁未被篡改/绕过），再跑 Vitest 全套单测（其中 `molstar-pick-helper-patch.test.ts` 会再次运行脚本 `--verify` 并对安装后的 ESM/CJS 原型做行为断言）。
   - 生产构建与 Pages 打包步骤。
2. **`browser`（job `name: Browser E2E (Chromium)`）**
   - `npm ci`：触发 `postinstall` 打补丁并清 `.vite`（这就是浏览器套件拿到已补丁 Mol* 的来源）。
   - step **`Run browser suite (without TMol provider)`**（env `E2E_TMOL: '0'`）：运行 `npm run test:e2e -- --reporter=list,junit`。
   - step **`Repeat shared navigation regression (no retries)`**（env `E2E_TMOL: '0'`）：运行 `npm run test:e2e -- tests/e2e/mouse-presets.spec.ts --grep 'shared navigation' --repeat-each=5 --retries=0 --output=test-results/navigation-repeat`。这正是 `b70f115` 当时修复的无重试导航回归场景，但现在按名称引用而非旧 commit body 里写的“CI step 7”（步骤增删后编号会漂移）。
3. **`tmol-cpu`（job `name: TMol CPU (native, REST, MCP, browser)`）**
   - 同样在浏览器测试前运行 `npm ci`（触发 `postinstall`），随后 step `Browser E2E against real CPU provider`（`E2E_TMOL: '1'`）使用已补丁的 Mol*。

为什么不需要修改 `.github/workflows/*.yml`：
- GitHub Actions 的三个 job 本来就在跑 `npm ci` 和（frontend 的）`npm test`，把强制门禁挂在 `package.json` 的 `postinstall` / `pretest` 生命周期钩子上，无需新增或修改任何 workflow step 就能在所有 CI job 和本地开发者的标准命令上生效。
- `actions/setup-node` 的 `cache: npm` 缓存的是 npm 下载缓存（`~/.npm`），**不是 `node_modules` 目录**；每次 CI 的 `npm ci` 都会重新解压出干净的未补丁 Mol* 并执行 `postinstall`，不存在“缓存命中导致补丁被跳过”的漏洞。
- 历史约束：本仓库自动化 push token 没有 `workflow` scope（直接改 `.github/workflows/*.yml` 会被 GitHub 拒绝推送），而且补丁脚本门禁属于包管理生命周期职责，放进 `package.json` 比放进单个 workflow 更内聚（fork、本地开发、其它 CI 系统同样受保护）。

### 5.3 开发者常见坑：`--ignore-scripts` 与手动补救

如果开发者运行了 `npm install --ignore-scripts` 或 `npm ci --ignore-scripts`：
- `postinstall` 不会运行，`node_modules/molstar` 保持未补丁状态，dev server 的 GPU 拾取在 async hover pending 窗口内会出现假 miss；
- 随后只要运行 `npm test`，`pretest` 的 `--verify` 就会立即报错拦截（CI 的 `frontend` job 同样如此）。

补救命令（任选其一）：

```bash
node scripts/patch-molstar-pick.mjs   # 立即应用双目标补丁并按需清理 node_modules/.vite
# 或重新完整安装：
npm ci
```

### 5.4 日常验证命令

```bash
node scripts/patch-molstar-pick.mjs --verify
npx vitest run src/tests/unit/molstar-pick-helper-patch.test.ts
npm test        # 会先自动跑 pretest --verify
```

## 6. Mol* 升级核对清单（Upgrade Checklist）

每次准备升级 `molstar` 版本时，逐项打勾并**把勾选后的清单与核对结论贴进升级 PR 描述**。升级后必须保证文档中的版本号、`EXPECTED_MOLSTAR_VERSION`、`package.json` pin、测试断言和实际锚点全部一致（`molstar-pick-helper-patch.test.ts` 中的文档防漂移测试会检查文档包含当前版本号与关键条件字符串）。

- [ ] **1. 确认目标版本与精确 pin，预留隔离源码审查目录**
  - 先运行 `npm view molstar@<target> version` 确认目标版本存在。
  - 本分支临时把 `package.json` 的 `"molstar"` 改为精确版本（不带 `^`/`~`）并更新 `package-lock.json`。
  - 直接跑 `npm install` / `npm ci` 时，`postinstall` 的版本守卫**预期会失败并中止安装**（报 `Refusing to patch/verify molstar@<target>...`）——这正说明版本门禁在阻止未审查的私有补丁上线。**不要绕过守卫强行合并。**
  - 若需要未打补丁的目标版本源码做只读审查，请在**隔离临时目录**操作（例如 `mkdir -p /tmp/molstar-review-<target> && cd /tmp/molstar-review-<target> && npm pack molstar@<target> && tar -xzf molstar-<target>.tgz` 解压审查，或在该隔离目录用 `npm install --ignore-scripts molstar@<target>`），避免在仓库真实 `node_modules` 留下半安装状态；审查完在仓库恢复正常 `npm ci`。若确实在仓库内安装审查，可用 `npm ci --ignore-scripts` 只读审查，审查期间绝不运行 `npm run dev` / E2E，审完必须恢复正常 `npm ci`。

- [ ] **2. 只读核对未打补丁的 ESM 与 CJS 源码与 `PickBuffers` 生命周期**
  - 同时检查两个构建文件（不能只看 ESM 而漏掉 CJS）：
    - ESM：`node_modules/molstar/lib/mol-canvas3d/helper/pick-helper.js`
    - CJS：`node_modules/molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js`
  - 逐项阅读并书面回答：
    - [ ] `identify(x, y, camera, frame)` 现在判断什么条件？是否仍只有 `if (this.dirty)`？`this.prepare()`、`finalizePrograms`、`render`、`buffers.read()`、`getPickData` 的调用顺序和函数签名是否改变？
    - [ ] 方法体内的缩进是否仍是 4 空格方法 + 8 空格函数体？精确 3 行 `anchor` 在两个文件里是否都**只匹配一次**？模块级计时变量引用是否仍是 ESM 的 `isTimingMode` 与 CJS 的 `debug_1.isTimingMode`（若新增模块作用域变量，单测提取方法体执行时也要注入对应参数）？
    - [ ] `render(camera, frame)` 是否仍把 `this.dirty = false`？
    - [ ] `asyncIdentify` 是否仍会在 `dirty` 分支同步 `render` 并调 `buffers.asyncRead()` 令 `dirty=false`、`buffers.ready=false`？构造函数对无 async PBO 环境的回退逻辑是否变化？
    - [ ] `passes/pick.js`（CJS 在 `lib/commonjs/mol-canvas3d/passes/pick.js`）里 `PickBuffers` 的 `read` / `asyncRead` / `check` / `getDepth` / `getId` / `getPickingId` 是否变化？`getId`/`getDepth` 在 `!this.ready` 时是否仍返回 `-1`、`getPickingId` 是否仍因此返回 `undefined`？
    - [ ] `mol-canvas3d/helper/interaction-events.js` 的 `tick`（`!this.inside` 早退）与 `handleClick`（同步 `canvasIdentify`）是否仍会让 pending hover 未 resolve 时触发同步 `identify`？

- [ ] **3. 交叉检查上游 issue `#2120`（`finalizePrograms` 顺序重构风险）**
  - 查看 `https://github.com/molstar/molstar/issues/2120` 的最新状态（open/closed）及关联 PR 的合并 diff。
  - `#2120` 提议把 `finalizePrograms(['pick'], true)` 从 `identify()` 移入 `render()`（或让 render item 跳过未就绪 program）。若目标 Mol* 版本已采纳该方案：`identify` 和 `render` 的函数体都会变，原 `anchor` 很可能失配；更新 `anchor`/`replacement` 和单测中的 `mockThis` / 方法提取执行器时，必须确认补丁分支里 `finalizePrograms` **既不会漏调也不会重复调用**，并与上游新的 `asyncIdentify` 行为一起验证。

- [ ] **4. 做出分支决策：退役补丁 vs 更新锚点继续维护**
  - **分支 A — 上游已原生修复**（满足下文“退役条件”）：执行退役流程。推荐直接删除 `scripts/patch-molstar-pick.mjs` 并清理 `package.json` 中的 `postinstall` 与 `pretest`；同步改写/删除 `src/tests/unit/molstar-pick-helper-patch.test.ts` 中锁死 `postinstall`/`pretest` 字符串、脚本锚点字符串、`--verify` 隔离树与 `.vite` 缓存的测试，把原型行为测试保留为直接针对**未打补丁的原生 `PickHelper.prototype.identify`（ESM 与 CJS）**的三状态测试。绝不留着引用已删除脚本/钩子的红灯断言。同时更新 README 与本文档（或归档本文档说明已于何版本退役）。
  - **分支 B — 上游仍未修复**：
    - 更新 `scripts/patch-molstar-pick.mjs` 中的 `EXPECTED_MOLSTAR_VERSION`（不改弱版本/锚点/双目标校验逻辑）；
    - 按新源码核对/更新 `anchor` 与 `replacement`（如上游原生改成了等价条件则直接走分支 A）；
    - 同步更新 `package.json` 精确 `"molstar"` 版本、`src/tests/unit/molstar-pick-helper-patch.test.ts` 中所有硬编码的 `'5.14.0'` 版本断言与未打补丁夹具（如 fixture 行号/结构有变），以及本文档中的版本引用与根因源码行号。

- [ ] **5. 完整本地与 CI 验证（`retries: 0` 纪律不放松）**
  - [ ] `npm ci`：`postinstall` 成功给 ESM 与 CJS 双目标打补丁（若升级分支尚未更新脚本则此时应失败——验证更新脚本后必须成功）。
  - [ ] `node scripts/patch-molstar-pick.mjs --verify`：显式只读验证通过。
  - [ ] `npx vitest run src/tests/unit/molstar-pick-helper-patch.test.ts`：安装后原型行为测试 + 脚本真实转换产物行为测试（含未补丁反面对照）+ `.vite` 缓存与失败无副作用测试 + 文档防漂移测试全部通过。
  - [ ] `npm run typecheck && npm test && npm run build`：全绿（`npm test` 再次触发 `pretest --verify`）。
  - [ ] 浏览器像素/拾取回归（本地 Chromium + WebGL，`E2E_TMOL=0`，或用 CI `browser` job 结果）：
    ```bash
    E2E_TMOL=0 npm run test:e2e -- --reporter=list,junit
    E2E_TMOL=0 npm run test:e2e -- tests/e2e/mouse-presets.spec.ts --grep 'shared navigation' --repeat-each=5 --retries=0 --output=test-results/navigation-repeat
    ```
    （这两条分别对应 `browser` job 的 `Run browser suite (without TMol provider)` 与 `Repeat shared navigation regression (no retries)` 两个真实 step。）
  - [ ] 在 GitHub PR 页面确认 `CI` workflow 的三个 job（`frontend`、`browser`、`tmol-cpu`）全部通过。

- [ ] **6. 复查上游跟踪状态并更新本文档 `## Upstream tracking`**
  - 用只读 GitHub Search API（或网页搜索）重新查询 `repo:molstar/molstar buffers.ready` 与 `repo:molstar/molstar PickHelper in:title,body`（频率控制在每分钟几次以内，不要循环猛刷），把新日期、真实 query、真实结果计数与 reviewer 追加到跟踪日志表。
  - 若上游已提交 issue/PR，更新 `Status` 与真实 URL；若上游已修复，链接具体 release tag 并走退役流程。

## 7. 退役条件（Retirement Criteria）

只有同时满足以下三条，才可以删除补丁：

1. **上游源码层面已保证同步 `identify` 不读未就绪 buffer**：升级目标版本的 `PickHelper.identify`（或 `PickBuffers` / `asyncIdentify` 架构重构）已保证当 `buffers` 因未完成的 `asyncIdentify` 处于 `ready === false` 时，同步 `identify` 不会跳到 `getId`/`getDepth` 返回 `-1` 的未就绪分支。例如上游原生改为 `if (this.dirty || !this.buffers.ready)`，或 `PickBuffers.getId/getDepth` 在未就绪时保证先完成同步读取，或 `asyncIdentify` 不再让同步 `identify` 暴露半就绪状态。
2. **未打补丁原生 Mol* 上行为与 E2E 全绿**：移除补丁后（脚本、`postinstall` 已不再改写 `node_modules`），在干净未补丁的原生 Mol* 上，直接针对原生 `PickHelper.prototype.identify`（ESM + CJS）跑三状态行为测试（`dirty=false, ready=false` 也必须能同步拿到有效命中且 buffer 被读取/恢复就绪）以及全套 Vitest 与浏览器 E2E（含 `shared navigation` `--repeat-each=5 --retries=0` 无重试回归）全部通过。
3. **修复已进入正式 release tag**：上游修复已合并并包含在正式发布的版本 tag 中（在本文档与 PR 中记录上游 PR/issue URL 和 release 版本号），而不只是合并到尚未发布的 `main` 分支。

## Upstream tracking

This section is maintained in English so it can be shared directly with Mol* maintainers and reviewed by the MolStudio owner. **Never submit anything to `molstar/molstar` automatically**: no issue, pull request, or comment may be filed by an automation agent. Filing is performed only by the repository owner (`@2333sky`) using their own GitHub account after an explicit owner decision.

### Tracking record

- **Upstream tracking date (latest review):** 2026-12-29 (initial baseline: 2026-12-28)
- **Mol* version analyzed:** 5.14.0 (exact pin `"molstar": "5.14.0"` in MolStudio `package.json`; both ESM `lib/` and CJS `lib/commonjs/` builds)
- **Status:** tracked in-repo; upstream submission deferred to repo owner decision.
  - Canonical draft state: `Status: Draft prepared — pending owner decision (not submitted upstream yet)`
  - Next step for owner: choose one of (a) submit the English issue draft below at `https://github.com/molstar/molstar/issues` (or submit a fork PR using the PR draft below) and paste the real upstream URL back into this `Status` field, or (b) record an explicit local-only decision here, e.g. `Status: Owner decision — track locally without upstream submission (YYYY-MM-DD, decided by @2333sky, reason: ...)` with a link to the decision comment/commit.
- **MolStudio tracking record location:** `docs/molstar-pick-patch.md` (this section), guarded by `src/tests/unit/molstar-pick-helper-patch.test.ts` and enforced in-repo by `postinstall` + `pretest --verify` + strict `EXPECTED_MOLSTAR_VERSION` pin.

**Rule before filing:** Do not file duplicate upstream issues without checking open `molstar/molstar` issues and PRs first. Never fabricate an upstream issue number or URL, and never mark a draft as submitted until the URL exists and has been verified.

### Upstream search log (read-only queries)

| Date (UTC) | Query / source | Result summary | Reviewer |
| --- | --- | --- | --- |
| 2026-12-28 | `repo:molstar/molstar buffers.ready` (GitHub Search API, read-only) | `total_count = 0` — no existing issue/PR matching `buffers.ready` root cause | 2333sky (baseline research) |
| 2026-12-28 | `repo:molstar/molstar PickHelper in:title,body` (GitHub Search API, read-only) | `total_count = 2` — `#2120` (open, `PickHelper.asyncIdentify draws pick programs before finalize() → locations undefined`, different root cause on `finalize()` order in `asyncIdentify`), `#1579` (closed, historical `convertCoordsToRay` picking coordinate issue, unrelated) | 2333sky (baseline research) |
| 2026-12-29 | `repo:molstar/molstar buffers.ready` (`gh api search/issues`, read-only re-check) | `total_count = 0` — still no upstream issue/PR mentioning `buffers.ready` | 2333sky (automated read-only review for PR-B5) |
| 2026-12-29 | `repo:molstar/molstar PickHelper in:title,body` (`gh api search/issues`, read-only re-check) | `total_count = 2` — unchanged: `#2120` still OPEN (`PickHelper.asyncIdentify draws pick programs before finalize() → locations undefined`), `#1579` still CLOSED (unrelated `asyncPicking` / `convertCoordsToRay` title context) | 2333sky (automated read-only review for PR-B5) |
| 2026-12-29 | `gh issue view 2120 --repo molstar/molstar` (read-only) | Confirmed `https://github.com/molstar/molstar/issues/2120` is OPEN, body proposes moving `finalizePrograms(['pick'], true)` from `identify()` into `render()` (or skipping unready programs in WebGL render items) | 2333sky (automated read-only review for PR-B5) |

### Relationship to adjacent upstream issues

- **`#2120`** — `https://github.com/molstar/molstar/issues/2120` (open at 2026-12-29): *PickHelper.asyncIdentify draws pick programs before finalize() → locations undefined*. Root cause is **shader program `finalize()` ordering**: `asyncIdentify` renders pick programs before `finalize()` has assigned uniform/attribute `locations` (notably under slow `KHR_parallel_shader_compile` in Firefox), causing `uDrawId` / `locations` undefined errors. Proposed fix there is moving `finalizePrograms(['pick'], true)` from `identify()` into `render()`.
  - Our issue has a **different, independent root cause**: even when all pick programs are properly finalized and draw cleanly, `asyncIdentify` leaves `buffers.ready === false` while its PBO fence is unresolved, and synchronous `identify()` gates its `render()` + `buffers.read()` on `this.dirty` alone. So synchronous `identify()` reads unready buffers and gets `-1` for every pixel. Both issues touch `PickHelper.identify` (and `#2120` explicitly discusses `identify()` calling `finalizePrograms(['pick'], true)`), so whichever lands upstream second must reconcile line context: our proposed guard `this.dirty || !this.buffers.ready` should wrap the render/read block regardless of whether `finalizePrograms` lives inside `render()` or directly inside `identify()`.
- **`#1579`** — `https://github.com/molstar/molstar/issues/1579` (closed): *Issue with asyncPicking using convertCoordsToRay = false*. Historical coordinate conversion issue (`convertCoordsToRay` / ray vs pixel coordinates), unrelated to `PickBuffers.ready` or `-1` unready-buffer pixels. Recorded here so future maintainers do not re-triage it as related.

Why this remains worth an upstream report: `Canvas3D.identify` is a public synchronous picking method, and Mol* itself calls the synchronous `canvasIdentify` path from `Canvas3dInteractionHelper.handleClick()`. A synchronous API that silently returns `undefined` because an unrelated asynchronous hover read is pending violates its own deterministic contract.

<details>
<summary>English upstream issue draft</summary>

Title:

```text
PickHelper.identify() returns empty hits while asyncIdentify PBO read is still pending (buffers.ready === false)
```

Body:

````markdown
## Summary

In Mol* `5.14.0` (tested version: `5.14.0`, verified in both the ESM `lib/mol-canvas3d/helper/pick-helper.js` and CommonJS `lib/commonjs/mol-canvas3d/helper/pick-helper.js` builds), a synchronous `PickHelper.identify()` call (and therefore `Canvas3D.identify()` / `plugin.canvas3d.identify()`) returns no hit (`undefined`) whenever a previous `PickHelper.asyncIdentify()` left a non-blocking PBO read pending (`this.buffers.ready === false`) while `this.dirty === false`.

In a real scene with an atom directly under the cursor, `identify()` reads unready/stale buffers where `PickBuffers.getId()` and `PickBuffers.getDepth()` return `-1` for every pixel, so `getPickingId()` returns `undefined`. This produces intermittent false misses on click/hover pointer picking and only happens probabilistically depending on GPU fence completion timing.

## Affected versions

- Tested on Mol* `5.14.0`.
- Both ESM (`lib/mol-canvas3d/helper/pick-helper.js`) and CJS (`lib/commonjs/mol-canvas3d/helper/pick-helper.js`) builds share the same `identify` / `asyncIdentify` logic.
- Also inspect `lib/mol-canvas3d/passes/pick.js` (`PickBuffers`) and `lib/mol-canvas3d/helper/interaction-events.js` (`Canvas3dInteractionHelper`).

## Root cause

1. `PickHelper.asyncIdentify(x, y, camera, frame)` (in `pick-helper.js`):
   - calls `this.prepare()` and, when `this.dirty` is true, calls `this.render(camera, frame)` **synchronously**, which sets `this.dirty = false` (`render()`);
   - then calls `this.buffers.asyncRead()`, which starts a non-blocking PBO read, creates a GPU `fenceSync`, and sets `this.buffers.ready = false` (`passes/pick.js`).
   - If `this.dirty` is already `false`, subsequent `asyncIdentify()` calls do not re-render and return a `tryGet()` handle that polls `this.buffers.check()` on the same pending read.
2. `PickBuffers.ready` stays `false` until `buffers.check()` observes the fence as signaled (`gl.clientWaitSync` not `TIMEOUT_EXPIRED`) and copies the PBO subdata back via `getSubData()`.
   - While the fence is still `TIMEOUT_EXPIRED`, `check()` returns `AsyncPickStatus.Pending` and `ready` remains `false`.
   - In normal viewer interaction, `Canvas3dInteractionHelper.tick()` only calls `pickData.tryGet()` when `this.inside` is true (`if (!this.inside) return;`). Once the pointer leaves the canvas (`leave()` sets `this.inside = false`), polling stops and a pending fence can leave `buffers.ready === false` indefinitely until the next sync `identify` or async read completes.
3. Meanwhile, upstream synchronous `PickHelper.identify(x, y, camera, frame)` only re-renders and reads buffers under `if (this.dirty)`:

   ```js
   identify(x, y, camera, frame) {
       this.prepare();
       if (this.dirty) {
           if (isTimingMode)
               this.webgl.timer.mark('PickHelper.identify');
           this.webgl.resources.finalizePrograms(['pick'], true);
           this.render(camera, frame);
           this.buffers.read();
           if (isTimingMode)
               this.webgl.timer.markEnd('PickHelper.identify');
       }
       return this.getPickData(x, y, camera);
   }
   ```

   Because `asyncIdentify` already set `dirty = false`, synchronous `identify()` skips `this.render()` and `this.buffers.read()`.
4. `getPickData()` → `identifyInternal()` → `this.buffers.getPickingId(...)` calls `getObjectId` / `getInstanceId` / `getGroupId` (`getId`) and `getDepth`, each of which starts with `if (!this.ready) return -1;`. `getPickingId()` sees `-1` and returns `undefined`.
5. Both application code (`canvas3d.identify(...)`) and Mol* itself (`Canvas3dInteractionHelper.handleClick()` → synchronous `canvasIdentify`) can hit this window, causing clicks immediately after hover/navigation (or after pointer leave before fence resolution) to be treated as empty clicks.

## Minimal reproduction

### A. Deterministic unit-style reproduction (no GPU timing dependence, runnable in a unit test or Node script with module mocks)

Construct a `PickHelper`-like receiver in the exact state `asyncIdentify()` leaves behind (`dirty = false`, `buffers.ready = false`) and invoke `PickHelper.prototype.identify` with mocked `render` / `buffers.read` / `getPickData` that mirror `PickBuffers` readiness semantics (`getId`/`getDepth` return `-1` when `!ready`):

```js
// Mirrors PickBuffers.getId/getDepth (`if (!this.ready) return -1`) and getPickingId (`-1` -> undefined):
function getPickingIdMock() {
  return this.buffers.ready ? { objectId: 1, instanceId: 1, groupId: 1 } : undefined;
}

function runIdentify(PickHelperProto, dirty, ready) {
  const calls = { render: 0, read: 0 };
  const self = {
    dirty,
    prepare() {},
    webgl: { resources: { finalizePrograms() {} }, timer: { mark() {}, markEnd() {} } },
    buffers: {
      ready,
      read() { this.ready = true; calls.read++; },
    },
    render() { this.dirty = false; calls.render++; },
    getPickData() {
      return getPickingIdMock.call(this) ? { id: { objectId: 1 }, position: [0, 0, 0] } : undefined;
    },
  };
  const result = PickHelperProto.prototype.identify.call(self, 10, 20, {}, 1);
  return { result, calls, readyAfter: self.buffers.ready };
}

// After `asyncIdentify()` started an asyncRead and cleared dirty:
const state = runIdentify(PickHelper, /* dirty */ false, /* ready */ false);
console.log(state);
// UNPATCHED 5.14.0: { result: undefined, calls: { render: 0, read: 0 }, readyAfter: false }
//                   -> false miss even though the rendered pick pass at (10, 20) contains object 1.
// WITH GUARD:       { result: { id: ... }, calls: { render: 1, read: 1 }, readyAfter: true }
```

Import `PickHelper` from `molstar/lib/mol-canvas3d/helper/pick-helper.js` (or `molstar/lib/commonjs/mol-canvas3d/helper/pick-helper.js`) to run this directly against the prototype.

### B. Browser DevTools console reproduction against a live viewer (`plugin.canvas3d` public API)

Prerequisites: a Mol* viewer with a protein loaded (e.g. `plugin` exposed on `window` in DevTools), WebGL2 async PBO picking supported. Note that `pickHelper` is a closure-local variable inside `Canvas3D` (not a property on `canvas3d`), so this browser snippet uses only public `canvas3d.asyncIdentify` and `canvas3d.identify`. `identify` accepts any 2-element array-like `[x, y]` in canvas CSS-pixel coordinates (`target[0]`, `target[1]`). The snippet races the GPU PBO fence, so misses depend on fence timing.

```js
// Run in DevTools console with pointer moved OFF the canvas (so interaction tick() does not poll tryGet()).
(async () => {
  const cv = plugin.canvas3dContext.canvas;
  const r = cv.getBoundingClientRect();
  let target = null;
  for (let x = 20; x < r.width - 20 && !target; x += 8) {
    for (let y = 20; y < r.height - 20 && !target; y += 8) {
      const p = plugin.canvas3d.identify([x, y]);
      if (p && p.id) target = [x, y];
    }
  }
  let misses = 0, trials = 0;
  const baseTarget = plugin.canvas3d.camera.state.target.slice();
  for (let i = 0; target && i < 50; i++) {
    // Nudge camera slightly and let one animation frame render so pickHelper.dirty becomes true:
    plugin.canvas3d.camera.setState({ target: [baseTarget[0] + (i % 2 ? 0.02 : -0.02), baseTarget[1], baseTarget[2]] });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    // asyncIdentify now enters `if (this.dirty)`: sync render (dirty=false) + buffers.asyncRead() (ready=false):
    plugin.canvas3d.asyncIdentify(target);
    // Immediately call synchronous identify in the SAME JS turn before any tick() fence poll:
    const syncHit = plugin.canvas3d.identify(target);
    trials++;
    if (!syncHit || !syncHit.id) misses++;
  }
  console.log(`false misses: ${misses}/${trials} at a point known to contain an object`);
  // UNPATCHED 5.14.0: misses > 0 whenever a PBO fence was still pending on synchronous identify.
  // WITH GUARD:       misses === 0 (each sync identify saw !buffers.ready and performed sync render + read).
})();
```

Two interactive live-timing ways to trigger the same state without camera nudges:
1. Move the pointer over an atom to trigger hover `asyncIdentify` and, before the next `tick()` resolves the fence, immediately invoke `plugin.canvas3d.identify(target)` synchronously — hit rate depends on GPU fence completion timing.
2. Hover over an atom and move the pointer out of the canvas before the GPU fence resolves: `Canvas3dInteractionHelper.tick()` returns early on `!this.inside` and stops polling `pickData.tryGet()`, extending the `dirty === false && buffers.ready === false` window so a subsequent click / `canvas3d.identify()` can return an empty hit.

## Expected behavior

Synchronous `identify()` always observes a valid pick buffer for the current camera/scene state (re-rendering and performing a synchronous `buffers.read()` when buffers are not ready), or its contract explicitly documents async-pending semantics and avoids exposing `-1` unready-buffer data as a "no hit" result. The minimal, backwards-compatible behavior is the former: synchronous callers continue to get a deterministic `PickData | undefined` result in the same tick.

## Proposed minimal patch

One-line guard change in `PickHelper.identify` (applies identically to `src/mol-canvas3d/helper/pick-helper.ts` and compiled ESM/CJS `lib/` outputs):

```diff
--- a/src/mol-canvas3d/helper/pick-helper.ts
+++ b/src/mol-canvas3d/helper/pick-helper.ts
@@
     identify(x: number, y: number, camera: Camera, frame?: Frame) {
         this.prepare();
-        if (this.dirty) {
+        if (this.dirty || !this.buffers.ready) {
             if (isTimingMode) this.webgl.timer.mark('PickHelper.identify');
             this.webgl.resources.finalizePrograms(['pick'], true);
             this.render(camera, frame);
             this.buffers.read();
             if (isTimingMode) this.webgl.timer.markEnd('PickHelper.identify');
         }
         return this.getPickData(x, y, camera);
     }
```

Notes on the diff:
- Preserves `this.prepare()` and the existing `finalizePrograms(['pick'], true)` → `render` → `buffers.read()` → `getPickData` sequence (and works whether or not `finalizePrograms` is moved into `render()` for `#2120`, provided the block still runs when `!this.buffers.ready`).
- Zero extra render/read overhead when `dirty === false && buffers.ready === true` — only one extra boolean property check.
- Does not change `asyncIdentify()` or its `tryGet()` contract. If an earlier async fence resolves later, `check()` only copies its own PBO data when polled; callers that call synchronous `identify()` immediately consume the freshly rendered and synchronously read buffers in the same tick.

## Alternatives considered

1. **Replace synchronous `identify` callers with `asyncIdentify`** — not viable as a drop-in fix: it changes the public `Canvas3D.identify` / `PickHelper.identify` synchronous return contract to an async/polled result, forcing every caller and adapter to become async and introducing races between the click/pointer event and the later resolved frame.
2. **Keep `this.dirty = true` after `buffers.asyncRead()` until the fence resolves** — also viable to discuss: `asyncIdentify` could set/keep `dirty = true` while the PBO read is pending (or until `tryGet` resolves), so synchronous `identify()` naturally enters its existing branch. Downside: `dirty` currently means "pick pass geometry needs re-render", so conflating it with buffer readiness may cause extra pick-pass redraws (e.g. inside `asyncIdentify`'s own `if (this.dirty)` gate or other `dirty` consumers) unless a separate flag is tracked. Guarding on `!this.buffers.ready` directly expresses the real invariant ("buffers must be ready to read") with a one-line change and no extra `dirty` state-machine changes.

## Related issues

- #2120 (`PickHelper.asyncIdentify draws pick programs before finalize() → locations undefined`) — different root cause (`finalize()` / `finalizePrograms` ordering in `asyncIdentify`), but touches the same `identify()` `finalizePrograms(['pick'], true)` line. If `finalizePrograms` is moved into `render()` for #2120, this `!this.buffers.ready` guard should still wrap the render/read block so `identify` re-renders and reads synchronously when `buffers.ready` is false.
````

</details>

### English upstream PR draft (if the owner prefers a pull request from a fork)

If the owner decides to contribute the fix as a pull request to `molstar/molstar` instead of an issue first, create a fork branch from the target upstream release branch (never push from automation) and use the following summary, expanded with the exact diff and linked issue if one is filed:

> **PR title:** `fix(pick): guard PickHelper.identify on buffers.ready so pending asyncIdentify reads cannot cause false misses`
>
> **PR description:**
> This PR changes `PickHelper.identify` from `if (this.dirty)` to `if (this.dirty || !this.buffers.ready)`. Currently `asyncIdentify()` renders synchronously (clearing `dirty`) and starts `buffers.asyncRead()` (clearing `buffers.ready`), so a synchronous `identify()` arriving before the PBO fence resolves — or after pointer leave stops `Canvas3dInteractionHelper.tick()` from polling `tryGet()` — skips `render()` and `buffers.read()`. `PickBuffers.getId()`/`getDepth()` then return `-1` on `!this.ready` and `getPickingId()` returns `undefined`, producing false misses for callers of synchronous `Canvas3D.identify` (and `Canvas3dInteractionHelper.handleClick`). The change only adds a readiness condition to the existing render-and-read branch, keeping zero extra renders/reads when buffers are clean and ready and leaving `asyncIdentify` semantics untouched; it also composes with moving `finalizePrograms` into `render()` as discussed in #2120. Suggested tests: a unit test on `PickHelper`/`PickBuffers` verifying that with `dirty = false` and `buffers.ready = false` (and a mocked pending fence), `identify()` performs a synchronous render + `buffers.read()` and returns valid pick data, plus regression cases confirming no redundant `render`/`read` occurs when `dirty = false` and `buffers.ready = true`.

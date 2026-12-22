# 远程 Linux GPU 与本地 CPU 部署

适用范围为一台 Linux 主机上的私有 Score 服务。一个实例使用一个凭据和一个数据目录。推荐服务器只监听回环地址，工作站用 SSH 转发，Agent 直接调本机转发端口，浏览器经同源代理访问。共享凭据不提供用户或项目隔离。

## 环境与安装

本地 CPU 按 [快速开始](../services/tmol/README.md) 操作。远程示例使用 Linux x86-64、Python 3.12、uv、支持 LoadCredential 的 systemd 和独立服务账号。以下安装布局假设管理员已把当前分支放在 /opt/molstudio。代码与虚拟环境对服务用户只读，不能依赖 /root 或个人家目录中的解释器。使用其他布局时同步修改 unit。新建环境时选用一组依赖。

```sh
cd /opt/molstudio
uv venv --python /usr/bin/python3.12 .venv
. .venv/bin/activate
# NVIDIA CUDA 13 示例，使用 PyPI 的 Linux torch wheel
uv pip install 'torch==2.15.0' 'tmol[cu13]==1.1.0' -r services/tmol/requirements.txt
uv pip check
```

上面组合已验证依赖解析，仍需在目标主机验证二进制兼容性。不要复用装过 CPU torch 的环境。其他 CUDA 大版本需要匹配的 [PyTorch](https://pytorch.org/get-started/locally/) 和 [TMol](https://github.com/RosettaCommons/tmol) 二进制包。CPU 服务器改用以下安装命令，并设置 TMOL_DEVICES=cpu。

```sh
uv pip install --torch-backend cpu 'torch==2.15.0+cpu' -r services/tmol/requirements.txt
```

先在目标机以部署身份检查驱动、可见设备和两套运行库。不要只看驱动报告的 CUDA 字段。必要时由管理员授予服务用户访问 GPU 设备的权限。

```sh
nvidia-smi
.venv/bin/python - <<'PY'
import torch, tmol
print(torch.__version__, torch.version.cuda, tmol.has_cuda())
assert torch.cuda.is_available() and tmol.has_cuda()
for i in range(torch.cuda.device_count()):
    print(i, torch.cuda.get_device_name(i), torch.empty(1, device=f"cuda:{i}").device)
PY
```

## systemd 常驻部署

以下为首次安装示例，使用受信任的管理员终端。凭据应通过受控方式分发到客户端，不写入仓库、启动参数、浏览器、VITE_* 或日志。LoadCredential 把文件交给进程，provider.env 只存非敏感配置。

```sh
cd /opt/molstudio
id molstudio >/dev/null 2>&1 || sudo useradd --system --user-group --home-dir /var/lib/molstudio-tmol --shell /usr/sbin/nologin molstudio
sudo install -d -m 0700 /etc/molstudio
sudo sh -c 'umask 077; test -e /etc/molstudio/provider.token || openssl rand -hex 32 > /etc/molstudio/provider.token'
sudo install -m 0600 services/tmol/deploy/provider.env /etc/molstudio/provider.env
sudo install -m 0644 services/tmol/deploy/molstudio-tmol.service /etc/systemd/system/
sudoedit /etc/molstudio/provider.env
sudo systemd-analyze verify /etc/systemd/system/molstudio-tmol.service
sudo systemctl daemon-reload
sudo systemctl enable --now molstudio-tmol
sudo systemctl status molstudio-tmol
sudo journalctl -u molstudio-tmol -n 60 --no-pager
```

首次 GPU 试运行先设 TMOL_CACHE_S=0，按[验收手册](tmol-testing.md)执行 --require-gpu。通过后恢复缓存并重启。systemd 启动成功仅表示进程存在，须检查 /v1/capabilities 的 ready 和真实作业。CUDA 不可用、设备索引错误或原生模块导入失败会阻止启动，不降级到 CPU。

## 配置参考

|变量|默认值|含义|
|---|---|---|
|TMOL_TOKEN_FILE / TMOL_TOKEN|必填其一|文件优先，去掉首尾空白。至少 32 个无空格可打印 ASCII 字符，建议随机 32 字节转 hex|
|TMOL_DEVICES|cpu|也可设 cuda:0 或 cuda:0,cuda:1。兼容旧 TMOL_DEVICE。一个可见索引一个串行子进程，不允许混合 CPU 或重复索引|
|CUDA_VISIBLE_DEVICES|系统配置|例如 2,5 映射到进程内 cuda:0,cuda:1，指定索引以进程内为准|
|TMOL_DATA_DIR|~/.local/state/molstudio-tmol|systemd 使用 /var/lib/molstudio-tmol。专用本地盘，目录权限 0700|
|TMOL_QUEUE_LIMIT|32|排队与运行中的任务总数。满时返回 429，建议不低于设备数量|
|TMOL_TIMEOUT_S|600|单次原生调用秒数。超时杀掉 Worker 并拉起新进程，不含排队时间|
|TMOL_RECYCLE|100|每个进程完成指定次数真实计算后回收，缓存命中不计数|
|TMOL_RETENTION_S|604800|普通非项目任务的保留上限，另有最近 128 条终态记录的数量限制|
|TMOL_PROJECT_STRUCTURES|64|单个项目可保存的结构数上限，超出返回 429。同一 sha 重复上传仍幂等|
|TMOL_PROJECT_HISTORY|100|每个（项目，结构）保留的已完成 Score 结果数，超出的旧结果随队列过期释放|
|TMOL_CACHE_S|3600|从原始成功时间起算的复用窗口，受记录保留限制。0 禁止读取缓存，不清除历史|
|TMOL_CACHE_NAMESPACE|default|部署模板为 lab-v1。更换驱动、硬件、依赖或计算策略后更改此值使旧缓存失效|
|OMP_NUM_THREADS|由运行环境决定|模板每个进程 2 线程，按实际 CPU 和并发测试调整|
|TMOL_URL|http://127.0.0.1:8788|MCP 和验收客户端使用。非回环地址要求 HTTPS|
|TMOL_DEV_PROXY|关闭|只在本地开发环境设为 1，注入凭据到固定的回环上游|

## 远程访问

在工作站运行以下命令并保持连接。仅转发到本机回环地址。

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:8788:127.0.0.1:8788 user@gpu-host
```

客户端将同一凭据存入仓库外的 0600 文件，设置 TMOL_TOKEN_FILE 和 NO_PROXY=127.0.0.1,localhost。代理网络保留所需 HTTP_PROXY、HTTPS_PROXY。MCP 配置见[接入示例](../services/tmol/README.md)。若工作台已使用 8788，可修改本地转发端口与 TMOL_URL，内置 Vite 代理固定使用 8788，其他端口请使用宿主代理。

生产网页由宿主验证用户及项目权限、限制请求大小和速率、执行同源与 CSRF 校验。仅允许 /compute/v1/ 下的必要接口，剥离客户端 Authorization 并由服务端注入上游凭据。不要把代理变成任意 URL 转发器。原生 API 默认无跨域授权。直接远程 HTTP 不允许传输令牌，须使用 TLS 终止或上述 SSH 隧道。开发代理只用于可信的单用户工作站，不能作为公网认证边界。

## 数据、恢复与轮换

- 只运行一个 Uvicorn 进程。每个数据目录用独占文件锁保护。SQLite 使用 WAL 和 FULL 同步，禁止把数据库放到 NFS 或由多个副本同时写入。不同实例使用不同数据目录。
- 普通任务提交时持久化输入与 seed。完成后去除任务记录中的输入。共享工作区会另外长期保存原始 PDB、选区、任务和结果，详见[工作区手册](workspace-pi-science.md)，结果仍含结构身份及科学数据。磁盘和备份需按敏感数据保护，删除记录不等于安全擦除。避免在日志打印请求体。
- 重启时恢复 queued，将中断的 running 重新排队。连续中断累计至第三次执行后标记失败。可能重复计算，终态有条件更新。取消运行中任务会终止该 Worker，其他设备继续计算。正常计算错误、超时或 Worker 崩溃会将该任务标为 failed，需用新请求 ID 重提。
- 每个 Worker 独立检查版本、代码和设备签名并复用成功结果。缓存键含 PDB 原文、seed、TMol/PyTorch 版本、引擎和 Worker 代码摘要、设备信息和命名空间。不同 GPU 索引不共享结果。命中保留原始计算用时与显存统计。并发首次请求可能各自计算。缓存不续期。修改显示输出格式不会改变只读评分。
- 同一个 Idempotency-Key 重试取回原任务，即使缓存已关闭或命名空间变更。不同输入重用同一键返回 409。任务记录淘汰后该键可重新使用。长期记录请由宿主另存。
- 维护时先停止接收新任务并等待运行任务结束。停止单元后备份整个状态目录，包括可能存在的 WAL 文件。恢复时使用兼容版本，保留目录归属和权限，启动后核对任务 ID。回滚前保留新版本备份。旧版内存服务无法读取 SQLite。
- 凭据轮换时原子替换 /etc/molstudio/provider.token，重启服务和 Vite，更新工作站凭据，确认旧令牌返回 401。切换团队时使用新数据目录，轮换密钥不会隔离既有记录。

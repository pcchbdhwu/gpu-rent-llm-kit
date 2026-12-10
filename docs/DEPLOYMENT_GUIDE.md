# 完整部署与多模型 / 多浏览器配置教程

本教程面向零基础用户与团队成员，覆盖从零安装本地 GPU 监测台、切换多种浏览器、在云端一键部署默认或自定义大模型，到执行防崩溃结构化批量抽取的完整步骤。

---

## 一、环境准备

| 组件 | 最低要求 | 说明 |
|---|---|---|
| 本地系统 | Windows 10/11（也支持 macOS / Linux） | Windows 脚本内置 UTF-8 BOM + CRLF 兼容 PowerShell 5.1 |
| Node.js | `>= 22.0` | 运行本地监测台 `watcher/` |
| Python | `>= 3.10` | 运行本地串联管线与云端批跑器 |
| 本地浏览器 | **Microsoft Edge（默认）** / Chrome / Chromium | 详见第三节 |
| 云端 GPU 推荐配置 | 显存 `>= 24 GiB`、内存 `>= 28 GiB`、数据盘 `>= 45 GiB` | RTX 5090 / vGPU-32GB / RTX 4090 / 4090D / RTX 3090 均适用 |

安装本地 Python 依赖（SSH 串联用）：
```bash
pip install paramiko requests
```

---

## 二、安装与启动本地监测台 (`watcher/`)

1. 克隆或解压本仓库到任意不含敏感目录的位置，进入 `watcher/`。
2. 安装 Node 依赖：
   ```bash
   cd watcher
   npm ci --no-audit --no-fund
   ```
3. 启动服务：
   - **Windows 推荐**：直接双击 `watcher/启动监测台.cmd`（脚本自动检查 Node 22+、依赖并优先使用 Microsoft Edge 隔离内核）。
   - **命令行通用**：
     ```bash
     cd watcher
     PORT=8787 node src/server.mjs
     ```
4. 打开控制台：`http://127.0.0.1:8787`。

### 推荐任务配置策略（防漏卡 + 防误花钱）
- **先测后买**：第一轮务必先建 `action: observe`（`paidConsent: false`），确认跨区翻页、选镜像和页面真实报价解析全绿，再改用 `auto_once`。
- **CUDA 与架构匹配铁律**：
  - **RTX 5090 / 5090 D（Blackwell 架构）**：必须选择 **CUDA 12.8+** 镜像（例如 `PyTorch 2.8.0 / Python 3.12 / CUDA 12.8`）。
  - **RTX 3090 / 4090 / 4090D / vGPU-32GB**：建议选择 **CUDA 12.1 或 12.4** 镜像，避免过滤掉驱动上限为 12.4/12.6 的高性价比老宿主。
  - 若同时盯 5090 与 3090/4090/vGPU，建议拆成**两个型号不重叠的任务**——监测台内置**全局单卡付费锁**，任一任务先下单即自动暂停另一任务，绝不会重复租用多台。
- **价格上限建议**：
  - `maxGpuHourly` 与 `maxTotalHourly` 按预算明确填写（例如 `4` 元/小时）；
  - `maxStorageDaily` 建议设为 `0.5` ~ `1`（避免设为 `0.01` 导致正常数据盘计费被误拒）。
- **24 小时挂机须知**：关闭网页标签页不会停止监测，但需保持电脑不休眠且命令行后台进程不关闭；租到 1 台后监测台会自动停单，**绝不会自动帮你给云端实例关机**，用完请及时在云平台控制台关机或释放。

---

## 三、多浏览器适配指南（默认 Edge）

本工具严格禁止擅自读取宿主浏览器的默认 `User Data` 目录，也不导出或落盘明文 Cookie。支持 3 种合法接入方式：

| 浏览器模式 | 触发方式 | 适用场景 |
|---|---|---|
| **Microsoft Edge 隔离内核（默认）** | Windows 下 `start-watcher.ps1` 自动设置 `AUTODL_BROWSER_CHANNEL=msedge` | 绝大多数 Windows 机器开箱即用，免下 150MB Chromium |
| **Google Chrome 隔离内核** | 启动前设置 `AUTODL_BROWSER_CHANNEL=chrome` | 习惯使用 Chrome 或未装 Edge 的环境 |
| **Playwright 内置 Chromium** | 显式设置 `AUTODL_BROWSER_CHANNEL=chromium`（Windows 启动器会自动安装；Linux/macOS 可运行 `npx playwright install chromium`） | Linux/macOS 或未安装 Edge/Chrome 的环境 |
| **人工授权连接已登录的 Edge / Chrome** | Windows 运行 `watcher/连接已登录的Edge或Chrome.cmd` 并按提示完成授权 | 当目标网站登录页的人机校验拦截自动化隔离窗口时使用 |

示例（Windows PowerShell 切换到 Chrome 隔离内核）：
```powershell
$env:AUTODL_BROWSER_CHANNEL = 'chrome'
powershell -ExecutionPolicy Bypass -File .\watcher\start-watcher.ps1
```

---

## 四、多大模型云端部署指南（默认 Qwen4-35B-A3B IQ2_S）

抢到云端 GPU 实例并 SSH 登录后，把 `cloud_kit/` 上传到数据盘（如 `/root/autodl-tmp/cloud_kit/`），通过统一入口 `deploy_model.sh` 部署：

### 1. 默认预设：`qwen4-35b-iq2s`（推荐，防崩溃生产级配置）
- **模型**：`SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-IQ2_S`（Shard 1 + `iq4_nl` PLE Shard 2 + `mmproj`）
- **引擎**：`llama.cpp` (`llama-server b13065+` CUDA)
- **核心防崩参数**：CPU 侧惰性 mmap PLE + Q8 KV Cache + `-ngl 99` + `-fa on` + 单并发队列 + 3 级完整性校验（字节数 + GGUF 魔数头 + SHA-256）+ `8 tok/s` 实时推理金丝雀测试。
- **启动命令**：
  ```bash
  bash /root/autodl-tmp/cloud_kit/deploy_model.sh \
    --preset qwen4-35b-iq2s \
    --work-root /root/autodl-tmp \
    --quant-tier IQ2_S \
    --ple-variant iq4_nl \
    --ctx-size 16384
  ```
- **可选加速**：AutoDL 默认自动尝试加载 `/etc/network_turbo` 并设置 `HF_ENDPOINT=https://hf-mirror.com`；在海外节点（如 Colab / 海外云）可显式设置 `HF_ENDPOINT=https://huggingface.co`。

### 2. 切换其他大模型预设

| 预设名 | 后端 | 适用显存 | 启动命令 |
|---|---|---|---|
| `qwen4-35b-iq2s`（默认） | `llama.cpp` | ≥24 GB（12–16 GB 亦可 8K 上下文运行） | `bash cloud_kit/deploy_model.sh --preset qwen4-35b-iq2s` |
| `qwen2.5-7b-vllm` | `vLLM` | ≥16 GB | `bash cloud_kit/deploy_model.sh --preset qwen2.5-7b-vllm` |
| `qwen3-30b-a3b-llamacpp` | `llama.cpp` | ≥24 GB | `bash cloud_kit/deploy_model.sh --preset qwen3-30b-a3b-llamacpp` |
| `ollama-generic` | `Ollama` | 取决于所选模型 | `OLLAMA_MODEL=qwen2.5:14b bash cloud_kit/deploy_model.sh --preset ollama-generic` |

### 3. 扩展任意自定义模型
在 `cloud_kit/presets/` 下新建 `<your-preset>.json`（包含 `backend`、`model`、`context`、`port`），只要后端提供标准 OpenAI `/v1/chat/completions` 接口（监听 `127.0.0.1:18080`），`cloud_kit/cloud_batch_runner.py` 即可无缝接入批跑。

---

## 五、抢到卡后本机一键串联抽取 (`pipeline/`)

1. **配置 SSH 别名（推荐，免明文密码）**：在本地 `~/.ssh/config` 中配置你的云主机别名（如 `Host autodl-job`），或在运行时按提示使用交互式隐藏输入（绝不把密码写进命令行参数或 JSON）。
2. **准备配置文件**：
   ```bash
   cp pipeline/config.example.json pipeline/config.local.json
   ```
   编辑 `pipeline/config.local.json`，核对 `watcher_url`、`instance_id`、`ssh_alias`、`preset` 与预算上限。
3. **先跑只读预检**：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\pipeline\run_after_grab.ps1 `
     -Config .\pipeline\config.local.json `
     -InputFile .\tasks.jsonl `
     -Preflight
   ```
4. **运行完整闭环（每 25 条落盘拉回，支持断线续跑）**：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\pipeline\run_after_grab.ps1 `
     -Config .\pipeline\config.local.json `
     -InputFile .\tasks.jsonl
   ```
   - 如需在**结果全部拉回本机且 SHA-256 核验通过后**自动远程关机，可显式追加 `-AutoPoweroff`。

---

## 六、常见排错

1. **云端下载报磁盘满**：部署权重前 `autodl_oneclick_setup.sh` 强制校验 `--work-root /root/autodl-tmp` 可用空间 `>= 45 GiB`（切勿写入 30 GB 系统盘 `/root`）；权重部署完毕进入 `pipeline` 批跑阶段时，默认强制校验部署后剩余空间 `min_free_disk_gib >= 4 GiB`（可在 `config.local.json` 中调高）。
2. **本地 `127.0.0.1:18080` 请求被代理劫持**：`autodl_oneclick_setup.sh` 已强制注入 `NO_PROXY=127.0.0.1,localhost,::1`，如手动跑自定义服务请确保同样设置。
3. **分享仓库或打包给队友前**：切勿打包 `watcher/.runtime/`、`pipeline/config.local.json` 或任何本地运行日志；先执行 `python -B scripts/check_sanitized.py` 确认 0 告警。

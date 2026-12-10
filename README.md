# GPU Rent & Multi-LLM Extraction Kit

一套面向云端按量 GPU（默认适配 AutoDL）的**端到端自动化套件**：覆盖「跨区跨型号最便宜优先监测与防重复抢卡 → 硬件与驱动预检 → 一键部署大模型服务（防 OOM / 完整性校验 / 速度金丝雀）→ 每 25 批断点续传结构化抽取 → 安全关机提醒」。

> **默认组合**：浏览器默认 **Microsoft Edge**（同时支持 Chrome / Playwright Chromium）；大模型默认 **Qwen4-35B-A3B (`IQ2_S` + `iq4_nl` PLE，`llama.cpp`)**（同时内置 Qwen2.5-7B vLLM、Qwen3-30B-A3B llama.cpp、Ollama 等多模型预设）。
> **安全底线**：本仓库零内置凭据、零 Cookie、零私密 IP。账号登录与 SSH 密码全部由使用者在本地交互输入或经环境变量按需传入，绝不落盘到代码或日志。

---

## 目录结构

```text
gpu-rent-llm-kit/
├── watcher/                    # 本地 GPU 监测台（Node.js + Playwright，监听 127.0.0.1:8787）
│   ├── 启动监测台.cmd            # Windows 隔离模式启动入口（默认 Edge 内核）
│   ├── 连接已登录的Edge或Chrome.cmd  # 连接本机显式授权的 Edge/Chrome 会话入口
│   ├── start-watcher.ps1       # 自动检测 Node 22+ / 依赖 / Edge 或 Chromium 内核
│   ├── examples/               # 价格上限留空的安全模板（observe / auto_once / power_on）
│   └── docs/                   # 监测台详细说明、安全边界与回退手册
├── cloud_kit/                  # 云端大模型一键部署与防崩批跑套件
│   ├── deploy_model.sh         # 统一多模型部署入口（默认 --preset qwen4-35b-iq2s）
│   ├── autodl_oneclick_setup.sh# 默认模型完整 fail-closed 安装、校验与 8 tok/s 金丝雀
│   ├── cloud_batch_runner.py   # OpenAI 兼容端点批跑器（单并发、断点续传、严格校验）
│   └── presets/                # 多模型预设（qwen4-35b-iq2s / qwen2.5-7b-vllm / qwen3-30b-a3b / ollama）
├── pipeline/                   # 抢到卡后的本地串联控制器
│   ├── autodl_post_grab_pipeline.py  # 预检 -> 部署 -> 分批抽取 -> 拉回校验 -> 可选关机
│   ├── run_after_grab.ps1      # Windows 一键执行封装
│   └── config.example.json     # 脱敏配置模板（复制为 config.local.json 后按需填写）
├── scripts/
│   └── check_sanitized.py      # 发布前自动脱敏与敏感信息门禁脚本
├── docs/
│   └── DEPLOYMENT_GUIDE.md     # 人类完整部署与多模型/多浏览器切换教程
├── AGENT_DEPLOY.md             # 给 AI Agent 的一键自动化部署指令与验收标准
└── llms.txt                    # 供 Agent 快速索引仓库结构的清单
```

---

## 3 分钟快速上手（默认配置：Edge + Qwen4-35B-A3B IQ2_S）

### 第 1 步：启动本地监测台并登录
1. 确认已安装 **Node.js 22+** 与 **Python 3.10+**（Windows 推荐同时安装 `pip install paramiko`）。
2. 进入 `watcher/` 目录：
   - **默认隔离 Edge 模式**：双击 `watcher/启动监测台.cmd`（或运行 `powershell -ExecutionPolicy Bypass -File watcher/start-watcher.ps1`）。
   - **或连接已登录 Edge / Chrome 模式**：若网站登录验证限制自动化隔离窗口，可改用 `watcher/连接已登录的Edge或Chrome.cmd` 并按页面提示完成人工授权连接。
   - **切换其他浏览器**：设置环境变量 `AUTODL_BROWSER_CHANNEL=chrome`（Chrome）或显式设置 `AUTODL_BROWSER_CHANNEL=chromium`（使用 Playwright 内置 Chromium）。
3. 在浏览器打开 `http://127.0.0.1:8787`，先用 `observe`（只监测、不付费）试跑 1 轮确认库存扫描与报价解析正常，再按需启用 `auto_once`（一次性付费，全局单卡锁，最多只租 1 台即停）。

### 第 2 步：在抢到的云端 GPU 上一键部署大模型
SSH 登录云端实例后，上传 `cloud_kit/` 到 `/root/autodl-tmp/cloud_kit/` 并运行：

```bash
# 1) 默认模型：Qwen4-35B-A3B (IQ2_S + iq4_nl PLE, llama.cpp, 16K ctx)
bash /root/autodl-tmp/cloud_kit/deploy_model.sh --preset qwen4-35b-iq2s --work-root /root/autodl-tmp

# 2) 切换其他模型预设（任选其一）
bash /root/autodl-tmp/cloud_kit/deploy_model.sh --preset qwen2.5-7b-vllm
bash /root/autodl-tmp/cloud_kit/deploy_model.sh --preset qwen3-30b-a3b-llamacpp
bash /root/autodl-tmp/cloud_kit/deploy_model.sh --preset ollama-generic
```

### 第 3 步：本机一键串联预检、部署与分批抽取
1. 复制 `pipeline/config.example.json` 为 `pipeline/config.local.json`（已被 `.gitignore` 忽略），填入你的 `instance_id`、`ssh_alias`、`preset` 与预算上限。
2. 先做只读预检，确认实例身份绑定、显卡/显存、有效内存、驱动 CUDA 版本与数据盘可用空间达标（`autodl_oneclick_setup.sh` 在下载权重前强制校验 `>= 45 GiB`，`pipeline` 批跑阶段默认强制校验部署后剩余空间 `min_free_disk_gib >= 4 GiB`；请确保第 2 步已在远端启动目标模型服务后再跑正式批处理）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\pipeline\run_after_grab.ps1 -Config .\pipeline\config.local.json -InputFile .\your_tasks.jsonl -Preflight
   ```
3. 正式运行（默认不自动关机，需完成后自动关机请显式追加 `-AutoPoweroff`）：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\pipeline\run_after_grab.ps1 -Config .\pipeline\config.local.json -InputFile .\your_tasks.jsonl
   ```

---

## 更多文档
- **完整部署与排错教程**：[docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md)
- **给 AI Agent 一键部署指南**：[AGENT_DEPLOY.md](AGENT_DEPLOY.md)
- **监测台安全模型与回退手册**：[watcher/docs/SECURITY.md](watcher/docs/SECURITY.md)、[watcher/docs/ROLLBACK.md](watcher/docs/ROLLBACK.md)

## 发布前脱敏自检
任何二次分发或提交前，请务必运行：
```bash
python -B scripts/check_sanitized.py
```
确认输出 `Sanitation findings: 0` 且退出码为 `0`。

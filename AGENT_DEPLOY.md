# AI Agent 一键部署协议 (`AGENT_DEPLOY.md`)

本文件专为 **AI 编程代理（Antigravity / Codex / Claude Code / Cursor / OpenCode 等）** 编写。当用户要求“一键部署本仓库”时，Agent 应严格按以下确定性步骤执行，不擅自硬编码敏感信息、不触碰宿主浏览器默认 `User Data`、不静默开启付费下单。

---

## 给用户的复制即用提示词

把下面整段发给你的 AI Agent 即可一键完成本地环境安装与验收（默认 **Edge + Qwen4-35B-A3B IQ2_S**，括号内参数可按需替换）：

```text
请阅读本仓库的 AGENT_DEPLOY.md 并按步骤完成一键部署：
- 浏览器偏好：msedge（可选：chrome / chromium / connected-edge）
- 默认大模型预设：qwen4-35b-iq2s（可选：qwen2.5-7b-vllm / qwen3-30b-a3b-llamacpp / ollama-generic）
- 预算上限（先仅 observe 只监测不付费）：GPU <= 4 元/小时，存储 <= 1 元/天
- 严格要求：不读取宿主浏览器 User Data，不写入任何密码/Cookie 到仓库文件，完成后执行全部验收命令并汇报真实退出码。
```

---

## Agent 确定性执行步骤

### Step 0：环境前置检查（只读）
```bash
node -v        # 必须 >= v22.0.0
python --version  # 必须 >= 3.10
python -B scripts/check_sanitized.py  # 必须 exit 0
```
若缺失 Node 22+ 或 Python 3.10+，立即停止并向用户报告缺失项，不要静默跳过。

### Step 1：安装本地监测台依赖与语法验收
```bash
cd watcher
npm ci --no-audit --no-fund
node scripts-check.mjs
```
- **浏览器通道路由**：
  - Windows 且检测到 `msedge.exe`（默认）：`AUTODL_BROWSER_CHANNEL=msedge`（免装 Playwright Chromium）。
  - 用户指定 Chrome：`AUTODL_BROWSER_CHANNEL=chrome`。
  - Linux/macOS 或指定 Chromium：显式设置 `AUTODL_BROWSER_CHANNEL=chromium`，并执行 `npx --yes playwright install chromium`。
  - 若目标站点安全验证拦截隔离窗口：引导用户手动运行 `watcher/连接已登录的Edge或Chrome.cmd` 完成人工登录与授权，**严禁尝试绕过验证码或读取宿主 `User Data`**。

### Step 2：安装本地 Python 串联依赖与本地配置初始化
```bash
pip install paramiko requests
python -B -m py_compile pipeline/autodl_post_grab_pipeline.py cloud_kit/cloud_batch_runner.py scripts/check_sanitized.py
```
从模板复制本地配置（已被 `.gitignore` 忽略，切勿 `git add`）：
```bash
cp pipeline/config.example.json pipeline/config.local.json
```
按用户选择的预设写入 `pipeline/config.local.json` 的 `"preset"` 字段（默认 `"qwen4-35b-iq2s"`）。

### Step 3：启动监测台并执行健康探针
- **注意（Windows GUI 隔离）**：如果 Agent 的 shell 处于非交互/隐藏桌面会话中，请勿在隐藏会话内拉起需人工登录的图形窗口；应直接提示用户双击 `watcher/启动监测台.cmd`（或 `watcher/连接已登录的Edge或Chrome.cmd`）。
- 服务就绪后验证只读健康接口：
  ```bash
  curl -sS http://127.0.0.1:8787/api/health
  # 预期返回 {"ok":true,...}
  ```

### Step 4：首轮安全试跑（强制先 `observe`）
- 仅在用户明确完成人工登录后，先以 `action: "observe"`、`paidConsent: false` 跑 1 轮只读扫描，核实报价解析与硬件底线过滤正常；
- 仅当用户显式确认付费授权后，才可创建 `action: "auto_once"`、`paidConsent: true` 任务。

### Step 5：抢到卡后的云端模型一键部署与批跑
待用户提供云端实例的 SSH 连接信息并完成 `~/.ssh/config` 别名（如 `autodl-job`）与 `pipeline/config.local.json` 的 `instance_id` / `expected_remote_hostname` 绑定后（密码仅由用户在终端隐藏输入或经 SSH 密钥提供，严禁写入命令行参数/日志/文件）：
```bash
# 1) 上传 cloud_kit/ 并在远端云主机一键部署并启动所选大模型服务（默认 qwen4-35b-iq2s）
scp -r ./cloud_kit autodl-job:/root/autodl-tmp/cloud_kit
ssh autodl-job "bash /root/autodl-tmp/cloud_kit/deploy_model.sh --preset qwen4-35b-iq2s --work-root /root/autodl-tmp"
```
```powershell
# 2) 本机只读预检（校验回执、实例身份绑定、GPU/VRAM、RAM、CUDA 驱动与数据盘余量）
powershell -NoProfile -ExecutionPolicy Bypass -File .\pipeline\run_after_grab.ps1 `
  -Config .\pipeline\config.local.json -InputFile .\tasks.jsonl -Preflight

# 3) 启动断点续传批跑（默认不自动关机；需在全部拉回校验后关机请显式加 -AutoPoweroff）
powershell -NoProfile -ExecutionPolicy Bypass -File .\pipeline\run_after_grab.ps1 `
  -Config .\pipeline\config.local.json -InputFile .\tasks.jsonl
```

---

## Agent 完工验收清单（全部需真实退出码 0）
1. **发布前干净工作树脱敏门禁**（在执行 `npm ci` / 生成 `config.local.json` 之前，或对干净 checkout 运行）：`python -B scripts/check_sanitized.py` → `Sanitation findings: 0`
2. `cd watcher && node scripts-check.mjs` → `exit 0`
3. Python 语法检查（避免写入 `__pycache__`）：`python -B -c "import ast,pathlib;[ast.parse(pathlib.Path(p).read_text(encoding='utf-8')) for p in ('pipeline/autodl_post_grab_pipeline.py','cloud_kit/cloud_batch_runner.py','scripts/check_sanitized.py')]"` → `exit 0`
4. `http://127.0.0.1:8787/api/health` → `{"ok":true}`
5. `git status --short` 中无任何 `.runtime/`、`config.local.json`、明文密码或 Cookie 被追踪。

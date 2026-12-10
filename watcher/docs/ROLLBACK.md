# 停止 · 还原 · 回滚

所有路径都相对项目根目录（也就是 `package.json` 和 `启动监测台.cmd` 所在的那一层），不要写死个人绝对路径。

上游基线（本次改动的比较基准）：

```
63892ca84253a26565d9a094606a4ea5dc99ffd1
```

---

## 1. 一键停止本地后台

按顺序任选一种：

1. **关掉黑窗口**，或在黑窗口里按 `Ctrl+C`（正常退出，会先跑完当前页面动作）。
2. 页面「停止」不可用时，在项目根目录执行：

   ```bat
   npm run stop
   ```

3. 图形界面：任务管理器里结束 `node.exe`（最粗暴，可能有半截提交没核对完，不建议）。

> 页面上的 **「停止任务」** 按钮只停止那条任务的本地监测，不能代替上面的“停止本地后台”。

确认已停止：`http://127.0.0.1:8787/api/health` 打不开，且项目根目录下的 `.runtime\server.lock` 已消失。

> 默认端口统一为 **`8787`**（`src/server.mjs`、`启动监测台.cmd`、`start-watcher.ps1` 都是 8787，`npm run stop` 也按 8787 停）。
> 如果你手动改过 `AUTODL_WATCH_PORT`，把上面的 8787 换成你自己的端口。

> 停止的只是**本地监测**。AutoDL 云端实例照旧计费，请到 AutoDL 控制台关机。

---

切回专用浏览器时，在同一命令提示符先执行 `set "AUTODL_BROWSER_MODE=isolated"`，再执行 `call "启动监测台.cmd"`。回到 Ego 可重新打开命令提示符后双击原启动器。

## 2. 本地数据在哪（回滚前先备份）

| 位置（相对项目根目录） | 内容 |
| --- | --- |
| `.runtime\state.json` | 任务、设置、每台机器的就绪回执（`task.readyReceipt`，schema `compute_ready_v1`） |
| `.runtime\browser-profile\` | 仅 isolated 模式使用的专用浏览器资料。Ego / CDP 登录由浏览器管理 |
| `.runtime\server.lock` | 运行锁，正常退出后自动消失 |

- 迁移位置：设置环境变量 `AUTODL_RUNTIME_DIR` 指到别的目录；macOS 默认用 `.runtime-macos`。
- 备份任务记录时，正常停止监测台，将 `state.json` 复制到自己的备份目录。恢复前核对提交记录。登录仍由原浏览器管理。
- 只想清空任务记录：停掉后台，删 `.runtime\state.json`（云端机器不受影响）。

---

## 3. 只还原前端和脚本（推荐）

不碰后端和其它代码，只把本次改过的基线已跟踪前端与脚本恢复到基线版本：

```bat
git checkout 63892ca84253a26565d9a094606a4ea5dc99ffd1 -- public/index.html public/app.js public/style.css examples/create-observe.json examples/clone-observe.json "启动监测台.cmd"
```

如需同时清理本次新增的未跟踪文件（先用 `-n` 预览再执行）：

```bat
git clean -fdn -- examples docs start-watcher.ps1
git clean -fd -- examples docs start-watcher.ps1
```

执行完刷新页面即可（后台不用重启）。

---

## 4. 整体回滚到基线

先看现在在哪、改了什么：

```bat
git rev-parse --short HEAD
git status --short
```

### 4.1 先备份未提交改动（推荐，最安全）

如果当前工作区有尚未提交的本地改动（例如 `git status --short` 不为空），先用 `stash` 打包备份，再恢复基线；这样以后随时可以把改动完整找回：

```bat
git stash push -u -m "backup-before-rollback"
git checkout 63892ca84253a26565d9a094606a4ea5dc99ffd1 -- .
```

### 4.2 直接丢弃本次改动并恢复全部文件到基线（保留 `.runtime\`）

> 注意：下面两条命令会**永久丢弃**工作区里未提交、未 `stash` 的修改和新增文件，后续不能靠 `git switch -` 找回；如需保留请先执行上面的 4.1。

```bat
git checkout 63892ca84253a26565d9a094606a4ea5dc99ffd1 -- .
```

如需连同本次新增未跟踪源码/模板/文档一并清除（不影响被 `.gitignore` 忽略的 `.runtime\`），先用 `-n` 预览再清理：

```bat
git clean -fdn
git clean -fd
```

### 4.3 恢复刚才通过 4.1 备份的改动

仅当执行过 4.1 的 `git stash push -u` 时，可用下面命令找回改动：

```bat
git stash pop
```

---

## 5. 注意

- `git checkout <commit>` 只覆盖**已跟踪**文件，**不会删除未跟踪的新文件**：本次新增/未 `git add` 的
  `start-watcher.ps1`、`public/favicon.svg` 等会继续留在目录里，需要手动删。
  先看清楚会被删什么（**`-n` 是演练，不真删**）：

  ```bat
  git ls-files --others --exclude-standard
  ```

  确认里面只有本次新增的文件后，再真删：

  ```bat
  git clean -fd -- public examples docs start-watcher.ps1 "启动监测台.cmd"
  ```

  只删单个文件：`del start-watcher.ps1`（或直接删 `public\favicon.svg`）。
- 不要用 `git reset --hard`：会连未提交的改动一起丢掉，`git checkout` + `git clean` 已经够用。
- 不要用 `git clean -fdx`：`-x` 会把 `.runtime\`（任务记录与登录态）也删掉。
- 回滚了前端但后台还在跑旧代码时，页面顶部会提示「后台运行旧代码」：先在黑窗口 `Ctrl+C`，再重新双击 `启动监测台.cmd`。
- 回滚不会动 `.runtime\`（被 `.gitignore` 忽略），任务与回执都还在。
- 回滚后如果任务状态显示 `UNKNOWN`，先到 AutoDL 控制台核对实例，再决定重新建立还是恢复。

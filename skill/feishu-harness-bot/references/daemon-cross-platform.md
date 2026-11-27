# 跨平台后台静默守护、开机自启与验活方案

用户在本地可视化配置网页点击 **「连接并启动助手」** 后，系统会自动以静默方式拉起后台常驻进程。本参考用于 AI 验活、手动启停、配置开机自启与跨平台守护排障。

> **通用前置原则**
> 1. 严禁双实例抢连：拉起新守护前先确认没有残留的前台 `node src/index.mjs` 进程。
> 2. 后台服务 `PATH` 通常比交互终端短，需确保 `node`、`git` 及已启用的 Coding CLI 目录都在服务 `PATH` 中。
> 3. 切勿把任何密钥硬编码进脚本、计划任务、plist 或 systemd unit，统一由项目根目录 `.env` 加载，AI 严禁读取或打印 `.env`。

---

## 一、AI 自动验活检查（零密钥读取）

用户点击启动按钮后，AI 按以下 3 项确认服务健康，不触碰任何敏感配置：

1. **进程与 PID 锁**：确认 `data/bot.pid` 对应的守护与 `node` 进程存活，且只存在 1 个运行实例。
2. **日志连线信号**：查看 `logs/bot.log` 末尾 30 行，确认出现飞书长连接已建立且无持续崩溃重启报错。
3. **豆包工作 MCP 健康检查（若启用）**：请求 `http://127.0.0.1:18920/healthz`，确认返回 `{"ok":true,"service":"feishu-harness-doubao-mcp"}`（该接口仅返回存活状态，不含任何密钥或路径）。

---

## 二、Windows 方案（VBS 窗口模式 0 静默守护 + 用户级计划任务）

完全适配 Windows 10 / 11 自带 PowerShell 5.1，**无需管理员权限**，全程隐藏黑框不抢前台焦点。

### 2.1 新手零命令入口与内置运维脚本

- **打开配置网页（新手首选）**：双击仓库根目录 `双击打开飞书助手配置.vbs`，以窗口模式 `0` 隐藏终端并直接弹出 `http://127.0.0.1:18921` 配置网页。
- **静默拉起后台守护**：双击 `ops\start-hidden.vbs`，或在后台隐藏窗口执行：

```powershell
# 1. 单次后台静默启动（VBS 窗口模式 0，无黑框弹窗）
wscript.exe ops\start-hidden.vbs

# 2. 注册当前用户级开机自启计划任务（无需管理员权限，-StartNow 同时立即启动）
powershell -WindowStyle Hidden -ExecutionPolicy Bypass -File ops\install-task.ps1 -StartNow

# 3. 干净停止后台守护与全部关联子进程
powershell -WindowStyle Hidden -ExecutionPolicy Bypass -File ops\stop-bot.ps1

# 4. 卸载登录自启计划任务（加 -StopBot 同步停止正在运行的机器人）
powershell -WindowStyle Hidden -ExecutionPolicy Bypass -File ops\uninstall-task.ps1 -StopBot
```

### 2.2 VBS 窗口模式 0 守护机制

- **彻底无黑框**：`ops/start-hidden.vbs` 通过 `WScript.Shell.Run(cmd, 0, False)`（窗口样式 `0` 代表完全隐藏且不激活焦点）调用 `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ops\run-bot.ps1`，子进程再以 `CreateNoWindow = $true` 拉起 `node src/index.mjs`。
- **单实例 PID 锁**：守护脚本写入并校验 `data/bot.pid`，检测到已有存活实例时直接退出，防止重复消费飞书消息。
- **指数退避重启**：进程正常退出（退出码 `0`）时守护优雅结束；异常崩溃按 `5s -> 15s -> 30s -> 60s` 退避重启，稳定运行超过 60 秒自动重置退避计时。
- **自动日志轮转**：日志持续写入 `logs/bot.log`；单文件超过 `10 MB` 自动轮转为 `logs/bot.log.1`，同时关闭控制台重复输出。
- **完整进程树清理**：`ops/stop-bot.ps1` 先停守护进程，再递归终止其下所有 `node` 与子进程，最后清理 `data/bot.pid`。

### 2.3 后台验活检查（Windows）

```powershell
# 查看末尾 40 行运行日志
Get-Content logs\bot.log -Tail 40

# 检查用户级计划任务状态
Get-ScheduledTask -TaskName "FeishuAgyBot" | Format-List TaskName, State
```

---

## 三、macOS 方案（用户级 `launchd` LaunchAgent）

使用当前登录用户级 `LaunchAgent` 实现开机自启、崩溃拉起与无终端后台运行，无需 `sudo`。

### 3.1 写入 plist 配置

保存为 `~/Library/LaunchAgents/com.feishu-harness-bot.plist`，将 `<PROJECT_DIR>`、`<NODE_BIN>` 与 `<EXTRA_PATH>` 替换为本机路径（可用 `pwd`、`which node` 获取）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.feishu-harness-bot</string>

  <key>WorkingDirectory</key>
  <string><PROJECT_DIR></string>

  <key>ProgramArguments</key>
  <array>
    <string><NODE_BIN></string>
    <string>src/index.mjs</string>
  </array>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string><EXTRA_PATH>:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>LOG_TO_CONSOLE</key>
    <string>false</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>

  <key>ThrottleInterval</key>
  <integer>15</integer>

  <key>StandardOutPath</key>
  <string><PROJECT_DIR>/logs/launchd.out.log</string>

  <key>StandardErrorPath</key>
  <string><PROJECT_DIR>/logs/launchd.err.log</string>
</dict>
</plist>
```

### 3.2 启停、重启与日志检查（macOS）

```bash
mkdir -p logs

# 注册并立即启动
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.feishu-harness-bot.plist

# 查看服务状态与 PID
launchctl print "gui/$(id -u)/com.feishu-harness-bot"

# 更新配置或代码后平滑重启
launchctl kickstart -k "gui/$(id -u)/com.feishu-harness-bot"

# 停止并卸载自启
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.feishu-harness-bot.plist

# 查看最新日志
tail -n 40 logs/bot.log logs/launchd.err.log
```

---

## 四、Linux 方案（`systemd --user` 用户级守护）

Linux 桌面与云服务器统一使用用户态 `systemd --user`，无需 root 权限。

### 4.1 写入用户级 Unit 文件

保存为 `~/.config/systemd/user/feishu-harness-bot.service`（替换 `<PROJECT_DIR>`、`<NODE_BIN>` 与 `<EXTRA_PATH>`）：

```ini
[Unit]
Description=Feishu Multi-Harness Bot (WebSocket Long Connection)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=<PROJECT_DIR>
ExecStart=<NODE_BIN> src/index.mjs
Environment=PATH=<EXTRA_PATH>:/usr/local/bin:/usr/bin:/bin
Environment=LOG_TO_CONSOLE=false
Restart=on-failure
RestartSec=10
StartLimitIntervalSec=300
StartLimitBurst=10
KillMode=control-group
TimeoutStopSec=15
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
```

### 4.2 启停与 SSH 退出后保活（Linux）

```bash
mkdir -p ~/.config/systemd/user logs

# 重载配置并启用、立即启动
systemctl --user daemon-reload
systemctl --user enable --now feishu-harness-bot.service

# 查看运行状态与最新日志
systemctl --user status feishu-harness-bot.service
journalctl --user -u feishu-harness-bot.service -n 40 --no-pager

# 更新配置后重启
systemctl --user restart feishu-harness-bot.service

# 停止并取消自启
systemctl --user disable --now feishu-harness-bot.service
```

云服务器或远程 SSH 登录环境，运行一次以下命令避免退出终端后守护停止：

```bash
loginctl enable-linger "$USER"
```

---

## 五、跨平台上线验收清单

1. **单实例确认**：仅运行 1 个 `node src/index.mjs` 进程，无多余前台窗口或双实例抢连。
2. **日志健康**：最近 30 行日志显示飞书长连接已就绪，无反复崩溃重启记录。
3. **飞书在线实测**：在飞书里向助手发送 `/status`，收到正常状态卡片或回复。
4. **重启恢复**：重启一次守护服务后等待数秒，再发 `/status` 确认自动重连成功。

# feishu-assistant 零基础极简上手指南

照着下面 6 步从头点到尾，大约 5 分钟就能把飞书机器人连上本机 Antigravity (`agy`)，并挂在 Windows 后台静默运行。

---

## 第 1 步：确认电脑环境已就绪

在项目根目录打开终端（PowerShell 或 CMD），依次确认以下 3 个工具都能正常输出版本号：

1. `node -v`（需要 **v22 或以上**）
2. `npm run probe`（自动扫描本机全部国内外 Coding CLI：`agy`、`codex`、`claude`、`gemini`、`opencode`、`arkcli`/火山方舟豆包 Coding Plan、`qwen`、`kimi`、`qoder` 等，只要至少 1 个就绪即可启动）
3. `git --version`（可选：仅需要机器人自动切独立分支改 Bug 时用到）

> **只想接入飞书「豆包工作 / 豆包工作伙伴」，不想建开放平台长连接机器人？**
> 直接运行 `npm run pack:doubao` 生成 `dist/feishu-local-harness-skill.zip`，再运行 `npm run start:mcp` 即可单独启动本地豆包 MCP 服务（监听 `127.0.0.1:18920`，无需填 App ID/Secret）。完整步骤见 [docs/DOUBAO-WORK-GUIDE.md](./DOUBAO-WORK-GUIDE.md)。

如果还没有安装依赖，先在项目根目录执行：

```powershell
npm install
```

---

## 第 2 步：在飞书开放平台创建机器人并导入权限

打开飞书开放平台：**[https://open.feishu.cn/app](https://open.feishu.cn/app)**（用你的飞书账号登录）。

### 2.1 创建应用并开启机器人能力

1. 点击右上角 **创建企业自建应用**。
2. 填一个应用名称（比如 `代码小助手`）和简介，点击 **创建**。
3. 在左侧菜单找到 **应用能力 → 添加应用能力**，选择 **机器人** 并点击 **添加**。

### 2.2 记录 App ID 和 App Secret

1. 在左侧菜单点击 **凭证与基础信息**。
2. 复制页面上的 **App ID**（格式通常是 `cli_xxxxxxxx`）和 **App Secret**，先记在手边，下一步向导要用到。

### 2.3 一键批量导入权限

1. 在左侧菜单点击 **开发配置 → 权限管理**。
2. 点击页面右上方的 **批量导入/导出权限**。
3. 切到 **导入** 标签页，把默认示例清空。
4. 打开本项目的 [`ops/feishu-permissions.json`](../ops/feishu-permissions.json)，**全选复制里面的全部内容**，粘贴进去，点击 **下一步，确认新增权限** → **申请开通**。

这批核心权限已经涵盖：
- 单聊收发消息（`im:message`、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`）
- 群聊里 `@机器人` 接收消息（`im:message.group_at_msg:readonly`）
- 读取消息内容、下载/发送图片附件与消息表情回应（`im:message:readonly`、`im:resource`、`im:message.reactions:write_only`）
- 发送和更新交互卡片（`im:message:update`、`cardkit:card:read`、`cardkit:card:write`）
- 读取群基础信息（`im:chat:read`、`im:chat:readonly`）
- 飞书原生语音条转文字（`speech_to_text:speech`）
- 读消息里的飞书云文档、知识库、电子表格、多维表格链接（`docx:document:readonly`、`wiki:node:read`、`sheets:spreadsheet:readonly`、`bitable:app:readonly`）；机器人还需要被加为文档的阅读者（文档右上角「…」→「更多」→「添加文档应用」）

> **可选：如果你需要把 Bug / 任务同步到飞书多维表格**
> 1. 再次点 **批量导入/导出权限 → 导入**，粘贴 [`ops/feishu-permissions-bitable.json`](../ops/feishu-permissions-bitable.json) 的内容并确认开通（不会覆盖上面已导入的权限）。
> 2. 开通权限还不够，必须打开你要读写的那张**飞书多维表格**，点右上角 **`...` → 更多 → 添加文档应用**，搜索并添加你的机器人应用为**可编辑**协作者，否则接口会报无权访问。

---

## 第 3 步：打开可视化配置网页（或运行终端配置向导）

1. **推荐零命令行方式**：
   - Windows 用户先把发布压缩包完整解压到普通文件夹，然后双击根目录的 `启动飞书助手.cmd`（或 `双击打开飞书助手配置.vbs`），浏览器会自动弹出配置网页；
   - macOS 用户解压后双击根目录的 `启动飞书助手.command`（如首次被系统安全拦截，进「系统设置 -> 隐私与安全性」点「仍要打开」即可）；
   - 命令行通用方式：在项目根目录运行 `npm run setup`（启动可视化配置网页，支持扫码或粘贴密钥后点「连接并启动助手」）。
2. **可选纯终端交互向导（8 步命令行问答）**：如果你更喜欢在终端里逐步填写配置生成 `.env`，请运行：

```powershell
npm run setup:cli
```

终端向导会自动检测 `node`、`git`、`agy` 是否正常，然后一步一步带你填配置（**只需填前 2 项飞书凭证，其余全部可选，直接按回车即可跳过**）：

1. **FEISHU_APP_ID**（必填）：粘贴第 2.2 步拿到的 `cli_...`。
2. **FEISHU_APP_SECRET**（必填）：粘贴你的密钥（输入时会显示 `*` 号掩码，不会明文打印在屏幕上）。
3. **TARGET_REPO**（可选，直接回车跳过）：仅需要机器人自动切 Git 分支改 Bug 时填写，不填也能直接和本机 AI 对话（后续也随时可在飞书发送 `/repo <路径>` 指定）。
4. **REPORT_TIMES**（可选，直接回车跳过）：定时汇总卡片发送时间，默认 `10:00,18:00`。
5. **REPORT_CHAT_ID**（可选，直接回车跳过）：建议直接回车留空，需要定时汇报时在飞书里发 `/bind` 绑定即可。
6. **AGY_MODEL**（可选，直接回车跳过）：默认模型留空即可。
7. **DEFAULT_DM_MODE**（可选，直接回车跳过）：默认对话模式，填 `chat`（直接对话，默认）或 `bug`（自动登记 Bug）。
8. **多维表格参数**（可选，直接回车跳过）：不用就按回车跳过；启用时还可设置轮询拉取「待分析」记录的间隔分钟数（默认 5 分钟）。

填完后向导会询问是否立即联网验证 App ID / Secret 是否有效，建议选 `Y` 测一下，确认通过后会自动生成 `.env`（如果之前有旧 `.env`，会自动备份为 `.env.bak`）。

---

## 第 4 步：先启动机器人，再配置「长连接」和「发版」

> **为什么必须先启动本地机器人，再去飞书后台点「长连接」？**
> 飞书开放平台在保存「使用长连接接收事件 / 回调」时，会**实时检查**你的机器上有没有活跃的客户端正连着飞书服务器。如果本地还没把机器人跑起来，网页就会提示未建立长连接、无法保存！

### 4.1 先把本地机器人跑起来

在终端执行（前台试跑，方便看启动是否成功；如需免飞书凭证先体验本地离线流程，可先跑 `npm run sim`）：

```powershell
npm start
```

看到终端输出长连接已建立（没有报错退出）后，**先保持这个终端窗口开着**，回到浏览器里的飞书开放平台继续下面两步。

### 4.2 勾选长连接接收事件和回调

1. 在左侧菜单点击 **开发配置 → 事件与回调**。
2. 在 **事件配置** 里，把订阅方式切换为 **使用长连接接收事件**，点击 **保存**。
3. 在下方点击 **添加事件**，搜索并添加：
   - **接收消息 v2.0**（事件标识：`im.message.receive_v1`）
4. 切换到旁边的 **回调配置** 标签页，同样选择 **使用长连接接收回调**，点击 **保存**。
5. 点击 **添加回调**，搜索并添加：
   - **卡片回传交互**（回调标识：`card.action.trigger`）

### 4.3 创建版本并发布（非常关键，漏了不会生效）

1. 在左侧菜单点击 **应用发布 → 版本管理与发布**。
2. 点击 **创建版本**，版本号填 `1.0.0`，更新说明随便写（比如 `初始化机器人`）。
3. 确认 **可用范围**（个人使用选自己即可，团队用选对应部门或成员），点击 **保存** → **申请发布**。
4. 绝大多数企业自建应用的当前权限为免审或秒批；如提示需管理员审核，联系企业管理员在飞书管理后台点通过即可。

### 4.4 验证直接对话与可选功能

1. 在飞书里搜索你刚创建的机器人名字，直接发一句消息给它（私聊默认直接和本机默认引擎对话，群聊 `@机器人` 同样直接对话）。
2. 发送 `/harness`（或 `/model`）弹出本机全部国内外模型切换卡片，可随时一键切换引擎并自动继承前文上下文；当某个引擎额度耗尽时，点击兜底卡片上的「切到 XXX 并继续」即可无缝重跑刚才的问题。
3. 如果需要使用定时 Bug 汇总审批功能，可在你想接收汇总卡片的私聊或群聊里发送 `/bind`（群聊发送 `@机器人 /bind`），日常发 `/bug <描述>` 登记问题、发 `/report` 立刻推汇总卡片。
4. 机器人回复正常后，就可以回到第 4.1 步的终端按 `Ctrl + C` 停掉前台进程，改用下面的后台静默模式常驻运行。

---

## 第 5 步：Windows 后台静默运行与开机自启

### 5.1 随时在后台静默启动 / 停止（无黑框不抢焦点）

- **后台静默启动**：在资源管理器双击 [`ops/start-hidden.vbs`](../ops/start-hidden.vbs)，或在终端执行：
  ```powershell
  wscript.exe ops\start-hidden.vbs
  ```
  后台守护脚本 `ops/run-bot.ps1` 会拉起机器人并把运行日志持续写入 `logs/bot.log`（单个文件超过 10MB 自动轮转为 `logs/bot.log.1`），遇到进程异常退出会自动按 `5s → 15s → 30s → 60s` 退避重启，并带有 `data/bot.pid` 锁文件防止重复启动双实例。

- **干净停止后台服务**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File ops\stop-bot.ps1
  ```

### 5.2 注册开机自启（无需管理员权限）

如果你想每次开机登录 Windows 后自动在后台跑起来：

- **注册开机自启**（任务名 `FeishuAgyBot`，仅对当前用户生效，无需管理员权限；加上 `-StartNow` 可顺便立刻启动）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File ops\install-task.ps1 -StartNow
  ```
- **卸载开机自启与一键停止（便于移动或删除文件夹）**：
  - Windows 普通用户直接双击根目录的 **`停止并卸载飞书助手.cmd`**，会一次性停掉后台机器人、配置网页，注销本文件夹登记的计划任务（`FeishuAgyBot`、`FeishuAgyBotRun`、`FeishuAgySetupWeb` 中指向本文件夹的；指向另一份仍然存在的飞书助手文件夹的保留不动），并移除本文件夹装进豆包工作的本机技能，释放目录占用。
  - 苹果电脑双击 **`停止并卸载飞书助手.command`**，效果相同（清掉 `~/Library/LaunchAgents/com.feishu-harness-bot.plist` 和豆包本机技能）；命令行或 AI 代跑时加 `--yes` 跳过确认框。
  - 命令行方式：
  ```powershell
  powershell -ExecutionPolicy Bypass -File ops\uninstall-task.ps1 -StopBot
  ```

---

## 第 6 步：常见报错排查表

| 现象 / 报错信息 | 常见原因 | 解决办法 |
| :--- | :--- | :--- |
| 飞书后台保存「长连接」失败，提示未建立长连接 | 本地还没启动机器人，或 `App ID / Secret` 填错 | 先确认 `.env` 正确，执行 `node src/index.mjs` 让客户端连上线，保持运行再去飞书页面点保存 |
| 给机器人发消息完全没反应 | 1. 忘了点「创建版本并发布」<br>2. 群里没 `@机器人`<br>3. 没添加 `im.message.receive_v1` 事件 | 去「版本管理与发布」确认最新版已生效；检查事件列表是否有接收消息 v2.0；群聊中必须 `@机器人` |
| 点击消息卡片按钮报错或转圈失败 | 回调没切到长连接，或没添加 `card.action.trigger` | 进入「事件与回调 → 回调配置」，确认已选长连接并添加了 `card.action.trigger` 且重新发版 |
| 飞书发了截图给机器人，提示无权下载图片 | 权限少了 `im:resource` 或 `im:message:readonly` | 用 `ops/feishu-permissions.json` 重新批量导入权限并发布新版本 |
| 读写多维表格报错 `99991663` 或无权限 | 没导入 bitable 权限，或没把机器人加为多维表格协作者 | 导入 `ops/feishu-permissions-bitable.json` 并发版；在多维表格右上角 `... → 添加文档应用` 把机器人加为可编辑协作者 |
| 日志提示 `agy` 命令不存在或执行失败 | `agy` 未加入 PATH 或本机未登录 | 在终端单独运行 `agy --version` 检查是否可用并确认已登录 |
| 运行 `.ps1` 提示「在此系统上禁止运行脚本」 | Windows 默认 PowerShell 执行策略限制 | 命令里加上 `-ExecutionPolicy Bypass`（本文档中的命令均已自带该参数） |
| 启动后台守护报错「已有守护进程正在运行」 | `data/bot.pid` 锁检测到已有实例在跑 | 如需重启，先执行 `powershell -ExecutionPolicy Bypass -File ops\stop-bot.ps1`，再重新启动 |
| 后台跑起来后想看有没有报错 | 静默模式没有弹窗 | 直接用记事本或终端查看 `logs/bot.log`（最新日志在文件末尾） |

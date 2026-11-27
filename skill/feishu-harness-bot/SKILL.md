---
name: feishu-harness-bot
description: 将飞书长连接机器人或「豆包工作 / 豆包工作伙伴」零命令行接入本机多家国内外 AI 模型（Antigravity、Codex、Claude、Gemini、OpenCode、豆包编程版、通义千问、Kimi、Qoder），自动出码扫码或两格粘贴启动。用户要求搭建飞书助手、接豆包工作或把本机模型连进飞书时使用。
---

# feishu-harness-bot：零命令行飞书 AI 助手接入

本技能把本机已登录的 AI 模型接入飞书，并按需接入飞书「豆包工作 / 豆包工作伙伴」。核心目标是让不懂命令行的新手零终端操作即可上线。

## 第一铁律与安全边界

1. **默认 AI 接管下严禁把命令行甩给用户**
   严禁让用户自己打开终端敲命令、手改配置文件或手敲隧道命令。依赖安装、模型探测与弹出本地配置网页全部由 AI 在后台静默完成。
2. **后台静默执行不抢屏幕**
   Windows 下所有后台命令必须隐藏窗口不弹出黑框，例如使用 `wscript.exe` 或隐藏窗口参数运行脚本。
3. **敏感凭据零接触**
   严禁查看、读取、打印、回显或代写 `.env`、App Secret、API Key、令牌原文或任何模型本地凭据文件。文档与提示中的示例应用编号统一写作 `cli_xxxxxxxxxxxxxxxx`，绝不写入真实个人路径或个人 App ID。
4. **人机交接 3 条红线**
   - 飞书扫码登录、创建或发布应用、确认授权必须由用户本人点击；
   - App Secret 与各模型 API Key 只允许用户本人在本地配置网页或本人终端录入；
   - 未登录的本地模型工具由用户本人完成登录认证。

## 按需读取的脚本与参考资料

遵循渐进披露原则，仅在进入对应步骤时读取：

| 当前环节 | 动作与目标文件 |
| --- | --- |
| 后台扫描 Node、Git 与本机 AI 模型状态 | 运行 [scripts/probe-harnesses.mjs](scripts/probe-harnesses.mjs)（`--json` 供程序解析） |
| 自动出码、两格粘贴、三步豆包接入与排障 | 读取 [references/feishu-oneclick-setup.md](references/feishu-oneclick-setup.md) |
| 安装或登录各家本地 AI 模型与国内直连分流 | 读取 [references/harness-matrix.md](references/harness-matrix.md) |
| Windows 静默守护、macOS / Linux 常驻与验活 | 读取 [references/daemon-cross-platform.md](references/daemon-cross-platform.md) |

面向普通用户的极简三步说明位于仓库 `docs/BEGINNER-SETUP.md`，可直接发给用户阅读。

## 标准四步自动接入流程（AI 接管默认模式）

只要当前宿主拥有本地命令执行权限，默认直接按以下四步推进，不要先问用户是否要手敲命令。

### 第一步：后台静默准备与模型体检

1. 后台检查 `node -v`（要求 `>= 22`），定位已有项目仓库或拉取仓库，并在仓库根目录静默完成 `npm install`（Windows 下隐藏命令窗口）。
2. 运行探测脚本扫描本机已登录就绪的 AI 模型：
   ```bash
   node scripts/probe-harnesses.mjs --json
   ```
3. 按探测 JSON 自动分流：
   - `runtime.node.meetsRequirement === false`：提醒用户安装 Node.js 22 或以上版本（或提供官方中文下载页 `https://nodejs.org/zh-cn`）后再继续；
   - `summary.readyCount >= 1`：记下推荐默认 AI 与可用切换池，直接进入下一步；
   - `summary.readyCount === 0`：读取 [references/harness-matrix.md](references/harness-matrix.md)，引导用户先登录至少 1 个本地 AI 模型，登录完成后复跑探针。

### 第二步：可选浏览器辅助拿公开 App ID

1. 若当前宿主具备已登录的浏览器工具且用户明确同意，可打开飞书开放平台一键模板页辅助创建个人机器人模板，并读取公开的 App ID（形如 `cli_xxxxxxxxxxxxxxxx`）用于预填。
2. 绝不查看、点击复制或读取 App Secret，也不替用户扫码登录或代点最终发布确认。
3. 若无浏览器工具、用户未授权，或用户准备直接用网页里的手机飞书扫码建机器人，跳过本步直接进入第三步。

### 第三步：把本机配置网页直接弹到用户眼前

1. 在仓库根目录后台静默启动本地配置网页（Windows 下通过用户态计划任务静默常驻，不弹黑框且不随会话退出被回收）：
   ```bash
   node src/index.mjs --setup-web --background --open-browser
   ```
2. 若第二步已拿到公开 App ID，附带 `--app-id` 自动预填：
   ```bash
   node src/index.mjs --setup-web --background --open-browser --app-id cli_xxxxxxxxxxxxxxxx
   ```
3. 服务在 `http://127.0.0.1:18921` 就绪并自动在浏览器打开配置页。无预填时首屏会自动预拉二维码；带预填时自动停在密钥粘贴视图并聚焦密钥框；未安装模型在页面隐藏不干扰视线。

### 第四步：两句人话指引与自动验活

1. 网页弹到用户眼前之后，只发不超过两句的大白话，绝不复读页面按钮或塞术语：
   - 无预填时：「配置页已经在浏览器打开了，拿手机飞书扫一下屏幕上的二维码（或直接点旁边的浏览器授权按钮）就能自动连好。连上变绿后告诉我一声，或者直接去飞书找新助手发消息就行。」
   - 有预填 App ID 时：「配置页已经打开并填好了应用编号，点第一格旁边的按钮去飞书后台复制一下密钥粘进第二格，点启动就行。」
2. 等用户操作完并告知已连好后，AI 主动在后台验活（严禁读取 `.env` 或密钥文件）：
   - 按 [references/daemon-cross-platform.md](references/daemon-cross-platform.md) 检查守护进程与 `logs/bot.log` 最新状态，确认飞书长连接已上线；
   - 若用户同时启用了豆包工作连接通道，请求本机 `http://127.0.0.1:18920/healthz` 核对服务在线。
3. 验活通过后，用简明中文向用户汇报 3 件事：当前默认使用的 AI 与可切换 AI 清单、后台在线状态、去飞书发第一条私聊自动绑定负责人及发「设置」随时调整同事使用范围的方法。

## 绑定负责人与三档同事使用权限（零命令行管理）

- **自动绑定负责人与换绑**：连好后负责人在飞书给助手发第一条私聊即自动绑定为唯一负责人；若需更换飞书账号，在电脑配置网页点「更换负责人账号」并将页面上的 4 位数字用新账号私聊发给助手即可换绑。
- **三档权限自选**：在电脑配置网页或飞书私聊发 `设置` 可一键切换：仅我自己用、群里同事可用（默认推荐，同事在群里艾特能问问题报故障，看不到电脑路径也改不了代码）、同事私聊也可用；改代码审批、代码目录与历史会话始终只对负责人开放。

## 手动打开入口（仅限无本地执行权限或用户主动要求）

1. **Windows 用户**：先完整解压到普通文件夹，双击仓库根目录 `启动飞书助手.cmd` 或 `双击打开飞书助手配置.vbs`（若缺 Node.js 会自动弹窗并提供一键打开中文下载页），浏览器弹出后按提示扫码或粘贴密钥。
2. **macOS 用户**：解压后双击仓库根目录 `启动飞书助手.command`（自动清理隔离属性、补齐依赖并在默认浏览器打开配置页；若首次被系统拦截，右键选择「打开」或在「系统设置 -> 隐私与安全性」点「仍要打开」）。
3. **Linux 用户**：运行 `node src/index.mjs --setup-web --open-browser` 打开同一配置页。
4. 更多面向普通用户的说明见 `docs/BEGINNER-SETUP.md`。

## 飞书日常口令与豆包工作扩展（按需使用）

- **飞书直发中文口令**：发 `设置` 或 `/config` 弹出全能控制卡；发 `换AI` 或 `换模型` 切换已登录的 AI 并自动记住前文；发 `新话题` 清空前文重新聊；发 `状态` 看在线情况；发 `帮助` 看用法（需要排查改代码时再用 `/bug` 和 `/repo`）。
- **接入飞书「豆包工作」**：日常直接聊飞书机器人最快最稳、实时跳字、重启不掉线；豆包工作适合串联飞书文档、表格、会议纪要再调用本机代码，但响应慢一截。默认推荐在网页底部展开「连进飞书「豆包工作」（可选）」，点一次「装进豆包工作」，网页会自动把本机技能写进用户目录的 `Doubao/skills/feishu-local-ai`（只装这一处，不碰 Codex、Claude、Antigravity 共用的 `.agents/skills`；该技能只在用户点名本机 AI 时触发，原话和截图原样转交）；之后在飞书左侧「豆包」->「插件 · 技能 · 工作台」->「技能」勾选 `feishu-local-ai`，并选择本地电脑模式即可，零压缩包、零公网隧道、重启电脑永久有效。只有确实需要跨设备或云端豆包调用时，才使用远程公网隧道作为高级兜底（详见 [references/feishu-oneclick-setup.md](references/feishu-oneclick-setup.md)）。

## 故障快速路由与停止条件

| 现象 | 优先处理与参考 |
| --- | --- |
| 网页未自动弹出、扫码受限、密钥校验失败或豆包通道报错 | 读取 [references/feishu-oneclick-setup.md](references/feishu-oneclick-setup.md) |
| 本机未检出任何已登录 AI、额度用尽或网络代理异常 | 读取 [references/harness-matrix.md](references/harness-matrix.md) |
| 后台未保活、双实例抢连或日志报错 | 读取 [references/daemon-cross-platform.md](references/daemon-cross-platform.md) |

遇到以下情况立即暂停并向用户说明下一步：
- 本机 Node.js 版本低于 22，或无任何已登录的本地 AI；
- 配置网页已弹出，等待用户本人扫码或粘贴密钥启动；
- 验活发现长连接或豆包连接通道报错，先按上述参考定位原因后再继续。

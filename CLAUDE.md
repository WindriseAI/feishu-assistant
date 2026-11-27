@AGENTS.md

# CLAUDE.md：Claude Code 自动接管入口

当你作为 Claude Code 打开本仓库（或用户把本仓库链接、文件夹、发布包交给你）时，请优先遵循同目录的 `AGENTS.md` 契约：

1. **用户意图是安装、启动或配置飞书助手 / 豆包工作时**（默认场景）：
   - **严禁让用户自己敲命令或手改配置文件**，也严禁读取、打印或代写任何本地敏感凭据文件。
   - 立即自主执行四步闭环：
     1. 检查 `node -v` 是否 `>= 22`（不足则提示去 `https://nodejs.org/zh-cn/download` 安装后继续），若缺失 `node_modules/@larksuiteoapi/node-sdk/package.json` 则静默执行 `npm install --no-audit --no-fund`；
     2. 运行只读探针 `node skill/feishu-harness-bot/scripts/probe-harnesses.mjs --json` 识别本机已登录模型；
     3. 运行 `node bin/feishu-harness-bot.mjs` 静默后台拉起配置中心并用用户系统默认浏览器自动弹出配置页（Windows 全程隐藏窗口不弹黑框）；
     4. 只用两句大白话告诉用户在刚弹出的浏览器窗口里扫码一键建机器人，或粘贴两格后点击「连接并启动助手」；用户点完后再主动后台验活。
2. **用户意图是修改本仓库源码、补充测试或做代码审查时**：
   - 按 `AGENTS.md` 中的「场景 B：仓库开发协作规范」执行。

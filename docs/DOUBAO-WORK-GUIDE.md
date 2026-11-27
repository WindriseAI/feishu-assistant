# 飞书「豆包工作 / 豆包工作伙伴」接入实战手册

自 2026 年 8 月 14 日起，原「飞书 Aily」已正式升级为「**豆包工作 / 豆包工作伙伴**」。
本手册完整覆盖两条最实用的落地路径，按步骤照做即可跑通：

- **路径一（官方数字员工体验）**：把本机的多模型编程 Harness 通过 **MCP 服务**接进飞书「豆包工作伙伴」，再上传现成技能包、配上「自动任务」，实现「日常飞书直接问 → 额度满了自动切引擎 → 收集 Bug 只读出方案 → 每天定时向领导汇报 → 领导拍板后独立分支改代码」。
- **路径二（烧豆包 Coding Plan 套餐额度）**：把火山方舟 Coding Plan 编程模型（`doubao-seed-evolving`、`doubao-seed-2.1-pro`、`ark-code-latest`）挂进本机 `opencode` / `claude` / `codex`，让本地 Harness 直接使用豆包编程套餐的大额度。

---

## 整体链路一览

```text
飞书「豆包工作 / 豆包工作伙伴」
  ├── 上传技能：dist/feishu-local-harness-skill.zip
  ├── 自动任务：工作日固定时间拉取待审 Bug 并汇报给领导
  └── 自定义 MCP 连接器（Streamable HTTP /mcp 或 SSE /sse + Bearer Token + x-aily-jwt）
          │
          ▼（HTTPS 隧道，本机默认仅监听 127.0.0.1）
本机 feishu-assistant（src/doubao-mcp.mjs）
  ├── 验签鉴权：timingSafeEqual 校验 Token + HS256 验签 x-aily-jwt 提取飞书调用者身份
  ├── 6 个专用 MCP 工具（查引擎 / 切引擎 / 直接对话 / 只读分析 Bug / 定时汇总 / 审批后独立分支修复）
  └── 本机多模型 Harness（Antigravity / Codex / Claude Code / Gemini / OpenCode 豆包 Coding Plan / Qwen / Kimi / Qoder）
```

---

## 默认推荐：本机技能目录直装（零隧道）

飞书豆包工作在本地电脑模式下会自动扫描用户主目录的 `Doubao/skills` 与 `.agents/skills`，并直接访问本机回环 MCP 服务。因此普通用户优先在配置网页点一次「一键装进本机豆包工作」，把 `feishu-local-ai` 技能写进豆包专属的 `Doubao/skills` 即可（不写 `.agents/skills`，那里 Codex、Claude、Antigravity 也会加载）。技能只在用户点名本机 AI 时触发，原话和截图、文件原样交给本机 AI，回复原样贴回。不需要压缩包、不需要公网隧道、不需要复制网址和密码，电脑重启后仍然有效。

下面「路径一」的远程 MCP 连接器与隧道方案保留为高级兜底，仅用于从其他设备或云端豆包调用这台电脑的场景。

---

## 路径一：飞书「豆包工作 / 豆包工作伙伴」全流程接入

### 第 1 步：开启本机豆包工作 MCP 服务并配好安全密钥

先在项目根目录的 `.env` 中加入以下配置（没有 `.env` 可先复制 `.env.example`）：

```env
# 开启豆包工作 MCP 服务
DOUBAO_MCP_ENABLED=true

# 强烈建议保持 127.0.0.1（仅本机可访问，配合下面的 HTTPS 隧道对外暴露，绝不裸奔公网）
DOUBAO_MCP_HOST=127.0.0.1
DOUBAO_MCP_PORT=18920

# 必填：自定义连接器访问令牌（Bearer Token / x-api-key）
DOUBAO_MCP_TOKEN=请替换成下面命令生成的随机长字符串

# 推荐开启：飞书豆包工作下发的 x-aily-jwt HS256 验签密钥（与飞书后台填写保持一致）
DOUBAO_AILY_JWT_SECRET=请替换成与飞书后台一致的HS256密钥
```

不会编强密码？直接在终端跑这一行 Node 命令生成高强度随机 Token（可跑两次分别用于 `DOUBAO_MCP_TOKEN` 和 `DOUBAO_AILY_JWT_SECRET`）：

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

启动服务有两种方式（二选一）：

```powershell
# 方式 A：只启动本地豆包工作 MCP 服务（无需填写 FEISHU_APP_ID / FEISHU_APP_SECRET）
npm run start:mcp

# 方式 B：同时启动飞书开放平台长连接机器人 + 本地豆包工作 MCP 服务
npm start
```

启动服务后，先在本机浏览器或终端访问健康检查接口确认服务活着：

```powershell
curl.exe http://127.0.0.1:18920/healthz
```

正常会立刻返回：

```json
{"ok":true,"service":"feishu-harness-doubao-mcp"}
```

> 说明：`/healthz` 只返回服务存活状态，不包含任何密钥、路径或用户信息；其余 `/mcp`、`/sse`、`/messages` 接口全部受 `DOUBAO_MCP_TOKEN` 和 `x-aily-jwt` 保护。

---

### 第 2 步：用 HTTPS 隧道把本地端口安全暴露给飞书

飞书豆包工作云端只能访问公网 **HTTPS** 地址，但你不需要买服务器或改路由器端口映射，任选下面一种现成隧道即可把 `http://127.0.0.1:18920` 映射成 HTTPS 地址：

#### 方案 A：Cloudflare Tunnel（免费、最简单）

1. 本机安装 `cloudflared` 后，临时试跑直接执行：
   ```powershell
   cloudflared tunnel --url http://127.0.0.1:18920
   ```
   终端会直接给出一个 `https://xxxx.trycloudflare.com` 地址（长期稳定使用建议绑定自己的固定 Cloudflare Named Tunnel 域名）。

#### 方案 B：Tailscale Funnel / 已有内网穿透 / 自建 Nginx 反代

如果你已有固定域名的反代或内网穿透（frp / Tailscale Funnel / Nginx），把域名转发到 `http://127.0.0.1:18920`。
如果走 Nginx 且需要兼容 **SSE** 模式，记得给 `/sse` 关闭代理缓冲，避免事件卡住不推送：

```nginx
location /sse {
    proxy_pass http://127.0.0.1:18920/sse;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;
    proxy_cache off;
    add_header X-Accel-Buffering no;
}
```

隧道通了之后，先在浏览器打开 `https://<你的隧道域名>/healthz`，看到 `{"ok":true,"service":"feishu-harness-doubao-mcp"}` 就说明链路完全打通。

---

### 第 3 步：在飞书「豆包工作」添加自定义 MCP 连接器并开启 `x-aily-jwt`

打开飞书桌面端或网页端，进入 **「豆包工作 / 豆包工作伙伴」** 管理界面：

1. 进入 **「插件 / MCP」→「新建自定义连接器 / 添加自定义 MCP 服务」**。
2. 填写基础信息（名称可填 `本地多模型编程助手`）。
3. **选择传输协议并填服务地址**（本服务同时兼容多种协议，直连地址最省事）：
   - **HTTP 直连（推荐）**：传输类型选 `HTTP`，服务器 URL 填 `https://<你的隧道域名>/mcp/<DOUBAO_MCP_TOKEN>`，自定义 Headers 留空即可。
   - **Streamable HTTP（填普通地址）**：地址填 `https://<你的隧道域名>/mcp`
   - **SSE（兼容旧入口）**：地址填 `https://<你的隧道域名>/sse`
4. **填写鉴权方式**：
   - 用直连地址时不需要再填任何 Headers。
   - 用普通地址时选择 **Bearer Token**（或自定义请求头 `Authorization: Bearer <token>` / `x-api-key`），填入第 1 步设置的 `DOUBAO_MCP_TOKEN`。
5. **开启 `x-aily-jwt` 身份透传（强烈建议）**：
   - 在连接器高级安全/身份传递设置中开启飞书调用者身份签名头 `x-aily-jwt`（签名算法 `HS256`）。
   - 将飞书后台配置或生成的共享密钥填入本机 `.env` 的 `DOUBAO_AILY_JWT_SECRET` 并重启本地服务。
   - 开启后，每次调用都会自动严格校验 HS256 签名与 `exp` 过期时间，并安全解析出飞书用户的 `user_id`、`tenant_id`、`employee_no`、`agent_id`，用于多人上下文隔离和操作审计；伪造或过期的 JWT 会直接返回 `401`。
6. 点击 **「测试连接 / 拉取工具」**，确认页面列出了全部 6 个工具：
   - `list_local_harnesses`
   - `switch_harness`
   - `chat_with_harness`
   - `analyze_bug_readonly`
   - `list_pending_bug_plans`
   - `apply_approved_bug_fix`

---

### 第 4 步：一键打包并上传豆包工作技能包

本项目已经内置零外部依赖的打包脚本（Windows / macOS / Linux 通用，不需要系统装 `zip` 命令）。在项目根目录运行：

```powershell
npm run pack:doubao
# 等价于：node ops/pack-doubao-skill.mjs
```

执行完成后，会在项目目录下生成：

- `dist/feishu-local-harness-skill.zip`

接着回到飞书 **「豆包工作伙伴」**：

1. 进入 **「插件·技能」→「技能」→「上传技能」**。
2. 上传刚生成的 `dist/feishu-local-harness-skill.zip`（也可以直接选择上传 `doubao-work-skill/feishu-local-harness/` 文件夹）。
3. 系统识别出 `feishu-local-harness` 技能后点击保存。
4. 在你的豆包工作伙伴配置页，同时勾选挂载：
   - 上一步建好的 **自定义 MCP 连接器**
   - 刚上传的 **`feishu-local-harness` 技能**
5. 点击发布或保存，工作伙伴就能按既定守则协同这 6 个工具干活了。

---

### 第 5 步：配置「自动任务 / 定时任务」每天向领导汇报待审 Bug

1. 在飞书打开 **「豆包工作」→「自动任务 / 定时任务」→「新建任务」**。
2. 触发时间选 **工作日每天 10:00 和 18:00**（或你习惯的汇报时间）。
3. 推送对象选择 **指定领导单聊** 或 **研发评审群**。
4. 在任务指令框直接粘贴下面这段话保存：

```text
请使用 feishu-local-harness 技能调用 list_pending_bug_plans（参数 markReported 设为 true）获取待汇报的 Bug 方案。
如果没有新增待汇报问题（0 条），请保持静默不要发消息打扰。
如果有待汇报问题，请用简洁清晰的中文逐条汇总给领导：今天共有几个问题、每条编号的根因与准备怎么改（含风险等级），并在结尾询问领导同意修改哪几个编号。
```

### 日常怎么配合使用

- **平时直接问**：在豆包工作伙伴里直接问开发问题，它自动调用 `chat_with_harness`；如果当前引擎额度耗尽，它会自动查其它已登录就绪的引擎、切过去无缝接力回答。
- **群里收 Bug**：把报错或问题丢给工作伙伴，它只调用 `analyze_bug_readonly` 只读出方案并入库，只回一条简短编号回执，绝不擅自改代码。
- **定时汇报**：到点后自动任务拉出当天所有待审方案发给领导。
- **拍板改代码**：领导在飞书直接回复 **“同意改 BUG-001 和 BUG-003”**，工作伙伴才会逐个调用 `apply_approved_bug_fix`，在独立 Git worktree 新分支中改完并把新分支名、修改文件和 diff 摘要回传。

---

## 路径二：把火山方舟「豆包 Coding Plan」接入本地 Harness

如果你想把火山方舟 **Coding Plan** 套餐里的高额度豆包编程模型（`doubao-seed-evolving`、`doubao-seed-2.1-pro`、`ark-code-latest`）挂到本机 `opencode`、`claude`（Claude Code）或 `codex` 中，让本机 Harness 与飞书豆包工作伙伴都能直接走套餐额度，请按下面步骤操作。

> **【官方计费红线：务必核对接口地址】**
> 火山方舟 Coding Plan 必须使用专属 Coding 接入点，**严禁误填普通按量计费地址 `https://ark.cn-beijing.volces.com/api/v3`**！误用普通地址会直接扣账户现金余额，不走 Coding Plan 套餐额度：
> - **OpenAI 兼容接口（适用于 `opencode` / `codex`）**：`https://ark.cn-beijing.volces.com/api/coding/v3`
> - **Anthropic 兼容接口（适用于 `claude` / Claude Code）**：`https://ark.cn-beijing.volces.com/api/coding`

### 方式 1：使用火山方舟官方 `arkcli` 一键配置（最省心）

1. 在火山方舟控制台开通 **Coding Plan** 并创建专属 API Key。
2. 安装并运行官方 `arkcli` 配置向导，按提示粘贴 API Key 并选择要接入的本地编程工具（支持 `opencode` / `claude` / `codex`）：

```powershell
# 按火山方舟官方文档安装或运行 arkcli（如已安装可直接执行配置向导）
arkcli init
```

向导会自动把 Coding Plan 专属接口地址和推荐模型写入对应工具的配置文件，避免手填路径出错。

### 方式 2：手动环境变量对照表（备用）

如果你希望手动配置或检查 `arkcli` 写入是否正确，请核对以下关键字段：

| 本地 Harness | 协议类型 | 正确的 Coding Plan 接口地址 | 常用模型 ID |
| --- | --- | --- | --- |
| `opencode` | OpenAI 兼容 | `https://ark.cn-beijing.volces.com/api/coding/v3` | `ark-code-latest` / `doubao-seed-evolving` / `doubao-seed-2.1-pro` |
| `codex` | OpenAI 兼容 | `https://ark.cn-beijing.volces.com/api/coding/v3` | `ark-code-latest` / `doubao-seed-evolving` / `doubao-seed-2.1-pro` |
| `claude` (Claude Code) | Anthropic 兼容 | `https://ark.cn-beijing.volces.com/api/coding` | `ark-code-latest` / `doubao-seed-evolving` / `doubao-seed-2.1-pro` |

示例（以 Claude Code 使用 Anthropic 兼容入口为例）：

```powershell
$env:ANTHROPIC_BASE_URL = "https://ark.cn-beijing.volces.com/api/coding"
$env:ANTHROPIC_AUTH_TOKEN = "<你的火山方舟 Coding Plan API Key>"
$env:ANTHROPIC_MODEL = "ark-code-latest"
```

示例（以 OpenCode / Codex 使用 OpenAI 兼容入口为例）：

```powershell
$env:OPENAI_BASE_URL = "https://ark.cn-beijing.volces.com/api/coding/v3"
$env:OPENAI_API_KEY = "<你的火山方舟 Coding Plan API Key>"
```

配置好后，在豆包工作伙伴里说一句“查一下本地可用引擎”，确认列表中出现对应引擎且为就绪状态，就可以随时用“切换到 opencode / 豆包 Coding Plan”来使用套餐额度，并在其他模型限额时自动接力。

---

## 常见问题排查

1. **飞书后台测试连接报 `401 Unauthorized`**
   - 检查飞书连接器里填的 Bearer Token 是否与 `.env` 的 `DOUBAO_MCP_TOKEN` 完全一致（注意不要多复制空格或换行）。
   - 如果开启了 `x-aily-jwt`，确认飞书后台的 HS256 密钥与 `DOUBAO_AILY_JWT_SECRET` 一致，且本机系统时间没有偏差过大（默认允许 30 秒时钟偏移）。
2. **SSE 模式连上了但收不到工具响应**
   - 检查中间反向代理（如 Nginx）是否关闭了缓冲（`proxy_buffering off;`）；或者优先切回更稳定的 **Streamable HTTP（`/mcp`）**。
3. **豆包工作伙伴没经我同意就想改代码怎么办？**
   - 技能文件 `SKILL.md` 已写明严格审批门禁：只有明确回复具体 `bugId` 才允许调 `apply_approved_bug_fix`；且后端修改永远在独立 Git worktree 新分支中执行，绝不直接改动主分支。
4. **打包技能时报错找不到 `SKILL.md`**
   - 确认当前在项目根目录运行 `node ops/pack-doubao-skill.mjs`，且 `doubao-work-skill/feishu-local-harness/SKILL.md` 文件完整存在。

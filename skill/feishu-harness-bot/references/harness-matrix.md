# 国内外多 Coding CLI Harness 接入矩阵（含火山方舟豆包 Coding Plan）

本参考在安装或登录各家 Coding CLI、接入火山方舟豆包 Coding Plan（`arkcli` / `ark-coding-plan`）、核对非交互参数、配置跨模型续聊与限额切换，或处理国内无代理网络分流时读取。

> **安全边界**：本表仅列举官方命令与非敏感检测方式。凡涉及账号登录、OAuth 授权或录入 API Key，一律由用户本人完成；AI 严禁读取或打印任何密钥值与凭据文件内容。用户登录好新引擎后，配置网页与飞书 `/harness` 切换卡片会自动识别，无需手改配置。

---

## 一、主流国内外 Harness 矩阵（9 家核心探测 + 扩展支持）

`scripts/probe-harnesses.mjs` 默认扫描以下 9 家核心引擎；运行时注册表同时支持火山方舟 Coding Plan 兼容载体（`ark-coding-plan`）、`omp` 以及企业自定义脚本（`custom`）。

| 引擎标识 | 工具名称 | 检测命令 | 常见安装方式 | 本人登录 / 认证方式 | 常用非交互参数（以本机 `--help` 为准） | 国内直连 |
| --- | --- | --- | --- | --- | --- | --- |
| `agy` | Antigravity CLI | `agy --version` | Antigravity 官方客户端或 CLI 安装包 | 本人运行 `agy login` 或在桌面客户端登录 | `agy --print --mode plan --output-format json`（只读规划）；`agy --print` | 需海外网络或代理 |
| `codex` | OpenAI Codex CLI | `codex --version` | `npm i -g @openai/codex` | 本人运行 `codex login` 或配置 `OPENAI_API_KEY` | `codex exec "<prompt>"`（支持 `--sandbox read-only` 与 `--json`） | 需海外网络或中转 |
| `claude` | Claude Code | `claude --version` | `npm i -g @anthropic-ai/claude-code` | 本人运行 `claude login` 或配置 `ANTHROPIC_API_KEY` | `claude -p "<prompt>" --output-format json`（支持 `--permission-mode plan`） | 需海外网络或中转 |
| `gemini` | Google Gemini CLI | `gemini --version` | `npm i -g @google/gemini-cli` | 本人运行 `gemini` 登录 Google 账号或配置 `GEMINI_API_KEY` | `gemini -p "<prompt>" --output-format json` | 需海外网络或代理 |
| `opencode` | OpenCode | `opencode --version` | 官方安装脚本、`brew install opencode` 或 `npm i -g opencode-ai` | 本人运行 `opencode auth login`（支持国内外多家模型商与火山方舟） | `opencode run "<prompt>"`（支持 `--model`） | 视模型商，支持国内直连 |
| `arkcli` | 火山方舟豆包 Coding Plan | `arkcli --version` | 火山方舟官方 `arkcli` 安装渠道 | 本人运行 `arkcli login` 或本地配置 `ARK_API_KEY` | 非交互模式执行并指定 `doubao-seed-evolving` | 原生国内直连 |
| `qwen` | 通义 Qwen Code | `qwen --version` | `npm i -g @qwen-code/qwen-code` | 本人运行 `qwen` 完成通义登录或配置 `DASHSCOPE_API_KEY` | `qwen -p "<prompt>"` | 原生国内直连 |
| `kimi` | 月之暗面 Kimi CLI | `kimi --version` | `uv tool install kimi-cli` 或官方发行包 | 本人运行 `kimi login` 或配置 `KIMI_API_KEY` / `MOONSHOT_API_KEY` | `kimi --print -p "<prompt>"` | 原生国内直连 |
| `qoder` | 阿里 Qoder CLI | `qoder --version` | Qoder 官方安装包或 CLI 发行渠道 | 本人运行 `qoder login` 或在 Qoder 桌面端登录 | `qoder -p "<prompt>"` | 原生国内直连 |

---

## 二、火山方舟豆包 Coding Plan（`arkcli` / `ark-coding-plan`）接入要点

与飞书豆包工作同源，适合国内零代理环境下的主力引擎或海外引擎限额时的稳态兜底（支持模型 `doubao-seed-evolving`、`doubao-seed-2.1-pro`、`ark-code-latest`）。

1. **原生 `arkcli` 接入（优先）**：
   - 安装火山方舟官方 `arkcli` 并确认 `arkcli --version` 正常；
   - 由用户本人完成 `arkcli login` 或自行配置 `ARK_API_KEY`，重跑探针后自动进入切换池。
2. **Coding Plan 兼容端点接入（`ark-coding-plan`）**：
   - 若本机已安装 `opencode`、`claude` 或 `codex`，也可在对应工具中配置火山方舟 Coding Plan 专属接口，由运行时自动识别为 `ark-coding-plan` 引擎。
   - **计费地址核对**：必须填写 Coding Plan 专属地址，切勿误填普通按量计费地址 `https://ark.cn-beijing.volces.com/api/v3`：
     - OpenAI 兼容接口（适用于 `opencode` / `codex`）：`https://ark.cn-beijing.volces.com/api/coding/v3`
     - Anthropic 兼容接口（适用于 `claude`）：`https://ark.cn-beijing.volces.com/api/coding`
3. **安全提醒**：`ARK_API_KEY` 与火山方舟密钥仅由用户本人录入，AI 严禁读取、打印或写入代码库。

---

## 三、自定义 Harness 扩展（企业内部 CLI / 自建封装脚本）

团队自有 CLI 满足两条约定即可接入切换池：

1. 支持通过非交互命令接收提示词并在 `stdout` 返回 UTF-8 文本；
2. 退出码 `0` 表示成功、非 `0` 表示失败或限额错误，并在派生子进程前剥离 `FEISHU_*` 与 `LARK_*` 敏感变量。

---

## 四、自动探测、跨模型续聊与限额兜底

1. **确定性注册规则**：
   - `node scripts/probe-harnesses.mjs --json` 仅将 `status === "ready"` 的引擎放入活跃池：首个 `ready` 引擎自动作为默认引擎（`recommendedDefault`），其余全部进入切换池（`switchPool`）。
   - `installed_needs_login` 单独列出本人登录命令，补登后无需改配置，重跑探针或重启守护即可自动识别。
2. **跨模型自带上下文无感切换**：
   - 对话摘要、绑定仓库路径与分支信息统一维护在本地状态账本，不绑定单一 CLI 的私有会话；
   - 在飞书发 `/harness` 卡片切换引擎（或在豆包工作调用切换工具）时，自动把近期上下文带给新模型，切换不断片；发 `/new` 清空上下文开新话题。
   - 已进入阶段二（独立 Git Worktree 改码）的单次修复任务固定在同一引擎内完成，避免风格割裂。
3. **限额耗尽与自动兜底**：
   - 主力引擎遇到额度耗尽、`429` 或连续超时时，自动冷却并切往 `switchPool` 中下一可用引擎（国内机器推荐用 `arkcli` / `qwen` / `kimi` / `qoder` 兜底），并在飞书消息中提示已切换；
   - 全部引擎受限时暂停自动 Bug 队列，恢复后发 `/resume` 继续。

---

## 五、国内服务器与无代理网络分流

1. **纯国内无代理组合**：飞书开放平台长连接直连 `open.feishu.cn`（无需公网 IP），搭配 `arkcli` / `ark-coding-plan`、`qwen`、`kimi`、`qoder` 或国内模型商 `opencode`，全链路国内直连。
2. **混合使用海外引擎时的代理分流**：如后台服务配置了 `HTTPS_PROXY` 供海外模型使用，务必同时设置 `NO_PROXY=open.feishu.cn,feishu.cn,ark.cn-beijing.volces.com,localhost,127.0.0.1`，保证飞书长连接与国内方舟接口始终直连。
3. **编码与路径**：子进程统一使用 UTF-8 解码防止中文乱码，并确保后台服务的 `PATH` 包含 npm 全局目录与各 CLI 安装路径。

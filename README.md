# WeChat & Telegram Claude Code Bridge

<p align="center">
  <strong>Chat with Claude Code in WeChat, just like texting a friend</strong>
</p>

<p align="center">
  <a href="https://github.com/Wechat-ggGitHub/wechat-claude-code/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://skills.sh/Wechat-ggGitHub/wechat-claude-code"><img src="https://img.shields.io/badge/skills.sh-view_page-blue?style=flat-square" alt="skills.sh"></a>
  <a href="README_en.md"><img src="https://img.shields.io/badge/Lang-English-lightgrey?style=flat-square" alt="English"></a>
</p>

扫码绑定微信后，你的微信里会多出一个好友。给它发消息，消息会自动转发给你电脑上运行的 Claude Code，回复也会实时推送到微信。支持文字、图片、语音、文件的收发。

<img width="3018" height="1216" alt="ScreenShot_2026-06-10_211251_410" src="https://github.com/user-attachments/assets/2ba4c53b-9c63-4ffd-bd0a-71935a6eabec" />

## 核心亮点
| | |
|---|---|
| **扫码即用** | 不用注册账号，不用部署服务器。微信扫码绑定，一分钟搞定。数据全在本地，隐私有保障。 |
| **消息不刷屏** | 只推送核心信息——进度、结果、关键决策。工具调用、中间过程等噪音自动过滤，阅读体验清爽。 |
| **"对方正在输入中..."** | Claude 在处理任务时，微信顶部会显示输入状态，随时感知它在干活。 |
| **电脑手机体验一致** | 手机端和电脑端 Claude Code 行为完全相同——同样的编排逻辑、同样的输出效果。不是两个割裂的 AI。 |
| **文件双向收发** | 发图片、Word、PDF 给 Claude 分析；Claude 生成的文件也会直接推送到微信，不用回到电脑前查看。 |
| **超时安抚** | 任务超过 5 分钟没响应？它会自动发一条消息告诉你还在干，不会让你对着空白聊天框干等。 |
| **多平台并行** | WeChat + Telegram 同时在线互不干扰；每个平台有独立的会话、白名单和消息循环。 |

## 快速安装

**方式一：skills CLI（推荐）**

```bash
npx skills add Wechat-ggGitHub/wechat-claude-code
```

首次在对话中触发时，会自动克隆项目源码并安装依赖。

**方式二：手动克隆**

```bash
git clone https://github.com/Wechat-ggGitHub/wechat-claude-code.git ~/.claude/skills/wechat-claude-code
cd ~/.claude/skills/wechat-claude-code && npm install
```

## 快速开始

### 1. 扫码绑定

```bash
cd ~/.claude/skills/wechat-claude-code
npm run setup
```

弹出二维码，用微信扫码。可选:在同一向导里继续配置 Telegram Bot Token。

### 2. 启动服务

```bash
npm run daemon -- start
```

macOS 下自动注册 launchd，开机自启、崩溃自动重启。

### 3. 开始聊天

打开微信，给你新出现的那个"好友"发条消息试试。Telegram 用户直接给机器人发 `/help` 即可。

### 启用 Telegram（可选）

有两种方式：让 `npm run setup` 向导写 `~/.wechat-claude-code/.env`，或者手动 export 环境变量。

**方式一：setup 向导（推荐）**

```bash
cd ~/.claude/skills/wechat-claude-code
npm run setup
```

在绑定微信后，向导会询问是否一并配置 Telegram。输入 @BotFather 给的 token，回车。可选：填入白名单 user id（逗号分隔的数字 user id），留空表示接受任何用户。

**方式二：手动环境变量**

```bash
# Linux / macOS
export TELEGRAM_BOT_TOKEN="123456:ABC-DEF..."
export TELEGRAM_ALLOWED_USERS="111111111,222222222"   # 可选

# Windows PowerShell
$env:TELEGRAM_BOT_TOKEN="123456:ABC-DEF..."
$env:TELEGRAM_ALLOWED_USERS="111111111,222222222"
```

| 变量 | 必填 | 说明 |
|------|------|------|
| `TELEGRAM_BOT_TOKEN` | ✅ | `@BotFather` 创建机器人时给的 token，格式 `<digits>:<35-ish chars>` |
| `TELEGRAM_ALLOWED_USERS` | ❌ | 逗号分隔的 numeric user id 白名单。**强烈建议填** —— 否则任何给你机器人发消息的人都能调用你的 Claude Code。 |
| `DISABLE_WECHAT=1` | ❌ | 启动时跳过微信（适合只在 Telegram 上跑） |
| `DISABLE_TELEGRAM=1` | ❌ | 启动时跳过 Telegram（适合只在微信上跑） |

**能力清单**

| 能力 | 说明 |
|------|------|
| 文字 | 与微信相同，支持段落级安全拆分（最大 4000 字 / 块） |
| 图片 | 走 `sendPhoto` / `sendAnimation`（按 mime 自动选），最大 10 MB |
| 文档 | 任意类型走 `sendDocument`，最大 50 MB（Bot API 限制） |
| 语音 / 视频 / sticker / GIF | 走对应的 `sendVoice` / `sendVideo` / `sendSticker` / `sendAnimation` |
| 互动按钮 | `/model` 和 `/skills` 在 Telegram 里渲染为 inline keyboard；点按钮即触发，core loop 把按钮 tap 重新派发为 slash 命令，与手敲行为一致 |
| 限频保护 | 内置滑动窗口限频器（30/s 全局 + 20/min 每 chat），服务器 429 自动按 `retry_after` 反压；流式输出不会丢段 |

### Telegram 端获取 user id（白名单需要）

1. 在 Telegram 里给 [@userinfobot](https://t.me/userinfobot) 发任意消息，bot 会回复你的 numeric id
2. 或者临时把 `TELEGRAM_ALLOWED_USERS` 留空，看 daemon 日志里的 `Telegram message from non-allowlisted sender` 警告，里面有 sender id

### 管理服务

```bash
npm run daemon -- status   # 查看运行状态
npm run daemon -- stop     # 停止服务
npm run daemon -- restart  # 重启服务（更新代码后使用）
npm run daemon -- logs     # 查看日志
```

## 命令

两个平台的 slash 命令一致；标记 *(Telegram 按钮)* 的命令在 Telegram 里额外支持 inline keyboard。

| 命令 | 说明 | Telegram 按钮 |
|------|------|---------------|
| `/help` | 显示帮助 | |
| `/clear` | 清除当前会话，开始新对话 | |
| `/stop` | 停止当前任务 | |
| `/model [名称]` | 切换 Claude 模型；不带参数时 *(Telegram 按钮)* 弹出常用模型选择 | ✅ |
| `/prompt [内容]` | 设置系统提示词（如"用中文回答"） | |
| `/cwd [路径]` | 切换工作目录 | |
| `/skills` | 列出已安装的 Skill *(Telegram 按钮)* | ✅ |
| `/status` | 查看当前会话状态 | |
| `/history [数量]` | 查看最近对话记录 | |
| `/compact` | 压缩上下文，开始新 CLI 会话 | |
| `/reset` | 完全重置（包括工作目录等设置） | |
| `/undo [数量]` | 撤销最近几条对话 | |
| `/<skill> [参数]` | 触发任意已安装的 Skill | |

按钮 tap 由 core loop 解码后**重新派发为 slash 命令**，与手敲完全一致；旧按钮的 callback_data 带 per-card nonce，无法触发新卡片。

## 工作原理

```
微信（手机）   ←→ ilink Bot API    ←┐
                                    ├→ Node.js 守护进程 ←→ Claude Code CLI（本地）
Telegram      ←→ Bot API         ←┘
```

守护进程通过长轮询监听微信和 Telegram 消息，转发给本地 `claude` CLI 处理，回复实时流式推送回对应平台。全程跑在你自己电脑上。`src/core/` 是平台无关的消息循环，`src/wechat/` 与 `src/telegram/` 是各自的适配器。每个 Telegram `chat_id` 是独立 session key（`telegram:<chatId>`），按 user id 白名单控制谁能触发 Claude Code。

## 常见问题

### Telegram bot token 泄露怎么办

> **不要把 bot token 贴在任何聊天、issue、commit message 或公共日志里**。任何人拿到 token 都能完全控制你的机器人（发任意消息、读聊天记录、消耗 Telegram 配额）。

如果你不小心泄露了：

1. 立刻去 @BotFather → `/revoke` → 选择你的机器人 → 生成新 token
2. 把新 token 更新到 `~/.wechat-claude-code/.env` 或环境变量里
3. daemon 重启（`npm run daemon -- restart` 或手动 `npm run daemon -- stop && start`）后会自动用新 token 重新认证

### Telegram 机器人被陌生人触发

立刻设白名单：

```bash
export TELEGRAM_ALLOWED_USERS="<你的 user id>"
```

获取自己的 user id：给 [@userinfobot](https://t.me/userinfobot) 发消息。设好后重启 daemon，未在白名单的 sender 会被静默丢弃（并在日志里留下 `Telegram message from non-allowlisted sender` 告警）。

### Telegram 流式输出丢段 / 报 429

daemon 已经内置滑动窗口限频（30/s 全局 + 20/min 每 chat），正常情况下不会触发 429。如果你看到 `Telegram sendMessage rate-limited, waiting ...ms` 日志，说明同 chat 短时间推送过多 —— daemon 会自动按 `retry_after` 等待，无需手工处理。若频繁触发，考虑把 `splitMessage` 的 `maxLen`（默认 4000）调小，或检查 `sendFile` 是否在不必要地重试。

### 微信扫码后没有反应

- 检查 `~/.wechat-claude-code/logs/` 当天的日志，看是否 `Session expired`
- 若过期：再次 `npm run setup` 重新扫码（旧的二维码最长 5 分钟有效期）

## 后续计划

- **消息队列优化** — 连续发多条指令时，回复容易串。正在研究更好的队列策略，也欢迎讨论。
- **电脑休眠不中断** — 利用 macOS 的 `caffeinate` 命令阻止系统睡眠，合上盖子也能响应微信消息。
- **接续电脑会话** — 在电脑上聊了很久，出门想接着聊。计划支持从当前电脑端的 Claude Code 会话直接续聊，工作空间和上下文保持一致。

## 前置条件

- Node.js >= 18
- macOS 或 Linux
- 个人微信账号
- 已安装 [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI 并完成认证

> **提示：** Claude Code 支持第三方 API 提供商（OpenRouter、AWS Bedrock 等），设置 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_API_KEY` 即可。

## 数据目录

所有数据存储在 `~/.wechat-claude-code/`：

```
~/.wechat-claude-code/
├── accounts/       # 微信账号凭证
├── config.json     # 全局配置（workingDirectory / model / systemPrompt）
├── .env            # Telegram bot token + 白名单（setup 向导写入，权限 0600）
├── sessions/       # 会话数据（每个 chat 一个 JSON）
├── pending-queue/  # 因限频暂存的未推送消息
└── logs/           # 运行日志（每日轮转，保留 30 天）
```

## License

[MIT](LICENSE)

# pi-feishu-handoff

**把飞书变成 [pi](https://pi.dev) 编码 Agent 的移动端脸面。** 一个大脑，两张脸：终端里的会话和手机上的对话是同一段上下文。

> 逐字流式回复 + 实时状态条（阶段 · 模型 · 耗时 · token）+ 控制按钮（停止 / 模型 / 压缩 / 队列）· 终端↔手机无缝接力 · 图片/文件双向 · run 级路由，绝不串台。
>
> **只做通道**：会话启动时（项目配置了就）连上飞书，会话结束就断开；不装 daemon、不管进程生死——会话活多久由宿主决定（终端、pi-web、或 launchd 起的 `pi --mode rpc`）。

```
┌──────────────────────────────── Pi · 回复中 ────────────────────────────────┐
│ ✍️ 回复中 · zai/glm-4.6 · 12.3s · 1.5k tok (1.2k→340) · 第 3 轮 · 5 次工具  │
├──────────────────────────────────────────────────────────────────────────────┤
│ 修复方案如下。竞态出在 `dequeueAndProcess`：聊天 B 在聊天 A 还在下载附件时   │
│ 就通过了空闲检查……                                                          │
│                                                                              │
│ ```ts                                                                         │
│ const run = router.beginRun(ctx, footerFor);   // origin-bound, not guessed │
│ ```                                                                           │
├── 🔧 工具调用 (5) ───────────────────────────────────────────────────────────┤
│   ✓ `read`  src/runs.ts · 8ms          ✓ `bash` npm test · 1.2s             │
├──────────────────────────────────────────────────────────────────────────────┤
│ 📱 来自飞书 · 会话「feishu bridge」 · …/pi-feishu-handoff                         │
└──────────────────────────────────────────────────────────────────────────────┘
```

## 为什么重写一个

我用过现有的 pi 飞书桥（pi-feishu 等），每次都撞同一堵墙：回复串到别的聊天窗口、一次重试后队列就卡死、有人撤回消息整个 pi 进程崩溃。于是我把市面上所有桥都审计了一遍（见 [`docs/research.md`](docs/research.md)），留下好的部分，重写了出问题的部分。

| | pi-feishu-handoff | pi-feishu | pi-feishu-bridge | @nsyan/feishu | pi-feishu-link |
|---|---|---|---|---|---|
| 回复路由 | **run 级绑定，origin 标签** | 猜"最后一个活跃聊天" | 单会话共享 | 每聊天一个池 | 每聊天 |
| 结束信号 | `agent_settled` | `agent_end`（重试即卡死） | — | — | — |
| fire-and-forget 崩溃 | 无（每个 promise 都处理） | 11 处裸调用 | — | — | — |
| 流式 | CardKit 元素流 → 静态卡 → 纯文本，自动降级 | 整卡 patch，无节流 | CardKit | 整卡 patch | 整卡 patch |
| 状态条 | 阶段 · 模型 · 耗时 · token · 轮次 · 工具数 | — | 时间线 + 页脚 | 进度卡 | 隐藏 |
| 终端 ↔ 手机 | 终端任务镜像到绑定聊天 | — | — | 接管 + 镜像 | — |
| 生命周期 | **宿主负责**：会话启动时按配置连接，从不装 daemon；**一个机器人一个 pi**——第二个活着就被拒绝，从不抢 | — | — | launchd/systemd | daemon |
| 入站图片 | base64 进模型 + 落盘 | 只给路径文本 | ✓ | — | ✓ |
| 鉴权 | Owner 自动绑定或 6 位码，allowlist | 无 | allowlist | 绑定码 | 首个来电者 |
| 测试 | 53（路由 / 流式 / 锁 / 错误 / 端到端） | 0 | ✓ | 159 | 252 |

## 安装

```bash
pi install ./pi-feishu-handoff        # 从克隆目录
# 发布后：pi install npm:pi-feishu-handoff
```

凭证放一个不会进仓库的地方（0600）：

```bash
mkdir -p ~/.pi/agent/feishu-handoff && chmod 700 ~/.pi/agent/feishu-handoff
printf '{"appId":"cli_xxx","appSecret":"xxx"}' > ~/.pi/agent/feishu-handoff/credentials.json
chmod 600 ~/.pi/agent/feishu-handoff/credentials.json
```

或者 `~/.pi/agent/settings.json` → `"feishuHandoff": { "appId": "${FEISHU_APP_ID}", "appSecret": "${FEISHU_APP_SECRET}" }`，或者环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`。

**多个机器人（一个项目一个）**：每个应用一个文件放 `~/.pi/agent/feishu-handoff/apps/<名字>.json`（`{"appId":"cli_xxx","appSecret":"xxx"}`，0600）；在项目的 pi 会话里执行一次 **`/feishu <名字>`**——它把 `"feishuHandoff": {"app": "<名字>"}` 写进该目录的 `.pi/settings.json`（密钥不离开用户目录），连上，以后这个目录里启动的 pi 都用这个机器人。优先级：flag > 环境变量 > 项目设置 > 全局设置 > `apps/<名字>.json` / `credentials.json`。一个机器人同一时刻只服务一个 pi。

在任意 pi 会话里：**`/feishu`**。它连上飞书，并把 `feishuHandoff.autoStart: true` 写进本项目的 `.pi/settings.json`——以后在这个目录里启动的 pi 都会自己连。在飞书给机器人发一条消息，这个人就是 Owner。完成。

这个项目不想连了：**`/feishu off`**（现在断开，并关掉自动连接）。关掉终端后会话还在不在，不是这个扩展的事——交给 pi-web 或起 `pi --mode rpc` 的那个宿主。

### 飞书应用配置

企业自建应用 → 开启**机器人**能力 → **事件与回调 → 使用长连接接收**：
- **事件配置**：订阅 `im.message.receive_v1`
- **回调配置**：订阅方式选长连接，添加卡片回调 `card.action.trigger`（⏹ 停止按钮需要；不配会提示"该应用尚未配置回调"）

然后权限：

| 权限 | 用途 |
|---|---|
| `im:message`、`im:message:send_as_bot` | 收发消息 |
| `im:resource` | 下载入站图片 |
| `im:chat:readonly` | `/status`、群检查 |
| `cardkit:card:write` | **CardKit 逐字流式**（缺省自动降级为整卡刷新，仍有 streaming_mode 打字机效果） |
| `im:message.reaction:write` | "正在输入"表情 |

可选：`"feishuHandoff": { "mirrorTerminal": false }` 关闭终端回复到手机的镜像。其他扩展注入的 run（如 pi-mesh 的节点间问答）默认**不**镜像到飞书；想旁观可开 `"feishuHandoff": { "mirrorAgentRuns": true }`，会带 `🤖 来自 <agent>` 标记。

## 命令

终端里：

| 命令 | 作用 |
|---|---|
| `/feishu` | 用项目配置的机器人（或默认应用）连接，并把自动连接设为本项目默认；无 Owner 时显示绑定码；已被另一个 pi 持有时拒绝并告知是谁。已连接则显示状态。 |
| `/feishu <应用名>` | 把本项目绑定到 `~/.pi/agent/feishu-handoff/apps/` 里的某个应用（写 `app` 到 `.pi/settings.json`）并连接。 |
| `/feishu off` | 现在断开，并关掉本项目的自动连接。 |
| `/feishu status` | 连接、锁持有者、Owner、模型、运行、队列 |
| `/feishu send [oc_xxx] <markdown>` | 推送内容到绑定的聊天 |
| `/feishu reset` | 清除 Owner 绑定 |

每张回复卡片上——手机端的控制，不用记命令：

| 按钮 | 作用 |
|---|---|
| ⏹ 停止 | 中止当前运行（仅运行中显示） |
| 🧠 模型 | 可用模型列成按钮，点一个切换 |
| 🧹 压缩 | 立即压缩上下文，报告压缩前后 token |
| 📋 队列 | 排队中的消息，带「清空」按钮 |

飞书里保留这些命令作为按钮的键盘版：`/stop` `/model [provider/model]` `/compact` `/queue` `/clear`，以及 `/help` `/ping` `/status` `/bind <码>`。会话的生老病死（`/new` `/resume` `/reload`）归桌面或 pi-web 管，不归通道。

模型可调用的工具：`feishu_send`（markdown）、`feishu_send_file`（图片/文件）。

## 工作原理

```
飞书 ──WebSocket──▶ transport.ts ──▶ inbound.ts ──▶ runs.ts ──▶ pi.sendUserMessage()
                                                 （鉴权/去重/     （run 级       │
                                                  命令路由）       路由）        ▼
                                                                              pi agent 事件
                                                                                    │
飞书 ◀──CardKit / patch / text── stream.ts ◀──────────────────────────────────┘
                                 （状态条 / 正文 / 工具 / 页脚；自动降级）
```

- **run 级路由。** `expectFeishuRun()` 在 `sendUserMessage()` *之前* 调用；`agent_start` 据此创建带 `origin` 的 `Run`。所有出站事件都查 active run。终端发起的 run 以 `💻 来自终端` 徽标镜像到绑定聊天。没有任何猜测。
- **结束语义。** 队列在 `agent_settled` 时排空，绝不在 `agent_end`，所以自动重试、压缩重试不会把队列卡死。
- **排队卡片。** pi 忙时来的消息立刻得到一张 `⏳ 排队中 · 前面还有 N 条` 卡片；同一张卡随后变成回复。
- **流式有底线。** CardKit 元素流（打字机）→ 整卡 patch（≤5 QPS）→ 纯文本。每条路径都有测试。
- **网关锁：一个机器人一个 pi。** 每个 appId 只有一条 WebSocket。JSON 锁文件 + 5 秒心跳；已有存活持有者时第二个 pi 被拒绝并得知持有者是谁——不抢锁、不背后切会话；持有者死亡或沉默即失去锁，下一次 `/feishu` 直接连上。
- **没有未处理的 rejection。** 飞书错误被分类（`rate_limited`、`target_revoked`、`schema`……），只在有意义时重试。

## 开发

```bash
npm install
npm run typecheck && npm test
npx tsx scripts/probe.ts           # 凭证 / 权限 / WS / CardKit 探针
```

目录：`src/index.ts`（接线）· `transport.ts`（Lark SDK）· `inbound.ts`（鉴权 + 命令）· `runs.ts`（路由 + 队列）· `stream.ts`（卡片状态机）· `render.ts`（卡片 JSON）· `gateway.ts`（锁）· `errors.ts` · `config.ts`。

## License

MIT

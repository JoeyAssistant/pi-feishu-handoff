# pi-feishu-handoff

[中文说明](README.zh-CN.md)

**Feishu (飞书) / Lark as the mobile face of your [pi](https://pi.dev) coding agent.** One brain, two faces: your terminal session and your phone are the same conversation.

> Streamed replies with a live status strip (phase · model · elapsed · tokens), terminal↔phone handoff, 24/7 daemon, images and files in both directions, run-scoped routing that never cross-delivers.

```
┌──────────────────────────────── Pi · 回复中 ────────────────────────────────┐
│ ✍️ 回复中 · zai/glm-4.6 · 12.3s · 1.5k tok (1.2k→340) · 第 3 轮 · 5 次工具  │
├──────────────────────────────────────────────────────────────────────────────┤
│ Here's the fix. The race was in `dequeueAndProcess`: chat B could pass       │
│ the idle check while chat A was still downloading attachments…               │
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

## Why this one

I used the existing Feishu bridges for pi and hit the same wall every time: replies landing in the wrong chat, the queue wedging after a retry, the whole pi process crashing when someone recalled a message. So I audited them (see `docs/research.md`), kept what was good, and rebuilt the parts that were not.

| | pi-feishu-handoff | pi-feishu | pi-feishu-bridge | @nsyan/feishu | pi-feishu-link |
|---|---|---|---|---|---|
| Reply routing | **run-scoped, origin-tagged** | guesses "last active chat" | single shared session | per-chat pool | per-chat |
| Settle signal | `agent_settled` | `agent_end` (wedges on retry) | — | — | — |
| Fire-and-forget crashes | none (every promise handled) | 11 unguarded paths | — | — | — |
| Streaming | CardKit element stream → static card → text, auto-degrade | card patch, no throttle | CardKit | card patch | card patch |
| Status strip | phase · model · elapsed · tokens · turns · tools | — | timeline + footer | progress card | hidden |
| Terminal ↔ phone | mirror terminal runs to the bound chat | — | — | takeover + mirror | — |
| Always-on | launchd/systemd daemon, gateway lock handoff | — | — | launchd/systemd | daemon |
| Inbound images | base64 to the model + file on disk | path text only | ✓ | — | ✓ |
| Auth | owner auto-bind or 6-digit code, allowlist | none | allowlist | binding code | first caller |
| Tests | 42 (routing, streaming, lock, errors) | 0 | ✓ | 159 | 252 |

## Install

```bash
pi install ./path/to/pi-feishu-handoff      # from a clone
# or, once published: pi install npm:pi-feishu-handoff
```

Put credentials somewhere secret (0600, never in a repo):

```bash
mkdir -p ~/.pi/agent/feishu-handoff && chmod 700 ~/.pi/agent/feishu-handoff
printf '{"appId":"cli_xxx","appSecret":"xxx"}' > ~/.pi/agent/feishu-handoff/credentials.json
chmod 600 ~/.pi/agent/feishu-handoff/credentials.json
```

Or `~/.pi/agent/settings.json` → `"feishuHandoff": { "appId": "${FEISHU_APP_ID}", "appSecret": "${FEISHU_APP_SECRET}" }`, or env `FEISHU_APP_ID` / `FEISHU_APP_SECRET`.

In any pi session: `/feishu start`. Message the bot once from Feishu; that person becomes the Owner. Done.

### Feishu app setup

Self-built app → **Bot** capability on → **Events & callbacks → long connection (WebSocket)**:
- **事件配置**: subscribe `im.message.receive_v1`
- **回调配置**: subscribe via long connection and add the card callback `card.action.trigger` (needed for the ⏹ stop button; without it Feishu says "该应用尚未配置回调")

Then scopes:

| Scope | Needed for |
|---|---|
| `im:message`, `im:message:send_as_bot` | read + send |
| `im:resource` | download inbound images |
| `im:chat:readonly` | `/status`, group checks |
| `cardkit:card:write` | **streaming** replies (otherwise static-card fallback) |
| `im:message.reaction:write` | typing indicator |

Optional: `"feishuHandoff": { "mirrorTerminal": false }` stops mirroring terminal-originated replies to the phone. Runs injected by other extensions (e.g. pi-mesh peer requests) are never mirrored unless you set `"feishuHandoff": { "mirrorAgentRuns": true }`, which mirrors them with a `🤖 来自 <agent>` badge.

## Commands

In the terminal:

| Command | What |
|---|---|
| `/feishu start` | Connect. Steals the lock from the daemon if needed. Shows a binding code if no Owner yet. |
| `/feishu status` | Connection, lock holder, owner, model, run, queue |
| `/feishu send [oc_xxx] <markdown>` | Push something to the bound chat |
| `/feishu install` / `uninstall` | launchd (macOS) / systemd user unit (Linux) daemon: `pi --mode rpc --continue -e <ext>` |
| `/feishu stop` / `reset` | Disconnect / clear Owner |

From Feishu:

| Command | What |
|---|---|
| `/help` `/ping` `/status` `/where` | info |
| `/stop` `/queue` `/clear` | control the run and the queue |
| `/new` `/resume [n\|name]` `/name <n>` | sessions |
| `/model [provider/model]` | model |
| `/reload` | reload extensions, skills and config (keeps the current session) |

Tools the model can call: `feishu_send` (markdown), `feishu_send_file` (image/file).

## How it works

```
Feishu ──WebSocket──▶ transport.ts ──▶ inbound.ts ──▶ runs.ts ──▶ pi.sendUserMessage()
                                                   (auth, dedupe,   (run-scoped     │
                                                    commands)        routing)       ▼
                                                                             pi agent events
                                                                                   │
Feishu ◀──CardKit / patch / text── stream.ts ◀────────────────────────────────────┘
                                    (status strip, answer, tools, footer; degrades)
```

- **Run-scoped routing.** `expectFeishuRun()` is called *before* `sendUserMessage()`; `agent_start` turns that into a `Run` with an `origin`. Every outbound event looks up the active run. Terminal-originated runs are mirrored to the bound chat with a `💻 来自终端` badge. Nothing guesses.
- **Settle semantics.** The queue drains on `agent_settled`, never on `agent_end`, so retries and compaction-retries don't wedge it.
- **Queue cards.** A message that arrives while pi is busy immediately gets a `⏳ 排队中 · 前面还有 N 条` card; the same card becomes the reply.
- **Streaming with a floor.** CardKit element streaming (typewriter) → static card patch (≤5 QPS) → plain text. Every path is exercised in tests.
- **Gateway lock.** One WebSocket per appId. A JSON lock file with a 5 s heartbeat; a dead or silent holder loses it; the TUI steals it from the daemon and the daemon takes it back when the TUI exits.
- **No unhandled rejections.** Feishu errors are classified (`rate_limited`, `target_revoked`, `schema`, …) and retried only when it helps.

## Development

```bash
npm install
npm run typecheck && npm test
npx tsx scripts/probe.ts          # credentials / scopes / WS / CardKit probe
```

Layout: `src/index.ts` (wiring) · `transport.ts` (Lark SDK) · `inbound.ts` (auth + commands) · `runs.ts` (routing + queue) · `stream.ts` (card state machine) · `render.ts` (Card JSON) · `gateway.ts` (lock) · `errors.ts` · `config.ts`.

## License

MIT

# Research: Pi × Feishu bridges (Dec 2026)

Before writing pi-feishu-handoff I audited every Pi↔Feishu bridge on npm and the major multi-agent bridges on GitHub. This note records what each does well, what breaks, and what I kept. Line numbers refer to the versions listed.

## The field

| Package | Version / last publish | Architecture | Session model | Streaming | Auth | Tests |
|---|---|---|---|---|---|---|
| pi-feishu (surenkid) | 1.1.5 / unmaintained | in-process | **one shared session**, "last active chat" guess | card patch, no throttle | none | 0 |
| pi-feishu-bridge | 3.1.1 / 2026-08 | in-process | shared session | **CardKit element stream**, 3-level fallback | allowlist (empty = deny) | ✓ |
| @nsyan/feishu | 0.1.117 / 2026-12 | extension + launchd/systemd daemon | per-chat LRU pool of headless sessions | card patch (200 ms) | owner binding code + allowlist | 159 |
| @hwj123weijian/pi-feishu | 0.12.1 / 2026-09 | in-process | private chat = local TUI; groups = `pi -p` children | card patch 500 ms | owner code + `/allow` | ✓ |
| ax-feishu-bridge (+ forks) | 0.4.9 / 2026-08 | rpc daemon | per-chat (incl. topics) | CardKit | **none** | 0 |
| pi-feishu-link | 0.2.3 / 2026-08 | rpc daemon | per-chat | patch + **persistent outbox** | first caller | 252 |
| pi-feishu-notify | 0.7.1 / 2026-11 | in-process | reply-to-notification → `sendUserMessage` | none (heartbeat) | allowed ids | ✓ |
| @amaster.ai/pi-channels | 0.1.48 / 2026-12 | in-process, `pi -p` child per message | per chat file | none | chat allowlist | ? |
| chenhg5/cc-connect | ★16.7k | external bridge | per session | platform-native | — | — |
| zarazhangrui/lark-coding-agent-bridge | ★2.9k | external bridge | per session | streaming cards | — | — |
| deepcoldy/botmux | ★2.5k | external bridge (Pi supported) | per session | streaming cards | — | — |

## What actually broke in pi-feishu (the one I used)

Full audit in the session transcript; the four that hurt:

1. **Reply routing guessed.** `findActiveState()` returned the last-inserted chat state. Two chats, or a terminal turn racing a Feishu one, and the answer landed in the wrong window.
2. **`agent_end` treated as "done".** pi may retry, compact-and-retry, or continue queued work after `agent_end`; the real idle signal is `agent_settled`. The queue wedged and retries lost their replies.
3. **Eleven fire-and-forget paths.** `sendMessage()` without `await`/`catch`, and the 230011 "message recalled" fallback compared `err.code` (axios: `ERR_BAD_REQUEST`) instead of `err.response.data.code`, so it never fired → unhandled rejection → the whole pi process died.
4. **No throttle on card patches.** Dense tool calls → concurrent PATCHes → 429 → the progress card got recreated on every failure → card spam, and the card never reached a terminal state.

## What I kept from each

- **pi-feishu-bridge**: CardKit v1 element streaming (full text each push, `sequence` monotonic, 30 KB rollover, close `streaming_mode` at the end); allowlist default; `/doctor` idea → `scripts/probe.ts`.
- **@nsyan/feishu**: owner binding code; heartbeat files for liveness; daemon managed by launchd/systemd; "the phone is a second face of the same session" product framing.
- **pi-feishu-link**: every outbound promise handled; retry classification; three-tier command routing (bridge → pi native → pass-through).
- **ax-feishu-bridge**: `tail -f /dev/null | exec pi --mode rpc` to keep stdin open; gateway lock keyed by appId with token-based takeover.
- **@hwj123weijian**: typing reaction as acknowledgement; queue position visible to the user.
- **pi-feishu-notify**: cross-process inbox idea (not needed once the gateway lock guarantees a single owner).

## What pi-feishu-handoff does differently

- **Run-scoped routing instead of per-chat sessions.** For one person, the "session" is the person's work, not the chat window. Feishu messages go into the *current* session with `sendUserMessage()`, so the terminal shows them and context is never split. Terminal turns are mirrored to the phone. This removes the whole class of "which chat owns this session" problems; the gateway lock guarantees one WebSocket owner.
- **Queue cards.** The queued prompt is visible the instant it arrives, and the same card becomes the reply.
- **Status strip on the card.** Phase, model, elapsed, tokens (in→out, cache), turns, tool count — the things you glance at on a phone.
- **Tests around the failure modes above**, not around the happy path.

## Open questions

- CardKit on the mobile client: typewriter rendering is client-side; needs a real-device check.
- `card.action.trigger` over WebSocket requires the card frame to reach the EventDispatcher; SDK ≥1.77 handles `type: "card"` frames natively (older builds needed a monkey patch). Verify the stop button on the installed SDK version.

# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); headings use `## [version] - YYYY-MM-DD` so pi can surface "Extension Updates".

## [Unreleased]

### Added
- Feishu command `/reload` (owner-only, idle-only). In the TUI it reloads extensions in place; **in rpc/daemon mode it restarts the daemon via graceful SIGTERM (exit 143) so launchd brings it back with `--continue`** — new code and settings, same session, Feishu reconnects on its own. pi only exposes `reload()` on command contexts, which never exist headless, so this is the only in-band path.
- Known: `/new` and `/resume` from Feishu have the same headless limitation (`newSession`/`switchSession` are command-context-only); they still work from the TUI via `/feishu`.
- Run identity: runs started by another extension's custom message (agent-originated, e.g. pi-mesh peer requests) are recognised via `before_agent_start.messageType === "custom"` and are **not mirrored to Feishu** by default; status shows `🤖 <agent> 的请求 · 不镜像到飞书`. New setting `mirrorAgentRuns` (default `false`) mirrors them with a `🤖 来自 <agent> → 本节点` badge when you want to watch agent-to-agent traffic.
- Tests for both behaviours (62 total).

## [0.1.0] - 2026-12-21

First release.

- Feishu WebSocket bridge with run-scoped reply routing (no cross-delivery), `agent_settled`-based queue drain, and zero unguarded promises.
- Streaming replies: CardKit element streaming with live status strip (phase · model · elapsed · tokens · turns · tools), collapsible tool timeline, source badge; auto-degrades to static card and then plain text.
- Queue cards: a busy pi shows `⏳ 排队中 · 前面还有 N 条` immediately; the card becomes the reply.
- Terminal ↔ phone handoff: terminal-originated runs are mirrored to the bound chat; `/feishu start` steals the gateway lock from the daemon and the daemon takes it back on exit.
- 24/7 daemon: `/feishu install` writes a launchd (macOS) or systemd user unit (Linux) running `pi --mode rpc --continue`.
- Inbound images to the model (base64) with a copy on disk; `feishu_send` / `feishu_send_file` tools for outbound.
- Owner binding (auto-bind first DM or 6-digit code) + allowlist; group mention gate.
- Feishu commands: `/help /ping /status /where /stop /queue /clear /new /resume /name /model`.
- First-DM auto-binds the Owner (daemon has no terminal to show a code); never auto-binds from groups.
- Feishu-originated prompts get a mobile + language instruction (default zh-CN, concise style) via `before_agent_start`.
- Stop button: patches the SDK's WebSocket client so `card.action.trigger` frames reach the dispatcher, and unwraps the SDK's `{value:{…}}` button payload.
- 57 tests: routing, queue, streaming state machine, gateway lock, error taxonomy, inbound decisions, end-to-end integration.

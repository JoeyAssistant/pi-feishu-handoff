# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); headings use `## [version] - YYYY-MM-DD` so pi can surface "Extension Updates".


## [0.2.0] - 2026-12-27

### Changed
- **Scope: the channel only.** The extension no longer manages the pi process's lifecycle: `/feishu install` / `uninstall` and the launchd/systemd daemon code are gone. It connects when a session starts (if configured) and disconnects when the session ends; keeping a session alive is the host's job (terminal, pi-web, a `pi --mode rpc` under launchd).
- **`/feishu` is the one command, and it binds *this session*.** No argument connects (and shows status when already connected); `/feishu off` disconnects. The binding lives in `~/.pi/agent/feishu-handoff/bindings.json`, keyed by session file: a pi that opens that session again (a terminal resuming it, pi-web restoring it) reconnects by itself with the app it was bound to. Other sessions in the same directory are never touched. A session without a file cannot be bound (the notice says so).
- **No directory-level defaults at all.** Which bot a session uses is that session's own, full stop: `feishuHandoff.app` in any settings file is ignored, and nothing is ever written to a project. `/feishu <app>` connects (or switches) this session to that app and remembers it for this session. Apps are added as files under `apps/` (or, from pi-web, in Settings › Feishu).
- **Project settings are read from the session's cwd**, not the process cwd, so a project's `feishuHandoff` section applies under pi-web too (whose cwd is its own directory).
- **Several bots, bound by name.** Named apps live in `~/.pi/agent/feishu-handoff/apps/<name>.json` (0600); a project binds to one with `/feishu <name>`, which writes `"feishuHandoff": { "app": "<name>" }` into its `.pi/settings.json` — the secret never enters the repository. An unknown name lists the ones that exist; a malformed app file is an error, not a silent fallback.
- **Control buttons on every reply card**: ⏹ 停止 (while running), 🧠 模型 (model list as buttons, tap to switch), 🧹 压缩 (compact now, reports before → after), 📋 队列 (queue depth with a 清空 button). Buttons stay on the card after the run settles; they are ignored for anyone but the Owner / allowlist.

### Fixed
- **Stale-lock takeover lied in the log**: when the Feishu lock was held by another process at startup, `connect()` returned the string `"busy: …"` as a *result* while `session_start` logged `auto-connect ok` and never scheduled a reclaim — the daemon silently stayed offline (seen 2026-12-25 after an old daemon survived its launcher). Now: `auto-connect busy` is logged honestly, the user is notified, and the daemon keeps polling `scheduleReclaim()` until the holder releases or its heartbeat goes stale.

### Removed
- Phone-side session lifecycle commands `/new`, `/resume`, `/name`, `/reload`, and the info commands `/where`, `/ctx` (status and the card carry that information). Session lifecycle belongs to the desk — the terminal or pi-web.

## [Unreleased]

### Added
- Known limitation carried over: a session's `/new` and `/resume` are command-context-only in rpc mode; the channel no longer offers them at all (see 0.2.0).

## 2026-12-28 · state 按应用拆分 + /feishu start <应用名>

- **修复：owner 按应用隔离。** 飞书的 open_id / chat_id 是按应用的（同一个人在不同应用下编号不同），此前 owner 只存一份（`state.json`），多机器人场景下第二个及以后的 bot 会把真 Owner 误判为陌生人（回复「你不是这台 pi 的 Owner」）。现在命名应用各用 `state-<应用名>.json`，默认应用沿用 `state.json`；每个应用独立完成首次绑定（Owner 未绑定时，私聊第一条消息的人自动成为 Owner）。
- **修复：`/feishu start <应用名>` 此前丢弃应用名**（只有 `/feishu <应用名>` 生效），现在两种写法等价。
- **修复：切换应用时不再沿用上一个应用的 owner / 镜像聊天。**

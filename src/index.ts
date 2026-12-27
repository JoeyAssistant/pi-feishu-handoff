/**
 * pi-feishu-handoff — one pi session, two faces: your terminal and your phone (via Feishu/Lark).
 *
 * One brain, two faces. Feishu messages are injected into the *current* pi
 * session with `pi.sendUserMessage()`, so the terminal shows them and the model
 * keeps full context. Terminal-originated turns are mirrored to the bound chat
 * (read-only, "💻 来自终端") so you can leave the desk mid-task and keep the
 * answer on your phone.
 *
 * Scope: the channel only. The extension connects when the session starts (if configured),
 * disconnects when the session ends, and never manages the pi process's lifecycle — keeping a
 * session alive is the host's job (a terminal, pi-web, or whatever launched `pi --mode rpc`).
 * One bot serves one pi at a time: the gateway lock refuses a second live holder instead of handing the socket over.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, APPS_DIR, assertConfigured, listApps, loadConfig, maskSecret, STATE_DIR } from "./config.js";
import { bindingFor, removeBinding, setBinding } from "./bindings.js";
import { classifyError, FeishuError, sleep } from "./errors.js";
import { acquireLock, describeHolder, formatDuration, readLock, type GatewayLock } from "./gateway.js";
import { COMMANDS, SeenMessages, decide, renderHelp, writeJsonAtomic, STATE_FILE, type AuthState } from "./inbound.js";
import { type CardButton, type FooterData, type RunPhase, type ToolEntry } from "./render.js";
import { RunRouter, type ImageAttachment, type Run } from "./runs.js";
import type { CardAction, InboundMessage, LarkTransport } from "./transport.js";
import { createTransport } from "./transport.js";

const MEDIA_DIR = join(STATE_DIR, "media");
const DAEMON_ENV = "PI_FEISHU_HANDOFF_DAEMON";
/** Status-bar key; hosts may key on it (pi-web does not — it uses the liveness registry). */
const STATUS_KEY = "feishu-handoff";
/**
 * pi-web's session-liveness registry. pi-web stores it on globalThis under `Symbol.for(key)` — a
 * string key finds nothing there, and a session that found nothing was recycled as idle.
 */
const LIVENESS_REGISTRY_KEY = "@agegr/pi-web/session-liveness/v1";
const LIVENESS_REGISTRY_SYMBOL = Symbol.for(LIVENESS_REGISTRY_KEY);
type LivenessRegistry = { register?: (provider: unknown) => () => void };
function livenessRegistry(): LivenessRegistry | undefined {
  const g = globalThis as unknown as Record<PropertyKey, LivenessRegistry | undefined>;
  return g[LIVENESS_REGISTRY_SYMBOL] ?? g[LIVENESS_REGISTRY_KEY];
}
const REACTION_TYPING = "Typing";

interface PersistedState {
  owner: string | null;
  mirrorChatId: string | null;
  bindingCode: string | null;
  bindingCodeExpiresAt: number | null;
  /** Session this process was serving when last connected (diagnostics; the lock record carries it too). */
  lastSessionFile: string | null;
}

interface Runtime {
  cfg: ReturnType<typeof loadConfig>;
  transport: LarkTransport | null;
  lock: GatewayLock | null;
  stopLock: (() => void) | null;
  router: RunRouter;
  seen: SeenMessages;
  state: PersistedState;
  reactionByMessage: Map<string, string>;
  role: "tui" | "rpc" | "print" | "json";
  cwd: string;
  pendingCommandCtx: ExtensionContext | null;
  boundChatId: string;
  /** Peer agent that started the run about to begin, when it was injected by an extension (custom message). */
  lastAgent: string | null;
}

/** `details.origin` "agent:<name>" of an injected custom message, else its customType. */
function agentNameOf(message: { details?: unknown; customType?: string }): string {
  const d = message.details as { origin?: unknown } | undefined;
  const origin = typeof d?.origin === "string" ? d.origin : "";
  return origin.startsWith("agent:") ? origin.slice(6) : (message.customType ?? "agent");
}

export default function (pi: ExtensionAPI) {
  const dbg = (...a: unknown[]) => {
    if (!process.env.PI_FEISHU_HANDOFF_DEBUG) return;
    try {
      appendFileSync(join(STATE_DIR, "debug.log"), `${new Date().toISOString()} ${a.join(" ")}\n`);
    } catch {
      /* ignore */
    }
  };
  dbg("factory loaded");
  pi.registerFlag("feishu-handoff-app-id", { description: "飞书 App ID", type: "string", default: "" });
  pi.registerFlag("feishu-handoff-app-secret", { description: "飞书 App Secret", type: "string", default: "" });
  pi.registerFlag("feishu-handoff-domain", { description: "feishu | lark", type: "string", default: "" });

  let rt: Runtime | null = null;

  // ── state persistence ────────────────────────────────────────────────────
  const loadState = (): PersistedState => {
    const defaults: PersistedState = { owner: null, mirrorChatId: null, bindingCode: null, bindingCodeExpiresAt: null, lastSessionFile: null };
    if (!existsSync(STATE_FILE)) return defaults;
    try {
      return { ...defaults, ...(JSON.parse(readFileSync(STATE_FILE, "utf8")) as Partial<PersistedState>) };
    } catch {
      return defaults;
    }
  };
  const saveState = () => rt && writeJsonAtomic(STATE_FILE, rt.state);

  const notify = (ctx: ExtensionContext | null, message: string, level: "info" | "warning" | "error" = "info") => {
    if (ctx?.hasUI) ctx.ui.notify(`📱 ${message}`, level);
    else console.error(`[feishu-handoff] ${message}`);
  };
  // Status text for whatever host has a status area (the TUI, pi-web's composer bar); a headless
  // pi without a UI shows it in the log instead.
  const setStatus = (ctx: ExtensionContext | null, text: string | undefined) => {
    if (ctx?.ui?.setStatus) ctx.ui.setStatus(STATUS_KEY, text);
    else if (text) dbg(`status: ${text}`);
  };

  // ── liveness (pi-web) ─────────────────────────────────────────────────────
  // While connected, this session must outlive the host's idle shutdown: the phone may talk to it
  // any time. Hosts that care expose a liveness registry on globalThis; a TUI or a plain rpc
  // process has none and nothing happens here. The host still owns the lifecycle — we only say
  // "I am active", we never keep a process alive ourselves.
  let unregisterLiveness: (() => void) | null = null;
  const registerLiveness = (ctx: ExtensionContext | null) => {
    const registry = livenessRegistry();
    if (!registry?.register || !ctx) return;
    unregisterLiveness?.();
    unregisterLiveness = registry.register({
      name: "pi-feishu-handoff",
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
      isActive: () => rt?.transport?.state === "connected",
    });
    dbg("liveness provider registered");
  };
  const dropLiveness = () => {
    unregisterLiveness?.();
    unregisterLiveness = null;
  };

  /** Remember which session this process is serving, both in state.json and in the lock record. */
  const recordSession = (ctx: ExtensionContext | null) => {
    if (!rt || !ctx) return;
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    if (rt.state.lastSessionFile !== file) {
      rt.state.lastSessionFile = file;
      saveState();
    }
    rt.lock?.setSession(file);
  };

  const authState = (): AuthState => ({
    owner: rt?.state.owner ?? null,
    allowlist: rt?.cfg.allowlist ?? [],
    // A new owner may be bound whenever none exists: the first DM sender claims it
    // (a headless pi has no terminal to show a code). `/bind <code>` still works after /feishu reset.
    bindable: rt?.state.owner == null,
  });

  const footerFor = (ctx: ExtensionContext | null, _chatId: string, origin: "feishu" | "terminal" = "feishu"): FooterData => ({
    origin,
    sessionName: ctx?.sessionManager.getSessionName() ?? undefined,
    sessionLabel: ctx?.sessionManager.getSessionId().slice(0, 8),
    cwd: ctx?.cwd,
  });

  // ── connection ───────────────────────────────────────────────────────────
  let connecting: Promise<string> | null = null;
  let degradeNotified = false;
  const connect = (ctx: ExtensionContext | null, app?: string | null): Promise<string> => {
    if (rt?.transport?.state === "connected") {
      setStatus(ctx, "📱 飞书已连接"); // a caller may have announced "连接中…" before asking
      return Promise.resolve("already");
    }
    if (connecting) return connecting; // single-flight: a second /feishu waits for the first
    connecting = connectInner(ctx, app).finally(() => {
      connecting = null;
    });
    return connecting;
  };
  const connectInner = async (ctx: ExtensionContext | null, app?: string | null): Promise<string> => {
    // Project settings are read from the session's cwd, not the process cwd (pi-web's cwd is its own dir).
    const cfg = loadConfig({ cwd: ctx?.cwd ?? process.cwd(), app, flags: { appId: pi.getFlag("feishu-handoff-app-id") as string, appSecret: pi.getFlag("feishu-handoff-app-secret") as string, domain: pi.getFlag("feishu-handoff-domain") as string } });
    assertConfigured(cfg);
    if (rt?.transport?.state === "connected") return "already";

    // A pi-web session reports mode "tui" too; its liveness registry is what tells the two apart,
    // and the holder description must not call a pi-web session "the terminal".
    const inPiWeb = Boolean(livenessRegistry()?.register);
    const role = (inPiWeb ? "rpc" : ctx?.mode ?? (process.env[DAEMON_ENV] === "1" ? "rpc" : "unknown")) as Runtime["role"];
    const cwd = ctx?.cwd ?? process.cwd();
    // One bot, one pi: a live holder is never displaced. A dead or silent holder loses the lock on its own.
    const acquired = acquireLock(cfg.appId, {
      role,
      cwd,
      sessionFile: ctx?.sessionManager.getSessionFile() ?? null,
      sessionName: ctx?.sessionManager.getSessionName() ?? null,
    });
    if (acquired.status === "busy") {
      return `busy: ${describeHolder(acquired.holder)}`;
    }

    // Fresh runtime (keep persisted state and dedupe across reconnects).
    const prev = rt;
    rt = {
      cfg,
      transport: null,
      lock: acquired.lock,
      stopLock: null,
      router: prev?.router ?? new RunRouter({ transport: null as unknown as LarkTransport, streamOptions: { flushIntervalMs: cfg.flushIntervalMs, maxElementChars: cfg.maxElementChars, showThinking: cfg.showThinking } }, {}),
      seen: prev?.seen ?? new SeenMessages(),
      state: prev?.state ?? loadState(),
      reactionByMessage: prev?.reactionByMessage ?? new Map(),
      role,
      cwd,
      pendingCommandCtx: ctx,
      boundChatId: prev?.boundChatId ?? "",
      lastAgent: null,
    };
    rt.state.bindingCode = null;
    rt.state.bindingCodeExpiresAt = null;

    const transport = createTransport(cfg, {
      onMessage: (m) => void onMessage(m, rt!.pendingCommandCtx),
      onCardAction: (a) => void onCardAction(a),
      onConnectionChange: (state, detail) => {
        if (state === "connected" && rt?.transport && (rt.transport as unknown as { wasReconnected?: boolean }).wasReconnected) notify(rt.pendingCommandCtx, "飞书已重新连接", "info");
        if (state === "reconnecting" && rt) (rt.transport as unknown as { wasReconnected?: boolean }).wasReconnected = true;
        rt?.lock?.heartbeat(state === "connected" ? "connected" : state === "reconnecting" ? "reconnecting" : state === "connecting" ? "starting" : "disconnected");
        if (!rt) return;
        const label = state === "connected" ? "飞书已连接" : state === "reconnecting" ? `飞书重连中${detail ? ` (${detail})` : ""}` : state === "connecting" ? "飞书连接中" : state === "failed" ? `飞书连接失败${detail ? `: ${detail}` : ""}` : undefined;
        setStatus(rt.pendingCommandCtx, label);
        if (state === "failed") notify(rt.pendingCommandCtx, `飞书连接失败: ${detail ?? "unknown"}`, "error");
      },
    });
    rt.transport = transport;
    if (prev?.router) {
      // Same process, reconnect: keep the router so parked prompts survive.
      rt.router = prev.router;
      rt.router.setTransport(transport);
      rt.router = Object.assign(rt.router, { hooks: { onTerminalRun: () => !!rt?.router.boundChatId } });
    } else {
      rt.router = new RunRouter({ transport, streamOptions: {
        flushIntervalMs: cfg.flushIntervalMs,
        maxElementChars: cfg.maxElementChars,
        showThinking: cfg.showThinking,
        onDegraded: (reason) => {
          dbg("degraded:", reason);
          if (!degradeNotified && /permission/.test(reason)) {
            degradeNotified = true;
            notify(rt?.pendingCommandCtx ?? null, "CardKit 权限未开通（cardkit:card:write），回复改用整卡刷新模式。开通后重启 pi 或 daemon 即恢复逐字流式。", "warning");
          }
        },
      } }, {
        onTerminalRun: () => !!rt?.cfg.mirrorTerminal && !!rt.router.boundChatId,
      });
    }
    rt.router.boundChatId = rt.state.mirrorChatId ?? cfg.mirrorChatIds[0] ?? "";

    try {
      await transport.connect();
    } catch (error) {
      const e = classifyError(error);
      acquired.lock.release();
      rt.transport = null;
      throw new ConfigError(`飞书连接失败: ${e.message}`);
    }
    rt.stopLock = acquired.lock.start({ onLost: (reason) => void onLockLost(reason).catch((e: Error) => dbg("onLockLost:", e.message)) });
    registerLiveness(ctx);
    recordSession(ctx);
    saveState();
    cleanupMedia();
    // Re-enqueue prompts that were parked during the disconnect.
    const parked = rt.router.parked.splice(0);
    for (const entry of parked) rt.router.enqueueWithCard(entry, footerFor(ctx, entry.chatId));
    if (parked.length && ctx?.isIdle()) {
      rt.router.drainQueued(ctx, handOff(ctx));
    }
    return "ok";
  };

  const disconnect = async (reason: string) => {
    if (!rt) return;
    dbg("disconnect:", reason);
    dropLiveness();
    rt.stopLock?.();
    rt.stopLock = null;
    // Close every visible card before the transport goes away, so nothing is left in "回复中".
    const run = rt.router.activeRun;
    const queued = rt.router.parkQueue();
    const tail = run && run.origin === "feishu" ? run.stream.finalize("handoff", `连接已断开：${reason}`) : Promise.resolve();
    await Promise.race([Promise.allSettled([tail]), sleep(2500)]);
    const t = rt.transport;
    rt.transport = null;
    rt.lock?.release();
    rt.lock = null;
    if (t) await t.disconnect();
    setStatus(rt.pendingCommandCtx, undefined);
    notify(rt.pendingCommandCtx, `飞书已断开 (${reason})`);
    void queued;
  };

  const onLockLost = async (reason: "taken-over" | "removed") => {
    if (!rt) return;
    // Only a holder judged dead or silent loses the lock this way (another pi took the stale lock,
    // or the file was removed). Disconnect and say so; a person decides what connects next.
    await disconnect(reason === "taken-over" ? "本进程被判失联，飞书连接已被另一个 pi 接管" : "锁已释放");
  };

  // ── inbound ──────────────────────────────────────────────────────────────
  const onMessage = async (message: InboundMessage, ctx: ExtensionContext | null) => {
    if (!rt?.transport) return;
    const transport = rt.transport;
    if (rt.seen.seen(message.messageId)) return;
    rt.seen.add(message.messageId);
    const botOpenId = (transport as unknown as { botOpenId?: string }).botOpenId ?? "";

    const decision = await decide(message, {
      config: rt.cfg,
      auth: authState,
      bindOwner: async (openId) => {
        rt!.state.owner = openId;
        rt!.state.bindingCode = null;
        rt!.state.bindingCodeExpiresAt = null;
        saveState();
        notify(rt!.pendingCommandCtx, `飞书 Owner 已绑定: ${openId}`, "info");
      },
      isBot: (senderId) => !!botOpenId && senderId === botOpenId,
      seen: () => false,
      fetchResource: async (m, index) => fetchImage(transport, m, index),
    });

    // Only authenticated traffic may retarget the mirror chat (never a stranger's DM).
    const isOwnerTraffic = decision.kind === "accept" || decision.kind === "command" || (decision.kind === "ignore" && rt.state.owner === message.senderId);
    if (isOwnerTraffic && message.chatType === "p2p" && rt.state.mirrorChatId !== message.chatId) {
      rt.state.mirrorChatId = message.chatId;
      rt.router.boundChatId = message.chatId;
      saveState();
    }
    switch (decision.kind) {
      case "ignore":
        if (decision.reason === "resources_unavailable") await transport.sendText(message.chatId, "⚠️ 图片/文件下载失败，请重试。", message.messageId).catch(() => {});
        return;
      case "unauthorized":
        await transport.sendText(message.chatId, "🔒 你不是这台 pi 的 Owner。请让 Owner 在终端执行 /feishu reset 后，再发一条消息即可绑定。", message.messageId).catch(() => {});
        return;
      case "command":
        await handleCommand(decision.name, decision.args, message, decision.replyTo, ctx);
        return;
      case "accept":
        await dispatch(decision.text, decision.images, message.chatId, decision.replyTo, ctx);
        return;
    }
  };

  const dispatch = async (text: string, images: ImageAttachment[], chatId: string, replyTo: string, ctx: ExtensionContext | null) => {
    if (!rt?.transport || !ctx) return;
    const live = rt.transport;
    // Typing reaction = zero-noise acknowledgement.
    const reactionId = await live.addReaction(replyTo, REACTION_TYPING).catch(() => "");
    if (reactionId) rt.reactionByMessage.set(replyTo, reactionId);
    const removeReaction = () => {
      const id = rt?.reactionByMessage.get(replyTo);
      if (id && rt) {
        rt.reactionByMessage.delete(replyTo);
        void live.removeReaction(replyTo, id).catch(() => {});
      }
    };

    rt.router.enqueueWithCard({ chatId, text, images, replyTo }, footerFor(ctx, chatId));
    if (ctx.isIdle() && !rt.router.activeRun) rt.router.drainQueued(ctx, handOff(ctx, removeReaction));
    else void run0(rt).stream.ready.then(removeReaction, removeReaction);
  };
  const run0 = (r: Runtime) => r.router.peekNext()!.run;

  /** Hand a queue entry to pi; a watchdog finalizes the card if no run ever starts. */
  const handOff = (ctx: ExtensionContext, removeReaction?: () => void) => (entry: import("./runs.js").QueueEntry) => {
    rt!.router.expectFeishuRun(entry);
    try {
      pi.sendUserMessage(entry.images.length ? [{ type: "text", text: entry.text }, ...entry.images] : entry.text);
    } catch (error) {
      dbg("sendUserMessage failed:", (error as Error).message);
      rt!.router.abandonPending(entry.run);
      void entry.run.stream.finalize("aborted", `发送失败: ${(error as Error).message}`);
      removeReaction?.();
      return;
    }
    setTimeout(() => {
      if (rt && !rt.router.activeRun && rt.router.isPending(entry.run) && ctx.isIdle()) {
        rt.router.abandonPending(entry.run);
        void entry.run.stream.finalize("done", "（输入已被扩展处理，未产生回复）");
        removeReaction?.();
      }
    }, 2500).unref?.();
  };

  /** Download an inbound image to base64 for the model (keeps a copy on disk for terminal inspection). */
  const fetchImage = async (transport: LarkTransport, message: InboundMessage, index: number): Promise<{ data: string; mimeType: string } | null> => {
    const resource = message.resources[index];
    if (!resource || resource.type !== "image") return null;
    try {
      const buffer = await transport.downloadResource(message.messageId, resource.fileKey, "image");
      mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });
      const name = `${Date.now()}-${index}-${(resource.fileName ?? resource.fileKey).replace(/[^\w.-]/g, "_")}.img`;
      writeFileSync(join(MEDIA_DIR, name), buffer, { mode: 0o600 });
      return { data: buffer.toString("base64"), mimeType: sniffImageMime(buffer) };
    } catch (error) {
      console.error("[feishu-handoff] image download failed:", (error as Error).message);
      return null;
    }
  };

  /** Owner (or allowlist member) may drive this pi from the phone; nobody else. */
  const operatorAllowed = (openId: string): boolean => {
    if (!rt) return false;
    if (rt.cfg.allowlist.length > 0) return rt.cfg.allowlist.includes(openId);
    return rt.state.owner !== null && rt.state.owner === openId;
  };

  // ── card buttons (stop / model / compact / queue) ────────────────────────
  const onCardAction = async (action: CardAction) => {
    dbg(`cardAction value=${JSON.stringify(action.value)} op=${action.operatorOpenId.slice(0, 8)} owner=${rt?.state.owner?.slice(0, 8)} transport=${!!rt?.transport}`);
    if (!rt?.transport) return;
    const name = typeof action.value.action === "string" ? action.value.action : "";
    if (!operatorAllowed(action.operatorOpenId)) {
      dbg(`cardAction ${name}: denied`);
      return;
    }
    const t = rt.transport;
    const ctx = rt.pendingCommandCtx;
    try {
      switch (name) {
        case "stop": {
          if (ctx && !ctx.isIdle()) {
            ctx.abort();
            await t.sendText(action.chatId, "⏹ 已请求停止", action.messageId).catch(() => {});
          }
          return;
        }
        case "model":
          return await t.sendCard(action.chatId, modelPickerCard(ctx), action.messageId).catch(() => {});
        case "pick_model": {
          const wanted = typeof action.value.model === "string" ? action.value.model : "";
          const match = ctx ? resolveModel(ctx, wanted) : null;
          if (!ctx || !match) return await t.sendText(action.chatId, `❌ 找不到模型 ${wanted || "?"}`, action.messageId).catch(() => {});
          const ok = await pi.setModel(match as Parameters<typeof pi.setModel>[0]);
          return await t.sendMarkdown(action.chatId, ok ? `🔁 模型已切换为 \`${match.provider}/${match.id}\`（本会话生效）` : `❌ \`${match.provider}/${match.id}\` 未配置凭证。`, action.messageId).catch(() => {});
        }
        case "compact": {
          if (!ctx) return;
          if (!ctx.isIdle()) return await t.sendText(action.chatId, "⏳ 当前有任务在运行，先停止再压缩。", action.messageId).catch(() => {});
          const before = ctx.getContextUsage()?.tokens ?? null;
          await t.sendText(action.chatId, `🧠 正在压缩上下文${before ? `（当前 ${fmtTokens(before)} tok）` : ""}…`, action.messageId).catch(() => {});
          ctx.compact({
            onComplete: (result) => {
              const after = result.estimatedTokensAfter;
              void t.sendMarkdown(action.chatId, `✅ **压缩完成** ${fmtTokens(result.tokensBefore)} → ${after != null ? fmtTokens(after) : "?"} tok${result.summary ? `\n\n摘要 ${result.summary.length} 字，已写入会话。` : ""}`, action.messageId).catch(() => {});
            },
            onError: (error) => {
              void t.sendMarkdown(action.chatId, `⚠️ 压缩失败：${error.message}`, action.messageId).catch(() => {});
            },
          });
          return;
        }
        case "queue": {
          const n = rt.router.queuedCount(action.chatId);
          return await t.sendCard(action.chatId, queueCard(n), action.messageId).catch(() => {});
        }
        case "clear_queue": {
          const n = rt.router.clearQueue(action.chatId).length;
          return await t.sendText(action.chatId, n ? `🗑 已清空 ${n} 条排队消息。` : "队列为空。", action.messageId).catch(() => {});
        }
        default:
          dbg(`cardAction: unknown action ${name}`);
      }
    } catch (error) {
      const e = classifyError(error);
      await t.sendText(action.chatId, `⚠️ 操作失败: ${e.message}`, action.messageId).catch(() => {});
    }
  };

  /** A plain card whose body is one line of markdown and buttons. */
  const buttonCard = (title: string, line: string, buttons: CardButton[]) => ({
    schema: "2.0",
    config: { update_multi: true },
    header: { template: "grey", title: { tag: "plain_text", content: title } },
    body: {
      elements: [
        { tag: "markdown", content: line, text_size: "normal_v2" },
        ...buttons.map((b) => ({
          tag: "button",
          text: { tag: "plain_text", content: b.text },
          type: b.type ?? "default",
          value: b.value,
          behaviors: [{ type: "callback", value: b.value }],
        })),
      ],
      padding: "12px 16px 12px 16px",
    },
  });

  /** Model list as buttons (current one marked); the text command /model still takes any id. */
  const modelPickerCard = (ctx: ExtensionContext | null) => {
    const current = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    const all = ctx ? availableModels(ctx) : [];
    const shown = all.slice(0, 18);
    const buttons: CardButton[] = shown.map((m) => ({
      text: m === current ? `✅ ${m}` : m,
      type: m === current ? "primary" : "default",
      value: { action: "pick_model", model: m },
    }));
    const line = `当前 \`${current || "unknown"}\` · thinking ${pi.getThinkingLevel()}${all.length > shown.length ? `\n另有 ${all.length - shown.length} 个，用 /model <id> 切换` : ""}`;
    return buttonCard("🧠 模型", line, buttons);
  };

  const queueCard = (n: number) =>
    buttonCard("📋 队列", n ? `排队中：${n} 条` : "队列为空。", n ? [{ text: "🗑 清空", type: "danger", value: { action: "clear_queue" } }] : []);

  // ── commands from Feishu ─────────────────────────────────────────────────
  const handleCommand = async (name: string, args: string, message: InboundMessage, replyTo: string, ctx: ExtensionContext | null) => {
    const t = rt!.transport!;
    const chatId = message.chatId;
    const send = (md: string) => t.sendMarkdown(chatId, md, replyTo).catch(() => {});
    const started = Date.now();
    try {
      switch (name) {
        case "help":
          return await send(renderHelp(rt!.state.owner === message.senderId));
        case "ping":
          return await send(`🏓 pong · 往返 ${Date.now() - started}ms`);
        case "bind": {
          const code = rt!.state.bindingCode;
          if (!code || args.trim() !== code || (rt!.state.bindingCodeExpiresAt ?? 0) < Date.now()) {
            return await send("❌ 绑定码无效或已过期。请在终端运行 /feishu reset 再 /feishu 获取新的绑定码。");
          }
          rt!.state.owner = message.senderId;
          rt!.state.bindingCode = null;
          rt!.state.bindingCodeExpiresAt = null;
          saveState();
          notify(rt!.pendingCommandCtx, `飞书 Owner 已绑定: ${message.senderId}`, "info");
          return await send("✅ 绑定成功，现在可以直接发消息给 pi 了。");
        }
        case "status":
          return await send(renderStatus(ctx));
        case "stop": {
          if (ctx && !ctx.isIdle()) {
            ctx.abort();
            return await send("⏹ 正在停止当前运行…");
          }
          return await send("当前没有正在运行的任务。");
        }
        case "compact": {
          if (!ctx) return await send("当前模式不支持。");
          if (!ctx.isIdle()) return await send("⏳ 当前有任务在运行，请先 /stop 再压缩。");
          const before = ctx.getContextUsage()?.tokens ?? null;
          await send(`🧠 正在压缩上下文${before ? `（当前 ${fmtTokens(before)} tok）` : ""}…`);
          ctx.compact({
            customInstructions: args || undefined,
            onComplete: (result) => {
              const after = result.estimatedTokensAfter;
              void t.sendMarkdown(chatId, `✅ **压缩完成** ${fmtTokens(result.tokensBefore)} → ${after != null ? fmtTokens(after) : "?"} tok${result.summary ? `\n\n摘要 ${result.summary.length} 字，已写入会话。` : ""}`, replyTo).catch(() => {});
            },
            onError: (error) => {
              void t.sendMarkdown(chatId, `⚠️ 压缩失败：${error.message}`, replyTo).catch(() => {});
            },
          });
          return;
        }
        case "queue": {
          const n = rt!.router.queuedCount(chatId);
          return await send(n ? `排队中：${n} 条` : "队列为空。");
        }
        case "clear":
          return await send(`已清空 ${rt!.router.clearQueue(chatId).length} 条排队消息。`);
        case "model": {
          if (!ctx) return await send("当前模式不支持。");
          const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
          if (!args) {
            const all = availableModels(ctx);
            const lines = all.slice(0, 30).map((m) => `${m === current ? "✅" : "•"} \`${m}\``);
            return await send([`**当前模型** \`${current}\` · thinking ${pi.getThinkingLevel()}`, "", ...lines, all.length > 30 ? `…另有 ${all.length - 30} 个` : "", "", "切换：/model provider/model 或 /model <模型id>"].join("\n"));
          }
          const match = resolveModel(ctx, args);
          if (!match) return await send(`找不到模型 ${args}。用 /model 查看列表。`);
          const ok = await pi.setModel(match as Parameters<typeof pi.setModel>[0]);
          return await send(ok ? `🔁 模型已切换为 \`${match.provider}/${match.id}\`（记录在本会话里，终端和 daemon 都生效）` : `❌ \`${match.provider}/${match.id}\` 未配置凭证。`);
        }
        default:
          return await send(`未知命令 /${name}，试试 /help`);
      }
    } catch (error) {
      const e = classifyError(error);
      await send(`⚠️ 命令执行失败: ${e.message}`);
    }
  };

  const renderStatus = (ctx: ExtensionContext | null) => {
    if (!rt?.transport) return "📱 飞书未连接。在终端执行 /feishu 接入。";
    const t = rt.transport;
    const run = rt.router.activeRun;
    const lines = [
      "**📱 pi-feishu-handoff 状态**",
      `- 连接: ${t.state} (${rt.cfg.domain})`,
      `- 持有者: ${rt!.role === "tui" ? "终端 pi" : "后台 pi"} · pid ${process.pid}`,
      `- 模型: \`${ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown"}\` · thinking ${pi.getThinkingLevel()}`,
      `- 运行: ${run ? `${run.origin === "feishu" ? "飞书发起" : "终端发起"} · 第 ${run.turns} 轮 · 已 ${formatDuration(Date.now() - run.startedAt)}` : ctx?.isIdle() === false ? "忙碌" : "空闲"}`,
      `- 队列: ${rt!.router.queuedCount()} 条`,
      `- 会话: ${ctx?.sessionManager.getSessionName() ?? ctx?.sessionManager.getSessionId().slice(0, 8) ?? "unknown"}`,
      `- 目录: \`${ctx?.cwd ?? rt!.cwd}\``,
    ];
    return lines.join("\n");
  };

  // ── pi event wiring ──────────────────────────────────────────────────────
  const active = (): Run | null => rt?.router.activeRun ?? null;
  const updateModel = (ctx: ExtensionContext, run: Run) => {
    if (ctx.model) run.model = `${ctx.model.provider}/${ctx.model.id}`;
  };

  pi.on("before_agent_start", async (event, ctx) => {
    if (!rt) return;
    // Run identity: a custom message means another extension (e.g. pi-mesh) started this run on an agent's behalf.
    rt.lastAgent = event.messageType === "custom" ? agentNameOf(event.message) : null;
    if (event.messageType !== "user" || !rt.router.hasPendingFeishu()) return;
    const parts: string[] = [];
    if (rt.cfg.language.toLowerCase().startsWith("zh")) {
      parts.push("用户正在通过飞书（手机端）与你对话。请始终用简体中文思考和回复。");
    } else if (rt.cfg.language) {
      parts.push(`The user is talking to you through Feishu on a phone. Always think and reply in ${rt.cfg.language}.`);
    }
    if (rt.cfg.mobileStyle) {
      parts.push("回复要适合手机阅读：先给结论，短段落和列表，代码只贴关键片段，避免大段原文。");
    }
    if (!parts.length) return;
    return { systemPrompt: `${event.systemPrompt}\n\n<feishu-mobile>\n${parts.join("\n")}\n</feishu-mobile>` };
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!rt) return;
    const agent = rt.lastAgent;
    if (agent && !rt.router.hasPendingFeishu() && !rt.cfg.mirrorAgentRuns) {
      // Agent-to-agent traffic stays off Feishu unless the user opted in to watch it.
      setStatus(ctx, `🤖 ${agent} 的请求 · 不镜像到飞书`);
      return;
    }
    const run = rt.router.beginRun(ctx, (chatId, origin) => footerFor(ctx, chatId, origin));
    if (agent) run.agentFrom = agent;
    updateModel(ctx, run);
    run.stream.setPhase("starting", { model: run.model });
    setStatus(ctx, run.origin === "feishu" ? "📱 飞书任务进行中" : "📱 终端任务 · 镜像到飞书");
  });

  pi.on("turn_start", async (_event, _ctx) => {
    const run = active();
    if (!run) return;
    run.turns++;
    run.stream.setPhase("thinking", { turns: run.turns });
  });

  pi.on("message_update", async (event, ctx) => {
    const run = active();
    if (!run || event.message.role !== "assistant") return;
    const content = event.message.content;
    const text = typeof content === "string" ? content : content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("");
    const thinking = typeof content === "string" ? "" : content.filter((c): c is { type: "thinking"; thinking: string } => c.type === "thinking").map((c) => c.thinking).join("");
    if (text) run.answer = text;
    if (thinking) run.thinking = thinking;
    if (text) run.stream.setPhase("streaming");
    run.stream.setAnswer(run.answer);
    if (thinking) run.stream.setThinking(run.thinking);
    updateModel(ctx, run);
    if (event.message.usage) accumulateUsage(run, event.message.usage);
  });

  pi.on("tool_execution_start", async (event) => {
    const run = active();
    if (!run) return;
    run.tools.set(event.toolCallId, { name: event.toolName, summary: summarizeTool(event.toolName, event.args), status: "running", startedAt: Date.now() });
    run.stream.setPhase("tool");
    run.stream.setTools(toolList(run));
  });

  pi.on("tool_execution_end", async (event) => {
    const run = active();
    if (!run) return;
    const entry = run.tools.get(event.toolCallId);
    if (entry) {
      entry.status = event.isError ? "error" : "done";
      entry.durationMs = event.durationMs ?? Date.now() - entry.startedAt;
    }
    run.stream.setTools(toolList(run));
    run.stream.setPhase("thinking");
  });

  pi.on("agent_end", async (event) => {
    const run = active();
    if (!run) return;
    const last = event.messages[event.messages.length - 1];
    if (last?.role === "assistant" && last.stopReason === "error") {
      run.errorMessage = last.errorMessage ?? "模型返回错误";
    }
    if (run.agentFrom && run.answer) {
      run.answer = `[🤖 来自 ${run.agentFrom} → 本节点]\n\n${run.answer}`;
      run.stream.setAnswer(run.answer);
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!rt) return;
    const run = active();
    if (run) {
      const phase: RunPhase = event.aborted ? "aborted" : run.errorMessage ? "error" : "done";
      run.stream.setPhase(phase, { model: run.model, tokens: run.usage, turns: run.turns });
      // finalize() never throws; do not block pi's settle path on network I/O.
      void rt.router.finishRun(run, phase, run.errorMessage).then(async () => {
        const key = run.replyToMessageId;
        const id = key ? rt?.reactionByMessage.get(key) : undefined;
        if (id && key && rt) {
          rt.reactionByMessage.delete(key);
          await rt.transport?.removeReaction(key, id).catch(() => {});
        }
      });
    }
    rt.lastAgent = null;
    setStatus(ctx, rt.transport ? "📱 飞书已连接" : undefined);
    // Hand the next queued Feishu prompt to pi (exactly one; see RunRouter.drainQueued).
    if (rt.transport) rt.router.drainQueued(ctx, handOff(ctx));
  });

  // ── terminal commands ────────────────────────────────────────────────────
  /** Merge a few keys into `feishuHandoff` of the project's .pi/settings.json (other keys and files untouched). */
  const setProjectFeishuSetting = (cwd: string, patch: Record<string, unknown>): string | null => {
    const file = join(cwd, ".pi", "settings.json");
    try {
      let data: Record<string, unknown> = {};
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
      }
      const section = data.feishuHandoff && typeof data.feishuHandoff === "object" ? { ...(data.feishuHandoff as Record<string, unknown>) } : {};
      Object.assign(section, patch);
      data.feishuHandoff = section;
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o644 });
      return file;
    } catch (error) {
      dbg("setProjectAutoStart failed:", (error as Error).message);
      return null;
    }
  };

  /** Remember that *this session* is on Feishu, with the app it is connected to. False: no session file to key by. */
  const rememberBinding = (ctx: ExtensionContext): boolean => setBinding(ctx.sessionManager.getSessionFile(), rt?.cfg.app ?? null);

  const connectFromTerminal = async (ctx: ExtensionContext, appName?: string): Promise<void> => {
    // `/feishu <app>`: that app becomes this directory's default, so a later `/feishu` here needs no name.
    if (appName && !listApps().includes(appName)) {
      const known = listApps();
      ctx.ui.notify(`📱 没有名为「${appName}」的飞书应用。${known.length ? `已有的：${known.join(", ")}。` : ""}在 ${APPS_DIR}/<名字>.json 新建（{"appId":"cli_xxx","appSecret":"xxx"}，权限 0600）。`, "error");
      return;
    }
    if (appName) setProjectFeishuSetting(ctx.cwd, { app: appName });
    if (rt?.transport?.state === "connected" && !appName) {
      ctx.ui.notify(`📱 飞书已经连接 (${rt.role})`, "info");
      return;
    }
    // `/feishu <app>` while already connected: same app = nothing to do; another app = switch.
    if (rt?.transport?.state === "connected" && appName) {
      if (rt.cfg.app === appName) {
        setStatus(ctx, "📱 飞书已连接");
        rememberBinding(ctx);
        ctx.ui.notify(`📱 飞书已经连接（应用「${appName}」）`, "info");
        return;
      }
      await disconnect(`切换到应用「${appName}」`);
    }
    setStatus(ctx, "飞书连接中…");
    try {
      const result = await connect(ctx, appName ?? undefined);
      if (result.startsWith("busy:")) {
        // The refusal goes into the status bar too: a host (pi-web) shows that text where the
        // person clicked, not only in a terminal notification they may never see.
        const who = result.slice(6);
        setStatus(ctx, `飞书被占用：${who}`);
        ctx.ui.notify(`📱 这个飞书机器人已被另一个 pi 使用：${who}。同一个机器人同一时刻只允许一个 pi 连接——关掉它，或等它退出后再 /feishu。`, "warning");
        return;
      }
      const remembered = rememberBinding(ctx);
      const which = rt!.cfg.app ? `应用「${rt!.cfg.app}」` : "默认应用";
      const again = remembered ? "这条会话再次打开时会自动重连" : "临时会话没有文件可记，不会自动重连";
      const owner = rt!.state.owner;
      if (!owner && rt!.cfg.allowlist.length === 0) {
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        rt!.state.bindingCode = code;
        rt!.state.bindingCodeExpiresAt = Date.now() + 10 * 60 * 1000;
        saveState();
        ctx.ui.notify(`📱 飞书已连接（${which}）；${again}。尚无 Owner：把机器人加为联系人后发一条消息即自动绑定；或发送 /bind ${code}（10 分钟内有效）。`, "info");
      } else {
        ctx.ui.notify(`📱 飞书已连接（${which}，${rt!.role}）；${again}。会话: ${ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId().slice(0, 8)}`, "info");
      }
    } catch (error) {
      setStatus(ctx, undefined);
      ctx.ui.notify((error as Error).message, "error");
    }
  };

  pi.registerCommand("feishu", {
    description: "飞书：/feishu 把这条会话接入飞书 · /feishu <应用名> 用指定应用并设为目录默认 · /feishu off 断开",
    getArgumentCompletions: (prefix: string) => [...["off", "status", "send", "reset"], ...listApps()].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s })),
    handler: async (args, ctx) => {
      const [sub, ...rest] = args.trim() ? args.trim().split(/\s+/) : [];
      switch (sub) {
        case undefined:
        case "start":
          return await connectFromTerminal(ctx);
        case "off":
        case "stop": {
          await disconnect("手动断开");
          const forgotten = removeBinding(ctx.sessionManager.getSessionFile());
          ctx.ui.notify(`📱 飞书已断开${forgotten ? "，这条会话不再自动重连" : ""}。`, "info");
          return;
        }
        case "status": {
          if (!rt?.transport) {
            ctx.ui.notify("📱 飞书未连接。用 /feishu 接入。", "info");
            return;
          }
          const holder = readLock(rt.cfg.appId);
          ctx.ui.notify(
            [
              `连接: ${rt.transport.state} (${rt.cfg.domain}) · ${rt.cfg.app ? `应用「${rt.cfg.app}」` : "默认应用"} · appId ${maskSecret(rt.cfg.appId)}`,
              `持有者: ${holder ? describeHolder(holder) : "无"}`,
              `Owner: ${rt.state.owner ?? "未绑定"} · 镜像聊天: ${rt.router.boundChatId || "未设置"}`,
              `模型: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown"} · 运行: ${rt.router.activeRun ? rt.router.activeRun.origin : "空闲"} · 队列: ${rt.router.queuedCount(rt.router.boundChatId)}`,
            ].join("\n"),
            "info",
          );
          return;
        }
        case "send": {
          if (!rt?.transport) {
            ctx.ui.notify("📱 飞书未连接。", "warning");
            return;
          }
          const chatId = rest[0] && rest[0].startsWith("oc_") ? rest.shift()! : rt.router.boundChatId;
          if (!chatId) {
            ctx.ui.notify("📱 没有可用的聊天：先在飞书给机器人发一条消息。", "warning");
            return;
          }
          await rt.transport.sendMarkdown(chatId, rest.join(" ") || " ping");
          ctx.ui.notify(`📱 已发送到 ${chatId}`, "info");
          return;
        }
        case "reset":
          if (rt) {
            rt.state.owner = null;
            rt.state.bindingCode = null;
            saveState();
          }
          ctx.ui.notify("📱 已清除 Owner 绑定。下一位发消息的人（或 /bind）将成为 Owner。", "info");
          return;
        default:
          // Anything else is read as an app name: `/feishu alpha` connects with that bot and makes it this directory's default.
          // An unknown name gets the list of the ones that exist, from connectFromTerminal.
          return await connectFromTerminal(ctx, sub);
      }
    },
  });

  // ── LLM tools: let the model push to Feishu proactively ──────────────────
  const targetChat = (chatId?: string) => chatId || rt?.router.boundChatId || rt?.state.mirrorChatId || "";
  pi.registerTool({
    name: "feishu_send",
    label: "Feishu: send message",
    description: "Send a markdown message to the user's Feishu chat (the bot chat bound to this pi session). Use for results the user should see on their phone.",
    parameters: Type.Object({ markdown: Type.String({ description: "Markdown text" }), chat_id: Type.Optional(Type.String({ description: "Optional chat id; defaults to the bound chat" })) }),
    async execute(_id, params) {
      const chatId = targetChat(params.chat_id);
      const details: { messageId?: string } = {};
      if (!rt?.transport || !chatId) return { content: [{ type: "text", text: "错误: 飞书未连接或没有绑定的聊天。" }], details, isError: true };
      details.messageId = await rt.transport.sendMarkdown(chatId, params.markdown);
      return { content: [{ type: "text", text: `已发送 (${details.messageId})` }], details };
    },
  });
  pi.registerTool({
    name: "feishu_send_file",
    label: "Feishu: send file",
    description: "Upload a local file (≤30MB) or image to the user's Feishu chat. Path is relative to cwd unless absolute.",
    parameters: Type.Object({ path: Type.String({ description: "Local file path" }), chat_id: Type.Optional(Type.String()) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const chatId = targetChat(params.chat_id);
      const details: { messageId?: string } = {};
      if (!rt?.transport || !chatId) return { content: [{ type: "text", text: "错误: 飞书未连接或没有绑定的聊天。" }], details, isError: true };
      const path = params.path.startsWith("/") ? params.path : join(ctx.cwd, params.path);
      if (!existsSync(path)) return { content: [{ type: "text", text: `错误: 文件不存在 ${path}` }], details, isError: true };
      const buf = readFileSync(path);
      const isImage = /\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
      details.messageId = isImage ? await rt.transport.sendImage(chatId, await rt.transport.uploadImage(buf)) : await rt.transport.sendFile(chatId, await rt.transport.uploadFile(buf, path.split("/").pop() ?? "file"));
      return { content: [{ type: "text", text: `已发送 ${path} (${details.messageId})` }], details };
    },
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (!rt) return;
    dbg(`session_shutdown reason=${event.reason}`);
    const run = active();
    if (run && event.reason === "quit") void run.stream.finalize("handoff", "pi 已退出，会话结束");
    if (event.reason === "quit") {
      await disconnect("pi 退出");
      return;
    }
    // Session replaced (/new, /resume, /reload): keep state, drop the connection;
    // the new session_start rebinds ctx and reconnects when configured.
    rt.pendingCommandCtx = null;
    dropLiveness();
    rt.stopLock?.();
    rt.stopLock = null;
    rt.lock?.release();
    rt.lock = null;
    await rt.transport?.disconnect();
    rt.transport = null;
  });

  pi.on("session_start", async (event, ctx) => {
    dbg(`session_start reason=${event.reason} mode=${ctx.mode} daemon=${process.env[DAEMON_ENV] ?? "0"}`);
    if (process.env[DAEMON_ENV] === "1") setStatus(ctx, "📱 飞书 daemon");
    if (rt) {
      rt.pendingCommandCtx = ctx;
      // Holding the lock while switching sessions (/resume, /new): the lock now names the new session.
      if (rt.transport) recordSession(ctx);
    }
    const cfg = loadConfig({ cwd: ctx.cwd, flags: { appId: pi.getFlag("feishu-handoff-app-id") as string } });
    // A headless pi (PI_FEISHU_HANDOFF_DAEMON=1) always connects; otherwise only a session that
    // was bound to Feishu does — the binding is the session's, never the directory's.
    const binding = bindingFor(ctx.sessionManager.getSessionFile());
    const wantAuto = process.env[DAEMON_ENV] === "1" || binding !== null;
    dbg(`wantAuto=${wantAuto} boundApp=${binding?.app ?? "-"} transport=${rt?.transport?.state ?? "none"}`);
    if (!wantAuto || rt?.transport) return;
    try {
      const outcome = await connect(ctx, binding ? binding.app : undefined);
      if (outcome.startsWith("busy")) {
        dbg(`auto-connect busy role=${rt?.role ?? "rpc"} holder=${outcome.slice(6, 80)}`);
        setStatus(ctx, `飞书被占用：${outcome.slice(6)}`);
        notify(ctx, `飞书机器人已被另一个 pi 使用（${outcome.slice(6, 60)}），本进程不连接`, "warning");
        return;
      }
      dbg(`auto-connect ok role=${rt?.role}`);
      if (event.reason === "new" || event.reason === "resume") void announceSession(ctx, event.reason).catch(() => {});
    } catch (error) {
      dbg("connect failed:", (error as Error).message);
      notify(ctx, (error as Error).message, "error");
    }
  });

  const announceSession = async (ctx: ExtensionContext, reason: string) => {
    if (!rt?.transport || !rt.router.boundChatId) return;
    const name = ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId().slice(0, 8);
    await rt.transport.sendMarkdown(rt.router.boundChatId, reason === "new" ? `🆕 **新会话** ${name}\n📁 \`${ctx.cwd}\`` : `↪️ **已切换会话** ${name}\n📁 \`${ctx.cwd}\``).catch(() => {});
  };
}

// ── helpers ────────────────────────────────────────────────────────────────
type ModelLike = { provider: string; id: string };
function catalog(ctx: ExtensionContext): ModelLike[] {
  const scoped = (ctx as unknown as { scopedModels?: Array<{ model: ModelLike }> }).scopedModels ?? [];
  if (scoped.length > 0) return scoped.map((s) => s.model);
  const reg = ctx.modelRegistry as unknown as { getAvailable?: () => ModelLike[]; getAll?: () => ModelLike[] };
  return (reg.getAvailable?.() ?? reg.getAll?.() ?? []).filter((m) => !!m?.provider && !!m?.id);
}
function availableModels(ctx: ExtensionContext): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of catalog(ctx)) {
    const key = `${m.provider}/${m.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
  return out.sort((a, b) => (a === current ? -1 : b === current ? 1 : a.localeCompare(b)));
}
/** Accept `provider/id`, bare `id`, or a prefix of either. */
function resolveModel(ctx: ExtensionContext, query: string): ModelLike | null {
  const q = query.trim().replace(/^\//, "");
  const all = catalog(ctx);
  if (!all.length) {
    const [provider, ...rest] = q.split("/");
    return (ctx.modelRegistry.find(provider, rest.join("/")) as ModelLike | undefined) ?? null;
  }
  const exact = all.find((m) => `${m.provider}/${m.id}` === q || m.id === q);
  if (exact) return exact;
  const prefix = all.filter((m) => m.id.startsWith(q) || `${m.provider}/${m.id}`.startsWith(q) || m.id.includes(q));
  return prefix[0] ?? null;
}

function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "?";
  if (n < 1000) return `${n}`;
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}
function progressBar(percent: number, width = 10): string {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function accumulateUsage(run: Run, usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number }) {
  // message_update fires per delta with cumulative usage for that message; take maxima.
  run.usage.input = Math.max(run.usage.input, usage.input ?? 0);
  run.usage.output = Math.max(run.usage.output, usage.output ?? 0);
  run.usage.cacheRead = Math.max(run.usage.cacheRead, usage.cacheRead ?? 0);
  run.usage.cacheWrite = Math.max(run.usage.cacheWrite, usage.cacheWrite ?? 0);
}

function toolList(run: Run): ToolEntry[] {
  return [...run.tools.values()].map(({ name, summary, status, durationMs }) => ({ name, summary, status, durationMs }));
}

function summarizeTool(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v) ?? "");
  switch (name) {
    case "bash":
      return s(a.command).split("\n")[0].slice(0, 60);
    case "read":
    case "edit":
    case "write":
      return s(a.path).split("/").slice(-2).join("/");
    case "grep":
    case "find":
      return s(a.pattern ?? a.path).slice(0, 60);
    default:
      return s(a.description ?? a.action ?? a.query ?? "").slice(0, 60);
  }
}

function sniffImageMime(buf: Buffer): string {
  if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf.length >= 12 && buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (buf.length >= 6 && /^GIF8/.test(buf.subarray(0, 4).toString())) return "image/gif";
  return "image/jpeg";
}

function cleanupMedia() {
  try {
    if (!existsSync(MEDIA_DIR)) return;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const f of readdirSync(MEDIA_DIR)) {
      const p = join(MEDIA_DIR, f);
      if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
    }
  } catch {
    /* best effort */
  }
}

// Re-export a few symbols so the module surface is stable for tests.
export { FeishuError };

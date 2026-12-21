/**
 * RunRouter: binds each pi run to the chat that caused it.
 *
 * The old pi-feishu guessed the "active chat" from the last insert in a Map,
 * which cross-delivered replies whenever two chats or a terminal turn raced.
 * Here every run is created *before* `sendUserMessage()` with an explicit
 * `origin`, and all outbound events look up that run. Terminal-originated runs
 * are mirrored (read-only) to the bound chat so you can walk away from the desk
 * and still get the answer on your phone.
 *
 * Queueing UX: the moment a Feishu message arrives while pi is busy, a
 * "⏳ 排队中" card appears in the chat (same card later becomes the reply), so
 * the user always has a visible handle on their request.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FooterData, RunPhase, ToolEntry } from "./render.js";
import { createStreamSession, type StreamSessionOptions, type StreamSession } from "./stream.js";
import type { LarkTransport } from "./transport.js";

export type Origin = "feishu" | "terminal";

export interface ImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
}

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Run {
  id: number;
  origin: Origin;
  chatId: string;
  replyToMessageId?: string;
  stream: StreamSession;
  startedAt: number;
  turns: number;
  tools: Map<string, ToolEntry & { startedAt: number }>;
  usage: UsageTotals;
  model?: string;
  answer: string;
  thinking: string;
  errorMessage?: string;
  /** Set when the user pressed stop on the card. */
  stopRequested: boolean;
}

export interface QueueEntry {
  chatId: string;
  text: string;
  images: ImageAttachment[];
  replyTo?: string;
  /** Card created at enqueue time; reused as the reply card when the run starts. */
  run: Run;
  enqueuedAt: number;
}

export interface RouterDeps {
  transport: LarkTransport;
  streamOptions: Omit<StreamSessionOptions, "chatId" | "replyToMessageId" | "footer">;
}

export interface RouterHooks {
  /** Terminal-originated run is about to be mirrored; return false to skip. */
  onTerminalRun?: (run: Run) => boolean;
  onRunFinished?: (run: Run, phase: RunPhase) => void;
}

export class RunRouter {
  private active: Run | null = null;
  private nextId = 1;
  private queue: QueueEntry[] = [];
  private pending: { chatId: string; replyTo?: string; run?: Run } | null = null;
  private draining = false;
  /** Chat that receives mirrored terminal runs. */
  boundChatId = "";
  private stopButtonValue: Record<string, unknown> = { action: "stop" };
  constructor(private deps: RouterDeps, private hooks: RouterHooks = {}) {}

  get activeRun(): Run | null {
    return this.active;
  }

  // ── run construction ─────────────────────────────────────────────────────
  private makeRun(origin: Origin, chatId: string, replyTo: string | undefined, footer: FooterData, phase: RunPhase = "starting"): Run {
    const stream = createStreamSession(this.deps.transport, {
      ...this.deps.streamOptions,
      chatId,
      replyToMessageId: replyTo,
      footer,
      stopButton: { value: this.stopButtonValue },
    });
    stream.setPhase(phase, phase === "queued" ? {} : undefined);
    return {
      id: this.nextId++,
      origin,
      chatId,
      replyToMessageId: replyTo,
      stream,
      startedAt: Date.now(),
      turns: 0,
      tools: new Map(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      answer: "",
      thinking: "",
      stopRequested: false,
    };
  }

  /**
   * A Feishu prompt is being handed to pi right now (caller invokes
   * `pi.sendUserMessage()` immediately after). Reuses `entry.run` when the
   * message had been queued, so the queued card becomes the reply card.
   */
  expectFeishuRun(entry: { chatId: string; replyTo?: string; run?: Run }): void {
    this.pending = { chatId: entry.chatId, replyTo: entry.replyTo, run: entry.run };
  }

  /** Called on `agent_start`. */
  beginRun(ctx: ExtensionContext, footerFor: (chatId: string, origin: Origin) => FooterData): Run {
    const pending = this.pending;
    this.pending = null;

    if (pending?.run) {
      pending.run.stream.setPhase("starting");
      this.active = pending.run;
      return pending.run;
    }
    if (pending) {
      const run = this.makeRun("feishu", pending.chatId, pending.replyTo, footerFor(pending.chatId, "feishu"));
      this.active = run;
      return run;
    }
    // Terminal-originated: mirror to the bound chat if allowed.
    const chatId = this.boundChatId;
    const run = this.makeRun("terminal", chatId, undefined, footerFor(chatId, "terminal"));
    if (!chatId || this.hooks.onTerminalRun?.(run) === false) {
      run.stream = noopStream();
    }
    this.active = run;
    return run;
  }

  finishRun(run: Run, phase: RunPhase, errorMessage?: string): Promise<void> {
    const p = run.stream.finalize(phase, errorMessage);
    if (this.active === run) this.active = null;
    this.hooks.onRunFinished?.(run, phase);
    return p;
  }

  // ── queue ────────────────────────────────────────────────────────────────
  /**
   * Queue a prompt and immediately show a "排队中" card in the chat.
   * Returns the run (with its card) so the caller can hand it to pi when idle.
   */
  enqueueWithCard(entry: { chatId: string; text: string; images: ImageAttachment[]; replyTo?: string }, footer: FooterData): Run {
    const run = this.makeRun("feishu", entry.chatId, entry.replyTo, footer, "queued");
    const queued: QueueEntry = { ...entry, run, enqueuedAt: Date.now() };
    this.queue.push(queued);
    const position = this.queue.length;
    run.stream.setPhase("queued", { turns: undefined });
    // Position text is rendered from the status strip; encode it via toolsCount slot-free field.
    run.stream.setQueuePosition(position);
    return run;
  }

  /** Remove a queued entry (returns it) so the caller can dispatch it. */
  takeNext(): QueueEntry | null {
    return this.queue.shift() ?? null;
  }

  peekNext(): QueueEntry | null {
    return this.queue[0] ?? null;
  }

  queuedCount(chatId?: string): number {
    return chatId ? this.queue.filter((q) => q.chatId === chatId).length : this.queue.length;
  }

  clearQueue(chatId?: string): QueueEntry[] {
    const removed = this.queue.filter((q) => !chatId || q.chatId === chatId);
    this.queue = this.queue.filter((q) => removed.indexOf(q) === -1);
    for (const q of removed) void q.run.stream.finalize("aborted", "已从队列移除");
    return removed;
  }

  /** Re-number queued cards after a change. */
  renumber(): void {
    this.queue.forEach((q, i) => q.run.stream.setQueuePosition(i + 1));
  }

  /**
   * Dispatch queued prompts while pi is idle. `send` must call
   * `pi.sendUserMessage()` synchronously. Returns the number dispatched.
   */
  async drainQueued(ctx: ExtensionContext, send: (entry: QueueEntry) => void): Promise<number> {
    if (this.draining) return 0;
    this.draining = true;
    let dispatched = 0;
    try {
      while (ctx.isIdle()) {
        const entry = this.takeNext();
        if (!entry) break;
        this.expectFeishuRun(entry);
        send(entry);
        dispatched++;
        this.renumber();
        // agent_start is emitted asynchronously; wait for pi to register the run.
        for (let i = 0; i < 50 && ctx.isIdle(); i++) await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      this.draining = false;
    }
    return dispatched;
  }
}

function noopStream(): StreamSession {
  const p = Promise.resolve();
  return {
    mode: "text",
    messageIds: [],
    ready: p,
    setPhase() {},
    setAnswer() {},
    setThinking() {},
    setTools() {},
    setQueuePosition() {},
    flush: () => p,
    finalize: () => p,
  };
}

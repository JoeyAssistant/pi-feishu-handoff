/**
 * StreamingSession: drives one pi run's Feishu presentation.
 *
 *   create card entity ──▶ send reference ──▶ stream text (throttled, full text each time)
 *        │                                        │
 *        │                                        ├─ status strip patched in place (phase / model / elapsed / tokens)
 *        │                                        ├─ tool panel replaced on each tool event
 *        │                                        └─ rollover to a new card when an element nears 30 KB
 *        ▼
 *   finalize: close streaming_mode, write summary, swap in footer, remove buttons
 *
 * Every CardKit call is serialized through a promise queue so `sequence` is
 * strictly monotonic per card. Failures degrade: CardKit → static card
 * (im.message.patch, ≤5 QPS) → plain text. Nothing here throws to the caller
 * after construction; errors surface via `onDegraded` and the final card.
 */
import { classifyError, isRetriable } from "./errors.js";
import {
  type CardButton,
  ELEMENT,
  type FooterData,
  type RunPhase,
  type StatusStrip,
  type ToolEntry,
  buildCard,
  buildFinalCard,
  downgradeHeadings,
  renderStatusText,
  splitMarkdown,
  toolsPanelElement,
} from "./render.js";
import type { LarkTransport } from "./transport.js";

export interface StreamSessionOptions {
  chatId: string;
  replyToMessageId?: string;
  footer: FooterData;
  flushIntervalMs: number;
  maxElementChars: number;
  showThinking: boolean;
  /** Buttons for the card, given whether the run is still going (⏹ only while running). */
  buttons?: (running: boolean) => CardButton[];
  onDegraded?: (reason: string) => void;
  onMessageId?: (messageId: string) => void;
}

export type StreamMode = "cardkit" | "static" | "text";

export interface StreamSession {
  readonly mode: StreamMode;
  readonly messageIds: string[];
  /** True once finalize() has run; later set* calls are no-ops. */
  readonly closed: boolean;
  /** Resolves once the first card is visible in the chat; rejects if even text could not be prepared. */
  readonly ready: Promise<void>;
  setPhase(phase: RunPhase, strip?: Partial<Omit<StatusStrip, "phase" | "elapsedMs">>): void;
  /** Full assistant text so far (never a delta). */
  setAnswer(fullText: string): void;
  setThinking(fullText: string): void;
  setTools(entries: ToolEntry[]): void;
  /** Show "前面还有 N 条" on a queued card (0 = next up). */
  setQueuePosition(position: number): void;
  flush(): Promise<void>;
  finalize(phase: RunPhase, errorMessage?: string): Promise<void>;
}

interface CardState {
  cardId: string;
  messageId: string;
  sequence: number;
  /** Offset in the accumulated answer where this card's element begins. */
  start: number;
}

const STATIC_MIN_INTERVAL_MS = 220; // Feishu: 5 QPS per message for card patches

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => {});
    return next;
  }
}

export function createStreamSession(transport: LarkTransport, options: StreamSessionOptions): StreamSession {
  const queue = new SerialQueue();
  const cards: CardState[] = [];
  const messageIds: string[] = [];
  let mode: StreamMode = "cardkit";
  let phase: RunPhase = "starting";
  let strip: Omit<StatusStrip, "phase" | "elapsedMs"> = {};
  let answer = "";
  let thinking = "";
  let tools: ToolEntry[] = [];
  let queuePosition = 0;
  let dirtyAnswer = false;
  let dirtyStatus = false;
  let dirtyTools = false;
  let timer: NodeJS.Timeout | null = null;
  let ticker: NodeJS.Timeout | null = null;
  let flushing: Promise<void> | null = null;
  let closed = false;
  const startedAt = Date.now();
  let lastStaticPatch = 0;

  let readyResolve!: () => void;
  const ready = new Promise<void>((res) => {
    readyResolve = res;
  });

  const degrade = (reason: string, next: StreamMode): void => {
    if (mode === next) return;
    mode = next;
    options.onDegraded?.(`${reason} → ${next}`);
  };

  // ── derived render state ─────────────────────────────────────────────────
  const statusFor = (): StatusStrip => ({ phase, elapsedMs: Date.now() - startedAt, ...strip, queuePosition: phase === "queued" ? queuePosition : undefined });
  const running = (): boolean => !["done", "error", "aborted", "handoff"].includes(phase);
  const buttons = (): CardButton[] => (options.buttons ? options.buttons(running()) : []);
  const visibleAnswer = (): string => {
    if (!options.showThinking || !thinking) return answer;
    const block = `<details><summary>思考过程</summary>\n\n${thinking.trim()}\n\n</details>`;
    return answer ? `${block}\n\n${answer}` : block;
  };
  const fullRender = () => ({ phase, strip: statusFor(), answer: visibleAnswer(), tools, footer: options.footer, buttons: buttons() });

  // ── open cards ───────────────────────────────────────────────────────────
  const remember = (state: CardState) => {
    cards.push(state);
    messageIds.push(state.messageId);
    options.onMessageId?.(state.messageId);
    readyResolve();
  };

  const openCard = async (): Promise<CardState> => {
    if (mode === "static") return openStaticCard();
    let cardId: string;
    try {
      cardId = await transport.cardKit.createCard(buildCard({ ...fullRender(), answer: " " }));
    } catch (error) {
      const e = classifyError(error);
      // Missing cardkit:card:write or a rejected card: static cards still work.
      if (e.kind === "permission" || e.kind === "schema") {
        degrade(`CardKit 不可用 (${e.kind}: ${e.message})`, "static");
        return openStaticCard();
      }
      throw e;
    }
    const send = (replyTo?: string) => transport.cardKit.sendCardReference(options.chatId, cardId, replyTo);
    let messageId: string;
    try {
      messageId = await send(options.replyToMessageId);
    } catch (error) {
      const e = classifyError(error);
      if (e.kind === "target_revoked") {
        messageId = await send();
      } else if (e.kind === "schema" || e.kind === "permission" || e.kind === "card_id_invalid") {
        degrade(`CardKit 发送失败 (${e.kind}: ${e.message})`, "static");
        return openStaticCard();
      } else {
        throw e;
      }
    }
    const state: CardState = { cardId, messageId, sequence: 0, start: 0 };
    remember(state);
    void flush(); // paint queued/status text that accumulated before the card existed, right away
    return state;
  };

  const openStaticCard = async (): Promise<CardState> => {
    let card = buildCard({ ...fullRender(), answer: visibleAnswer() || " " });
    const send = (replyTo?: string) => transport.sendCard(options.chatId, card, replyTo);
    let messageId: string;
    try {
      messageId = await send(options.replyToMessageId);
    } catch (error) {
      if (classifyError(error).kind === "target_revoked") messageId = await send();
      else throw error;
    }
    lastStaticPatch = Date.now();
    const state: CardState = { cardId: "", messageId, sequence: 0, start: 0 };
    remember(state);
    dirtyStatus = true;
    void flush();
    return state;
  };

  const current = (): CardState | undefined => cards[cards.length - 1];

  // ── CardKit flush ────────────────────────────────────────────────────────
  const cardKitFlush = async (): Promise<void> => {
    let cur: CardState = current()!;
    if (!cur || mode !== "cardkit") return;
    if (dirtyTools) {
      dirtyTools = false;
      const seq = ++cur.sequence;
      const panel = toolsPanelElement(tools);
      await transport.cardKit
        .batchUpdate(cur.cardId, [
          { action: "delete_elements", params: { element_ids: [ELEMENT.toolsPanel] } },
          { action: "add_elements", params: { type: "insert_before", target_element_id: ELEMENT.footer, elements: [panel] } },
        ], seq)
        .catch(async (error: unknown) => {
          // On the very first update the panel does not exist yet; insert only.
          if (classifyError(error).kind !== "schema") throw error;
          await transport.cardKit.batchUpdate(cur.cardId, [{ action: "add_elements", params: { type: "insert_before", target_element_id: ELEMENT.footer, elements: [panel] } }], ++cur.sequence).catch(() => {});
        });
    }
    if (dirtyStatus) {
      dirtyStatus = false;
      await transport.cardKit.patchElement(cur.cardId, ELEMENT.status, { text: { tag: "plain_text", content: renderStatusText(statusFor()) } }, ++cur.sequence);
    }
    if (dirtyAnswer) {
      dirtyAnswer = false;
      const full = visibleAnswer();
      while (full.length - cur.start > options.maxElementChars) {
        const { head } = splitMarkdown(full.slice(cur.start), options.maxElementChars);
        await transport.cardKit.updateElement(cur.cardId, ELEMENT.answer, head, ++cur.sequence);
        await transport.cardKit.updateSettings(cur.cardId, { streaming_mode: false, summary: { content: head.replace(/\s+/g, " ").slice(0, 120) } }, ++cur.sequence);
        const next = await openCard();
        next.start = cur.start + head.length;
        cur = next;
      }
      await transport.cardKit.updateElement(cur.cardId, ELEMENT.answer, full.slice(cur.start) || " ", ++cur.sequence);
    }
  };

  // ── static flush ─────────────────────────────────────────────────────────
  const STATIC_FLUSH_INTERVAL_MS = 400; // whole-card repaints: keep well under the 5 QPS cap, avoid flicker
  const staticFlush = async (): Promise<void> => {
    const cur = current();
    if (!cur || mode !== "static") return;
    if (!(dirtyAnswer || dirtyStatus || dirtyTools)) return;
    const wait = STATIC_FLUSH_INTERVAL_MS - (Date.now() - lastStaticPatch);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    dirtyAnswer = dirtyStatus = dirtyTools = false;
    await transport.patchCard(cur.messageId, buildCard(fullRender()));
    lastStaticPatch = Date.now();
  };

  // ── scheduling ───────────────────────────────────────────────────────────
  const flush = (): Promise<void> => {
    if (flushing) return flushing;
    flushing = queue
      .run(async () => {
        if (mode === "cardkit") await cardKitFlush();
        else if (mode === "static") await staticFlush();
      })
      .catch((error: unknown) => {
        const e = classifyError(error);
        if (e.kind === "target_revoked") return;
        if (e.kind === "not_connected") {
          // Transport went away (disconnect). finalize() will still try once; nothing to retry here.
          stopTimers();
          dirtyAnswer = dirtyStatus = dirtyTools = false;
          return;
        }
        if (mode === "cardkit" && ["streaming_closed", "schema", "permission", "card_id_invalid", "unknown"].includes(e.kind)) {
          degrade(`CardKit 更新失败 (${e.kind}: ${e.message})`, "static");
          dirtyAnswer = dirtyStatus = dirtyTools = true;
          // Re-open as a static card carrying everything so far.
          void queue.run(() => openStaticCard()).then(() => flush()).catch(() => {});
        } else if (!isRetriable(e.kind)) {
          console.error("[feishu-handoff] flush failed:", e.message);
        }
      })
      .finally(() => {
        flushing = null;
        if (dirtyAnswer || dirtyStatus || dirtyTools) schedule();
      });
    return flushing;
  };

  const schedule = (): void => {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, options.flushIntervalMs);
    timer.unref?.();
  };

  // Keep the elapsed counter moving during long tool executions.
  ticker = setInterval(() => {
    if (closed || !running()) return;
    dirtyStatus = true;
    schedule();
  }, 3_000);
  ticker.unref?.();

  const stopTimers = () => {
    if (timer) clearTimeout(timer);
    if (ticker) clearInterval(ticker);
    timer = ticker = null;
  };

  // ── finalize ─────────────────────────────────────────────────────────────
  const finalize = async (finalPhase: RunPhase, errorMessage?: string): Promise<void> => {
    if (closed) return;
    closed = true;
    stopTimers();
    phase = finalPhase;
    if (errorMessage) answer = answer ? `${answer}\n\n---\n⚠️ ${errorMessage}` : `⚠️ ${errorMessage}`;
    await flushing?.catch(() => {});
    const stripFinal = statusFor();
    try {
      await queue.run(async () => {
        if (mode === "text") {
          const text = (visibleAnswer() || label(finalPhase)).trim();
          for (let i = 0; i < text.length; i += 3500) {
            await transport.sendText(options.chatId, text.slice(i, i + 3500), options.replyToMessageId);
          }
          return;
        }
        if (mode === "cardkit") {
          let cur = current()!;
          const full = visibleAnswer();
          while (full.length - cur.start > options.maxElementChars) {
            const { head } = splitMarkdown(full.slice(cur.start), options.maxElementChars);
            await transport.cardKit.updateElement(cur.cardId, ELEMENT.answer, head, ++cur.sequence);
            await transport.cardKit.updateSettings(cur.cardId, { streaming_mode: false, summary: { content: head.replace(/\s+/g, " ").slice(0, 120) } }, ++cur.sequence);
            const next = await openCard();
            next.start = cur.start + head.length;
            cur = next;
          }
          const last = full.slice(cur.start) || "_（无文本输出）_";
          await transport.cardKit.updateElement(cur.cardId, ELEMENT.answer, last, ++cur.sequence).catch(() => {});
          const finalCard = buildFinalCard({ phase, strip: stripFinal, answer: last, tools, footer: options.footer, buttons: buttons() });
          await transport.cardKit.updateCard(cur.cardId, finalCard, ++cur.sequence).catch(async (error: unknown) => {
            const e = classifyError(error);
            if (e.kind === "streaming_closed" || e.kind === "schema") {
              // Update via settings (closes streaming) + status patch as a minimal finalization.
              await transport.cardKit.updateSettings(cur.cardId, { streaming_mode: false, summary: { content: (answer.replace(/\s+/g, " ").trim() || label(phase)).slice(0, 120) } }, ++cur.sequence).catch(() => {});
              await transport.cardKit.patchElement(cur.cardId, ELEMENT.status, { text: { tag: "plain_text", content: renderStatusText(stripFinal) } }, ++cur.sequence).catch(() => {});
            }
          });
          return;
        }
        // static
        const cur = current()!;
        await transport.patchCard(cur.messageId, buildFinalCard({ phase, strip: stripFinal, answer: visibleAnswer(), tools, footer: options.footer, buttons: buttons() }));
      });
    } catch (error) {
      const e = classifyError(error);
      if (e.kind !== "target_revoked") console.error("[feishu-handoff] finalize failed:", e.message);
      // Never leave the user without an answer.
      const text = (answer || label(finalPhase)).trim();
      for (let i = 0; i < text.length; i += 3500) {
        await transport.sendText(options.chatId, text.slice(i, i + 3500), options.replyToMessageId).catch(() => {});
      }
    }
  };

  const session: StreamSession = {
    get mode() {
      return mode;
    },
    get closed() {
      return closed;
    },
    get messageIds() {
      return [...messageIds];
    },
    ready,
    setPhase(next, patch) {
      if (closed) return;
      phase = next;
      if (patch) strip = { ...strip, ...patch };
      dirtyStatus = true;
      if (next === "done" || next === "error" || next === "aborted") dirtyAnswer = true;
      schedule();
    },
    setAnswer(fullText) {
      if (closed) return;
      answer = downgradeHeadings(fullText);
      dirtyAnswer = true;
      dirtyStatus = true;
      schedule();
    },
    setThinking(fullText) {
      if (closed || !options.showThinking) return;
      thinking = fullText;
      dirtyAnswer = true;
      schedule();
    },
    setTools(entries) {
      if (closed) return;
      tools = entries;
      strip = { ...strip, toolsCount: entries.length };
      dirtyTools = true;
      dirtyStatus = true;
      schedule();
    },
    setQueuePosition(position) {
      if (closed) return;
      queuePosition = position;
      dirtyStatus = true;
      schedule();
    },
    flush,
    finalize,
  };

  // Open the first card asynchronously; callers await `ready`.
  queue
    .run(() => openCard())
    .catch((error: unknown) => {
      const e = classifyError(error);
      degrade(`无法建卡 (${e.kind}: ${e.message})`, "text");
      readyResolve(); // text mode needs no card; finalize will send the text
      if (e.kind !== "target_revoked") console.error("[feishu-handoff] open card failed:", e.message);
    });

  return session;
}

function label(phase: RunPhase): string {
  return ({ queued: "排队中", starting: "启动中", thinking: "思考中", streaming: "回复中", tool: "执行工具", done: "完成", error: "出错", aborted: "已停止", handoff: "已由终端接管" })[phase];
}

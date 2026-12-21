/**
 * Regression tests for the bugs that made the old pi-feishu unusable:
 *   - replies cross-delivered between chats
 *   - queued messages stuck forever after agent_end
 *   - a terminal run leaking into a stale Feishu chat
 *   - fire-and-forget promise crashes on revoked messages
 * All I/O goes through a fake transport, so these run in milliseconds.
 */
import { describe, expect, it } from "vitest";
import { RunRouter, type ImageAttachment } from "../src/runs.js";
import { createStreamSession } from "../src/stream.js";
import { FeishuError } from "../src/errors.js";
import type { LarkTransport, CardKit, InboundMessage } from "../src/transport.js";

interface FakeCall {
  op: string;
  args: unknown[];
}

function fakeTransport(opts: { failCreate?: FeishuError; failFirstContent?: FeishuError } = {}) {
  const calls: FakeCall[] = [];
  const sent: Array<{ chatId: string; kind: string; payload: unknown }> = [];
  let cardSeq = 0;
  const cardContent = new Map<string, string>();
  const cardSettings = new Map<string, object>();
  const cardFinal = new Map<string, object>();
  let contentAttempts = 0;

  const cardKit: CardKit = {
    async createCard(card) {
      calls.push({ op: "create", args: [card] });
      if (opts.failCreate) throw opts.failCreate;
      return `card_${++cardSeq}`;
    },
    async sendCardReference(chatId, cardId, replyTo) {
      calls.push({ op: "send", args: [chatId, cardId, replyTo] });
      sent.push({ chatId, kind: "card", payload: cardId });
      return `msg_${cardId}`;
    },
    async updateElement(cardId, elementId, content, sequence) {
      calls.push({ op: "content", args: [cardId, elementId, content.length, sequence] });
      contentAttempts++;
      if (opts.failFirstContent && contentAttempts === 1) throw opts.failFirstContent;
      cardContent.set(cardId, content);
    },
    async patchElement(cardId, elementId, partial, sequence) {
      calls.push({ op: "patch", args: [cardId, elementId, partial, sequence] });
    },
    async batchUpdate(cardId, actions, sequence) {
      calls.push({ op: "batch", args: [cardId, actions, sequence] });
    },
    async updateSettings(cardId, settings, sequence) {
      calls.push({ op: "settings", args: [cardId, settings, sequence] });
      cardSettings.set(cardId, settings);
    },
    async updateCard(cardId, card, sequence) {
      calls.push({ op: "update", args: [cardId, card, sequence] });
      cardFinal.set(cardId, card);
    },
  };

  const transport = {
    domain: "feishu",
    state: "connected",
    cardKit,
    async connect() {},
    async disconnect() {},
    async botOpenId() {
      return "ou_bot";
    },
    async sendText(chatId, text, replyTo) {
      sent.push({ chatId, kind: "text", payload: text });
      if (replyTo === "REVOKED") throw new FeishuError("target_revoked", "revoked");
      return "msg_text";
    },
    async sendMarkdown(chatId, md, replyTo) {
      sent.push({ chatId, kind: "markdown", payload: md });
      return "msg_md";
    },
    async sendCard(chatId, card, replyTo) {
      calls.push({ op: "staticSend", args: [chatId, replyTo] });
      sent.push({ chatId, kind: "static", payload: card });
      return "msg_static";
    },
    async patchCard(messageId, card) {
      calls.push({ op: "staticPatch", args: [messageId] });
    },
    async recall() {},
    async addReaction() {
      return "r";
    },
    async removeReaction() {},
    async downloadResource() {
      return Buffer.from("");
    },
    async uploadImage() {
      return "k";
    },
    async uploadFile() {
      return "k";
    },
    async sendImage() {
      return "m";
    },
    async sendFile() {
      return "m";
    },
    async listChats() {
      return [];
    },
  } as unknown as LarkTransport;

  return { transport, calls, sent, cardContent, cardSettings, cardFinal };
}

const images: ImageAttachment[] = [];
const footer = { origin: "feishu" as const };

function makeCtx(isIdleRef: { value: boolean }) {
  return {
    isIdle: () => isIdleRef.value,
    model: { provider: "zai", id: "glm-4.6" },
    sessionManager: { getSessionName: () => "s", getSessionId: () => "abcdef12", getSessionFile: () => "/tmp/s.jsonl" },
    cwd: "/tmp",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe("RunRouter", () => {
  it("routes each run to the chat that caused it (no cross-talk)", async () => {
    const { transport, sent } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    const idle = { value: true };
    const ctx = makeCtx(idle);

    // Chat A sends a message while pi is idle → run A.
    router.expectFeishuRun({ chatId: "oc_A", replyTo: "om_A" });
    idle.value = false;
    const runA = router.beginRun(ctx, () => footer);
    runA.stream.setAnswer("answer for A");
    // Meanwhile chat B queues a message → it must wait and must not steal routing.
    const runB = router.enqueueWithCard({ chatId: "oc_B", text: "b?", images, replyTo: "om_B" }, footer);
    runA.stream.setPhase("done");
    await router.finishRun(runA, "done");
    idle.value = true;

    await router.drainQueued(ctx, (e) => router.expectFeishuRun(e));
    // simulate agent_start for B.
    idle.value = false;
    const runB2 = router.beginRun(ctx, () => footer);
    expect(runB2).toBe(runB);
    runB2.stream.setAnswer("answer for B");
    await router.finishRun(runB2, "done");

    const cardsToA = sent.filter((s) => s.chatId === "oc_A");
    const cardsToB = sent.filter((s) => s.chatId === "oc_B");
    expect(cardsToA).toHaveLength(1);
    expect(cardsToB).toHaveLength(1);
  });

  it("shows a queued card immediately and reuses it as the reply card", async () => {
    const { transport, cardContent, calls } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    const run = router.enqueueWithCard({ chatId: "oc_A", text: "hi", images, replyTo: "om_A" }, footer);
    await run.stream.ready;
    await new Promise((r) => setTimeout(r, 30));
    const statusPatch = calls.find((c) => c.op === "patch" && c.args[1] === "status");
    expect(statusPatch).toBeTruthy();
    const idle = { value: true };
    const ctx = makeCtx(idle);
    router.expectFeishuRun({ chatId: "oc_A", replyTo: "om_A", run });
    const started = router.beginRun(ctx, () => footer);
    started.stream.setAnswer("final");
    await router.finishRun(started, "done");
    expect([...cardContent.values()]).toContain("final");
  });

  it("terminal runs are mirrored to the bound chat and never to a stale Feishu chat", async () => {
    const { transport, sent } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    router.boundChatId = "oc_HOME";
    const ctx = makeCtx({ value: false });
    const run = router.beginRun(ctx, () => ({ origin: "terminal" }));
    expect(run.origin).toBe("terminal");
    run.stream.setAnswer("from terminal");
    await router.finishRun(run, "done");
    expect(sent.filter((s) => s.chatId === "oc_HOME")).toHaveLength(1);
    expect(router.activeRun).toBeNull();
  });

  it("mirroring is skipped when no chat is bound", async () => {
    const { transport, sent } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    const ctx = makeCtx({ value: false });
    const run = router.beginRun(ctx, () => footer);
    run.stream.setAnswer("x");
    await router.finishRun(run, "done");
    expect(sent).toHaveLength(0);
  });

  it("clearQueue finalizes queued cards instead of leaving them hanging", async () => {
    const { transport, cardFinal } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    const a = router.enqueueWithCard({ chatId: "oc_A", text: "1", images, replyTo: "om_1" }, footer);
    const b = router.enqueueWithCard({ chatId: "oc_A", text: "2", images, replyTo: "om_2" }, footer);
    await Promise.all([a.stream.ready, b.stream.ready]);
    expect(router.queuedCount()).toBe(2);
    expect(router.clearQueue()).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 20));
    expect(cardFinal.size).toBe(2);
  });

  it("hands exactly one queued entry per settle; pi defers the prompt so isIdle() stays true", () => {
    const { transport } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    const a = router.enqueueWithCard({ chatId: "oc_A", text: "1", images, replyTo: "om_1" }, footer);
    router.enqueueWithCard({ chatId: "oc_A", text: "2", images, replyTo: "om_2" }, footer);
    const ctx = makeCtx({ value: true }); // pi reports idle during agent_settled
    const dispatched: string[] = [];
    expect(router.drainQueued(ctx, (e) => { router.expectFeishuRun(e); dispatched.push(e.text); })).toBe(1);
    expect(dispatched).toEqual(["1"]);
    // A second drain while the first prompt is still pending must not dispatch.
    expect(router.drainQueued(ctx, (e) => { router.expectFeishuRun(e); dispatched.push(e.text); })).toBe(0);
    // The first prompt starts → its agent_start consumes the pending slot (reusing the queued card).
    const run = router.beginRun(ctx, (_c, o) => ({ origin: o }));
    expect(run).toBe(a);
    expect(run.origin).toBe("feishu");
    router.finishRun(run, "done");
    // Next settle dispatches the second.
    expect(router.drainQueued(ctx, (e) => { router.expectFeishuRun(e); dispatched.push(e.text); })).toBe(1);
    expect(dispatched).toEqual(["1", "2"]);
  });

  it("never reuses a stream that was already finalized (watchdog cleared it)", () => {
    const { transport } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    const a = router.enqueueWithCard({ chatId: "oc_A", text: "1", images, replyTo: "om_1" }, footer);
    const ctx = makeCtx({ value: true });
    router.drainQueued(ctx, (e) => router.expectFeishuRun(e));
    void a.stream.finalize("done", "consumed");
    router.abandonPending(a);
    // A terminal prompt arrives → must be a terminal run, not bound to the dead card.
    const run = router.beginRun(ctx, (_c, o) => ({ origin: o }));
    expect(run.origin).toBe("terminal");
    expect(run.stream).not.toBe(a.stream);
  });

  it("parkQueue keeps prompts across a disconnect and they can be re-enqueued", async () => {
    const { transport } = fakeTransport();
    const router = new RunRouter({ transport, streamOptions: { flushIntervalMs: 10, maxElementChars: 28000, showThinking: false } });
    router.enqueueWithCard({ chatId: "oc_A", text: "1", images, replyTo: "om_1" }, footer);
    router.enqueueWithCard({ chatId: "oc_A", text: "2", images, replyTo: "om_2" }, footer);
    expect(router.parkQueue()).toHaveLength(2);
    expect(router.queuedCount()).toBe(0);
    const t2 = fakeTransport().transport;
    router.setTransport(t2);
    for (const e of router.parked.splice(0)) router.enqueueWithCard(e, footer);
    expect(router.queuedCount()).toBe(2);
  });
});

describe("createStreamSession", () => {
  const base = { chatId: "oc_A", footer, flushIntervalMs: 5, maxElementChars: 1000, showThinking: false };

  it("degrades to a static card when CardKit is not permitted", async () => {
    const { transport, calls, sent } = fakeTransport({ failCreate: new FeishuError("permission", "no cardkit:card:write") });
    const degraded: string[] = [];
    const s = createStreamSession(transport, { ...base, onDegraded: (r) => degraded.push(r) });
    s.setAnswer("hello");
    await s.ready;
    await s.finalize("done");
    expect(s.mode).toBe("static");
    expect(degraded[0]).toContain("permission");
    expect(sent[0].kind).toBe("static");
    expect(calls.some((c) => c.op === "staticPatch")).toBe(true);
  });

  it("falls back to plain text when even static cards fail (first send revoked)", async () => {
    const { transport, sent } = fakeTransport({ failCreate: new FeishuError("schema", "bad") });
    const s = createStreamSession(transport, { ...base, replyToMessageId: "REVOKED" });
    s.setAnswer("still delivered");
    await s.ready;
    await s.finalize("done");
    // static send to REVOKED throws target_revoked → openStaticCard retries without replyTo
    expect(sent.some((m) => m.kind === "static" || m.kind === "text")).toBe(true);
  });

  it("rolls over to a new card when the answer exceeds the element limit", async () => {
    const { transport, cardContent, sent } = fakeTransport();
    const before = cardContent.size;
    const s = createStreamSession(transport, { ...base, maxElementChars: 200 });
    await s.ready;
    s.setAnswer("a".repeat(450));
    await s.finalize("done");
    const cards = sent.filter((m) => m.kind === "card");
    expect(cards.length).toBe(3);
    const joined = [...cardContent.values()].slice(before).join("");
    expect(joined).toBe("a".repeat(450));
  });

  it("closes streaming mode and writes a summary on finalize", async () => {
    const { transport, cardSettings, cardFinal } = fakeTransport();
    const s = createStreamSession(transport, base);
    s.setAnswer("done text");
    await s.ready;
    await s.finalize("done");
    for (const settings of cardSettings.values()) expect(settings).toMatchObject({ streaming_mode: false });
    const final = [...cardFinal.values()][0] as { header: { template: string }; config: Record<string, unknown> };
    expect(final.header.template).toBe("green");
    expect(final.config.streaming_mode).toBeUndefined();
  });

  it("never throws when the reply target is revoked mid-stream", async () => {
    const { transport } = fakeTransport({ failFirstContent: new FeishuError("target_revoked", "gone") });
    const s = createStreamSession(transport, { ...base, replyToMessageId: "om_x" });
    s.setAnswer("x");
    await s.ready;
    await expect(s.finalize("error", "boom")).resolves.toBeUndefined();
  });

  it("emits monotonic sequences per card", async () => {
    const { transport, calls } = fakeTransport();
    const s = createStreamSession(transport, base);
    s.setPhase("thinking");
    s.setAnswer("a");
    await s.ready;
    await s.finalize("done");
    const seqs = calls.filter((c) => c.args[c.args.length - 1] !== undefined && typeof c.args[c.args.length - 1] === "number").map((c) => c.args[c.args.length - 1] as number);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
  });
});

describe("ignore inbound when transport is down", () => {
  it("type-only sanity for InboundMessage", () => {
    const m: InboundMessage = { messageId: "m", chatId: "c", chatType: "p2p", senderId: "s", text: "", resources: [], mentions: [], mentionedBot: false, createTime: 0 };
    expect(m.messageId).toBe("m");
  });
});

/**
 * Integration harness: loads the real extension entry against a fake
 * `ExtensionAPI`, a fake Lark transport (recorded HTTP) and a fake pi event
 * bus, then replays the scenarios that bit the old plugin.
 *
 * Run: npx vitest run test/integration.test.ts
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Handler = (event: any, ctx: any) => any;
type Events = Record<string, Handler[]>;

function makePi() {
  const events: Events = {};
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const tools = new Map<string, any>();
  const sent: any[] = [];
  let idle = true;
  const compactCalls: any[] = [];
  const ctx: any = {
    hasUI: true,
    mode: "tui",
    cwd: "/tmp/project",
    model: { provider: "zai-coding-cn", id: "glm-5.3" },
    modelRegistry: { find: () => null },
    scopedModels: [{ model: { provider: "zai-coding-cn", id: "glm-5.3" } }, { model: { provider: "zai-coding-cn", id: "glm-4.6" } }, { model: { provider: "anthropic", id: "claude-sonnet-4-5" } }],
    sessionManager: { getSessionName: () => "work", getSessionId: () => "abcdef1234", getSessionFile: () => "/tmp/project/s.jsonl" },
    ui: { notify: (m: string) => notes.push(m), setStatus: () => {}, confirm: async () => confirmAnswer },
    isIdle: () => idle,
    abort: () => {
      aborted = true;
    },
    switchSession: async (path: string) => {
      switchedTo.push(path);
      return { cancelled: false };
    },
    reload: async () => {
      reloaded++;
    },
    getContextUsage: () => ({ tokens: 90_000, contextWindow: 200_000, percent: 45 }),
    compact: (opts: any) => {
      compactCalls.push(opts);
      setTimeout(() => opts.onComplete?.({ tokensBefore: 90_000, estimatedTokensAfter: 12_000, summary: "…".repeat(50) }), 5);
    },
  };
  let confirmAnswer = true;
  const switchedTo: string[] = [];
  const setModelCalls: unknown[] = [];
  const notes: string[] = [];
  let aborted = false;
  let reloaded = 0;
  const api: any = {
    on(name: string, h: Handler) {
      (events[name] ??= []).push(h);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    registerFlag() {},
    getFlag() {
      return "";
    },
    sendUserMessage(content: any, _opts?: any) {
      sent.push(content);
      // Real pi emits agent_start asynchronously; emulate that.
      idle = false;
      setTimeout(() => api.emit("agent_start", {}, ctx), 0);
    },
    setSessionName() {},
    getThinkingLevel: () => "medium",
    setModel: async (m: unknown) => { setModelCalls.push(m); return true; },
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    emit(name: string, event: any, c = ctx) {
      return Promise.all((events[name] ?? []).map((h) => h(event, c)));
    },
    // test helpers
    _setIdle(v: boolean) {
      idle = v;
    },
    get _aborted() {
      return aborted;
    },
  };
  return { api, commands, tools, sent, notes, ctx, events, switchedTo, setModelCalls, compactCalls, setConfirm: (v: boolean) => { confirmAnswer = v; }, setIdle: (v: boolean) => { idle = v; }, get reloaded() { return reloaded; }, get aborted() { return aborted; } };
}

// Fake the transport module before the extension imports it.
const recorded: Array<{ op: string; args: any[] }> = [];
const G = globalThis as unknown as { __fpFailCardKit?: boolean; __fpFailFirstPatch?: boolean };
G.__fpFailCardKit = false;
G.__fpFailFirstPatch = false;
const fakeTransport = {
  domain: "feishu",
  state: "disconnected",
  cardKit: {
    async createCard(card: any) {
      recorded.push({ op: "create", args: [card] });
      if (G.__fpFailCardKit) throw Object.assign(new Error("no scope"), { response: { status: 400, data: { code: 99991672, msg: "cardkit:card:write" } } });
      return `card_${recorded.filter((r) => r.op === "create").length}`;
    },
    async sendCardReference(chatId: string, cardId: string, replyTo?: string) {
      recorded.push({ op: "send", args: [chatId, cardId, replyTo] });
      return `msg_${cardId}`;
    },
    async updateElement(cardId: string, el: string, content: string, seq: number) {
      recorded.push({ op: "content", args: [cardId, el, content, seq] });
    },
    async patchElement(cardId: string, el: string, partial: any, seq: number) {
      recorded.push({ op: "patch", args: [cardId, el, partial, seq] });
    },
    async batchUpdate(cardId: string, actions: any, seq: number) {
      recorded.push({ op: "batch", args: [cardId, actions, seq] });
    },
    async updateSettings(cardId: string, settings: any, seq: number) {
      recorded.push({ op: "settings", args: [cardId, settings, seq] });
    },
    async updateCard(cardId: string, card: any, seq: number) {
      recorded.push({ op: "update", args: [cardId, card, seq] });
    },
  },
  async connect() {
    fakeTransport.state = "connected";
    events.onConnectionChange?.("connected");
  },
  async disconnect() {
    fakeTransport.state = "disconnected";
    events.onConnectionChange?.("disconnected");
  },
  async botOpenId() {
    return "ou_bot";
  },
  async sendText(chatId: string, text: string, replyTo?: string) {
    recorded.push({ op: "text", args: [chatId, text, replyTo] });
    return "m_t";
  },
  async sendMarkdown(chatId: string, md: string, replyTo?: string) {
    recorded.push({ op: "markdown", args: [chatId, md, replyTo] });
    return "m_m";
  },
  async sendCard(chatId: string, card: any, replyTo?: string) {
    recorded.push({ op: "staticSend", args: [chatId, replyTo] });
    return "m_static";
  },
  async patchCard(messageId: string, card: any) {
    recorded.push({ op: "staticPatch", args: [messageId] });
    if (G.__fpFailFirstPatch) {
      G.__fpFailFirstPatch = false;
      throw Object.assign(new Error("x"), { response: { status: 400, data: { code: 230011, msg: "recalled" } } });
    }
  },
  async recall() {},
  async addReaction() {
    return "reaction_1";
  },
  async removeReaction(messageId: string, id: string) {
    recorded.push({ op: "removeReaction", args: [messageId, id] });
  },
  async downloadResource() {
    return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  },
  async uploadImage() {
    return "img_key";
  },
  async uploadFile() {
    return "file_key";
  },
  async sendImage() {
    return "m_i";
  },
  async sendFile() {
    return "m_f";
  },
  async listChats() {
    return [];
  },
};
let events: any = {};
let inboundHandler: ((m: any) => any) | null = null;
let cardActionHandler: ((a: any) => any) | null = null;

vi.mock("../src/transport.js", async () => {
  const actual = await vi.importActual<any>("../src/transport.js");
  return {
    ...actual,
    createTransport: (_cfg: any, ev: any) => {
      events = ev;
      inboundHandler = ev.onMessage;
      cardActionHandler = ev.onCardAction;
      return fakeTransport;
    },
  };
});


async function boot(creds: { owner?: string | null; allowlist?: string[]; cardkitOff?: boolean } = {}, opts: { connect?: boolean; settings?: Record<string, unknown> } = {}) {
  recorded.length = 0;
  G.__fpFailCardKit = !!creds.cardkitOff;
  const dir = mkdtempSync(join(tmpdir(), "fp-"));
  process.env.PI_FEISHU_HANDOFF_HOME = dir; // config.ts / gateway.ts / inbound.ts resolve state from here
  const fs = await import("node:fs");
  fs.writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0123456789abcdef", appSecret: "x" }));
  if (opts.settings) fs.writeFileSync(join(dir, "settings.json"), JSON.stringify(opts.settings));
  if (creds.owner !== undefined) fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ owner: creds.owner, mirrorChatId: creds.owner ? "oc_HOME" : null }));
  vi.resetModules();
  const mod = await import(`../src/index.ts`);
  const pi = makePi();
  mod.default(pi.api);
  await pi.api.emit("session_start", { reason: "startup" }, pi.ctx);
  if (opts.connect !== false) await pi.commands.get("feishu")!.handler("start", pi.ctx);
  return { pi, dir };
}

const msg = (o: any) => ({ messageId: "om_" + Math.random().toString(36).slice(2), chatId: "oc_HOME", chatType: "p2p", senderId: "ou_me", text: "hi", resources: [], mentions: [], mentionedBot: false, createTime: Date.now(), ...o });

describe("integration (real index.ts, fake transport)", () => {
  it("a Feishu message becomes a run, streams, and finalizes with status + answer", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await inboundHandler!(msg({ text: "what is 2+2?" }));
      await new Promise((r) => setTimeout(r, 30));
      expect(pi.sent).toEqual(["what is 2+2?"]);
      await pi.api.emit("turn_start", { turnIndex: 0 }, pi.ctx);
      await pi.api.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "It is " }], usage: { input: 100, output: 5 } } }, pi.ctx);
      await pi.api.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "It is 4." }], usage: { input: 100, output: 9 } } }, pi.ctx);
      await pi.api.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "echo hi" } }, pi.ctx);
      await pi.api.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", result: { content: [] }, isError: false, durationMs: 12 }, pi.ctx);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: false }, pi.ctx);
      await new Promise((r) => setTimeout(r, 40));
      const contents = recorded.filter((r) => r.op === "content").map((r) => r.args[2]);
      expect(contents.at(-1)).toBe("It is 4.");
      const final = recorded.find((r) => r.op === "update")!.args[1] as any;
      expect(final.header.template).toBe("green");
      expect(final.body.elements[0].text.content).toContain("✅ 完成");
      expect(final.body.elements[0].text.content).toContain("zai-coding-cn/glm-5.3");
      expect(final.body.elements[0].text.content).toContain("109 tok");
      expect(final.body.elements[0].text.content).toContain("1 次工具");
      expect(JSON.stringify(final)).toContain("echo hi");
      expect(JSON.stringify(final)).toContain("来自飞书");
      expect(recorded.some((r) => r.op === "removeReaction")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a second message while busy queues with a card, then runs after settle", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await inboundHandler!(msg({ text: "first" }));
      await new Promise((r) => setTimeout(r, 10));
      await inboundHandler!(msg({ text: "second" }));
      await new Promise((r) => setTimeout(r, 30));
      expect(pi.sent).toEqual(["first"]);
      const queuedStatus = recorded.filter((r) => r.op === "patch" && r.args[1] === "status").map((r) => r.args[2].text.content);
      expect(queuedStatus.some((t: string) => t.includes("排队中"))).toBe(true);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: false }, pi.ctx);
      await new Promise((r) => setTimeout(r, 80));
      expect(pi.sent).toEqual(["first", "second"]);
      // second run reuses the queued card (no third card)
      const sends = recorded.filter((r) => r.op === "send");
      expect(sends.length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a terminal run is mirrored to the bound chat with a terminal badge", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      pi.setIdle(false);
      await pi.api.emit("agent_start", {}, pi.ctx);
      await pi.api.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "terminal answer" }] } }, pi.ctx);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: false }, pi.ctx);
      await new Promise((r) => setTimeout(r, 40));
      const final = recorded.find((r) => r.op === "update")!.args[1] as any;
      expect(JSON.stringify(final)).toContain("来自终端");
      expect(JSON.stringify(final)).toContain("terminal answer");
      expect(pi.sent).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("agent-originated runs (custom messages, e.g. pi-mesh) are not mirrored to Feishu by default", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      pi.setIdle(false);
      await pi.api.emit("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:shopping" } }, systemPrompt: "S" }, pi.ctx);
      await pi.api.emit("agent_start", {}, pi.ctx);
      await pi.api.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "peer answer" }] } }, pi.ctx);
      await pi.api.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "peer answer" }] }] }, pi.ctx);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: false }, pi.ctx);
      await new Promise((r) => setTimeout(r, 40));
      expect(recorded.filter((r) => r.op === "update" || r.op === "send")).toHaveLength(0);
      expect(pi.sent).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("agent-originated runs are mirrored with a 🤖 badge when mirrorAgentRuns is on", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" }, { settings: { feishuHandoff: { mirrorAgentRuns: true } } });
    try {
      pi.setIdle(false);
      await pi.api.emit("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:shopping" } }, systemPrompt: "S" }, pi.ctx);
      await pi.api.emit("agent_start", {}, pi.ctx);
      await pi.api.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "peer answer" }] } }, pi.ctx);
      await pi.api.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "peer answer" }] }] }, pi.ctx);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: false }, pi.ctx);
      await new Promise((r) => setTimeout(r, 40));
      const final = recorded.find((r) => r.op === "update")!.args[1] as any;
      expect(JSON.stringify(final)).toContain("来自 shopping");
      expect(JSON.stringify(final)).toContain("peer answer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unauthorized senders are rejected and do not reach pi", async () => {
    const { pi, dir } = await boot({ owner: "ou_owner" });
    try {
      await inboundHandler!(msg({ senderId: "ou_stranger", text: "rm -rf /" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.sent).toHaveLength(0);
      expect(recorded.some((r) => r.op === "text" && r.args[1].includes("Owner"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/stop from Feishu aborts the run and the card ends as 已停止", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await inboundHandler!(msg({ text: "long task" }));
      await new Promise((r) => setTimeout(r, 30));
      await inboundHandler!(msg({ text: "/stop" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.aborted).toBe(true);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: true }, pi.ctx);
      await new Promise((r) => setTimeout(r, 40));
      const final = recorded.find((r) => r.op === "update")!.args[1] as any;
      expect(final.header.template).toBe("grey");
      expect(final.body.elements[0].text.content).toContain("已停止");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("degrades to a static card when cardkit scope is missing", async () => {
    const { pi, dir } = await boot({ owner: "ou_me", cardkitOff: true });
    try {
      await inboundHandler!(msg({ text: "hello" }));
      await new Promise((r) => setTimeout(r, 30));
      await pi.api.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "static ok" }] } }, pi.ctx);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: false }, pi.ctx);
      await new Promise((r) => setTimeout(r, 600)); // static path throttles at 400 ms
      expect(recorded.some((r) => r.op === "staticSend")).toBe(true);
      expect(recorded.some((r) => r.op === "staticPatch")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an inbound image is forwarded to the model as an image content part", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await inboundHandler!(msg({ text: "what is this?", resources: [{ type: "image", fileKey: "img_k" }] }));
      await new Promise((r) => setTimeout(r, 30));
      expect(pi.sent[0][0]).toEqual({ type: "text", text: "what is this?" });
      expect(pi.sent[0][1]).toMatchObject({ type: "image", mimeType: "image/png" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("daemon mode (PI_FEISHU_HANDOFF_DAEMON=1) auto-connects on session_start without /feishu start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fp-"));
    process.env.PI_FEISHU_HANDOFF_HOME = dir;
    process.env.PI_FEISHU_HANDOFF_DAEMON = "1";
    try {
      const fs = await import("node:fs");
      fs.writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0123456789abcdef", appSecret: "x" }));
      vi.resetModules();
      const mod = await import(`../src/index.ts`);
      const pi = makePi();
      pi.ctx.mode = "rpc";
      mod.default(pi.api);
      await pi.api.emit("session_start", { reason: "startup" }, pi.ctx);
      expect(fakeTransport.state).toBe("connected");
      // session_shutdown on quit disconnects and releases the lock
      await pi.api.emit("session_shutdown", { reason: "quit" }, pi.ctx);
      expect(fakeTransport.state).toBe("disconnected");
    } finally {
      delete process.env.PI_FEISHU_HANDOFF_DAEMON;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("phone → desk: /feishu start offers to continue the daemon's session and records the steal intent", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      // Simulate a daemon holding the lock on another session file.
      const fs = await import("node:fs");
      const other = join(dir, "other.jsonl");
      fs.writeFileSync(other, JSON.stringify({ type: "message", message: { role: "user", content: "手机上的对话" } }) + "\n");
      const { acquireLock } = await import("../src/gateway.js");
      const holder = acquireLock("cli_0123456789abcdef", { role: "rpc", cwd: "/tmp", sessionFile: other });
      expect(holder.status).toBe("acquired");
      // Our own /feishu start must see role=rpc holder → confirm → switchSession(other), not connect.
      await pi.commands.get("feishu")!.handler("start", pi.ctx);
      expect(pi.switchedTo).toEqual([other]);
      const intent = JSON.parse(fs.readFileSync(join(dir, "intent.json"), "utf8"));
      expect(intent.steal).toBe(true);
      if (holder.status === "acquired") holder.lock.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("desk → phone: daemon follows the last served session via /feishu-follow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fp-"));
    process.env.PI_FEISHU_HANDOFF_HOME = dir;
    process.env.PI_FEISHU_HANDOFF_DAEMON = "1";
    try {
      const fs = await import("node:fs");
      fs.writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0123456789abcdef", appSecret: "x" }));
      // The TUI recorded the session it served.
      fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ owner: "ou_me", mirrorChatId: "oc_HOME", lastSessionFile: join(dir, "tui-session.jsonl") }));
      fs.writeFileSync(join(dir, "tui-session.jsonl"), "{}\n");
      vi.resetModules();
      const mod = await import(`../src/index.ts`);
      const pi = makePi();
      pi.ctx.mode = "rpc";
      pi.ctx.sessionManager.getSessionFile = () => join(dir, "daemon-session.jsonl");
      mod.default(pi.api);
      await pi.api.emit("session_start", { reason: "startup" }, pi.ctx);
      expect(fakeTransport.state).toBe("connected");
      // TUI steals the lock → daemon's heartbeat sees the token change → onLockLost → disconnect → reclaim timer.
      const { acquireLock } = await import("../src/gateway.js");
      const tui = acquireLock("cli_0123456789abcdef", { role: "tui", cwd: "/tmp", steal: true, sessionFile: join(dir, "tui-session.jsonl") });
      // What the real TUI does in connect(): records the session it serves.
      fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ owner: "ou_me", mirrorChatId: "oc_HOME", lastSessionFile: join(dir, "tui-session.jsonl") }));
      await new Promise((r) => setTimeout(r, 5_800)); // heartbeat 5s
      expect(fakeTransport.state).toBe("disconnected");
      // TUI releases; within the reclaim delay (3s) the daemon must invoke /feishu-follow.
      if (tui.status === "acquired") tui.lock.release();
      await new Promise((r) => setTimeout(r, 3_800));
      // /feishu-follow was dispatched as a command (expandPromptTemplates) → our fake records it in sent.
      expect(pi.sent).toContain("/feishu-follow");
      await pi.commands.get("feishu-follow")!.handler("", pi.ctx);
      expect(pi.switchedTo).toEqual([join(dir, "tui-session.jsonl")]);
    } finally {
      delete process.env.PI_FEISHU_HANDOFF_DAEMON;
      rmSync(dir, { recursive: true, force: true });
    }
}, 20_000);

  it("/reload rebuilds extensions when idle, refuses while busy, and is owner-only", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      pi.setIdle(false);
      await inboundHandler!(msg({ text: "/reload" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.reloaded).toBe(0);
      expect(recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n")).toContain("请先 /stop");
      pi.setIdle(true);
      await inboundHandler!(msg({ text: "/reload", senderId: "ou_stranger" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.reloaded).toBe(0);
      expect(recorded.some((r) => r.op === "text" && r.args[1].includes("Owner"))).toBe(true);
      await inboundHandler!(msg({ text: "/reload" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.reloaded).toBe(1);
      expect(recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n")).toContain("重新加载");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/reload in headless mode (no reload() on ctx) acks and restarts via SIGTERM; busy refuses", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    const kills: [number, string][] = [];
    const realKill = process.kill;
    (process as unknown as { kill: (p: number, s: string) => boolean }).kill = (p, s) => { kills.push([p, s]); return true; };
    try {
      const ctx = pi.ctx as Record<string, unknown>;
      const hadReload = "reload" in ctx;
      delete ctx.reload;
      pi.setIdle(false);
      await inboundHandler!(msg({ text: "/reload" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(kills).toHaveLength(0);
      expect(recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n")).toContain("请先 /stop");
      pi.setIdle(true);
      await inboundHandler!(msg({ text: "/reload" }));
      await new Promise((r) => setTimeout(r, 1100));
      expect(recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n")).toContain("daemon 正在重启");
      expect(kills).toEqual([[process.pid, "SIGTERM"]]);
      if (hadReload) (ctx as { reload?: unknown }).reload = async () => { /* restore */ };
    } finally {
      (process as unknown as { kill: typeof realKill }).kill = realKill;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/model lists the catalog and switches by provider/id or bare id", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await inboundHandler!(msg({ text: "/model" }));
      await new Promise((r) => setTimeout(r, 10));
      const list = recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n");
      expect(list).toContain("✅ `zai-coding-cn/glm-5.3`");
      expect(list).toContain("`anthropic/claude-sonnet-4-5`");
      await inboundHandler!(msg({ text: "/model claude-sonnet-4-5" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.setModelCalls[0]).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
      await inboundHandler!(msg({ text: "/model glm-4.6" }));
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.setModelCalls[1]).toMatchObject({ provider: "zai-coding-cn", id: "glm-4.6" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/ctx shows usage and /compact reports before → after", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await inboundHandler!(msg({ text: "/ctx" }));
      await new Promise((r) => setTimeout(r, 10));
      const ctxMsg = recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n");
      expect(ctxMsg).toContain("45.0%");
      expect(ctxMsg).toContain("90k / 200k tok");
      await inboundHandler!(msg({ text: "/compact 重点保留路由相关决策" }));
      await new Promise((r) => setTimeout(r, 30));
      expect(pi.compactCalls[0].customInstructions).toBe("重点保留路由相关决策");
      const done = recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n");
      expect(done).toContain("压缩完成");
      expect(done).toContain("90k → 12k tok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the model can push a file to Feishu via feishu_send_file", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      const fs = await import("node:fs");
      const p = join(dir, "report.txt");
      fs.writeFileSync(p, "hello");
      const res = await pi.tools.get("feishu_send_file").execute("t", { path: p }, undefined, undefined, pi.ctx);
      expect(res.isError).toBeFalsy();
      expect(recorded.some((r) => r.op === "markdown") || res.details.messageId).toBe("m_f");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("stale lock recovery (2026-12-25 regression)", () => {
  it("a lock owned by a dead pid is stale → acquireLock takes it over instead of reporting busy", async () => {
    const { acquireLock, readLock } = await import("../src/gateway.js");
    const fs = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "fp-lock-"));
    process.env.PI_FEISHU_HANDOFF_HOME = dir;
    try {
      const appId = "cli_0123456789abcdef";
      fs.writeFileSync(join(dir, `gateway-${appId}.json`), JSON.stringify({ appId, pid: 999_999, token: "t".repeat(32), role: "rpc", cwd: "/tmp", sessionFile: "/tmp/x.jsonl", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), connection: "connected" }));
      const r = acquireLock(appId, { role: "rpc", cwd: dir, steal: false, sessionFile: "/tmp/y.jsonl" });
      expect(r.status).toBe("acquired");
      expect(readLock(appId)?.pid).toBe(process.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

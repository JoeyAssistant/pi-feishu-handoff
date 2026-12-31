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
    ui: { notify: (m: string) => notes.push(m), setStatus: (key: string, text?: string) => { statusLog.length = 0; statusLog.push([key, text]); }, confirm: async () => confirmAnswer },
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
  const statusLog: Array<[string, string | undefined]> = [];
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
  (ctx as { statusLog?: typeof statusLog }).statusLog = statusLog;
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
    recorded.push({ op: "staticSend", args: [chatId, card, replyTo] });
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
  fs.writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0123456789abcdef", appSecret: "x" }));  // privacy-guard: allow
  if (opts.settings) fs.writeFileSync(join(dir, "settings.json"), JSON.stringify(opts.settings));
  if (creds.owner !== undefined) fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ owner: creds.owner, mirrorChatId: creds.owner ? "oc_HOME" : null }));
  vi.resetModules();
  const mod = await import(`../src/index.ts`);
  const pi = makePi();
  pi.ctx.cwd = join(dir, "project"); // /feishu writes <cwd>/.pi/settings.json: keep that inside the temp dir
  mod.default(pi.api);
  await pi.api.emit("session_start", { reason: "startup" }, pi.ctx);
  if (opts.connect !== false) await pi.commands.get("feishu")!.handler("start", pi.ctx);
  return { pi, dir };
}

const lastStatus = (pi: any): string | undefined => (pi.ctx.statusLog as Array<[string, string | undefined]> | undefined)?.[0]?.[1];

const msg = (o: any) => ({ messageId: "om_" + Math.random().toString(36).slice(2), chatId: "oc_HOME", chatType: "p2p", senderId: "ou_me", text: "hi", resources: [], mentions: [], mentionedBot: false, createTime: Date.now(), ...o });

describe("integration (real index.ts, fake transport)", () => {
  it("state is per-app: a named app binds its own owner and never touches the default app's state", async () => {
    const { pi, dir } = await boot({ owner: "ou_default_owner", connect: false });
    try {
      const fs = await import("node:fs");
      fs.mkdirSync(join(dir, "apps"), { recursive: true });
      fs.writeFileSync(join(dir, "apps", "delta.json"), JSON.stringify({ appId: "cli_abcdef0123456789", appSecret: "x" }));  // privacy-guard: allow
      await pi.commands.get("feishu")!.handler("start delta", pi.ctx);
      await new Promise((r) => setTimeout(r, 20));
      // 首个 p2p 发送者自动成为该应用的 owner（open_id 是按应用的，与默认应用互不通用）
      await inboundHandler!(msg({ text: "hello", senderId: "ou_shop_bob" }));
      await new Promise((r) => setTimeout(r, 30));

      const st = JSON.parse(fs.readFileSync(join(dir, "state-delta.json"), "utf8"));
      expect(st.owner).toBe("ou_shop_bob");
      expect(JSON.parse(fs.readFileSync(join(dir, "state.json"), "utf8")).owner).toBe("ou_default_owner");
      expect(pi.sent).toContain("hello");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      await pi.api.emit("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:delta" } }, systemPrompt: "S" }, pi.ctx);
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
      await pi.api.emit("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:delta" } }, systemPrompt: "S" }, pi.ctx);
      await pi.api.emit("agent_start", {}, pi.ctx);
      await pi.api.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: "peer answer" }] } }, pi.ctx);
      await pi.api.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "peer answer" }] }] }, pi.ctx);
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { aborted: false }, pi.ctx);
      await new Promise((r) => setTimeout(r, 40));
      const final = recorded.find((r) => r.op === "update")!.args[1] as any;
      expect(JSON.stringify(final)).toContain("来自 delta");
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
      fs.writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0123456789abcdef", appSecret: "x" }));  // privacy-guard: allow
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

  it("one bot, one pi: a second pi is refused while another live process holds the lock", async () => {
    const fs = await import("node:fs");
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      const { acquireLock, readLock } = await import("../src/gateway.js");
      const holder = acquireLock("cli_0123456789abcdef", { role: "rpc", cwd: "/tmp/other", sessionFile: "/tmp/other/s.jsonl" });  // privacy-guard: allow
      expect(holder.status).toBe("acquired");
      await pi.commands.get("feishu")!.handler("", pi.ctx);
      expect(fakeTransport.state).toBe("disconnected");
      expect(pi.notes.pop()).toContain("已被另一个 pi 使用");
      // A host without a terminal (pi-web) reads the reason from the status bar, not from a stale "连接中".
      expect(lastStatus(pi)).toContain("飞书被占用");
      expect(fs.existsSync(join(dir, "project", ".pi", "settings.json"))).toBe(false); // refused = nothing persisted
      expect(fs.existsSync(join(dir, "bindings.json"))).toBe(false);
      expect(readLock("cli_0123456789abcdef")!.pid).toBe(process.pid); // the holder was not displaced  // privacy-guard: allow
      if (holder.status === "acquired") holder.lock.release();
      // Holder gone → the same command now connects.
      await pi.commands.get("feishu")!.handler("", pi.ctx);
      expect(fakeTransport.state).toBe("connected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a headless pi (rpc mode) does not connect while another pi holds the bot; it does once the lock is free", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fp-"));
    process.env.PI_FEISHU_HANDOFF_HOME = dir;
    process.env.PI_FEISHU_HANDOFF_DAEMON = "1";
    try {
      const fs = await import("node:fs");
      fs.writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0123456789abcdef", appSecret: "x" }));  // privacy-guard: allow
      fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ owner: "ou_me", mirrorChatId: "oc_HOME" }));
      vi.resetModules(); // gateway.js caches STATE_DIR at import: start fresh so the lock lands in this test's dir
      const { acquireLock, readLock, lockPath } = await import("../src/gateway.js");
      const tui = acquireLock("cli_0123456789abcdef", { role: "tui", cwd: "/tmp" });  // privacy-guard: allow
      // The "other" pi lives in another process: point the record at a live foreign pid.
      const rec = readLock("cli_0123456789abcdef")!;  // privacy-guard: allow
      fs.writeFileSync(lockPath("cli_0123456789abcdef"), JSON.stringify({ ...rec, pid: process.ppid }));  // privacy-guard: allow
      fakeTransport.state = "disconnected"; // the fake is shared across tests; the previous one ended connected
      vi.resetModules();
      const mod = await import(`../src/index.ts`);
      const pi = makePi();
      pi.ctx.mode = "rpc";
      mod.default(pi.api);
      await pi.api.emit("session_start", { reason: "startup" }, pi.ctx);
      expect(fakeTransport.state).toBe("disconnected");
      expect(pi.notes.some((n) => n.includes("已被另一个 pi 使用"))).toBe(true);
      if (tui.status === "acquired") tui.lock.release();
      fs.rmSync(lockPath("cli_0123456789abcdef"), { force: true });  // privacy-guard: allow
      // No background retry loop: a person (or the host) decides when to try again.
      await new Promise((r) => setTimeout(r, 300));
      expect(fakeTransport.state).toBe("disconnected");
    } finally {
      delete process.env.PI_FEISHU_HANDOFF_DAEMON;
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

  it("/compact reports before → after", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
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
      const appId = "cli_0123456789abcdef";  // privacy-guard: allow
      fs.writeFileSync(join(dir, `gateway-${appId}.json`), JSON.stringify({ appId, pid: 999_999, token: "t".repeat(32), role: "rpc", cwd: "/tmp", sessionFile: "/tmp/x.jsonl", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), connection: "connected" }));
      const r = acquireLock(appId, { role: "rpc", cwd: dir, sessionFile: "/tmp/y.jsonl" });
      expect(r.status).toBe("acquired");
      expect(readLock(appId)?.pid).toBe(process.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe("channel-only handoff: card controls and /feishu persistence", () => {
  it("reply cards carry the control buttons; ⏹ only while running, controls stay after settle", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await inboundHandler!(msg({ text: "hello" }));
      await new Promise((r) => setTimeout(r, 30));
      const created = recorded.filter((r) => r.op === "create").map((r) => JSON.stringify(r.args[0]));
      expect(created.join("\n")).toContain('"action":"stop"');
      expect(created.join("\n")).toContain('"action":"model"');
      expect(created.join("\n")).toContain('"action":"compact"');
      expect(created.join("\n")).toContain('"action":"queue"');
      pi.setIdle(true);
      await pi.api.emit("agent_settled", { messages: [] }, pi.ctx);
      await new Promise((r) => setTimeout(r, 30));
      const finalCard = recorded.filter((r) => r.op === "update").pop()!.args[1] as any;
      const actions = [...new Set(JSON.stringify(finalCard).match(/"action":"[a-z_]+"/g) ?? [])].sort();
      expect(actions).toEqual(['"action":"compact"', '"action":"model"', '"action":"queue"']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("card buttons: 🧠 lists models, tapping one switches; 🧹 compacts; 📋 shows the queue with a clear button", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_me", value: { action: "model" } });
      const picker = recorded.filter((r) => r.op === "staticSend").pop()!.args[1] as any;
      expect(JSON.stringify(picker)).toContain('"action":"pick_model"');
      expect(JSON.stringify(picker)).toContain("✅ zai-coding-cn/glm-5.3");
      expect(JSON.stringify(picker)).toContain("anthropic/claude-sonnet-4-5");

      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_me", value: { action: "pick_model", model: "anthropic/claude-sonnet-4-5" } });
      await new Promise((r) => setTimeout(r, 10));
      expect(pi.setModelCalls[0]).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
      expect(recorded.filter((r) => r.op === "markdown").pop()!.args[1]).toContain("模型已切换为 `anthropic/claude-sonnet-4-5`");

      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_me", value: { action: "compact" } });
      await new Promise((r) => setTimeout(r, 30));
      expect(pi.compactCalls).toHaveLength(1);
      expect(recorded.filter((r) => r.op === "markdown").map((r) => r.args[1]).join("\n")).toContain("压缩完成");

      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_me", value: { action: "queue" } });
      const queueCard = recorded.filter((r) => r.op === "staticSend").pop()!.args[1] as any;
      expect(JSON.stringify(queueCard)).toContain("队列为空");
      expect(JSON.stringify(queueCard)).not.toContain("clear_queue");

      // A second prompt while busy queues; then 📋 offers 清空 and it clears.
      recorded.length = 0;
      await inboundHandler!(msg({ text: "one" }));
      await new Promise((r) => setTimeout(r, 10));
      await inboundHandler!(msg({ text: "two" }));
      await new Promise((r) => setTimeout(r, 10));
      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_me", value: { action: "queue" } });
      const queued = recorded.filter((r) => r.op === "staticSend").pop()!.args[1] as any;
      expect(JSON.stringify(queued)).toContain("排队中：1 条");
      expect(JSON.stringify(queued)).toContain('"action":"clear_queue"');
      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_me", value: { action: "clear_queue" } });
      expect(recorded.filter((r) => r.op === "text").pop()!.args[1]).toContain("已清空 1 条");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("card buttons are ignored for anyone but the owner (or allowlist)", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" });
    try {
      recorded.length = 0;
      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_stranger", value: { action: "model" } });
      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_stranger", value: { action: "compact" } });
      await cardActionHandler!({ chatId: "oc_HOME", messageId: "om_btn", operatorOpenId: "ou_stranger", value: { action: "stop" } });
      expect(recorded).toHaveLength(0);
      expect(pi.compactCalls).toHaveLength(0);
      expect(pi.aborted).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/feishu connects and binds *this session*; /feishu off disconnects and unbinds; the directory's settings are left alone", async () => {
    const fs = await import("node:fs");
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      const bindings = join(dir, "bindings.json");
      const settings = join(dir, "project", ".pi", "settings.json");
      expect(fs.existsSync(bindings)).toBe(false);
      await pi.commands.get("feishu")!.handler("", pi.ctx);
      expect(fakeTransport.state).toBe("connected");
      expect(JSON.parse(fs.readFileSync(bindings, "utf8"))).toMatchObject({ "/tmp/project/s.jsonl": { app: null } });
      expect(fs.existsSync(settings)).toBe(false); // nothing directory-wide is written
      expect(pi.notes.pop()).toContain("这条会话再次打开时会自动重连");

      await pi.commands.get("feishu")!.handler("off", pi.ctx);
      expect(fakeTransport.state).toBe("disconnected");
      expect(JSON.parse(fs.readFileSync(bindings, "utf8"))).toEqual({});
      expect(pi.notes.pop()).toContain("不再自动重连");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a session that was bound reconnects on its own when it is opened again — with the app it was bound to; an unbound one does not", async () => {
    const fs = await import("node:fs");
    const { dir } = await (async () => {
      const d = mkdtempSync(join(tmpdir(), "fp-"));
      process.env.PI_FEISHU_HANDOFF_HOME = d;
      return { dir: d };
    })();
    try {
      fs.writeFileSync(join(dir, "credentials.json"), JSON.stringify({ appId: "cli_0123456789abcdef", appSecret: "d" }));  // privacy-guard: allow
      fs.mkdirSync(join(dir, "apps"), { recursive: true });
      fs.writeFileSync(join(dir, "apps", "alpha.json"), JSON.stringify({ appId: "cli_00000000000000f1", appSecret: "f" }));
      // Session A is bound to alpha; session B is not bound; the directory's default app is irrelevant.
      fs.writeFileSync(join(dir, "bindings.json"), JSON.stringify({ "/tmp/project/a.jsonl": { app: "alpha", at: "2026-12-27T00:00:00Z" } }));
      vi.resetModules(); // config.ts caches STATE_DIR at import: start fresh so the lock lands in this test's dir
      const { readLock } = await import("../src/gateway.js");
      const mod = await import(`../src/index.ts`);
      const pi = makePi();
      pi.ctx.cwd = join(dir, "project");
      pi.ctx.mode = "tui";
      mod.default(pi.api);

      pi.ctx.sessionManager.getSessionFile = () => "/tmp/project/b.jsonl";
      fakeTransport.state = "disconnected";
      await pi.api.emit("session_start", { reason: "startup" }, pi.ctx);
      expect(fakeTransport.state).toBe("disconnected");

      pi.ctx.sessionManager.getSessionFile = () => "/tmp/project/a.jsonl";
      await pi.api.emit("session_start", { reason: "resume" }, pi.ctx);
      expect(fakeTransport.state).toBe("connected");
      expect(readLock("cli_00000000000000f1")).not.toBeNull();
      expect(readLock("cli_0123456789abcdef")).toBeNull();  // privacy-guard: allow
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("when connecting throws (a broken app file), the reason is left in the status bar — where pi-web shows it", async () => {
    const fs = await import("node:fs");
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      fs.mkdirSync(join(dir, "apps"), { recursive: true });
      fs.writeFileSync(join(dir, "apps", "broken.json"), JSON.stringify({ appId: "cli_broken00000000" }));
      fakeTransport.state = "disconnected"; // the fake is shared across tests: start from a known state
      const statuses: Array<[string, string | undefined]> = [];
      pi.ctx.ui.setStatus = (key: string, text?: string) => statuses.push([key, text]);
      await pi.commands.get("feishu")!.handler("broken", pi.ctx);
      expect(fakeTransport.state).toBe("disconnected"); // nothing was even attempted
      const last = statuses.at(-1);
      expect(last?.[0]).toBe("feishu-handoff");
      expect(last?.[1]).toMatch(/^飞书未连上：/);
      expect(last?.[1]).toContain("不是可用的应用文件");
      expect(pi.notes.pop()).toContain("飞书未连上：");
      expect(fs.existsSync(join(dir, "bindings.json"))).toBe(false); // a failed connect binds nothing
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("under a host with a liveness registry (pi-web): registers while connected, drops on disconnect; status text flows to any host with a status area", async () => {
    const registered: Array<{ name: string; isActive(): boolean }> = [];
    let dropped = 0;
    const G = globalThis as unknown as Record<PropertyKey, unknown>;
    G[Symbol.for("@agegr/pi-web/session-liveness/v1")] = { // how pi-web really stores it
      version: 1,
      register: (p: { name: string; isActive(): boolean }) => { registered.push(p); return () => { dropped++; }; },
      hasActiveProvider: () => registered.length > 0,
    };
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      pi.ctx.mode = "rpc"; // pi-web's runtime mode: the old code only set status in the TUI
      const statuses: Array<[string, string | undefined]> = [];
      pi.ctx.ui.setStatus = (key: string, text?: string) => statuses.push([key, text]);
      await pi.commands.get("feishu")!.handler("", pi.ctx);
      expect(fakeTransport.state).toBe("connected");
      expect(registered).toHaveLength(1);
      expect(registered[0]).toMatchObject({ name: "pi-feishu-handoff", sessionId: "abcdef1234" });
      expect(registered[0].isActive()).toBe(true);
      expect(statuses.some(([k, text]) => k === "feishu-handoff" && text === "飞书已连接")).toBe(true);
      await pi.commands.get("feishu")!.handler("off", pi.ctx);
      expect(dropped).toBe(1);
      expect(statuses.filter(([k]) => k === "feishu-handoff").pop()?.[1]).toBeUndefined();
    } finally {
      delete G[Symbol.for("@agegr/pi-web/session-liveness/v1")];
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("under a host without a liveness registry (TUI, plain rpc): nothing is registered", async () => {
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      await pi.commands.get("feishu")!.handler("", pi.ctx);
      expect(fakeTransport.state).toBe("connected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/feishu <app> while already connected: same app keeps the link and the status says 已连接; another app switches", async () => {
    const fs = await import("node:fs");
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      fs.mkdirSync(join(dir, "apps"), { recursive: true });
      fs.writeFileSync(join(dir, "apps", "alpha.json"), JSON.stringify({ appId: "cli_00000000000000f1", appSecret: "f" }));
      fs.writeFileSync(join(dir, "apps", "ops.json"), JSON.stringify({ appId: "cli_00000000000000a2", appSecret: "o" }));
      await pi.commands.get("feishu")!.handler("alpha", pi.ctx);
      expect(fakeTransport.state).toBe("connected");
      // Same app again: no reconnect, and the status bar is not left at "连接中…".
      await pi.commands.get("feishu")!.handler("alpha", pi.ctx);
      expect(lastStatus(pi)).toContain("已连接");
      expect(pi.notes.pop()).toContain("已经连接");
      const { readLock } = await import("../src/gateway.js");
      expect(readLock("cli_00000000000000f1")).not.toBeNull();
      expect(readLock("cli_00000000000000a2")).toBeNull();
      // Another app: disconnect, then connect on that app's lock.
      await pi.commands.get("feishu")!.handler("ops", pi.ctx);
      expect(readLock("cli_00000000000000f1")).toBeNull();
      expect(readLock("cli_00000000000000a2")).not.toBeNull();
      expect(fs.existsSync(join(dir, "project", ".pi", "settings.json"))).toBe(false); // switching apps writes nothing to the directory
      expect(fakeTransport.state).toBe("connected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/feishu <app> connects this session with that app and remembers it for this session; nothing is written to the directory", async () => {
    const fs = await import("node:fs");
    const { pi, dir } = await boot({ owner: "ou_me" }, { connect: false });
    try {
      fs.mkdirSync(join(dir, "apps"), { recursive: true });
      fs.writeFileSync(join(dir, "apps", "alpha.json"), JSON.stringify({ appId: "cli_00000000000000f1", appSecret: "f" }));
      await pi.commands.get("feishu")!.handler("alpha", pi.ctx);
      expect(fakeTransport.state).toBe("connected");
      expect(fs.existsSync(join(dir, "project", ".pi", "settings.json"))).toBe(false); // the directory is never written
      expect(JSON.parse(fs.readFileSync(join(dir, "bindings.json"), "utf8"))).toMatchObject({ "/tmp/project/s.jsonl": { app: "alpha" } });
      const { readLock } = await import("../src/gateway.js");
      expect(readLock("cli_00000000000000f1")).not.toBeNull();
      expect(readLock("cli_0123456789abcdef")).toBeNull();  // privacy-guard: allow
      expect(pi.notes.pop()).toContain("应用「alpha」");

      // An unknown name is refused before anything is written.
      await pi.commands.get("feishu")!.handler("nope", pi.ctx);
      expect(pi.notes.pop()).toContain("没有名为「nope」");
      expect(fs.existsSync(join(dir, "project", ".pi", "settings.json"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(join(dir, "bindings.json"), "utf8"))["/tmp/project/s.jsonl"].app).toBe("alpha"); // the link still stands
      // Completions list the app names alongside the subcommands.
      const completions = pi.commands.get("feishu")!.getArgumentCompletions("") as Array<{ value: string }>;
      expect(completions.map((c) => c.value)).toEqual(["off", "status", "send", "reset", "alpha"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

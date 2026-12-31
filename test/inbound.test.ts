import { describe, expect, it } from "vitest";
import { COMMANDS, decide, parseCommand, stripMentions, SeenMessages, type AuthState } from "../src/inbound.js";
import type { InboundMessage } from "../src/transport.js";
import type { FeishuConfig } from "../src/config.js";

const config: FeishuConfig = {
  appId: "cli_0123456789abcdef",  // privacy-guard: allow
  appSecret: "s",
  domain: "feishu",
  allowlist: [],
  mirrorChatIds: [],
  openGroupChatIds: [],
  longRunningSeconds: 90,
  flushIntervalMs: 200,
  maxElementChars: 28_000,
  showThinking: false,
  autoStart: false,
  language: "zh-CN",
  mobileStyle: true,
  mirrorTerminal: true,
};

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    messageId: "om_1",
    chatId: "oc_chat",
    chatType: "p2p",
    senderId: "ou_alice",
    text: "hello",
    resources: [],
    mentions: [],
    mentionedBot: false,
    createTime: Date.now(),
    ...overrides,
  };
}

type Deps = Parameters<typeof decide>[1] & { authState: AuthState };
function deps(auth: Partial<AuthState>, extra: Partial<Deps> = {}): Deps {
  const state: AuthState = { owner: null, allowlist: [], bindable: false, ...auth };
  return {
    config,
    authState: state,
    auth: () => state,
    bindOwner: async (id: string) => {
      state.owner = id;
    },
    isBot: () => false,
    seen: () => false,
    fetchResource: async () => null,
    ...extra,
  } as Deps;
}

describe("parseCommand", () => {
  it("parses name and args", () => {
    expect(parseCommand("/status")).toEqual({ name: "status", args: "" });
    expect(parseCommand("/Model zai/glm-4.6 ")).toEqual({ name: "model", args: "zai/glm-4.6" });
  });
  it("ignores non-commands", () => {
    expect(parseCommand("hello")).toBeNull();
    expect(parseCommand("/foo bar")).toEqual({ name: "foo", args: "bar" });
    expect(parseCommand("/命令")).toBeNull();
  });
});

describe("stripMentions", () => {
  it("removes the bot mention and names others", () => {
    const out = stripMentions("@_user_1 please ask @_user_2", [
      { key: "@_user_1", openId: "ou_bot", isBot: true },
      { key: "@_user_2", name: "Bob" },
    ], "ou_bot");
    expect(out).toBe("please ask @Bob");
  });
});

describe("decide", () => {
  it("ignores duplicates, bots and stale messages", async () => {
    expect(await decide(msg(), deps({}, { seen: () => true }))).toMatchObject({ kind: "ignore", reason: "duplicate" });
    expect(await decide(msg(), deps({}, { isBot: () => true }))).toMatchObject({ kind: "ignore", reason: "bot" });
    expect(await decide(msg({ createTime: Date.now() - 31 * 60 * 1000 }), deps({}))).toMatchObject({ kind: "ignore", reason: "stale" });
  });

  it("auto-binds the first DM sender as owner when no owner exists (daemon has no binding code)", async () => {
    const d = deps({ owner: null, bindable: true });
    const decision = await decide(msg(), d);
    expect(decision).toMatchObject({ kind: "accept" });
    expect(d.authState.owner).toBe("ou_alice");
  });

  it("never auto-binds in a group chat", async () => {
    const d = deps({ owner: null, bindable: true });
    const decision = await decide(msg({ chatType: "group", mentionedBot: true }), d);
    expect(decision).toMatchObject({ kind: "unauthorized" });
    expect(d.authState.owner).toBeNull();
  });

  it("rejects strangers once an owner exists", async () => {
    const decision = await decide(msg({ senderId: "ou_mallory" }), deps({ owner: "ou_alice" }));
    expect(decision).toMatchObject({ kind: "unauthorized", senderId: "ou_mallory" });
  });

  it("allows everyone on the allowlist and ignores owner when set", async () => {
    const decision = await decide(msg({ senderId: "ou_bob" }), deps({ owner: "ou_alice", allowlist: ["ou_bob", "ou_alice"] }));
    expect(decision).toMatchObject({ kind: "accept" });
  });

  it("routes slash commands and protects owner-only ones", async () => {
    expect(await decide(msg({ text: "/help" }), deps({ owner: "ou_alice" }))).toMatchObject({ kind: "command", name: "help" });
    expect(await decide(msg({ text: "/compact" }), deps({ owner: "ou_alice", allowlist: ["ou_alice", "ou_bob"] , }, ), )).toMatchObject({ kind: "command", name: "compact" });
    // Session lifecycle is the desk's job, not the channel's: these are no longer commands.
    for (const gone of ["/new", "/resume", "/reload"]) {
      expect(parseCommand(gone)?.name && COMMANDS[parseCommand(gone)!.name]).toBeUndefined();
    }
    const denied = await decide(msg({ text: "/stop", senderId: "ou_bob" }), deps({ owner: "ou_alice", allowlist: ["ou_alice", "ou_bob"] }));
    expect(denied).toMatchObject({ kind: "unauthorized" });
  });

  it("requires a mention in groups unless the group is open", async () => {
    const group = msg({ chatType: "group", mentionedBot: false, chatId: "oc_grp" });
    expect(await decide(group, deps({ owner: "ou_alice" }))).toMatchObject({ kind: "ignore", reason: "no_mention" });
    const d = deps({ owner: "ou_alice" });
    d.config = { ...config, openGroupChatIds: ["oc_grp"] };
    expect(await decide(group, d)).toMatchObject({ kind: "accept" });
  });

  it("attaches images as base64 and notes unsupported resources", async () => {
    const m = msg({
      text: "",
      resources: [
        { type: "image", fileKey: "img_1" },
        { type: "file", fileKey: "f_1", fileName: "report.pdf" },
      ],
    });
    const d = deps({ owner: "ou_alice" }, { fetchResource: async () => ({ data: "AAAA", mimeType: "image/png" }) });
    const decision = (await decide(m, d)) as Extract<ReturnType<typeof decide>, { kind: "accept" }>;
    expect(decision.kind).toBe("accept");
    expect(decision.images[0]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
    expect(decision.text).toContain("report.pdf");
  });
});

describe("SeenMessages", () => {
  it("dedupes and evicts oldest beyond capacity", () => {
    const seen = new SeenMessages(3);
    seen.add("a");
    seen.add("b");
    seen.add("c");
    expect(seen.seen("a")).toBe(true);
    seen.add("d");
    expect(seen.seen("a")).toBe(false);
    expect(seen.seen("d")).toBe(true);
  });
});

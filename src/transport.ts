/**
 * Transport: a thin, typed wrapper over the official `createLarkChannel`
 * (WebSocket long connection). Adds: connect with timeout, normalized errors,
 * retry, CardKit streaming primitives, and a status callback.
 *
 * Everything here is I/O; no pi knowledge.
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { FeishuError, classifyError, ensureOk, withRetry } from "./errors.js";
import { STATE_DIR } from "./config.js";

const evlog = (...a: unknown[]) => {
  try {
    appendFileSync(join(STATE_DIR, "events.log"), `${new Date().toISOString()} ${a.join(" ")}\n`);
  } catch {
    /* ignore */
  }
};

/** SDK logger that never touches the terminal (the TUI shows console.error as scary blocks). */
const fileLogger: Lark.Logger = {
  error: (...m) => evlog("sdk:error", m.map((x) => (x instanceof Error ? x.message : typeof x === "string" ? x : safeJson(x))).join(" ").slice(0, 500)),
  warn: (...m) => evlog("sdk:warn", m.map((x) => (typeof x === "string" ? x : safeJson(x))).join(" ").slice(0, 300)),
  info: () => {},
  debug: () => {},
  trace: () => {},
};
const safeJson = (x: unknown) => {
  try {
    return JSON.stringify(x) ?? "";
  } catch {
    return String(x);
  }
};

/** CardKit availability: once Feishu says the scope is missing, stop asking until the next connect(). */
let cardkitState: { ok: boolean; reason?: string } = { ok: true };
import type { FeishuConfig, FeishuDomain } from "./config.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "failed";

export interface InboundMessage {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  senderName?: string;
  text: string;
  resources: Lark.ResourceDescriptor[];
  mentions: Lark.MentionInfo[];
  mentionedBot: boolean;
  rootId?: string;
  threadId?: string;
  replyToMessageId?: string;
  createTime: number;
}

export interface CardAction {
  messageId: string;
  chatId: string;
  operatorOpenId: string;
  value: Record<string, unknown>;
}

export interface TransportEvents {
  onMessage?: (message: InboundMessage) => void | Promise<void>;
  onCardAction?: (action: CardAction) => void | Promise<void>;
  onBotAdded?: (chatId: string, operatorOpenId: string) => void | Promise<void>;
  onConnectionChange?: (state: ConnectionState, detail?: string) => void;
}

export interface LarkTransport {
  readonly domain: FeishuDomain;
  readonly state: ConnectionState;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  botOpenId(): Promise<string>;
  sendText(chatId: string, text: string, replyTo?: string): Promise<string>;
  sendMarkdown(chatId: string, markdown: string, replyTo?: string): Promise<string>;
  sendCard(chatId: string, card: object, replyTo?: string): Promise<string>;
  patchCard(messageId: string, card: object): Promise<void>;
  recall(messageId: string): Promise<void>;
  addReaction(messageId: string, emoji: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  downloadResource(messageId: string, fileKey: string, type: "image" | "file"): Promise<Buffer>;
  uploadImage(buffer: Buffer): Promise<string>;
  uploadFile(buffer: Buffer, fileName: string): Promise<string>;
  sendImage(chatId: string, imageKey: string, replyTo?: string): Promise<string>;
  sendFile(chatId: string, fileKey: string, replyTo?: string): Promise<string>;
  listChats(): Promise<Array<{ chatId: string; name: string; chatMode?: string }>>;
  cardKit: CardKit;
}

/** CardKit v1 element-streaming primitives. All calls serialize through one queue per card. */
export interface CardKit {
  /** Create a card entity (JSON 2.0 only). Returns card_id. */
  createCard(card: object): Promise<string>;
  /** Send a message referencing an existing card entity. Returns message_id. */
  sendCardReference(chatId: string, cardId: string, replyTo?: string): Promise<string>;
  /** Push the *full* accumulated markdown of an element (never a delta). */
  updateElement(cardId: string, elementId: string, content: string, sequence: number): Promise<void>;
  patchElement(cardId: string, elementId: string, partial: object, sequence: number): Promise<void>;
  batchUpdate(cardId: string, actions: object[], sequence: number): Promise<void>;
  updateSettings(cardId: string, settings: Record<string, unknown>, sequence: number): Promise<void>;
  updateCard(cardId: string, card: object, sequence: number): Promise<void>;
}

export function createTransport(config: FeishuConfig, events: TransportEvents): LarkTransport {
  const domain = config.domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;
  let channel: Lark.LarkChannel | null = null;
  let connecting: Lark.LarkChannel | null = null;
  let disposeRequested = false;
  let state: ConnectionState = "disconnected";
  let botOpenId = "";

  const setState = (next: ConnectionState, detail?: string) => {
    if (state === next) return;
    state = next;
    events.onConnectionChange?.(next, detail);
  };

  const requireChannel = (): Lark.LarkChannel => {
    if (!channel) throw new FeishuError("not_connected", "飞书未连接");
    return channel;
  };
  const client = (): Lark.Client => requireChannel().rawClient;
  const ok = <T extends { code?: number }>(r: T, op: string): T => ensureOk(r, op);

  const api = <T>(operation: string, fn: () => Promise<T>): Promise<T> =>
    withRetry(() => fn(), { retries: 3, onRetry: (error, attempt, delay) => {
      if (error.kind === "rate_limited") events.onConnectionChange?.(state, `限流，${delay}ms 后重试(${attempt})`);
    } }).catch((error) => {
      const feishuError = classifyError(error);
      feishuError.message = `${operation}: ${feishuError.message}`;
      throw feishuError;
    }) as Promise<T>;

  return {
    get domain() {
      return config.domain;
    },
    get state() {
      return state;
    },
    async connect() {
      if (channel && (state === "connected" || state === "connecting")) return;
      if (connecting) return; // a connect() is already in flight
      disposeRequested = false;
      cardkitState = { ok: true };
      setState("connecting");
      const ch = Lark.createLarkChannel({
        appId: config.appId,
        appSecret: config.appSecret,
        domain,
        transport: "websocket",
        logger: fileLogger,
        loggerLevel: Lark.LoggerLevel.warn,
        handshakeTimeoutMs: 15_000,
        includeRawEvent: true,
        safety: { chatQueue: { enabled: false }, staleMessageWindowMs: 30 * 60 * 1000 },
        // We do our own allowlist + mention gate in inbound.ts; keep the transport permissive.
        policy: { dmMode: "open", groupAllowlist: [], requireMention: false },
        outbound: { ssrfGuard: true, retry: { maxAttempts: 3, baseDelayMs: 300 } },
      });
      ch.on({
        message: (msg) => {
          const inbound: InboundMessage = {
            messageId: msg.messageId,
            chatId: msg.chatId,
            chatType: msg.chatType,
            senderId: msg.senderId,
            senderName: msg.senderName,
            text: msg.content,
            resources: msg.resources,
            mentions: msg.mentions,
            mentionedBot: msg.mentionedBot,
            rootId: msg.rootId,
            threadId: msg.threadId,
            replyToMessageId: msg.replyToMessageId,
            createTime: msg.createTime,
          };
          void Promise.resolve(events.onMessage?.(inbound)).catch((error) => {
            console.error("[feishu-handoff] inbound handler failed:", error);
          });
        },
        cardAction: (evt) => {
          evlog("cardAction", JSON.stringify({ value: evt.action?.value, tag: evt.action?.tag, op: evt.operator?.openId, msg: evt.messageId, chat: evt.chatId }).slice(0, 400));
          void Promise.resolve(
            events.onCardAction?.({
              messageId: evt.messageId,
              chatId: evt.chatId,
              operatorOpenId: evt.operator.openId,
              value: unwrapActionValue(evt.action.value),
            }),
          ).catch((error) => console.error("[feishu-handoff] card action handler failed:", error));
        },
        botAdded: (evt) => {
          void Promise.resolve(events.onBotAdded?.(evt.chatId, evt.operator.openId)).catch(() => {});
        },
        reconnecting: () => setState("reconnecting"),
        reconnected: () => setState("connected"),
        error: (error) => {
          // Surface but do not crash: the SDK keeps reconnecting on its own.
          console.error(`[feishu-handoff] channel error ${error.code}: ${error.message}`);
        },
      });
      connecting = ch;
      try {
        await ch.connect();
      } catch (error) {
        connecting = null;
        setState("failed", (error as Error).message);
        throw classifyError(error);
      }
      connecting = null;
      if (disposeRequested) {
        // disconnect() was called while the handshake was in flight: do not leak the socket.
        await ch.disconnect().catch(() => {});
        throw new FeishuError("not_connected", "connect cancelled");
      }
      channel = ch;
      patchCardFrames(ch);
      botOpenId = ch.botIdentity?.openId ?? "";
      if (!botOpenId) {
        try {
          botOpenId = await this.botOpenId();
        } catch {
          /* non-fatal */
        }
      }
      setState("connected");
    },
    async disconnect() {
      const ch = channel ?? connecting;
      channel = null;
      connecting = null;
      disposeRequested = true;
      if (ch) await ch.disconnect().catch(() => {});
      setState("disconnected");
    },
    async botOpenId() {
      if (botOpenId) return botOpenId;
      const response = (await api("bot.info", () => client().request({ url: "/open-apis/bot/v3/info", method: "GET" }))) as {
        bot?: { open_id?: string };
      };
      botOpenId = response?.bot?.open_id ?? "";
      return botOpenId;
    },
    async sendText(chatId, text, replyTo) {
      return api("sendText", () => requireChannel().send(chatId, { text }, replyTo ? { replyTo } : undefined)).then((r) => r.messageId);
    },
    async sendMarkdown(chatId, markdown, replyTo) {
      return api("sendMarkdown", () => requireChannel().send(chatId, { markdown }, replyTo ? { replyTo } : undefined)).then((r) => r.messageId);
    },
    async sendCard(chatId, card, replyTo) {
      return api("sendCard", () => requireChannel().send(chatId, { card }, replyTo ? { replyTo } : undefined)).then((r) => r.messageId);
    },
    async patchCard(messageId, card) {
      await api("patchCard", () => requireChannel().updateCard(messageId, card));
    },
    async recall(messageId) {
      await api("recall", () => requireChannel().recallMessage(messageId));
    },
    async addReaction(messageId, emoji) {
      return api("addReaction", () => requireChannel().addReaction(messageId, emoji));
    },
    async removeReaction(messageId, reactionId) {
      await api("removeReaction", () => requireChannel().removeReaction(messageId, reactionId)).catch((error) => {
        const e = classifyError(error);
        // Removing an already-removed reaction is fine.
        if (e.kind !== "unknown" && e.kind !== "schema") throw e;
      });
    },
    async downloadResource(messageId, fileKey, type) {
      return api("downloadResource", async () => {
        const resp = await client().im.messageResource.get({ path: { message_id: messageId, file_key: fileKey }, params: { type } });
        const stream = resp.getReadableStream();
        const chunks: Buffer[] = [];
        for await (const chunk of stream as AsyncIterable<Buffer | string>) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return Buffer.concat(chunks);
      });
    },
    async uploadImage(buffer) {
      const response = await api("uploadImage", () => client().im.image.create({ data: { image_type: "message", image: buffer } }));
      const key = response?.image_key;
      if (!key) throw new FeishuError("unknown", "uploadImage returned no image_key");
      return key;
    },
    async uploadFile(buffer, fileName) {
      const response = await api("uploadFile", () => client().im.file.create({ data: { file_type: "stream", file_name: fileName, file: buffer } }));
      const key = response?.file_key;
      if (!key) throw new FeishuError("unknown", "uploadFile returned no file_key");
      return key;
    },
    async sendImage(chatId, imageKey, replyTo) {
      return api("sendImage", async () => {
        if (replyTo) {
          const r = ok(await client().im.message.reply({ path: { message_id: replyTo }, data: { msg_type: "image", content: JSON.stringify({ image_key: imageKey }) } }), "sendImage");
          return r.data?.message_id ?? "";
        }
        const r = ok(await client().im.message.create({ params: { receive_id_type: "chat_id" }, data: { receive_id: chatId, msg_type: "image", content: JSON.stringify({ image_key: imageKey }) } }), "sendImage");
        return r.data?.message_id ?? "";
      });
    },
    async sendFile(chatId, fileKey, replyTo) {
      return api("sendFile", async () => {
        const data = { msg_type: "file", content: JSON.stringify({ file_key: fileKey }) };
        const r = replyTo
          ? ok(await client().im.message.reply({ path: { message_id: replyTo }, data }), "sendFile")
          : ok(await client().im.message.create({ params: { receive_id_type: "chat_id" }, data: { receive_id: chatId, ...data } }), "sendFile");
        return r.data?.message_id ?? "";
      });
    },
    async listChats() {
      const chats: Array<{ chatId: string; name: string; chatMode?: string }> = [];
      let pageToken: string | undefined;
      do {
        const response = await api("listChats", () => client().im.chat.list({ params: { page_size: 100, page_token: pageToken } }));
        ensureOk(response, "listChats");
        for (const item of response.data?.items ?? []) chats.push({ chatId: item.chat_id!, name: item.name ?? "", chatMode: item.chat_mode });
        pageToken = response.data?.has_more ? response.data?.page_token ?? undefined : undefined;
      } while (pageToken);
      return chats;
    },
    cardKit: makeCardKit(() => client(), api),
  };
}

/**
 * SDK ≤1.78: `WSClient.handleEventData` drops frames whose header type is
 * "card", so `card.action.trigger` never reaches the dispatcher that
 * `createLarkChannel` registers. Rewrite the header type to "event" on the
 * way in. Guarded: if the SDK fixes this, the patch is a no-op.
 */
function patchCardFrames(channel: Lark.LarkChannel): boolean {
  const ws = (channel as unknown as { rawWsClient?: { handleEventData?: (data: unknown) => Promise<unknown> } }).rawWsClient;
  if (!ws || typeof ws.handleEventData !== "function") return false;
  const original = ws.handleEventData.bind(ws);
  let patched = 0;
  ws.handleEventData = (data: unknown) => {
    const frame = data as { headers?: Array<{ key: string; value: string }> };
    const typeHeader = frame?.headers?.find((h) => h.key === "type");
    if (typeHeader?.value === "card") {
      patched++;
      evlog("cardFrame", JSON.stringify((frame as { payload?: unknown }).payload).slice(0, 600));
      return original({ ...frame, headers: frame.headers!.map((h) => (h.key === "type" ? { ...h, value: "event" } : h)) });
    }
    return original(data);
  };
  (channel as unknown as { __cardFramesPatched?: number }).__cardFramesPatched = patched;
  return true;
}

/** The SDK wraps button `value` as `{ value: {...} }`; accept both shapes. */
export function unwrapActionValue(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const inner = (value as { value?: unknown }).value;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as Record<string, unknown>;
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") return unwrapActionValue(parsed);
    } catch {
      /* not JSON */
    }
  }
  return {};
}

function makeCardKit(client: () => Lark.Client, api: <T>(op: string, fn: () => Promise<T>) => Promise<T>): CardKit {
  const uuid = (cardId: string, op: string, seq: number) => createHash("sha256").update(`${cardId}:${op}:${seq}`).digest("hex").slice(0, 32);
  const ok = <T extends { code?: number }>(r: T, op: string): T => ensureOk(r, op);
  return {    async createCard(card) {
      if (!cardkitState.ok) throw new FeishuError(cardkitState.reason === "permission" ? "permission" : "schema", `cardkit unavailable: ${cardkitState.reason ?? "disabled"}`);
      return api("cardkit.create", async () => {
        const r = await client().cardkit.v1.card.create({ data: { type: "card_json", data: JSON.stringify(card) } });
        const code = toCode(r);
        if (code !== undefined && code !== 0) {
          const e = classifyError(Object.assign(new Error(`${r.msg ?? ""}`), { response: { status: 400, data: r } }));
          if (e.kind === "permission" || e.kind === "schema") cardkitState = { ok: false, reason: e.kind };
          throw e;
        }
        ok(r, "cardkit.create");
        const id = r.data?.card_id;
        if (!id) throw new FeishuError("unknown", "cardkit.create returned no card_id");
        return id;
      });
    },
    async sendCardReference(chatId, cardId, replyTo) {
      return api("cardkit.send", async () => {
        const content = JSON.stringify({ type: "card", data: { card_id: cardId } });
        // Card entities can be unavailable for a few hundred ms after create (230099/11310 "cardid is invalid").
        let lastError: unknown;
        for (const delay of [0, 500, 1000, 1500]) {
          if (delay) await new Promise((r) => setTimeout(r, delay));
          try {
            if (replyTo) {
              const r = ok(await client().im.message.reply({ path: { message_id: replyTo }, data: { msg_type: "interactive", content } }), "cardkit.send");
              return r.data?.message_id ?? "";
            }
            const r = ok(await client().im.message.create({ params: { receive_id_type: "chat_id" }, data: { receive_id: chatId, msg_type: "interactive", content } }), "cardkit.send");
            return r.data?.message_id ?? "";
          } catch (error) {
            const e = classifyError(error);
            lastError = error;
            if (e.kind !== "card_id_invalid" && e.kind !== "element_unavailable") throw e;
          }
        }
        throw classifyError(lastError);
      });
    },
    async updateElement(cardId, elementId, content, sequence) {
      await api("cardkit.content", () =>
        client().cardkit.v1.cardElement.content({ path: { card_id: cardId, element_id: elementId }, data: { content, sequence, uuid: uuid(cardId, "content", sequence) } }).then((r) => ok(r, "cardkit.content")),
      );
    },
    async patchElement(cardId, elementId, partial, sequence) {
      await api("cardkit.patchElement", () =>
        client().cardkit.v1.cardElement.patch({ path: { card_id: cardId, element_id: elementId }, data: { partial_element: JSON.stringify(partial), sequence, uuid: uuid(cardId, "patch", sequence) } }).then((r) => ok(r, "cardkit.patchElement")),
      );
    },
    async batchUpdate(cardId, actions, sequence) {
      await api("cardkit.batchUpdate", () =>
        client().cardkit.v1.card.batchUpdate({ path: { card_id: cardId }, data: { actions: JSON.stringify(actions), sequence, uuid: uuid(cardId, "batch", sequence) } }).then((r) => ok(r, "cardkit.batchUpdate")),
      );
    },
    async updateSettings(cardId, settings, sequence) {
      await api("cardkit.settings", () =>
        client().cardkit.v1.card.settings({ path: { card_id: cardId }, data: { settings: JSON.stringify(settings), sequence, uuid: uuid(cardId, "settings", sequence) } }).then((r) => ok(r, "cardkit.settings")),
      );
    },
    async updateCard(cardId, card, sequence) {
      await api("cardkit.update", () =>
        client().cardkit.v1.card.update({ path: { card_id: cardId }, data: { card: { type: "card_json", data: JSON.stringify(card) }, sequence, uuid: uuid(cardId, "update", sequence) } }).then((r) => ok(r, "cardkit.update")),
      );
    },
  };
}


function toCode(r: unknown): number | undefined {
  const c = (r as { code?: unknown })?.code;
  const n = Number(c);
  return c === undefined || c === null || !Number.isFinite(n) ? undefined : n;
}

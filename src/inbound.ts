/**
 * Inbound: pure decision logic for a message arriving from Feishu.
 *
 *   dedupe ─▶ sender auth ─▶ group gate ─▶ command? ─▶ dispatch (queue / send)
 *
 * No I/O here except through the injected `deps`, so everything is unit-testable.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "./config.js";
import type { InboundMessage } from "./transport.js";
import type { FeishuConfig } from "./config.js";
import type { ImageAttachment } from "./runs.js";

export type Decision =
  | { kind: "ignore"; reason: string }
  | { kind: "unauthorized"; senderId: string }
  | { kind: "command"; name: string; args: string; replyTo: string }
  | { kind: "accept"; text: string; images: ImageAttachment[]; replyTo: string };

export interface AuthState {
  /** open_id of the owner (first person who talked to the bot, unless allowlist is set). */
  owner: string | null;
  allowlist: string[];
  /** Binding is pending: next sender becomes owner. */
  bindable: boolean;
}

export interface InboundDeps {
  config: FeishuConfig;
  auth: () => AuthState;
  bindOwner: (openId: string) => Promise<void> | void;
  isBot: (senderId: string) => boolean;
  seen: (messageId: string) => boolean;
  /** Download a resource to a temp file; returns mime type + path, or null on failure. */
  fetchResource: (message: InboundMessage, index: number) => Promise<{ data: string; mimeType: string } | null>;
  now?: () => number;
  maxImageBytes?: number;
}

const STALE_MS = 30 * 60 * 1000;

export const COMMANDS: Record<string, { usage: string; description: string; ownerOnly?: boolean }> = {
  help: { usage: "/help", description: "显示命令列表" },
  status: { usage: "/status", description: "当前连接、会话、模型、队列状态" },
  new: { usage: "/new", description: "开启新会话（旧会话保留在 /resume 列表）", ownerOnly: true },
  resume: { usage: "/resume [序号|名称]", description: "列出会话 / 切换到某个会话", ownerOnly: true },
  name: { usage: "/name <名称>", description: "给当前会话命名", ownerOnly: true },
  model: { usage: "/model [provider/model]", description: "查看或切换模型", ownerOnly: true },
  reload: { usage: "/reload", description: "重新加载扩展、skills 与配置（保留当前会话）", ownerOnly: true },
  stop: { usage: "/stop", description: "中止当前运行", ownerOnly: true },
  ctx: { usage: "/ctx", description: "查看上下文占用（token / 窗口 / 百分比）" },
  compact: { usage: "/compact [重点保留什么]", description: "压缩上下文（可选：告诉模型重点保留什么）", ownerOnly: true },
  queue: { usage: "/queue", description: "查看排队中的消息" },
  clear: { usage: "/clear", description: "清空排队中的消息", ownerOnly: true },
  bind: { usage: "/bind <6位码>", description: "绑定Owner（首次使用时终端会显示绑定码）", ownerOnly: false },
  where: { usage: "/where", description: "显示当前工作目录与会话文件" },
  ping: { usage: "/ping", description: "测量往返延迟" },
};

export function parseCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const withoutSlash = trimmed.slice(1);
  const space = withoutSlash.search(/\s/);
  const name = (space === -1 ? withoutSlash : withoutSlash.slice(0, space)).toLowerCase();
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) return null;
  const args = space === -1 ? "" : withoutSlash.slice(space + 1).trim();
  return { name, args };
}

/** Strip `@_user_N` placeholders and the bot mention from message text. */
export function stripMentions(text: string, mentions: InboundMessage["mentions"], botOpenId: string): string {
  let out = text;
  for (const m of mentions) {
    const isBot = m.isBot || (!!botOpenId && m.openId === botOpenId);
    out = out.replace(new RegExp(`@_user_${m.key.replace(/\D/g, "")}\\s*`, "g"), isBot ? "" : `@${m.name ?? "用户"} `);
  }
  return out.replace(/\s+$/g, "").replace(/^\s+/, "");
}

export function decide(message: InboundMessage, deps: InboundDeps): Decision | Promise<Decision> {
  const now = (deps.now ?? Date.now)();
  if (deps.seen(message.messageId)) return { kind: "ignore", reason: "duplicate" };
  if (deps.isBot(message.senderId)) return { kind: "ignore", reason: "bot" };
  if (message.createTime && now - message.createTime > STALE_MS) return { kind: "ignore", reason: "stale" };

  const auth = deps.auth();
  const allowed = auth.allowlist.length > 0 ? auth.allowlist.includes(message.senderId) : auth.owner === message.senderId;
  const command = parseCommand(message.text);

  if (!allowed) {
    // Unbound bot: the first person who DMs us becomes owner; /bind <code> is the explicit alternative.
    if (auth.owner === null && auth.bindable && command?.name === "bind") {
      return { kind: "command", name: "bind", args: command.args, replyTo: message.messageId };
    }
    if (auth.owner === null && auth.bindable && message.chatType === "p2p") {
      return (async () => {
        await deps.bindOwner(message.senderId);
        return { kind: "accept", text: message.text, images: [], replyTo: message.messageId };
      })();
    }
    return { kind: "unauthorized", senderId: message.senderId };
  }

  if (command) {
    if (COMMANDS[command.name]?.ownerOnly && auth.owner !== message.senderId) {
      return { kind: "unauthorized", senderId: message.senderId };
    }
    return { kind: "command", name: command.name, args: command.args, replyTo: message.messageId };
  }

  if (message.chatType === "group" && !message.mentionedBot && !deps.config.openGroupChatIds.includes(message.chatId)) {
    return { kind: "ignore", reason: "no_mention" };
  }

  return (async () => {
    const text = stripMentions(message.text, message.mentions, "").trim();
    const images: ImageAttachment[] = [];
    const notes: string[] = [];
    let i = 0;
    for (const resource of message.resources) {
      if (resource.type === "image") {
        const fetched = await deps.fetchResource(message, i);
        if (fetched) {
          if (fetched.data.length * 0.75 <= (deps.maxImageBytes ?? 10 * 1024 * 1024)) images.push({ type: "image", data: fetched.data, mimeType: fetched.mimeType });
          else notes.push(`[图片过大已忽略: ${resource.fileName ?? resource.fileKey}]`);
        } else notes.push(`[图片下载失败: ${resource.fileName ?? resource.fileKey}]`);
      } else if (resource.type === "file") {
        notes.push(`[收到文件: ${resource.fileName ?? resource.fileKey}（请在终端查看）]`);
      } else {
        notes.push(`[收到${resource.type === "audio" ? "语音" : resource.type === "video" ? "视频" : "表情"}，暂不支持解析]`);
      }
      i++;
    }
    const composed = [text, ...notes].filter(Boolean).join("\n");
    if (!composed && images.length === 0) return { kind: "ignore", reason: "empty" };
    return { kind: "accept", text: composed || "（请描述这张图片）", images, replyTo: message.messageId };
  })();
}

export function renderHelp(owner: boolean): string {
  const rows = Object.entries(COMMANDS)
    .filter(([, c]) => owner || !c.ownerOnly)
    .map(([, c]) => `- \`${c.usage}\` — ${c.description}`);
  return ["**pi-feishu-handoff 命令**", ...rows, "", "直接发消息即可与当前 pi 会话对话；支持图片。"].join("\n");
}

/** Persist a small JSON file atomically (used for owner + dedupe + binding codes). */
export function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

export const STATE_FILE = join(STATE_DIR, "state.json");

/** Simple on-disk seen-set with TTL for message dedupe across restarts (Feishu redelivers for up to 6h). */
export class SeenMessages {
  private map = new Map<string, number>();
  constructor(
    private readonly max = 10_000,
    private readonly ttlMs = 12 * 60 * 60 * 1000,
  ) {}
  seen(id: string): boolean {
    this.sweep();
    return this.map.has(id);
  }
  add(id: string): void {
    this.sweep();
    if (this.map.size >= this.max) {
      const first = this.map.keys().next().value as string | undefined;
      if (first) this.map.delete(first);
    }
    this.map.set(id, Date.now());
  }
  private sweep(): void {
    if (this.map.size < this.max) return;
    const cutoff = Date.now() - this.ttlMs;
    for (const [k, t] of this.map) {
      if (t < cutoff) this.map.delete(k);
      else break;
    }
  }
}

/**
 * Card rendering: pure functions that build Feishu Card JSON 2.0.
 *
 * Layout of a reply card (top to bottom):
 *
 *   ┌ header ─────────────────────────────────────────────┐
 *   │ ● 思考中  ·  zai/glm-4.6  ·  12.3s  ·  1.2k tok      │  ← status strip
 *   ├ body ───────────────────────────────────────────────┤
 *   │ <streamed markdown answer>                           │  ← element "answer"
 *   ├ collapsible_panel "工具调用 (3)" ───────────────────┤
 *   │ ✓ bash  ls -la                               120ms   │  ← tool timeline
 *   │ ✓ read  src/index.ts                          8ms   │
 *   ├ note ───────────────────────────────────────────────┤
 *   │ 📱 来自飞书 · 会话 refactor-auth · 第 7 轮          │  ← footer
 *   └──────────────────────────────────────────────────────┘
 *
 * The status strip is a `div` with plain_text; it is replaced in place via
 * `partial_update_element` so the body never re-renders while streaming.
 */

export type RunPhase =
  | "queued" // waiting for pi to become idle
  | "starting" // message accepted, before first token
  | "thinking" // model streaming thinking or no text yet
  | "streaming" // assistant text arriving
  | "tool" // executing tools
  | "done" // settled normally
  | "error" // settled with error
  | "aborted" // user stopped
  | "handoff" // terminal took over / session switched

export interface ToolEntry {
  name: string;
  summary: string;
  status: "running" | "done" | "error";
  durationMs?: number;
}

export interface StatusStrip {
  phase: RunPhase;
  model?: string; // provider/model
  elapsedMs: number;
  tokens?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  turns?: number;
  toolsCount?: number;
  /** Only for phase "queued": number of prompts ahead of this one. */
  queuePosition?: number;
}

export interface FooterData {
  origin: "feishu" | "terminal";
  sessionName?: string;
  sessionLabel?: string; // short id
  cwd?: string;
  turnIndex?: number;
}

export const ELEMENT = {
  answer: "answer",
  status: "status",
  tools: "tools",
  toolsPanel: "tools_panel",
  footer: "footer",
  hint: "hint",
} as const;

export const STATUS_ICON: Record<RunPhase, string> = {
  queued: "⏳",
  starting: "🔄",
  thinking: "🧠",
  streaming: "✍️",
  tool: "🔧",
  done: "✅",
  error: "❌",
  aborted: "⏹️",
  handoff: "💻",
};

export const STATUS_LABEL: Record<RunPhase, string> = {
  queued: "排队中",
  starting: "启动中",
  thinking: "思考中",
  streaming: "回复中",
  tool: "执行工具",
  done: "完成",
  error: "出错",
  aborted: "已停止",
  handoff: "已由终端接管",
};

export const HEADER_TEMPLATE: Record<RunPhase, string> = {
  queued: "grey",
  starting: "blue",
  thinking: "blue",
  streaming: "blue",
  tool: "blue",
  done: "green",
  error: "red",
  aborted: "grey",
  handoff: "grey",
};

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${Math.round(s % 60)}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

export function formatTokens(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "";
  if (n < 1000) return `${n}`;
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function sumTokens(tokens?: StatusStrip["tokens"]): number {
  if (!tokens) return 0;
  return (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
}

/** One line, e.g. `🧠 思考中 · zai/glm-4.6 · 12.3s · 1.2k tok · 第 3 轮`. */
export function renderStatusText(strip: StatusStrip): string {
  const parts: string[] = [`${STATUS_ICON[strip.phase]} ${STATUS_LABEL[strip.phase]}`];
  if (strip.phase === "queued") {
    parts.push(strip.queuePosition === undefined ? "等待 pi 空闲" : strip.queuePosition <= 1 ? "即将开始" : `前面还有 ${strip.queuePosition - 1} 条`);
  } else {
    parts.push(formatDuration(strip.elapsedMs));
  }
  if (strip.model) parts.push(strip.model);
  const total = sumTokens(strip.tokens);
  if (total > 0) {
    const inOut = formatTokens(strip.tokens!.input) + "→" + formatTokens(strip.tokens!.output);
    const cached = (strip.tokens!.cacheRead ?? 0) + (strip.tokens!.cacheWrite ?? 0);
    parts.push(`${formatTokens(total)} tok (${inOut}${cached ? `, cache ${formatTokens(cached)}` : ""})`);
  }
  if (strip.turns) parts.push(`第 ${strip.turns} 轮`);
  if (strip.toolsCount) parts.push(`${strip.toolsCount} 次工具`);
  return parts.join(" · ");
}

export function statusElement(strip: StatusStrip) {
  return {
    tag: "div",
    element_id: ELEMENT.status,
    text: { tag: "plain_text", content: renderStatusText(strip) },
    text_align: "left" as const,
    text_size: "notation" as const,
    icon: { tag: "standard_icon", token: "down-small-outlined", color: "grey", size: "8px 8px 0px 0px" },
  };
}

/** The streaming markdown element. Must exist at card creation for `cardElement.content` to target it. */
export function answerElement(content = " ") {
  return { tag: "markdown", element_id: ELEMENT.answer, content, text_align: "left" as const, text_size: "normal_v2" as const };
}

export function toolIcon(status: ToolEntry["status"]): string {
  return status === "done" ? "✓" : status === "error" ? "✗" : "⋯";
}

/** Collapsible panel listing tool calls; kept short to stay inside the 200-component budget. */
export function toolsPanelElement(entries: ToolEntry[], expanded = false) {
  const visible = entries.slice(-12);
  const omitted = entries.length - visible.length;
  const lines = visible.map((e) => `- ${toolIcon(e.status)} \`${e.name}\` ${truncate(e.summary, 48)}${e.durationMs !== undefined ? ` · ${formatDuration(e.durationMs)}` : ""}`);
  if (omitted > 0) lines.unshift(`- …另有 ${omitted} 次调用`);
  const header = { title: { tag: "plain_text", content: `🔧 工具调用 (${entries.length})` }, vertical_spacing: "8px" as const, padding: "8px 12px 8px 12px" as const, border: { color: "grey", style: "solid" as const, width: "1px" } };
  return {
    tag: "collapsible_panel",
    element_id: ELEMENT.toolsPanel,
    expanded,
    background_color: "default" as const,
    header,
    border: { color: "transparent", style: "solid" as const, width: "0px" },
    elements: [{ tag: "markdown", element_id: ELEMENT.tools, content: lines.join("\n") || "_暂无_" }],
  };
}

export function footerElement(data: FooterData) {
  const bits = [data.origin === "feishu" ? "📱 来自飞书" : "💻 来自终端"];
  if (data.sessionName) bits.push(`会话「${truncate(data.sessionName, 24)}」`);
  else if (data.sessionLabel) bits.push(`会话 ${data.sessionLabel}`);
  if (data.cwd) bits.push(shortenPath(data.cwd));
  if (data.turnIndex !== undefined) bits.push(`#${data.turnIndex}`);
  return {
    tag: "note",
    element_id: ELEMENT.footer,
    elements: [{ tag: "plain_text", content: bits.join(" · ") }],
  };
}

export function hintElement(text: string) {
  return { tag: "markdown", element_id: ELEMENT.hint, content: text, text_size: "notation" as const, text_align: "left" as const };
}

export interface BuildCardInput {
  phase: RunPhase;
  strip?: Omit<StatusStrip, "phase">;
  answer?: string;
  tools?: ToolEntry[];
  footer?: FooterData;
  /** Buttons shown while running (e.g. stop). */
  buttons?: Array<{ text: string; value: Record<string, unknown>; type?: "default" | "primary" | "danger" }>;
  hint?: string;
}

/** Build the full Card JSON 2.0 used at creation time (and for static fallbacks). */
export function buildCard(input: BuildCardInput) {
  const strip: StatusStrip = { phase: input.phase, elapsedMs: 0, ...input.strip };
  const elements: object[] = [statusElement(strip), { tag: "hr" }, answerElement(input.answer ?? "")];
  if (input.tools && input.tools.length > 0) elements.push(toolsPanelElement(input.tools));
  if (input.hint) elements.push(hintElement(input.hint));
  elements.push(footerElement(input.footer ?? { origin: "feishu" }));
  const isTerminal = ["done", "error", "aborted", "handoff"].includes(input.phase);
  if (input.buttons && input.buttons.length > 0 && !isTerminal) {
    elements.push({
      tag: "action",
      layout: "bisected" as const,
      elements: input.buttons.map((b) => ({
        tag: "button",
        text: { tag: "plain_text", content: b.text },
        type: b.type ?? "default",
        value: b.value,
        behaviors: [{ type: "callback", value: b.value }],
      })),
    });
  }
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      streaming_mode: true,
      streaming_config: { print_frequency_ms: { default: 70 }, print_step: { default: 4 } },
      summary: { content: summaryFor(strip.phase) },
    },
    header: {
      template: HEADER_TEMPLATE[input.phase],
      title: { tag: "plain_text", content: headerTitle(input.phase, input.footer?.origin ?? "feishu") },
    },
    body: { elements, padding: "12px 16px 12px 16px" },
  };
}

export function headerTitle(phase: RunPhase, origin: "feishu" | "terminal"): string {
  const who = origin === "feishu" ? "Pi" : "Pi · 终端任务";
  switch (phase) {
    case "done":
      return `${who}`;
    case "error":
      return `${who} · 出错`;
    case "aborted":
      return `${who} · 已停止`;
    case "handoff":
      return `${who} · 已接管`;
    default:
      return `${who} · ${STATUS_LABEL[phase]}`;
  }
}

export function summaryFor(phase: RunPhase): string {
  return STATUS_LABEL[phase];
}

/** Final card without streaming config and without buttons (used for the static fallback path). */
export function buildFinalCard(input: BuildCardInput) {
  const card = buildCard({ ...input, buttons: [] });
  const config = card.config as Record<string, unknown>;
  delete config.streaming_mode;
  delete config.streaming_config;
  config.summary = { content: truncate(input.answer?.replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim() || STATUS_LABEL[input.phase], 120) };
  return card;
}

export function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function shortenPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}

/**
 * Split markdown near `limit` chars on a paragraph / line / word boundary,
 * keeping code fences balanced. Returns `{ head, tail }` with head ≤ limit.
 */
export function splitMarkdown(text: string, limit: number): { head: string; tail: string } {
  if (text.length <= limit) return { head: text, tail: "" };
  let cut = text.lastIndexOf("\n\n", limit);
  if (cut < limit * 0.5) cut = text.lastIndexOf("\n", limit);
  if (cut < limit * 0.5) cut = text.lastIndexOf(" ", limit);
  if (cut < limit * 0.5) cut = limit;
  let head = text.slice(0, cut);
  const tail = text.slice(cut).replace(/^\n+/, "");
  const fences = (head.match(/```/g) ?? []).length;
  if (fences % 2 === 1) {
    // Close the fence in head and reopen it (same language) in tail.
    const openMatch = head.match(/```[^\n]*\n(?:[^`]|`(?!``))*$/);
    const lang = openMatch ? (head.slice(head.lastIndexOf("```", head.length - 1)).match(/^```(\w*)/) ?? ["", ""])[1] : "";
    head = `${head}\n\`\`\``;
    return { head, tail: `\`\`\`${lang}\n${tail}` };
  }
  return { head, tail };
}

/** Feishu markdown does not render H1/H2 inside cards; demote headings, skipping fenced code. */
export function downgradeHeadings(markdown: string): string {
  let inFence = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      const m = /^(#{1,2})(\s)/.exec(line);
      return m ? `###${line.slice(m[1].length)}` : line;
    })
    .join("\n");
}

/** Count card components (recursively by `tag`) to respect the 200-component budget. */
export function countTags(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((sum, n) => sum + countTags(n), 0);
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    let count = "tag" in obj ? 1 : 0;
    for (const key of Object.keys(obj)) if (key !== "tag") count += countTags(obj[key]);
    return count;
  }
  return 0;
}

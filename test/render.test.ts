import { describe, expect, it } from "vitest";
import {
  buildCard,
  buildFinalCard,
  countTags,
  downgradeHeadings,
  renderStatusText,
  splitMarkdown,
  footerElement,
  type RunPhase,
  type StatusStrip,
} from "../src/render.js";

describe("renderStatusText", () => {
  it("shows phase, model, elapsed and tokens in one line", () => {
    const strip: StatusStrip = { phase: "streaming", model: "zai/glm-4.6", elapsedMs: 12_340, tokens: { input: 1200, output: 340 }, turns: 3 };
    const text = renderStatusText(strip);
    expect(text).toContain("回复中");
    expect(text).toContain("zai/glm-4.6");
    expect(text).toContain("12s");
    expect(text).toContain("1.5k tok");
    expect(text).toContain("第 3 轮");
  });

  it("shows queue position only while queued", () => {
    expect(renderStatusText({ phase: "queued", elapsedMs: 0, queuePosition: 3 })).toBe("⏳ 排队中 · 前面还有 2 条");
    expect(renderStatusText({ phase: "queued", elapsedMs: 0, queuePosition: 1 })).toBe("⏳ 排队中 · 即将开始");
    expect(renderStatusText({ phase: "thinking", elapsedMs: 0, queuePosition: 3 })).not.toContain("前面");
  });

  it("formats durations humanely", () => {
    expect(renderStatusText({ phase: "done", elapsedMs: 420 })).toContain("420ms");
    expect(renderStatusText({ phase: "done", elapsedMs: 4_200 })).toContain("4.2s");
    expect(renderStatusText({ phase: "done", elapsedMs: 75_000 })).toContain("1m15s");
  });
});

describe("buildCard", () => {
  it("produces Card JSON 2.0 with streaming config and a status element", () => {
    const card = buildCard({ phase: "streaming", strip: { model: "m", elapsedMs: 5 }, answer: "hi" });
    expect(card.schema).toBe("2.0");
    expect(card.config.streaming_mode).toBe(true);
    expect(card.body.elements[0]).toMatchObject({ tag: "div", element_id: "status" });
    expect(card.body.elements.some((e) => (e as { element_id?: string }).element_id === "answer")).toBe(true);
    expect(countTags(card)).toBeLessThan(200);
  });

  it("final card has no streaming config and carries a summary", () => {
    const card = buildFinalCard({ phase: "done", strip: { elapsedMs: 5 }, answer: "# Result\nAll good" });
    expect((card.config as Record<string, unknown>).streaming_mode).toBeUndefined();
    expect((card.config as { summary: { content: string } }).summary.content).toBe("Result All good");
    expect(card.header.template).toBe("green");
    // The control buttons the caller passes survive into the final card; none passed, none drawn.
    expect(JSON.stringify(card)).not.toContain('"tag":"button"');
    expect(JSON.stringify(buildFinalCard({ phase: "done", buttons: [{ text: "🧠 模型", value: { action: "model" } }] }))).toContain('"action":"model"');
  });

  it("schema 2.0 constraints: no note/action wrappers, buttons inline with callback behavior", () => {
    const card = buildCard({ phase: "tool", strip: { elapsedMs: 5 }, buttons: [{ text: "stop", value: { action: "stop" } }] });
    const tags = JSON.stringify(card).match(/"tag":"([a-z_]+)"/g)!.map((t) => t.slice(7, -1));
    expect(tags).not.toContain("note");
    expect(tags).not.toContain("action");
    const btn = (card.body.elements as Array<Record<string, unknown>>).find((e) => e.tag === "button");
    expect(btn).toMatchObject({ element_id: "actions", behaviors: [{ type: "callback", value: { action: "stop" } }] });
    const footer = (card.body.elements as Array<Record<string, unknown>>).find((e) => e.element_id === "footer");
    expect(footer?.tag).toBe("markdown");
    expect(footer?.text_size).toBe("notation");
  });

  it("escapes markdown inside the footer so session names cannot break it", () => {
    const content = (footerElement({ origin: "terminal", sessionName: "fix_*glob* <x>" }) as { content: string }).content;
    expect(content).toContain("fix" + "\\_" + "\\*" + "glob" + "\\*" + " " + "\\<x\\>");
  });

  it("renders the buttons the caller passes in every phase; the caller drops ⏹ once settled", () => {
    const stop = [{ text: "stop", value: { action: "stop" } }];
    const controls = [{ text: "模型", value: { action: "model" } }];
    const hasButton = (c: object, action: string) => JSON.stringify(c).includes(`"action":"${action}"`);
    expect(hasButton(buildCard({ phase: "tool", strip: { elapsedMs: 5 }, buttons: stop }), "stop")).toBe(true);
    expect(hasButton(buildCard({ phase: "done", strip: { elapsedMs: 5 }, buttons: controls }), "stop")).toBe(false);
    expect(hasButton(buildCard({ phase: "done", strip: { elapsedMs: 5 }, buttons: controls }), "model")).toBe(true);
  });
});

describe("downgradeHeadings", () => {
  it("demotes H1/H2 outside code fences only", () => {
    const md = "# Title\n\n```md\n# stays\n```\n\n## Sub";
    expect(downgradeHeadings(md)).toBe("### Title\n\n```md\n# stays\n```\n\n### Sub");
  });
});

describe("splitMarkdown", () => {
  it("keeps short text whole", () => {
    expect(splitMarkdown("hello", 100)).toEqual({ head: "hello", tail: "" });
  });
  it("splits on paragraph boundary and balances fences", () => {
    const text = "```ts\n" + "const a = 1;\n".repeat(20) + "after the fence is still open";
    const { head, tail } = splitMarkdown(text, 150);
    expect(head.length).toBeLessThanOrEqual(160);
    expect(head.startsWith("```ts")).toBe(true);
    // head must be balanced (closed); tail re-opens the fence, so total fences = original + 2.
    expect((head.match(/```/g) ?? []).length % 2).toBe(0);
    const original = (text.match(/```/g) ?? []).length;
    expect((head.match(/```/g) ?? []).length + (tail.match(/```/g) ?? []).length).toBe(original + 2);
    expect(head + tail).toContain("after");
  });
});

describe("headerTitle / phase colors", () => {
  it("maps phases to templates", () => {
    const phases: RunPhase[] = ["queued", "starting", "thinking", "streaming", "tool", "done", "error", "aborted", "handoff"];
    const templates = phases.map((p) => buildCard({ phase: p, strip: { elapsedMs: 0 } }).header.template);
    expect(templates).toEqual(["grey", "blue", "blue", "blue", "blue", "green", "red", "grey", "grey"]);
  });
});

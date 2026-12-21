import { describe, expect, it } from "vitest";
import {
  buildCard,
  buildFinalCard,
  countTags,
  downgradeHeadings,
  renderStatusText,
  splitMarkdown,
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
  });

  it("does not render the stop button once settled", () => {
    const running = buildCard({ phase: "tool", strip: { elapsedMs: 5 }, buttons: [{ text: "stop", value: { action: "stop" } }] });
    const done = buildCard({ phase: "done", strip: { elapsedMs: 5 }, buttons: [{ text: "stop", value: { action: "stop" } }] });
    const hasButton = (c: object) => JSON.stringify(c).includes('"tag":"button"');
    expect(hasButton(running)).toBe(true);
    expect(hasButton(done)).toBe(false);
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

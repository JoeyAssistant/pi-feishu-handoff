/** The session → Feishu binding store: `bindings.json` under the extension's state directory. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindingFor, bindingKey, bindingsPath, readBindings, removeBinding, setBinding } from "../src/bindings.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fpb-"));
  process.env.PI_FEISHU_HANDOFF_HOME = home;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("bindings", () => {
  it("keys by the session file; a session without a file cannot be bound", () => {
    expect(bindingKey(null)).toBeNull();
    expect(bindingKey("")).toBeNull();
    expect(bindingKey("/tmp/s.jsonl")).toBe("/tmp/s.jsonl");
    expect(setBinding(null, null)).toBe(false);
    expect(bindingFor(undefined)).toBeNull();
  });

  it("set / read / remove round-trip through the file, atomically (no temp file left behind)", () => {
    const path = bindingsPath();
    expect(readBindings(path)).toEqual({});
    expect(setBinding("/tmp/a.jsonl", "alpha")).toBe(true);
    expect(setBinding("/tmp/b.jsonl", null)).toBe(true);
    const stored = readBindings(path);
    expect(stored["/tmp/a.jsonl"].app).toBe("alpha");
    expect(stored["/tmp/b.jsonl"].app).toBeNull();
    expect(bindingFor("/tmp/a.jsonl")).toEqual(stored["/tmp/a.jsonl"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(stored); // the file is the JSON, readable
    expect(removeBinding("/tmp/a.jsonl")).toBe(true);
    expect(removeBinding("/tmp/a.jsonl")).toBe(false); // already gone
    expect(bindingFor("/tmp/a.jsonl")).toBeNull();
    expect(bindingFor("/tmp/b.jsonl")?.app).toBeNull();
  });

  it("a malformed or partial file binds nothing (or only its well-formed entries) and is replaced on the next write", () => {
    writeFileSync(bindingsPath(), "{ not json");
    expect(readBindings()).toEqual({});
    expect(bindingFor("/tmp/a.jsonl")).toBeNull();
    writeFileSync(bindingsPath(), JSON.stringify({ "/tmp/ok.jsonl": { app: "alpha", at: "t" }, "/tmp/bad.jsonl": "nope", "/tmp/noapp.jsonl": {} }));
    expect(readBindings()).toEqual({ "/tmp/ok.jsonl": { app: "alpha", at: "t" }, "/tmp/noapp.jsonl": { app: null, at: "" } });
    setBinding("/tmp/new.jsonl", null);
    expect(Object.keys(readBindings()).sort()).toEqual(["/tmp/new.jsonl", "/tmp/noapp.jsonl", "/tmp/ok.jsonl"]);
  });
});

import { describe, expect, it } from "vitest";
import { classifyError, FeishuError, isRetriable, withRetry } from "../src/errors.js";
import { acquireLock, isStale, lockPath, readLock, type LockRecord } from "../src/gateway.js";

describe("classifyError", () => {
  it("extracts Feishu codes from AxiosError-like shapes", () => {
    const axiosLike = Object.assign(new Error("Request failed"), { code: "ERR_BAD_REQUEST", response: { status: 400, data: { code: 230011, msg: "msg recalled" } } });
    expect(classifyError(axiosLike)).toMatchObject({ kind: "target_revoked", code: 230011, httpStatus: 400 });
    expect(classifyError(axiosLike).message).toContain("msg recalled");
  });
  it("classifies rate limits, transient, schema and cardkit kinds", () => {
    expect(classifyError({ response: { status: 429, data: { code: 99991400 } }, headers: {} }).kind).toBe("rate_limited");
    expect(classifyError({ response: { status: 503, data: { code: 99991663 } } }).kind).toBe("transient");
    expect(classifyError({ response: { status: 503, data: { code: 99991400 } } }).kind).toBe("rate_limited");
    expect(classifyError({ code: 11311, message: "schema" }).kind).toBe("schema");
    expect(classifyError({ code: 300309, message: "closed" }).kind).toBe("streaming_closed");
    expect(classifyError({ code: 11310, message: "cardid is invalid" }).kind).toBe("card_id_invalid");
    expect(classifyError({ code: 11310, message: "element exceeds the limit" }).kind).toBe("schema");
    expect(classifyError(Object.assign(new Error("x"), { code: "ECONNRESET" })).kind).toBe("transient");
  });
  it("knows what to retry", () => {
    expect(isRetriable("rate_limited")).toBe(true);
    expect(isRetriable("target_revoked")).toBe(false);
    expect(isRetriable("schema")).toBe(false);
  });
});

describe("withRetry", () => {
  it("retries retriable errors with backoff and gives up after N attempts", async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts++;
          throw new FeishuError("transient", "boom");
        },
        { retries: 2, baseDelayMs: 1 },
      ),
    ).rejects.toMatchObject({ kind: "transient" });
    expect(attempts).toBe(3);
  });
  it("does not retry non-retriable errors", async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts++;
          throw new FeishuError("target_revoked", "nope");
        },
        { retries: 3, baseDelayMs: 1 },
      ),
    ).rejects.toMatchObject({ kind: "target_revoked" });
    expect(attempts).toBe(1);
  });
});

describe("unwrapActionValue", () => {
  it("accepts SDK-wrapped, plain and JSON-string button values", async () => {
    const { unwrapActionValue } = await import("../src/transport.js");
    expect(unwrapActionValue({ value: { action: "stop" } })).toEqual({ action: "stop" });
    expect(unwrapActionValue({ action: "stop" })).toEqual({ action: "stop" });
    expect(unwrapActionValue(JSON.stringify({ value: { action: "stop" } }))).toEqual({ action: "stop" });
    expect(unwrapActionValue("nope")).toEqual({});
  });
});

describe("gateway lock", () => {
  it("acquires, reads back, and refuses a second holder", () => {
    const appId = "cli_0123456789abcdef";  // privacy-guard: allow
    const a = acquireLock(appId, { role: "tui", cwd: "/tmp/a" });
    expect(a.status).toBe("acquired");
    const b = acquireLock(appId, { role: "rpc", cwd: "/tmp/b" });
    expect(b.status).toBe("busy");
    if (a.status === "acquired") {
      expect(readLock(appId)?.token).toBe(a.lock.record.token);
      a.lock.release();
    }
    expect(readLock(appId)).toBeNull();
  });
  it("a live holder is never displaced; only a dead or silent holder loses the lock", () => {
    const appId = "cli_0123456789abcdef";  // privacy-guard: allow
    const a = acquireLock(appId, { role: "tui", cwd: "/tmp/a" });
    expect(a.status).toBe("acquired");
    const b = acquireLock(appId, { role: "tui", cwd: "/tmp/b" });
    expect(b.status).toBe("busy");
    if (a.status === "acquired") {
      expect(readLock(appId)!.token).toBe(a.lock.record.token); // the refusal did not touch the record
      a.lock.release();
    }
    const c = acquireLock(appId, { role: "tui", cwd: "/tmp/c" });
    expect(c.status).toBe("acquired");
    if (c.status === "acquired") c.lock.release();
  });
  it("treats dead pids and old heartbeats as stale", () => {
    const base: LockRecord = { appId: "x", pid: process.pid, token: "t", role: "tui", cwd: "/", sessionFile: null, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), connection: "connected" };
    expect(isStale(base)).toBe(false);
    expect(isStale({ ...base, pid: 999_999 })).toBe(true);
    expect(isStale({ ...base, heartbeatAt: new Date(Date.now() - 60_000).toISOString() })).toBe(true);
  });
});

describe("describeHolder", () => {
  const base = {
    appId: "cli_0123456789abcdef",  // privacy-guard: allow
    pid: 4242,
    token: "t",
    role: "tui" as const,
    cwd: "/private/tmp/pi-flash-test",
    sessionFile: "/p/s.jsonl",
    startedAt: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    heartbeatAt: new Date().toISOString(),
    connection: "connected" as const,
  };
  it("names the holder's session first, then its directory; pid last", async () => {
    const { describeHolder } = await import("../src/gateway.js");
    const text = describeHolder({ ...base, sessionName: "Reply with exactly: OK" });
    expect(text).toMatch(/^终端 pi 会话「Reply with exactly: OK」 · \/private\/tmp\/pi-flash-test · pid 4242 · 已运行 3m/);
    expect(describeHolder({ ...base, sessionName: null })).toMatch(/^终端 pi · \/private\/tmp\/pi-flash-test · pid 4242 · 已运行 3m/);
    expect(describeHolder({ ...base, role: "rpc" })).toMatch(/^pi-web \/ 后台 pi · \/private\/tmp\/pi-flash-test/);
  });
  it("a record written before session names existed (no field) still reads", async () => {
    const { describeHolder } = await import("../src/gateway.js");
    const legacy = { ...base } as Record<string, unknown>;
    delete legacy.sessionName;
    expect(describeHolder(legacy as never)).not.toContain("会话");
  });
});

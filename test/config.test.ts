/**
 * Configuration resolution: which Feishu app a pi uses.
 *
 *   flag > env > project .pi/settings.json > ~/.pi/settings.json > apps/<name>.json | credentials.json
 *
 * A project binds to a bot by *name*; the secret never leaves the state directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home: string;
let project: string;

async function fresh() {
  vi.resetModules(); // config.ts resolves STATE_DIR / GLOBAL_SETTINGS at import
  return import("../src/config.js");
}

function settings(dir: string, feishuHandoff: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ ...extra, feishuHandoff }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fpcfg-"));
  project = mkdtempSync(join(tmpdir(), "fpcfg-proj-"));
  process.env.PI_FEISHU_HANDOFF_HOME = home;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe("loadConfig: app selection", () => {
  it("no app named → the default credentials file", async () => {
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ appId: "cli_default00000000", appSecret: "d" }));
    const { loadConfig } = await fresh();
    const cfg = loadConfig({ cwd: project, env: process.env });
    expect(cfg).toMatchObject({ appId: "cli_default00000000", appSecret: "d", app: null });
  });

  it("project `app` picks apps/<name>.json; the name is reported and other settings still apply", async () => {
    mkdirSync(join(home, "apps"), { recursive: true });
    writeFileSync(join(home, "apps", "alpha.json"), JSON.stringify({ appId: "cli_financial000000", appSecret: "f" }));
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ appId: "cli_default00000000", appSecret: "d" }));
    settings(project, { app: "alpha", mirrorTerminal: false });
    const { loadConfig, listApps } = await fresh();
    expect(listApps()).toEqual(["alpha"]);
    const cfg = loadConfig({ cwd: project, env: process.env });
    expect(cfg).toMatchObject({ appId: "cli_financial000000", appSecret: "f", app: "alpha", mirrorTerminal: false });
  });

  it("a flag or env var pins the id regardless of the named app", async () => {
    mkdirSync(join(home, "apps"), { recursive: true });
    writeFileSync(join(home, "apps", "alpha.json"), JSON.stringify({ appId: "cli_financial000000", appSecret: "f" }));
    settings(project, { app: "alpha" });
    const { loadConfig } = await fresh();
    expect(loadConfig({ cwd: project, env: process.env, flags: { appId: "cli_flag0000000000", appSecret: "x" } })).toMatchObject({ appId: "cli_flag0000000000" });
    expect(loadConfig({ cwd: project, env: { ...process.env, FEISHU_APP_ID: "cli_env00000000000" } })).toMatchObject({ appId: "cli_env00000000000" });
  });

  it("an unknown app name is an error that names the fix", async () => {
    settings(project, { app: "nope" });
    const { loadConfig } = await fresh();
    expect(() => loadConfig({ cwd: project, env: process.env })).toThrow(/没有名为「nope」/);
  });

  it("a malformed app file is an error, not a silent fallback to the default app", async () => {
    mkdirSync(join(home, "apps"), { recursive: true });
    writeFileSync(join(home, "apps", "broken.json"), JSON.stringify({ appId: "cli_broken00000000" }));
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ appId: "cli_default00000000", appSecret: "d" }));
    settings(project, { app: "broken" });
    const { loadConfig } = await fresh();
    expect(() => loadConfig({ cwd: project, env: process.env })).toThrow(/不是可用的应用文件/);
  });
});

describe("loadConfig: the `app` option (a session binding)", () => {
  it("undefined follows the settings, a name selects that app, null forces the default one", async () => {
    mkdirSync(join(home, "apps"), { recursive: true });
    writeFileSync(join(home, "apps", "alpha.json"), JSON.stringify({ appId: "cli_00000000000000f1", appSecret: "f" }));
    writeFileSync(join(home, "apps", "ops.json"), JSON.stringify({ appId: "cli_00000000000000a2", appSecret: "o" }));
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ appId: "cli_default00000000", appSecret: "d" }));
    settings(project, { app: "alpha" });
    const { loadConfig } = await fresh();
    expect(loadConfig({ cwd: project, env: process.env })).toMatchObject({ appId: "cli_00000000000000f1", app: "alpha" });
    expect(loadConfig({ cwd: project, env: process.env, app: "ops" })).toMatchObject({ appId: "cli_00000000000000a2", app: "ops" });
    expect(loadConfig({ cwd: project, env: process.env, app: null })).toMatchObject({ appId: "cli_default00000000", app: null });
  });
});

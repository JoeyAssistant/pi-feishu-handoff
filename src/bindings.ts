/**
 * Which sessions are bound to Feishu, and to which app.
 *
 * A binding is a property of *one session*, keyed by its session file. A pi that starts on that
 * session (a terminal resuming it, pi-web restoring it) connects by itself; other sessions in the
 * same directory are untouched and never compete for the bot. One bot serves one pi at a time,
 * so two sessions bound to the same app take turns — the second is refused until the first is off.
 *
 * File: `<STATE_DIR>/bindings.json` = `{ "<sessionFile>": { "app": string | null, "at": ISO } }`,
 * `app` null = the default app.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Binding {
  /** Named app under `apps/`, or null for the default app. */
  app: string | null;
  /** When the person bound the session. */
  at: string;
}

export type Bindings = Record<string, Binding>;

/** `<STATE_DIR>/bindings.json`; `stateDir` exists for tests. */
export function bindingsPath(stateDir = join(process.env.PI_FEISHU_HANDOFF_HOME ?? join(homedir(), ".pi", "agent", "feishu-handoff"))): string {
  return join(stateDir, "bindings.json");
}

/** A session file as a key: absolute, no trailing slash. Null for a session that has no file yet. */
export function bindingKey(sessionFile: string | null | undefined): string | null {
  if (!sessionFile) return null;
  const key = sessionFile.trim();
  return key ? join(key) : null;
}

export function readBindings(path = bindingsPath()): Bindings {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Bindings = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const app = (value as { app?: unknown }).app;
      const at = (value as { at?: unknown }).at;
      out[key] = { app: typeof app === "string" && app ? app : null, at: typeof at === "string" ? at : "" };
    }
    return out;
  } catch {
    // An unreadable file binds nothing; the next write replaces it.
    return {};
  }
}

/** Atomic replace: a reader never sees a half-written file. Returns the written map. */
export function writeBindings(bindings: Bindings, path = bindingsPath()): Bindings {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(bindings, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return bindings;
}

export function bindingFor(sessionFile: string | null | undefined, path = bindingsPath()): Binding | null {
  const key = bindingKey(sessionFile);
  return key ? readBindings(path)[key] ?? null : null;
}

/** Bind one session to an app. Returns false when the session has no file (nothing to key by). */
export function setBinding(sessionFile: string | null | undefined, app: string | null, path = bindingsPath()): boolean {
  const key = bindingKey(sessionFile);
  if (!key) return false;
  const bindings = readBindings(path);
  bindings[key] = { app, at: new Date().toISOString() };
  writeBindings(bindings, path);
  return true;
}

export function removeBinding(sessionFile: string | null | undefined, path = bindingsPath()): boolean {
  const key = bindingKey(sessionFile);
  if (!key) return false;
  const bindings = readBindings(path);
  if (!(key in bindings)) return false;
  delete bindings[key];
  writeBindings(bindings, path);
  return true;
}

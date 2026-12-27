/**
 * Gateway lock: exactly one pi process may hold the Feishu WebSocket for a given
 * appId. Feishu allows one long connection per app; two processes would split
 * inbound events between them and double-handle retries.
 *
 * Ownership is a JSON file written atomically with a heartbeat. A holder that
 * dies (pid gone) or goes silent (heartbeat stale) loses the lock automatically.
 * A live holder is never displaced: a second pi that tries to connect is told
 * who holds the bot and refused. One bot, one pi.
 *
 * All file operations are synchronous and tiny; the lock file is rewritten at
 * most once per HEARTBEAT_MS.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "./config.js";

export const LOCK_DIR = STATE_DIR;
export const HEARTBEAT_MS = 5_000;
export const STALE_MS = 20_000;

export type HolderRole = "tui" | "rpc" | "print" | "json" | "unknown";

export interface LockRecord {
  appId: string;
  pid: number;
  /** Random per-acquisition token. Whoever wrote the current token owns the lock. */
  token: string;
  role: HolderRole;
  cwd: string;
  sessionFile: string | null;
  /** What the holder's session is called, when the person gave it a name. */
  sessionName: string | null;
  startedAt: string;
  heartbeatAt: string;
  connection: "starting" | "connected" | "reconnecting" | "disconnected";
}

export interface LockEvents {
  /** We lost the lock to someone else (token changed) or our record was removed. */
  onLost?: (reason: "taken-over" | "removed") => void;
}

export interface GatewayLock {
  readonly record: LockRecord;
  readonly path: string;
  /** Refresh heartbeat (and connection state). Resolves false when we no longer own the lock. */
  heartbeat(connection?: LockRecord["connection"]): boolean;
  /** Update the session this holder is serving (kept in the record so the other side can follow it). */
  setSession(sessionFile: string | null): void;
  /** Release cleanly: remove the record if it is still ours. */
  release(): void;
  /** Start the background heartbeat; returns a stop function. */
  start(events?: LockEvents): () => void;
}

export function lockPath(appId: string): string {
  return join(LOCK_DIR, `gateway-${appId}.json`);
}

export function readLock(appId: string): LockRecord | null {
  const path = lockPath(appId);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as LockRecord;
    if (!parsed || typeof parsed.pid !== "number" || typeof parsed.token !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isStale(record: LockRecord, now = Date.now()): boolean {
  if (!isProcessAlive(record.pid)) return true;
  const beat = Date.parse(record.heartbeatAt);
  if (!Number.isFinite(beat)) return true;
  return now - beat > STALE_MS;
}

function writeAtomic(path: string, data: object): void {
  mkdirSync(LOCK_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data));
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export type AcquireResult =
  | { status: "acquired"; lock: GatewayLock }
  | { status: "busy"; holder: LockRecord };

export interface AcquireOptions {
  role: HolderRole;
  cwd: string;
  sessionFile?: string | null;
  sessionName?: string | null;
}

/**
 * Acquire the gateway lock for an appId. Fails fast with `busy` while a live
 * holder exists; a dead or silent holder's record is simply overwritten.
 */
export function acquireLock(appId: string, options: AcquireOptions): AcquireResult {
  const path = lockPath(appId);
  const existing = readLock(appId);
  if (existing && existing.token && !isStale(existing)) {
    return { status: "busy", holder: existing };
  }
  const record: LockRecord = {
    appId,
    pid: process.pid,
    token: randomToken(),
    role: options.role,
    cwd: options.cwd,
    sessionFile: options.sessionFile ?? null,
    sessionName: options.sessionName?.trim() || null,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    connection: "starting",
  };
  writeAtomic(path, record);
  return { status: "acquired", lock: makeLock(record, path) };
}

function makeLock(record: LockRecord, path: string): GatewayLock {
  const owns = (): boolean => {
    const current = readLock(record.appId);
    return !!current && current.token === record.token;
  };
  return {
    record,
    path,
    heartbeat(connection) {
      if (!owns()) return false;
      if (connection) record.connection = connection;
      record.heartbeatAt = new Date().toISOString();
      writeAtomic(path, record);
      return true;
    },
    setSession(sessionFile) {
      if (!owns()) return;
      record.sessionFile = sessionFile;
      record.heartbeatAt = new Date().toISOString();
      writeAtomic(path, record);
    },
    release() {
      if (owns()) {
        try {
          unlinkSync(path);
        } catch {
          /* already gone */
        }
      }
    },
    start(events) {
      let stopped = false;
      let lostReported = false;
      const beat = (): void => {
        if (stopped) return;
        if (!owns()) {
          stopped = true;
          if (!lostReported) {
            lostReported = true;
            events?.onLost?.(readLock(record.appId) ? "taken-over" : "removed");
          }
          return;
        }
        record.heartbeatAt = new Date().toISOString();
        writeAtomic(path, record);
      };
      const timer = setInterval(beat, HEARTBEAT_MS);
      timer.unref?.();
      beat();
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    },
  };
}

function randomToken(): string {
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Who holds the bot, in the terms a person recognises: the session's name first, then its directory. */
export function describeHolder(record: LockRecord): string {
  const age = Math.max(0, Math.round((Date.parse(record.startedAt) - Date.now()) / -1000));
  const role = record.role === "tui" ? "终端 pi" : record.role === "rpc" ? "pi-web / 后台 pi" : `pi (${record.role})`;
  const who = record.sessionName ? `${role} 会话「${record.sessionName}」` : role;
  return `${who} · ${record.cwd} · pid ${record.pid} · 已运行 ${formatDuration(age * 1000)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${(ms / 1000).toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

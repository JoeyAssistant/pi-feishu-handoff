/**
 * Configuration loading with a strict precedence and a secure default home.
 *
 *   CLI flag  >  env var  >  project .pi/settings.json  >  ~/.pi/agent/settings.json  >  app file / credentials file
 *
 * Secrets live in the state directory, never in a repository: the default app in
 * `~/.pi/agent/feishu-handoff/credentials.json` (0600), and any number of named apps in
 * `~/.pi/agent/feishu-handoff/apps/<name>.json`. A project picks a bot by *name* —
 * `"feishuHandoff": { "app": "alpha" }` in its `.pi/settings.json` — so the binding
 * "this directory ↔ that Feishu app" is visible without exposing a secret.
 * `${ENV_VAR}` interpolation is supported in settings files so secrets can stay out of JSON entirely.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type FeishuDomain = "feishu" | "lark";

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  /** Name of the app file this config came from; null = the default credentials file. */
  app: string | null;
  domain: FeishuDomain;
  /** open_ids allowed to drive the bot. Empty = bind to the first person who messages (owner). */
  allowlist: string[];
  /** Chats that mirror terminal-originated turns even if they never messaged the bot. */
  mirrorChatIds: string[];
  /** Group chats require @mention unless listed here. */
  openGroupChatIds: string[];
  /** Seconds a run may stream before we mark it long-running in the status line. */
  longRunningSeconds: number;
  /** Stream flush interval in ms (clamped 80–2000). */
  flushIntervalMs: number;
  /** Max chars per CardKit element before rolling over to a new card (≤ 30000). */
  maxElementChars: number;
  /** Show thinking blocks in the Feishu transcript. */
  showThinking: boolean;
  /** Mirror terminal-originated replies to the bound Feishu chat (💻 来自终端). Default true. */
  mirrorTerminal: boolean;
  /** Mirror agent-originated runs (custom messages injected by extensions such as pi-mesh) to the bound chat with a 🤖 badge. Default false. */
  mirrorAgentRuns: boolean;
  /** Reply language for Feishu-originated prompts (empty = no instruction). Default "zh-CN". */
  language: string;
  /** Mobile-friendly brevity instruction for Feishu-originated prompts. */
  mobileStyle: boolean;
}

const LEGACY_STATE_DIR = join(homedir(), ".pi", "agent", "feishu-pro");
/**
 * State root (`~/.pi/agent/feishu-handoff`). Override with PI_FEISHU_HANDOFF_HOME
 * for tests or multiple instances. Migrates the pre-rename `feishu-pro` directory once.
 */
function resolveStateDir(): string {
  const custom = process.env.PI_FEISHU_HANDOFF_HOME;
  if (custom) return custom;
  const dir = join(homedir(), ".pi", "agent", "feishu-handoff");
  if (!process.env.VITEST) {
    try {
      if (!existsSync(dir) && existsSync(LEGACY_STATE_DIR)) renameSync(LEGACY_STATE_DIR, dir);
    } catch {
      /* leave as is; the old dir keeps working if rename is impossible */
    }
  }
  return existsSync(dir) || !existsSync(LEGACY_STATE_DIR) ? dir : LEGACY_STATE_DIR;
}
export const STATE_DIR = resolveStateDir();
export const CREDENTIALS_FILE = join(STATE_DIR, "credentials.json");
/** Named apps: one JSON file per Feishu app, `<STATE_DIR>/apps/<name>.json` = `{ appId, appSecret }`. */
export const APPS_DIR = join(STATE_DIR, "apps");
const APP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/;

const GLOBAL_SETTINGS = process.env.PI_FEISHU_HANDOFF_HOME ? join(process.env.PI_FEISHU_HANDOFF_HOME, "settings.json") : join(homedir(), ".pi", "agent", "settings.json");

type RawSettings = Record<string, unknown>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Read the `feishuHandoff` object from a settings.json file, interpolating `${ENV}` / `${ENV:-fallback}`. */
export function readSettingsSection(path: string, key = "feishuHandoff"): RawSettings {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  const section = (parsed as Record<string, unknown>)?.[key];
  if (section === undefined || section === null) return {};
  if (typeof section !== "object" || Array.isArray(section)) throw new ConfigError(`${path}: "${key}" must be an object`);
  return interpolate(section, process.env) as RawSettings;
}

function interpolate(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z_][A-Z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => env[name] ?? fallback ?? "");
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, env));
  if (value && typeof value === "object") {
    const out: RawSettings = {};
    for (const [k, v] of Object.entries(value as RawSettings)) out[k] = interpolate(v, env);
    return out;
  }
  return value;
}

/** Names of the apps configured under `apps/` (file names without `.json`). */
export function listApps(): string[] {
  if (!existsSync(APPS_DIR)) return [];
  try {
    return readdirSync(APPS_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .filter((n) => APP_NAME_RE.test(n))
      .sort();
  } catch {
    return [];
  }
}

/** Read `apps/<name>.json`; a missing or malformed file is a ConfigError that names the fix. */
export function readAppFile(name: string, dir = APPS_DIR): RawSettings {
  if (!APP_NAME_RE.test(name)) {
    throw new ConfigError(`飞书应用名「${name}」不合法：只能用小写字母、数字、连字符、下划线`);
  }
  const path = join(dir, `${name}.json`);
  if (!existsSync(path)) {
    const known = listApps();
    throw new ConfigError(`没有名为「${name}」的飞书应用。${known.length ? `已有的：${known.join(", ")}。` : ""}在 ${dir}/ 下新建 ${name}.json：{"appId":"cli_xxx","appSecret":"xxx"}（权限 0600）`);
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const out = typeof parsed === "object" && parsed !== null ? (parsed as RawSettings) : {};
    if (!asString(out.appId) || !asString(out.appSecret)) throw new Error("missing appId/appSecret");
    return out;
  } catch (error) {
    throw new ConfigError(`${path} 不是可用的应用文件（需要 appId 与 appSecret）：${(error as Error).message}`);
  }
}

export function readCredentialsFile(path = CREDENTIALS_FILE): RawSettings {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as RawSettings) : {};
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
}

/** Persist credentials to the 0600 credentials file (atomic write). */
export function writeCredentialsFile(credentials: { appId: string; appSecret: string }, path = CREDENTIALS_FILE): void {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(credentials, null, 2) + "\n");
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

const asString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const asStringArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : []);
const asBool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
const clamp = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
  return Math.min(max, Math.max(min, n));
};

export interface LoadOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Values supplied via CLI flags (`--feishu-app-id` …). Highest precedence. */
  flags?: { appId?: string; appSecret?: string; domain?: string };
  /**
   * Which app to use, regardless of any `app` in the settings: a name selects `apps/<name>.json`,
   * `null` forces the default app, `undefined` follows the settings (project, then global).
   * A session binding passes its own app here.
   */
  app?: string | null;
}

export function loadConfig(options: LoadOptions = {}): FeishuConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const key = env.FEISHU_HANDOFF_SETTINGS_KEY ?? "feishuHandoff";

  const globalSettings = readSettingsSection(GLOBAL_SETTINGS, key);
  const projectSettings = readSettingsSection(join(cwd, ".pi", "settings.json"), key);

  // Which app: a flag / env pins the id itself; otherwise a *name* (project, then global) selects
  // `apps/<name>.json`; no name = the default credentials file. The app file is the lowest layer.
  const appName = options.app !== undefined
    ? options.app
    : asString(projectSettings.app ?? globalSettings.app ?? projectSettings.app_name ?? globalSettings.app_name) || null;
  const appFile = appName ? readAppFile(appName) : {};
  const credentials = appName ? {} : readCredentialsFile();
  const merged: RawSettings = { ...appFile, ...credentials, ...globalSettings, ...projectSettings };
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const v = asString(merged[k]);
      if (v) return v;
    }
    return "";
  };

  const appId = options.flags?.appId || env.FEISHU_APP_ID || pick("appId", "app_id");
  const appSecret = options.flags?.appSecret || env.FEISHU_APP_SECRET || pick("appSecret", "app_secret");
  const domainRaw = (options.flags?.domain || env.FEISHU_DOMAIN || pick("domain") || "feishu").toLowerCase();
  const domain: FeishuDomain = domainRaw === "lark" ? "lark" : "feishu";

  const cfg: FeishuConfig = {
    appId,
    appSecret,
    app: appName,
    domain,
    allowlist: asStringArray(merged.allowlist ?? merged.allowedOpenIds ?? merged.allowed_open_ids),
    mirrorChatIds: asStringArray(merged.mirrorChatIds ?? merged.mirror_chat_ids),
    openGroupChatIds: asStringArray(merged.openGroupChatIds ?? merged.open_group_chat_ids),
    longRunningSeconds: clamp(merged.longRunningSeconds ?? merged.long_running_seconds, 90, 10, 3600),
    flushIntervalMs: clamp(merged.flushIntervalMs ?? merged.flush_interval_ms, 200, 80, 2000),
    maxElementChars: clamp(merged.maxElementChars ?? merged.max_element_chars, 28_000, 1000, 30_000),
    showThinking: asBool(merged.showThinking ?? merged.show_thinking, false),
    mirrorTerminal: asBool(merged.mirrorTerminal ?? merged.mirror_terminal, true),
    mirrorAgentRuns: asBool(merged.mirrorAgentRuns ?? merged.mirror_agent_runs, false),
    language: typeof merged.language === "string" ? merged.language.trim() : "zh-CN",
    mobileStyle: asBool(merged.mobileStyle ?? merged.mobile_style, true),
  };
  return cfg;
}

/** Throw a helpful message when credentials are missing or malformed. */
export function assertConfigured(cfg: FeishuConfig): void {
  if (!cfg.appId || !cfg.appSecret) {
    throw new ConfigError(
      "缺少飞书凭证。任选一种方式配置：\n" +
        `  1) 默认应用写入 ${CREDENTIALS_FILE}（推荐，权限 0600）：{"appId":"cli_xxx","appSecret":"xxx"}\n` +
        `  1b) 多个应用：每个写到 ${APPS_DIR}/<名字>.json，项目 .pi/settings.json 里写 "feishuHandoff": {"app": "<名字>"}\n` +
        '  2) ~/.pi/agent/settings.json 增加 "feishuHandoff": {"appId":"cli_xxx","appSecret":"xxx"}（支持 ${ENV} 插值）\n' +
        "  3) 环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET",
    );
  }
  if (!APP_ID_RE.test(cfg.appId)) {
    throw new ConfigError(`appId 格式不对（应为 cli_ + 16 位十六进制）：${mask(cfg.appId)}`);
  }
}

export function maskSecret(value: string | undefined): string {
  if (!value) return "(empty)";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}…${value.slice(-2)}`;
}

export const mask = (value: string) => (value.length <= 8 ? "****" : `${value.slice(0, 6)}…${value.slice(-2)}`);

/**
 * Live smoke test: runs the real extension inside the real pi (rpc mode),
 * performs /feishu start, waits for the WebSocket to connect, prints status,
 * then shuts down. Usage: npx tsx scripts/smoke.ts
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";

const PI = join(homedir(), ".pi", "agent", "bin", "pi");
const EXT = new URL("../src/index.ts", import.meta.url).pathname;
const cwd = process.argv[2] ?? process.cwd();

const child = spawn(PI, ["--mode", "rpc", "--no-skills", "--no-prompt-templates", "-e", EXT, "-c"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

child.stderr.on("data", (d) => process.stderr.write(`[pi stderr] ${d}`));
child.stdout.on("data", (d) => {
  buf += d.toString();
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      log("[pi stdout]", line.slice(0, 200));
      continue;
    }
    handle(msg);
  }
});
child.stdin.on("error", () => {});

const send = (cmd: object) => child.stdin.write(JSON.stringify(cmd) + "\n");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let started = false;
async function handle(msg: any) {
  if (msg.type === "extension_ui_request") {
    log(`[ui:${msg.method}]`, msg.message ?? msg.title ?? "");
    if (msg.method === "notify") {
      // notify is fire-and-forget in rpc; still ack if an id is present
    }
    send({ type: "extension_ui_response", id: msg.id, response: { action: "accept", value: undefined } });
    if (typeof msg.message === "string" && msg.message.includes("飞书已连接")) started = true;
  }
  if (msg.type === "response" && msg.command === "get_state") {
    log("state:", JSON.stringify({ model: msg.data?.model?.id, sessionFile: msg.data?.sessionFile, isStreaming: msg.data?.isStreaming }));
  }
  if (msg.type === "response" && msg.command === "prompt") {
    log("prompt response:", JSON.stringify(msg).slice(0, 200));
  }
}

(async () => {
  await sleep(2500);
  send({ type: "get_state", id: "s1" });
  await sleep(500);
  log("→ /feishu start");
  send({ id: "c1", type: "prompt", message: "/feishu start" });
  // wait for connection
  const t0 = Date.now();
  while (!started && Date.now() - t0 < 30_000) await sleep(250);
  log(started ? "✅ /feishu start reported connected" : "❌ not connected within 30s");
  const lock = join(homedir(), ".pi", "agent", "feishu-handoff");
  const lockFile = existsSync(lock) && (await import("node:fs")).readdirSync(lock).find((f) => f.startsWith("gateway-"));
  if (lockFile) log("lock:", readFileSync(join(lock, lockFile), "utf8"));
  // keep alive a bit to confirm the WS stays connected, then shut down
  await sleep(4000);
  send({ id: "c2", type: "prompt", message: "/feishu status" });
  await sleep(1500);
  child.stdin.end();
  await sleep(1500);
  child.kill("SIGTERM");
  process.exit(started ? 0 : 1);
})();

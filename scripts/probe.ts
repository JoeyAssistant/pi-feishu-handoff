/**
 * Connectivity probe: verifies credentials, scopes, WebSocket and CardKit
 * without needing the full extension. Run: npx tsx scripts/probe.ts
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const creds = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "feishu-handoff", "credentials.json"), "utf8"));
const client = new Lark.Client({ appId: creds.appId, appSecret: creds.appSecret, appType: Lark.AppType.SelfBuild, domain: Lark.Domain.Feishu, loggerLevel: Lark.LoggerLevel.warn });

async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    const r = await fn();
    console.log(`✅ ${name}`, typeof r === "object" ? JSON.stringify(r).slice(0, 300) : r ?? "");
    return r;
  } catch (e) {
    const err = e as { response?: { status?: number; data?: unknown }; message?: string; code?: unknown };
    console.log(`❌ ${name}: HTTP ${err.response?.status ?? "-"} ${JSON.stringify(err.response?.data ?? err.message).slice(0, 300)}`);
    return undefined;
  }
}

(async () => {
  console.log("appId:", creds.appId.slice(0, 8) + "…");
  const bot = await step("bot.info (bot open_id)", async () => {
    const r = (await client.request({ url: "/open-apis/bot/v3/info", method: "GET" })) as { bot?: { open_id?: string; app_name?: string } };
    return r.bot;
  });
  await step("im.chat.list (chats the bot is in)", async () => {
    const r = await client.im.chat.list({ params: { page_size: 20 } });
    return (r.data?.items ?? []).map((c) => ({ chat_id: c.chat_id, name: c.name, chat_mode: c.chat_mode, chat_type: c.chat_type }));
  });
  await step("scopes (application scope list)", async () => {
    const r = (await client.request({ url: "/open-apis/application/v6/scopes", method: "GET" })) as { scopes?: string[] };
    return r.scopes;
  });
  await step("cardkit.card.create (CardKit write)", async () => {
    const r = await client.cardkit.v1.card.create({ data: { type: "card_json", data: JSON.stringify({ schema: "2.0", config: { update_multi: true, streaming_mode: true }, body: { elements: [{ tag: "markdown", element_id: "probe", content: "probe" }] } }) } });
    const id = r.data?.card_id;
    if (!id) throw new Error("no card_id: " + JSON.stringify(r));
    await client.cardkit.v1.cardElement.content({ path: { card_id: id, element_id: "probe" }, data: { content: "probe-ok", sequence: 1, uuid: "u1" } });
    await client.cardkit.v1.card.settings({ path: { card_id: id }, data: { settings: JSON.stringify({ config: { streaming_mode: false } }), sequence: 2, uuid: "u2" } });
    return { card_id: id, element_update: "ok", settings_update: "ok" };
  });

  // WebSocket: wait up to 20s for the handshake.
  const wsResult = await new Promise<"ready" | "timeout" | "error">((resolve) => {
    const ws = new Lark.WSClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      domain: Lark.Domain.Feishu,
      loggerLevel: Lark.LoggerLevel.warn,
      autoReconnect: true,
      handshakeTimeoutMs: 15_000,
      onReady: () => resolve("ready"),
      onError: (e) => {
        console.log("   ws error:", e.message);
        resolve("error");
      },
    });
    ws.start({ eventDispatcher: new Lark.EventDispatcher({}).register({ "im.message.receive_v1": async () => {} }) });
    setTimeout(() => resolve("timeout"), 20_000);
  });
  console.log(wsResult === "ready" ? "✅ WebSocket long connection: ready" : `❌ WebSocket: ${wsResult}`);
  console.log("bot open_id:", bot?.open_id);
  setTimeout(() => process.exit(0), 500);
})();

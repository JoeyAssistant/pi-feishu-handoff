/**
 * Probe 2: streaming_mode via im.message.create + im.message.patch (no cardkit API).
 * Tests whether the client renders a typewriter effect without cardkit:card:write.
 * Usage: npx tsx scripts/probe2.ts <oc_chat_id>
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { buildCard } from "../src/render.js";

const chatId = process.argv[2];
if (!chatId) { console.error("usage: npx tsx scripts/probe2.ts <oc_chat_id>"); process.exit(1); }
const creds = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "feishu-handoff", "credentials.json"), "utf8"));
const client = new Lark.Client({ appId: creds.appId, appSecret: creds.appSecret, appType: Lark.AppType.SelfBuild, domain: Lark.Domain.Feishu, loggerLevel: Lark.LoggerLevel.warn });

const t0 = Date.now();
const text = "这是一条**流式**测试。\n\n- 状态栏实时更新\n- 正文打字机出现\n- 完成后变绿\n\n```ts\nconst run = router.beginRun(ctx, footerFor);\n```";
const card = (n: number, phase: "streaming" | "done") => buildCard({
  phase, strip: { elapsedMs: Date.now() - t0, model: "zai/glm-5.3", tokens: phase === "done" ? { input: 1200, output: 340 } : undefined, turns: 1 },
  answer: text.slice(0, n) || " ", tools: [], footer: { origin: "feishu" }, buttons: phase === "streaming" ? [{ text: "⏹ 停止", type: "danger", value: { action: "stop" } }] : [],
});

(async () => {
  let messageId = "";
  try {
    const r = await client.im.message.create({ params: { receive_id_type: "chat_id" }, data: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card(0, "streaming")) } });
    messageId = r.data?.message_id ?? "";
    console.log("✅ create:", messageId);
  } catch (e) { const err = e as any; console.log("❌ create:", err.response?.data?.code, (err.response?.data?.msg ?? err.message).slice(0, 300)); process.exit(1); }
  for (let i = 1; i <= text.length; i += 2) {
    try { await client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card(i, "streaming")) } }); }
    catch (e) { const err = e as any; console.log("❌ patch:", err.response?.data?.code, (err.response?.data?.msg ?? err.message).slice(0, 300)); process.exit(1); }
    await new Promise((r) => setTimeout(r, 50));
  }
  const final = card(text.length, "done");
  (final.config as any).streaming_mode = false;
  (final.config as any).summary = { content: "流式测试完成" };
  await client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(final) } });
  console.log("✅ final patched in", Date.now() - t0, "ms");
})();

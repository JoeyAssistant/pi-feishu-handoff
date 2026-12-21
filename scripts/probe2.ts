/**
 * Probe 2: can we stream without cardkit:card:write?
 * Tries im.message.create with a streaming_mode card (no card entity) and
 * patches it with im.message.patch, which only needs im:message permissions.
 * Needs a chat to send to; pass it as argv[2] (oc_...).
 */
import * as Lark from "@larksuiteoapi/node-sdk";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const chatId = process.argv[2];
if (!chatId) {
  console.error("usage: npx tsx scripts/probe2.ts <oc_chat_id>");
  process.exit(1);
}
const creds = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "feishu-pro", "credentials.json"), "utf8"));
const client = new Lark.Client({ appId: creds.appId, appSecret: creds.appSecret, appType: Lark.AppType.SelfBuild, domain: Lark.Domain.Feishu, loggerLevel: Lark.LoggerLevel.warn });

const card = (text: string) => ({
  schema: "2.0",
  config: { update_multi: true, streaming_mode: true, streaming_config: { print_frequency_ms: { default: 50 }, print_step: { default: 1 } } },
  header: { template: "blue", title: { tag: "plain_text", content: "Pi · 回复中" } },
  body: { elements: [
    { tag: "div", text: { tag: "plain_text", content: "🧠 思考中 · zai/glm-4.6 · 0.4s · 0 tok" }, text_size: "notation" },
    { tag: "hr" },
    { tag: "markdown", content: text },
    { tag: "note", elements: [{ tag: "plain_text", content: "📱 来自飞书 · 会话 abcdef12" }] },
  ] },
});

(async () => {
  let messageId = "";
  try {
    const r = await client.im.message.create({ params: { receive_id_type: "chat_id" }, data: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card(" ")) } });
    messageId = r.data?.message_id ?? "";
    console.log("✅ create streaming card:", messageId, "code", r.code);
  } catch (e) {
    const err = e as { response?: { status?: number; data?: { code?: number; msg?: string } }; message?: string };
    console.log("❌ create:", err.response?.status, err.response?.data?.code, (err.response?.data?.msg ?? err.message).slice(0, 400));
    process.exit(1);
  }
  const text = "你好，这是一条逐字流式测试。\n\n- 第一，状态栏会实时更新\n- 第二，正文会打字机式出现\n- 第三，完成后卡片变为绿色";
  for (let i = 1; i <= text.length; i += 3) {
    try {
      await client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card(text.slice(0, i))) } });
    } catch (e) {
      const err = e as { response?: { data?: { code?: number; msg?: string } } };
      console.log("❌ patch:", err.response?.data?.code, (err.response?.data?.msg ?? "").slice(0, 200));
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  const final = card(text);
  final.config.streaming_mode = false;
  (final.config as Record<string, unknown>).summary = { content: "逐字流式测试完成" };
  final.header = { template: "green", title: { tag: "plain_text", content: "Pi" } };
  final.body.elements[0] = { tag: "div", text: { tag: "plain_text", content: "✅ 完成 · zai/glm-4.6 · 3.1s · 1.2k tok" }, text_size: "notation" };
  await client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(final) } });
  console.log("✅ patched to final");
})();

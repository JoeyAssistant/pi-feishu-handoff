import * as Lark from "@larksuiteoapi/node-sdk";
import { readFileSync } from "node:fs";
import { homedir } from "node:os"; import { join } from "node:path";
import { buildFinalCard, buildCard } from "../src/render.ts";
const c = JSON.parse(readFileSync(join(homedir(), ".pi/agent/feishu-handoff/credentials.json"),"utf8"));
const client = new Lark.Client({ appId: c.appId, appSecret: c.appSecret, appType: Lark.AppType.SelfBuild, domain: Lark.Domain.Feishu, loggerLevel: Lark.LoggerLevel.warn });
const chat = "oc_12416e42917251d914a79d01fc705d10";
const which = process.argv[2] ?? "final";
const base = {
  strip: { elapsedMs: 12340, model: "zai-coding-cn/glm-5.3", tokens: { input: 1200, output: 340, cacheRead: 800 }, turns: 3, toolsCount: 5 },
  answer: "pi-feishu-handoff 已就位。\n\n- ✅ WebSocket 长连接：已建立\n- ⚠️ CardKit 权限：缺 `cardkit:card:write`（当前为静态卡模式）\n\n```ts\nconst run = router.beginRun(ctx, footerFor);\n```\n\n醒来后：**直接私聊我**，说句话就算绑定 Owner。",
  tools: [
    { name: "read", summary: "src/index.ts", status: "done", durationMs: 8 },
    { name: "bash", summary: "npm test", status: "done", durationMs: 1240 },
  ],
  footer: { origin: "terminal", sessionName: "pi-feishu-handoff 开发", cwd: "/Users/wentao.zhuo/Workspace/repos/JoeyAssistant/pi-feishu-handoff" },
};
const card = which === "final" ? buildFinalCard({ phase: "done", ...base }) : buildCard({ phase: "tool", ...base, buttons: [{ text: "⏹ 停止", type: "danger", value: { action: "stop" } }] });
(async () => {
  try {
    const r = await client.im.message.create({ params: { receive_id_type: "chat_id" }, data: { receive_id: chat, msg_type: "interactive", content: JSON.stringify(card) } });
    console.log("✅", which, "card sent:", r.data?.message_id, "code", r.code);
  } catch (e: any) {
    console.log("❌", which, "send:", e.response?.status, e.response?.data?.code, (e.response?.data?.msg ?? e.message).slice(0, 400));
  }
})();

// 真实冒烟（基于构建产物 dist/）
import { fetchRoomExtract } from "../dist/protocols/huya/extract.js";
import { HuyaDanmuClient } from "../dist/protocols/huya/danmu.js";

const room = process.argv[2] || "kpl";
console.log(`[smoke] probing room: ${room}`);
const ext = await fetchRoomExtract(room);
console.log(`[smoke] extract: uid=${ext.yyuid} tid=${ext.topsid} sid=${ext.subsid}`);
console.log(`[smoke] living=${ext.living} owner=${ext.ownerName} title=${ext.roomTitle}`);

const ctx = { liveStatusProbe: async () => ({ living: ext.living }), log: {
  info: (...a) => console.log("[cli]", ...a),
  warn: (...a) => console.warn("[cli]", ...a),
  error: (...a) => console.error("[cli]", ...a),
} };
const client = new HuyaDanmuClient({ roomId: room, extract: ext, ctx, sessionStartAt: Date.now() });
const counts = { chat: 0, gift: 0, online: 0, enter: 0, other: 0 };
client.on("event", (e) => {
  if (counts[e.type] !== undefined) counts[e.type]++;
  else counts.other++;
  if (counts.chat <= 3 && e.type === "chat") {
    console.log(`[smoke] chat: ${e.uname}: ${e.chat?.text} color=${e.chat?.color}`);
  }
  if (e.type === "online" && counts.online <= 2) console.log(`[smoke] online: ${e.online?.count}`);
});
client.on("connection", (c) => console.log(`[smoke] ws ${c ? "connected" : "disconnected"}`));
await client.start();
await new Promise((r) => setTimeout(r, 30_000));
await client.stop();
console.log("[smoke] 30s counts:", JSON.stringify(counts));
console.log("[smoke] health:", JSON.stringify(client.health));
process.exit(0);

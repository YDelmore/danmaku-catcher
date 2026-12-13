// 端到端冒烟：RoomLoop + Session 完整链路，录 90 秒然后检查产物
import { loadConfig } from "../dist/core/config.js";
import { RoomLoop } from "../dist/core/roomLoop.js";
import { HuyaPlatform } from "../dist/protocols/huya/index.js";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const room = process.argv[2] || "1995";
const root = "E:/project/danmaku-catcher/.smoke-out";
const log = {
  info: (...a) => console.log("[loop]", ...a),
  warn: (...a) => console.warn("[loop]", ...a),
  error: (...a) => console.error("[loop]", ...a),
};

const cfg = {
  platform: "huya",
  roomId: room,
  enabled: true,
  storageRoot: root,
  saveRaw: true,
  flushIntervalMs: 3000,          // 冒烟加速：3s 批量
  statsIntervalMs: 5000,          // 冒烟加速：5s 统计
  shortSessionMin: 5,
  shortSessionMsgs: 1,            // 冒烟放宽：>=1 条即不回收
  openConfirmPolls: 1,            // 冒烟加速：一次探测即开录
  probeIntervalMs: 10_000,
  closeConfirmSec: 30,
  probeFailTolerance: 10,
  log,
};
const platform = new HuyaPlatform();
const loop = new RoomLoop(cfg, platform);
void loop.start();

await new Promise((r) => setTimeout(r, 90_000));
console.log("[e2e] stopping...");
await loop.requestStop();
await new Promise((r) => setTimeout(r, 2000));

// 检查产物
const roomDir = join(root, "huya", room);
if (existsSync(roomDir)) {
  for (const f of readdirSync(roomDir)) {
    const p = join(roomDir, f);
    const st = statSync(p);
    console.log(`[e2e] ${f} ${st.size}B`);
  }
  const xml = readdirSync(roomDir).find((f) => f.endsWith(".xml"));
  if (xml) {
    const content = readFileSync(join(roomDir, xml), "utf8");
    const dCount = (content.match(/<d p=/g) ?? []).length;
    console.log(`[e2e] XML: ${dCount} 条弹幕, closed=${content.trimEnd().endsWith("</i>")}`);
  }
  const stats = readdirSync(roomDir).find((f) => f.endsWith(".stats.json"));
  if (stats) {
    const s = JSON.parse(readFileSync(join(roomDir, stats), "utf8"));
    console.log(`[e2e] stats: danmu=${s.summary.danmu_count} online_peak=${s.summary.peak_online} users=${s.summary.interact_users}`);
  }
  const jsonl = readdirSync(roomDir).find((f) => f.endsWith(".jsonl"));
  if (jsonl) {
    const lines = readFileSync(join(roomDir, jsonl), "utf8").trim().split("\n");
    console.log(`[e2e] JSONL: ${lines.length} 行`);
    const last = JSON.parse(lines[lines.length - 1]);
    console.log(`[e2e] JSONL last: type=${last.type} ts_elapsed=${last.ts_elapsed} raw=${last.raw ? "yes" : "no"}`);
  }
} else {
  console.log("[e2e] no output dir (room not living?)");
}
process.exit(0);

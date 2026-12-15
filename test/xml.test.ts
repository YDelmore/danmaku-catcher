/**
 * 单测：XmlWriter 批量追加 / 回滚 / 持久失败 / 空文件删除 / 崩溃恢复。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XmlWriter, formatChatRow, formatGiftRow, formatEnterRow, sanitizeXmlText, xmlEscape, colorToInt, type XmlMetadata } from "../src/storage/xml.js";
import { scanAndRecover } from "../src/storage/recover.js";
import { sessionPaths } from "../src/storage/jsonl.js";

const META: XmlMetadata = {
  platform: "huya",
  room_id: "11342412",
  user_name: "测试主播",
  room_title: "测试标题",
  live_start_time: 1765600000000,
  video_start_time: 1765600000000,
  recorder: "test",
  schema_version: 1,
};

const noopLog = { warn: () => {}, error: () => {} };

function makeChatRow(i: number) {
  return formatChatRow({
    ts: { elapsed: i * 1.5, wall: 1765600000000 + i * 1500 },
    uid: `1000${i}`,
    uname: `用户${i}`,
    chat: { text: `弹幕内容 ${i} &<特殊>字符`, color: "#FFFFFF" },
  });
}

describe("XmlWriter", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dc-xml-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("批量追加 + 收尾闭合", async () => {
    const fp = join(dir, "s.xml");
    const w = new XmlWriter({ filePath: fp, metadata: META, flushIntervalMs: 60_000, maxFailRounds: 3, failRetryMs: 1, pendingCapBytes: 10 * 1024 * 1024, log: noopLog });
    await w.open();
    for (let i = 0; i < 5; i++) w.push(makeChatRow(i));
    await w.flush();
    const res = await w.close();
    expect(res.deleted).toBe(false);
    expect(res.events).toBe(5);
    const content = await readFile(fp, "utf8");
    expect(content).toContain("<?xml");
    expect(content).toContain("<i>");
    expect(content).toContain("测试主播");
    expect((content.match(/<d p=/g) ?? []).length).toBe(5);
    expect(content.trimEnd().endsWith("</i>")).toBe(true);
    // 新格式：属性含 user/uid/timestamp，内容为纯文本
    expect(content).toContain('user="用户3"');
    expect(content).toContain('uid="10003"');
    expect(content).toContain('timestamp="1765600004500"');
    expect(content).toContain("&amp;&lt;特殊&gt;字符");
    // 颜色整数 + p[6] uid
    const dLine = content.match(/<d [^>]*>/)?.[0] ?? "";
    expect(dLine).toContain("16777215");
    const pParts = dLine.match(/p="([^"]+)"/)?.[1]?.split(",") ?? [];
    expect(pParts.length).toBe(9);
    expect(pParts[6]).toBe("10000");
    // end 收尾块（方案 §2.1）
    expect(content).toContain("<end>");
    expect(content).toMatch(/<duration>\d+<\/duration>/);
    expect(content).toContain("<events>5</events>");
    expect(content).toContain("<recovered>0</recovered>");
  });

  it("收尾时写出未 flush 的剩余行（不依赖显式 flush）", async () => {
    const fp = join(dir, "tail.xml");
    const w = new XmlWriter({ filePath: fp, metadata: META, flushIntervalMs: 60_000, maxFailRounds: 3, failRetryMs: 1, pendingCapBytes: 10 * 1024 * 1024, log: noopLog });
    await w.open();
    for (let i = 0; i < 5; i++) w.push(makeChatRow(i));
    const res = await w.close();
    expect(res.events).toBe(5);
    const content = await readFile(fp, "utf8");
    expect((content.match(/<d p=/g) ?? []).length).toBe(5);
    // 事件行在 end 块之前
    expect(content.indexOf("<d p=")).toBeLessThan(content.indexOf("<end>"));
    expect(content.trimEnd().endsWith("</i>")).toBe(true);
  });

  it("主播名含 $ 替换序列时按字面写入", async () => {
    const fp = join(dir, "dollar.xml");
    const w = new XmlWriter({ filePath: fp, metadata: { ...META, user_name: "A$&B$`C$1D", room_title: "标题$'" }, flushIntervalMs: 60_000, maxFailRounds: 3, failRetryMs: 1, pendingCapBytes: 10 * 1024 * 1024, log: noopLog });
    await w.open();
    w.push(makeChatRow(0));
    await w.close();
    const content = await readFile(fp, "utf8");
    expect(content).toContain("<user_name>A$&amp;B$`C$1D</user_name>");
    expect(content).toContain("<room_title>标题$&apos;</room_title>");
  });

  it("空会话文件自动删除（决策 #8）", async () => {
    const fp = join(dir, "empty.xml");
    const w = new XmlWriter({ filePath: fp, metadata: META, flushIntervalMs: 60_000, maxFailRounds: 3, failRetryMs: 1, pendingCapBytes: 10 * 1024 * 1024, log: noopLog });
    await w.open();
    const res = await w.close();
    expect(res.deleted).toBe(true);
    expect(existsSync(fp)).toBe(false);
  });

  it("水位保护：pending 超上限丢最旧（决策 #32）", () => {
    const fp = join(dir, "cap.xml");
    const w = new XmlWriter({ filePath: fp, metadata: META, flushIntervalMs: 60_000, maxFailRounds: 3, failRetryMs: 1, pendingCapBytes: 300, log: noopLog });
    // 每行约 80-120 字节，推 10 条，水位 300B 只留最新几条
    for (let i = 0; i < 10; i++) w.push(makeChatRow(i));
    expect(w.stats.pendingBytes).toBeLessThanOrEqual(300 + 200); // 允许一行余量
    expect(w.stats.pending).toBeLessThan(10);
  });

  it("字符过滤：XML 1.0 非法控制字符剔除", () => {
    expect(sanitizeXmlText("a\x00\x01b\x0Bc\x7Fd")).toBe("abcd");
    expect(sanitizeXmlText("保\n留\t换行\r")).toContain("\n");
    expect(xmlEscape("<>&\"'")).toBe("&lt;&gt;&amp;&quot;&apos;");
  });

  it("颜色十六进制转整数（参考格式兼容）", () => {
    expect(colorToInt("#FFFFFF")).toBe(16777215);
    expect(colorToInt("#ffcc00")).toBe(16763904);
    expect(colorToInt("#ffffff")).toBe(16777215);
    expect(colorToInt("invalid")).toBe(0xffffff);
  });

  it("礼物/进场行格式（属性式）", () => {
    const g = formatGiftRow({
      ts: { elapsed: 12.5, wall: 1765600012500 },
      uid: "8888", uname: "礼物用户",
      gift: { name: "虎粮", count: 2, price: 100 },
    });
    expect(g.line).toContain('user="礼物用户"');
    expect(g.line).toContain('uid="8888"');
    expect(g.line).toContain('giftname="虎粮"');
    expect(g.line).toContain('giftcount="2"');
    const e = formatEnterRow({
      ts: { elapsed: 5.5, wall: 1765600005500 },
      uid: "7777", uname: "进场用户",
      enter: { noble: true, title: "公爵" },
    });
    expect(e.line).toContain('user="进场用户"');
    expect(e.line).toContain('noble="1"');
    expect(e.line).toContain('noble_name="公爵"');
  });
});

describe("崩溃恢复扫描", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dc-rec-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("未闭合 XML 被补 </i> 并标记 recovered（决策 #19）", async () => {
    const { xmlPath } = sessionPaths(dir, "huya", "11342412", new Date("2026-12-13T20:00:00"));
    await import("node:fs/promises").then((m) => mkdirP(xmlPath));
    // 模拟崩溃：写了头部和事件但无闭合
    await writeFile(xmlPath, `<?xml version="1.0" encoding="UTF-8"?>\n<i>\n<metadata>\n<room_id>11342412</room_id>\n<video_start_time>1765600000000</video_start_time>\n</metadata>\n<d p="1.000,1,25,16777215,1765600001000,0,10001,10001,0" user="用户" uid="10001" timestamp="1765600001000">崩溃前的弹幕</d>\n`, "utf8");
    const report = await scanAndRecover(dir, noopLog);
    expect(report.recovered.length).toBe(1);
    const content = await readFile(xmlPath, "utf8");
    expect(content.trimEnd().endsWith("</i>")).toBe(true);
    expect(content).toContain("recovered: true");
    // 崩溃恢复路径：end 块带 recovered=1
    expect(content).toMatch(/<end><video_end_time>\d+<\/video_end_time><duration>\d+<\/duration><events>1<\/events><recovered>1<\/recovered><\/end>/);
    // 二次扫描幂等
    const again = await scanAndRecover(dir, noopLog);
    expect(again.recovered.length).toBe(0);
  });
});

async function mkdirP(fp: string): Promise<void> {
  const { dirname } = await import("node:path");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dirname(fp), { recursive: true });
}

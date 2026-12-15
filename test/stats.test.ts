/**
 * 单测：StatsCollector 桶对齐 / JSONL 行格式 / 命名 / 短场次回收 / 保留期清理。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { StatsCollector, JsonlWriter, formatJsonlRow, sessionPaths } from "../src/storage/jsonl.js";
import { trashShortSession, cleanRetentions } from "../src/storage/recover.js";
import type { DanmakuEvent } from "../src/core/events.js";
import type { XmlMetadata } from "../src/storage/xml.js";

const META: XmlMetadata = {
  platform: "huya",
  room_id: "11342412",
  user_name: null,
  room_title: null,
  live_start_time: 1765600000000,
  video_start_time: 1765600000000,
  recorder: "test",
  schema_version: 1,
};

function ev(type: DanmakuEvent["type"], elapsed: number, extra: Partial<DanmakuEvent> = {}): DanmakuEvent {
  return {
    type,
    uid: extra.uid ?? "42",
    uname: extra.uname ?? "用户",
    ts: { elapsed, wall: 1765600000000 + elapsed * 1000, recv: 1765600000000 + elapsed * 1000 },
    ...extra,
  };
}

describe("StatsCollector", () => {
  it("10 秒桶对齐与 summary 汇总", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dc-stats-"));
    const c = new StatsCollector(META, META.live_start_time, join(dir, "s.stats.json"));
    // 桶 0（0-10s）：3 弹幕；桶 1（10-20s）：2 弹幕 + 1 礼物
    c.push(ev("chat", 1.0));
    c.push(ev("chat", 5.0));
    c.push(ev("chat", 9.9));
    c.push(ev("chat", 10.0));
    c.push(ev("chat", 19.99));
    c.push(ev("gift", 12.0, { gift: { id: "1", name: "火箭", count: 2, price: 500, priceUnit: "diamond" } }));
    c.push(ev("enter", 15.0, { enter: { noble: true } }));
    c.push(ev("online", 8.0, { online: { count: 1200 } }));
    c.push(ev("online", 18.0, { online: { count: 1500 } }));

    const f = c.toFile();
    expect(f.timelines.danma[0]).toBe(3);
    expect(f.timelines.danma[1]).toBe(2);
    expect(f.timelines.gift_value[1]).toBe(500);
    expect(f.timelines.enter[1]).toBe(1);
    expect(f.timelines.online[0]).toBe(1200);
    expect(f.timelines.online[1]).toBe(1500);
    expect(f.summary.danmu_count).toBe(5);
    expect(f.summary.gift_total_value).toBe(500);
    expect(f.summary.peak_online).toBe(1500);
    expect(f.summary.interact_users).toBe(1); // 同 uid
    await c.close();
    await rm(dir, { recursive: true, force: true });
  });
});

describe("JSONL 行格式", () => {
  it("chat 行含双轨时间戳与 raw；saveRaw=false 时 raw 剔除", () => {
    const e = ev("chat", 12.3456, { chat: { text: "你好", color: "#FF0000", mode: 1 }, raw: { sContent: "你好" } });
    const withRaw = formatJsonlRow(e, true);
    const o = JSON.parse(withRaw.line);
    expect(o.v).toBe(1);
    expect(o.type).toBe("chat");
    expect(o.ts_elapsed).toBe(12.346);
    expect(o.ts_wall).toBeGreaterThan(0);
    expect(o.raw).toBeDefined();
    const noRaw = formatJsonlRow(e, false);
    expect(JSON.parse(noRaw.line).raw).toBeUndefined();
  });

  it("JsonlWriter.close 写出未 flush 的剩余行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dc-jl-"));
    const w = new JsonlWriter(join(dir, "s.jsonl"));
    await w.open();
    for (let i = 0; i < 5; i++) w.push(formatJsonlRow(ev("chat", i, { chat: { text: "hi", color: "#FFFFFF", mode: 1 } }), true));
    await w.close();
    const lines = (await readFile(join(dir, "s.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(5);
    expect(JSON.parse(lines.at(-1) ?? "{}").type).toBe("chat");
    await rm(dir, { recursive: true, force: true });
  });

  it("Session 收尾后 JSONL 不丢末尾事件（手动停止路径）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dc-fin-"));
    const { Session } = await import("../src/core/session.js");
    const cfg = {
      storageRoot: dir,
      platform: "huya",
      roomId: "r1",
      saveRaw: false,
      flushIntervalMs: 60_000,
      statsIntervalMs: 60_000,
      shortSessionMin: 5,
      shortSessionMsgs: 50,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const s = new Session(cfg, { ownerName: null, roomTitle: null, liveStartTime: 0 });
    await s.open();
    for (let i = 0; i < 20; i++) s.onEvent(ev("chat", i, { chat: { text: "hi", color: "#FFFFFF", mode: 1 } }));
    await s.finish({ stopped: true });
    const lines = (await readFile(s.jsonlPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(20);
    await rm(dir, { recursive: true, force: true });
  });

  it("enter/online 超集事件只进 JSONL（session.onEvent 不写 XML）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dc-s-"));
    const { Session } = await import("../src/core/session.js");
    const cfg = {
      storageRoot: dir,
      platform: "huya",
      roomId: "r1",
      saveRaw: true,
      flushIntervalMs: 60_000,
      statsIntervalMs: 60_000,
      shortSessionMin: 5,
      shortSessionMsgs: 50,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const s = new Session(cfg, { ownerName: null, roomTitle: null, liveStartTime: 0 });
    await s.open();
    s.onEvent(ev("enter", 1.0, { enter: { noble: true } }));
    s.onEvent(ev("online", 2.0, { online: { count: 100 } }));
    s.onEvent(ev("chat", 3.0, { chat: { text: "hi", color: "#FFFFFF", mode: 1 } }));
    const res = await s.finish({ stopped: false });
    expect(res.events).toBe(3);
    // 3 事件 + <1s 时长 = 短场次 → 回收（正确行为，决策 #33）
    expect(res.trashed).toBe(true);
    expect(existsSync(s.xmlPath)).toBe(false);
    expect(existsSync(s.jsonlPath)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("命名与清理", () => {
  it("sessionPaths：本地时区命名 {platform}/{roomId}/{yyyyMMdd_HHmmss}{roomId}.xml", () => {
    const p = sessionPaths("root", "huya", "11342412", new Date(2026, 11, 13, 20, 0, 1));
    expect(p.xmlPath).toContain(join("root", "huya", "11342412", "20261213_20000111342412.xml"));
    expect(p.jsonlPath.endsWith(".jsonl")).toBe(true);
    expect(p.statsPath.endsWith(".stats.json")).toBe(true);
  });

  it("短场次回收（<5min 且 <50 条 → _trash）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dc-trash-"));
    const { xmlPath } = sessionPaths(dir, "huya", "r1", new Date());
    await mkdir(dirname(xmlPath), { recursive: true });
    await writeFile(xmlPath, "x".repeat(100), "utf8");
    const trashed = await trashShortSession(dir, xmlPath, { minutes: 5, minEvents: 50 }, 60_000, 10);
    expect(trashed).toBe(true);
    expect(existsSync(xmlPath)).toBe(false);
    // 超阈值不回收
    const { xmlPath: p2 } = sessionPaths(dir, "huya", "r1", new Date(Date.now() + 1000));
    await writeFile(p2, "x", "utf8");
    const kept = await trashShortSession(dir, p2, { minutes: 5, minEvents: 50 }, 60_000, 60);
    expect(kept).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it("保留期清理（mtime 早于 cutoff 的整组删除）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dc-rt-"));
    const old = sessionPaths(dir, "huya", "r1", new Date(Date.now() - 40 * 86400_000));
    await mkdir(dirname(old.xmlPath), { recursive: true });
    await writeFile(old.xmlPath, "old", "utf8");
    await writeFile(old.jsonlPath, "old", "utf8");
    const fresh = sessionPaths(dir, "huya", "r2", new Date());
    await mkdir(dirname(fresh.xmlPath), { recursive: true });
    await writeFile(fresh.xmlPath, "new", "utf8");
    const removed = await cleanRetentions(dir, 30);
    expect(removed).toBe(1);
    expect(existsSync(old.xmlPath)).toBe(false);
    expect(existsSync(fresh.xmlPath)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });
});

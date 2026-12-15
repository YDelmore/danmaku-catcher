/**
 * 单测：Web 控制台 API（真实 HTTP，端口 0 由系统分配）。
 * 覆盖尾读的行边界 / 尾部窗口 / 类型过滤，场次详情的轻量读取与向前翻页，整场搜索，历史聚合。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, appendFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebServer } from "../src/web/server.js";

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

const line = (type: string, elapsed: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, type, ts_elapsed: elapsed, ts_wall: 0, ts_recv: 0, uid: "u" + elapsed, uname: "用户" + elapsed, ...extra });

describe("WebServer API", () => {
  let root: string;
  let ws: WebServer;
  let base: string;
  const sessionDir = join("huya", "518518");
  const sess = "20261214_120000518518";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dc-web-"));
    // 场次以 xml 文件存在为准（latest base 由 xml 推断），先放一个占位
    await mkdir(join(root, sessionDir), { recursive: true });
    await writeFile(join(root, sessionDir, sess + ".xml"), "<i></i>", "utf8");
    ws = new WebServer({ storageRoot: root, port: 0, host: "127.0.0.1", log: noopLog, diskWarnPct: 85, diskStopPct: 95 });
    const port = await ws.listen();
    base = `http://127.0.0.1:${port}`;
  });
  afterEach(async () => {
    ws.close();
    await rm(root, { recursive: true, force: true });
  });

  const get = async (path: string) => {
    const r = await fetch(base + path);
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const jsonl = () => join(root, sessionDir, sess + ".jsonl");

  describe("尾读 /api/rooms/:p/:r/tail", () => {
    it("第二批不丢第一行（nextOffset 落在行首时不能把完整行当半行丢弃）", async () => {
      await writeFile(jsonl(), line("chat", 1) + "\n" + line("chat", 2) + "\n", "utf8");
      const first = await get("/api/rooms/huya/518518/tail");
      expect(first.body.events.map((e: any) => e.ts_elapsed)).toEqual([1, 2]);
      await appendFile(jsonl(), line("chat", 3) + "\n" + line("chat", 4) + "\n" + line("chat", 5) + "\n", "utf8");
      const second = await get(`/api/rooms/huya/518518/tail?offset=${first.body.nextOffset}`);
      expect(second.body.events.map((e: any) => e.ts_elapsed)).toEqual([3, 4, 5]);
      // 没有新数据：偏移不变
      const idle = await get(`/api/rooms/huya/518518/tail?offset=${second.body.nextOffset}`);
      expect(idle.body.events).toEqual([]);
      expect(idle.body.nextOffset).toBe(second.body.nextOffset);
    });

    it("末尾半行留到写完再返回", async () => {
      await writeFile(jsonl(), line("chat", 1) + "\n" + line("chat", 2).slice(0, 30), "utf8");
      const r = await get("/api/rooms/huya/518518/tail");
      expect(r.body.events.map((e: any) => e.ts_elapsed)).toEqual([1]);
      expect(r.body.nextOffset).toBe(Buffer.byteLength(line("chat", 1) + "\n")); // 偏移按字节计
      await appendFile(jsonl(), line("chat", 2).slice(30) + "\n", "utf8");
      const next = await get(`/api/rooms/huya/518518/tail?offset=${r.body.nextOffset}`);
      expect(next.body.events.map((e: any) => e.ts_elapsed)).toEqual([2]);
    });

    it("from=end 不重放整场历史；tailBytes 可回看末尾", async () => {
      const rows = Array.from({ length: 40 }, (_, i) => line("chat", i)).join("\n") + "\n";
      await writeFile(jsonl(), rows, "utf8");
      const end = await get("/api/rooms/huya/518518/tail?from=end");
      expect(end.body.events).toEqual([]);
      expect(end.body.nextOffset).toBe(Buffer.byteLength(rows));
      const back = await get("/api/rooms/huya/518518/tail?from=end&tailBytes=300");
      const got: number[] = back.body.events.map((e: any) => e.ts_elapsed);
      expect(got.length).toBeGreaterThan(0);
      expect(got.length).toBeLessThan(40);
      expect(got).toEqual(Array.from({ length: got.length }, (_, i) => 40 - got.length + i));
      // 续读从行首开始，不丢不重
      const more = await get(`/api/rooms/huya/518518/tail?offset=${back.body.nextOffset}`);
      expect(more.body.events).toEqual([]);
    });

    it("types 过滤 + raw=0 去掉原始报文", async () => {
      await writeFile(jsonl(), [
        line("chat", 1, { text: "hi", raw: { big: "x".repeat(500) } }),
        line("online", 2, { online: { count: 5 }, raw: { big: "y".repeat(500) } }),
        line("gift", 3, { gift: { name: "虎粮", count: 1, price: 1 }, raw: { big: "z".repeat(500) } }),
      ].join("\n") + "\n", "utf8");
      const r = await get("/api/rooms/huya/518518/tail?types=chat,gift&raw=0");
      expect(r.body.events.map((e: any) => e.type)).toEqual(["chat", "gift"]);
      expect(r.body.events.every((e: any) => e.raw === undefined)).toBe(true);
    });

    it("非法路径段与非法 base 返回 400；无场次返回 base=null", async () => {
      expect((await get("/api/rooms/hu%2Bya/518518/tail")).status).toBe(400);
      expect((await get("/api/rooms/huya/518518/tail?base=..%2Fx")).status).toBe(400);
      await rm(join(root, sessionDir), { recursive: true, force: true });
      const none = await get("/api/rooms/huya/518518/tail");
      expect(none.body).toMatchObject({ base: null, nextOffset: 0, events: [] });
    });
  });

  describe("场次详情 /api/sessions/:p/:r/:base", () => {
    beforeEach(async () => {
      await writeFile(jsonl(), Array.from({ length: 50 }, (_, i) => line("chat", i, { text: "弹幕" + i, raw: { big: "x".repeat(200) } })).join("\n") + "\n", "utf8");
      await writeFile(join(root, sessionDir, sess + ".stats.json"), JSON.stringify({ summary: { danmu_count: 50 }, session: { user_name: "主播" }, timelines: { danma: { 0: 50 } } }), "utf8");
    });

    it("fields=stats 只返回 stats，不读事件", async () => {
      const r = await get(`/api/sessions/huya/518518/${sess}?fields=stats`);
      expect(r.body.stats.summary.danmu_count).toBe(50);
      expect(r.body.events).toBeUndefined();
    });

    it("limit 只取最近 N 条并标记 truncated；raw=0 去掉 raw", async () => {
      const r = await get(`/api/sessions/huya/518518/${sess}?limit=10&raw=0`);
      expect(r.body.events.map((e: any) => e.ts_elapsed)).toEqual(Array.from({ length: 10 }, (_, i) => i + 40));
      expect(r.body.truncated).toBe(true);
      expect(r.body.events.every((e: any) => e.raw === undefined)).toBe(true);
      const all = await get(`/api/sessions/huya/518518/${sess}?limit=100`);
      expect(all.body.events).toHaveLength(50);
      expect(all.body.truncated).toBe(false);
      expect(all.body.events[0].raw).toBeDefined();
    });

    it("before 向前翻页不重叠", async () => {
      const page1 = await get(`/api/sessions/huya/518518/${sess}?limit=10&raw=0`);
      const page2 = await get(`/api/sessions/huya/518518/${sess}?before=${page1.body.events[0].ts_elapsed}&limit=10&raw=0`);
      expect(page2.body.events.map((e: any) => e.ts_elapsed)).toEqual(Array.from({ length: 10 }, (_, i) => i + 30));
      const pageN = await get(`/api/sessions/huya/518518/${sess}?before=5&limit=10&raw=0`);
      expect(pageN.body.events.map((e: any) => e.ts_elapsed)).toEqual([0, 1, 2, 3, 4]);
      expect(pageN.body.truncated).toBe(false);
    });
  });

  it("整场搜索：命中用户名 / 弹幕内容，total 计全量", async () => {
    await writeFile(jsonl(), [
      line("chat", 1, { text: "经典羊来" }),
      line("chat", 2, { uname: "羊来粉丝", text: "666" }),
      line("chat", 3, { text: "不相关" }),
      line("chat", 4, { text: "羊来 羊来" }),
    ].join("\n") + "\n", "utf8");
    const r = await get(`/api/sessions/huya/518518/${sess}/search?q=${encodeURIComponent("羊来")}`);
    expect(r.body.total).toBe(3);
    expect(r.body.events.map((e: any) => e.ts_elapsed)).toEqual([1, 2, 4]);
    expect(r.body.truncated).toBe(false);
    const capped = await get(`/api/sessions/huya/518518/${sess}/search?q=${encodeURIComponent("羊来")}&limit=2`);
    expect(capped.body.events).toHaveLength(2);
    expect(capped.body.truncated).toBe(true);
    expect((await get(`/api/sessions/huya/518518/${sess}/search?q=`)).status).toBe(400);
  });

  it("历史聚合：跨房间按开始时间倒序，受 limit 限制", async () => {
    await mkdir(join(root, "huya", "159327"), { recursive: true });
    const mk = async (room: string, base: string) => {
      await writeFile(join(root, "huya", room, base + ".xml"), "<i></i>", "utf8");
      await writeFile(join(root, "huya", room, base + ".jsonl"), line("chat", 1) + "\n", "utf8");
    };
    await mk("159327", "20261215_090000159327");
    await mk("518518", "20261213_080000518518");
    await mk("518518", "20261216_100000518518");
    const r = await get("/api/history?limit=3");
    expect(r.body.sessions.map((s: any) => s.base)).toEqual(["20261216_100000518518", "20261215_090000159327", sess]);
    const one = await get("/api/history?roomId=518518");
    expect(one.body.sessions.every((s: any) => s.roomId === "518518")).toBe(true);
    expect(one.body.sessions).toHaveLength(3);
  });

  it("overview：根目录不存在时如实返回；运行状态与阈值透传", async () => {
    await mkdir(join(root, "run"), { recursive: true });
    await writeFile(join(root, "run", "heartbeat.json"), JSON.stringify({ pid: 7, ts: Date.now(), rooms: [{ platform: "huya", roomId: "518518", state: "idle", lastError: null }] }), "utf8");
    const r = await get("/api/overview");
    expect(r.body.running).toBe(true);
    expect(r.body).toMatchObject({ root_exists: true, disk_warn_pct: 85, disk_stop_pct: 95 });
    expect(r.body.rooms[0]).toMatchObject({ roomId: "518518", state: "idle", room_owner: null, remark: null });
    const missing = new WebServer({ storageRoot: join(root, "nope"), port: 0, host: "127.0.0.1", log: noopLog });
    const port = await missing.listen();
    try {
      const body = await (await fetch(`http://127.0.0.1:${port}/api/overview`)).json();
      expect(body).toMatchObject({ running: false, root_exists: false, rooms: [] });
    } finally {
      missing.close();
    }
  });

  it("房间管理：添加 → 改备注 → 暂停 → 停用 → 删除，pending 通知逐条落盘", async () => {
    await mkdir(join(root, "run"), { recursive: true });
    const post = async (path: string, payload: unknown) => {
      const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    const bad = await post("/api/manage/rooms", { room_id: "bad id!" });
    expect(bad.status).toBe(400);
    const add = await post("/api/manage/rooms", { platform: "huya", room_id: "518518", remark: "训练赛" });
    expect(add.status).toBe(200);
    const id = add.body.room.id as number;
    expect((await post("/api/manage/rooms/update", { id, remark: "  夜间排位 " })).status).toBe(200);
    expect((await post("/api/manage/rooms/update", { id: 9999, remark: "x" })).status).toBe(404);
    const pause = await post("/api/manage/rooms/pause", { id });
    expect(pause.body).toMatchObject({ ok: true, note: "录制进程 30 秒内生效" });
    await post("/api/manage/rooms/toggle", { id, enabled: false });
    const list = await get("/api/manage/rooms");
    expect(list.body.rooms[0]).toMatchObject({ id, remark: "夜间排位", recording_paused: 1, enabled: 0 });
    const pending = JSON.parse(await readFile(join(root, "run", "rooms.pending.json"), "utf8")) as Array<Record<string, unknown>>;
    expect(pending.map((p) => p.action)).toEqual(["add", "pause_record", "toggle"]);
    expect((await post("/api/manage/rooms/remove", { id })).status).toBe(200);
    expect((await get("/api/manage/rooms")).body.rooms).toHaveLength(0);
  });

  it("静态页：index.html 不缓存 + nosniff；未知路径回 SPA", async () => {
    const r = await fetch(base + "/");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-type")).toContain("text/html");
    const spa = await fetch(base + "/some/unknown/path");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("<html");
    const trav = await fetch(base + "/..%2F..%2Fpackage.json");
    expect(trav.status).toBe(400);
  });
});

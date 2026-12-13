/**
 * Web 控制台（方案 §11 P1 路线图）：
 * 零依赖 node:http 实现，只读 API + 静态页（public/）。
 * - GET /api/overview              心跳 + 全房间当前状态 + 磁盘用量
 * - GET /api/rooms                 房间列表（扫描 storage root 二级目录）
 * - GET /api/rooms/:p/:r/sessions  场次列表（扫 xml 文件 + 读 stats）
 * - GET /api/rooms/:p/:r/tail      JSONL 增量尾读（轮询）
 * - GET /api/sessions/:p/:r/:base  场次详情（stats + jsonl 全量）
 * - GET /*                         静态文件（public/）
 *
 * 设计原则：与录制进程完全解耦——只读文件（heartbeat.json / stats.json / jsonl），
 * 不持有 WS 连接、不写任何数据，挂了不影响录制。
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, type Stats } from "node:fs";
import { readFile, stat, readdir, open, statfs } from "node:fs/promises";
import { join, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
const PUBLIC_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "public");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export interface WebServerOptions {
  storageRoot: string;
  port?: number;
  host?: string;
  log?: { info(m: string, ...a: unknown[]): void; warn(m: string, ...a: unknown[]): void; error(m: string, ...a: unknown[]): void };
}

interface DiskInfo {
  free: number;
  total: number;
  usagePct: number;
}

interface SessionBrief {
  base: string;
  startMs: number;
  xmlBytes: number;
  jsonlBytes: number;
  statsPath: string;
  closed: boolean;
  recovered: boolean;
}

export class WebServer {
  private httpServer: ReturnType<typeof createServer> | null = null;

  constructor(private opt: WebServerOptions) {}

  listen(): Promise<void> {
    const host = this.opt.host ?? "127.0.0.1";
    const port = this.opt.port ?? 8680;
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((e) => {
        this.opt.log?.error(`web handler error: ${String(e)}`);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        }
        res.end(JSON.stringify({ error: String(e) }));
      });
    });
    this.httpServer = server;
    return new Promise((resolve) => {
      server.listen(port, host, () => {
        this.opt.log?.info(`web console: http://${host}:${port}`);
        resolve();
      });
    });
  }

  close(): void {
    this.httpServer?.close();
    this.httpServer = null;
  }

  // ---------------- request handling ----------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(url.pathname);
    if (req.method !== "GET" && req.method !== "HEAD" && !path.startsWith("/api/manage/")) {
      res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }

    if (path.startsWith("/api/")) {
      const m = path.match(/^\/api\/rooms\/([^/]+)\/([^/]+)\/(sessions|tail)$/);
      if (m) {
        const [, platform, roomId, action] = m as [string, string, string, string];
        if (action === "sessions") return this.apiSessions(res, platform, roomId);
        return this.apiTail(res, platform, roomId, url.searchParams);
      }
      const s = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/(.+)$/);
      if (s) {
        const [, p, r, b] = s as [string, string, string, string];
        return this.apiSessionDetail(res, p, r, b, url.searchParams);
      }

      if (path === "/api/overview") return this.apiOverview(res);
      if (path === "/api/rooms") return this.apiRooms(res);
      if (path === "/api/disk") return this.apiDisk(res);
      // ---- 房间管理（写操作：pending 文件 + registry 直写） ----
      if (path === "/api/manage/rooms" && req.method === "GET") return this.apiManageList(res);
      if (path === "/api/manage/rooms" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        return this.apiManageAdd(res, body);
      }
      if (path === "/api/manage/rooms/toggle" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        return this.apiManageToggle(res, body);
      }
      if (path === "/api/manage/rooms/remove" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        return this.apiManageRemove(res, body);
      }
      if (path === "/api/manage/rooms/pause" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        return this.apiManagePause(res, body, true);
      }
      if (path === "/api/manage/rooms/resume" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        return this.apiManagePause(res, body, false);
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    return this.serveStatic(req, res, path);
  }

  private json(res: ServerResponse, data: unknown, cacheSeconds = 0): void {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${cacheSeconds}`,
    });
    res.end(JSON.stringify(data));
  }

  // ---------------- overview / rooms ----------------

  private async apiOverview(res: ServerResponse): Promise<void> {
    const root = this.opt.storageRoot;
    const [hbRaw, disk] = await Promise.all([
      readJsonSafe(join(root, "run", "heartbeat.json")),
      getDiskUsage(root),
    ]);
    const hb = hbRaw as { pid?: number; ts?: number; rooms?: Array<Record<string, unknown>> } | null;
    const now = Date.now();
    const rooms: Array<Record<string, unknown>> = [];
    if (hb?.rooms) {
      for (const r of hb.rooms) {
        const platform = String(r.platform);
        const roomId = String(r.roomId);
        const cur = (await this.findCurrentStats(platform, roomId)) as Record<string, unknown> | null;
        rooms.push({
          ...r,
          online_now: cur?.last_online ?? null,
          danmu_total: (cur?.summary as Record<string, unknown> | undefined)?.danmu_count ?? null,
          interact_users: (cur?.summary as Record<string, unknown> | undefined)?.interact_users ?? null,
          gift_total_value: (cur?.summary as Record<string, unknown> | undefined)?.gift_total_value ?? null,
          room_owner: (cur?.session as Record<string, unknown> | undefined)?.user_name ?? null,
          session_start: (cur?.session as Record<string, unknown> | undefined)?.start_wall ?? null,
        });
      }
    }
    this.json(res, {
      pid: hb?.pid ?? null,
      heartbeat_ts: hb?.ts ?? null,
      heartbeat_age_sec: hb?.ts ? Math.round((now - hb.ts) / 1000) : null,
      running: hb?.ts ? now - hb.ts < 90_000 : false,
      storage_root: root,
      disk,
      rooms,
    }, 3);
  }

  private async apiRooms(res: ServerResponse): Promise<void> {
    const root = this.opt.storageRoot;
    let platforms: string[] = [];
    try {
      platforms = (await readdir(root)).filter((d) => !d.startsWith(".") && d !== "run" && d !== "_trash");
    } catch {
      // root 不存在
    }
    const rooms: Array<Record<string, unknown>> = [];
    for (const platform of platforms) {
      let roomDirs: string[] = [];
      try {
        roomDirs = (await readdir(join(root, platform), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        continue;
      }
      for (const roomId of roomDirs) {
        const sessions = await this.listSessionFiles(platform, roomId);
        rooms.push({
          platform,
          roomId,
          sessionCount: sessions.length,
          totalBytes: sessions.reduce((a, s) => a + s.xmlBytes + s.jsonlBytes, 0),
          lastSessionAt: sessions.length ? Math.max(...sessions.map((s) => s.startMs)) : null,
        });
      }
    }
    this.json(res, { rooms });
  }

  private async apiDisk(res: ServerResponse): Promise<void> {
    this.json(res, { disk: await getDiskUsage(this.opt.storageRoot) });
  }

  // ---------------- sessions ----------------

  private async apiSessions(res: ServerResponse, platform: string, roomId: string): Promise<void> {
    const sessions = await this.listSessionFiles(platform, roomId);
    const out = await Promise.all(sessions.map(async (s) => {
      const st = (await readJsonSafe(s.statsPath)) as Record<string, unknown> | null;
      return {
        base: s.base,
        startMs: s.startMs,
        xmlBytes: s.xmlBytes,
        jsonlBytes: s.jsonlBytes,
        closed: s.closed,
        recovered: s.recovered,
        summary: st?.summary ?? null,
        session: st?.session ?? null,
        title_changes: st?.title_changes ?? null,
      };
    }));
    this.json(res, { platform, roomId, count: out.length, sessions: out });
  }

  private async apiSessionDetail(res: ServerResponse, platform: string, roomId: string, base: string, qs?: URLSearchParams): Promise<void> {
    if (!isValidBase(base)) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "bad base" }));
      return;
    }
    const dir = join(this.opt.storageRoot, platform, roomId);
    const stats = await readJsonSafe(join(dir, base + ".stats.json"));
    // types 过滤：播放器只需弹幕类事件（chat/gift/enter），online 每 10s 一条体积大
    const typesFilter = qs?.get("types");
    const types = typesFilter ? new Set(typesFilter.split(",")) : null;
    let events: Array<unknown> = [];
    try {
      const raw = await readFile(join(dir, base + ".jsonl"), "utf8");
      events = raw.split("\n").filter((l) => l.trim()).map((l) => parseLenient(l));
      if (types) {
        events = events.filter((e) => {
          const t = (e as Record<string, unknown>).type;
          return typeof t === "string" && types.has(t);
        });
      }
    } catch {
      /* 无 jsonl */
    }
    this.json(res, { platform, roomId, base, stats, events });
  }

  private async apiTail(res: ServerResponse, platform: string, roomId: string, qs: URLSearchParams): Promise<void> {
    const latest = await this.findLatestSessionBase(platform, roomId);
    if (!latest) {
      this.json(res, { platform, roomId, base: null, nextOffset: 0, events: [] });
      return;
    }
    const base = qs.get("base") ?? latest;
    if (!isValidBase(base)) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "bad base" }));
      return;
    }
    const requested = Number(qs.get("offset") ?? "0");
    const offset = Number.isFinite(requested) && requested >= 0 ? Math.floor(requested) : 0;
    const path = join(this.opt.storageRoot, platform, roomId, base + ".jsonl");
    try {
      const st = await stat(path);
      if (st.size > offset) {
        let text = await readFileRange(path, offset, Math.min(st.size - offset, 2_000_000));
        // 起始 offset 可能落在行中间：丢弃第一个不完整行
        if (offset > 0 && !text.startsWith("\n")) {
          const nl = text.indexOf("\n");
          if (nl >= 0) text = text.slice(nl + 1);
        }
        const events = text.split("\n").filter((l) => l.trim()).map((l) => parseLenient(l));
        this.json(res, { platform, roomId, base, nextOffset: st.size, events });
        return;
      }
      this.json(res, { platform, roomId, base, nextOffset: offset, events: [] });
      return;
    } catch {
      // 文件不存在（场次刚切换）
      this.json(res, { platform, roomId, base, nextOffset: 0, events: [], note: "session file missing, reset offset" });
    }
  }

  // ---------------- static ----------------

  private async serveStatic(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    let rel = path === "/" ? "index.html" : path.slice(1);
    rel = rel.replaceAll("/", sep);
    // 防目录穿越：不允许 .. 出现
    if (rel.includes("..")) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("bad request");
      return;
    }
    let st: Stats;
    try {
      st = await stat(join(PUBLIC_DIR, rel));
    } catch {
      // SPA 兜底：未知路径回 index.html
      try {
        st = await stat(join(PUBLIC_DIR, "index.html"));
        rel = "index.html";
      } catch {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
    }
    if (!st.isFile()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const type = MIME[extname(rel).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "content-length": st.size,
      "cache-control": rel.endsWith("index.html") ? "no-cache" : "public, max-age=60",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(join(PUBLIC_DIR, rel)).pipe(res);
  }

  // ---------------- 房间管理（写操作） ----------------
  // 机制：Web 进程直写 registry.db（better-sqlite3 支持多进程 WAL 并发）
  // + 写 run/rooms.pending.json 通知 record 进程热加载（30s 内消费）

  private async registry() {
    // 动态 import（编译产物 ESM）
    const { RoomRegistry } = await import("../core/registry.js");
    return RoomRegistry.forRoot(this.opt.storageRoot);
  }

  private async appendPending(op: Record<string, unknown>): Promise<void> {
    const { writeFile, readFile } = await import("node:fs/promises");
    const p = join(this.opt.storageRoot, "run", "rooms.pending.json");
    let list: unknown[] = [];
    try {
      list = JSON.parse(await readFile(p, "utf8")) as unknown[];
      if (!Array.isArray(list)) list = [];
    } catch { /* 不存在 */ }
    list.push(op);
    await writeFile(p, JSON.stringify(list, null, 2), "utf8");
  }

  private async apiManageList(res: ServerResponse): Promise<void> {
    try {
      const reg = await this.registry();
      const rooms = reg.listRooms();
      reg.close();
      this.json(res, { rooms });
    } catch (e) {
      this.json(res, { error: String(e), rooms: [] });
    }
  }

  private async apiManageAdd(res: ServerResponse, body: string): Promise<void> {
    try {
      const input = JSON.parse(body) as { platform?: string; room_id?: string; remark?: string; name?: string };
      const platform = String(input.platform ?? "huya").toLowerCase();
      const roomId = String(input.room_id ?? "").trim();
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(roomId)) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "room_id 非法（1-32 位字母数字）" }));
        return;
      }
      const reg = await this.registry();
      const row = reg.addRoom({ platform, room_id: roomId, name: input.name ?? null, remark: input.remark ?? null, enabled: true });
      reg.close();
      await this.appendPending({ action: "add", platform, room_id: roomId, name: input.name ?? null, remark: input.remark ?? null });
      this.json(res, { ok: true, room: row, note: "record 进程 30s 内热加载生效" });
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  }

  private async apiManageToggle(res: ServerResponse, body: string): Promise<void> {
    try {
      const input = JSON.parse(body) as { id?: number; enabled?: boolean };
      if (input.id == null || typeof input.enabled !== "boolean") {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "需要 id 和 enabled" }));
        return;
      }
      const reg = await this.registry();
      const ok = reg.updateRoom(input.id, { enabled: input.enabled });
      reg.close();
      if (!ok) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "房间不存在" }));
        return;
      }
      await this.appendPending({ action: "toggle", id: input.id, enabled: input.enabled });
      this.json(res, { ok: true });
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  }

  private async apiManagePause(res: ServerResponse, body: string, paused: boolean): Promise<void> {
    try {
      const input = JSON.parse(body) as { id?: number };
      if (input.id == null) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "需要 id" }));
        return;
      }
      const reg = await this.registry();
      // 查房间号（pending 通知用）
      const room = reg.listRooms().find((r) => r.id === input.id);
      const ok = reg.updateRoom(input.id, { recording_paused: paused });
      reg.close();
      if (!ok || !room) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "房间不存在" }));
        return;
      }
      await this.appendPending({
        action: paused ? "pause_record" : "resume_record",
        platform: room.platform,
        room_id: room.room_id,
      });
      this.json(res, { ok: true, note: paused ? "已暂停录制（探测继续），record 进程 30s 内生效" : "已恢复录制" });
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  }

  private async apiManageRemove(res: ServerResponse, body: string): Promise<void> {
    try {
      const input = JSON.parse(body) as { id?: number };
      if (input.id == null) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "需要 id" }));
        return;
      }
      const reg = await this.registry();
      const ok = reg.removeRoom(input.id);
      reg.close();
      if (!ok) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "房间不存在" }));
        return;
      }
      await this.appendPending({ action: "remove", id: input.id });
      this.json(res, { ok: true });
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  }

  // ---------------- helpers ----------------

  private async findCurrentStats(platform: string, roomId: string): Promise<unknown> {
    const base = await this.findLatestSessionBase(platform, roomId);
    if (!base) return null;
    return readJsonSafe(join(this.opt.storageRoot, platform, roomId, base + ".stats.json"));
  }

  private async findLatestSessionBase(platform: string, roomId: string): Promise<string | null> {
    const dir = join(this.opt.storageRoot, platform, roomId);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".xml"));
    } catch {
      return null;
    }
    const bases = files.map((f) => f.slice(0, -4)).sort();
    return bases.length ? (bases[bases.length - 1] as string) : null;
  }

  private async listSessionFiles(platform: string, roomId: string): Promise<SessionBrief[]> {
    const dir = join(this.opt.storageRoot, platform, roomId);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".xml"));
    } catch {
      return [];
    }
    const out: SessionBrief[] = [];
    for (const f of files) {
      const base = f.slice(0, -4);
      if (!isValidBase(base)) continue;
      const xmlPath = join(dir, base + ".xml");
      const [xmlSt, jsonlSt, tail] = await Promise.all([
        statSafe(xmlPath),
        statSafe(join(dir, base + ".jsonl")),
        readTail(xmlPath, 64),
      ]);
      out.push({
        base,
        startMs: parseStartStamp(base),
        xmlBytes: xmlSt?.size ?? 0,
        jsonlBytes: jsonlSt?.size ?? 0,
        statsPath: join(dir, base + ".stats.json"),
        closed: tail.includes("</i>"),
        recovered: tail.includes("recovered: true"),
      });
    }
    out.sort((a, b) => b.startMs - a.startMs);
    return out;
  }
}

// ---------------- module-level helpers ----------------

async function readJsonSafe(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function statSafe(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

async function readTail(path: string, bytes: number): Promise<string> {
  try {
    const fh = await open(path, "r");
    try {
      const st = await fh.stat();
      const start = Math.max(0, st.size - bytes);
      const buf = Buffer.alloc(Math.min(bytes, st.size));
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

async function readFileRange(path: string, offset: number, length: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

function parseStartStamp(base: string): number {
  const m = base.match(/^(\d{8})_(\d{6})/);
  const d = m?.[1];
  const t = m?.[2];
  if (!d || !t) return 0;
  return new Date(
    Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6, 8)),
    Number(t.slice(0, 2)), Number(t.slice(2, 4)), Number(t.slice(4, 6)),
  ).getTime();
}

function parseLenient(l: string): unknown {
  try {
    return JSON.parse(l);
  } catch {
    return { parse_error: true, raw: l.slice(0, 200) };
  }
}

function isValidBase(base: string): boolean {
  return /^\d{8}_\d{6}\d+$/.test(base);
}

async function getDiskUsage(root: string): Promise<DiskInfo | null> {
  // Node ≥ 19 内置 statfs：跨平台、无编码问题（fsutil 中文 Windows 上是 GBK 输出）
  try {
    const st = await statfs(root);
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    if (total <= 0) return null;
    return { free, total, usagePct: ((total - free) / total) * 100 };
  } catch {
    return null;
  }
}

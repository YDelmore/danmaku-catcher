/**
 * Web 控制台（方案 §11 P1 路线图）：
 * 零依赖 node:http 实现，只读 API + 静态页（public/）+ 房间管理写接口。
 * - GET /api/overview              心跳 + 全房间当前状态 + 磁盘用量/阈值
 * - GET /api/rooms                 房间列表（扫描 storage root 二级目录）
 * - GET /api/history               全房间历史场次（按开始时间倒序，一次请求）
 * - GET /api/rooms/:p/:r/sessions  场次列表（扫 xml 文件 + 读 stats）
 * - GET /api/rooms/:p/:r/tail      JSONL 增量尾读（轮询；types / raw=0 / from=end 可选）
 * - GET /api/sessions/:p/:r/:base  场次详情（stats + jsonl；fields / limit / before / types / raw 可选）
 * - GET /api/sessions/:p/:r/:base/search   整场事件搜索（关键词）
 * - POST /api/manage/rooms/...     房间管理（registry 直写 + pending 通知热加载）
 * - GET /*                         静态文件（public/）
 *
 * 设计原则：与录制进程完全解耦——只读文件（heartbeat.json / stats.json / jsonl），
 * 不持有 WS 连接、不写录制数据，挂了不影响录制。
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, type Stats } from "node:fs";
import { readFile, stat, readdir, open, statfs } from "node:fs/promises";
import { join, extname, sep } from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { fetchRoomExtract } from "../protocols/huya/extract.js";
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
  /** 磁盘告警 / 停录阈值（%）：仅回给前端做着色提示，不参与判定 */
  diskWarnPct?: number;
  diskStopPct?: number;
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

type EventRecord = Record<string, unknown>;

/** stats.json 中总览用到的字段 */
interface StatsLite {
  last_online?: number | null;
  summary?: Record<string, unknown>;
  session?: Record<string, unknown>;
  timelines?: { danma?: Record<string, number> } | null;
}

export class WebServer {
  private httpServer: ReturnType<typeof createServer> | null = null;

  constructor(private opt: WebServerOptions) {}

  /** 监听；resolve 实际端口（传 0 时由系统分配，测试用） */
  listen(): Promise<number> {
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
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        const addr = server.address();
        const actual = typeof addr === "object" && addr ? addr.port : port;
        this.opt.log?.info(`web console: http://${host}:${actual}`);
        resolve(actual);
      });
    });
  }

  close(): void {
    this.httpServer?.closeAllConnections();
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
      const qs = url.searchParams;
      const m = path.match(/^\/api\/rooms\/([^/]+)\/([^/]+)\/(sessions|tail)$/);
      if (m) {
        const [, platform, roomId, action] = m as [string, string, string, string];
        if (action === "sessions") return this.apiSessions(res, platform, roomId);
        return this.apiTail(res, platform, roomId, qs);
      }
      const search = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/([^/]+)\/search$/);
      if (search) {
        const [, p, r, b] = search as [string, string, string, string];
        return this.apiSessionSearch(res, p, r, b, qs);
      }
      const s = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/(.+)$/);
      if (s) {
        const [, p, r, b] = s as [string, string, string, string];
        return this.apiSessionDetail(res, p, r, b, qs);
      }

      if (path === "/api/overview") return this.apiOverview(res);
      if (path === "/api/rooms") return this.apiRooms(res);
      if (path === "/api/history") return this.apiHistory(res, qs);
      if (path === "/api/disk") return this.apiDisk(res);
      if (path === "/api/parse-url") return this.apiParseUrl(res, qs);
      // ---- 房间管理（写操作：pending 文件 + registry 直写） ----
      if (path.startsWith("/api/manage/rooms") && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        if (path === "/api/manage/rooms") return this.apiManageAdd(res, body);
        if (path === "/api/manage/rooms/toggle") return this.apiManageToggle(res, body);
        if (path === "/api/manage/rooms/remove") return this.apiManageRemove(res, body);
        if (path === "/api/manage/rooms/pause") return this.apiManagePause(res, body, true);
        if (path === "/api/manage/rooms/resume") return this.apiManagePause(res, body, false);
        if (path === "/api/manage/rooms/update") return this.apiManageUpdate(res, body);
      }
      if (path === "/api/manage/rooms" && req.method === "GET") return this.apiManageList(res);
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

  private jsonError(res: ServerResponse, status: number, error: string): void {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error }));
  }

  // ---------------- overview / rooms ----------------

  private async apiOverview(res: ServerResponse): Promise<void> {
    const root = this.opt.storageRoot;
    const [hbRaw, disk, rootSt] = await Promise.all([
      readJsonSafe(join(root, "run", "heartbeat.json")),
      getDiskUsage(root),
      statSafe(root),
    ]);
    const hb = hbRaw as { pid?: number; ts?: number; rooms?: Array<Record<string, unknown>> } | null;
    const now = Date.now();
    const regMap = await this.registryInfo();
    const rooms: Array<Record<string, unknown>> = [];
    if (hb?.rooms) {
      for (const r of hb.rooms) {
        const platform = String(r.platform);
        const roomId = String(r.roomId);
        const cur = await this.findCurrentStats(platform, roomId);
        const regInfo = regMap.get(`${platform}/${roomId}`);
        const stats = cur?.stats as StatsLite | null | undefined;
        const sess = stats?.session;
        const sum = stats?.summary;
        rooms.push({
          ...r,
          online_now: stats?.last_online ?? null,
          danmu_total: sum?.danmu_count ?? null,
          interact_users: sum?.interact_users ?? null,
          gift_total_value: sum?.gift_total_value ?? null,
          // 待播房间没有新场次时，这里是最上一场的 stats：前端据 session_closed 标成"上一场"
          session_base: cur?.base ?? null,
          session_closed: cur?.closed ?? null,
          session_start: sess?.start_wall ?? null,
          // 迷你图数据随总览一次带回，卡片不必再逐个请求场次详情
          danma_timeline: stats?.timelines?.danma ?? null,
          // 待播房间没有当前场次 stats：退回注册表里回填过的主播名
          room_owner: sess?.user_name ?? regInfo?.name ?? null,
          remark: regInfo?.remark ?? null,
          reg_id: regInfo?.id ?? null,
        });
      }
    }
    this.json(res, {
      pid: hb?.pid ?? null,
      heartbeat_ts: hb?.ts ?? null,
      heartbeat_age_sec: hb?.ts ? Math.round((now - hb.ts) / 1000) : null,
      running: hb?.ts ? now - hb.ts < 90_000 : false,
      storage_root: root,
      root_exists: !!rootSt?.isDirectory(),
      disk,
      disk_warn_pct: this.opt.diskWarnPct ?? null,
      disk_stop_pct: this.opt.diskStopPct ?? null,
      rooms,
    }, 3);
  }

  private async apiRooms(res: ServerResponse): Promise<void> {
    const rooms: Array<Record<string, unknown>> = [];
    for (const r of await this.listRoomDirs()) {
      const sessions = await this.listSessionFiles(r.platform, r.roomId);
      rooms.push({
        ...r,
        sessionCount: sessions.length,
        totalBytes: sessions.reduce((a, s) => a + s.xmlBytes + s.jsonlBytes, 0),
        lastSessionAt: sessions.length ? Math.max(...sessions.map((s) => s.startMs)) : null,
      });
    }
    this.json(res, { rooms });
  }

  /** 全房间历史场次：一次请求拿齐（替代前端逐房间 N+1 请求），只读前 limit 场的 stats */
  private async apiHistory(res: ServerResponse, qs: URLSearchParams): Promise<void> {
    const limit = clampInt(qs.get("limit"), 60, 1, 500);
    const fPlatform = qs.get("platform");
    const fRoom = qs.get("roomId");
    const all: Array<SessionBrief & { platform: string; roomId: string }> = [];
    for (const r of await this.listRoomDirs()) {
      if ((fPlatform && r.platform !== fPlatform) || (fRoom && r.roomId !== fRoom)) continue;
      for (const s of (await this.listSessionFiles(r.platform, r.roomId)).slice(0, limit)) all.push({ ...s, ...r });
    }
    all.sort((a, b) => b.startMs - a.startMs);
    const top = all.slice(0, limit);
    const sessions = await Promise.all(top.map(async (s) => {
      const st = (await readJsonSafe(s.statsPath)) as Record<string, unknown> | null;
      return {
        platform: s.platform,
        roomId: s.roomId,
        base: s.base,
        startMs: s.startMs,
        xmlBytes: s.xmlBytes,
        jsonlBytes: s.jsonlBytes,
        closed: s.closed,
        recovered: s.recovered,
        summary: st?.summary ?? null,
        session: st?.session ?? null,
      };
    }));
    this.json(res, { count: sessions.length, sessions });
  }

  private async apiDisk(res: ServerResponse): Promise<void> {
    this.json(res, { disk: await getDiskUsage(this.opt.storageRoot) });
  }

  /** GET /api/parse-url?input=<链接或房间号> —— 快速添加：自动识别虎牙平台并预填房间信息 */
  private async apiParseUrl(res: ServerResponse, qs: URLSearchParams): Promise<void> {
    const input = String(qs.get("input") ?? "").trim();
    if (!input) { this.jsonError(res, 400, "请输入直播间链接或房间号"); return; }

    // 1) 从链接或裸号提取房间号
    let platform = "huya";
    let roomId = "";
    const huyaMatch = input.match(/(?:https?:\/\/)?(?:www\.|m\.)?huya\.com\/(\d+)/i);
    if (huyaMatch) {
      roomId = huyaMatch[1]!;
    } else if (/^[a-zA-Z0-9_-]{1,32}$/.test(input)) {
      roomId = input; // 裸房间号，默认虎牙
    } else {
      this.jsonError(res, 400, "无法识别的直播间链接或房间号（当前仅支持虎牙）");
      return;
    }
    if (!/^\d+$/.test(roomId)) {
      this.jsonError(res, 400, "虎牙房间号需为数字");
      return;
    }

    // 2) 复用现有提取器拿三元组 + 开播状态 + 主播名
    try {
      const info = await fetchRoomExtract(roomId, AbortSignal.timeout(8000));
      this.json(res, {
        platform,
        roomId,
        ownerName: info.ownerName,
        living: info.living,
        roomTitle: info.roomTitle,
        liveStartTime: info.liveStartTime,
      });
    } catch (e) {
      this.jsonError(res, 400, `房间信息获取失败：${String(e)}`);
    }
  }

  // ---------------- sessions ----------------

  private async apiSessions(res: ServerResponse, platform: string, roomId: string): Promise<void> {
    if (!isSafeSegment(platform) || !isSafeSegment(roomId)) {
      this.jsonError(res, 400, "bad room");
      return;
    }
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

  /**
   * 场次详情。查询参数：
   * - fields=stats     只返回 stats（不读 jsonl；卡片迷你图 / 详情页轮询用）
   * - types=a,b        只保留这些事件类型
   * - raw=0            去掉平台原始报文 raw（界面用不到，体积大头）
   * - limit=N          只取最近 N 条（文件尾窗口读取，不整文件加载）
   * - before=<秒>      取 ts_elapsed 早于该时刻的最近 N 条（向前翻页）
   */
  private async apiSessionDetail(res: ServerResponse, platform: string, roomId: string, base: string, qs?: URLSearchParams): Promise<void> {
    if (!isSafeSegment(platform) || !isSafeSegment(roomId) || !isValidBase(base)) {
      this.jsonError(res, 400, "bad session");
      return;
    }
    const dir = join(this.opt.storageRoot, platform, roomId);
    const stats = (await readJsonSafe(join(dir, base + ".stats.json"))) as Record<string, unknown> | null;
    if (qs?.get("fields") === "stats") {
      this.json(res, { platform, roomId, base, stats });
      return;
    }
    const types = parseTypes(qs?.get("types"));
    const stripRaw = qs?.get("raw") === "0";
    const limit = clampInt(qs?.get("limit"), 0, 1, 5000);
    const beforeRaw = qs?.get("before");
    const before = beforeRaw != null && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : null;
    const path = join(dir, base + ".jsonl");
    let events: EventRecord[] = [];
    let truncated = false;
    try {
      if (before != null) {
        const r = await scanEvents(path, { before, limit: limit || 200, types });
        events = r.events;
        truncated = r.truncated;
      } else if (limit > 0) {
        const r = await tailEvents(path, limit, types);
        events = r.events;
        truncated = r.truncated;
      } else {
        const raw = await readFile(path, "utf8");
        events = decodeLines(Buffer.from(raw, "utf8"), types);
      }
    } catch {
      /* 无 jsonl */
    }
    if (stripRaw) stripRawField(events);
    this.json(res, { platform, roomId, base, stats, events, truncated });
  }

  /** 整场搜索：按关键词匹配弹幕内容 / 用户名 / 礼物名（大小写不敏感） */
  private async apiSessionSearch(res: ServerResponse, platform: string, roomId: string, base: string, qs: URLSearchParams): Promise<void> {
    if (!isSafeSegment(platform) || !isSafeSegment(roomId) || !isValidBase(base)) {
      this.jsonError(res, 400, "bad session");
      return;
    }
    const q = (qs.get("q") ?? "").trim();
    if (!q) {
      this.jsonError(res, 400, "缺少关键词 q");
      return;
    }
    const limit = clampInt(qs.get("limit"), 300, 1, 2000);
    let events: EventRecord[] = [];
    let total = 0;
    try {
      const r = await scanEvents(join(this.opt.storageRoot, platform, roomId, base + ".jsonl"), { q, limit, types: parseTypes(qs.get("types")) });
      events = r.events;
      total = r.total;
    } catch {
      /* 无 jsonl */
    }
    stripRawField(events);
    this.json(res, { platform, roomId, base, query: q, total, truncated: total > events.length, events });
  }

  /**
   * JSONL 增量尾读。
   * - offset=N          从字节 N 起读；nextOffset 始终停在完整行之后（半行留到下次）
   * - from=end          首次进入直接跳到文件末尾（可选 tailBytes=N 回看末尾若干字节），
   *                     避免把整场历史当成实时弹幕重放
   * - types / raw=0     同场次详情
   */
  private async apiTail(res: ServerResponse, platform: string, roomId: string, qs: URLSearchParams): Promise<void> {
    if (!isSafeSegment(platform) || !isSafeSegment(roomId)) {
      this.jsonError(res, 400, "bad room");
      return;
    }
    const latest = await this.findLatestSessionBase(platform, roomId);
    if (!latest) {
      this.json(res, { platform, roomId, base: null, nextOffset: 0, events: [] });
      return;
    }
    const base = qs.get("base") || latest;
    if (!isValidBase(base)) {
      this.jsonError(res, 400, "bad base");
      return;
    }
    const types = parseTypes(qs.get("types"));
    const stripRaw = qs.get("raw") === "0";
    const requested = Number(qs.get("offset") ?? "0");
    let offset = Number.isFinite(requested) && requested >= 0 ? Math.floor(requested) : 0;
    const path = join(this.opt.storageRoot, platform, roomId, base + ".jsonl");
    try {
      const st = await stat(path);
      if (qs.get("from") === "end") {
        const tailBytes = clampInt(qs.get("tailBytes"), 0, 0, 512_000);
        offset = Math.max(offset, st.size - tailBytes);
      }
      const none = (nextOffset: number) => this.json(res, { platform, roomId, base, nextOffset, events: [] });
      if (st.size <= offset) return none(offset);
      // 多读 offset 前一个字节：判断 offset 是否正好落在行首（自己的 nextOffset 一定是）
      const pre = offset > 0 ? 1 : 0;
      const buf = await readBufferRange(path, offset - pre, Math.min(st.size - offset, 2_000_000) + pre);
      let start = pre;
      if (pre && buf[0] !== 0x0a) {
        // 起始 offset 落在行中间：丢弃第一个不完整行
        const nl = buf.indexOf(0x0a, 1);
        if (nl < 0) return none(offset);
        start = nl + 1;
      }
      let end = buf.length;
      if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
        // 末尾是半行：只返回到最后一个换行为止
        const last = buf.lastIndexOf(0x0a);
        if (last < start) return none(offset);
        end = last + 1;
      }
      const events = decodeLines(buf.subarray(start, end), types);
      if (stripRaw) stripRawField(events);
      this.json(res, { platform, roomId, base, nextOffset: offset - pre + end, events });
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
      // 本地工具：app/ 下的前端资源改动频繁，禁用强缓存避免调试时反复升版本号；其它静态资源保留短缓存
      "cache-control": rel.endsWith("index.html") || rel.startsWith(`app${sep}`) ? "no-cache" : "public, max-age=60",
      "x-content-type-options": "nosniff",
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

  /** 注册表里的主播名 / 备注（只读、尽力而为：库不存在或不可读时返回空表，不创建库） */
  private async registryInfo(): Promise<Map<string, { id: number; name: string | null; remark: string | null }>> {
    const map = new Map<string, { id: number; name: string | null; remark: string | null }>();
    try {
      if (!existsSync(join(this.opt.storageRoot, "registry.db"))) return map;
      const reg = await this.registry();
      try {
        for (const row of reg.listRooms()) map.set(`${row.platform}/${row.room_id}`, { id: row.id, name: row.name, remark: row.remark });
      } finally {
        reg.close();
      }
    } catch { /* registry 不可用：忽略 */ }
    return map;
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
      let rooms: unknown;
      try {
        rooms = reg.listRooms();
      } finally {
        reg.close();
      }
      this.json(res, { rooms });
    } catch (e) {
      this.jsonError(res, 500, String(e));
    }
  }

  private async apiManageAdd(res: ServerResponse, body: string): Promise<void> {
    try {
      const input = JSON.parse(body) as { platform?: string; room_id?: string; remark?: string; name?: string };
      const platform = String(input.platform ?? "huya").toLowerCase();
      const roomId = String(input.room_id ?? "").trim();
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(roomId)) {
        this.jsonError(res, 400, "房间号需为 1-32 位字母或数字");
        return;
      }
      const reg = await this.registry();
      let row: unknown;
      try {
        row = reg.addRoom({ platform, room_id: roomId, name: input.name ?? null, remark: input.remark ?? null, enabled: true });
      } finally {
        reg.close();
      }
      await this.appendPending({ action: "add", platform, room_id: roomId, name: input.name ?? null, remark: input.remark ?? null });
      this.json(res, { ok: true, room: row, note: "录制进程 30 秒内生效" });
    } catch (e) {
      this.jsonError(res, 500, String(e));
    }
  }

  private async apiManageToggle(res: ServerResponse, body: string): Promise<void> {
    try {
      const input = JSON.parse(body) as { id?: number; enabled?: boolean };
      if (input.id == null || typeof input.enabled !== "boolean") {
        this.jsonError(res, 400, "需要 id 和 enabled");
        return;
      }
      const reg = await this.registry();
      let ok: boolean;
      try {
        ok = reg.updateRoom(input.id, { enabled: input.enabled });
      } finally {
        reg.close();
      }
      if (!ok) {
        this.jsonError(res, 404, "房间不存在");
        return;
      }
      await this.appendPending({ action: "toggle", id: input.id, enabled: input.enabled });
      this.json(res, { ok: true });
    } catch (e) {
      this.jsonError(res, 500, String(e));
    }
  }

  private async apiManagePause(res: ServerResponse, body: string, paused: boolean): Promise<void> {
    try {
      const input = JSON.parse(body) as { id?: number };
      if (input.id == null) {
        this.jsonError(res, 400, "需要 id");
        return;
      }
      const reg = await this.registry();
      let room: { platform: string; room_id: string } | undefined;
      let ok: boolean;
      try {
        // 查房间号（pending 通知用）
        room = reg.listRooms().find((r) => r.id === input.id);
        ok = reg.updateRoom(input.id, { recording_paused: paused });
      } finally {
        reg.close();
      }
      if (!ok || !room) {
        this.jsonError(res, 404, "房间不存在");
        return;
      }
      await this.appendPending({ action: paused ? "pause_record" : "resume_record", platform: room.platform, room_id: room.room_id });
      this.json(res, { ok: true, note: "录制进程 30 秒内生效" });
    } catch (e) {
      this.jsonError(res, 500, String(e));
    }
  }

  private async apiManageRemove(res: ServerResponse, body: string): Promise<void> {
    try {
      const input = JSON.parse(body) as { id?: number };
      if (input.id == null) {
        this.jsonError(res, 400, "需要 id");
        return;
      }
      const reg = await this.registry();
      let ok: boolean;
      try {
        ok = reg.removeRoom(input.id);
      } finally {
        reg.close();
      }
      if (!ok) {
        this.jsonError(res, 404, "房间不存在");
        return;
      }
      await this.appendPending({ action: "remove", id: input.id });
      this.json(res, { ok: true });
    } catch (e) {
      this.jsonError(res, 500, String(e));
    }
  }

  /** 改备注 / 主播名（仅注册表元数据，录制进程不需要热加载） */
  private async apiManageUpdate(res: ServerResponse, body: string): Promise<void> {
    try {
      const input = JSON.parse(body) as { id?: number; remark?: string | null; name?: string | null };
      if (input.id == null) {
        this.jsonError(res, 400, "需要 id");
        return;
      }
      const patch: { remark?: string | null; name?: string | null } = {};
      if ("remark" in input) patch.remark = input.remark ? String(input.remark).trim() || null : null;
      if ("name" in input) patch.name = input.name ? String(input.name).trim() || null : null;
      const reg = await this.registry();
      let ok: boolean;
      try {
        ok = reg.updateRoom(input.id, patch);
      } finally {
        reg.close();
      }
      if (!ok) {
        this.jsonError(res, 404, "房间不存在");
        return;
      }
      this.json(res, { ok: true });
    } catch (e) {
      this.jsonError(res, 500, String(e));
    }
  }

  // ---------------- helpers ----------------

  /** 最近一场（按 xml 文件名）的 stats；连带场次日志是否已闭合 */
  private async findCurrentStats(platform: string, roomId: string): Promise<{ base: string; stats: Record<string, unknown> | null; closed: boolean } | null> {
    const base = await this.findLatestSessionBase(platform, roomId);
    if (!base) return null;
    const dir = join(this.opt.storageRoot, platform, roomId);
    const [stats, tail] = await Promise.all([
      readJsonSafe(join(dir, base + ".stats.json")),
      readTail(join(dir, base + ".xml"), 64),
    ]);
    return { base, stats: stats as Record<string, unknown> | null, closed: tail.includes("</i>") };
  }

  private async findLatestSessionBase(platform: string, roomId: string): Promise<string | null> {
    const dir = join(this.opt.storageRoot, platform, roomId);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".xml"));
    } catch {
      return null;
    }
    const bases = files.map((f) => f.slice(0, -4)).filter(isValidBase).sort();
    return bases.length ? (bases[bases.length - 1] as string) : null;
  }

  /** storage root 下的 {platform}/{roomId} 目录（跳过 run / 回收站 / 隐藏目录） */
  private async listRoomDirs(): Promise<Array<{ platform: string; roomId: string }>> {
    const root = this.opt.storageRoot;
    let platforms: string[] = [];
    try {
      platforms = (await readdir(root)).filter((d) => !d.startsWith(".") && d !== "run" && d !== "_trash" && isSafeSegment(d));
    } catch {
      // root 不存在
    }
    const rooms: Array<{ platform: string; roomId: string }> = [];
    for (const platform of platforms) {
      let roomDirs: string[];
      try {
        roomDirs = (await readdir(join(root, platform), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        continue;
      }
      for (const roomId of roomDirs) if (isSafeSegment(roomId)) rooms.push({ platform, roomId });
    }
    return rooms;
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

async function readBufferRange(path: string, offset: number, length: number): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** 字节区间 → 事件列表（在换行符上切分，不受多字节字符截断影响）；解析失败或无类型的行丢弃 */
function decodeLines(buf: Buffer, types: Set<string> | null): EventRecord[] {
  const out: EventRecord[] = [];
  for (const line of buf.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const type = (e as EventRecord | null)?.type;
    if (typeof type !== "string" || (types && !types.has(type))) continue;
    out.push(e as EventRecord);
  }
  return out;
}

/** 文件尾窗口取最近 limit 条匹配事件（不整文件加载） */
async function tailEvents(path: string, limit: number, types: Set<string> | null): Promise<{ events: EventRecord[]; truncated: boolean }> {
  const st = await stat(path);
  const windowBytes = Math.min(Math.max(limit * 700, 262_144), 8_000_000);
  const offset = Math.max(0, st.size - windowBytes);
  const buf = await readBufferRange(path, offset, st.size - offset);
  let start = 0;
  if (offset > 0 && buf.length > 0 && buf[0] !== 0x0a) {
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return { events: [], truncated: true };
    start = nl + 1;
  }
  let end = buf.length;
  if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
    const last = buf.lastIndexOf(0x0a);
    if (last < start) return { events: [], truncated: offset + start > 0 };
    end = last + 1;
  }
  const all = decodeLines(buf.subarray(start, end), types);
  return { events: all.slice(-limit), truncated: offset + start > 0 || all.length > limit };
}

/**
 * 流式扫描整份 jsonl（不整文件入内存）。
 * - 给 before：保留 ts_elapsed < before 的最后 limit 条（向前翻页）
 * - 给 q：保留最先命中的 limit 条，并统计全部命中数 total
 */
async function scanEvents(
  path: string,
  o: { before?: number; q?: string; limit: number; types: Set<string> | null },
): Promise<{ events: EventRecord[]; total: number; truncated: boolean }> {
  const events: EventRecord[] = [];
  let total = 0;
  const needle = o.q ? o.q.toLowerCase() : null;
  const rl = readline.createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ev = e as EventRecord | null;
    if (!ev || typeof ev.type !== "string" || (o.types && !o.types.has(ev.type))) continue;
    if (o.before != null && !(Number(ev.ts_elapsed) < o.before)) continue;
    if (needle != null && !eventMatches(ev, needle)) continue;
    total++;
    if (o.before != null) {
      events.push(ev);
      if (events.length > o.limit) events.shift();
    } else if (events.length < o.limit) {
      events.push(ev);
    }
  }
  return { events, total, truncated: total > events.length };
}

function eventMatches(e: EventRecord, needle: string): boolean {
  if (typeof e.uname === "string" && e.uname.toLowerCase().includes(needle)) return true;
  if (typeof e.text === "string" && e.text.toLowerCase().includes(needle)) return true;
  const gift = e.gift as { name?: unknown } | undefined;
  return typeof gift?.name === "string" && gift.name.toLowerCase().includes(needle);
}

function stripRawField(events: EventRecord[]): void {
  for (const e of events) delete e.raw;
}

function parseTypes(raw: string | null | undefined): Set<string> | null {
  if (!raw) return null;
  const set = new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
  return set.size ? set : null;
}

function clampInt(raw: string | null | undefined, dflt: number, min: number, max: number): number {
  const n = Number(raw);
  return raw != null && raw !== "" && Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), min), max) : dflt;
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

function isValidBase(base: string): boolean {
  return /^\d{8}_\d{6}\d+$/.test(base);
}

/** URL 路径段（平台 / 房间号）：拒绝分隔符、穿越与控制字符 */
function isSafeSegment(s: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(s);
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

/**
 * JsonlWriter（方案 5.3）：JSONL 事件流写入（与 XML 同批 flush）。
 * StatsCollector（方案 2.3）：10 秒桶时间线，60s 原子覆盖写 stats.json。
 */

import { appendFile, mkdir, writeFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DanmakuEvent } from "../core/events.js";
import type { XmlMetadata } from "./xml.js";

const BUCKET_SEC = 10;

export interface JsonlRow {
  line: string;
}

export function formatJsonlRow(e: DanmakuEvent, saveRaw: boolean): JsonlRow {
  const o: Record<string, unknown> = {
    v: 1,
    type: e.type,
    ts_elapsed: round3(e.ts.elapsed),
    ts_wall: e.ts.wall,
    ts_recv: e.ts.recv,
    uid: e.uid,
    uname: e.uname,
  };
  if (e.chat) o.text = e.chat.text, o.color = e.chat.color, o.mode = e.chat.mode;
  if (e.medal) o.medal = e.medal;
  if (e.gift) o.gift = e.gift;
  if (e.sc) o.sc = e.sc;
  if (e.guard) o.guard = e.guard;
  if (e.enter) o.enter = e.enter;
  if (e.online) o.online = e.online;
  if (e.title_change) o.title_change = e.title_change;
  if (saveRaw && e.raw) o.raw = e.raw;
  return { line: JSON.stringify(o) };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export class JsonlWriter {
  private pending: string[] = [];
  private closed = false;
  private lineCount = 0;

  constructor(private filePath: string) {}

  async open(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
  }

  push(row: JsonlRow): void {
    if (this.closed) return;
    this.pending.push(row.line);
    this.lineCount++;
    // JSONL 不做水位保护由引擎统一处理（同一事件已计入 XML 水位）
  }

  get count(): number {
    return this.lineCount;
  }

  async flush(force = false): Promise<void> {
    if ((!force && this.closed) || this.pending.length === 0) return;
    const payload = this.pending.join("\n") + "\n";
    this.pending = [];
    try {
      await appendFile(this.filePath, payload, "utf8");
    } catch {
      // JSONL 允许丢失（权威数据在 XML；JSONL 是元数据补充）——丢弃并继续
      this.pending = [];
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.flush(true);
    // 空文件删除
    if (this.lineCount === 0) {
      await import("node:fs/promises").then((m) => m.rm(this.filePath, { force: true }));
    }
  }
}

// ---------------- StatsCollector ----------------

export interface StatsTimeline {
  /** 10 秒桶 → 数值（弹幕数 / 礼物金额 / 进场数 / 在线人数） */
  danma: Record<number, number>;
  gift_count: Record<number, number>;
  gift_value: Record<number, number>;
  enter: Record<number, number>;
  online: Record<number, number>;
}

export interface StatsFile {
  schema_version: number;
  session: {
    platform: string;
    room_id: string;
    user_name: string | null;
    start_wall: number;
    live_start_time: number;
    recovered: boolean;
  };
  summary: {
    danmu_count: number;
    gift_total_value: number;
    gift_count: number;
    enter_count: number;
    interact_users: number;
    peak_online: number;
    title_changes: number;
  };
  timelines: StatsTimeline;
  title_changes: Array<{ ts_elapsed: number; title: string }>;
  last_online: number | null;
}

export class StatsCollector {
  private users = new Set<string>();
  private peakOnline = 0;
  private danmuCount = 0;
  private giftValue = 0;
  private giftCountN = 0;
  private enterCount = 0;
  private lastOnline: number | null = null;
  private titleChanges: Array<{ ts_elapsed: number; title: string }> = [];
  private timelines: StatsTimeline = { danma: {}, gift_count: {}, gift_value: {}, enter: {}, online: {} };

  constructor(
    private metadata: XmlMetadata,
    private liveStart: number,
    private statsPath: string,
  ) {}

  /** 会话恢复（崩溃重启续录场景）时预置已落盘统计 */
  restore(prev: StatsFile): void {
    this.timelines = prev.timelines;
    this.danmuCount = prev.summary.danmu_count;
    this.giftValue = prev.summary.gift_total_value;
    this.giftCountN = prev.summary.gift_count;
    this.enterCount = prev.summary.enter_count;
    this.titleChanges = prev.title_changes;
    this.lastOnline = prev.last_online;
    this.peakOnline = prev.summary.peak_online;
  }

  push(e: DanmakuEvent): void {
    const b = Math.floor(e.ts.elapsed / BUCKET_SEC);
    switch (e.type) {
      case "chat":
        this.timelines.danma[b] = (this.timelines.danma[b] ?? 0) + 1;
        this.danmuCount++;
        if (e.uid && e.uid !== "0") this.users.add(e.uid);
        break;
      case "gift":
        this.timelines.gift_count[b] = (this.timelines.gift_count[b] ?? 0) + 1;
        this.timelines.gift_value[b] = (this.timelines.gift_value[b] ?? 0) + (e.gift?.price ?? 0);
        this.giftCountN++;
        this.giftValue += e.gift?.price ?? 0;
        if (e.uid && e.uid !== "0") this.users.add(e.uid);
        break;
      case "enter":
        this.timelines.enter[b] = (this.timelines.enter[b] ?? 0) + 1;
        this.enterCount++;
        if (e.uid && e.uid !== "0") this.users.add(e.uid);
        break;
      case "online": {
        const count = e.online?.count;
        if (count != null) {
          this.lastOnline = count;
          this.timelines.online[b] = count;
          this.peakOnline = Math.max(this.peakOnline, count);
        }
        break;
      }
      case "title_change":
        this.titleChanges.push({ ts_elapsed: e.ts.elapsed, title: e.title_change?.title ?? "" });
        break;
      default:
        break;
    }
  }

  toFile(): StatsFile {
    return {
      schema_version: 1,
      session: {
        platform: this.metadata.platform,
        room_id: this.metadata.room_id,
        user_name: this.metadata.user_name,
        start_wall: this.metadata.video_start_time,
        live_start_time: this.liveStart,
        recovered: false,
      },
      summary: {
        danmu_count: this.danmuCount,
        gift_total_value: this.giftValue,
        gift_count: this.giftCountN,
        enter_count: this.enterCount,
        interact_users: this.users.size,
        peak_online: this.peakOnline,
        title_changes: this.titleChanges.length,
      },
      timelines: this.timelines,
      title_changes: this.titleChanges,
      last_online: this.lastOnline,
    };
  }

  /** 60s 周期落盘（原子写：tmp + rename） */
  async checkpoint(): Promise<void> {
    await mkdir(dirname(this.statsPath), { recursive: true });
    const tmp = this.statsPath + ".tmp";
    await writeFile(tmp, JSON.stringify(this.toFile()), "utf8");
    await rename(tmp, this.statsPath);
  }

  async close(): Promise<void> {
    await this.checkpoint();
  }
}

// ---------------- naming ----------------

export interface SessionNaming {
  dir: string;
  xmlPath: string;
  jsonlPath: string;
  statsPath: string;
}

export function sessionPaths(root: string, platform: string, roomId: string, sessionStart: Date): SessionNaming {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${sessionStart.getFullYear()}${pad(sessionStart.getMonth() + 1)}${pad(sessionStart.getDate())}_${pad(sessionStart.getHours())}${pad(sessionStart.getMinutes())}${pad(sessionStart.getSeconds())}`;
  const dir = join(root, platform, roomId);
  const base = join(dir, `${stamp}${roomId}`);
  return { dir, xmlPath: `${base}.xml`, jsonlPath: `${base}.jsonl`, statsPath: `${base}.stats.json` };
}

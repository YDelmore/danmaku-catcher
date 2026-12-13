/**
 * Session（方案 §6）：一场直播 = 一组 xml/jsonl/stats 文件。
 * 事件流 → XML 行 + JSONL 行 + stats 桶；持久写失败 → 停录（防 OOM，决策 #32）。
 */

import type { DanmakuEvent } from "./events.js";
import { XmlWriter, formatChatRow, formatGiftRow, formatEnterRow, WritePersistenceError } from "../storage/xml.js";
import { JsonlWriter, formatJsonlRow, StatsCollector, sessionPaths } from "../storage/jsonl.js";
import { trashShortSession } from "../storage/recover.js";

export interface SessionConfig {
  storageRoot: string;
  platform: string;
  roomId: string;
  saveRaw: boolean;
  flushIntervalMs: number;
  statsIntervalMs: number;
  shortSessionMin: number;
  shortSessionMsgs: number;
  log: SessionLogger;
}

export interface SessionLogger {
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
  error(msg: string, ...args: unknown[]): void;
}

export class Session {
  readonly xmlPath: string;
  readonly jsonlPath: string;
  readonly statsPath: string;
  private xml: XmlWriter;
  private jsonl: JsonlWriter;
  private stats: StatsCollector;
  private statsTimer: NodeJS.Timeout | null = null;
  private jsonlTimer: NodeJS.Timeout | null = null;
  private finished = false;
  private sessionStartAt: number;

  constructor(
    private cfg: SessionConfig,
    private live: { ownerName?: string | null; roomTitle?: string | null; liveStartTime?: number },
    sessionStartAt = Date.now(),
  ) {
    this.sessionStartAt = sessionStartAt;
    const paths = sessionPaths(cfg.storageRoot, cfg.platform, cfg.roomId, new Date(sessionStartAt));
    this.xmlPath = paths.xmlPath;
    this.jsonlPath = paths.jsonlPath;
    this.statsPath = paths.statsPath;
    const metadata = {
      platform: cfg.platform,
      room_id: cfg.roomId,
      user_name: live.ownerName ?? null,
      room_title: live.roomTitle ?? null,
      live_start_time: live.liveStartTime ?? sessionStartAt,
      video_start_time: sessionStartAt,
      recorder: "danmaku-catcher/0.1.0",
      schema_version: 1,
    };
    this.xml = new XmlWriter({
      filePath: paths.xmlPath,
      metadata,
      flushIntervalMs: cfg.flushIntervalMs,
      maxFailRounds: 3,
      failRetryMs: 30_000,
      pendingCapBytes: 10 * 1024 * 1024,
      log: cfg.log,
    });
    this.jsonl = new JsonlWriter(paths.jsonlPath);
    this.stats = new StatsCollector(metadata, metadata.live_start_time, paths.statsPath);
  }

  async open(): Promise<void> {
    await this.xml.open();
    await this.jsonl.open();
    await this.stats.checkpoint();
    this.statsTimer = setInterval(() => void this.stats.checkpoint().catch(() => {}), this.cfg.statsIntervalMs);
    // JSONL 与 XML 同周期批量落盘（修复：原先只在 close 时写，录制中不落盘）
    this.jsonlTimer = setInterval(() => void this.jsonl.flush().catch(() => {}), this.cfg.flushIntervalMs);
  }

  /** 全事件计数（含 enter/online 等超集事件；短场次回收与统计用） */
  private totalEvents = 0;

  /** 引擎事件入口：三流同写 */
  onEvent(e: DanmakuEvent): void {
    if (this.finished) return;
    this.totalEvents++;
    // 事件相对时间以本 Session 起点为准（协议层算的是房间级 elapsed；这里重算）
    const now = Date.now();
    const elapsed = Math.max(0, (now - this.sessionStartAt) / 1000);
    const ev = { ...e, ts: { elapsed, wall: e.ts.wall, recv: e.ts.recv } };

    try {
      switch (ev.type) {
        case "chat":
          if (ev.chat) this.xml.push(formatChatRow(ev as never));
          break;
        case "gift":
          if (ev.gift) this.xml.push(formatGiftRow(ev as never));
          break;
        case "enter":
          if (ev.enter) this.xml.push(formatEnterRow(ev as never));
          break;
        default:
          break; // online/title_change 只进 JSONL+stats
      }
      this.jsonl.push(formatJsonlRow(ev, this.cfg.saveRaw));
      this.stats.push(ev);
    } catch (err) {
      if (err instanceof WritePersistenceError) throw err;
      this.cfg.log.warn(`session onEvent skip: ${String(err)}`);
    }
  }

  get xmlStats() {
    return this.xml.stats;
  }

  /** 场次文件 base 名（yyyyMMdd_HHmmss + roomId，供 registry 登记） */
  get baseName(): string {
    return this.xmlPath.replace(/\.xml$/, "").split(/[\\/]/).pop() ?? "";
  }

  /** stats 快照（收尾后仍可读：finish 已 close，StatsCollector 数据在内存） */
  statsSnapshot(): import("../storage/jsonl.js").StatsFile | null {
    try {
      return this.stats.toFile();
    } catch {
      return null;
    }
  }

  async finish(opts: { stopped: boolean }): Promise<{ events: number; deleted: boolean; trashed: boolean; durationMs: number }> {
    if (this.finished) {
      // 已被 emergencyFinish 先行收尾：返回真实统计（幂等）
      return { events: this.totalEvents, deleted: false, trashed: false, durationMs: Date.now() - this.sessionStartAt };
    }
    this.finished = true;
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.jsonlTimer) clearInterval(this.jsonlTimer);
    const stoppedByWriteFailure = this.xml.persistentFailed;
    try {
      await this.xml.flush();
    } catch { /* 已上报 persistent failure */ }
    const closeRes = await this.xml.close({ recovered: stoppedByWriteFailure });
    await this.jsonl.close();
    await this.stats.close();
    const durationMs = Date.now() - this.sessionStartAt;
    let trashed = false;
    if (!opts.stopped) {
      // 正常下播收尾才判短场次回收（手动停止保留数据）
      trashed = await trashShortSession(
        this.cfg.storageRoot,
        this.xmlPath,
        { minutes: this.cfg.shortSessionMin, minEvents: this.cfg.shortSessionMsgs },
        durationMs,
        this.totalEvents,
      );
    }
    return { events: this.totalEvents, deleted: closeRes.deleted || trashed, trashed, durationMs };
  }

  /** 紧急停（SIGTERM 路径）：不判短场次回收 */
  async emergencyFinish(): Promise<void> {
    await this.finish({ stopped: true });
  }
}

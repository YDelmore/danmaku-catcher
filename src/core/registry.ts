/**
 * SQLite 房间注册表（借鉴 biliLive-tools streamer 表 + biliup RoomSpec）：
 * - rooms 表：platform+room_id 唯一约束（biliLive-tools 惯例）、备注、独立配置覆盖、启停
 * - 场次索引表 sessions：录制完成时登记（供 Web 快速查询，替代全目录扫描）
 * - 零后台服务：better-sqlite3 同步 API，WAL 模式，单写者（record 进程）
 *   Web 进程只读连接（reader 模式）
 *
 * 设计要点（对比两个开源项目）：
 * - biliLive-tools：SQLite + UNIQUE(platform, room_id) + created_at —— 采纳
 * - biliup fleet RoomSpec：备注/标题模板 —— 备注采纳，标题模板对弹幕录制无意义不采纳
 * - 实用增强：独立配置覆盖（每房间可覆盖全局默认值，biliLive-tools configurableProps 思路）
 */

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface RoomRow {
  id: number;
  platform: string;
  room_id: string;
  /** 主播名（探测时自动回填） */
  name: string | null;
  /** 用户备注（biliup RoomSpec.remark） */
  remark: string | null;
  enabled: boolean;
  /** 暂停录制：true=继续探测但不开录（开关） */
  recording_paused: boolean;
  /** 独立配置覆盖（JSON：{"close_confirm_sec":120,...}，null=用全局默认） */
  overrides: string | null;
  created_at: number;
  /** 最近一次探测到直播中的时间（epoch ms，null=从未） */
  last_live_at: number | null;
}

export interface SessionRow {
  id: number;
  room_id: number; // FK rooms.id
  base: string;
  start_ms: number;
  end_ms: number;
  duration_sec: number;
  danmu_count: number;
  gift_value: number;
  interact_users: number;
  peak_online: number;
  xml_bytes: number;
  jsonl_bytes: number;
  recovered: boolean;
}

export interface RoomOverrides {
  close_confirm_sec?: number;
  open_confirm_polls?: number;
  probe_interval_ms?: number;
  short_session_min?: number;
  short_session_msgs?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  room_id TEXT NOT NULL,
  name TEXT,
  remark TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  recording_paused INTEGER NOT NULL DEFAULT 0,
  overrides TEXT,
  created_at INTEGER NOT NULL,
  last_live_at INTEGER,
  UNIQUE(platform, room_id)
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  base TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  danmu_count INTEGER NOT NULL DEFAULT 0,
  gift_value INTEGER NOT NULL DEFAULT 0,
  interact_users INTEGER NOT NULL DEFAULT 0,
  peak_online INTEGER NOT NULL DEFAULT 0,
  xml_bytes INTEGER NOT NULL DEFAULT 0,
  jsonl_bytes INTEGER NOT NULL DEFAULT 0,
  recovered INTEGER NOT NULL DEFAULT 0,
  UNIQUE(room_id, base)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_sessions_room ON sessions(room_id, start_ms DESC);
CREATE INDEX IF NOT EXISTS idx_rooms_enabled ON rooms(enabled);
`;

/** 旧库迁移：补 recording_paused 列 */
const MIGRATIONS = [
  "ALTER TABLE rooms ADD COLUMN recording_paused INTEGER NOT NULL DEFAULT 0",
];

export class RoomRegistry {
  private db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(join(dbPath, ".."), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  private migrate(): void {
    const cols = (this.db.prepare("PRAGMA table_info(rooms)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const sql of MIGRATIONS) {
      const col = sql.match(/ADD COLUMN (\w+)/)?.[1];
      if (col && !cols.includes(col)) {
        this.db.exec(sql);
      }
    }
  }

  static forRoot(root: string): RoomRegistry {
    return new RoomRegistry(join(root, "registry.db"));
  }

  close(): void {
    this.db.close();
  }

  // ---------------- rooms ----------------

  addRoom(input: { platform: string; room_id: string; name?: string | null; remark?: string | null; enabled?: boolean; overrides?: RoomOverrides | null }): RoomRow | null {
    const stmt = this.db.prepare(`
      INSERT INTO rooms (platform, room_id, name, remark, enabled, overrides, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, room_id) DO UPDATE SET
        name = COALESCE(excluded.name, rooms.name),
        remark = COALESCE(excluded.remark, rooms.remark),
        overrides = COALESCE(excluded.overrides, rooms.overrides)
      RETURNING *
    `);
    const row = stmt.get(
      input.platform, input.room_id,
      input.name ?? null, input.remark ?? null,
      input.enabled === false ? 0 : 1,
      input.overrides ? JSON.stringify(input.overrides) : null,
      Date.now(),
    ) as RoomRow | undefined;
    return row ?? null;
  }

  listRooms(): RoomRow[] {
    return this.db.prepare("SELECT * FROM rooms ORDER BY created_at DESC").all() as RoomRow[];
  }

  getRoom(platform: string, roomId: string): RoomRow | null {
    return (this.db.prepare("SELECT * FROM rooms WHERE platform = ? AND room_id = ?").get(platform, roomId) as RoomRow | undefined) ?? null;
  }

  updateRoom(id: number, patch: { name?: string | null; remark?: string | null; enabled?: boolean; overrides?: RoomOverrides | null; recording_paused?: boolean }): boolean {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (patch.name !== undefined) { sets.push("name = ?"); vals.push(patch.name); }
    if (patch.remark !== undefined) { sets.push("remark = ?"); vals.push(patch.remark); }
    if (patch.enabled !== undefined) { sets.push("enabled = ?"); vals.push(patch.enabled ? 1 : 0); }
    if (patch.recording_paused !== undefined) { sets.push("recording_paused = ?"); vals.push(patch.recording_paused ? 1 : 0); }
    if (patch.overrides !== undefined) { sets.push("overrides = ?"); vals.push(patch.overrides ? JSON.stringify(patch.overrides) : null); }
    if (!sets.length) return false;
    vals.push(id);
    const r = this.db.prepare(`UPDATE rooms SET ${sets.join(", ")} WHERE id = ?`).run(...(vals as never[]));
    return r.changes > 0;
  }

  removeRoom(id: number): boolean {
    const r = this.db.prepare("DELETE FROM rooms WHERE id = ?").run(id);
    return r.changes > 0;
  }

  /** 探测到直播时回填（record 进程调用） */
  touchLive(platform: string, roomId: string, name: string | null): void {
    if (name) {
      this.db.prepare("UPDATE rooms SET last_live_at = ?, name = COALESCE(?, name) WHERE platform = ? AND room_id = ?")
        .run(Date.now(), name, platform, roomId);
    } else {
      this.db.prepare("UPDATE rooms SET last_live_at = ? WHERE platform = ? AND room_id = ?")
        .run(Date.now(), platform, roomId);
    }
  }

  // ---------------- sessions ----------------

  recordSession(input: {
    roomPk: number;
    base: string;
    start_ms: number;
    end_ms: number;
    duration_sec: number;
    danmu_count: number;
    gift_value: number;
    interact_users: number;
    peak_online: number;
    xml_bytes: number;
    jsonl_bytes: number;
    recovered: boolean;
  }): void {
    this.db.prepare(`
      INSERT INTO sessions (room_id, base, start_ms, end_ms, duration_sec, danmu_count, gift_value, interact_users, peak_online, xml_bytes, jsonl_bytes, recovered)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_id, base) DO UPDATE SET
        end_ms = excluded.end_ms,
        duration_sec = excluded.duration_sec,
        danmu_count = excluded.danmu_count,
        gift_value = excluded.gift_value,
        interact_users = excluded.interact_users,
        peak_online = excluded.peak_online,
        xml_bytes = excluded.xml_bytes,
        jsonl_bytes = excluded.jsonl_bytes,
        recovered = excluded.recovered
    `).run(
      input.roomPk, input.base, input.start_ms, input.end_ms, input.duration_sec,
      input.danmu_count, input.gift_value, input.interact_users, input.peak_online,
      input.xml_bytes, input.jsonl_bytes, input.recovered ? 1 : 0,
    );
  }

  listSessions(roomPk: number, limit = 100): SessionRow[] {
    return this.db.prepare("SELECT * FROM sessions WHERE room_id = ? ORDER BY start_ms DESC LIMIT ?").all(roomPk, limit) as SessionRow[];
  }

  /** 全房间场次流（Web 首页历史表直接查库，不再扫目录） */
  listAllSessions(limit = 200): Array<SessionRow & { platform: string; room_id: string; name: string | null; remark: string | null }> {
    return this.db.prepare(`
      SELECT s.*, r.platform, r.room_id, r.name, r.remark
      FROM sessions s JOIN rooms r ON s.room_id = r.id
      ORDER BY s.start_ms DESC LIMIT ?
    `).all(limit) as never[];
  }
}

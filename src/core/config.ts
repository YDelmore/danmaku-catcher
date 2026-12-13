/**
 * 配置加载（config.toml，smol-toml）。
 */

import { readFile } from "node:fs/promises";
import { parse } from "smol-toml";

export interface StorageConfig {
  root: string;
  format: "xml" | "xml+jsonl";
  save_raw: boolean;
  save_detail: boolean;
  server_timestamp: boolean;
  segment_minutes: number;
  retention_days: number;
  disk_warn_pct: number;
  disk_stop_pct: number;
}

export interface DefaultsConfig {
  open_confirm_polls: number;
  close_confirm_sec: number;
  short_session_min: number;
  short_session_msgs: number;
  trash_retain_days: number;
  flush_interval_ms: number;
  stats_interval_ms: number;
  probe_interval_ms: number;
  probe_fail_tolerance: number;
}

export interface RoomConfig {
  platform: string;
  room_id: string;
  enabled: boolean;
}

export interface AppConfig {
  storage: StorageConfig;
  defaults: DefaultsConfig;
  rooms: RoomConfig[];
}

export function defaultConfig(): AppConfig {
  return {
    storage: {
      root: "./danmaku",
      format: "xml+jsonl",
      save_raw: true,
      save_detail: true,
      server_timestamp: false,
      segment_minutes: 0,
      retention_days: 0,
      disk_warn_pct: 85,
      disk_stop_pct: 95,
    },
    defaults: {
      open_confirm_polls: 2,
      close_confirm_sec: 90,
      short_session_min: 5,
      short_session_msgs: 50,
      trash_retain_days: 7,
      flush_interval_ms: 10_000,
      stats_interval_ms: 60_000,
      probe_interval_ms: 60_000,
      probe_fail_tolerance: 10,
    },
    rooms: [],
  };
}

export async function loadConfig(path: string): Promise<AppConfig> {
  const base = defaultConfig();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return base;
  }
  const parsed = parse(text) as Record<string, any>;
  const storage = { ...base.storage, ...(parsed.storage ?? {}) };
  const defaults = { ...base.defaults, ...(parsed.rooms_default ?? parsed.defaults ?? {}) };
  const rooms = Array.isArray(parsed.rooms) ? parsed.rooms.map((r: any) => ({
    platform: String(r.platform ?? "huya"),
    room_id: String(r.room_id),
    enabled: r.enabled !== false,
  })) : [];
  return { storage, defaults, rooms };
}

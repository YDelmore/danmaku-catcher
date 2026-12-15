/**
 * dc-cli（方案 §8 第 10 项）：commander 入口。
 * record = 主守护进程；clean = 保留期清理；status = 读 heartbeat。
 */

import { Command } from "commander";
import pino from "pino";
import { loadConfig, type AppConfig } from "../core/config.js";
import { RoomLoop } from "../core/roomLoop.js";
import { HuyaPlatform } from "../protocols/huya/index.js";
import { scanAndRecover, cleanRetentions } from "../storage/recover.js";
import { DiskGuard, LockFile, Heartbeat, installSignalHandlers } from "../core/guard.js";
import { readFile } from "node:fs/promises";
import { readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const program = new Command();
program.name("danmaku-catcher").description("独立直播弹幕录制器").version("0.1.0");

function makeLogger() {
  return pino({
    level: process.env.LOG_LEVEL ?? "info",
    transport: process.stdout.isTTY ? { target: "pino-pretty", options: { colorize: true } } : undefined,
  });
}

program
  .command("record")
  .description("主守护进程：按 config.toml 录制弹幕")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .action(async (opts: { config: string }) => {
    const cfg: AppConfig = await loadConfig(opts.config);
    // 日志：按天滚动落盘（方案 §7 约定）+ stdout（TTY 时 pretty）
    const logDir = join(cfg.storage.root, "logs");
    await mkdir(logDir, { recursive: true });
    const { createDailyRollingStream } = await import("../core/roll.js");
    const logStream = createDailyRollingStream(logDir, "danmaku");
    const logger = pino({ level: process.env.LOG_LEVEL ?? "info" }, logStream);
    const log = {
      info: (m: string, ...a: unknown[]) => logger.info({ room: a.find((x) => typeof x === "object") }, m),
      warn: (m: string, ...a: unknown[]) => logger.warn({ room: a.find((x) => typeof x === "object") }, m),
      error: (m: string, ...a: unknown[]) => logger.error({ room: a.find((x) => typeof x === "object") }, m),
    };

    // 1. lockfile 互斥
    const lock = new LockFile(cfg.storage.root);
    const acquired = await lock.acquire();
    if (!acquired) {
      logger.error("另一个 danmaku-catcher 实例正在运行（lockfile 占用），退出");
      process.exit(1);
    }

    // 2. 崩溃恢复扫描
    const recoverReport = await scanAndRecover(cfg.storage.root, log);
    logger.info(`recover scan: scanned=${recoverReport.scanned} recovered=${recoverReport.recovered.length}`);

    // 3. 房间注册表（SQLite）：数据库房间优先；config.toml [[rooms]] 作为种子导入（首次自动迁移）
    const { RoomRegistry } = await import("../core/registry.js");
    const registry = RoomRegistry.forRoot(cfg.storage.root);
    for (const r of cfg.rooms) {
      registry.addRoom({ platform: r.platform, room_id: r.room_id, enabled: r.enabled });
    }
    const dbRooms = registry.listRooms().filter((r) => r.enabled);
    const rooms = dbRooms.length
      ? dbRooms.map((r) => ({ platform: r.platform, room_id: r.room_id, enabled: r.enabled, overrides: r.overrides }))
      : [];
    if (rooms.length === 0) {
      logger.warn("无启用的房间（registry.db 与 config.toml 均为空），空转中");
    }

    // 4. 保留期清理
    if (cfg.storage.retention_days > 0) {
      const cleaned = await cleanRetentions(cfg.storage.root, cfg.storage.retention_days);
      logger.info(`retention clean: removed ${cleaned} sessions older than ${cfg.storage.retention_days}d`);
    }

    // 5. 磁盘守卫 + 房间循环
    const disk = new DiskGuard({ root: cfg.storage.root, warnPct: cfg.storage.disk_warn_pct, stopPct: cfg.storage.disk_stop_pct, log });
    const platform = new HuyaPlatform();

    const loops = rooms.map((r) => {
      // 每房间覆盖：数据库 overrides > config.toml rooms_default（biliLive-tools configurableProps 思路）
      const ov = r.overrides ? (JSON.parse(r.overrides) as Record<string, number>) : {};
      const loop = new RoomLoop(
        {
          platform: r.platform,
          roomId: r.room_id,
          enabled: true,
          storageRoot: cfg.storage.root,
          saveRaw: cfg.storage.save_raw,
          flushIntervalMs: ov.flush_interval_ms ?? cfg.defaults.flush_interval_ms,
          statsIntervalMs: ov.stats_interval_ms ?? cfg.defaults.stats_interval_ms,
          shortSessionMin: ov.short_session_min ?? cfg.defaults.short_session_min,
          shortSessionMsgs: ov.short_session_msgs ?? cfg.defaults.short_session_msgs,
          openConfirmPolls: ov.open_confirm_polls ?? cfg.defaults.open_confirm_polls,
          probeIntervalMs: ov.probe_interval_ms ?? cfg.defaults.probe_interval_ms,
          closeConfirmSec: ov.close_confirm_sec ?? cfg.defaults.close_confirm_sec,
          probeFailTolerance: ov.probe_fail_tolerance ?? cfg.defaults.probe_fail_tolerance,
          log,
          // registry 回调：场次完成登记 + 直播中回填
          onLiveDetected: ({ ownerName }) => registry.touchLive(r.platform, r.room_id, ownerName),
          onSessionFinish: (info) => {
            if (info.trashed) return; // 短场次回收不入库
            const roomPk = registry.getRoom(info.platform, info.roomId)?.id;
            if (!roomPk) return;
            registry.recordSession({
              roomPk,
              base: info.base,
              start_ms: info.startMs,
              end_ms: info.endMs,
              duration_sec: info.durationSec,
              danmu_count: info.summary?.danmu_count ?? 0,
              gift_value: info.summary?.gift_total_value ?? 0,
              interact_users: info.summary?.interact_users ?? 0,
              peak_online: info.summary?.peak_online ?? 0,
              xml_bytes: 0,
              jsonl_bytes: 0,
              recovered: false,
            });
          },
        },
        platform,
      );
      return loop;
    });

    // 5b. 房间热加载：Web 进程写 run/rooms.pending.json，record 进程每 30s 合并进 registry
    const pendingPath = join(cfg.storage.root, "run", "rooms.pending.json");
    const syncPending = () => {
      // 每轮都同步暂停开关（数据库为准）
      try {
        const rows = registry.listRooms();
        for (const l of loops) {
          const row = rows.find((x) => x.room_id === l.roomId);
          if (row) {
            l.recordingPaused = !!row.recording_paused;
          }
        }
      } catch { /* registry 读失败忽略 */ }
      try {
        const raw = readFileSync(pendingPath, "utf8");
        const list = JSON.parse(raw) as Array<{ action: "add" | "remove" | "toggle" | "pause_record" | "resume_record"; platform?: string; room_id?: string; id?: number; enabled?: boolean; name?: string | null; remark?: string | null }>;
        let applied = 0;
        for (const it of list) {
          if (it.action === "add" && it.platform && it.room_id) {
            registry.addRoom({ platform: it.platform, room_id: it.room_id, name: it.name ?? null, remark: it.remark ?? null });
            applied++;
          } else if (it.action === "remove" && it.id != null) {
            registry.removeRoom(it.id);
            applied++;
          } else if (it.action === "toggle" && it.id != null) {
            registry.updateRoom(it.id, { enabled: it.enabled !== false });
            applied++;
          }
          // pause_record / resume_record：Web 已直写 registry，record 进程经上面的周期同步生效
          else if ((it.action === "pause_record" || it.action === "resume_record") && it.room_id) {
            const row = registry.getRoom(it.platform ?? "huya", it.room_id);
            if (row) {
              registry.updateRoom(row.id, { recording_paused: it.action === "pause_record" });
              const loop = loops.find((l) => l.roomId === it.room_id);
              if (loop) loop.recordingPaused = it.action === "pause_record";
              applied++;
            }
          }
        }
        if (applied > 0) {
          rmSync(pendingPath, { force: true });
          logger.info(`rooms pending applied: ${applied} ops（热加载需重启房间循环，见 hot-reload）`);
          // 热加载：新建启用的房间循环（已存在的跳过）
          for (const r of registry.listRooms().filter((x) => x.enabled)) {
            if (loops.some((l) => l.roomId === r.room_id)) continue;
            const ov = r.overrides ? (JSON.parse(r.overrides) as Record<string, number>) : {};
            const loop = new RoomLoop(
              {
                platform: r.platform,
                roomId: r.room_id,
                enabled: true,
                storageRoot: cfg.storage.root,
                saveRaw: cfg.storage.save_raw,
                flushIntervalMs: ov.flush_interval_ms ?? cfg.defaults.flush_interval_ms,
                statsIntervalMs: ov.stats_interval_ms ?? cfg.defaults.stats_interval_ms,
                shortSessionMin: ov.short_session_min ?? cfg.defaults.short_session_min,
                shortSessionMsgs: ov.short_session_msgs ?? cfg.defaults.short_session_msgs,
                openConfirmPolls: ov.open_confirm_polls ?? cfg.defaults.open_confirm_polls,
                probeIntervalMs: ov.probe_interval_ms ?? cfg.defaults.probe_interval_ms,
                closeConfirmSec: ov.close_confirm_sec ?? cfg.defaults.close_confirm_sec,
                probeFailTolerance: ov.probe_fail_tolerance ?? cfg.defaults.probe_fail_tolerance,
                log,
                onLiveDetected: ({ ownerName }) => registry.touchLive(r.platform, r.room_id, ownerName),
                onSessionFinish: (info) => {
                  if (info.trashed) return;
                  const roomPk = registry.getRoom(info.platform, info.roomId)?.id;
                  if (!roomPk) return;
                  registry.recordSession({
                    roomPk,
                    base: info.base,
                    start_ms: info.startMs,
                    end_ms: info.endMs,
                    duration_sec: info.durationSec,
                    danmu_count: info.summary?.danmu_count ?? 0,
                    gift_value: info.summary?.gift_total_value ?? 0,
                    interact_users: info.summary?.interact_users ?? 0,
                    peak_online: info.summary?.peak_online ?? 0,
                    xml_bytes: 0,
                    jsonl_bytes: 0,
                    recovered: false,
                  });
                },
              },
              platform,
            );
            loops.push(loop);
            void loop.start().catch((e) => log.error(`room loop crashed room=${loop.roomId}: ${String(e)}`));
            logger.info(`hot-loaded room: ${r.platform}/${r.room_id}`);
          }
          // 停用/删除的房间请求停止（循环自然退出）
          const currentRows = registry.listRooms();
          for (const l of loops) {
            const row = currentRows.find((x) => x.room_id === l.roomId);
            // 暂停开关同步（row 可能因暂停态而状态显示 paused）
            if (row) l.recordingPaused = !!row.recording_paused;
            if (row && row.enabled) continue;
            // row 不存在（已删除）或 enabled=false（已停用）
            void l.requestStop().then(() => {
              const i = loops.indexOf(l);
              if (i >= 0) loops.splice(i, 1);
              logger.info(`hot-unloaded room: ${l.roomId}`);
            });
          }
          // 心跳快照自动跟随 loops 数组（闭包引用）
        }
      } catch {
        /* 无 pending 文件或解析失败：忽略 */
      }
    };
    const hotReloadTimer = setInterval(syncPending, 30_000);
    syncPending();

    // 5. 心跳
    const heartbeat = new Heartbeat(join(cfg.storage.root, "run", "heartbeat.json"), () =>
      loops.map((l) => l.snapshot()),
    );
    heartbeat.start(30_000);

    // 6. 磁盘巡检（60s）
    const diskTimer = setInterval(() => void disk.check(), 60_000);

    // 7. 启动所有房间循环
    await Promise.all(loops.map((l) => l.start().catch((e) => log.error(`room loop crashed room=${l.roomId}: ${String(e)}`))));

    // 8. 优雅停机
    installSignalHandlers(async (signal) => {
      logger.info(`${signal} received, shutting down...`);
      heartbeat.stop();
      clearInterval(diskTimer);
      await Promise.all(loops.map((l) => l.requestStop()));
      await lock.release();
    });

    logger.info(`danmaku-catcher running: ${loops.length} rooms, storage=${cfg.storage.root}`);
    // 主进程保持存活（房间循环内含长循环）
    await new Promise(() => {});
  });

program
  .command("clean")
  .description("清理指定天数之前的场次")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .option("--before <days>", "清理 N 天前的场次", "30")
  .action(async (opts: { config: string; before: string }) => {
    const cfg = await loadConfig(opts.config);
    const days = parseInt(opts.before, 10);
    const removed = await cleanRetentions(cfg.storage.root, days);
    console.log(`已清理 ${removed} 个场次（>${days} 天）`);
  });

program
  .command("status")
  .description("读取 run/heartbeat.json 显示运行状态")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .action(async (opts: { config: string }) => {
    const cfg = await loadConfig(opts.config);
    try {
      const hb = JSON.parse(await readFile(join(cfg.storage.root, "run", "heartbeat.json"), "utf8"));
      const age = Math.round((Date.now() - hb.ts) / 1000);
      console.log(`PID ${hb.pid} · 心跳 ${age}s 前`);
      for (const r of hb.rooms ?? []) {
        const msgAge = r.lastMsgAt ? `${Math.round((Date.now() - r.lastMsgAt) / 1000)}s 前` : "无";
        console.log(`  ${r.platform}/${r.roomId}: ${r.state} · 最后消息 ${msgAge}${r.lastError ? ` · ${r.lastError}` : ""}`);
      }
    } catch {
      console.log("无运行中实例（heartbeat 不存在或过期）");
    }
  });

program
  .command("serve")
  .description("启动 Web 控制台（与录制进程解耦；房间管理写入注册表）")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .option("-p, --port <port>", "监听端口", "8680")
  .option("-H, --host <host>", "监听地址", "127.0.0.1")
  .action(async (opts: { config: string; port: string; host: string }) => {
    const logger = makeLogger();
    const cfg = await loadConfig(opts.config);
    const { WebServer } = await import("../web/server.js");
    const ws = new WebServer({
      storageRoot: cfg.storage.root,
      port: Number(opts.port),
      host: opts.host,
      diskWarnPct: cfg.storage.disk_warn_pct,
      diskStopPct: cfg.storage.disk_stop_pct,
      log: {
        info: (m) => logger.info(m),
        warn: (m) => logger.warn(m),
        error: (m) => logger.error(m),
      },
    });
    await ws.listen();
    console.log(`danmaku-catcher web console: http://${opts.host}:${opts.port}`);
    await new Promise(() => {});
  });

program
  .command("room")
  .description("房间管理（SQLite 注册表，改完重启 record 生效）")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .command("add <platform> <roomId>")
  .description("添加房间（huya）")
  .option("--name <name>", "主播名（可留空自动探测回填）")
  .option("--remark <remark>", "备注")
  .option("--disabled", "添加但默认停用")
  .action(async (platform: string, roomId: string, opts: { config: string; name?: string; remark?: string; disabled?: boolean }) => {
    const { RoomRegistry } = await import("../core/registry.js");
    const cfg = await loadConfig(opts.config);
    const registry = RoomRegistry.forRoot(cfg.storage.root);
    const row = registry.addRoom({ platform, room_id: roomId, name: opts.name ?? null, remark: opts.remark ?? null, enabled: !opts.disabled });
    registry.close();
    console.log(row ? `已添加：${platform}/${roomId} (id=${row.id}${row.name ? `, name=${row.name}` : ""})` : "添加失败");
    console.log("提示：重启 record 进程生效（node dist/cli/main.js record -c config.toml）");
  });

program
  .command("room-remove")
  .description("移除房间（按 id，含场次索引）")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .requiredOption("--id <id>", "房间 id")
  .action(async (opts: { config: string; id: string }) => {
    const { RoomRegistry } = await import("../core/registry.js");
    const cfg = await loadConfig(opts.config);
    const registry = RoomRegistry.forRoot(cfg.storage.root);
    const ok = registry.removeRoom(Number(opts.id));
    registry.close();
    console.log(ok ? `已移除房间 id=${opts.id}` : "未找到该房间");
  });

program
  .command("room-toggle")
  .description("启停房间")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .requiredOption("--id <id>", "房间 id")
  .requiredOption("--on <bool>", "true=启用 false=停用")
  .action(async (opts: { config: string; id: string; on: string }) => {
    const { RoomRegistry } = await import("../core/registry.js");
    const cfg = await loadConfig(opts.config);
    const registry = RoomRegistry.forRoot(cfg.storage.root);
    const ok = registry.updateRoom(Number(opts.id), { enabled: opts.on === "true" });
    registry.close();
    console.log(ok ? `已${opts.on === "true" ? "启用" : "停用"} id=${opts.id}` : "未找到该房间");
  });

program
  .command("rooms")
  .description("列出注册表中的房间")
  .option("-c, --config <path>", "配置文件路径", "config.toml")
  .action(async (opts: { config: string }) => {
    const { RoomRegistry } = await import("../core/registry.js");
    const cfg = await loadConfig(opts.config);
    const registry = RoomRegistry.forRoot(cfg.storage.root);
    const rooms = registry.listRooms();
    registry.close();
    if (!rooms.length) { console.log("（空）"); return; }
    console.log("id  平台     房间号     启用  主播名             备注               最近直播");
    for (const r of rooms) {
      const lastLive = r.last_live_at ? new Date(r.last_live_at).toLocaleString("zh-CN") : "–";
      console.log(`${String(r.id).padEnd(4)}${r.platform.padEnd(9)}${r.room_id.padEnd(10)}${r.enabled ? "✓   " : "✗   "}${(r.name ?? "–").padEnd(18)}${(r.remark ?? "").padEnd(18)}${lastLive}`);
    }
  });

program.parseAsync().catch((e) => {
  console.error(e);
  process.exit(1);
});

function pickRoom(_args: unknown[]): string | undefined {
  return undefined;
}

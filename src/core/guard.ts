/**
 * guard（方案 12.3，决策 #34）：
 * - lockfile 多实例互斥
 * - 磁盘水位（85% 告警 / 95% 停新场次）
 * - 优雅停机（SIGTERM/SIGINT）
 * - heartbeat.json（CLI 模式运行状态，30s 刷新）
 */

import { stat, writeFile, mkdir, open, rm, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";

export interface DiskGuardOptions {
  root: string;
  warnPct: number;
  stopPct: number;
  log: { info(m: string, ...a: unknown[]): void; warn(m: string, ...a: unknown[]): void };
}

export class DiskGuard {
  private warned = false;
  private stoppedFlag = false;

  constructor(private opt: DiskGuardOptions) {}

  get stopped(): boolean {
    return this.stoppedFlag;
  }

  async check(): Promise<{ ok: boolean; usagePct: number }> {
    try {
      const st = await stat(this.opt.root);
      if (!st.isDirectory()) return { ok: true, usagePct: 0 };
    } catch {
      return { ok: true, usagePct: 0 }; // 目录尚未创建：视为正常
    }
    const usagePct = await getDiskUsagePct(this.opt.root);
    if (usagePct >= this.opt.stopPct) {
      this.stoppedFlag = true;
      this.opt.log.warn(`disk usage ${usagePct.toFixed(1)}% >= stop threshold ${this.opt.stopPct}%, refusing new sessions`);
      return { ok: false, usagePct };
    }
    if (usagePct >= this.opt.warnPct && !this.warned) {
      this.warned = true;
      this.opt.log.warn(`disk usage ${usagePct.toFixed(1)}% >= warn threshold ${this.opt.warnPct}%`);
    }
    return { ok: true, usagePct };
  }
}

async function getDiskUsagePct(dir: string): Promise<number> {
  // Node 内置无磁盘用量 API；用 child_process 免依赖跨平台实现
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileP = promisify(execFile);
  const isWin = process.platform === "win32";
  try {
    if (isWin) {
      const drive = dir.length > 1 && dir[1] === ":" ? `${dir.slice(0, 2)}\\` : "C:\\";
      const { stdout } = await execFileP("fsutil", ["volume", "diskfree", drive]);
      // 逐行解析 "Total # of free bytes        : 123"
      let free = 0;
      let total = 0;
      for (const line of stdout.split("\n")) {
        const m = line.match(/:\s*(\d+)/);
        if (!m) continue;
        const v = Number(m[1]);
        if (/free bytes/i.test(line)) free = v;
        if (/total # of bytes/i.test(line)) total = v;
      }
      if (total > 0) return ((total - free) / total) * 100;
      return 0;
    }
    const { stdout } = await execFileP("df", ["-P", dir]);
    const lines = stdout.trim().split("\n");
    const parts = lines[1]?.trim().split(/\s+/);
    if (parts && parts.length >= 5) {
      const used = Number(parts[2]);
      const avail = Number(parts[3]);
      if (used + avail > 0) return (used / (used + avail)) * 100;
    }
    return 0;
  } catch {
    return 0;
  }
}

// ---------------- lockfile ----------------

export class LockFile {
  private path: string;
  constructor(private dir: string) {
    this.path = join(dir, "run", ".lock");
  }

  async acquire(): Promise<boolean> {
    await mkdir(dirname(this.path), { recursive: true });
    try {
      const fh = await open(this.path, "wx");
      await fh.writeFile(String(process.pid), "utf8");
      await fh.close();
      return true;
    } catch {
      // 已存在：检查持有者是否存活
      try {
        const pidStr = (await readFile(this.path, "utf8")).trim();
        const pid = Number(pidStr);
        if (Number.isFinite(pid) && pid > 0) {
          const alive = await isPidAlive(pid);
          if (alive) return false;
        }
        // 死进程：接管
        await rm(this.path, { force: true });
        return await this.acquire();
      } catch {
        return false;
      }
    }
  }

  async release(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileP = promisify(execFile);
    if (process.platform === "win32") {
      const { stdout } = await execFileP("tasklist", ["/FI", `PID eq ${pid}`]);
      return stdout.includes(String(pid));
    }
    await execFileP("kill", ["-0", String(pid)]);
    return true;
  } catch {
    return false;
  }
}

// ---------------- heartbeat ----------------

export interface HeartbeatRoomSnapshot {
  roomId: string;
  platform: string;
  state: string;
  lastMsgAt: number | null;
  lastError: string | null;
}

export class Heartbeat {
  private timer: NodeJS.Timeout | null = null;
  constructor(private path: string, private getSnapshots: () => HeartbeatRoomSnapshot[]) {}

  start(intervalMs = 30_000): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  async tick(): Promise<void> {
    const payload = {
      pid: process.pid,
      ts: Date.now(),
      rooms: this.getSnapshots(),
    };
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = this.path + ".tmp";
      await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
      await (await import("node:fs/promises")).rename(tmp, this.path);
    } catch {
      /* 心跳失败不致命 */
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// ---------------- 优雅停机 ----------------

export function installSignalHandlers(onShutdown: (signal: string) => Promise<void>): void {
  let shuttingDown = false;
  const handler = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      try {
        await onShutdown(signal);
        process.exit(0);
      } catch {
        process.exit(1);
      }
    })();
    // 10s 预算兜底强杀（Docker stop 默认）
    setTimeout(() => process.exit(70), 9_500).unref();
  };
  process.on("SIGTERM", () => handler("SIGTERM"));
  process.on("SIGINT", () => handler("SIGINT"));
}

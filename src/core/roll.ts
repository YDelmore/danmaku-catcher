/**
 * 日志按天滚动流（方案 §7 约定）：{dir}/{prefix}-YYYYMMDD.log。
 * 零依赖实现：WriteStream 封装，每分钟检查日期，跨天切换新文件。
 * 供 pino 的 destination 使用（需实现 write/flush/end 的流式接口）。
 */

import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Writable, type WritableOptions } from "node:stream";

function dayStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

export class DailyRollingStream extends Writable {
  private day: string;
  private stream: ReturnType<typeof createWriteStream>;
  private timer: NodeJS.Timeout;

  constructor(private dir: string, private prefix: string, opts?: WritableOptions) {
    super(opts);
    mkdirSync(dir, { recursive: true });
    this.day = dayStamp();
    this.stream = createWriteStream(this.currentPath(), { flags: "a", encoding: "utf8" });
    this.stream.on("error", (e) => this.emit("error", e));
    this.timer = setInterval(() => this.checkRoll(), 60_000);
    this.timer.unref();
  }

  private currentPath(): string {
    return join(this.dir, `${this.prefix}-${this.day}.log`);
  }

  private checkRoll(): void {
    const today = dayStamp();
    if (today === this.day) return;
    this.day = today;
    const old = this.stream;
    this.stream = createWriteStream(this.currentPath(), { flags: "a", encoding: "utf8" });
    old.end();
  }

  _write(chunk: Buffer | string, _enc: string, cb: (err?: Error | null) => void): void {
    this.stream.write(chunk, (err) => cb(err ?? undefined));
  }

  _final(cb: (err?: Error | null) => void): void {
    clearInterval(this.timer);
    this.stream.end(() => cb());
  }
}

export function createDailyRollingStream(dir: string, prefix: string): DailyRollingStream {
  return new DailyRollingStream(dir, prefix);
}

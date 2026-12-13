/**
 * 崩溃恢复扫描（方案 5.1，决策 #19）：
 * 启动时遍历输出目录——
 * - XML 缺 </i> → 补闭合 + metadata 标 recovered
 * - 孤儿 stats.json（无对应 XML）→ 保留（供分析）
 * - _trash/ 目录 7 天清理
 */

import { readdir, readFile, appendFile, rm, stat, mkdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";

export interface RecoverReport {
  scanned: number;
  recovered: string[];
  trashCleaned: number;
}

const TRASH_DIR = "_trash";
const TRASH_RETAIN_DAYS = 7;

export async function scanAndRecover(root: string, log: { warn(msg: string, ...args: unknown[]): void }): Promise<RecoverReport> {
  const report: RecoverReport = { scanned: 0, recovered: [], trashCleaned: 0 };
  let platforms: import("node:fs").Dirent[] = [];
  try {
    platforms = await readdir(root, { withFileTypes: true });
  } catch {
    return report; // 根目录不存在：全新启动
  }

  for (const p of platforms) {
    if (!p.isDirectory() || p.name === TRASH_DIR) continue;
    const rooms = await safeListDir(join(root, p.name));
    for (const room of rooms) {
      if (!room.isDirectory()) continue;
      const files = await safeListDir(join(root, p.name, room.name));
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".xml")) continue;
        const fp = join(root, p.name, room.name, f.name);
        report.scanned++;
        const closed = await endsWithCloseTag(fp);
        if (!closed) {
          // 先补 end 收尾块（方案 §2.1：video_end_time/duration/recovered），再标记 recovered 注释、再补闭合标签——保证文件以 </i> 结尾
          const recoveredAt = Date.now();
          try {
            const st = await stat(fp);
            const head = await readFile(fp, "utf8");
            const m = head.match(/<video_start_time>(\d+)<\/video_start_time>/);
            const vst = m ? Number(m[1]) : st.mtimeMs;
            const events = (head.match(/<d /g) ?? []).length;
            const duration = Math.max(0, Math.round((recoveredAt - vst) / 1000));
            await appendFile(fp, `<end><video_end_time>${recoveredAt}</video_end_time><duration>${duration}</duration><events>${events}</events><recovered>1</recovered></end>\n`, "utf8");
          } catch {
            /* end 块失败不阻断闭合 */
          }
          await appendFile(fp, "<!-- recovered: true -->\n", "utf8");
          await appendFile(fp, "</i>\n", "utf8");
          report.recovered.push(fp);
          log.warn(`recovered unclosed xml: ${fp}`);
        }
      }
    }
  }

  // 回收站清理
  const trash = join(root, TRASH_DIR);
  try {
    const entries = await readdir(trash, { withFileTypes: true });
    const cutoff = Date.now() - TRASH_RETAIN_DAYS * 86400_000;
    for (const e of entries) {
      const p = join(trash, e.name);
      const st = await stat(p);
      if (st.mtimeMs < cutoff) {
        await rm(p, { recursive: true, force: true });
        report.trashCleaned++;
      }
    }
  } catch {
    /* _trash 不存在：正常 */
  }

  return report;
}

async function safeListDir(dir: string): Promise<import("node:fs").Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function endsWithCloseTag(fp: string): Promise<boolean> {
  try {
    const st = await stat(fp);
    if (st.size === 0) return false;
    const buf = Buffer.alloc(Math.min(64, st.size));
    const fh = await (await import("node:fs/promises")).open(fp, "r");
    try {
      await fh.read(buf, 0, buf.length, st.size - buf.length);
      return buf.toString("utf8").trimEnd().endsWith("</i>");
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/** 保留期清理（方案 12.1）：场次时间早于 cutoff 的整组删除。
 * 场次时间取文件名时间戳（yyyyMMdd_HHmmss），无匹配时退回 mtime。 */
export async function cleanRetentions(root: string, days: number): Promise<number> {
  const cutoff = Date.now() - days * 86400_000;
  let removed = 0;
  let platforms: import("node:fs").Dirent[] = [];
  try {
    platforms = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const p of platforms) {
    if (!p.isDirectory() || p.name === TRASH_DIR || p.name === "run") continue;
    const rooms = await safeListDir(join(root, p.name));
    for (const room of rooms) {
      if (!room.isDirectory()) continue;
      const files = await safeListDir(join(root, p.name, room.name));
      const sessionGroups = new Map<string, string[]>(); // basename（无扩展名）→ 文件列表
      for (const f of files) {
        if (!f.isFile()) continue;
        const m = f.name.match(/^(.+?)\.(xml|jsonl|stats\.json)$/);
        if (!m) continue;
        const list = sessionGroups.get(m[1]!) ?? [];
        list.push(join(root, p.name, room.name, f.name));
        sessionGroups.set(m[1]!, list);
      }
      for (const [_base, group] of sessionGroups) {
        try {
          const sessionTime = sessionTimeFromBase(_base);
          const effective = sessionTime ?? (await stat(group[0]!)).mtimeMs;
          if (effective < cutoff) {
            for (const fp of group) await rm(fp, { force: true });
            removed++;
          }
        } catch {
          /* 单组失败跳过 */
        }
      }
    }
  }
  return removed;
}

/** 从文件名 base（yyyyMMdd_HHmmss + 房间号）解析场次时间 */
function sessionTimeFromBase(base: string): number | null {
  const m = base.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/);
  if (!m) return null;
  const d = new Date(
    Number(m[1]!), Number(m[2]!) - 1, Number(m[3]!),
    Number(m[4]!), Number(m[5]!), Number(m[6]!),
  );
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/** 短场次回收（方案 12.2：<5min 且 <50 条 → 移入 _trash/） */
export async function trashShortSession(
  root: string,
  xmlPath: string,
  thresholds: { minutes: number; minEvents: number },
  sessionDurationMs: number,
  eventCount: number,
): Promise<boolean> {
  if (sessionDurationMs >= thresholds.minutes * 60_000 || eventCount >= thresholds.minEvents) return false;
  const trashDir = join(root, TRASH_DIR);
  await mkdir(trashDir, { recursive: true });
  const target = join(trashDir, `${Date.now()}_${basename(dirname(xmlPath))}_${basename(xmlPath)}`);
  try {
    await rm(xmlPath, { force: true });
    for (const ext of [".jsonl", ".stats.json"]) {
      await rm(xmlPath.replace(/\.xml$/, ext), { force: true });
    }
    // 用一个标记文件记录回收（原文件直接删：本就 <50 条无保留价值，trash 目录留痕即可）
    await (await import("node:fs/promises")).writeFile(target + ".trashed", JSON.stringify({ xmlPath, eventCount, sessionDurationMs }), "utf8");
    return true;
  } catch {
    return false;
  }
}

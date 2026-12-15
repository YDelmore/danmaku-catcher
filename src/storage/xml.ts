/**
 * XmlWriter（方案 5.2）：录播姬兼容 XML 流式写入。
 * - 文件头（<i> + 内嵌 XSLT）一次写；事件每 flush_interval 批量 append
 * - 写失败回滚到队列头；持久失败（3 轮×30s）→ 抛 WritePersistenceError 由引擎停录
 * - XML 1.0 非法字符过滤；空文件删除；收尾补 </i>
 */

import { appendFile, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

export interface XmlMetadata {
  platform: string;
  room_id: string;
  user_name: string | null;
  room_title: string | null;
  live_start_time: number;      // epoch ms
  video_start_time: number;     // epoch ms
  recorder: string;
  schema_version: number;
}

export class WritePersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WritePersistenceError";
  }
}

const XSLT = `<?xml version="1.0" encoding="UTF-8"?>
<?xml-stylesheet type="text/xsl" href="#s"?>
<i>
<metadata>
<platform>{PLATFORM}</platform>
<video_start_time>{VIDEO_START}</video_start_time>
<live_start_time>{LIVE_START}</live_start_time>
<room_title>{ROOM_TITLE}</room_title>
<user_name>{USER_NAME}</user_name>
<room_id>{ROOM_ID}</room_id>
<recorder>{RECORDER}</recorder>
<schema_version>{SCHEMA_VERSION}</schema_version>
</metadata>
<RecorderXmlStyle><z:stylesheet version="1.0" id="s" xml:id="s" xmlns:z="http://www.w3.org/1999/XSL/Transform"><z:output method="html"/><z:template match="/"><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>弹幕文件 <z:value-of select="/i/metadata/user_name/text()"/></title><style>:root{--bg:#f8fafc;--fg:#111827;--muted:#475569;--line:#e2e8f0;--edge:#cbd5e1;--hover:#f1f5f9;--head:#1e3a8a;--headfg:#fff;--link:#1d4ed8;--surface:#fff;color-scheme:light dark}@media(prefers-color-scheme:dark){:root{--bg:#0d0f14;--fg:#e7ecf3;--muted:#a3adbf;--line:#272d3d;--edge:#343c50;--hover:#202636;--head:#243452;--headfg:#e7ecf3;--link:#8ab4ff;--surface:#14171f}}body{margin:0;padding:24px;font:14px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--fg);background:var(--bg)}h1{margin:0 0 8px;font-size:20px;line-height:1.25}h2{margin:24px 0 10px;font-size:16px;line-height:1.3}p{margin:0 0 12px;color:var(--muted)}a{color:var(--link)}.wrap{overflow:auto;max-height:75vh;max-width:100%;border:1px solid var(--edge);border-radius:8px;background:var(--surface)}table{border-collapse:collapse;width:max-content;min-width:100%;font-size:13px;line-height:1.55}td,th{border-bottom:1px solid var(--line);padding:7px 12px;text-align:left;vertical-align:top}th{position:sticky;top:0;background:var(--head);color:var(--headfg);font-weight:600;white-space:nowrap}tr:hover td{background:var(--hover)}.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.msg{max-width:48ch;overflow-wrap:anywhere}.meta{width:auto;min-width:320px;margin-bottom:16px}@media(max-width:767px){body{padding:16px}}</style></head><body><h1>弹幕 XML 文件</h1><p>录制器 <z:value-of select="/i/metadata/recorder/text()"/>。文件与录播姬 XML 格式兼容，可导入弹幕工具，或在 Web 控制台的弹幕播放器中回放。</p><p>格式说明：<a href="https://rec.danmuji.org/user/danmaku/" target="_blank" rel="noopener noreferrer">rec.danmuji.org/user/danmaku</a></p><div class="wrap meta"><table><tr><th>平台</th><td><z:value-of select="/i/metadata/platform/text()"/></td></tr><tr><th>房间号</th><td class="num"><z:value-of select="/i/metadata/room_id/text()"/></td></tr><tr><th>主播名</th><td><z:value-of select="/i/metadata/user_name/text()"/></td></tr><z:if test="/i/metadata/room_title/text()"><tr><th>直播标题</th><td><z:value-of select="/i/metadata/room_title/text()"/></td></tr></z:if><tr><th><a href="#d">弹幕</a></th><td class="num">共 <z:value-of select="count(/i/d)"/> 条</td></tr><tr><th><a href="#gift">礼物</a></th><td class="num">共 <z:value-of select="count(/i/gift)"/> 条</td></tr><tr><th><a href="#enter">进场</a></th><td class="num">共 <z:value-of select="count(/i/enter)"/> 条</td></tr></table></div><h2 id="d">弹幕</h2><div id="dm" class="wrap"><table><tr><th>用户名</th><th class="num">出现时间</th><th class="num">用户 ID</th><th>弹幕</th><th>参数</th></tr><z:for-each select="/i/d"><tr><td><z:value-of select="@user"/></td><td class="num"></td><td class="num"></td><td class="msg"><z:value-of select="."/></td><td class="num"><z:value-of select="@p"/></td></tr></z:for-each></table></div><h2 id="gift">礼物</h2><div class="wrap"><table><tr><th>用户名</th><th class="num">用户 ID</th><th>礼物名</th><th class="num">数量</th><th class="num">价格</th><th class="num">出现时间</th></tr><z:for-each select="/i/gift"><tr><td><z:value-of select="@user"/></td><td class="num"><z:value-of select="@uid"/></td><td><z:value-of select="@giftname"/></td><td class="num"><z:value-of select="@giftcount"/></td><td class="num"><z:value-of select="@price"/></td><td class="num t"><z:value-of select="@ts"/></td></tr></z:for-each></table></div><h2 id="enter">进场</h2><div class="wrap"><table><tr><th>用户名</th><th class="num">用户 ID</th><th class="num">进场时间</th><th>类型</th></tr><z:for-each select="/i/enter"><tr><td><z:value-of select="@user"/></td><td class="num"><z:value-of select="@uid"/></td><td class="num t"><z:value-of select="@ts"/></td><td><z:choose><z:when test="@noble_name"><z:value-of select="@noble_name"/></z:when><z:when test="@noble='1'">贵族进场</z:when><z:otherwise>进场</z:otherwise></z:choose></td></tr></z:for-each></table></div><script>(function(){function c(v){v=Number(v)||0;return String(Math.floor(v/3600)).padStart(2,'0')+':'+String(Math.floor(v/60)%60).padStart(2,'0')+':'+(v%60).toFixed(3).padStart(6,'0')}Array.from(document.querySelectorAll('#dm tr')).slice(1).forEach(function(r){var t=r.querySelectorAll('td'),p=t[4].textContent.split(',');t[1].textContent=c(p[0]);t[2].textContent=p[6]||''});Array.from(document.querySelectorAll('td.t')).forEach(function(d){d.textContent=c(d.textContent)})})();</script></body></html></z:template></z:stylesheet></RecorderXmlStyle>
`;

/** XML 1.0 非法字符剔除（保留 \t \n \r；决策 #7） */
export function sanitizeXmlText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}

export function xmlEscape(s: string): string {
  return sanitizeXmlText(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 属性值内换行转义 */
function attrEscape(s: string): string {
  return xmlEscape(s).replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
}

function esc(v: string | null): string {
  return xmlEscape(v ?? "");
}

/** 颜色 "#RRGGBB" → 24 位整数（16777215 = #FFFFFF 白） */
export function colorToInt(color: string): number {
  const m = color.match(/^#?([0-9a-fA-F]{6})$/);
  if (!m) return 0xffffff;
  return parseInt(m[1]!, 16);
}

/** p 属性：相对秒,mode,字号,颜色int,毫秒时间戳,0,uid,uid,0（与录播姬/参考格式一致：p[4]=ms、p[6]=uid） */
function chatP(elapsed: number, wall: number, color: string, uid: string): string {
  return `${elapsed.toFixed(3)},1,25,${colorToInt(color)},${wall},0,${uid},${uid},0`;
}

export interface XmlRow {
  /** 已格式化好的单行 XML（不含换行） */
  line: string;
  bytes: number;
}

export function formatChatRow(e: { ts: { elapsed: number; wall: number }; uid: string; uname: string; chat: { text: string; color: string } }): XmlRow {
  // 参考格式（biliLive-tools）：用户名/uid/毫秒时间戳放属性，内容为纯弹幕文本
  const line = `<d p="${chatP(e.ts.elapsed, e.ts.wall, e.chat.color, e.uid)}" user="${attrEscape(e.uname)}" uid="${attrEscape(e.uid)}" timestamp="${e.ts.wall}">${xmlEscape(e.chat.text)}</d>`;
  return { line, bytes: Buffer.byteLength(line) };
}

export function formatGiftRow(e: { ts: { elapsed: number; wall: number }; uid: string; uname: string; gift: { name: string; count: number; price: number } }): XmlRow {
  const line = `<gift ts="${e.ts.elapsed.toFixed(3)}" user="${esc(e.uname)}" uid="${attrEscape(e.uid)}" giftname="${esc(e.gift.name)}" giftcount="${e.gift.count}" price="${e.gift.price}" timestamp="${e.ts.wall}" />`;
  return { line, bytes: Buffer.byteLength(line) };
}

export function formatEnterRow(e: { ts: { elapsed: number; wall: number }; uid: string; uname: string; enter?: { noble: boolean; title?: string } }): XmlRow {
  const line = `<enter ts="${e.ts.elapsed.toFixed(3)}" user="${esc(e.uname)}" uid="${attrEscape(e.uid)}" noble="${e.enter?.noble ? 1 : 0}"${e.enter?.title ? ` noble_name="${attrEscape(e.enter.title)}"` : ""} timestamp="${e.ts.wall}" />`;
  return { line, bytes: Buffer.byteLength(line) };
}

export interface XmlWriterOptions {
  filePath: string;
  metadata: XmlMetadata;
  flushIntervalMs: number;
  /** 持久失败判定：连续失败轮数 */
  maxFailRounds: number;
  /** 失败重试间隔 */
  failRetryMs: number;
  /** pending 队列水位上限（字节） */
  pendingCapBytes: number;
  log: { warn(msg: string, ...args: unknown[]): void; error(msg: string, ...args: unknown[]): void };
  now?: () => number;
  onPersistentFailure?: (err: WritePersistenceError) => void;
}

export class XmlWriter {
  private pending: XmlRow[] = [];
  private pendingBytes = 0;
  private eventCount = 0;
  private failRounds = 0;
  private closed = false;
  private headerWritten = false;
  private timer: NodeJS.Timeout | null = null;
  private dropping = false;
  private writeFailed = false;
  /** 在途的周期 flush（close 时先等它落盘） */
  private inflight: Promise<void> | null = null;

  constructor(private opt: XmlWriterOptions) {}

  /** 持久写失败已发生（finish 时作为 recovered 标记传入） */
  get persistentFailed(): boolean {
    return this.writeFailed;
  }

  /** 会话开始：建目录写文件头 */
  async open(): Promise<void> {
    await mkdir(dirname(this.opt.filePath), { recursive: true });
    await writeFile(this.opt.filePath, this.renderHeader(), "utf8");
    this.headerWritten = true;
    this.timer = setInterval(() => void this.flush(), this.opt.flushIntervalMs);
  }

  private renderHeader(): string {
    const m = this.opt.metadata;
    const slots: Record<string, string> = {
      "{USER_NAME}": esc(m.user_name),
      "{ROOM_ID}": esc(m.room_id),
      "{ROOM_TITLE}": esc(m.room_title),
      "{LIVE_START}": String(m.live_start_time),
      "{VIDEO_START}": String(m.video_start_time),
      "{PLATFORM}": esc(m.platform),
      "{RECORDER}": esc(m.recorder),
      "{SCHEMA_VERSION}": String(m.schema_version),
    };
    // 用函数替换：字符串替换会把主播名/标题里的 $& 等序列当作特殊模式
    return Object.entries(slots).reduce((s, [k, v]) => s.replace(k, () => v), XSLT);
  }

  push(row: XmlRow): void {
    if (this.closed) return;
    this.pending.push(row);
    this.pendingBytes += row.bytes;
    this.eventCount++;
    // 水位保护：丢最旧（决策 #32——绝不允许内存无限增长）
    while (this.pendingBytes > this.opt.pendingCapBytes) {
      const dropped = this.pending.shift();
      if (!dropped) break;
      this.pendingBytes -= dropped.bytes;
      if (!this.dropping) {
        this.dropping = true;
        this.opt.log.warn(`xml pending over cap (${this.opt.pendingCapBytes}B), dropping oldest rows file=${this.opt.filePath}`);
      }
    }
  }

  get stats() {
    return { events: this.eventCount, pending: this.pending.length, pendingBytes: this.pendingBytes };
  }

  /** 批量落盘；失败回滚（塞回队头）。force：收尾阶段（closed 已置位）仍写出剩余行 */
  async flush(force = false): Promise<void> {
    if ((!force && this.closed) || this.pending.length === 0) return;
    const run = this.writePending();
    this.inflight = run;
    try {
      await run;
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
  }

  private async writePending(): Promise<void> {
    const batch = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    const payload = batch.map((r) => r.line).join("\n") + "\n";
    try {
      await appendFile(this.opt.filePath, payload, "utf8");
      this.failRounds = 0;
      this.dropping = false;
    } catch (err) {
      // 回滚到队头
      this.pending.unshift(...batch);
      this.pendingBytes += batch.reduce((s, r) => s + r.bytes, 0);
      this.failRounds++;
      this.opt.log.warn(`xml append failed round=${this.failRounds} file=${this.opt.filePath}: ${String(err)}`);
      if (this.failRounds >= this.opt.maxFailRounds) {
        this.writeFailed = true;
        const wpe = new WritePersistenceError(`xml persistent write failure after ${this.failRounds} rounds: ${this.opt.filePath}`);
        this.opt.onPersistentFailure?.(wpe);
        throw wpe;
      }
    }
  }

  /** 收尾：flush + end 块 + </i>；空文件（零事件且无 pending）删除 */
  async close(opts: { recovered?: boolean } = {}): Promise<{ deleted: boolean; events: number }> {
    if (this.closed) return { deleted: false, events: this.eventCount };
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // 等在途的周期 flush 落盘，保证 end 块写在其后
    try {
      await this.inflight;
    } catch {
      /* persistent failure 已上报 */
    }
    // 关闭前最后 flush（失败容忍：收尾阶段尽力而为）
    try {
      await this.flush(true);
    } catch {
      /* persistent failure 已上报；此处仅尽力收尾 */
    }
    const zero = this.eventCount === 0;
    if (zero) {
      await rm(this.opt.filePath, { force: true });
      return { deleted: true, events: 0 };
    }
    // end 收尾块（方案 §2.1：video_end_time/duration/events/recovered）
    const endAt = this.opt.now?.() ?? Date.now();
    const duration = Math.max(0, Math.round((endAt - this.opt.metadata.video_start_time) / 1000));
    const end = `<end><video_end_time>${endAt}</video_end_time><duration>${duration}</duration><events>${this.eventCount}</events><recovered>${opts.recovered ? 1 : 0}</recovered></end>\n`;
    try {
      await appendFile(this.opt.filePath, end, "utf8");
    } catch {
      /* end 块失败不阻断闭合 */
    }
    await appendFile(this.opt.filePath, "</i>\n", "utf8");
    return { deleted: false, events: this.eventCount };
  }

  /** 崩溃恢复检查用：文件是否已有闭合标记 */
  static async isClosed(filePath: string): Promise<boolean> {
    try {
      const st = await stat(filePath);
      if (st.size === 0) return false;
      const { open } = await import("node:fs/promises");
      const fh = await open(filePath, "r");
      try {
        const len = Math.min(64, st.size);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, st.size - len);
        return buf.toString("utf8").trimEnd().endsWith("</i>");
      } finally {
        await fh.close();
      }
    } catch {
      return false;
    }
  }
}

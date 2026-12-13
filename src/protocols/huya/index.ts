/**
 * 虎牙 Platform 适配器（方案 4）。
 * createRecorder 时拉一次页面提取（注册参数 + 开播状态共用一次请求，方案 §6），
 * liveStatusProbe 复用最近一次提取结果 + 缓存 30s，降低对 m.huya.com 的请求频率。
 */

import type { LiveStatus, Platform, PlatformContext, PlatformRecorder, DanmakuEvent } from "../../core/events.js";
import { fetchRoomExtract, probeLiveStatusMp, extractFromHtml, HuyaPageChangedError } from "./extract.js";
import { HuyaDanmuClient } from "./danmu.js";

const PROBE_CACHE_MS = 30_000;

class HuyaRecorder implements PlatformRecorder {
  private client: HuyaDanmuClient | null = null;
  private eventCb: ((e: DanmakuEvent) => void) | null = null;
  private connCb: ((connected: boolean) => void) | null = null;

  constructor(
    private roomId: string,
    private ctx: PlatformContext,
    private extract: { yyuid: number; topsid: number; subsid: number },
    private sessionStartAt: number,
  ) {}

  onEvent(cb: (e: DanmakuEvent) => void): void {
    this.eventCb = cb;
  }
  onConnectionChange(cb: (connected: boolean) => void): void {
    this.connCb = cb;
  }

  async start(): Promise<void> {
    const client = new HuyaDanmuClient({
      roomId: this.roomId,
      extract: this.extract,
      ctx: this.ctx,
      sessionStartAt: this.sessionStartAt,
    });
    this.client = client;
    client.on("event", (e: DanmakuEvent) => this.eventCb?.(e));
    client.on("connection", (connected: boolean) => this.connCb?.(connected));
    await client.start();
  }

  async stop(): Promise<void> {
    await this.client?.stop();
    this.client = null;
  }

  health() {
    return this.client?.health ?? { connected: false, lastMsgAt: null, generation: 0 };
  }
}

export class HuyaPlatform implements Platform {
  readonly id = "huya";

  /** 提取缓存（roomId → {extract, at}），多个探针/录制共用 */
  private probeCache = new Map<string, { extract: HuyaRoomExtractLite; at: number }>();

  async probe(roomId: string, ctx: PlatformContext): Promise<HuyaProbeResult> {
    const cached = this.probeCache.get(roomId);
    if (cached && Date.now() - cached.at < PROBE_CACHE_MS) {
      return this.toLiveStatus(cached.extract);
    }
    try {
      const extract = await fetchRoomExtract(roomId);
      this.probeCache.set(roomId, { extract, at: Date.now() });
      return this.toLiveStatus(extract);
    } catch (err) {
      if (err instanceof HuyaPageChangedError) {
        // m 页面失败 → mp API 兜底
        ctx.log.warn(`huya m-page extract failed room=${roomId}, falling back to mp api: ${err.message}`);
        const mp = await probeLiveStatusMp(roomId);
        // mp 接口没有注册三元组；返回 undefined extract，录制时再单独提取
        return {
          living: mp.living,
          ownerName: mp.ownerName ?? undefined,
          roomTitle: mp.roomTitle ?? undefined,
          liveStartTime: mp.liveStartTime > 0 ? mp.liveStartTime : undefined,
          extract: undefined,
        };
      }
      throw err;
    }
  }

  private toLiveStatus(extract: HuyaRoomExtractLite): HuyaProbeResult {
    return {
      living: extract.living,
      ownerName: extract.ownerName ?? undefined,
      roomTitle: extract.roomTitle ?? undefined,
      liveStartTime: extract.liveStartTime > 0 ? extract.liveStartTime * 1000 : undefined,
      extract,
    };
  }

  createRecorder(roomId: string, ctx: PlatformContext): PlatformRecorder {
    // 引擎保证在开播确认后才 createRecorder，且通过 ctx 提供已提取的注册参数
    const pending = (ctx as HuyaContextExtras).takeExtract?.(roomId);
    const sessionStartAt = (ctx as HuyaContextExtras).sessionStartAt ?? Date.now();
    if (!pending) {
      // 适配器内自行提取（API 动态添加等场景）
      return new LazyHuyaRecorder(roomId, ctx, sessionStartAt, this.probeCache);
    }
    return new HuyaRecorder(roomId, ctx, pending, sessionStartAt);
  }
}

export interface HuyaRoomExtractLite {
  yyuid: number;
  topsid: number;
  subsid: number;
  living: boolean;
  ownerName: string | null;
  roomTitle: string | null;
  liveStartTime: number;
}

export interface HuyaProbeResult extends LiveStatus {
  /** 注册三元组（mp 兜底路径时为 undefined，录制时另行提取） */
  extract?: HuyaRoomExtractLite;
}

export interface HuyaContextExtras {
  /** 引擎把最近一次 probe 的提取结果按房间暂存，createRecorder 直接取用 */
  takeExtract?(roomId: string): HuyaRoomExtractLite | undefined;
  sessionStartAt?: number;
}

class LazyHuyaRecorder implements PlatformRecorder {
  private inner: HuyaRecorder | null = null;
  private eventCb: ((e: DanmakuEvent) => void) | null = null;
  private connCb: ((connected: boolean) => void) | null = null;

  constructor(
    private roomId: string,
    private ctx: PlatformContext,
    private sessionStartAt: number,
    private probeCache: Map<string, { extract: any; at: number }>,
  ) {}

  onEvent(cb: (e: DanmakuEvent) => void): void {
    this.eventCb = cb;
    this.inner?.onEvent(cb);
    // 立即绑定：Lazy 创建后立即取 extract
    void this.ensureInner();
  }
  onConnectionChange(cb: (connected: boolean) => void): void {
    this.connCb = cb;
    this.inner?.onConnectionChange(cb);
  }

  private async ensureInner(): Promise<HuyaRecorder> {
    if (this.inner) return this.inner;
    const cached = this.probeCache.get(this.roomId);
    let extract = cached?.extract;
    if (!extract) {
      extract = await fetchRoomExtract(this.roomId);
      this.probeCache.set(this.roomId, { extract, at: Date.now() });
    }
    this.inner = new HuyaRecorder(this.roomId, this.ctx, extract, this.sessionStartAt);
    if (this.eventCb) this.inner.onEvent(this.eventCb);
    if (this.connCb) this.inner.onConnectionChange(this.connCb);
    return this.inner;
  }

  async start(): Promise<void> {
    const inner = await this.ensureInner();
    await inner.start();
  }
  async stop(): Promise<void> {
    await this.inner?.stop();
  }
  health() {
    return this.inner?.health() ?? { connected: false, lastMsgAt: null, generation: 0 };
  }
}

export { extractFromHtml, HuyaPageChangedError, fetchRoomExtract };

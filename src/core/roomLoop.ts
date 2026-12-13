/**
 * RoomLoop（方案 §6）：每房间独立异步循环，故障隔离。
 * 开播确认（连续 2 次）→ 建会话录制 → 下播确认（延迟 90s）收尾。
 * 虎牙探测走 HuyaPlatform.probe（m 页面提取，30s 缓存，注册/开播共用一次请求）。
 */

import type { DanmakuEvent, PlatformContext, PlatformRecorder } from "./events.js";
import { Session, type SessionConfig } from "./session.js";
import type { HuyaPlatform } from "../protocols/huya/index.js";
import { HuyaPageChangedError } from "../protocols/huya/extract.js";

export interface RoomLoopConfig extends SessionConfig {
  platform: string;
  roomId: string;
  enabled: boolean;
  /** 开播确认次数（连续 N 次检测直播中才开录） */
  openConfirmPolls: number;
  /** 探测间隔 */
  probeIntervalMs: number;
  /** 下播确认延迟 */
  closeConfirmSec: number;
  /** 探测失败告警前的连续失败容忍 */
  probeFailTolerance: number;
  /** 场次完成回调（registry 登记 / 告警等） */
  onSessionFinish?: (info: SessionFinishInfo) => void;
  /** 探测到直播中回调（registry touchLive / last_live_at 回填） */
  onLiveDetected?: (info: { ownerName: string | null }) => void;
}

export interface SessionFinishInfo {
  platform: string;
  roomId: string;
  base: string;
  startMs: number;
  endMs: number;
  durationSec: number;
  events: number;
  trashed: boolean;
  summary: {
    danmu_count: number;
    gift_total_value: number;
    gift_count: number;
    interact_users: number;
    peak_online: number;
    title_changes: number;
  } | null;
}

interface LiveProbeResult {
  living: boolean;
  ownerName: string | null;
  roomTitle: string | null;
  liveStartTime?: number;
  /** 虎牙：注册三元组（probe 顺带提取） */
  extract?: { yyuid: number; topsid: number; subsid: number };
}

export type RoomState =
  | "idle"          // 等待开播
  | "recording"     // 直播录制中
  | "confirm_open"  // 开播确认中
  | "closing"       // 下播确认中（90s 等待）
  | "paused"        // 暂停录制（探测继续，不开录）
  | "error";        // 连续探测失败

export class RoomLoop {
  state: RoomState = "idle";
  lastMsgAt: number | null = null;
  lastError: string | null = null;
  currentSession: Session | null = null;
  private stopRequested = false;
  private loopPromise: Promise<void> | null = null;
  private probeFails = 0;

  constructor(
    private cfg: RoomLoopConfig,
    private platform: HuyaPlatform,
  ) {}

  get roomId() {
    return this.cfg.roomId;
  }

  start(): Promise<void> {
    if (this.loopPromise) return this.loopPromise;
    this.loopPromise = this.run();
    return this.loopPromise;
  }

  async requestStop(): Promise<void> {
    this.stopRequested = true;
    this.currentSession?.emergencyFinish().catch(() => {});
    await this.loopPromise;
  }

  /** 外部控制：暂停录制（探测继续、不开新会话、当前场次立即收尾） */
  set recordingPaused(v: boolean) {
    if (this._recordingPaused === v) return;
    this._recordingPaused = v;
    if (v && this.currentSession) {
      // 立即收尾当前场次（保留数据，等同手动停止）
      this.cfg.log.info(`recording paused, finishing current session room=${this.cfg.roomId}`);
      this.currentSession.emergencyFinish().catch(() => {});
      this.currentSession = null;
    }
    if (v) this.state = "paused";
    else if (this.state === "paused") this.state = "idle";
  }
  private _recordingPaused = false;
  snapshot() {
    return {
      roomId: this.cfg.roomId,
      platform: this.cfg.platform,
      state: this.state,
      lastMsgAt: this.lastMsgAt,
      lastError: this.lastError,
      recordingPaused: this._recordingPaused,
      xml: this.currentSession?.xmlStats ?? null,
    };
  }

  private ctx(): PlatformContext {
    return {
      liveStatusProbe: async () => {
        const r = await this.probe();
        return { living: r.living, ownerName: r.ownerName ?? undefined, roomTitle: r.roomTitle ?? undefined, liveStartTime: r.liveStartTime };
      },
      log: this.cfg.log,
    };
  }

  private async probe(): Promise<LiveProbeResult> {
    const ctx = this.ctxForProbe();
    try {
      const r = await this.platform.probe(this.cfg.roomId, ctx);
      this.probeFails = 0;
      this.state = this.state === "error" ? "idle" : this.state;
      if (r.living) {
        try {
          this.cfg.onLiveDetected?.({ ownerName: r.ownerName ?? null });
        } catch { /* registry 回填失败不影响探测 */ }
      }
      return {
        living: r.living,
        ownerName: r.ownerName ?? null,
        roomTitle: r.roomTitle ?? null,
        liveStartTime: r.liveStartTime,
        extract: r.extract ?? undefined,
      };
    } catch (err) {
      this.probeFails++;
      if (err instanceof HuyaPageChangedError) {
        this.lastError = `页面改版或提取失败: ${err.message}`;
        this.cfg.log.error(`probe: huya page changed room=${this.cfg.roomId}: ${err.message}`);
      } else {
        this.lastError = `探测失败: ${String(err)}`;
        this.cfg.log.warn(`probe failed room=${this.cfg.roomId}: ${String(err)}`);
      }
      if (this.probeFails >= this.cfg.probeFailTolerance) {
        this.state = "error";
      }
      throw err;
    }
  }

  private ctxForProbe(): PlatformContext {
    return { liveStatusProbe: async () => { throw new Error("unused"); }, log: this.cfg.log };
  }

  private async run(): Promise<void> {
    this.cfg.log.info(`room loop start platform=${this.cfg.platform} room=${this.cfg.roomId}`);
    let consecutiveLive = 0;
    while (!this.stopRequested) {
      try {
        const probe = await this.probe().catch(() => null);
        if (!probe) {
          await sleep(Math.max(this.cfg.probeIntervalMs, 30_000)); // 探测失败退避
          continue;
        }

        if (this.state === "recording" || this.state === "closing") {
          // 录制中：检测下播
          if (!probe.living) {
            this.state = "closing";
            this.cfg.log.info(`stream end detected, waiting ${this.cfg.closeConfirmSec}s to close room=${this.cfg.roomId}`);
            await this.waitCloseConfirmOrResume();
          } else {
            consecutiveLive = 0;
          }
          await sleep(this.cfg.probeIntervalMs);
          continue;
        }

        // 空闲：累计开播确认
        if (probe.living) {
          if (this._recordingPaused) {
            // 暂停录制：探测继续、状态显示 paused、不开会话
            this.state = "paused";
            this.cfg.log.info(`live detected but recording paused room=${this.cfg.roomId}`);
            consecutiveLive = 0;
            await sleep(this.cfg.probeIntervalMs);
            continue;
          }
          consecutiveLive++;
          if (consecutiveLive >= this.cfg.openConfirmPolls) {
            consecutiveLive = 0;
            await this.recordOnce(probe);
            this.state = "idle";
          } else {
            this.state = "confirm_open";
            this.cfg.log.info(
              `live detected (${consecutiveLive}/${this.cfg.openConfirmPolls}) room=${this.cfg.roomId}`,
            );
          }
        } else {
          consecutiveLive = 0;
          if (this.state === "confirm_open") this.state = "idle";
          if (this.state === "paused" && this._recordingPaused) this.state = "paused"; // 暂停中维持
        }
        await sleep(this.cfg.probeIntervalMs);
      } catch (err) {
        this.cfg.log.warn(`room loop iteration error room=${this.cfg.roomId}: ${String(err)}`);
        await sleep(30_000);
      }
    }
    this.cfg.log.info(`room loop exit room=${this.cfg.roomId}`);
  }

  /** 下播确认窗口：90s 内若 probe 恢复直播中则取消收尾 */
  private async waitCloseConfirmOrResume(): Promise<void> {
    const deadline = Date.now() + this.cfg.closeConfirmSec * 1000;
    while (Date.now() < deadline && !this.stopRequested) {
      await sleep(Math.min(10_000, deadline - Date.now()));
      const probe = await this.probe().catch(() => null);
      if (probe?.living) {
        this.cfg.log.info(`live resumed during close-confirm, cancel close room=${this.cfg.roomId}`);
        this.state = "recording";
        return;
      }
    }
    if (!this.stopRequested) {
      // 确认下播：收尾当前会话
      const s = this.currentSession;
      this.currentSession = null;
      if (s) {
        const res = await s.finish({ stopped: false });
        this.cfg.log.info(
          `session finished room=${this.cfg.roomId} events=${res.events} duration=${Math.round(res.durationMs / 1000)}s trashed=${res.trashed}`,
        );
      }
      this.state = "idle";
    }
  }

  private async recordOnce(probe: LiveProbeResult): Promise<void> {
    this.state = "recording";
    const sessionStart = Date.now();
    const session = new Session(
      this.cfg,
      { ownerName: probe.ownerName, roomTitle: probe.roomTitle, liveStartTime: probe.liveStartTime },
      sessionStart,
    );
    this.currentSession = session;
    await session.open();
    this.cfg.log.info(
      `session open room=${this.cfg.roomId} file=${session.xmlPath}`,
    );

    let recorder: PlatformRecorder | null = null;
    let sessionError: unknown = null;
    try {
      // createRecorder：复用 probe 提取的注册三元组
      const extract = probe.extract;
      const ctx = Object.assign(this.ctx(), {
        takeExtract: (rid: string) => (rid === this.cfg.roomId && extract ? extract : undefined),
        sessionStartAt: sessionStart,
      });
      recorder = this.platform.createRecorder(this.cfg.roomId, ctx);
      recorder.onEvent((e: DanmakuEvent) => {
        this.lastMsgAt = Date.now();
        try {
          session.onEvent(e);
        } catch (err) {
          sessionError = err; // WritePersistenceError → 停录
          this.cfg.log.error(`persistent write failure, stopping room=${this.cfg.roomId}: ${String(err)}`);
        }
      });
      recorder.onConnectionChange((connected) => {
        this.cfg.log.info(`recorder ${connected ? "connected" : "disconnected"} room=${this.cfg.roomId}`);
      });
      await recorder.start();

      // 录制中：等下播（probe 循环在 run() 主循环里做）或写失败
      await this.waitWhileRecording(session, () => sessionError);
    } catch (err) {
      this.cfg.log.error(`record error room=${this.cfg.roomId}: ${String(err)}`);
    } finally {
      await recorder?.stop().catch(() => {});
      const s = this.currentSession;
      this.currentSession = null;
      if (s) {
        const res = await s.finish({ stopped: false });
        this.cfg.log.info(
          `session finished room=${this.cfg.roomId} events=${res.events} duration=${Math.round(res.durationMs / 1000)}s`,
        );
        // registry 登记（SQLite 场次索引）
        try {
          const stat = s.statsSnapshot();
          this.cfg.onSessionFinish?.({
            platform: this.cfg.platform,
            roomId: this.cfg.roomId,
            base: s.baseName,
            startMs: sessionStart,
            endMs: sessionStart + res.durationMs,
            durationSec: Math.round(res.durationMs / 1000),
            events: res.events,
            trashed: res.trashed,
            summary: stat?.summary ?? null,
          });
        } catch (err) {
          this.cfg.log.warn(`registry record failed room=${this.cfg.roomId}: ${String(err)}`);
        }
      }
    }
  }

  /** 录制进行中：轮询（probe 在主循环；这里只等 persistent error / 下播由外部 state 切换） */
  private async waitWhileRecording(session: Session, getError: () => unknown): Promise<void> {
    while (this.currentSession === session && !this.stopRequested) {
      const err = getError();
      if (err) return; // persistent write failure → 收尾退出
      await sleep(1_000);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

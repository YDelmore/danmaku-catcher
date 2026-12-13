/**
 * 虎牙弹幕 WS 客户端（方案 4.2~4.4）。
 * 基于 bacoo/huya-danmu（经 biliLive-tools fork，MIT）改造：
 * - TS 化 + ws@8（Buffer 直用，去 to-arraybuffer）
 * - connectionGeneration 代数防僵尸重连（biliLive-tools danma.ts 思路）
 * - 消息归一为 DanmakuEvent（含 raw 原始报文）
 * - 新增 URI 1002/1005 贵族进场监听（lib.js 已内置结构体）
 */

import WebSocket from "ws";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";

// vendor 库是 JS 模块（无类型声明）
// @ts-expect-error JS vendor module
import { Taf, TafMx, HUYA, List } from "./vendor/lib.js";

import type { DanmakuEvent, PlatformContext } from "../../core/events.js";

const HEARTBEAT_INTERVAL = 60_000;
const FRESH_GIFT_INTERVAL = 60 * 60_000;
const WS_ENDPOINT = "wss://cdnws.api.huya.com";
const RECONNECT_BASE_DELAY = 5_000; // biliup 语义：重连等待 30s 上限、指数退避
const RECONNECT_MAX_DELAY = 30_000;
const MAX_RETRIES = 10;

function md5(s: string): string {
  return createHash("md5").update(s).digest("hex");
}

function intToHexColor(int: number): string {
  return `#${int.toString(16).padStart(6, "0")}`;
}

export interface HuyaDanmuOptions {
  roomId: string;
  /** 注册三元组（心跳/注册/礼物校验用） */
  extract: { yyuid: number; topsid: number; subsid: number };
  ctx: PlatformContext;
  /** 会话内单调时钟起点（elapsed 的零点，毫秒） */
  sessionStartAt: number;
}

export class HuyaDanmuClient extends EventEmitter {
  private wsClient: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private giftTimer: NodeJS.Timeout | null = null;
  private giftInfo = new Map<string, { name: string; price: number }>();
  private chatList: any; // List（vendor）
  private retryCount = 0;
  private manualStop = false;
  private starting = false;
  /** 连接代数：每次新建连接 +1；旧代数的 message 一律丢弃（防僵尸） */
  private generation = 0;
  private lastMsgAt: number | null = null;
  private connected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(private opt: HuyaDanmuOptions) {
    super();
    this.chatList = new List();
  }

  get health() {
    return { connected: this.connected, lastMsgAt: this.lastMsgAt, generation: this.generation };
  }

  async start(): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.manualStop) return;
    const gen = ++this.generation;
    this.opt.ctx.log.info(`huya ws connecting gen=${gen} room=${this.opt.roomId}`);

    const ws = new WebSocket(WS_ENDPOINT, { perMessageDeflate: false });
    this.wsClient = ws;

    ws.on("open", () => {
      if (gen !== this.generation || this.manualStop) {
        ws.close();
        return;
      }
      this.connected = true;
      this.retryCount = 0;
      this.getGiftList();
      this.bindWsInfo();
      this.heartbeat();
      this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_INTERVAL);
      this.giftTimer = setInterval(() => this.getGiftList(), FRESH_GIFT_INTERVAL);
      this.emit("connection", true);
    });

    ws.on("error", (err: Error) => {
      this.opt.ctx.log.warn(`huya ws error room=${this.opt.roomId}: ${err.message}`);
    });

    ws.on("close", () => {
      if (this.connected && gen === this.generation) {
        this.connected = false;
        this.emit("connection", false);
      }
      this.cleanupTimers();
      if (!this.manualStop && gen === this.generation) {
        this.scheduleReconnect();
      }
    });

    ws.on("message", (data: WebSocket.RawData) => {
      if (gen !== this.generation) return; // 僵尸连接消息直接丢弃
      try {
        this.onMessage(data as Buffer);
      } catch (e) {
        this.opt.ctx.log.warn(`huya decode error room=${this.opt.roomId}: ${String(e)}`);
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.manualStop) return;
    if (this.retryCount >= MAX_RETRIES) {
      this.opt.ctx.log.error(`huya ws max retries reached room=${this.opt.roomId}`);
      this.emit("giveup");
      return;
    }
    this.retryCount++;
    // 指数退避：5s, 10s, 20s, 30s 封顶
    const delay = Math.min(RECONNECT_BASE_DELAY * 2 ** (this.retryCount - 1), RECONNECT_MAX_DELAY);
    this.opt.ctx.log.warn(
      `huya ws reconnect #${this.retryCount}/${MAX_RETRIES} in ${delay}ms room=${this.opt.roomId}`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualStop) void this.connect();
    }, delay);
  }

  private cleanupTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.giftTimer) clearInterval(this.giftTimer);
    this.heartbeatTimer = null;
    this.giftTimer = null;
  }

  // ---------- 协议：注册 / 心跳 / 礼物表 ----------

  private sendWup(servant: string, func: string, req: unknown): void {
    const ws = this.wsClient;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      const wup = new Taf.Wup();
      wup.setServant(servant);
      wup.setFunc(func);
      wup.writeStruct("tReq", req);
      const command = new HUYA.WebSocketCommand();
      command.iCmdType = HUYA.EWebSocketCommandType.EWSCmd_WupReq;
      command.vData = wup.encode();
      const stream = new Taf.JceOutputStream();
      command.writeTo(stream);
      ws.send(stream.getBuffer());
    } catch (err) {
      this.opt.ctx.log.warn(`sendWup error: ${String(err)}`);
    }
  }

  private bindWsInfo(): void {
    const e = this.opt.extract;
    const wsUserInfo = new HUYA.WSUserInfo();
    wsUserInfo.lUid = e.yyuid;
    wsUserInfo.bAnonymous = 0 == e.yyuid;
    wsUserInfo.sGuid = new HUYA.UserId().sGuid;
    wsUserInfo.sToken = "";
    wsUserInfo.lTid = e.topsid;
    wsUserInfo.lSid = e.subsid;
    wsUserInfo.lGroupId = e.yyuid;
    wsUserInfo.lGroupType = 3;
    let jceStream = new Taf.JceOutputStream();
    wsUserInfo.writeTo(jceStream);
    const wsCommand = new HUYA.WebSocketCommand();
    wsCommand.iCmdType = HUYA.EWebSocketCommandType.EWSCmd_RegisterReq;
    wsCommand.vData = jceStream.getBinBuffer();
    jceStream = new Taf.JceOutputStream();
    wsCommand.writeTo(jceStream);
    const ws = this.wsClient;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(jceStream.getBuffer());
  }

  private heartbeat(): void {
    const e = this.opt.extract;
    const req = new HUYA.UserHeartBeatReq();
    const userId = new HUYA.UserId();
    userId.sHuYaUA = "webh5&1.0.0&websocket";
    req.tId = userId;
    req.lTid = e.topsid;
    req.lSid = e.subsid;
    req.lPid = e.yyuid;
    req.eLineType = 1;
    this.sendWup("onlineui", "OnUserHeartBeat", req);
  }

  private getGiftList(): void {
    const req = new HUYA.GetPropsListReq();
    req.tUserId = new HUYA.UserId();
    req.tUserId.lUid = this.opt.extract.yyuid;
    req.tUserId.sHuYaUA = "webh5&1.0.0&websocket";
    req.iTemplateType = HUYA.EClientTemplateType.TPL_MIRROR;
    this.sendWup("PropsUIServer", "getPropsList", req);
  }

  // ---------- 消息解析 ----------

  private onMessage(data: Buffer): void {
    let stream = new Taf.JceInputStream(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    const command = new HUYA.WebSocketCommand();
    command.readFrom(stream);
    switch (command.iCmdType) {
      case HUYA.EWebSocketCommandType.EWSCmd_WupRsp: {
        const wup = new Taf.Wup();
        wup.decode(command.vData.buffer);
        if (wup.sFuncName === "getPropsList") {
          const rsp = new TafMx.WupMapping[wup.sFuncName]();
          wup.readStruct("tRsp", rsp, TafMx.WupMapping[wup.sFuncName]);
          this.onPropsList(rsp);
        }
        break;
      }
      case HUYA.EWebSocketCommandType.EWSCmdS2C_MsgPushReq: {
        stream = new Taf.JceInputStream(command.vData.buffer);
        const msg = new HUYA.WSPushMessage();
        msg.readFrom(stream);
        const uri = msg.iUri as number;
        if (TafMx.UriMapping[uri]) {
          const inner = new Taf.JceInputStream(msg.sMsg.buffer);
          const map = new TafMx.UriMapping[uri]();
          map.readFrom(inner);
          this.dispatch(uri, map);
        }
        break;
      }
      default:
        break;
    }
  }

  private onPropsList(rsp: any): void {
    try {
      for (const item of rsp.vPropsItemList.value) {
        this.giftInfo.set(String(item.iPropsId), {
          name: item.sPropsName,
          price: item.iPropsYb / 100,
        });
      }
    } catch {
      /* 礼物表失败不致命 */
    }
  }

  private makeEvent(type: DanmakuEvent["type"], uid: string, uname: string): Omit<DanmakuEvent, "type"> & { type: DanmakuEvent["type"] } {
    const now = Date.now();
    return {
      type,
      uid,
      uname,
      ts: {
        elapsed: Math.max(0, (now - this.opt.sessionStartAt) / 1000),
        wall: now,
        recv: now,
      },
    };
  }

  private emitEvent(e: DanmakuEvent): void {
    this.lastMsgAt = Date.now();
    this.emit("event", e);
  }

  private dispatch(uri: number, msg: any): void {
    switch (uri) {
      case 1400: {
        // 弹幕（彩色）
        const originColor = msg.tBulletFormat?.iFontColor ?? 0;
        const color = originColor > 0 ? intToHexColor(originColor) : "#ffffff";
        const ev = this.makeEvent("chat", String(msg.tUserInfo.lUid), msg.tUserInfo.sNickName);
        ev.chat = { text: msg.sContent, color, mode: 1 };
        ev.raw = { uri, sContent: msg.sContent, iFontColor: originColor };
        // 时间窗去重：虎牙同一条弹幕会重复推送
        const key = ev.uid + ev.chat.text;
        const canEmit = this.chatList.push(key, Date.now());
        if (canEmit) this.emitEvent(ev);
        break;
      }
      case 6501: {
        // 礼物（校验主播 uid）
        if (msg.lPresenterUid !== this.opt.extract.yyuid) return;
        const gift = this.giftInfo.get(String(msg.iItemType)) ?? { name: "未知礼物", price: 0 };
        const ev = this.makeEvent("gift", String(msg.lSenderUid), msg.sSenderNick);
        ev.gift = {
          id: String(msg.iItemType),
          name: gift.name,
          count: msg.iItemCount,
          price: msg.iItemCount * gift.price,
          priceUnit: "diamond",
        };
        ev.raw = { uri, iItemType: msg.iItemType, iItemCount: msg.iItemCount };
        this.emitEvent(ev);
        break;
      }
      case 8006: {
        // 在线人数
        const ev = this.makeEvent("online", "0", "");
        ev.online = { count: msg.iAttendeeCount };
        ev.raw = { uri, iAttendeeCount: msg.iAttendeeCount };
        this.emitEvent(ev);
        break;
      }
      case 1002:
      case 1005: {
        // 贵族进场（NobleEnterNotice）
        const ev = this.makeEvent("enter", String(msg.lUid ?? msg.tUserInfo?.lUid ?? 0), msg.sNickName ?? msg.tUserInfo?.sNickName ?? "");
        ev.enter = { noble: true };
        ev.raw = { uri };
        this.emitEvent(ev);
        break;
      }
      default:
        break;
    }
  }

  async stop(): Promise<void> {
    this.manualStop = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.cleanupTimers();
    this.generation++; // 使所有在途回调失效
    const ws = this.wsClient;
    this.wsClient = null;
    if (ws) {
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    }
    this.connected = false;
    this.removeAllListeners("event");
    this.removeAllListeners("connection");
  }
}

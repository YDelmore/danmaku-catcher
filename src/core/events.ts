/**
 * 跨平台统一弹幕事件模型（决策 #1，源自 biliup message.rs 设计）。
 * 所有协议适配器把平台消息归一为 DanmakuEvent 后进入引擎。
 */

export type DanmakuEventType =
  | "chat"
  | "gift"
  | "sc"
  | "guard"
  | "enter"
  | "online"
  | "title_change";

/** 三轨时间戳（双轨制 + 接收时间，方案 2.2） */
export interface Timestamps {
  /** 相对场次开始的秒数（毫秒精度，单调递增，与 XML p[0] 同源） */
  elapsed: number;
  /** 墙钟毫秒（平台下发优先；虎牙无平台时间戳则为本地时钟） */
  wall: number;
  /** 本地接收毫秒 */
  recv: number;
}

export interface ChatPayload {
  text: string;
  /** "#RRGGBB"，白色默认 */
  color: string;
  /** 1=滚动 4=底部 5=顶部（B站语义） */
  mode: 1 | 4 | 5;
}

export interface GiftPayload {
  id: string;
  name: string;
  count: number;
  /** 总价（单价×数量，统一折算后的数值） */
  price: number;
  priceUnit: string;
}

export interface ScPayload {
  amount: number;
}

export interface GuardPayload {
  level: number;
}

export interface EnterPayload {
  /** 贵族进场（虎牙）；B站全员进场为 false 语义下的逐人事件 */
  noble: boolean;
  title?: string;
}

export interface OnlinePayload {
  count: number;
}

export interface MedalInfo {
  name: string;
  level: number;
}

export interface DanmakuEvent {
  type: DanmakuEventType;
  uid: string;
  uname: string;
  ts: Timestamps;
  chat?: ChatPayload;
  gift?: GiftPayload;
  sc?: ScPayload;
  guard?: GuardPayload;
  enter?: EnterPayload;
  online?: OnlinePayload;
  medal?: MedalInfo;
  title_change?: { title: string };
  /** 平台原始报文（save_raw=false 时删除） */
  raw?: Record<string, unknown>;
}

/** 平台录制器接口（协议插件，决策 #2 Platform trait 的 TS 转译） */
export interface LiveStatus {
  living: boolean;
  /** 主播名（可空：页面未提供时） */
  ownerName?: string;
  /** 场次标题（可空） */
  roomTitle?: string;
  /** 直播开始时间（墙钟毫秒，可空） */
  liveStartTime?: number;
}

export interface PlatformContext {
  /** 开播检测（协议自带；虎牙与注册共用同一次页面请求） */
  liveStatusProbe(): Promise<LiveStatus>;
  log: {
    info(msg: string, ...args: unknown[]): void;
    warn(msg: string, ...args: unknown[]): void;
    error(msg: string, ...args: unknown[]): void;
  };
}

export interface RecorderHealth {
  connected: boolean;
  /** 最后一条消息的 epoch 毫秒（null=从未收到） */
  lastMsgAt: number | null;
  /** 当前连接代数（防僵尸：换代后旧连接消息被丢弃） */
  generation: number;
}

export interface PlatformRecorder {
  start(): Promise<void>;
  stop(): Promise<void>;
  health(): RecorderHealth;
  /** 事件回调（引擎注入） */
  onEvent(cb: (e: DanmakuEvent) => void): void;
  /** 连接状态回调（开/断） */
  onConnectionChange(cb: (connected: boolean) => void): void;
}

export interface Platform {
  id: string;
  createRecorder(roomId: string, ctx: PlatformContext): PlatformRecorder;
}

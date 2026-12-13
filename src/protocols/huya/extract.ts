/**
 * 虎牙房间页提取器（方案 4.1）：
 * 一次请求 m.huya.com/{roomId}，从 window.HNF_GLOBAL_INIT JSON 提取
 * 注册三元组 + 开播状态 + 主播名 + 标题 + 直播开始时间。
 * JSON 提取为主，正则兜底——页面改版的第一道防线。
 */

export interface HuyaRoomExtract {
  /** 注册三元组 */
  yyuid: number;
  topsid: number;
  subsid: number;
  /** 开播状态（eLiveStatus === 2 为直播中） */
  living: boolean;
  ownerName: string | null;
  roomTitle: string | null;
  /** 直播开始时间（epoch 秒，0=未知） */
  liveStartTime: number;
}

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 5.1.1; Nexus 6 Build/LYZ28E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/63.0.3239.84 Mobile Safari/537.36";

export class HuyaPageChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HuyaPageChangedError";
  }
}

interface HnfRoomInfo {
  tCacheInfo?: { eLiveStatus?: number; lUid?: number };
  tProfileInfo?: { sNick?: string; lProfileRoom?: number };
  tLiveInfo?: {
    iStartTime?: number;
    sRoomName?: string;
    vStreamInfo?: { value?: Array<{ lChannelId?: number; lSubChannelId?: number }> };
  };
}

interface HnfGlobalInit {
  roomProfile?: { roomInfo?: HnfRoomInfo };
}

/** 从页面 HTML 中提取（导出供测试用 fixture 直接调用） */
export function extractFromHtml(html: string): HuyaRoomExtract {
  // 1. JSON 提取（主路径）：window.HNF_GLOBAL_INIT = {...};
  const jsonMatch = html.match(/window\.HNF_GLOBAL_INIT\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
  if (jsonMatch?.[1]) {
    try {
      // 页面内 JSON 的引号被 HTML 转义过（&quot;）
      const jsonText = jsonMatch[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      const data = JSON.parse(jsonText) as HnfGlobalInit;
      const room = data.roomProfile?.roomInfo;
      if (room) {
        const uid = room.tCacheInfo?.lUid;
        const streams = room.tLiveInfo?.vStreamInfo?.value;
        const firstStream = streams?.find((s) => s.lChannelId && s.lSubChannelId);
        if (typeof uid === "number" && firstStream) {
          return {
            yyuid: uid,
            topsid: firstStream.lChannelId ?? 0,
            subsid: firstStream.lSubChannelId ?? 0,
            living: room.tCacheInfo?.eLiveStatus === 2,
            ownerName: room.tProfileInfo?.sNick ?? null,
            roomTitle: room.tLiveInfo?.sRoomName ?? null,
            liveStartTime: room.tLiveInfo?.iStartTime ?? 0,
          };
        }
      }
    } catch {
      // JSON 路径失败，落正则兜底
    }
  }

  // 2. 正则兜底（huya-danmu 同款，2021 版页面结构）
  const subsid = html.match(/"lSubChannelId"\s*:\s*([^,}]*)/);
  const topsid = html.match(/"lChannelId"\s*:\s*([^,}]*)/);
  const yyuid = html.match(/"lUid"\s*:\s*([^,}]*)/);
  const liveStatus = html.match(/"eLiveStatus"\s*:\s*([^,}]*)/);
  const nick = html.match(/"sNick"\s*:\s*"([^"]*)"/);
  const roomName = html.match(/"sRoomName"\s*:\s*"([^"]*)"/);
  const startTime = html.match(/"iStartTime"\s*:\s*([^,}]*)/);

  if (!subsid || !topsid || !yyuid) {
    throw new HuyaPageChangedError("fail to parse huya page: triple not found (page layout changed?)");
  }
  return {
    yyuid: parseInt(yyuid[1]!, 10),
    topsid: parseInt(topsid[1]!, 10) || 0,
    subsid: parseInt(subsid[1]!, 10) || 0,
    living: liveStatus ? liveStatus[1]?.trim() === "2" : false,
    ownerName: nick?.[1] ?? null,
    roomTitle: roomName?.[1] ?? null,
    liveStartTime: startTime ? parseInt(startTime[1]!, 10) || 0 : 0,
  };
}

/** 拉取并提取（线上路径） */
export async function fetchRoomExtract(roomId: string, signal?: AbortSignal): Promise<HuyaRoomExtract> {
  const url = `https://m.huya.com/${encodeURIComponent(roomId)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": MOBILE_UA },
    signal,
  });
  if (!res.ok) {
    throw new HuyaPageChangedError(`m.huya.com HTTP ${res.status}`);
  }
  const html = await res.text();
  return extractFromHtml(html);
}

/** mp.huya.com 备用开播探测（JSON 提取失败/需要二次确认时的兜底） */
export async function probeLiveStatusMp(roomId: string, signal?: AbortSignal): Promise<LiveStatusLite> {
  const url = `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${encodeURIComponent(roomId)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Linux; Android 5.0; SM-G900P Build/LRX21T) AppleWebKit/537.36 (KHTML, like Gecko)",
    },
    signal,
  });
  if (!res.ok) throw new HuyaPageChangedError(`mp.huya.com HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: { liveStatus?: string; liveData?: { nick?: string; introduction?: string; startTime?: number } };
  };
  const d = body.data;
  return {
    living: d?.liveStatus === "ON",
    ownerName: d?.liveData?.nick ?? null,
    roomTitle: d?.liveData?.introduction ?? null,
    liveStartTime: d?.liveData?.startTime ? d.liveData.startTime * 1000 : 0,
  };
}

export interface LiveStatusLite {
  living: boolean;
  ownerName: string | null;
  roomTitle: string | null;
  liveStartTime: number;
}

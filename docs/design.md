# danmaku-catcher 设计方案（定稿 v1.0）

> 独立直播弹幕录制器：只录弹幕，不录像。虎牙首发（P1），B站后续（P2）。
> 技术栈 TypeScript / Node.js 20 LTS。本文件是实施的唯一依据。
> 迭代讨论过程见 `E:\workbuddy\2026-12-13-14-19-02\danmaku-catcher-方案.md`（设计历史档案）。

## 1. 范围与目标

**做**：多房间弹幕录制守护进程（CLI），输出录播姬兼容 XML + JSONL 元数据流 + stats.json 统计。
**不做**：视频录制、弹幕发送、登录、上传、Web 界面（P2 起）、数据库（冻结预案见历史档案第十一章）。

**验收（P1）**：虎牙房间 7x24 稳定录制；断网/页面改版/下播自恢复；kill -9 后重启文件被修复；模拟磁盘写满 → 停录告警而非 OOM；录制产物可直接喂 `python -m danmaku_highlights <xml>`。

## 2. 数据规格（三层产物，同一份去重后数据）

### 2.1 XML（录播姬兼容，生态消费）

- 根 `<i>` + 内嵌 XSLT（浏览器可直接阅读）+ `<metadata>`
- 元素：`<d>`（弹幕，p 属性含相对秒）、`<gift>`、`<sc>`、`<guard>`（B站语义，虎牙无 SC/舰长时留空能力）
- `<metadata>`：platform、room_id、user_name、room_title、live_start_time、video_start_time、video_end_time、duration、recorder、schema_version、recovered
- XML 1.0 非法字符过滤；空场次文件自动删除；`[0,1]` 布尔字段采用录播姬小数惯例（`0.5=未知`）

### 2.2 JSONL（分析消费，默认开启，schema v1）

每行一个事件：

```jsonc
{
  "v": 1, "type": "chat | gift | sc | guard | enter | online | title_change",
  "ts_elapsed": 1234.567,          // 相对秒（毫秒精度，单调）
  "ts_wall": 1765600000123,        // 墙钟毫秒
  "ts_recv": 1765600000150,        // 本地接收毫秒
  "uid": "12345", "uname": "某某",
  "text": "原始文本", "color": "#FFFFFF", "mode": 1,
  "medal": { "name": "粉丝牌", "level": 12 },
  "gift": { "id": 1, "name": "火箭", "count": 1, "price": 500, "price_unit": "diamond" },
  "raw": { "…平台原始报文" }
}
```

- `raw` 默认保留（save_raw 配置可关）：算法可迭代，原始数据在即可重算
- 虎牙时间窗去重对三条流统一生效——去重是真实性修复而非信息损失，口径一致

### 2.3 stats.json（旁挂统计，录制中每 60s 刷新，下播落全量）

四条 10 秒桶时间线：`danma_timeline`、`gift_timeline`（金额加权）、`online_timeline`、`enter_timeline`（虎牙=贵族进场，B站=全员进场）；另有 `sc_list`/`guard_list` 全量、`title_changes`、`summary`（弹幕数/礼物金额/去重互动用户/峰值在线）。

## 3. 事件模型（统一，跨平台）

```ts
interface DanmakuEvent {
  type: "chat" | "gift" | "sc" | "guard" | "enter" | "online" | "title_change";
  uid: string; uname: string;
  ts: { elapsed: number; wall: number; recv: number };
  chat?: { text: string; color: string; mode: 1 | 4 | 5 };
  gift?: { id: string; name: string; count: number; price: number; priceUnit: string };
  sc?: { amount: number };
  guard?: { level: number };
  enter?: { noble: boolean; title?: string };
  online?: { count: number };
  raw?: Record<string, unknown>;
}
```

## 3.1 Platform 接口（协议插件）

```ts
interface Platform {
  id: string;                                    // "huya" | "bilibili" | ...
  createRecorder(roomId: string, ctx: PlatformContext): PlatformRecorder;
}
interface PlatformRecorder extends AsyncDisposable {
  on(event: "event", cb: (e: DanmakuEvent) => void): this;
  on(event: "connect" | "disconnect", cb: () => void): this;
  start(): Promise<void>; stop(): Promise<void>;
  health(): { connected: boolean; lastMsgAt: number | null };
}
interface PlatformContext {            // 引擎注入
  liveStatusProbe(): Promise<LiveStatus>;   // 开播检测（协议自带，与注册共用请求）
  config: RoomRuntimeConfig;
  log: Logger;
}
```

## 4. 虎牙协议实现（P1）

### 4.1 连接建立（一次页面请求提取全部注册参数与开播状态）

拉 `https://m.huya.com/{roomId}`（移动 UA）→ 页面内 `window.HNF_GLOBAL_INIT` JSON 一次提取：

- 注册三元组：`roomInfo.tCacheInfo.lUid` / `roomInfo.tLiveInfo.vStreamInfo…lChannelId`/`lSubChannelId`（兜底正则 `"lSubChannelId"\s*:\s*([^,]*)` 等，页面结构改版的第一道防线是 JSON 提取、正则兜底）
- 开播状态：`roomInfo.tCacheInfo.eLiveStatus === 2`（直播中）；兜底 `mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=` 的 `liveStatus === "ON"`
- 主播名/标题：`tProfileInfo.sNick` / `tLiveInfo.sRoomName`（写入 metadata）
- WS 端点：`wss://cdnws.api.huya.com`（决策：加密端点）

提取失败即"页面改版"信号 → 报错进入重试，同时触发告警。

### 4.2 TARS/JCE 库

直接 vendor biliLive-tools `huya-danmu` 的 `lib.js`（Taf/TafMx/HUYA 完整结构体，MIT，头注释注明来源与修改）。该库在 `TafMx.UriMapping` 已含 URI → 结构体映射表。

### 4.3 消息矩阵（URI → 事件）

| URI | 结构体 | 事件 |
|---|---|---|
| 1400 | ERoomCmdMessageNotice | chat（含 `tBulletFormat.iFontColor` 彩色，`intToHexColor`） |
| 6501 | SendItemSubBroadcastPacket | gift（校验 `lPresenterUid === 注册 lUid`；礼物名/价格查 `GetPropsList` 映射，60min 刷新） |
| 8006 | AttendeeCountNotice | online（iAttendeeCount） |
| 1002/1005 | NobleEnterNotice | enter（贵族进场） |
| getPropsList（Wup 响应） | GetPropsListRsp | 礼物映射缓存（不落盘，不入事件流） |

### 4.4 消息解析与 TARS 读取细节

- 心跳：动态构造 `UserHeartBeatReq`（Wup → onlineui/OnUserHeartBeat），60s 间隔
- WS 命令帧解析：`WebSocketCommand.readFrom` → `EWSCmdS2C_MsgPushReq` → `WSPushMessage` → `UriMapping[msg.iUri]` 结构体 → emit 事件
- 去重：chat 事件 `md5(uid+content)` 时间窗（huya-danmu 的 List 实现，默认窗口 5s）
- 重连：关闭底层自动重连，自管重连；`connectionGeneration` 代数防僵尸（旧连接的 message 事件在换代后直接丢弃）

## 5. 存储层

### 5.1 文件布局与命名

```
{storage.root}/{platform}/{roomId}/{yyyyMMdd_HHmmss}{房间号}.xml | .jsonl | .stats.json
```

- 时间戳 = 场次开始（本地时区）；同秒重启碰撞加序号后缀
- 恢复扫描：启动时遍历目录，XML 缺 `</i>` → 补闭合 + metadata 标 `recovered=true`；孤儿 stats.json → 补 summary 落盘

### 5.2 XmlWriter（10s 批量追加 + 回滚 + 持久失败保护）

- 文件头（`<?xml … ?><i>` + XSLT）一次性写入；每 10s 批量 append 事件行；下播/停止时 flush + `</i>`
- 写失败：本批回滚到队列头重试；**连续 3 轮（每轮间隔 30s）失败 → 停录该房间 + 告警**；pending 队列水位 >10MB → 丢最旧 + 告警
- 空 XML（零事件）→ 删除文件；短场次（<5min 且 <50 条）→ 移入 `_trash/`（7 天后清理）
- XML 转义：`& < > " '`；控制字符 `0x00-0x1F`（保留 `\t\n\r`）剔除

### 5.3 JsonlWriter 与 StatsCollector

- JsonlWriter：每 10s 批量 append（与 XML 同批），raw 序列化进每行
- StatsCollector：内存累计 10s 桶 → 每 60s 全量序列化覆盖写 stats.json（原子写：tmp + rename）——最坏丢 60s 统计，事件本体在 JSONL
- rolling（定时滚动，可选）：保留时间轴原点——只换文件，elapsed 继续累计，新文件 metadata 记 `parent` 链

## 6. 引擎层（场次状态机 + 房间循环）

```
每个 [[rooms]] 一条独立异步循环（故障隔离）：
while enabled:
  probe = await platform.liveStatusProbe()     // 60s 一次
  if 开播确认(连续 2 次检测为直播中):
    session = new Session(xml/jsonl/stats)
    recorder = platform.createRecorder()
    await recorder.start()
    await race( recorder消息流, 下播检测(下播确认 90s), stopCmd, 滚动计时 )
    await session.finish()                     // flush + 收尾 + 短场次回收判定
  else: await sleep(60s)
```

- **开播确认**：连续 2 次（120s）检测直播中才建文件（防"开播 5 秒即下播"垃圾场次）
- **下播确认**：检测到下播延迟 90s 再收尾（防网络闪断假下播）；期间 WS 已断则由重连机制等待，收尾前若重新开播且 WS 恢复，取消收尾继续录
- 全局：SIGTERM/SIGINT → 所有房间 stop → flush → exit（Docker stop 10s 预算内）；lockfile（数据目录，写 PID）多实例互斥；磁盘水位 85% 告警 / 95% 停新场次（已录场次收尾保完成）
- 磁盘保留：`retention_days`（默认 0 永久）启动清理 + `dc clean --before 30d` 手动

## 6.1 优雅停机与运行时状态

- CLI 无 server 模式：写 `run/heartbeat.json`（PID、各房间最后消息时间戳，每 30s 刷新）
- 停机序列：`停止收消息 → flush 全部 writer → 收尾 XML → 移除 lockfile`；超时强杀最多丢 10s 消息

## 7. 测试与工程约定

- **协议 fixture**：单测直接 vendor 库解码预录的真实二进制帧（hex 字符串 fixture），URI 分发/彩色弹幕/礼物映射/去重逻辑全链路验证；页面 fixture（`test_data_20210626.html` 已在库中）验证提取器
- 单测覆盖：XmlWriter 批量/回滚/崩溃恢复（truncate 模拟）、状态机防抖（假开播/假下播）、去重时间窗、StatsCollector 桶对齐
- 约定：文件路径 `path.join`、写文件显式 `utf8`、JSONL `\n` 结尾、时区本地命名+epoch 内部、pino 日志按天滚动 + 房间前缀
- CI 最小集：`tsc --noEmit` + vitest

## 8. P1 模块清单（实现顺序）

1. `src/protocols/huya/vendor/lib.js` — TARS 库 vendored（不改语义）
2. `src/core/events.ts` — DanmakuEvent 模型 + 类型
3. `src/protocols/huya/extract.ts` — 页面提取（JSON 优先、正则兜底、开播状态一次拿全）
4. `src/protocols/huya/danmu.ts` — WS 客户端（注册/心跳/消息分发/去重/代数防僵尸，从 huya-danmu index.js 改造）
5. `src/protocols/huya/index.ts` — Platform 适配器（事件归一）
6. `src/storage/xml.ts` / `jsonl.ts` / `stats.ts` / `naming.ts` / `recover.ts`
7. `src/core/session.ts` — 场次状态机（防抖、收尾、短场次回收）
8. `src/core/roomLoop.ts` — 房间循环 + 故障隔离
9. `src/core/guard.ts` — 磁盘水位/lockfile/优雅停机/heartbeat
10. `src/cli/main.ts` — commander 入口（record 主命令 + status/clean）
11. `test/` — fixture + 单测
12. `config.example.toml` + README

## 9. 配置（config.toml）

```toml
[storage]
root = "./danmaku"
format = "xml+jsonl"
save_raw = true
save_detail = true
server_timestamp = false        # 虎牙无平台时间戳，恒为本地
segment_minutes = 0
retention_days = 0
disk_warn_pct = 85
disk_stop_pct = 95

[rooms_default]                 # 可被每个房间覆盖
open_confirm_polls = 2          # 开播确认次数
close_confirm_sec = 90          # 下播确认延迟
short_session_min = 5           # 短场次回收阈值（分钟）
short_session_msgs = 50         # 短场次回收阈值（条数）
trash_retain_days = 7
flush_interval_ms = 10000       # XML/JSONL 批量写间隔
stats_interval_ms = 60000       # stats.json 刷新间隔

[[rooms]]
platform = "huya"
room_id = "11342412"
enabled = true

[[rooms]]
platform = "huya"
room_id = "kpl"                 # 字母别名同样支持
enabled = true
```

## 10. 决策记录（36 条，含来源）

完整清单见历史档案 `danmaku-catcher-方案.md` 第四章（决策 #1~#36，每条注明 biliup / biliLive-tools / 新增来源与理由）。本定稿执行其中全部决策；关键修正：#10 写入失败回滚须配持久失败保护（磁盘写满 → 停录告警，防 OOM）。

## 11. 路线图

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P1（本次动工）** | 虎牙录制 MVP（本文档全部） | §1 验收标准 |
| P2 | B站协议（WBI 签名/降级链/风控哨兵）+ Hono server + 房间 API + 监控室/弹幕墙 + cookie 过期告警 | B站接入过协议自检；9 房间监控不影响录制 |
| P3 | 回放器（JSONL 增量 + 轨道渲染 + 高能热度进度条）+ 抖音/斗鱼 | 10w+ 弹幕流畅回放 |
| P4 | ASS 导出（外部 DanmakuFactory）+ danmaku-highlights 集成（CLI 调用） | 一条命令生成高能报告 |

## 12. 风险与对策（速记）

- 虎牙页面改版 → JSON 提取优先+正则兜底+提取失败告警+协议 fixture 先行
- 磁盘写满 → 持久失败停录 + 水位守卫 + retention
- 多实例误启 → lockfile 互斥
- 假开播/假下播 → 双向防抖
- ws@4 老版本 → vendor 时同步升 ws@8 语义（`to-arraybuffer` 在 ws@8 下可直接用 Buffer，测试验证）
- B站未来风控 → P2 起风控哨兵 + 协议自检（历史档案决策 #27/#28）

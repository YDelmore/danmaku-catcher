# DanmakuPulse 重构落地方案（逐文件清单 + API 契约）

> 目标：按 Stitch 原型（`F:/project-ai/stitch_livedanmaku_highlight_analyzer/`）重构前端。
> 已定范围：不做视频录制、只做虎牙（架构预留多平台）、不做高能识别算法、只本地运行。
> 已定技术选型：**零变更**。Node + TS + 原生 http + better-sqlite3 + ws + vitest + tsc；前端原生 HTML/CSS/JS + Canvas；无框架、无构建工具、无 Tailwind CDN、无新数据库。
> 本文基于已核实的代码调研（非推测），不改任何代码。

---

## 一、已核实事实（方案依据）

| 核实项 | 结论 |
|---|---|
| 静态托管 | `server.ts` 的 `serveStatic` 支持任意子路径 + `MIME` 已含 `.js/.css`，新 `app/` 目录零改动可跑 |
| 弹幕密度数据 | `apiOverview` 已返回 `danma_timeline`（10 秒桶），前端 ×6 即条/分 → **不需要 `/api/density`** |
| 房间管理 API | `/api/manage/rooms` 全系列（增删改查/暂停/恢复/备注）已完备 → 直接复用 |
| 历史/场次/统计 | `/api/history`、`/api/sessions/:p/:r/:base` 已返回 summary + timelines → 直接复用 |
| SQLite | `registry.ts` 已用 better-sqlite3（WAL）→ 无需新增数据库 |
| URL 解析 | 现有只接受裸房间号（正则 `^[a-zA-Z0-9_-]{1,32}$`），**无 URL 解析** → 唯一需新增的后端能力 |
| Canvas 弹幕引擎 | `player.html` 内联的 `getGlyph/allocLane/spawn/render/tick` 已工业级（上一轮改造）→ 抽模块平移，逻辑不改 |

---

## 二、后端改造（仅 1 处新增）

### 2.1 新增 `GET /api/parse-url`

**用途**：原型"快速添加直播间（自动识别平台）"——输入链接或房间号，返回结构化房间信息供前端预填。

**请求**：
```
GET /api/parse-url?input=<url或房间号>
```
- `input`：虎牙直播链接（如 `https://www.huya.com/518518`、`https://m.huya.com/518518`）或裸房间号（`518518`）

**响应 200**：
```json
{
  "platform": "huya",
  "roomId": "518518",
  "ownerName": "Letme严君泽",
  "living": true,
  "roomTitle": "...",
  "liveStartTime": 1797321240
}
```

**响应 400**（无法识别）：
```json
{ "error": "无法识别的直播间链接或房间号" }
```

**实现要点**（约 30-40 行）：
1. URL 解析：正则提取 `huya.com/(\d+)`，无匹配则把 input 当裸房间号（须过 `^[a-zA-Z0-9_-]{1,32}$`）
2. 复用现成的 `fetchRoomExtract(roomId)`（`src/protocols/huya/extract.ts`）拿三元组 + 开播状态 + 主播名
3. 主播名/开播状态取自 extract 的 `ownerName`/`living`（已有，无需新探测逻辑）
4. 失败兜底：extract 抛 `HuyaPageChangedError` 时返回 400 + 明确错误
5. 在 `server.ts` 的路由分发处（`path === "/api/overview"` 那串 if 链）加一行

**明确不做**：`/api/density`（数据已在 overview 里，前端换算即可，加它纯属重复）

### 2.2 零改动项（确认一遍，避免误动）

- 静态服务：新文件放 `public/app/` 即可，`/` 命中 `app/index.html`
- 旧页面归档：把 `index.html`/`player.html` 移到 `public/legacy/`，SPA 兜底自动指向新 `app/index.html`
- 所有 `/api/manage/*`、`/api/history`、`/api/sessions/*`、`/api/overview`、`/api/disk` 原样复用

---

## 三、前端改造（新建 app/，逐文件清单）

```
src/web/public/
├── app/                        【新建】
│   ├── index.html              监控台主壳（顶栏 + 三视图容器）
│   ├── tokens.css              设计系统变量（从 design_system.md 翻译）
│   ├── app.css                 布局 + 组件样式
│   ├── app.js                  路由 + 全局状态 + API 封装
│   ├── engine.js               弹幕渲染引擎（从 player.html 抽出，逻辑不改）
│   └── views/
│       ├── monitor.js          监控与录制管理台（原型 _1）
│       ├── add-room.js         新增直播间弹窗（原型 _2）
│       ├── history.js          历史场次与回放列表（原型 _3）
│       └── player.js           弹幕播放器与高能回放（原型 _4）
├── legacy/                     【移动】旧页面归档
│   ├── index.html
│   └── player.html
└── (旧文件移走后根目录清空)
```

### 3.1 `tokens.css`（新建）
- 把 `danmakupulse_design_system.md` 的 yaml token 翻译为 CSS 变量：颜色（light 为主，dark 结构保留但不调校）、字体（正文用系统字体栈 + 等宽数字用 `ui-monospace` 兜底，不依赖 Google Fonts）、间距（4px 基准）、圆角（6/8/10px）、动效（100ms 状态切换 / 220ms 面板进出）
- 关键色：Primary `#0051AE`/`#0969DA`，Accent `#006E2B`，背景 `#F7F9FF`，边框 `#C2C6D6`（1.5px）

### 3.2 `app.css`（新建）
- 顶栏导航壳（品牌 + 三导航项 + 引擎状态 + 新增直播间按钮）
- 12 列流式工作区，`max-width: 1440px`，24px 页边距
- 监控台 7/5 分栏（左：录制表 | 右：实时弹幕流 + 密度图）
- 组件：badge / button / card / input / table / modal / toast（对齐 design_system 的 Components 清单）
- 无阴影无模糊，靠 1.5px 边框 + 色阶建立层次

### 3.3 `app.js`（新建）
- hash 路由：`#/monitor`（默认）、`#/history`、`#/player/:p/:r/:base`
- 全局状态 S：overview、当前路由、弹窗开关
- `api(path, opts)` 封装（沿用旧页面的 fetch + error 处理）
- Toast / 确认对话框（沿用旧页面逻辑）

### 3.4 `views/monitor.js`（原型 _1）
- 顶部：快速添加条（输入框 + 示例填充 + 开始监控）→ 调 `/api/parse-url` 预填 → 确认后调 `/api/manage/rooms` POST
- 三个概览指标：正在录制房间数、今日捕获弹幕、自动标记高能片段（注：高能项用密度峰值占位，非识别算法）
- 筛选 tab：全部/正在录制/已暂停/未开播 + 全部暂停/全部恢复
- 房间表：直播间/主播、录制状态、弹幕密度（×6 换算）、操作（弹幕播放器）
- 右侧：近 30 分钟弹幕密度与峰值（从 `danma_timeline` 画）、实时弹幕捕获流、高能片段列表（占位）

### 3.5 `views/add-room.js`（原型 _2）
- 弹窗表单：链接/房间号（调 parse-url 实时预填）、识别结果预览、备注、录制策略（仅弹幕/同步视频——后者本期置灰）、开播自动录制、断流重连、高能阈值（UI 保留，算法不做）
- 提交调 `/api/manage/rooms` POST

### 3.6 `views/history.js`（原型 _3）
- 搜索 + 平台筛选 + 排序（录制时间/高能片段数/弹幕量）
- 两个汇总指标：累计高能片段、本地归档大小
- 场次卡片列表：标题/日期、时长/弹幕量、高能片段数、全场密度热力时间轴、热词分布、片段时间点（点击直达）
- 数据源：`/api/history` + 每场 `/api/sessions/...?fields=stats`

### 3.7 `views/player.js`（原型 _4）
- 顶栏：返回、场次信息、播放模式切换（视频+弹幕同屏 / 纯弹幕时间轴——视频位用"拖入本地视频"占位）
- 主舞台：`engine.js` 的 canvas + 弹幕设置浮层
- 密度热力进度条（点击峰值跳转）+ 阈值线 + 上一/下一高能按钮（基于密度峰值，非识别结果）
- 侧栏：高能片段列表 + 热词 + 同屏弹幕流
- **引擎逻辑零改动**：`engine.js` 从 player.html 原样抽出 export

### 3.8 `engine.js`（从 player.html 抽出）
- 抽出 `getGlyph / obtainItem / releaseItem / speedFor / allocLane / allocFixedSlot / spawn / render` 为模块
- `tick` 需要改造成由 `views/player.js` 的 rAF 驱动（传入当前时间 `S.t`）
- 保证 seek/倍速/三类弹幕分流/对象池/位图缓存全部保留

---

## 四、实施顺序（每阶段可独立验收）

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| 1 | `tokens.css` + `app.css` 骨架 + `app.js` 路由 | 顶栏 + 空视图能切换，视觉对齐原型 |
| 2 | `/api/parse-url` + `views/add-room.js` | 输入虎牙链接能预填主播名/开播状态，添加房间成功 |
| 3 | `views/monitor.js` + `views/history.js` | 房间表/历史列表数据真实，密度图正确换算 |
| 4 | `engine.js` 抽出 + `views/player.js` | 弹幕三类分流/seek/倍速全部正常，热力进度条可跳转 |

**保险措施**：旧页面移到 `legacy/` 而非删除，全程可在 `http://127.0.0.1:{port}/legacy/index.html` 对照；任一阶段出问题可回退。

---

## 五、风险与规避

1. **字体**：原型用 Afacad Flux / Instrument Sans / Source Code Pro（Google Fonts）。国内加载不稳 → 正文系统字体栈，等宽数字用 `ui-monospace`，视觉略差但可靠。
2. **"高能片段"语义**：原型满是高能 UI，但本期不做识别。所有"高能"展示必须是**密度峰值**的真实数据或明确标注占位，**不要让 UI 撒谎**（按钮可先禁用）。
3. **多平台预留**：`platform` 字段已在数据模型里，UI 按多平台设计（平台 chip、筛选），但 parse-url 本期只实现虎牙，其它平台输入返回 400 明确提示。
4. **无回归风险**：后端只加一个只读 API，录制引擎/协议层/存储层全部不动。

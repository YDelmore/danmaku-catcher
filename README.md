# danmaku-catcher

独立直播弹幕录制器：只录弹幕，不录像。虎牙首发。

## 快速开始

```bash
npm install
cp config.example.toml config.toml
# 编辑 config.toml，填入要录制的房间
npm run dev -- record            # 开发模式
npm run build && npm start       # 生产模式
```

## 产物（每场直播一组文件）

| 文件 | 内容 | 用途 |
|---|---|---|
| `{roomId}/{时间戳}.xml` | 录播姬兼容弹幕 XML（内嵌 XSLT，浏览器可直接打开） | 弹幕工具生态、danmaku-highlights 高能分析 |
| `{roomId}/{时间戳}.jsonl` | 完整事件流（含平台原始报文 raw） | 程序化分析、回放 |
| `{roomId}/{时间戳}.stats.json` | 10 秒桶统计时间线（弹幕/礼物/进场/在线） | 高能点定位 |

## 命令

```
danmaku-catcher record        # 主守护进程：按 config.toml 录制
danmaku-catcher clean --before 30d   # 清理 30 天前的场次
danmaku-catcher status        # 读取 run/heartbeat.json 显示运行状态
```

## 设计文档

完整设计（数据规格、协议、引擎、运维、路线图）见 `docs/design.md`。

## 致谢

- [biliLive-tools](https://github.com/renmu123/biliLive-tools)（huya-danmu 包，MIT）——虎牙协议与 TARS 库来源
- [biliup](https://github.com/biliup/biliup)——协议层与引擎层设计参考
- [BacooTang/huya-danmu](https://github.com/BacooTang/huya-danmu)（MIT）——虎牙弹幕库源头

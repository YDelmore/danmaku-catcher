/**
 * 协议 fixture 回放测试（决策 #35）：
 * 用 scripts/gen-fixture.mjs 生成的真实 TARS 二进制帧（结构体与线上同构），
 * 验证 HuyaDanmuClient 的消息解析路径（不连网，纯解码）。
 * 页面改版/协议变化时：先更新 fixture，再改解析代码——"改完立刻知道对不对"。
 */

import { describe, it, expect } from "vitest";
import { Taf, TafMx, HUYA } from "../src/protocols/huya/vendor/lib.js";

// scripts/gen-fixture.mjs 生成（ERoomCmdMessageNotice → WSPushMessage(1400) → WebSocketCommand）
const CHAT_FRAME_HEX =
  "00071d0000590c1105782d0000500a020001e2401c260ce6b58be8af95e794a8e688b73c0b1c2c3618e8bf99e698afe4b880e69da1e6b58be8af95e5bcb9e5b9954c5a00ff10042c0b6a0200ff000010042c30014c0b7c890c990ca90cbc3c";

function intToHexColor(int: number): string {
  return `#${int.toString(16).padStart(6, "0")}`;
}

describe("huya TARS fixture 回放", () => {
  it("1400 弹幕帧：WebSocketCommand → WSPushMessage → MessageNotice 全链路解码", () => {
    const nodeBuf = Buffer.from(CHAT_FRAME_HEX, "hex");
    const stream = new Taf.JceInputStream(
      nodeBuf.buffer.slice(nodeBuf.byteOffset, nodeBuf.byteOffset + nodeBuf.byteLength),
    );
    const cmd = new HUYA.WebSocketCommand();
    cmd.readFrom(stream);

    // 外层命令帧
    expect(cmd.iCmdType).toBe(HUYA.EWebSocketCommandType.EWSCmdS2C_MsgPushReq);

    // 中层推送消息
    const pushStream = new Taf.JceInputStream(cmd.vData.buffer);
    const push = new HUYA.WSPushMessage();
    push.readFrom(pushStream);
    expect(push.iUri).toBe(1400);

    // 内层弹幕结构体（UriMapping 分发与线上一致）
    expect(TafMx.UriMapping[1400]).toBeDefined();
    const chatStream = new Taf.JceInputStream(push.sMsg.buffer);
    const chat = new (TafMx.UriMapping[1400] as any)();
    chat.readFrom(chatStream);

    expect(chat.sContent).toBe("这是一条测试弹幕");
    expect(chat.tUserInfo.sNickName).toBe("测试用户");
    expect(chat.tUserInfo.lUid).toBe(123456);
    expect(chat.tBulletFormat.iFontColor).toBe(16711680);
    // 彩色弹幕转换（intToHexColor，huya-danmu 同款）
    expect(intToHexColor(chat.tBulletFormat.iFontColor)).toBe("#ff0000");
  });

  it("UriMapping 覆盖本方案监听的全部 URI", () => {
    for (const uri of [1400, 6501, 8006, 1002, 1005]) {
      expect(TafMx.UriMapping[uri]).toBeDefined();
    }
  });

  it("结构体字段与解析假设一致（防 lib.js 升级漂移）", () => {
    // MessageNotice 关键字段存在性
    const chat = new HUYA.MessageNotice();
    expect(chat).toHaveProperty("tUserInfo");
    expect(chat).toHaveProperty("sContent");
    expect(chat).toHaveProperty("tBulletFormat");
    // 心跳结构体
    const hb = new HUYA.UserHeartBeatReq();
    expect(hb).toHaveProperty("lTid");
    expect(hb).toHaveProperty("lSid");
    expect(hb).toHaveProperty("lPid");
    // 注册结构体
    const reg = new HUYA.WSUserInfo();
    expect(reg).toHaveProperty("lUid");
    expect(reg).toHaveProperty("lTid");
    expect(reg).toHaveProperty("lSid");
  });
});

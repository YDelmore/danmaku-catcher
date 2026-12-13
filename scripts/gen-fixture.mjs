// 用 vendor 库生成一个真实的 WSPushMessage(1400 弹幕) 二进制帧作为 fixture
import { Taf, TafMx, HUYA } from "../src/protocols/huya/vendor/lib.js";

// 1. 构造 ERoomCmdMessageNotice（1400 弹幕）
const chat = new HUYA.MessageNotice();
chat.tUserInfo.lUid = 123456;
chat.tUserInfo.sNickName = "测试用户";
chat.sContent = "这是一条测试弹幕";
chat.tBulletFormat.iFontColor = 16711680; // #FF0000

// 2. 包进 WSPushMessage
const inner = new Taf.JceOutputStream();
chat.writeTo(inner);
const push = new HUYA.WSPushMessage();
push.iUri = 1400;
push.sMsg = inner.getBinBuffer();

// 3. 包进 WebSocketCommand (S2C MsgPushReq)
const pushStream = new Taf.JceOutputStream();
push.writeTo(pushStream);
const cmd = new HUYA.WebSocketCommand();
cmd.iCmdType = HUYA.EWebSocketCommandType.EWSCmdS2C_MsgPushReq;
cmd.vData = pushStream.getBinBuffer();

const out = new Taf.JceOutputStream();
cmd.writeTo(out);
const buf = out.getBuffer();
const nodeBuf = Buffer.from(buf);
console.log("HEX:" + nodeBuf.toString("hex"));

// 4. 验证解码
const inStream = new Taf.JceInputStream(nodeBuf.buffer.slice(nodeBuf.byteOffset, nodeBuf.byteOffset + nodeBuf.byteLength));
const cmd2 = new HUYA.WebSocketCommand();
cmd2.readFrom(inStream);
console.error("verify cmdType:", cmd2.iCmdType);
const pushStream2 = new Taf.JceInputStream(cmd2.vData.buffer);
const push2 = new HUYA.WSPushMessage();
push2.readFrom(pushStream2);
console.error("verify uri:", push2.iUri);
const chatStream = new Taf.JceInputStream(push2.sMsg.buffer);
const chat2 = new TafMx.UriMapping[push2.iUri]();
chat2.readFrom(chatStream);
console.error("verify content:", chat2.sContent, "nick:", chat2.tUserInfo.sNickName, "uid:", chat2.tUserInfo.lUid, "color:", chat2.tBulletFormat.iFontColor);

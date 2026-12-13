import { fetchRoomExtract } from "../dist/protocols/huya/extract.js";
const ext = await fetchRoomExtract(process.argv[2]);
console.log(JSON.stringify({
  uid: ext.yyuid,
  living: ext.living,
  owner: ext.ownerName,
  title: ext.roomTitle,
  liveStartTime: ext.liveStartTime ? new Date(ext.liveStartTime * 1000).toLocaleString("zh-CN") : null,
}, null, 2));

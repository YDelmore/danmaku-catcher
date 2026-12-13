// 从虎牙首页找当前弹幕活跃的房间（热门列表）
const res = await fetch("https://m.huya.com/", { headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 5.1.1) Mobile Safari/537.36" } });
const html = await res.text();
// 提取房间号列表（移动首页的热门房间链接）
const rooms = [...html.matchAll(/href="\/([\w]+)"/g)].map((m) => m[1]).filter((r) => r.length > 0 && !["cache", "g", "my", "search", "class", "games"].includes(r));
const uniq = [...new Set(rooms)];
console.log("candidates:", uniq.slice(0, 20).join(","));

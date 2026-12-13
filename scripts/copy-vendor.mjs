// 构建后复制 vendor JS 与 web 静态资源（tsc 只编译 TS，不复制 .js/.html 资产）
import { cpSync, mkdirSync, rmSync } from "node:fs";

mkdirSync("dist/protocols/huya/vendor", { recursive: true });
cpSync("src/protocols/huya/vendor/lib.js", "dist/protocols/huya/vendor/lib.js");
cpSync("src/protocols/huya/vendor/utils.js", "dist/protocols/huya/vendor/utils.js");

rmSync("dist/web/public", { recursive: true, force: true });
mkdirSync("dist/web/public", { recursive: true });
cpSync("src/web/public", "dist/web/public", { recursive: true });
console.log("vendor js + web public copied to dist");

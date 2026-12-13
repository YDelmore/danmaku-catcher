/**
 * 单测：页面提取器（fixture = 2021 真实页面快照，含注册三元组/开播状态/主播名/标题）。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractFromHtml, HuyaPageChangedError } from "../src/protocols/huya/extract.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "huya_page_20210626.html");

describe("huya page extractor", () => {
  it("从真实页面 fixture 提取注册三元组与开播状态", () => {
    const html = readFileSync(FIXTURE, "utf8");
    const r = extractFromHtml(html);
    expect(r.yyuid).toBe(2227875499);
    // vStreamInfo.value[0]: AL 线路 lChannelId/lSubChannelId 都是 2227875499
    expect(r.topsid).toBeGreaterThan(0);
    expect(r.subsid).toBeGreaterThan(0);
    expect(r.living).toBe(true); // eLiveStatus=2
    expect(r.ownerName).toBe("DK-不求人");
    expect(r.roomTitle).toBe("王牌二星下饭1V4");
    expect(r.liveStartTime).toBe(1624702325);
  });

  it("JSON 路径与正则兜底提取结果一致", () => {
    const html = readFileSync(FIXTURE, "utf8");
    const viaJson = extractFromHtml(html);
    // 构造 JSON 不可用场景：破坏 HNF_GLOBAL_INIT 标记，强制走正则兜底
    const broken = html.replace("window.HNF_GLOBAL_INIT", "window.X");
    const viaRegex = extractFromHtml(broken);
    expect(viaRegex.yyuid).toBe(viaJson.yyuid);
    expect(viaRegex.living).toBe(viaJson.living);
    expect(viaRegex.ownerName).toBe(viaJson.ownerName);
  });

  it("页面改版（三元组缺失）抛 HuyaPageChangedError", () => {
    expect(() => extractFromHtml("<html>nothing here</html>")).toThrow(HuyaPageChangedError);
  });
});

// 工业级 Canvas 弹幕引擎（从 player.html 平移，逻辑不改）
// 纯渲染模块：不做数据加载、不做播放状态机、不管 UI。由 views/player.js 用 rAF 驱动 render(t)。
// 保留：对象池、文字位图缓存(LRU)、滚动防追尾轨道分配、顶/底固定槽、三类分流、长弹幕等速。

const GLYPH_MAX = 600;
const FIXED_DUR = 4;
const dpr = () => Math.min(window.devicePixelRatio || 1, 2);

const DEFAULT_CFG = {
  area: 'half', font: 19, opacity: 0.85, dmSpeed: 9,
  showGift: true, bold: true, stroke: true, fixed: true, fastLong: false,
};

export function createDanmakuEngine(canvas, config = {}) {
  const cv = canvas;
  const ctx = cv.getContext('2d');
  const cfg = { ...DEFAULT_CFG, ...config };

  // 渲染态（与播放时钟解耦，只依赖传入的 t）
  const active = [];
  const lanes = [];
  const topLanes = [];
  const bottomLanes = [];
  const pool = [];
  const glyphs = new Map();
  let glyphTick = 0;

  const lineHeight = () => cfg.font * 1.4;
  const areaHeight = () => (cv.height / dpr()) * (cfg.area === 'half' ? 0.5 : cfg.area === 'quarter' ? 0.25 : 1);

  function getGlyph(text, color, fontPx, weight, stroke) {
    const k = dpr();
    const key = `${stroke ? 1 : 0}|${weight}|${fontPx}|${color}|${text}`;
    const hit = glyphs.get(key);
    if (hit) { hit.at = ++glyphTick; return hit; }

    const off = document.createElement('canvas');
    const octx = off.getContext('2d');
    const fontStr = `${weight} ${fontPx}px "Microsoft YaHei", "PingFang SC", sans-serif`;
    octx.font = fontStr;
    const textW = Math.ceil(octx.measureText(text).width);
    const pad = stroke ? 4 : 2;
    const cssW = textW + pad * 2;
    const cssH = Math.ceil(fontPx * 1.5);
    off.width = Math.max(1, Math.round(cssW * k));
    off.height = Math.max(1, Math.round(cssH * k));
    octx.setTransform(k, 0, 0, k, 0, 0);
    octx.font = fontStr;
    octx.textBaseline = 'middle';
    if (stroke) {
      octx.lineJoin = 'round'; octx.miterLimit = 2; octx.lineWidth = 3;
      octx.strokeStyle = 'rgba(0,0,0,.92)';
      octx.strokeText(text, pad, cssH / 2);
    }
    octx.fillStyle = color;
    octx.fillText(text, pad, cssH / 2);

    const g = { canvas: off, w: textW, cssW, cssH, pad, at: ++glyphTick };
    glyphs.set(key, g);
    if (glyphs.size > GLYPH_MAX) {
      let oldestKey = null, oldestAt = Infinity;
      for (const [kk, vv] of glyphs) if (vv.at < oldestAt) { oldestAt = vv.at; oldestKey = kk; }
      if (oldestKey !== null) glyphs.delete(oldestKey);
    }
    return g;
  }

  const obtainItem = () => pool.pop() ?? {};
  function releaseItem(it) {
    it.g = null; it.text = null;
    if (pool.length < 400) pool.push(it);
  }

  function speedFor(textW, stageW, durS) {
    const base = (stageW + 20 + textW) / durS;
    if (!cfg.fastLong) return { dur: durS, px: base };
    const refW = cfg.font * 22;
    const px = (stageW + 20 + refW) / durS;
    return { dur: (stageW + 20 + textW) / px, px };
  }

  function allocLane(textW, dur, stageW, t) {
    const lh = lineHeight();
    const maxLanes = Math.max(1, Math.floor((areaHeight() - 16) / lh));
    const newSpeed = (stageW + textW + 20) / dur;
    for (let i = 0; i < maxLanes; i++) {
      const prev = lanes[i];
      if (!prev || t - prev.bornT >= prev.dur) return { idx: i, y: 12 + i * lh + lh / 2 };
      const prevAge = t - prev.bornT;
      const prevSpeed = prev.px;
      const prevRight = (stageW + 10) - prevAge * prevSpeed + prev.g.w;
      if (prevRight > stageW - 28) continue;
      const newTravel = newSpeed * (prev.dur - prevAge);
      if (newTravel <= stageW + 10) return { idx: i, y: 12 + i * lh + lh / 2 };
    }
    return null;
  }

  function allocFixedSlot(which, t) {
    const arr = which === 'top' ? topLanes : bottomLanes;
    const lh = lineHeight();
    const maxSlots = Math.max(1, Math.min(6, Math.floor((areaHeight() - 16) / lh)));
    for (let i = 0; i < maxSlots; i++) if (!arr[i] || arr[i].until <= t) return i;
    return -1;
  }

  function spawn(ev, t) {
    const stageW = cv.width / dpr();
    const font = cfg.font;
    const isGift = ev.type === 'gift';
    const isEnter = ev.type === 'enter';
    const text = isGift
      ? `${ev.uname || '匿名'} 送出 ${ev.gift?.name ?? '礼物'} ×${ev.gift?.count ?? 1}`
      : isEnter
        ? `欢迎 ${ev.uname || '匿名'}${ev.enter?.title ? '（' + ev.enter.title + '）' : ev.enter?.noble ? '（贵族）' : ''} 进入直播间`
        : (ev.text ?? '');
    if (!text) return;

    const weight = cfg.bold ? 700 : 400;
    const fs = isGift ? font + 2 : font;
    const rawC = ev.color && /^#[0-9a-fA-F]{6}$/.test(ev.color) ? ev.color.toLowerCase() : null;
    const color = isGift ? '#ffd54a' : isEnter ? '#c4b5fd' : (rawC && rawC !== '#ffffff' ? rawC : '#ffffff');
    const g = getGlyph(text, color, fs, weight, cfg.stroke);

    const mode = isGift || isEnter ? 1 : (ev.mode ?? 1);
    if (cfg.fixed && (mode === 4 || mode === 5)) {
      const which = mode === 5 ? 'top' : 'bottom';
      const slot = allocFixedSlot(which, t);
      if (slot < 0) return;
      const it = obtainItem();
      Object.assign(it, { kind: 'fixed', which, slot, g, color, bornT: t, dur: FIXED_DUR });
      active.push(it);
      (which === 'top' ? topLanes : bottomLanes)[slot] = { until: t + FIXED_DUR + 0.25 };
      return;
    }

    const sp = speedFor(g.w, stageW, cfg.dmSpeed);
    const lane = allocLane(g.w, sp.dur, stageW, t);
    if (!lane) return;
    const it = obtainItem();
    Object.assign(it, { kind: 'scroll', g, color, w: g.w, px: sp.px, dur: sp.dur, bornT: t, lane: lane.idx, y: lane.y });
    lanes[lane.idx] = it;
    active.push(it);
  }

  function render(t) {
    const k = dpr();
    const w = cv.width / k, h = cv.height / k;
    ctx.setTransform(k, 0, 0, k, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.globalAlpha = cfg.opacity;
    ctx.textBaseline = 'middle';
    const lh = lineHeight();
    for (let i = active.length - 1; i >= 0; i--) {
      const d = active[i];
      const age = t - d.bornT;
      if (age < 0) continue;
      if (age > d.dur) {
        if (d.kind === 'scroll' && lanes[d.lane] === d) lanes[d.lane] = null;
        active.splice(i, 1);
        releaseItem(d);
        continue;
      }
      if (d.kind === 'scroll') {
        const x = (w + 10) - age * d.px;
        if (x + d.g.cssW < -10) continue;
        ctx.drawImage(d.g.canvas, x, d.y, d.g.cssW, d.g.cssH);
      } else {
        const x = (w - d.g.cssW) / 2;
        const y = d.which === 'top' ? 12 + d.slot * lh + lh / 2 : h - 12 - (d.slot + 0.5) * lh;
        ctx.drawImage(d.g.canvas, x, y - d.g.cssH / 2, d.g.cssW, d.g.cssH);
      }
    }
    ctx.globalAlpha = 1;
  }

  function clear() {
    active.length = 0;
    lanes.length = 0; topLanes.length = 0; bottomLanes.length = 0;
  }

  function resize() {
    const k = dpr();
    const wrap = cv.parentElement;
    const rect = wrap?.getBoundingClientRect() ?? { width: 960, height: 540 };
    cv.width = Math.max(1, Math.round(rect.width * k));
    cv.height = Math.max(1, Math.round(rect.height * k));
  }

  function setConfig(patch) {
    Object.assign(cfg, patch);
    if ('area' in patch || 'font' in patch) clear();
  }

  return {
    spawn, render, clear, resize, setConfig,
    getConfig: () => ({ ...cfg }),
    getStats: () => ({ active: active.length, glyphs: glyphs.size, pooled: pool.length }),
  };
}

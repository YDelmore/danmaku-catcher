// 弹幕播放器与高能回放（原型 _4）：Canvas 引擎 + 热力进度条 + seek/倍速/高能跳转 + 设置浮层
// 依赖 app.js 暴露的 window.DanmakuPulse；引擎来自 ../engine.js
import { createDanmakuEngine } from '../engine.js';
const DP = () => window.DanmakuPulse;

const SPEED_TO_DUR = [0, 16, 14.5, 13, 11.5, 10, 9, 7.8, 6.5, 5.2, 4]; // 挡位→秒，右拉更快
const THRESHOLD = 180; // 高能阈值（条/分）

let raf = 0;
let engine = null;
let heatCv = null;
let P = null; // 播放状态

const $ = (id) => document.querySelector('#' + id);
const fmtClock = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};

// 从 URL hash 解析场次：#/player?p=huya&r=518518&b=xxx（hash 内查询）
function parseParams() {
  const h = location.hash;
  const qi = h.indexOf('?');
  if (qi < 0) return {};
  const qs = new URLSearchParams(h.slice(qi + 1));
  return { p: qs.get('p'), r: qs.get('r'), b: qs.get('b') };
}

export async function render(container) {
  const par = parseParams();
  container.innerHTML = `
    <div class="view player-view">
      <div class="view-head">
        <a class="link" href="#/history">← 返回场次列表</a>
        <div class="player-mode">
          <button type="button" class="chip active">视频 + 弹幕同屏</button>
          <button type="button" class="chip">纯弹幕时间轴</button>
        </div>
      </div>

      <section class="player-header panel">
        <div>
          <h2 id="p-title">弹幕播放器</h2>
          <div class="hint" id="p-info">加载中…</div>
        </div>
        <div class="player-hi" id="p-highlight">–</div>
      </section>

      <div class="player-grid">
        <div class="player-main">
          <section class="stage-wrap panel" id="stage-wrap">
            <canvas id="p-canvas"></canvas>
            <div class="stage-center" id="p-message">选择场次开始回放</div>
            <div class="settings-float" id="settings-float" hidden>
              <label>弹幕区域<select id="s-area"><option value="half">半屏</option><option value="full">全屏</option><option value="quarter">1/4 屏</option></select></label>
              <label>字号<input type="range" id="s-font" min="14" max="30" value="19"></label>
              <label>不透明度<input type="range" id="s-opacity" min="20" max="100" value="85"></label>
              <label>弹幕速度<input type="range" id="s-speed" min="1" max="10" value="5"></label>
              <label class="ck"><input type="checkbox" id="s-gift" checked> 显示礼物/进场</label>
              <label class="ck"><input type="checkbox" id="s-bold" checked> 粗体</label>
              <label class="ck"><input type="checkbox" id="s-stroke" checked> 描边</label>
              <label class="ck"><input type="checkbox" id="s-fixed" checked> 顶/底固定</label>
              <label class="ck"><input type="checkbox" id="s-fastlong"> 长弹幕等速</label>
            </div>
          </section>

          <section class="transport panel">
            <div class="seek-zone" id="seek-zone" role="slider" aria-valuemin="0" aria-valuemax="0" tabindex="0">
              <canvas id="p-heat"></canvas>
              <div class="seek-tip" id="seek-tip" hidden></div>
            </div>
            <div class="transport-row">
              <button type="button" class="btn" id="p-prev-hi" title="上一高能">⏮ 上一高能</button>
              <button type="button" class="btn" id="p-play" title="播放/暂停">▶ 播放</button>
              <button type="button" class="btn" id="p-next-hi" title="下一高能">下一高能 ⏭</button>
              <span class="time mono" id="p-time">00:00 / 00:00</span>
              <div class="speed-group">
                <button type="button" class="chip" data-speed="0.5">0.5x</button>
                <button type="button" class="chip active" data-speed="1">1.0x</button>
                <button type="button" class="chip" data-speed="1.5">1.5x</button>
                <button type="button" class="chip" data-speed="2">2.0x</button>
              </div>
              <button type="button" class="btn btn-ghost" id="p-settings" title="弹幕设置">⚙ 设置</button>
            </div>
          </section>
        </div>

        <aside class="player-side">
          <section class="panel">
            <div class="panel-head"><h3>高能片段</h3><span class="panel-sub">密度 ≥ ${THRESHOLD} 条/分</span></div>
            <div id="p-highlights" class="highlight-list"><div class="empty">加载中…</div></div>
          </section>
          <section class="panel">
            <div class="panel-head"><h3>热词</h3></div>
            <div id="p-keywords" class="kw-list"><span class="hint">–</span></div>
          </section>
          <section class="panel">
            <div class="panel-head"><h3>弹幕流</h3></div>
            <div id="p-stream" class="dm-stream"><div class="empty">播放后显示</div></div>
          </section>
        </aside>
      </div>
    </div>`;

  engine = createDanmakuEngine($('p-canvas'));
  heatCv = $('p-heat');

  P = {
    p: par.p, r: par.r, b: par.b,
    events: [], stats: null, dur: 0, t: 0, playing: false, speed: 1,
    cursor: 0, heatPts: [], highlights: [], lastRaf: 0, scrubbing: false, streamIdx: 0,
  };

  bindUI();
  await load();
  window.addEventListener('resize', () => { engine?.resize(); drawHeat(); });
}

export function cleanup() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  if (P) P.playing = false;
  engine = null;
}

async function load() {
  if (!P.p || !P.r || !P.b) {
    $('p-info').textContent = '未选择场次';
    $('p-message').innerHTML = '请从 <a class="link" href="#/history">历史场次</a> 或 <a class="link" href="#/monitor">监控台</a> 选择一个场次进入回放';
    return;
  }
  try {
    const data = await DP().api(`/api/sessions/${encodeURIComponent(P.p)}/${encodeURIComponent(P.r)}/${encodeURIComponent(P.b)}?types=chat,gift,enter&raw=0`);
    P.events = (data.events ?? []).sort((a, b) => (a.ts_elapsed ?? 0) - (b.ts_elapsed ?? 0));
    P.stats = data.stats;

    const tl = data.stats?.timelines?.danma ?? {};
    const buckets = Object.entries(tl).map(([b, v]) => [Number(b) * 10, Number(v) * 6]).sort((a, b) => a[0] - b[0]);
    P.heatPts = buckets;
    const tStat = buckets.length ? buckets[buckets.length - 1][0] + 10 : 0;
    const tEv = P.events.length ? (P.events[P.events.length - 1].ts_elapsed ?? 0) : 0;
    P.dur = Math.max(tStat, tEv);

    // 从密度桶提取连续超阈值区间 = 高能片段（真实数据驱动，非识别算法）
    P.highlights = extractHighlights(P.heatPts);

    const owner = data.stats?.session?.user_name || P.r;
    const danmuCnt = data.stats?.summary?.danmu_count ?? P.events.filter((e) => e.type === 'chat').length;
    $('p-title').textContent = `弹幕播放器 · ${owner}`;
    $('p-info').textContent = `${P.events.length.toLocaleString('zh-CN')} 事件 · ${fmtClock(P.dur)} · ${danmuCnt.toLocaleString('zh-CN')} 弹幕`;
    $('seek-zone').setAttribute('aria-valuemax', String(Math.round(P.dur)));

    engine.resize();
    drawHeat();
    paintHighlights();
    paintKeywords(data.stats?.summary);
    updateUI();
    raf = requestAnimationFrame(tick);
  } catch (e) {
    $('p-info').textContent = '加载失败：' + e.message;
    $('p-message').textContent = '无法加载该场次';
  }
}

function extractHighlights(pts) {
  const out = [];
  let start = null;
  pts.forEach(([t, v], i) => {
    if (v >= THRESHOLD && start == null) start = t;
    if ((v < THRESHOLD || i === pts.length - 1) && start != null) {
      const end = t;
      out.push({ start, end, peak: Math.max(...pts.filter((p) => p[0] >= start && p[0] <= end).map((p) => p[1])) });
      start = null;
    }
  });
  return out.slice(0, 12);
}

function paintHighlights() {
  const box = $('p-highlights');
  if (!P.highlights.length) { box.innerHTML = `<div class="empty">本场无超过 ${THRESHOLD} 条/分的高能段</div>`; return; }
  box.innerHTML = P.highlights.map((h, i) => `
    <button type="button" class="hi-item" data-t="${h.start}">
      <div class="hi-row"><b>高能 #${String(i + 1).padStart(2, '0')}</b><span class="mono hi-peak">${Math.round(h.peak)} 条/分</span></div>
      <div class="mono hi-time">+${fmtClock(h.start)} — +${fmtClock(h.end)}</div>
    </button>`).join('');
  box.querySelectorAll('.hi-item').forEach((b) => b.onclick = () => seek(Number(b.dataset.t)));
}

function paintKeywords(sum) {
  const kws = sum?.top_keywords || sum?.keywords || [];
  $('p-keywords').innerHTML = kws.slice(0, 10).map((k) => `<span class="kw">${DP().esc(typeof k === 'string' ? k : (k.word || k.text || ''))}</span>`).join('') || '<span class="hint">本场暂无热词统计</span>';
}

function drawHeat() {
  if (!heatCv || !P) return;
  const rect = heatCv.parentElement.getBoundingClientRect();
  const k = Math.min(window.devicePixelRatio || 1, 2);
  heatCv.width = Math.max(1, Math.round(rect.width * k));
  heatCv.height = 36;
  const c = heatCv.getContext('2d');
  const w = heatCv.width, h = heatCv.height;
  c.clearRect(0, 0, w, h);
  if (!P.heatPts.length || P.dur <= 0) return;
  const max = Math.max(THRESHOLD * 1.3, ...P.heatPts.map((p) => p[1]));
  const x = (t) => (t / P.dur) * w;
  const css = getComputedStyle(document.documentElement);
  const hotColor = css.getPropertyValue('--error').trim() || '#bd1023';
  const coolColor = css.getPropertyValue('--primary').trim() || '#0051ae';
  const inkColor = css.getPropertyValue('--on-surface').trim() || '#151c24';
  // 热力柱
  const bw = Math.max(1, w / P.heatPts.length - 1);
  for (const [t, v] of P.heatPts) {
    c.fillStyle = v >= THRESHOLD ? hotColor : coolColor;
    c.globalAlpha = v >= THRESHOLD ? 0.85 : 0.35;
    c.fillRect(x(t), h - (v / max) * h, bw, (v / max) * h);
  }
  c.globalAlpha = 1;
  // 阈值线
  const ty = h - (THRESHOLD / max) * h;
  c.strokeStyle = hotColor; c.setLineDash([4, 3]); c.lineWidth = 1;
  c.beginPath(); c.moveTo(0, ty); c.lineTo(w, ty); c.stroke(); c.setLineDash([]);
  // 播放头
  c.strokeStyle = inkColor; c.lineWidth = 2;
  c.beginPath(); c.moveTo(x(P.t), 0); c.lineTo(x(P.t), h); c.stroke();
}

function tick(now) {
  if (!P || DP().S.route !== 'player') return;
  raf = requestAnimationFrame(tick);
  if (!P.lastRaf) { P.lastRaf = now; return; }
  const dt = Math.min((now - P.lastRaf) / 1000, 0.25);
  P.lastRaf = now;
  if (P.playing && !P.scrubbing) {
    P.t += dt * P.speed;
    if (P.t >= P.dur) { P.t = P.dur; setPlaying(false); }
    while (P.cursor < P.events.length && (P.events[P.cursor].ts_elapsed ?? 0) <= P.t) {
      const ev = P.events[P.cursor];
      if (ev.type === 'chat' || (engine.getConfig().showGift && (ev.type === 'gift' || ev.type === 'enter'))) engine.spawn(ev, P.t);
      P.cursor++;
    }
  }
  engine.render(P.t);
  drawHeat();
  updateUI();
  pumpStream();
}

function setPlaying(v) {
  P.playing = v;
  P.lastRaf = 0;
  const btn = $('p-play');
  if (btn) btn.textContent = v ? '⏸ 暂停' : '▶ 播放';
}

function seek(t) {
  P.t = Math.max(0, Math.min(P.dur, t));
  P.cursor = lowerBound(P.t);
  P.streamIdx = P.cursor;
  engine.clear();
  // seek 后把时间窗口内的弹幕重新铺一遍，避免空白
  const windowStart = P.t - 2;
  for (let i = P.cursor - 1; i >= 0; i--) {
    const ev = P.events[i];
    const te = ev.ts_elapsed ?? 0;
    if (te < windowStart) break;
    if (ev.type === 'chat' || ev.type === 'gift' || ev.type === 'enter') engine.spawn(ev, P.t - (P.t - te));
  }
  updateUI();
}

function lowerBound(t) {
  let lo = 0, hi = P.events.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if ((P.events[mid].ts_elapsed ?? 0) < t) lo = mid + 1; else hi = mid; }
  return lo;
}

function updateUI() {
  if (!P) return;
  $('p-time').textContent = `${fmtClock(P.t)} / ${fmtClock(P.dur)}`;
  // 当前高能提示
  const hi = P.highlights.find((h) => P.t >= h.start && P.t <= h.end);
  $('p-highlight').textContent = hi ? `高能段 · +${fmtClock(hi.start)}` : '–';
}

function pumpStream() {
  const box = $('p-stream');
  if (!P.playing) return;
  while (P.streamIdx < P.cursor && P.streamIdx < P.events.length) {
    const ev = P.events[P.streamIdx++];
    if (ev.type !== 'chat') continue;
    const line = document.createElement('div');
    line.className = 'dm-line';
    line.innerHTML = `<span class="dm-user">${DP().esc(ev.uname || '匿名')}：</span><span>${DP().esc(ev.text || '')}</span>`;
    box.appendChild(line);
    while (box.children.length > 30) box.removeChild(box.firstChild);
  }
  box.scrollTop = box.scrollHeight;
}

function bindUI() {
  $('p-play').onclick = () => setPlaying(!P.playing);
  $('p-prev-hi').onclick = () => {
    const prev = [...P.highlights].reverse().find((h) => h.start < P.t - 1);
    if (prev) seek(prev.start);
  };
  $('p-next-hi').onclick = () => {
    const next = P.highlights.find((h) => h.start > P.t + 1);
    if (next) seek(next.start);
  };
  document.querySelectorAll('[data-speed]').forEach((b) => b.onclick = () => {
    document.querySelectorAll('[data-speed]').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    P.speed = Number(b.dataset.speed);
  });
  $('p-settings').onclick = () => { const f = $('settings-float'); f.hidden = !f.hidden; };

  // 设置项
  $('s-area').onchange = (e) => engine.setConfig({ area: e.target.value });
  $('s-font').oninput = (e) => engine.setConfig({ font: Number(e.target.value) });
  $('s-opacity').oninput = (e) => engine.setConfig({ opacity: Number(e.target.value) / 100 });
  $('s-speed').oninput = (e) => engine.setConfig({ dmSpeed: SPEED_TO_DUR[Number(e.target.value)] || 9 });
  $('s-gift').onchange = (e) => engine.setConfig({ showGift: e.target.checked });
  $('s-bold').onchange = (e) => engine.setConfig({ bold: e.target.checked });
  $('s-stroke').onchange = (e) => engine.setConfig({ stroke: e.target.checked });
  $('s-fixed').onchange = (e) => engine.setConfig({ fixed: e.target.checked });
  $('s-fastlong').onchange = (e) => engine.setConfig({ fastLong: e.target.checked });

  // seek 拖动
  const zone = $('seek-zone');
  const tip = $('seek-tip');
  const timeFromX = (clientX) => {
    const r = zone.getBoundingClientRect();
    return Math.max(0, Math.min(P.dur, ((clientX - r.left) / r.width) * P.dur));
  };
  zone.addEventListener('pointerdown', (e) => { P.scrubbing = true; zone.setPointerCapture(e.pointerId); seek(timeFromX(e.clientX)); });
  zone.addEventListener('pointermove', (e) => {
    const t = timeFromX(e.clientX);
    tip.hidden = false; tip.textContent = fmtClock(t); tip.style.left = `${e.clientX - zone.getBoundingClientRect().left}px`;
    if (P.scrubbing) seek(t);
  });
  zone.addEventListener('pointerup', () => { P.scrubbing = false; });
  zone.addEventListener('pointerleave', () => { tip.hidden = true; });

  window.addEventListener('keydown', (e) => {
    if (DP().S.route !== 'player' || e.target.matches('input,select')) return;
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!P.playing); }
    else if (e.code === 'ArrowLeft') seek(P.t - 5);
    else if (e.code === 'ArrowRight') seek(P.t + 5);
  });
}

export function register() { window.DanmakuPulse.registerView('player', { render, cleanup }); }

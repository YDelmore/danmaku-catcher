// 历史场次与回放（原型 _3）：搜索/筛选/排序 + 汇总指标 + 7/5 分栏（场次表 | 热力时间轴/热词/片段）
// 依赖 app.js 暴露的 window.DanmakuPulse
const DP = () => window.DanmakuPulse;

let timer = null;
let rows = [];
let selected = null;
let keyword = '', platformFilter = 'all', sortBy = 'time';

const fmtNum = (n) => n == null ? '–' : Number(n).toLocaleString('zh-CN');
const fmtDur = (ms) => {
  if (!ms || ms <= 0) return '–';
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
};
const fmtTime = (ms) => ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '–';

export async function render(container) {
  container.innerHTML = `
    <div class="view">
      <div class="view-head">
        <h2>直播历史场次与弹幕回放</h2>
        <div class="hist-summary">
          <span class="badge badge-primary">累计高能峰值 <b id="sum-peaks">–</b></span>
          <span class="badge">本地归档 <b id="sum-size">–</b></span>
        </div>
      </div>

      <div class="hist-filters">
        <div class="input-icon-wrap hist-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
          <input type="search" class="input" id="hist-q" placeholder="搜索主播、房间号或标题…">
        </div>
        <select class="select" id="hist-platform" aria-label="平台筛选"><option value="all">全部平台</option></select>
        <select class="select" id="hist-sort" aria-label="排序方式">
          <option value="time">按录制时间倒序</option>
          <option value="peaks">按弹幕峰值排序</option>
          <option value="danmu">按弹幕总量排序</option>
        </select>
      </div>

      <div class="split-7-5">
        <section class="panel">
          <div class="panel-head"><h3>场次列表</h3><span class="panel-sub" id="hist-count">–</span></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>场次标题 / 录制日期</th><th>时长 / 弹幕量</th><th class="num">峰值</th><th>操作</th></tr></thead>
              <tbody id="hist-rows"><tr><td colspan="4"><div class="empty">加载中…</div></td></tr></tbody>
            </table>
          </div>
        </section>

        <aside class="inspector">
          <section class="panel" id="insp-detail">
            <div class="panel-head"><h3>场次回放</h3></div>
            <div class="empty">选择左侧场次查看热力时间轴</div>
          </section>
        </aside>
      </div>
    </div>`;

  bind(container);
  await refresh();
  timer = setInterval(() => void refresh(), 30_000);
}

export function cleanup() { if (timer) { clearInterval(timer); timer = null; } }

function bind(container) {
  const $ = (id) => container.querySelector('#' + id);
  $('hist-q').addEventListener('input', (e) => { keyword = e.target.value.trim().toLowerCase(); paintRows(); });
  $('hist-platform').onchange = (e) => { platformFilter = e.target.value; paintRows(); };
  $('hist-sort').onchange = (e) => { sortBy = e.target.value; paintRows(); };
}

async function refresh() {
  if (DP().S.route !== 'history') return;
  try {
    const data = await DP().api('/api/history?limit=100');
    rows = data.sessions || [];
  } catch { return; }

  const c = document.querySelector('#main .view');
  if (!c || !c.querySelector('#hist-rows')) return;

  // 平台下拉
  const sel = c.querySelector('#hist-platform');
  const platforms = [...new Set(rows.map((r) => r.platform).filter(Boolean))];
  const cur = platformFilter;
  sel.innerHTML = `<option value="all">全部平台（${platforms.length}）</option>` + platforms.map((p) => `<option value="${DP().esc(p)}">${DP().esc(p)}</option>`).join('');
  if (cur !== 'all' && platforms.includes(cur)) sel.value = cur; else { platformFilter = 'all'; }

  // 汇总：峰值（history summary 无 timelines，用在线峰值）和归档大小
  let peaks = 0, bytes = 0;
  for (const r of rows) {
    peaks = Math.max(peaks, Number(r.summary?.peak_online || 0));
    bytes += (r.xmlBytes || 0) + (r.jsonlBytes || 0);
  }
  c.querySelector('#sum-peaks').textContent = peaks ? fmtNum(peaks) : '0';
  c.querySelector('#sum-size').textContent = bytes ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : '0 MB';

  paintRows();
  // 默认选第一场
  if (!selected && rows.length) selected = rows[0];
  void paintDetail();
}

function filtered() {
  let out = rows.filter((r) => {
    if (platformFilter !== 'all' && r.platform !== platformFilter) return false;
    if (!keyword) return true;
    const hay = [r.session?.user_name, r.roomId, r.session?.roomName, r.base].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(keyword);
  });
  const peakOf = (r) => {
    const tl = r.summary?.timelines?.danma;
    let m = 0; if (tl) for (const v of Object.values(tl)) m = Math.max(m, Number(v) * 6);
    return m;
  };
  if (sortBy === 'peaks') out.sort((a, b) => peakOf(b) - peakOf(a));
  else if (sortBy === 'danmu') out.sort((a, b) => (b.summary?.danmu_count || 0) - (a.summary?.danmu_count || 0));
  else out.sort((a, b) => b.startMs - a.startMs);
  return out;
}

function paintRows() {
  const c = document.querySelector('#main .view');
  if (!c) return;
  const tbody = c.querySelector('#hist-rows');
  if (!tbody) return;
  const list = filtered();
  c.querySelector('#hist-count').textContent = `共 ${list.length} 场`;
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="4"><div class="empty">没有找到匹配的场次</div></td></tr>`;
    return;
  }
  tbody.innerHTML = list.map((r) => {
    const sum = r.summary || {};
    const owner = r.session?.user_name || `房间 ${r.roomId}`;
    const tl = r._timelines || sum.timelines?.danma;
    let peak = 0; if (tl) for (const v of Object.values(tl)) peak = Math.max(peak, Number(v) * 6);
    if (!peak) peak = Number(sum.peak_online || 0); // history summary 无 timelines 时退回在线峰值
    const dur = sum.duration_ms || (r.session?.end_wall && r.session?.start_wall ? r.session.end_wall - r.session.start_wall : 0);
    const playerHref = `player.html?p=${encodeURIComponent(r.platform)}&r=${encodeURIComponent(r.roomId)}&b=${encodeURIComponent(r.base)}`;
    return `<tr class="${selected?.base === r.base && selected?.roomId === r.roomId ? 'selected' : ''}" data-base="${DP().esc(r.base)}" data-room="${DP().esc(r.roomId)}">
      <td><div class="hist-title"><b>${DP().esc(owner)}</b><small>${fmtTime(r.startMs)} · ${DP().esc(r.base)}</small></div></td>
      <td><div class="hist-meta"><span>${fmtDur(dur)}</span><small>${fmtNum(sum.danmu_count)} 条弹幕</small></div></td>
      <td class="num"><span class="${peak >= 180 ? 'density-hot' : ''}">${peak ? fmtNum(peak) : '–'}</span></td>
      <td><a class="link" href="${playerHref}">进入播放器</a></td>
    </tr>`;
  }).join('');
  tbody.querySelectorAll('tr[data-base]').forEach((tr) => tr.onclick = () => {
    selected = rows.find((r) => r.base === tr.dataset.base && r.roomId === tr.dataset.room);
    paintRows();
    void paintDetail();
  });
}

// history 列表的 summary 不含 timelines，选中场次时按需拉详情补上
async function ensureDetail(r) {
  if (r._detailLoaded) return r;
  try {
    const d = await DP().api(`/api/sessions/${encodeURIComponent(r.platform)}/${encodeURIComponent(r.roomId)}/${encodeURIComponent(r.base)}?limit=1&types=chat&raw=0`);
    const tl = d?.stats?.timelines?.danma;
    if (tl) r._timelines = tl;
    if (d?.stats?.summary) r._detailSummary = d.stats.summary;
    r._detailLoaded = true;
  } catch {}
  return r;
}

async function paintDetail() {
  const c = document.querySelector('#main .view');
  if (!c) return;
  const box = c.querySelector('#insp-detail');
  if (!box) return;
  if (!selected) { box.innerHTML = `<div class="panel-head"><h3>场次回放</h3></div><div class="empty">选择左侧场次查看热力时间轴</div>`; return; }
  const chosen = selected;
  const d = await ensureDetail(chosen);
  if (selected !== chosen) return; // 期间用户切了场次
  const sum = { ...(d.summary || {}), ...(d._detailSummary || {}) };
  const owner = chosen.session?.user_name || `房间 ${chosen.roomId}`;
  const tl = d._timelines || sum.timelines?.danma || {};
  const playerHref = `player.html?p=${encodeURIComponent(chosen.platform)}&r=${encodeURIComponent(chosen.roomId)}&b=${encodeURIComponent(chosen.base)}`;

  box.innerHTML = `
    <div class="panel-head"><h3>${DP().esc(owner)}</h3><a class="link" href="${playerHref}">回放 →</a></div>
    <div class="insp-stats">
      <span>弹幕 <b>${fmtNum(sum.danmu_count)}</b></span>
      <span>峰值 <b>${fmtNum(sum.peak_online)}</b></span>
      <span>礼物 <b>${fmtNum(sum.gift_total_value)}</b></span>
    </div>
    <div class="heat-label">全场弹幕密度热力时间轴 <small>最高峰值 ${fmtNum(Math.max(0, ...Object.values(tl).map((v) => Number(v) * 6)))} 条/分</small></div>
    <div class="heat-track" id="heat-track" title="点击热力点直达回放"></div>
    <div class="heat-axis"><span>00:00</span><span>${fmtDur(sum.duration_ms || 0)}</span></div>
    <div class="kw-label">弹幕热词分布</div>
    <div class="kw-list">${(sum.top_keywords || sum.keywords || []).slice(0, 8).map((k) => `<span class="kw">${DP().esc(typeof k === 'string' ? k : (k.word || k.text || ''))}</span>`).join('') || '<span class="hint">本场暂无热词统计</span>'}</div>
    <div class="kw-label">标题变更</div>
    <div class="hint">${(sum.title_changes || 0)} 次 · 完整记录在旧版详情页</div>`;

  drawHeat(box.querySelector('#heat-track'), tl);
}

function drawHeat(el, tl) {
  if (!el) return;
  const entries = Object.entries(tl).map(([b, v]) => [Number(b) * 10, Number(v) * 6]).sort((a, b) => a[0] - b[0]);
  if (!entries.length) { el.innerHTML = '<div class="hint">暂无密度数据</div>'; return; }
  const max = Math.max(180, ...entries.map((p) => p[1]));
  el.innerHTML = entries.map(([, v]) => {
    const pct = clampPct(v / max * 100);
    const hot = v >= 180;
    return `<i class="heat-cell ${hot ? 'hot' : ''}" style="height:${Math.max(8, pct)}%" title="${v} 条/分"></i>`;
  }).join('');
}
const clampPct = (n) => Math.max(0, Math.min(100, n));

export function register() { DP().registerView('history', { render, cleanup }); }

// 监控与录制台（原型 _1）：快速添加条 + KPI + 7/5 分栏（房间表 | 密度曲线/弹幕流/高能片段）
// 依赖 app.js 暴露的 window.DanmakuPulse
const DP = () => window.DanmakuPulse;

let timer = null;
let statusFilter = 'all';
let lastOverview = null;

const fmtNum = (n) => n == null ? '–' : Number(n).toLocaleString('zh-CN');
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const stateOf = (r) => {
  if (!lastOverview?.running) return 'offline';
  if (r.recordingPaused) return 'paused';
  return r.state === 'recording' ? 'recording' : (r.state || 'idle');
};
const STATE_LABEL = { recording: '正在录制', paused: '已暂停', idle: '未开播', offline: '离线', error: '错误' };
const STATE_CLS = { recording: 'badge-success', paused: '', idle: '', offline: 'badge-error', error: 'badge-error' };

// danma_timeline 是 { bucket10s: count }，换算成条/分（count*6）
function densitySeries(tl) {
  if (!tl) return [];
  return Object.entries(tl).map(([b, v]) => [Number(b) * 10, Number(v) * 6]).sort((a, b) => a[0] - b[0]);
}

export async function render(container) {
  container.innerHTML = `
    <div class="view">
      <!-- 快速添加条 -->
      <section class="quick-add">
        <div class="qa-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/><circle cx="12" cy="12" r="9"/></svg>
        </div>
        <div class="qa-main">
          <label for="qa-input">快速添加直播间（自动识别平台）</label>
          <div class="qa-input-row">
            <input type="text" class="input" id="qa-input" placeholder="粘贴直播链接或输入房间号，例如 https://www.huya.com/518518">
            <button type="button" class="btn btn-primary" id="qa-go">开始监控</button>
          </div>
          <div class="hint" id="qa-hint">示例：<button type="button" class="link" data-fill="518518">518518</button> · 当前支持虎牙</div>
        </div>
      </section>

      <!-- KPI 条 -->
      <section class="kpi-strip" id="kpi-strip">
        <div class="kpi"><div class="kpi-k">正在录制直播间</div><div class="kpi-v"><span id="kpi-recording">–</span><small id="kpi-rooms">/ – 个已添加</small></div></div>
        <div class="kpi"><div class="kpi-k">今日已捕获弹幕</div><div class="kpi-v"><span id="kpi-danmu">–</span></div></div>
        <div class="kpi"><div class="kpi-k">弹幕高能峰值</div><div class="kpi-v"><span id="kpi-peak">–</span><small>条/分</small></div></div>
      </section>

      <!-- 分栏 -->
      <div class="split-7-5">
        <!-- 左：房间表 -->
        <section class="panel">
          <div class="panel-head">
            <div class="filter-chips" id="filter-chips">
              <button type="button" class="chip active" data-filter="all">全部</button>
              <button type="button" class="chip" data-filter="recording">正在录制</button>
              <button type="button" class="chip" data-filter="paused">已暂停</button>
              <button type="button" class="chip" data-filter="idle">未开播</button>
            </div>
            <div class="batch-actions">
              <button type="button" class="btn btn-ghost" id="batch-pause">全部暂停</button>
              <button type="button" class="btn btn-ghost" id="batch-resume">全部恢复</button>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>直播间 / 主播</th><th>平台</th><th>录制状态</th><th class="num">弹幕密度</th><th>操作</th></tr></thead>
              <tbody id="room-rows"><tr><td colspan="5"><div class="empty">加载中…</div></td></tr></tbody>
            </table>
          </div>
        </section>

        <!-- 右：检查器 -->
        <aside class="inspector">
          <section class="panel">
            <div class="panel-head"><h3>弹幕速率曲线</h3><span class="panel-sub" id="curve-room">–</span></div>
            <div class="curve-wrap">
              <svg id="density-curve" viewBox="0 0 400 140" preserveAspectRatio="none" aria-label="弹幕密度曲线"></svg>
              <div class="curve-axis"><span>30 分钟前</span><span>阈值 180 条/分</span><span>现在</span></div>
            </div>
          </section>
          <section class="panel">
            <div class="panel-head"><h3>实时弹幕流</h3><span class="badge badge-success badge-dot" id="stream-stat">等待数据</span></div>
            <div class="dm-preview" id="dm-preview"><div class="empty">选中房间后显示实时弹幕</div></div>
          </section>
          <section class="panel">
            <div class="panel-head"><h3>高能片段</h3></div>
            <div class="empty" id="highlight-list">本期不做识别，开播后将按弹幕密度峰值标注</div>
          </section>
        </aside>
      </div>
    </div>`;

  bind(container);
  await refresh();
  timer = setInterval(() => void refresh(), 10_000);
}

export function cleanup() { if (timer) { clearInterval(timer); timer = null; } }

function bind(container) {
  const $ = (id) => container.querySelector('#' + id);

  // 快速添加
  const go = async () => {
    const val = $('qa-input').value.trim();
    if (!val) { DP().toast('请输入链接或房间号', 'err'); return; }
    const hint = $('qa-hint');
    hint.textContent = '正在识别…';
    try {
      const info = await DP().api(`/api/parse-url?input=${encodeURIComponent(val)}`);
      const { openAddRoom } = await import('./add-room.js');
      openAddRoom(val); // 弹窗自己会再解析一次并预填
      hint.innerHTML = `已识别：${info.ownerName || '虎牙'} · ${info.living ? '正在直播' : '未开播'}`;
    } catch (e) {
      hint.textContent = e.message;
      DP().toast(e.message, 'err');
    }
  };
  $('qa-go').onclick = go;
  $('qa-input').onkeydown = (e) => { if (e.key === 'Enter') void go(); };
  container.querySelectorAll('[data-fill]').forEach((b) => b.onclick = () => { $('qa-input').value = b.dataset.fill; void go(); });

  // 筛选
  container.querySelectorAll('.chip').forEach((chip) => chip.onclick = () => {
    container.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    statusFilter = chip.dataset.filter;
    paintRows();
  });

  // 批量控制
  $('batch-pause').onclick = () => void batch('pause');
  $('batch-resume').onclick = () => void batch('resume');
}

async function batch(action) {
  const { api, toast, confirmAction, S } = DP();
  const rooms = (lastOverview?.rooms || []).filter((r) => r.reg_id);
  if (!rooms.length) { toast('没有可操作的房间', 'err'); return; }
  if (action === 'pause' && !(await confirmAction({ title: '暂停全部录制？', desc: `将暂停 ${rooms.length} 个房间的录制，30 秒内生效。`, okText: '全部暂停' }))) return;
  let ok = 0;
  for (const r of rooms) {
    try {
      await api(`/api/manage/rooms/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: r.reg_id }) });
      ok++;
    } catch {}
  }
  toast(`已${action === 'pause' ? '暂停' : '恢复'} ${ok} 个房间，30 秒内生效`);
  await refresh();
}

async function refresh() {
  if (DP().S.route !== 'monitor') return; // 视图已切走
  const c = document.querySelector('#main .view');
  if (!c || !c.querySelector('#room-rows')) return; // 不是本视图
  try {
    lastOverview = await DP().api('/api/overview');
  } catch { return; }
  const ov = lastOverview;
  const rooms = ov.rooms || [];
  const $ = (id) => c.querySelector('#' + id);

  // KPI
  const recording = ov.running ? rooms.filter((r) => stateOf(r) === 'recording').length : 0;
  const danmuAll = rooms.reduce((s, r) => s + (r.danmu_total || 0), 0);
  let peak = 0;
  for (const r of rooms) for (const [, v] of densitySeries(r.danma_timeline)) peak = Math.max(peak, v);
  if ($('kpi-recording')) $('kpi-recording').textContent = String(recording);
  if ($('kpi-rooms')) $('kpi-rooms').textContent = `/ ${rooms.length} 个已添加`;
  if ($('kpi-danmu')) $('kpi-danmu').textContent = fmtNum(danmuAll);
  if ($('kpi-peak')) $('kpi-peak').textContent = peak ? fmtNum(peak) : '–';

  paintRows();
  // 检查器默认选第一个有 timeline 的房间
  const focus = rooms.find((r) => r.danma_timeline && Object.keys(r.danma_timeline).length) || rooms[0];
  if (focus) {
    if ($('curve-room')) $('curve-room').textContent = focus.room_owner || focus.roomId;
    drawCurve(focus.danma_timeline);
    drawStream(focus);
  }
}

function paintRows() {
  const c = document.querySelector('#main .view');
  if (!c) return;
  const tbody = c.querySelector('#room-rows');
  if (!tbody || !lastOverview) return;
  let rooms = lastOverview.rooms || [];
  if (statusFilter !== 'all') rooms = rooms.filter((r) => stateOf(r) === statusFilter);
  if (!rooms.length) {
    tbody.innerHTML = `<tr><td colspan="5"><div class="empty">${statusFilter === 'all' ? '暂无监控房间' : '该状态下暂无房间'}</div></td></tr>`;
    return;
  }
  tbody.innerHTML = rooms.map((r) => {
    const st = stateOf(r);
    const series = densitySeries(r.danma_timeline);
    const latest = series.length ? series[series.length - 1][1] : null;
    const owner = r.room_owner || `房间 ${r.roomId}`;
    const openHref = `player.html?p=${encodeURIComponent(r.platform)}&r=${encodeURIComponent(r.roomId)}`;
    return `<tr>
      <td><div class="room-cell"><span class="room-avatar">${DP().esc(owner.slice(0, 1))}</span><span><b>${DP().esc(owner)}</b><small class="mono">${DP().esc(r.roomId)}</small></span></div></td>
      <td><span class="badge">${DP().esc(r.platform)}</span></td>
      <td><span class="badge badge-dot ${STATE_CLS[st] || ''}">${STATE_LABEL[st] || st}</span></td>
      <td class="num"><span class="${latest >= 180 ? 'density-hot' : ''}">${latest == null ? '–' : fmtNum(latest)}</span></td>
      <td><div class="cell-actions">
        ${r.reg_id ? `<button type="button" class="link" data-pause="${r.reg_id}" ${!lastOverview.running || st === 'offline' ? 'disabled' : ''}>${r.recordingPaused ? '恢复' : '暂停'}</button>` : ''}
        <a class="link" href="${openHref}">弹幕播放器</a>
      </div></td>
    </tr>`;
  }).join('');
  tbody.querySelectorAll('[data-pause]').forEach((b) => b.onclick = async () => {
    const id = Number(b.dataset.pause);
    const r = rooms.find((x) => x.reg_id === id);
    const action = r?.recordingPaused ? 'resume' : 'pause';
    try {
      await DP().api(`/api/manage/rooms/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
      DP().toast(action === 'pause' ? '已暂停，30 秒生效' : '已恢复，30 秒生效');
      await refresh();
    } catch (e) { DP().toast(e.message, 'err'); }
  });
}

function drawCurve(tl) {
  const svg = document.querySelector('#density-curve');
  if (!svg) return;
  const series = densitySeries(tl || {});
  if (series.length < 2) { svg.innerHTML = '<text x="200" y="70" text-anchor="middle" fill="var(--on-surface-variant)" font-size="12">暂无密度数据</text>'; return; }
  const W = 400, H = 140, pad = 8, threshold = 180;
  const max = Math.max(threshold, ...series.map((p) => p[1])) * 1.15;
  const x = (i) => pad + (i / (series.length - 1)) * (W - pad * 2);
  const y = (v) => H - pad - (v / max) * (H - pad * 2);
  const pts = series.map((p, i) => `${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  const area = `${pad},${H - pad} ${pts} ${W - pad},${H - pad}`;
  const ty = y(threshold);
  const peaks = series.map((p, i) => ({ ...p, i })).filter((p) => p[1] >= threshold).slice(-6);
  svg.innerHTML = `
    <polygon points="${area}" fill="var(--secondary-container)" opacity="0.45"/>
    <polyline points="${pts}" fill="none" stroke="var(--secondary)" stroke-width="2" vector-effect="non-scaling-stroke"/>
    <line x1="${pad}" y1="${ty.toFixed(1)}" x2="${W - pad}" y2="${ty.toFixed(1)}" stroke="var(--error)" stroke-width="1" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>
    ${peaks.map((p) => `<circle cx="${x(p.i).toFixed(1)}" cy="${y(p[1]).toFixed(1)}" r="3" fill="var(--error)"/>`).join('')}`;
}

function drawStream(r) {
  const box = document.querySelector('#dm-preview');
  if (!box) return;
  // 有 timeline 但没拉弹幕明细时给说明；明细走 /api/rooms/:p/:r/tail 的增量，阶段4播放器再做完整流
  box.innerHTML = `<div class="empty">${DP().esc(r.room_owner || r.roomId)} · 累计 ${fmtNum(r.danmu_total)} 条弹幕<br><small>实时弹幕明细将在播放器视图完整展示</small></div>`;
}

export function register() { DP().registerView('monitor', { render, cleanup }); }

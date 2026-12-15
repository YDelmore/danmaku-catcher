// DanmakuPulse 应用壳：hash 路由 + 全局状态 + API 封装 + Toast/确认框
// 阶段1：三视图为占位，后续阶段用 registerView() 注入真实视图模块。

const main = document.getElementById('main');

// ---- 全局状态 ----
const S = {
  route: 'monitor',
  overview: null,
  views: Object.create(null),   // name -> { render(container), cleanup? }
};

// ---- API 封装 ----
async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  let body;
  try { body = await res.json(); } catch { body = {}; }
  if (!res.ok) throw new Error(body?.error || `${path} → HTTP ${res.status}`);
  return body;
}

// ---- Toast ----
function toast(msg, kind = 'ok', ms = 3200) {
  const root = document.getElementById('toast-root');
  const el = document.createElement('div');
  el.className = `toast ${kind === 'err' ? 'err' : 'ok'}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

// ---- 确认对话框（返回 Promise<boolean>）----
function confirmAction({ title = '确认操作', desc = '', okText = '确认', danger = false } = {}) {
  const dlg = document.getElementById('modal-root');
  dlg.innerHTML = `
    <div class="modal-body">
      <h3 id="modal-title">${esc(title)}</h3>
      <p>${esc(desc)}</p>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" data-act="cancel">取消</button>
      <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="ok">${esc(okText)}</button>
    </div>`;
  dlg.showModal();
  return new Promise((resolve) => {
    const done = (v) => { dlg.close(); resolve(v); };
    dlg.querySelector('[data-act="cancel"]').onclick = () => done(false);
    dlg.querySelector('[data-act="ok"]').onclick = () => done(true);
    dlg.oncancel = () => done(false);
    dlg.onclick = (e) => { if (e.target === dlg) done(false); };
  });
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---- 引擎状态轮询 ----
async function refreshEngine() {
  const pill = document.getElementById('engine-pill');
  const text = document.getElementById('engine-text');
  try {
    const ov = await api('/api/overview');
    S.overview = ov;
    const rooms = ov.rooms ?? [];
    const running = rooms.filter((r) => r.state === 'recording').length;
    pill.classList.toggle('on', !!ov.running);
    pill.classList.toggle('off', !ov.running);
    text.textContent = ov.running ? `录制引擎在线 · ${running}/${rooms.length} 路录制中` : '录制引擎离线';
  } catch {
    pill.classList.remove('on');
    pill.classList.add('off');
    text.textContent = '录制引擎离线';
  }
}

// ---- 视图注册（后续阶段调用）----
function registerView(name, view) { S.views[name] = view; }

// ---- 阶段1 占位视图 ----
const ICON_MONITOR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3"/></svg>';
const ICON_PLAYER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/></svg>';
const ICON_HISTORY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>';

const PLACEHOLDERS = {
  monitor: { icon: ICON_MONITOR, title: '监控与录制', desc: '阶段 2/3 将在此接入快速添加条、录制房间表与实时弹幕预览。' },
  player: { icon: ICON_PLAYER, title: '弹幕播放器', desc: '阶段 4 将在此接入工业级 Canvas 弹幕引擎与高能热力进度条。' },
  history: { icon: ICON_HISTORY, title: '历史场次与回放', desc: '阶段 3 将在此接入场次列表、密度热力时间轴与热词分布。' },
};

function renderPlaceholder(name) {
  const p = PLACEHOLDERS[name] || PLACEHOLDERS.monitor;
  main.innerHTML = `
    <div class="view">
      <div class="view-head"><h2>${esc(p.title)}</h2></div>
      <div class="view-placeholder">
        ${p.icon}
        <h3>${esc(p.title)}</h3>
        <p>${esc(p.desc)}</p>
      </div>
    </div>`;
}

// ---- 路由 ----
function route() {
  const hash = location.hash || '#/monitor';
  let name = 'monitor';
  if (hash.startsWith('#/player')) name = 'player';
  else if (hash.startsWith('#/history')) name = 'history';
  S.route = name;

  document.querySelectorAll('.nav-item').forEach((a) => {
    const active = a.dataset.nav === name;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });

  // 清理上一个视图的定时器
  if (S.currentView && S.views[S.currentView]?.cleanup) {
    try { S.views[S.currentView].cleanup(); } catch {}
  }
  S.currentView = name;

  const view = S.views[name];
  if (view) view.render(main);
  else renderPlaceholder(name);
}

window.addEventListener('hashchange', route);

// 新增直播间按钮（阶段2：真实弹窗）
document.getElementById('btn-add-room').addEventListener('click', async () => {
  try {
    const { openAddRoom } = await import('./views/add-room.js');
    openAddRoom();
  } catch (e) {
    toast('弹窗加载失败：' + e.message, 'err', 6000);
  }
});

// 暴露给视图模块使用（必须先赋值，视图模块顶层会解构）
window.DanmakuPulse = { api, toast, confirmAction, registerView, S, esc, route };

// ---- 启动：先注册真实视图，再首次路由 ----
async function bootstrap() {
  try {
    const monitor = await import('./views/monitor.js');
    monitor.register();
  } catch (e) { console.error('monitor 视图加载失败', e); }
  try {
    const history = await import('./views/history.js');
    history.register();
  } catch (e) { console.error('history 视图加载失败', e); }
  try {
    const player = await import('./views/player.js');
    player.register();
  } catch (e) { console.error('player 视图加载失败', e); }
  route();
}

refreshEngine();
setInterval(refreshEngine, 10_000);
void bootstrap();

// 新增直播间弹窗（对齐原型 _2）：URL 预填 → 识别预览 → 保存并开始监控
// 依赖 app.js 暴露的 window.DanmakuPulse（调用时才取，避免时序问题）
let parseTimer = null;

export function openAddRoom(prefill = '') {
  const { api, toast, esc } = window.DanmakuPulse;
  const dlg = document.getElementById('modal-root');
  dlg.innerHTML = `
    <div class="modal-body">
      <div class="modal-head">
        <h3 id="modal-title">新增直播间配置</h3>
        <button type="button" class="icon-btn" id="ar-close" aria-label="关闭">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>

      <form id="ar-form" class="ar-form" novalidate>
        <!-- 链接输入 -->
        <div class="field">
          <label for="ar-url">直播间链接或房间号</label>
          <div class="input-icon-wrap">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>
            <input type="text" class="input" id="ar-url" placeholder="粘贴虎牙直播链接，或输入房间号" autocomplete="off" value="${esc(prefill)}">
          </div>
          <div class="hint">支持虎牙链接 / 房间号 · 自动识别平台</div>
        </div>

        <!-- 识别结果预览 -->
        <div class="ar-parsed" id="ar-parsed" hidden>
          <div class="ar-parsed-head">
            <span class="badge badge-primary" id="ar-platform">虎牙</span>
            <span class="badge badge-dot" id="ar-living">检测中…</span>
          </div>
          <div class="ar-parsed-row"><span>房间号</span><b id="ar-roomid" class="mono">–</b></div>
          <div class="ar-parsed-row"><span>主播 / 标题</span><b id="ar-title">–</b></div>
        </div>

        <!-- 备注 -->
        <div class="field">
          <label for="ar-remark">自定义备注名称（可选）</label>
          <input type="text" class="input" id="ar-remark" placeholder="例如：训练赛、解说台" autocomplete="off">
        </div>

        <!-- 录制策略 -->
        <div class="field">
          <label>录制与监控策略</label>
          <label class="radio-row">
            <input type="radio" name="ar-mode" value="danmu" checked>
            <span><b>仅录制弹幕流（省流模式）</b><small>超低占用，适合纯弹幕回放与高能打点</small></span>
          </label>
          <label class="radio-row muted">
            <input type="radio" name="ar-mode" value="video" disabled>
            <span><b>同步录制视频与弹幕</b><small>本期暂不支持</small></span>
          </label>
        </div>

        <div class="field ar-toggles">
          <label class="check-row"><input type="checkbox" id="ar-auto" checked> 开播自动开始录制</label>
          <label class="check-row"><input type="checkbox" id="ar-reconnect" checked> 断流自动重连</label>
        </div>

        <div class="ar-note">本期仅录制弹幕；高能分析规则将在后续版本开放。</div>
        <div class="form-msg" id="ar-msg" role="alert"></div>
      </form>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" id="ar-cancel">取消</button>
      <button type="submit" form="ar-form" class="btn btn-primary" id="ar-save">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3l14 9-14 9z"/></svg>
        <span>保存并开始监控</span>
      </button>
    </div>`;

  dlg.showModal();

  const $ = (id) => document.getElementById(id);
  const urlInput = $('ar-url');
  const parsedBox = $('ar-parsed');
  const msg = $('ar-msg');
  let parsed = null;

  const close = () => dlg.close();
  $('ar-close').onclick = close;
  $('ar-cancel').onclick = close;
  dlg.onclick = (e) => { if (e.target === dlg) close(); };

  const setMsg = (text, kind = '') => {
    msg.textContent = text;
    msg.className = `form-msg ${kind}`;
  };

  // 输入后防抖解析
  const doParse = async () => {
    const val = urlInput.value.trim();
    if (!val) { parsedBox.hidden = true; parsed = null; return; }
    setMsg('正在识别直播间…', 'info');
    try {
      const info = await api(`/api/parse-url?input=${encodeURIComponent(val)}`);
      parsed = info;
      parsedBox.hidden = false;
      $('ar-platform').textContent = '虎牙';
      $('ar-roomid').textContent = info.roomId;
      $('ar-title').textContent = [info.ownerName, info.roomTitle].filter(Boolean).join(' · ') || '未知主播';
      const living = $('ar-living');
      living.textContent = info.living ? '当前正在直播' : '当前未开播';
      living.className = `badge ${info.living ? 'badge-success' : ''} badge-dot`;
      urlInput.removeAttribute('aria-invalid');
      setMsg('');
    } catch (e) {
      parsedBox.hidden = true;
      parsed = null;
      urlInput.setAttribute('aria-invalid', 'true');
      setMsg(e.message, 'err');
    }
  };
  urlInput.addEventListener('input', () => {
    clearTimeout(parseTimer);
    parseTimer = setTimeout(() => void doParse(), 400);
  });
  if (urlInput.value.trim()) void doParse();

  // 提交
  $('ar-form').onsubmit = async (e) => {
    e.preventDefault();
    if (!parsed) { setMsg('请先输入可识别的直播间链接或房间号', 'err'); return; }
    const save = $('ar-save');
    save.disabled = true;
    const originalText = save.querySelector('span').textContent;
    save.querySelector('span').textContent = '提交中…';
    try {
      await api('/api/manage/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          platform: parsed.platform,
          room_id: parsed.roomId,
          name: parsed.ownerName ?? null,
          remark: $('ar-remark').value.trim() || null,
        }),
      });
    } catch (err) {
      setMsg(`添加失败：${err.message}`, 'err');
      save.disabled = false;
      save.querySelector('span').textContent = originalText;
      return;
    }
    // 成功后：先恢复按钮，再关弹窗，最后刷新视图（分步 try 避免一步失败卡死 UI）
    save.disabled = false;
    save.querySelector('span').textContent = originalText;
    toast(`已添加房间 ${parsed.roomId}，录制进程 30 秒内生效`);
    try { if (dlg.open) dlg.close(); } catch {}
    try { window.DanmakuPulse.route(); } catch {}
  };

  urlInput.focus();
}

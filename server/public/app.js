// 掌盒手机端容器：列出小应用、在沙箱 iframe 里运行、把手机能力通过 window.pb 桥接给小应用。
(() => {
  const $ = (s) => document.querySelector(s);
  // 网页版和服务在同一域名下，留空即可；打包进 App 时由构建脚本写入服务器地址
  const API = document.querySelector('meta[name="pb-api"]')?.content || '';
  const state = { token: null, apps: [], inbox: [], online: false, current: null, kv: {}, freshId: null };

  // ---------- 登录会话 ----------
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
  };
  state.token = store.get('pb.session');
  store.set('pb.token', null); // 单用户版留下的配对口令已经没用了
  if (location.search) history.replaceState(null, '', '/');

  async function api(path, opts = {}) {
    const res = await fetch(API + path, {
      ...opts,
      headers: { 'content-type': 'application/json', 'x-pb-session': state.token || '', ...(opts.headers || {}) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !path.startsWith('/api/auth/')) { logout(true); throw new Error('登录已失效，请重新登录'); }
    if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
    return data;
  }

  // ---------- 提示 ----------
  let toastTimer, bannerTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }
  function banner({ title, body, appId }) {
    const el = $('#banner');
    el.querySelector('.banner-title').textContent = title;
    el.querySelector('.banner-body').textContent = body || '';
    el.onclick = () => { el.hidden = true; if (appId) openApp(appId); else switchTab('inbox'); };
    el.hidden = false;
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => { el.hidden = true; }, 4500);
    try { navigator.vibrate?.([30, 40, 30]); } catch {}
    if (window.Notification?.permission === 'granted' && document.hidden) {
      try { new Notification(title, { body, icon: '/icon.svg' }); } catch {}
    }
  }

  // ---------- 渲染 ----------
  const hue = (id) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function timeText(t) {
    const d = new Date(t), now = new Date();
    const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }

  function renderHome() {
    const now = new Date();
    const h = now.getHours();
    $('#date').textContent = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
    $('#greet').textContent = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
    $('#app-count').textContent = state.apps.length ? `· ${state.apps.length}` : '';
    $('#empty').hidden = state.apps.length > 0;
    state.layout = normalizeLayout();
    const byId = Object.fromEntries(state.apps.map((a) => [a.id, a]));
    $('#grid').innerHTML = state.layout.map((it) => (it.type === 'app' ? appTile(byId[it.id]) : folderTile(it, byId))).join('');
    $('#grid').classList.toggle('editing', desk.editing);
    $('#edit-done').hidden = !desk.editing;
    $('#status').hidden = desk.editing;
    state.freshId = null;
    $('#me-count').textContent = me ? `${state.apps.length} / ${me.apps.max}` : state.apps.length;
    if (desk.folderId) renderFolder();
  }

  // ---------- 桌面：排列、编辑、文件夹 ----------
  const desk = { editing: false, folderId: null };
  const iconStyle = (id) => { const h1 = hue(id); return `background:linear-gradient(145deg,hsl(${h1} 75% 72%),hsl(${(h1 + 35) % 360} 70% 58%))`; };
  function appTile(a, inFolder = false) {
    return `<button class="tile${a.id === state.freshId ? ' fresh' : ''}${a.blocked ? ' blocked' : ''}" data-key="app:${esc(a.id)}" data-id="${esc(a.id)}" type="button">
      <span class="tile-icon" style="${iconStyle(a.id)}">${esc(a.icon)}</span>
      <span class="tile-name">${a.blocked ? '已下架 · ' : ''}${esc(a.name)}</span>
      <i class="tile-del" data-del="${esc(a.id)}" aria-label="删除">✕</i>${inFolder ? `<i class="tile-out" data-out="${esc(a.id)}" aria-label="移出文件夹">↗</i>` : ''}</button>`;
  }
  function folderTile(f, byId) {
    const minis = f.apps.slice(0, 4).map((id) => `<span style="${iconStyle(id)}">${esc(byId[id].icon)}</span>`).join('');
    return `<button class="tile folder" data-key="folder:${esc(f.id)}" data-folder="${esc(f.id)}" type="button">
      <span class="tile-icon folder-icon">${minis}</span><span class="tile-name">${esc(f.name)}</span></button>`;
  }

  // 服务器存的排列 + 新出现的小应用（放在最后），去掉已删除的；只剩一个小应用的文件夹自动解散
  function normalizeLayout() {
    const exists = new Set(state.apps.map((a) => a.id));
    const placed = new Set();
    const out = [];
    for (const it of state.layout || []) {
      if (it.type === 'app' && exists.has(it.id) && !placed.has(it.id)) { placed.add(it.id); out.push(it); }
      if (it.type === 'folder') {
        const apps = it.apps.filter((id) => exists.has(id) && !placed.has(id));
        apps.forEach((id) => placed.add(id));
        if (apps.length > 1) out.push({ ...it, apps });
        else if (apps.length === 1) out.push({ type: 'app', id: apps[0] });
      }
    }
    const fresh = state.apps.filter((a) => !placed.has(a.id)).sort((a, b) => a.createdAt - b.createdAt);
    return out.concat(fresh.map((a) => ({ type: 'app', id: a.id })));
  }
  async function saveLayout() {
    state.layout = normalizeLayout();
    renderHome();
    try { state.layout = await api('/api/layout', { method: 'PUT', body: { items: state.layout } }); } catch (e) { toast(`排列没保存上：${e.message}`); }
  }
  // 只切换样式，不重新绘制图标：长按时手指按着的那个元素必须留在页面上，
  // 否则后续触摸事件会丢失（无法阻止滚动），长按后就没法接着拖
  function setEditing(on) {
    if (desk.editing === on) return;
    desk.editing = on;
    if (on) try { navigator.vibrate?.(15); } catch {}
    $('#grid').classList.toggle('editing', on);
    $('#folder-grid').classList.toggle('editing', on);
    $('#folder-name').readOnly = !on;
    $('#edit-done').hidden = !on;
    $('#status').hidden = on;
  }
  $('#edit-done').addEventListener('click', () => setEditing(false));

  async function deleteApp(id) {
    const a = state.apps.find((x) => x.id === id);
    if (!a || !confirm(`删除「${a.name}」及其所有数据？删除后无法恢复。`)) return;
    try { await api(`/api/apps/${id}`, { method: 'DELETE' }); await loadApps(); toast('已删除'); } catch (e) { toast(e.message); }
  }

  // 拖动：编辑状态下按住图标移动；停在另一个图标正中间一会儿 → 合并成文件夹，停在边上 → 换位置
  // 手指用触摸事件跟踪（部分安卓 WebView 长按时会取消指针事件，但触摸事件不会断），鼠标用指针事件
  // area：'home' 桌面 / 'folder' 打开的文件夹里。文件夹里拖到框外，会把小应用拖出到桌面上继续放。
  let press = null;
  const grid = $('#grid');
  const folderGrid = $('#folder-grid');
  const areaGrid = () => (press.area === 'folder' ? folderGrid : grid);
  function pressStart(target, x, y, area) {
    const tile = target.closest('.tile');
    if (!tile || target.closest('.tile-del, .tile-out')) return;
    press = { tile, key: tile.dataset.key, x, y, area, dragging: false, longPressed: false };
    if (!desk.editing) press.timer = setTimeout(() => { if (press) { press.longPressed = true; setEditing(true); } }, 450);
  }
  function pressMove(x, y) {
    if (!press) return;
    const dist = Math.hypot(x - press.x, y - press.y);
    if (!desk.editing) { if (dist > 8) { clearTimeout(press.timer); press = null; } return; }
    const pt = { clientX: x, clientY: y };
    if (!press.dragging && dist > 6) startDrag(pt);
    if (press.dragging) moveDrag(pt);
  }
  function pressEnd(cancelled) {
    if (!press) return;
    clearTimeout(press.timer);
    if (press.dragging) endDrag(cancelled);
    // 长按 / 拖动结束后浏览器还会补发一次点击，吞掉它（只吞紧接着的那一次）
    if (press.longPressed || press.dragging) { desk.suppressClick = true; setTimeout(() => { desk.suppressClick = false; }, 400); }
    press = null;
  }
  for (const [el, area] of [[grid, 'home'], [folderGrid, 'folder']]) {
    el.addEventListener('touchstart', (e) => { if (e.touches.length === 1) pressStart(e.target, e.touches[0].clientX, e.touches[0].clientY, area); else pressEnd(true); }, { passive: true });
    // 触摸事件始终发给最初按下的那个图标：从文件夹拖到桌面后，事件仍从文件夹这边冒上来
    el.addEventListener('touchmove', (e) => {
      if (!press) return;
      // 长按触发后（或编辑状态下）按着图标移动：阻止页面滚动，改为拖动
      if ((press.longPressed || desk.editing) && e.cancelable) e.preventDefault();
      pressMove(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: false });
    el.addEventListener('touchend', () => pressEnd(false));
    el.addEventListener('touchcancel', () => pressEnd(true));
    el.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse' && e.button === 0) pressStart(e.target, e.clientX, e.clientY, area); });
    // 屏蔽长按弹出的系统菜单 / 选中文字
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('selectstart', (e) => e.preventDefault());
  }
  window.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') pressMove(e.clientX, e.clientY); });
  window.addEventListener('pointerup', (e) => { if (e.pointerType === 'mouse') pressEnd(false); });

  function startDrag(e) {
    const r = press.tile.getBoundingClientRect();
    const ghost = press.tile.cloneNode(true);
    ghost.classList.add('ghost');
    ghost.style.width = `${r.width}px`;
    document.body.appendChild(ghost);
    press.ghost = ghost;
    press.offset = { x: e.clientX - r.left, y: e.clientY - r.top };
    press.tile.classList.add('placeholder');
    press.dragging = true;
  }
  function moveDrag(e) {
    const { ghost, offset } = press;
    ghost.style.transform = `translate(${e.clientX - offset.x}px, ${e.clientY - offset.y}px) scale(1.08)`;
    // 文件夹里拖到框外：收起文件夹，把它拖出到桌面上继续放
    if (press.area === 'folder') {
      const box = $('#folder .folder-panel').getBoundingClientRect();
      if (e.clientX < box.left - 12 || e.clientX > box.right + 12 || e.clientY < box.top - 12 || e.clientY > box.bottom + 12) pullOutOfFolder();
    }
    const tile = press.tile;
    const container = areaGrid();
    const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tile');
    if (!target || target === tile || !container.contains(target)) return clearMerge();
    const r = target.getBoundingClientRect();
    const center = Math.abs(e.clientX - (r.left + r.width / 2)) < r.width * 0.28 && Math.abs(e.clientY - (r.top + r.width / 2)) < r.width * 0.28;
    const canMerge = press.area === 'home' && press.key.startsWith('app:');
    if (center && canMerge) {
      if (press.mergeCandidate !== target) {
        clearMerge();
        press.mergeCandidate = target;
        press.mergeTimer = setTimeout(() => { target.classList.add('merge'); press.mergeTarget = target; }, 350);
      }
      return;
    }
    clearMerge();
    // 左半边放到它前面，右半边放到它后面
    const before = e.clientX < r.left + r.width / 2;
    container.insertBefore(tile, before ? target : target.nextSibling);
  }
  function pullOutOfFolder() {
    const appId = press.key.slice(4);
    const f = state.layout.find((it) => it.type === 'folder' && it.id === desk.folderId);
    if (!f) return;
    f.apps = f.apps.filter((x) => x !== appId);
    state.layout.splice(state.layout.indexOf(f) + 1, 0, { type: 'app', id: appId });
    // 只隐藏文件夹、不清空它的内容：手指按着的元素还在里面，后续触摸事件要靠它冒泡上来
    desk.folderId = null;
    $('#folder').hidden = true;
    renderHome();
    press.area = 'home';
    press.tile = grid.querySelector(`[data-key="app:${appId}"]`);
    press.tile?.classList.add('placeholder');
    try { navigator.vibrate?.(10); } catch {}
  }
  function clearMerge() {
    if (!press) return;
    clearTimeout(press.mergeTimer);
    press.mergeCandidate?.classList.remove('merge');
    press.mergeCandidate = null;
    press.mergeTarget = null;
  }
  function endDrag(cancelled) {
    const { ghost, tile, mergeTarget } = press;
    ghost.remove();
    tile?.classList.remove('placeholder');
    clearTimeout(press.mergeTimer);
    if (cancelled) return renderHome();
    if (press.area === 'folder') {
      // 文件夹里换顺序
      const f = state.layout.find((it) => it.type === 'folder' && it.id === desk.folderId);
      if (f) f.apps = [...folderGrid.children].map((el) => el.dataset.id).filter(Boolean);
      return saveLayout();
    }
    const dragged = press.key.slice(4);
    if (mergeTarget) return mergeInto(dragged, mergeTarget.dataset.key);
    // 按拖完后的顺序重排
    const items = Object.fromEntries(state.layout.map((it) => [`${it.type}:${it.id}`, it]));
    state.layout = [...grid.children].map((el) => items[el.dataset.key]).filter(Boolean);
    saveLayout();
  }
  function mergeInto(appId, targetKey) {
    const layout = state.layout.filter((it) => !(it.type === 'app' && it.id === appId));
    const i = layout.findIndex((it) => `${it.type}:${it.id}` === targetKey);
    if (i < 0) return renderHome();
    const t = layout[i];
    if (t.type === 'folder') layout[i] = { ...t, apps: [...t.apps, appId] };
    else layout[i] = { type: 'folder', id: `f_${Math.random().toString(36).slice(2, 10)}`, name: '文件夹', apps: [t.id, appId] };
    state.layout = layout;
    saveLayout();
    try { navigator.vibrate?.(20); } catch {}
  }

  // 文件夹：打开后可以点开小应用；编辑状态下可以改名、删除、移出
  function openFolder(id) { desk.folderId = id; renderFolder(); $('#folder').hidden = false; }
  function closeFolder() { desk.folderId = null; $('#folder').hidden = true; }
  function renderFolder() {
    const f = state.layout.find((it) => it.type === 'folder' && it.id === desk.folderId);
    if (!f) return closeFolder();
    const byId = Object.fromEntries(state.apps.map((a) => [a.id, a]));
    $('#folder-name').value = f.name;
    $('#folder-name').readOnly = !desk.editing;
    $('#folder-grid').innerHTML = f.apps.map((id) => appTile(byId[id], true)).join('');
    $('#folder-grid').classList.toggle('editing', desk.editing);
  }
  $('#folder').addEventListener('click', async (e) => {
    if (desk.suppressClick) { desk.suppressClick = false; return; }
    if (e.target.id === 'folder') return closeFolder();
    const del = e.target.closest('[data-del]');
    const out = e.target.closest('[data-out]');
    const tile = e.target.closest('.tile');
    if (del) return deleteApp(del.dataset.del);
    if (out) {
      const f = state.layout.find((it) => it.id === desk.folderId);
      f.apps = f.apps.filter((x) => x !== out.dataset.out);
      state.layout.splice(state.layout.indexOf(f) + 1, 0, { type: 'app', id: out.dataset.out });
      return saveLayout();
    }
    if (tile && !desk.editing) { closeFolder(); openApp(tile.dataset.id); }
  });
  $('#folder-name').addEventListener('click', () => { if (!desk.editing) setEditing(true); });
  $('#folder-name').addEventListener('change', (e) => {
    const f = state.layout.find((it) => it.id === desk.folderId);
    if (f) { f.name = e.target.value.trim().slice(0, 12) || '文件夹'; saveLayout(); }
  });
  $('#folder-done').addEventListener('click', () => { setEditing(false); closeFolder(); });

  function renderInbox() {
    const unread = state.inbox.some((m) => !m.read);
    $('#badge').hidden = !unread;
    const names = Object.fromEntries(state.apps.map((a) => [a.id, `${a.icon} ${a.name}`]));
    $('#inbox').innerHTML = state.inbox.length
      ? state.inbox.map((m) => `<button class="msg${m.read ? '' : ' unread'}" data-app="${esc(m.appId || '')}" type="button">
          <div class="msg-head"><span class="msg-title">${esc(m.title)}</span><span class="msg-time">${timeText(m.at)}</span></div>
          ${m.body ? `<div class="msg-body">${esc(m.body)}</div>` : ''}
          ${m.appId && names[m.appId] ? `<div class="msg-app">打开 ${esc(names[m.appId])} ›</div>` : ''}
        </button>`).join('')
      : '<div class="empty"><div class="empty-emoji">📭</div><p>Agent 发来的通知会出现在这里</p></div>';
  }

  function renderStatus() {
    const el = $('#status');
    el.textContent = state.online ? '已连接' : '连接断开';
    el.className = `status ${state.online ? 'on' : 'off'}`;
    $('#me-status').textContent = state.online ? '已连接' : '断开，重试中…';
    const perm = !window.isSecureContext ? '需要正式 App' : window.Notification?.permission === 'granted' ? '已开启' : '未开启';
    $('#me-notify').textContent = perm;
  }

  async function loadApps() {
    const [apps, layout] = await Promise.all([api('/api/apps'), api('/api/layout').catch(() => state.layout || [])]);
    state.apps = apps;
    state.layout = layout;
    renderHome();
    syncWidgets();
  }

  // 把桌面卡片数据和登录信息交给原生：卡片立即刷新，App 关着时卡片也能自己去服务器取数据
  async function syncWidgets() {
    const home = plugin('HomeScreen');
    if (!home || !state.token) return;
    try {
      const apps = await api('/api/widgets');
      await home.syncWidgets({ apps, api: API || location.origin, session: state.token });
    } catch { /* 卡片同步失败不影响使用 */ }
  }

  // 有的手机桌面会回答“支持添加”却不弹确认框（如一加 / OPPO 没开「桌面快捷方式」权限）。
  // 10 秒内没收到“添加成功”的回调，就弹出引导。
  // 卡片一键添加失败过一次，就记住这台手机不支持，以后直接给手动添加的步骤
  const PIN_WIDGET_UNSUPPORTED = 'pb.pinWidgetUnsupported';
  function checkPinned(kind, since) {
    setTimeout(async () => {
      const r = await plugin('HomeScreen')?.lastPinResult().catch(() => null);
      if (!r || (kind === 'widget' ? r.widgetAt : r.shortcutAt) >= since) return;
      if (kind === 'widget') store.set(PIN_WIDGET_UNSUPPORTED, '1');
      showPinGuide(kind);
    }, 10000);
  }
  const MANUAL_WIDGET_STEPS = '长按桌面空白处 → 「小组件」/「卡片」→ 找到「掌盒小应用」拖到桌面 → 在列表里选这个小应用。';
  function showPinGuide(kind) {
    if (kind === 'widget') {
      // 卡片：这类手机只能从小组件列表手动添加，开权限也没用
      $('#pin-guide-title').textContent = '请手动添加桌面卡片';
      $('#pin-guide-perm').hidden = true;
      $('#pin-guide-manual').textContent = `你的手机桌面不支持一键添加卡片，可以这样加：${MANUAL_WIDGET_STEPS}`;
    } else {
      $('#pin-guide-title').textContent = '桌面图标没有加上？';
      $('#pin-guide-perm').hidden = false;
      $('#pin-guide-manual').textContent = '开启权限后，回到小应用里再点一次「添加桌面图标」。';
    }
    $('#pin-guide').hidden = false;
  }
  $('#pin-guide-settings').addEventListener('click', () => { $('#pin-guide').hidden = true; plugin('HomeScreen')?.openAppSettings(); });
  $('#pin-guide-ok').addEventListener('click', () => { $('#pin-guide').hidden = true; });

  // 桌面图标 / 卡片点进来：zhanghe://app/<小应用 id>；分享页「收藏」：zhanghe://share/<分享 id>
  let pendingLink = null;
  function handleLink(url) {
    const m = /^zhanghe:\/\/(app|share)\/([a-z0-9-]+)/.exec(url || '');
    if (!m) return;
    const go = m[1] === 'app' ? () => openApp(m[2]) : () => showFork(m[2]);
    if (state.token) go(); else pendingLink = go;
  }
  plugin('App')?.addListener('appUrlOpen', ({ url }) => handleLink(url));
  async function loadInbox() { state.inbox = await api('/api/inbox'); renderInbox(); }

  function switchTab(tab) {
    for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === tab);
    for (const v of ['home', 'chat', 'inbox', 'me']) $(`#view-${v}`).hidden = v !== tab;
    if (tab === 'chat') loadRequests().catch(() => {});
    if (tab === 'inbox' && state.inbox.some((m) => !m.read)) {
      api('/api/inbox/read', { method: 'POST', body: {} }).catch(() => {});
      setTimeout(() => { state.inbox = state.inbox.map((m) => ({ ...m, read: true })); renderInbox(); }, 1200);
    }
    window.scrollTo(0, 0);
  }

  // ---------- 对 Agent 说 ----------
  const chat = { requests: [], helperOnline: false };
  const STATUS_TEXT = { queued: '已发送，等电脑接收', received: '电脑已收到', working: 'Agent 制作中…', done: '已完成', failed: '没做成', cancelled: '已取消' };
  const STATUS_TEXT_CLOUD = { ...STATUS_TEXT, queued: '排队中', working: '云端 AI 制作中…' };
  // 需求交给谁做：helper 电脑上的 Agent / builtin 云端 AI（内测，开通了的账号才显示选择）
  let executor = store.get('pb.executor') === 'builtin' ? 'builtin' : 'helper';
  function renderExecPick() {
    const allowed = !!me?.features?.agent;
    if (!allowed) executor = 'helper';
    $('#exec-pick').hidden = !allowed;
    for (const b of document.querySelectorAll('#exec-pick button')) b.classList.toggle('on', b.dataset.exec === executor);
    $('#chat-text').placeholder = executor === 'builtin' ? '例如：做个记账本，能按月统计' : '例如：帮我做个脑筋急转弯';
  }
  $('#exec-pick').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-exec]');
    if (!b) return;
    executor = b.dataset.exec;
    store.set('pb.executor', executor);
    renderExecPick();
  });
  async function loadRequests() {
    const r = await api('/api/requests');
    chat.requests = r.requests;
    chat.helperOnline = r.helperOnline;
    renderChat();
  }
  function renderChat() {
    const st = $('#helper-status');
    st.textContent = chat.helperOnline ? '电脑在线' : '电脑离线';
    st.className = `status ${chat.helperOnline ? 'on' : 'off'}`;
    const names = Object.fromEntries(state.apps.map((a) => [a.id, `${a.icon} ${a.name}`]));
    renderExecPick();
    $('#chat').innerHTML = chat.requests.map((r) => {
      const open = ['queued', 'received', 'working'].includes(r.status);
      const cloud = r.executor === 'builtin';
      const steps = r.updates.map((u) => `<div class="step">${esc(u.text)}</div>`).join('');
      const action = r.status === 'done' && r.appId
        ? `<button type="button" data-open="${esc(r.appId)}">打开 ${esc(names[r.appId] || r.appId)}</button>`
        : open ? `<button type="button" class="ghost" data-cancel="${esc(r.id)}">取消</button>` : '';
      const status = (cloud ? STATUS_TEXT_CLOUD : STATUS_TEXT)[r.status] || r.status;
      return `<div class="bubble agent">${steps || `<div class="step">${cloud ? '收到，云端 AI 马上开始…' : '收到，正在转给电脑上的 Agent…'}</div>`}
          <div class="meta">${cloud ? '云端 AI · ' : ''}${status}${!cloud && !chat.helperOnline && r.status === 'queued' ? '（电脑离线，开机后自动处理）' : ''}</div>${action}</div>
        <div class="bubble me">${esc(r.text)}<div class="meta" style="color:rgba(255,255,255,.75)">${timeText(r.createdAt)}</div></div>`;
    }).join('') || '<div class="empty"><div class="empty-emoji">✦</div><p>试试说：<br><b>「帮我做个脑筋急转弯」</b></p></div>';
  }
  $('#chat').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.open) return openApp(b.dataset.open);
    if (b.dataset.cancel) await api(`/api/requests/${b.dataset.cancel}/cancel`, { method: 'POST', body: {} }).catch((err) => toast(err.message));
  });
  $('#chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#chat-text').value.trim();
    if (!text) return;
    $('#chat-send').disabled = true;
    try {
      const r = await api('/api/requests', { method: 'POST', body: { text, executor } });
      $('#chat-text').value = '';
      chat.helperOnline = r.helperOnline;
      if (!chat.requests.some((x) => x.id === r.request.id)) chat.requests.unshift(r.request);
      renderChat();
      if (executor === 'helper' && !r.helperOnline) toast('电脑离线，开机运行掌盒电脑助手后会自动处理');
    } catch (err) { toast(err.message); }
    finally { $('#chat-send').disabled = false; }
  });
  $('#chat-text').addEventListener('input', (e) => { e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`; });

  // ---------- 小应用运行器 ----------
  // 注入到小应用里的桥接脚本。iframe 没有 allow-same-origin，小应用拿不到容器的口令和其他小应用的数据。
  // run 是这一次打开的编号：容器只认当前这次打开发来的消息，切换小应用时旧页面冒用不了新页面的身份
  function bridge(info, run) {
    let seq = 0;
    const pending = new Map();
    const listeners = {};
    const call = (method, params) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      parent.postMessage({ __pb: 1, run, id, method, params }, '*');
    });
    addEventListener('message', (e) => {
      const d = e.data;
      if (e.source !== parent || !d || !d.__pb) return;
      if (d.event) { (listeners[d.event] || []).forEach((fn) => { try { fn(d.payload); } catch (err) { console.error(err); } }); return; }
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      d.error ? p.reject(new Error(d.error)) : p.resolve(d.result);
    });
    parent.postMessage({ __pb: 1, run, method: 'ready' }, '*');
    // App 里由容器调原生相机 / 相册；网页里用文件选择框
    const pickImage = (opts = {}) => (info.native ? call('pickImage', opts) : pickImageWeb(opts));
    const pickImages = (opts = {}) => (info.native ? call('pickImages', opts) : pickImagesWeb(opts));
    const shrink = (src, maxSize, quality) => new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve(null);
      img.src = src;
    });
    const pickImagesWeb = ({ maxSize = 1568, quality = 0.8, limit = 20 } = {}) => new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      input.multiple = true;
      input.onchange = async () => {
        const out = [];
        for (const file of [...(input.files || [])].slice(0, limit)) {
          const url = URL.createObjectURL(file);
          const d = await shrink(url, maxSize, quality);
          URL.revokeObjectURL(url);
          if (d) out.push(d);
        }
        resolve(out);
      };
      input.click();
    });
    const pickImageWeb = ({ maxSize = 1280, quality = 0.82 } = {}) => new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      input.onchange = () => {
        const file = input.files && input.files[0];
        if (!file) return resolve(null);
        const img = new Image();
        img.onload = () => {
          const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
          const c = document.createElement('canvas');
          c.width = Math.round(img.width * scale);
          c.height = Math.round(img.height * scale);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(img.src);
          resolve(c.toDataURL('image/jpeg', quality));
        };
        img.onerror = () => resolve(null);
        img.src = URL.createObjectURL(file);
      };
      input.click();
    });
    window.pb = Object.freeze({
      app: info,
      storage: Object.freeze({
        get: (key) => call('storage.get', { key }),
        set: (key, value) => call('storage.set', { key, value }),
        remove: (key) => call('storage.set', { key, value: null }),
        all: () => call('storage.all'),
      }),
      notify: (title, body) => call('notify', { title, body }),
      // 定时提醒：at 为时间戳或 Date；App 里锁屏、切到后台也会准时弹系统通知。返回提醒 id
      notifyAt: (at, title, body) => call('notifyAt', { at: +new Date(at), title, body }),
      cancelNotify: (id) => call('cancelNotify', { id }),
      diagnose: () => call('diagnose'),
      // 常驻倒计时通知（新系统上是状态栏胶囊）：start({title, text, endAt}) 返回 id，stop(id) 结束
      live: Object.freeze({
        start: (opts) => call('live.start', { ...(opts || {}), endAt: +new Date(opts?.endAt) }),
        stop: (id) => call('live.stop', { id }),
      }),
      // 桌面卡片：{type:'number'|'progress'|'list', ...}，见开发指南
      widget: Object.freeze({
        set: (widget) => call('widget.set', { widget }),
        clear: () => call('widget.set', { widget: null }),
      }),
      toast: (message) => call('toast', { message: String(message) }),
      // 用系统浏览器打开外部网页（http/https），会先请用户确认
      openUrl: (url) => call('openUrl', { url: String(url) }),
      // 朗读（手机系统语音引擎）：speak('一段文字') 或 speak([{id, text}, ...], {rate})，按顺序排队读；
      // 进度用 pb.on('tts', ({state, id}) => …)，state 为 start / done / end / stop / error；check() 看能不能读
      tts: Object.freeze({
        speak: (items, opts) => call('tts.speak', { items: typeof items === 'string' ? [{ id: '0', text: items }] : items, rate: opts?.rate }),
        stop: () => call('tts.stop'),
        check: () => call('tts.check'),
      }),
      // 小应用内部页面（详情页、弹层）：打开时 push 一层，手机返回键/侧滑返回会先触发 pb.on('back')，不会直接关掉小应用
      nav: Object.freeze({
        push: () => call('nav.push'),
        back: () => call('nav.back'),
      }),
      vibrate: (ms) => call('vibrate', { ms }),
      fetch: (url, opts) => call('fetch', { url, ...(opts || {}) }),
      location: () => call('location'),
      pickImage,
      pickImages,
      close: () => call('close'),
      on: (event, fn) => { (listeners[event] || (listeners[event] = [])).push(fn); },
      // 只有系统内置的「电脑 Claude」小应用有：和用户自己电脑上的 Claude 对话（容器按小应用 id 把关）
      ...(info.id === 'pc-claude' ? {
        pc: Object.freeze({
          // 这个版本的掌盒支持哪些电脑 Claude 能力（页面据此判断 App 要不要更新）
          caps: Object.freeze(['history', 'images', 'activity', 'copy', 'multipick']),
          paired: () => call('pc.paired'),
          pair: (code) => call('pc.pair', { code }),
          unpair: () => call('pc.unpair'),
          list: () => call('pc.list'),
          // images：pb.pickImage() / pb.pickImages() 拿到的图片（data URL），最多 20 张
          send: (text, mode, images) => call('pc.send', { text, mode, images }),
          reset: () => call('pc.reset'),
          switchTo: (sessionId) => call('pc.switch', { sessionId }),
          sessions: () => call('pc.sessions'),
          history: () => call('pc.history'),
          activity: () => call('pc.activity'),
          copy: (text) => call('pc.copy', { text }),
          answer: (id, permId, allow) => call('pc.answer', { id, permId, allow }),
          cancel: (id) => call('pc.cancel', { id }),
        }),
      } : {}),
    });
  }

  function buildDoc(html, meta, run) {
    const info = { id: meta.id, name: meta.name, version: meta.version, native: isNative() };
    const inject = `<script>(${bridge.toString()})(${JSON.stringify(info).replace(/</g, '\\u003c')}, ${JSON.stringify(run)});<\/script>`;
    const viewport = /<meta[^>]+name=["']?viewport/i.test(html) ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1">';
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + viewport + inject);
    return `<!doctype html><html><head><meta charset="utf-8">${viewport}${inject}</head><body>${html}</body></html>`;
  }

  async function openApp(id) {
    const app = await api(`/api/apps/${id}`).catch((e) => { toast(e.message); return null; });
    if (!app) return;
    const kv = await api(`/api/kv/${id}`).catch(() => ({}));
    // 从这里到换页面之间不能有 await：身份、数据和页面要一起换
    state.current = app.meta;
    state.run = crypto.getRandomValues(new Uint32Array(4)).join('-');
    state.ready = false;
    state.navDepth = 0;
    state.kv = kv;
    $('#run-icon').textContent = app.meta.icon;
    $('#run-name').textContent = app.meta.name;
    $('#frame').srcdoc = buildDoc(app.html, app.meta, state.run);
    $('#runner').hidden = false;
    document.body.style.overflow = 'hidden';
    if (location.hash !== `#app/${id}`) history.pushState({ app: id }, '', `#app/${id}`);
  }

  function closeApp(fromHistory = false) {
    if (!state.current) return;
    ttsStop();
    state.current = null;
    state.run = null;
    state.ready = false;
    $('#runner').hidden = true;
    $('#frame').srcdoc = '';
    document.body.style.overflow = '';
    const depth = state.navDepth || 0;
    state.navDepth = 0;
    if (!fromHistory && location.hash.startsWith('#app/')) history.go(-(depth + 1));
  }
  window.addEventListener('popstate', () => {
    if (!location.hash.startsWith('#app/')) { state.navDepth = 0; closeApp(true); return; }
    // 返回键/侧滑返回：小应用有内部页面时，先退一层交给小应用处理
    const depth = Number(location.hash.split('/')[2] || 0);
    if (state.current && state.navDepth > depth) {
      state.navDepth = depth;
      post({ event: 'back', payload: { depth } });
    }
  });

  // 新页面报到（ready）之前不发：那时框里可能还是上一个小应用
  const post = (msg) => { if (state.ready) $('#frame').contentWindow?.postMessage({ __pb: 1, ...msg }, '*'); };

  // ---------- 原生能力（Capacitor 外壳里才有） ----------
  function isNative() { return !!window.Capacitor?.isNativePlatform?.(); }
  function plugin(name) { return isNative() ? window.Capacitor.Plugins?.[name] : null; }

  // ---------- 朗读：App 里用原生 Tts 插件（1.1.3 起），没有就退回浏览器的 speechSynthesis ----------
  let ttsListening = false;
  let ttsGen = 0;
  const ttsNative = () => {
    const p = plugin('Tts');
    if (p && !ttsListening) {
      ttsListening = true;
      p.addListener('ttsState', (s) => post({ event: 'tts', payload: s }));
    }
    return p;
  };
  const ttsWeb = () => (window.speechSynthesis && window.SpeechSynthesisUtterance ? window.speechSynthesis : null);
  function ttsStop() {
    ttsGen++;
    try { ttsNative()?.stop()?.catch?.(() => {}); } catch { /* 忽略 */ }
    try { ttsWeb()?.cancel(); } catch { /* 忽略 */ }
  }
  const ttsHandlers = {
    'tts.check': async () => {
      const p = ttsNative();
      if (p) { try { return await p.check(); } catch { /* 旧版安装包没有 Tts 插件 */ } }
      return { available: !!ttsWeb(), chinese: !!ttsWeb(), web: true };
    },
    'tts.speak': async ({ items, rate }) => {
      const list = (Array.isArray(items) ? items : []).map((it, i) => ({ id: String(it?.id ?? i), text: String(it?.text || '').slice(0, 20000) })).filter((it) => it.text.trim());
      if (!list.length) throw new Error('没有要朗读的内容');
      const r = Number(rate) || 1;
      const p = ttsNative();
      if (p) {
        try { return await p.speak({ items: list, rate: r }); } catch (e) {
          if (!/not implemented|未实现|plugin/i.test(String(e?.message))) throw e;
        }
      }
      const ss = ttsWeb();
      if (!ss) throw new Error('当前版本不支持朗读，请把掌盒更新到最新版');
      ss.cancel();
      const gen = ++ttsGen; // 被新一轮朗读打断的旧句子，事件一律忽略
      const send = (payload) => { if (gen === ttsGen) post({ event: 'tts', payload }); };
      list.forEach((it, i) => {
        const u = new SpeechSynthesisUtterance(it.text);
        u.lang = 'zh-CN';
        u.rate = r;
        u.onstart = () => send({ state: 'start', id: it.id });
        u.onend = () => {
          send({ state: 'done', id: it.id });
          if (i === list.length - 1) send({ state: 'end' });
        };
        u.onerror = (e) => { if (e.error !== 'interrupted' && e.error !== 'canceled') send({ state: 'error', id: it.id }); };
        ss.speak(u);
      });
      return { chinese: true, web: true };
    },
    'tts.stop': () => { ttsStop(); post({ event: 'tts', payload: { state: 'stop' } }); return true; },
  };

  // 定时提醒：App 里交给系统闹钟，锁屏 / 后台也会弹；网页里只在页面开着时用横幅提醒
  const webTimers = new Map();
  const MAX_REMINDERS = 50;
  async function scheduleReminder(at, title, body, appId) {
    if (!Number.isFinite(at) || at < Date.now() - 1000) throw new Error('提醒时间必须是将来的时间');
    if (at > Date.now() + 30 * 86400000) throw new Error('提醒时间不能超过 30 天');
    if (!title) throw new Error('提醒标题不能为空');
    const id = Math.floor(Math.random() * 2 ** 31);
    const ln = plugin('LocalNotifications');
    if (ln) {
      let perm = await ln.checkPermissions();
      if (perm.display !== 'granted') perm = await ln.requestPermissions();
      if (perm.display !== 'granted') throw new Error('没有通知权限，可在系统设置里开启');
      const { notifications } = await ln.getPending();
      if (notifications.length >= MAX_REMINDERS) throw new Error(`待提醒的事项太多（最多 ${MAX_REMINDERS} 个）`);
      // 安卓 12 起，没有「闹钟和提醒」权限时系统会把提醒推迟几分钟；第一次设提醒时引导用户开启
      const exact = await ln.checkExactNotificationSetting?.().catch(() => null);
      if (exact?.exact_alarm === 'denied' && store.get('pb.exactAsked') !== '1') {
        store.set('pb.exactAsked', '1');
        if (confirm('为了让提醒准时弹出，需要开启「闹钟和提醒」权限。\n不开启也能提醒，但可能晚几分钟。\n\n现在去开启吗？')) await ln.changeExactNotificationSetting().catch(() => {});
      }
      await ln.schedule({ notifications: [{ id, title, body, schedule: { at: new Date(at), allowWhileIdle: true }, extra: { appId } }] });
    } else {
      webTimers.set(id, setTimeout(() => { webTimers.delete(id); banner({ title, body, appId }); }, Math.max(0, at - Date.now())));
    }
    return id;
  }
  async function cancelReminder(id) {
    const ln = plugin('LocalNotifications');
    if (ln) await ln.cancel({ notifications: [{ id }] });
    clearTimeout(webTimers.get(id));
    webTimers.delete(id);
    return true;
  }
  // 点系统通知时打开对应的小应用
  plugin('LocalNotifications')?.addListener('localNotificationActionPerformed', (e) => {
    const appId = e.notification?.extra?.appId;
    if (appId && state.token) openApp(appId);
  });

  const handlers = {
    ...ttsHandlers,
    'storage.get': ({ key }) => (key in state.kv ? state.kv[key] : null),
    'storage.all': () => ({ ...state.kv }),
    'storage.set': async ({ key, value }, appId) => {
      if (typeof key !== 'string' || !key) throw new Error('key 不能为空');
      if (value === null || value === undefined) delete state.kv[key];
      else state.kv[key] = value;
      await api(`/api/kv/${appId}`, { method: 'POST', body: { key, value: value ?? null } });
      return true;
    },
    notify: ({ title, body }, appId) => { banner({ title: String(title || ''), body: body ? String(body) : '', appId }); return true; },
    notifyAt: ({ at, title, body }, appId) => scheduleReminder(Number(at), String(title || ''), body ? String(body) : '', appId),
    cancelNotify: ({ id }) => cancelReminder(Number(id)),
    'live.start': async ({ title, text, endAt }, appId) => {
      const live = plugin('LiveActivity');
      if (!live) return null; // 网页版没有常驻通知，小应用自己的页面计时照常可用
      const ln = plugin('LocalNotifications');
      if (ln) {
        let perm = await ln.checkPermissions();
        if (perm.display !== 'granted') perm = await ln.requestPermissions();
        if (perm.display !== 'granted') throw new Error('没有通知权限，可在系统设置里开启');
      }
      const r = await live.start({ title: String(title || '').slice(0, 40), text: String(text || '').slice(0, 80), endAt: Number(endAt), appId });
      return r.id;
    },
    'live.stop': async ({ id }) => { await plugin('LiveActivity')?.stop({ id: Number(id) }); return true; },
    'widget.set': async ({ widget }, appId) => {
      await api(`/api/widgets/${appId}`, { method: 'POST', body: { widget: widget ?? null } });
      syncWidgets();
      return true;
    },
    // 诊断信息（能力测试小应用用）：通知、精确提醒权限的当前状态
    diagnose: async () => {
      const ln = plugin('LocalNotifications');
      if (!ln) return { native: false };
      const [perm, exact, pending] = await Promise.all([
        ln.checkPermissions().catch(() => ({})),
        ln.checkExactNotificationSetting?.().catch(() => ({})) ?? {},
        ln.getPending().catch(() => ({ notifications: [] })),
      ]);
      return { native: true, notifications: perm.display, exactAlarm: exact?.exact_alarm, pending: pending.notifications.length, app: appInfo };
    },
    openUrl: async ({ url }) => {
      let u;
      try { u = new URL(String(url)); } catch { throw new Error('链接格式不对'); }
      if (!/^https?:$/.test(u.protocol)) throw new Error('只能打开 http/https 链接');
      if (!confirm(`用浏览器打开外部网页？\n\n${u.hostname}`)) return false;
      const hs = plugin('HomeScreen');
      if (hs && isNative()) {
        try { await hs.openUrl({ url: u.href }); return true; } catch { /* 旧版安装包没有 openUrl，走下面的 window.open */ }
      }
      window.open(u.href, '_blank', 'noopener');
      return true;
    },
    'nav.push': () => {
      if (!state.current) return false;
      state.navDepth = (state.navDepth || 0) + 1;
      history.pushState({ app: state.current.id, nav: state.navDepth }, '', `#app/${state.current.id}/${state.navDepth}`);
      return state.navDepth;
    },
    'nav.back': () => {
      if (!state.navDepth) return false;
      history.back(); // popstate 里减层并通知小应用
      return true;
    },
    toast: ({ message }) => { toast(message); return true; },
    vibrate: ({ ms }) => { try { return navigator.vibrate?.(ms || 40) ?? false; } catch { return false; } },
    fetch: (params) => api('/api/proxy', { method: 'POST', body: params }),
    location: async () => {
      // App 里用自带的定位模块（系统定位服务，不依赖谷歌服务），第一次用到时才申请权限
      const geo = plugin('NativeLocation');
      if (geo) {
        const p = await geo.getCurrentPosition();
        return { latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy };
      }
      return new Promise((resolve, reject) => {
        if (!window.isSecureContext || !navigator.geolocation) return reject(new Error('当前环境无法定位，请在掌盒 App 中使用'));
        navigator.geolocation.getCurrentPosition(
          (p) => resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy }),
          (err) => reject(new Error(err.message || '定位失败')),
          { timeout: 10000 },
        );
      });
    },
    pickImages: async ({ maxSize = 1568, quality = 0.8, limit = 20 } = {}) => {
      const camera = plugin('Camera');
      if (!camera?.pickImages) throw new Error('当前环境不支持从相册多选');
      let photos;
      try {
        ({ photos } = await camera.pickImages({ quality: Math.round(quality * 100), width: maxSize, height: maxSize, correctOrientation: true, limit: Math.min(20, Number(limit) || 20) }));
      } catch (e) {
        if (/cancel/i.test(e.message || '')) return [];
        throw new Error(/denied|permission/i.test(e.message || '') ? '没有相册权限，可在系统设置里开启' : (e.message || '选择图片失败'));
      }
      const out = [];
      for (const p of (photos || []).slice(0, 20)) {
        const d = await shrinkImage(p.webPath, maxSize, quality);
        if (d) out.push(d);
      }
      return out;
    },
    pickImage: async ({ maxSize = 1280, quality = 0.82 } = {}) => {
      const camera = plugin('Camera');
      if (!camera) throw new Error('当前环境不支持拍照');
      try {
        const photo = await camera.getPhoto({
          resultType: 'dataUrl', source: 'PROMPT', quality: Math.round(quality * 100), width: maxSize, height: maxSize, correctOrientation: true,
          promptLabelHeader: '选择图片', promptLabelPhoto: '从相册选择', promptLabelPicture: '拍照', promptLabelCancel: '取消',
        });
        return photo.dataUrl || null;
      } catch (e) {
        if (/cancel/i.test(e.message || '')) return null; // 用户取消不算错误
        throw new Error(/denied|permission/i.test(e.message || '') ? '没有相机或相册权限，可在系统设置里开启' : (e.message || '获取图片失败'));
      }
    },
    close: () => { closeApp(); return true; },
    'pc.paired': (_, appId) => pcOnly(appId, async () => ({ paired: !!store.get(PC_CODE), fingerprint: store.get(PC_CODE) ? await pcE2e.fingerprint(pcE2e.decodeCode(store.get(PC_CODE))) : null })),
    'pc.pair': ({ code }, appId) => pcOnly(appId, async () => {
      if (!crypto.subtle) throw new Error('请在掌盒 App 里使用电脑 Claude（网页版不支持加密）');
      const secret = pcE2e.decodeCode(code);
      store.set(PC_CODE, pcE2e.encodeCode(secret));
      pcKeyCache = null;
      return { fingerprint: await pcE2e.fingerprint(secret) };
    }),
    'pc.unpair': (_, appId) => pcOnly(appId, () => { store.set(PC_CODE, null); pcKeyCache = null; return true; }),
    'pc.list': (_, appId) => pcOnly(appId, async () => {
      const r = await api('/api/pc');
      return { ...r, turns: await Promise.all(r.turns.map(pcOpen)) };
    }),
    'pc.send': ({ text, mode, images }, appId) => pcOnly(appId, () => pcSendChat(String(text || ''), mode ? String(mode) : undefined, Array.isArray(images) ? images : [])),
    'pc.reset': (_, appId) => pcOnly(appId, () => pcCommand({ type: 'reset' })),
    'pc.switch': ({ sessionId }, appId) => pcOnly(appId, () => pcCommand({ type: 'switch', sessionId: String(sessionId || '') })),
    'pc.sessions': (_, appId) => pcOnly(appId, () => pcAsk('sessions')),
    'pc.history': (_, appId) => pcOnly(appId, () => pcAsk('history')),
    'pc.activity': (_, appId) => pcOnly(appId, () => pcAsk('activity')),
    'pc.copy': ({ text }, appId) => pcOnly(appId, async () => { await copyText(String(text ?? '').slice(0, 200000)); return true; }),
    'pc.answer': ({ id, permId, allow }, appId) => pcOnly(appId, async () => {
      const data = await pcE2e.encrypt(await pcKey(), { permId: String(permId), allow: allow === true, ts: Date.now() }, `ans:${id}`);
      return api(`/api/pc/${encodeURIComponent(String(id))}/answer`, { method: 'POST', body: { data } });
    }),
    'pc.cancel': ({ id }, appId) => pcOnly(appId, async () => pcOpen(await api(`/api/pc/${encodeURIComponent(String(id))}/cancel`, { method: 'POST', body: {} }))),
  };
  // 连电脑 Claude 的能力只给系统内置的那个小应用，Agent 做的小应用（包括别人分享来的）都用不了
  const PC_APP = 'pc-claude';
  function pcOnly(appId, fn) {
    if (appId !== PC_APP) throw new Error('只有系统内置的「电脑 Claude」能连接电脑');
    return fn();
  }

  // ---------- 电脑 Claude 的端到端加密（和 helper/e2e.js 同一套算法） ----------
  // 配对码只存在这台手机上（不上传服务器）。服务器只转发密文，读不到内容，也伪造不了指令。
  const PC_CODE = 'pb.pcCode';
  const pcE2e = (() => {
    const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const enc = new TextEncoder();
    const b64 = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
    const unb64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
    return {
      encodeCode(bytes) {
        let bits = 0, value = 0, out = '';
        for (const b of bytes) { value = (value << 8) | b; bits += 8; while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; } }
        if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
        return out.match(/.{1,4}/g).join('-');
      },
      decodeCode(code) {
        const s = String(code).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
        if (s.length !== 26) throw new Error('配对码应为 26 位');
        let bits = 0, value = 0;
        const out = [];
        for (const ch of s) {
          const v = ALPHABET.indexOf(ch);
          if (v < 0) throw new Error('配对码里有无效字符');
          value = (value << 5) | v; bits += 5;
          if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
        }
        return new Uint8Array(out.slice(0, 16));
      },
      async deriveKey(secret) {
        const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('pocketbox-pc-e2e-v1'), info: new Uint8Array() }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      },
      async fingerprint(secret) {
        const h = new Uint8Array(await crypto.subtle.digest('SHA-256', secret));
        return [...h.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
      },
      async encrypt(key, obj, aad) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(JSON.stringify(obj))));
        const all = new Uint8Array(12 + ct.length);
        all.set(iv); all.set(ct, 12);
        return b64(all);
      },
      async decrypt(key, data, aad) {
        const all = unb64(String(data));
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: enc.encode(aad) }, key, all.slice(12));
        return JSON.parse(new TextDecoder().decode(pt));
      },
    };
  })();
  let pcKeyCache = null;
  async function pcKey() {
    if (!crypto.subtle) throw new Error('请在掌盒 App 里使用电脑 Claude（网页版不支持加密）');
    const code = store.get(PC_CODE);
    if (!code) throw new Error('还没和电脑配对');
    return (pcKeyCache ||= await pcE2e.deriveKey(pcE2e.decodeCode(code)));
  }
  const pcId = (prefix) => prefix + [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, '0')).join('');
  // 向电脑要对话列表（sessions）或当前对话的聊天记录（history），电脑直接回，不经过排队
  async function pcAsk(what) {
    const reqId = pcId('l_');
    const r = await api('/api/pc/sessions', { method: 'POST', body: { reqId, data: await pcE2e.encrypt(await pcKey(), { what, ts: Date.now() }, `list-req:${reqId}`) } });
    return pcE2e.decrypt(await pcKey(), r.data, `list-res:${reqId}`);
  }
  async function pcCommand(msg, files) {
    const id = pcId('p_');
    const key = await pcKey();
    const data = await pcE2e.encrypt(key, { ...msg, files: !!files, ts: Date.now() }, `p2c:${id}`);
    const body = { id, data };
    if (files) body.files = await pcE2e.encrypt(key, files, `files:${id}`);
    const r = await api('/api/pc', { method: 'POST', body });
    return { ...r, turn: await pcOpen(r.turn) };
  }
  // 带图片的聊天：原图单独加密存放（电脑处理时取），消息里只带小缩略图给手机显示
  async function pcSendChat(text, mode, images) {
    if (images.length > 20) throw new Error('一次最多发 20 张图片');
    const parsed = images.map((url) => {
      const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(url));
      if (!m) throw new Error('图片格式不支持');
      return { mediaType: m[1], data: m[2], url };
    });
    if (!text.trim() && !parsed.length) throw new Error('说点什么吧');
    const thumbs = await Promise.all(parsed.map((p) => thumbnail(p.url)));
    return pcCommand({ type: 'chat', text, mode, thumbs }, parsed.length ? { images: parsed.map(({ mediaType, data }) => ({ mediaType, data })) } : null);
  }
  // 把图片（地址或 data URL）缩到最长边 maxSize，转成 jpeg data URL
  function shrinkImage(src, maxSize, quality) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }
  function thumbnail(url, size = 160) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, size / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.6));
      };
      img.onerror = () => reject(new Error('图片读不出来'));
      img.src = url;
    });
  }
  // 解开一轮：msg 是手机发的指令，result 是电脑回传的结果；解不开（配对码不对）就标出来
  async function pcOpen(t) {
    const out = { id: t.id, status: t.status, error: t.error, createdAt: t.createdAt, updatedAt: t.updatedAt, msg: null, result: null };
    try {
      const key = await pcKey();
      out.msg = await pcE2e.decrypt(key, t.data, `p2c:${t.id}`);
      if (t.result) out.result = await pcE2e.decrypt(key, t.result, `c2p:${t.id}`);
    } catch { out.locked = true; }
    return out;
  }

  window.addEventListener('message', async (e) => {
    const d = e.data;
    if (!state.current || e.source !== $('#frame').contentWindow || !d || !d.__pb || !d.method || d.run !== state.run) return;
    if (d.method === 'ready') { state.ready = true; return; }
    // 等结果期间换了小应用，结果就不能再发，否则会发到别的小应用手里
    const reply = (msg) => { if (d.run === state.run) post({ id: d.id, ...msg }); };
    // 小应用 id 由容器决定，小应用无法冒充别的小应用读写数据
    const appId = state.current.id;
    const fn = handlers[d.method];
    try {
      if (!fn) throw new Error(`不支持的能力：${d.method}`);
      reply({ result: await fn(d.params || {}, appId) });
    } catch (err) {
      reply({ error: err.message || String(err) });
    }
  });

  // ---------- 实时连接 ----------
  let es;
  function connect() {
    es?.close();
    es = new EventSource(`${API}/api/events?s=${encodeURIComponent(state.token)}`);
    es.addEventListener('hello', () => {
      state.online = true;
      renderStatus();
      loadApps().catch(() => {});
      loadInbox().catch(() => {});
    });
    es.addEventListener('apps', async (e) => {
      const { id, action } = JSON.parse(e.data);
      if (action === 'publish' && !state.apps.some((a) => a.id === id)) state.freshId = id;
      await loadApps();
      if (state.current?.id === id) {
        if (action === 'delete') { closeApp(); toast('该小应用已被删除'); } else { await openApp(id); toast('小应用已更新'); }
      } else if (action === 'publish') {
        const app = state.apps.find((a) => a.id === id);
        if (app) toast(`${app.icon} ${app.name} 已更新`);
      }
    });
    es.addEventListener('data', async (e) => {
      const { id, key } = JSON.parse(e.data);
      if (state.current?.id !== id) return;
      const run = state.run;
      const kv = await api(`/api/kv/${id}`).catch(() => null);
      if (state.run !== run) return;
      if (kv) state.kv = kv;
      post({ event: 'data', payload: { key } });
    });
    es.addEventListener('widget', () => syncWidgets());
    es.addEventListener('request', (e) => {
      const r = JSON.parse(e.data);
      const i = chat.requests.findIndex((x) => x.id === r.id);
      if (i >= 0) chat.requests[i] = r; else chat.requests.unshift(r);
      renderChat();
    });
    es.addEventListener('helper', (e) => { chat.helperOnline = JSON.parse(e.data).online; renderChat(); });
    for (const ev of ['pc', 'pc-status']) {
      es.addEventListener(ev, async (e) => {
        if (state.current?.id !== PC_APP) return;
        const run = state.run;
        const data = JSON.parse(e.data);
        const payload = ev === 'pc' ? await pcOpen(data) : data;
        if (state.run === run) post({ event: ev, payload });
      });
    }
    es.addEventListener('notify', (e) => {
      const msg = JSON.parse(e.data);
      state.inbox = [msg, ...state.inbox];
      renderInbox();
      banner(msg);
    });
    es.onerror = () => { state.online = false; renderStatus(); };
  }

  // ---------- 事件绑定 ----------
  $('#grid').addEventListener('click', (e) => {
    if (desk.suppressClick) { desk.suppressClick = false; return; }
    const del = e.target.closest('[data-del]');
    if (del) return deleteApp(del.dataset.del);
    const t = e.target.closest('.tile');
    if (!t) { if (desk.editing) setEditing(false); return; }
    if (t.dataset.folder) return openFolder(t.dataset.folder);
    if (!desk.editing) openApp(t.dataset.id);
  });
  // 点空白处退出编辑
  $('#view-home').addEventListener('click', (e) => { if (desk.editing && !e.target.closest('.tile, #edit-done')) setEditing(false); });
  $('#inbox').addEventListener('click', (e) => { const m = e.target.closest('.msg'); if (m?.dataset.app) openApp(m.dataset.app); });
  document.querySelector('.tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) switchTab(b.dataset.tab); });
  $('#run-back').addEventListener('click', () => closeApp());
  $('#run-more').addEventListener('click', () => {
    const a = state.current;
    $('#sheet-info').textContent = `${a.icon} ${a.name} · 第 ${a.version} 版 · ${timeText(a.updatedAt)} 更新`;
    for (const b of document.querySelectorAll('#sheet .native-only')) b.hidden = !plugin('HomeScreen');
    for (const b of document.querySelectorAll('#sheet .share-only')) b.hidden = !me?.features?.share;
    $('#sheet').hidden = false;
  });
  $('#sheet').addEventListener('click', async (e) => {
    const act = e.target.dataset.act || (e.target.id === 'sheet' ? 'cancel' : null);
    if (!act) return;
    $('#sheet').hidden = true;
    const id = state.current?.id;
    if (act === 'reload' && id) openApp(id);
    if (act === 'share' && id) openShare(id);
    if (act === 'versions' && id) openVersions(id);
    if (act === 'pin-shortcut' && id) {
      const a = state.current;
      const since = Date.now();
      plugin('HomeScreen').pinShortcut({ id, name: a.name, icon: a.icon })
        .then(() => { toast('请在弹出的提示里确认添加'); checkPinned('shortcut', since); }, () => showPinGuide('shortcut'));
    }
    if (act === 'pin-widget' && id) {
      const widgets = await api('/api/widgets').catch(() => []);
      const mine = widgets.find((w) => w.id === id);
      if (!mine) return toast('这个小应用还没有卡片内容，让 Agent 用 set_widget 或在小应用里调用 pb.widget.set 设置');
      await syncWidgets();
      if (store.get(PIN_WIDGET_UNSUPPORTED) === '1') return showPinGuide('widget');
      const since = Date.now();
      const r = await plugin('HomeScreen').pinWidget({ id, large: mine.widget?.type === 'list' && (mine.widget.items || []).length > 4 }).catch(() => ({ supported: false }));
      if (!r.supported) return showPinGuide('widget');
      toast('请在弹出的提示里确认添加');
      checkPinned('widget', since);
    }
    if (act === 'delete' && id && confirm(`删除「${state.current.name}」及其所有数据？`)) {
      await api(`/api/apps/${id}`, { method: 'DELETE' }).catch((err) => toast(err.message));
    }
  });
  $('#btn-notify').addEventListener('click', async () => {
    if (!window.isSecureContext || !window.Notification) return toast('当前为 http 访问，浏览器不允许系统通知，App 内横幅提醒照常可用');
    await Notification.requestPermission();
    renderStatus();
  });

  // ---------- 分享（内测，只对开通了的账号显示） ----------
  let shareAppId = null, shareUrl = '';
  const SHARE_STATUS = {
    approved: '✅ 已上线，拿到链接的人都能打开',
    pending: '⏳ 正在审核，通过后链接才能打开',
    rejected: '❌ 未通过审核',
    banned: '⛔ 因违规已被下架',
  };
  function renderShare(sh) {
    shareUrl = sh?.url || '';
    const lines = [sh ? (SHARE_STATUS[sh.status] || sh.status) : '还没有分享。'];
    if (sh?.review?.note) lines.push(`说明：${sh.review.note}`);
    else if (sh && sh.status !== 'approved' && sh.review?.reasons?.length) lines.push(`原因：${sh.review.reasons.join('；')}`);
    if (sh?.status === 'approved') lines.push(`${sh.stats.views} 次使用 · ${sh.stats.favorites} 人收藏`);
    if (sh?.outdated) lines.push(`小应用改过了，分享出去的还是第 ${sh.version} 版，点「更新分享」同步。`);
    $('#share-status').textContent = lines.join('\n');
    $('#share-link').textContent = shareUrl;
    $('#share-link-box').hidden = !sh;
    $('#share-copy').hidden = !sh || sh.status !== 'approved';
    $('#share-stop').hidden = !sh;
    $('#share-go').hidden = sh?.status === 'banned';
    $('#share-go').textContent = sh ? '更新分享' : '生成分享链接';
  }
  async function openShare(id) {
    shareAppId = id;
    $('#share-status').textContent = '加载中…';
    $('#share-link-box').hidden = true;
    $('#share-dlg').hidden = false;
    try { renderShare((await api(`/api/apps/${id}/share`)).share); } catch (e) { $('#share-status').textContent = e.message; }
  }
  $('#share-go').addEventListener('click', async () => {
    $('#share-go').disabled = true;
    try {
      const { share } = await api(`/api/apps/${shareAppId}/share`, { method: 'POST', body: {} });
      renderShare(share);
      toast(share.status === 'approved' ? '分享链接已生成' : '已提交审核');
    } catch (e) { $('#share-status').textContent = e.message; }
    finally { $('#share-go').disabled = false; }
  });
  $('#share-copy').addEventListener('click', () => copyText(shareUrl).then(() => toast('链接已复制，可以发到微信了'), (e) => toast(e.message)));
  $('#share-stop').addEventListener('click', async () => {
    if (!confirm('取消后链接会立即失效，已经收藏的人不受影响。确定？')) return;
    try { await api(`/api/apps/${shareAppId}/share`, { method: 'DELETE' }); renderShare(null); toast('已取消分享'); } catch (e) { toast(e.message); }
  });
  $('#share-close').addEventListener('click', () => { $('#share-dlg').hidden = true; });

  // ---------- 历史版本 ----------
  let verAppId = null;
  async function openVersions(id) {
    verAppId = id;
    const box = $('#ver-list');
    box.textContent = '加载中…';
    $('#ver-dlg').hidden = false;
    try {
      const list = await api(`/api/apps/${id}/versions`);
      box.textContent = '';
      list.forEach((v, i) => {
        const row = document.createElement('div');
        row.className = 'ver-row';
        const label = document.createElement('span');
        label.textContent = `第 ${v.version} 版 · ${new Date(v.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
        row.append(label);
        if (i === 0) {
          const cur = document.createElement('em');
          cur.textContent = '当前';
          row.append(cur);
        } else {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = '退回此版';
          btn.dataset.ver = v.version;
          row.append(btn);
        }
        box.append(row);
      });
    } catch (e) { box.textContent = e.message; }
  }
  $('#ver-list').addEventListener('click', async (e) => {
    const v = e.target.dataset?.ver;
    if (!v || !confirm(`把小应用退回到第 ${v} 版的内容？`)) return;
    try {
      const meta = await api(`/api/apps/${verAppId}/restore`, { method: 'POST', body: { version: Number(v) } });
      $('#ver-dlg').hidden = true;
      toast(`已退回，现在是第 ${meta.version} 版`);
    } catch (err) { toast(err.message); }
  });
  $('#ver-close').addEventListener('click', () => { $('#ver-dlg').hidden = true; });

  // ---------- 收藏别人分享的小应用 ----------
  let forkId = null;
  async function showFork(id) {
    forkId = id;
    try {
      const info = await api(`/api/share/${id}`);
      if (info.favorited) { toast('已经收藏过了'); return openApp(info.favorited); }
      if (info.isOwner) return toast('这是你自己分享的小应用');
      $('#fork-title').textContent = `${info.icon} ${info.name}`;
      $('#fork-desc').textContent = info.description || '';
      $('#fork-dlg').hidden = false;
    } catch (e) { toast(e.message); }
  }
  $('#fork-go').addEventListener('click', async () => {
    $('#fork-go').disabled = true;
    try {
      const r = await api(`/api/share/${forkId}/fork`, { method: 'POST', body: {} });
      $('#fork-dlg').hidden = true;
      await loadApps();
      toast(r.already ? '已经收藏过了' : '已收藏到你的掌盒');
      openApp(r.appId);
    } catch (e) { toast(e.message); }
    finally { $('#fork-go').disabled = false; }
  });
  $('#fork-cancel').addEventListener('click', () => { $('#fork-dlg').hidden = true; });

  // ---------- 开通会员（内测：目前只有模拟支付通道） ----------
  let payProduct = null;
  const yuan = (fen) => `¥${(fen / 100).toFixed(fen % 100 ? 2 : 0)}`;
  async function openPay() {
    if (!me?.features?.pay) return;
    try {
      const { products, channels } = await api('/api/pay/products');
      payProduct = products[0]?.key;
      const box = $('#pay-products');
      box.textContent = '';
      for (const p of products) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.key = p.key;
        b.className = p.key === payProduct ? 'on' : '';
        const name = document.createElement('span');
        name.textContent = p.name;
        const price = document.createElement('b');
        price.textContent = yuan(p.amount);
        b.append(name, price);
        box.append(b);
      }
      const ch = $('#pay-channels');
      ch.textContent = '';
      for (const c of channels) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'primary';
        b.dataset.channel = c.key;
        b.textContent = `${c.name}`;
        ch.append(b);
      }
      $('#pay-dlg').hidden = false;
    } catch (e) { toast(e.message); }
  }
  $('#pay-products').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-key]');
    if (!b) return;
    payProduct = b.dataset.key;
    for (const x of document.querySelectorAll('#pay-products button')) x.classList.toggle('on', x === b);
  });
  $('#pay-channels').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-channel]');
    if (!b) return;
    b.disabled = true;
    try {
      const { order, pay } = await api('/api/pay/orders', { method: 'POST', body: { product: payProduct, channel: b.dataset.channel } });
      if (pay.mock) {
        if (!confirm(`【测试】模拟支付 ${order.name} ${yuan(order.amount)}？不会真的扣钱。`)) return;
        await api(`/api/pay/orders/${order.id}/mock-pay`, { method: 'POST', body: {} });
      }
      // 真实通道（微信 / 支付宝）接入后在这里拉起支付，再轮询订单状态
      await loadMe();
      $('#pay-dlg').hidden = true;
      toast('会员已开通');
    } catch (err) { toast(err.message); }
    finally { b.disabled = false; }
  });
  $('#pay-close').addEventListener('click', () => { $('#pay-dlg').hidden = true; });
  $('#btn-plan').addEventListener('click', openPay);

  // ---------- 我的：账号与 MCP 密钥 ----------
  let me = null, keyShown = false;
  function mcpConfig(showKey) {
    const key = showKey ? me.mcpKey : `${me.mcpKey.slice(0, 8)}••••••••`;
    return JSON.stringify({ mcpServers: { pocketbox: { type: 'http', url: me.mcpUrl, headers: { Authorization: `Bearer ${key}` } } } }, null, 2);
  }
  function renderMe() {
    if (!me) return;
    $('#me-phone').textContent = me.phone;
    $('#me-plan').textContent = (me.plan.expiresAt ? `${me.plan.name}（${new Date(me.plan.expiresAt).toLocaleDateString('zh-CN')} 到期）` : me.plan.name) + (me.features?.pay ? (me.plan.key === 'member' ? ' · 续费 ›' : ' · 开通 ›') : '');
    $('#me-count').textContent = `${state.apps.length} / ${me.apps.max}`;
    $('#mcp-config').textContent = mcpConfig(keyShown);
    $('#btn-show').textContent = keyShown ? '隐藏密钥' : '显示密钥';
  }
  async function loadMe() { me = await api('/api/me'); renderMe(); renderExecPick(); }

  // http 页面里 navigator.clipboard 不可用，退回到选中文本复制
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok ? Promise.resolve() : Promise.reject(new Error('复制失败，请长按手动复制'));
  }
  $('#btn-copy').addEventListener('click', () => { if (me) copyText(mcpConfig(true)).then(() => toast('已复制（含密钥）'), (e) => toast(e.message)); });
  $('#btn-show').addEventListener('click', () => { keyShown = !keyShown; renderMe(); });
  $('#btn-rotate').addEventListener('click', async () => {
    if (!confirm('重置后旧密钥立即失效，已配置的 Agent 需要换成新密钥。确定？')) return;
    try { me.mcpKey = (await api('/api/me/mcp-key', { method: 'POST', body: {} })).mcpKey; keyShown = true; renderMe(); toast('密钥已重置'); }
    catch (e) { toast(e.message); }
  });
  $('#btn-logout').addEventListener('click', () => { if (confirm('确定退出登录？')) logout(); });
  $('#btn-delete').addEventListener('click', async () => {
    const input = prompt('注销后账号、所有小应用和数据将被永久删除，无法恢复。\n确认注销请输入：注销');
    if (input === null) return;
    if (input.trim() !== '注销') return toast('输入不正确，未注销');
    try { await api('/api/me', { method: 'DELETE', body: { confirm: '注销' } }); toast('账号已注销'); logout(true); }
    catch (e) { toast(e.message); }
  });

  function logout(local = false) {
    if (!local && state.token) api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    store.set('pb.session', null);
    state.token = null;
    me = null;
    plugin('HomeScreen')?.clearWidgets().catch(() => {});
    keyShown = false;
    // 清掉上一个账号留在页面上的数据，换号登录时不会闪现
    state.apps = [];
    state.inbox = [];
    renderHome();
    renderInbox();
    es?.close();
    closeApp(true);
    $('#shell').hidden = true;
    applyLoginMode();
    $('#login').hidden = false;
  }

  // ---------- 登录 ----------
  const showErr = (msg) => { for (const el of [$('#login-err'), $('#link-err')]) { el.textContent = msg || ''; el.hidden = !msg; } };
  // 个人安装不用手机号：只显示配对码输入框。查不到就按手机号登录显示
  async function applyLoginMode() {
    const { mode } = await fetch(`${API}/api/auth/mode`).then((r) => r.json()).catch(() => ({}));
    $('#link-form').hidden = mode !== 'link';
    $('#login-form').hidden = mode === 'link';
  }
  async function loginWithToken(token) {
    const r = await api('/api/auth/link', { method: 'POST', body: { token } });
    state.token = r.token;
    store.set('pb.session', r.token);
  }
  $('#link-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showErr('');
    const btn = $('#link-btn');
    btn.disabled = true;
    try {
      await loginWithToken($('#link-code').value.replace(/\D/g, ''));
      $('#link-code').value = '';
      start();
    } catch (err) { showErr(err.message); } finally { btn.disabled = false; }
  });
  let countdown;
  $('#send-code').addEventListener('click', async () => {
    showErr('');
    const btn = $('#send-code');
    btn.disabled = true;
    try {
      await api('/api/auth/code', { method: 'POST', body: { phone: $('#phone').value } });
      toast('验证码已发送');
      $('#code').focus();
      let left = 60;
      btn.textContent = `${left} 秒`;
      clearInterval(countdown);
      countdown = setInterval(() => {
        left -= 1;
        if (left <= 0) { clearInterval(countdown); btn.disabled = false; btn.textContent = '重新获取'; }
        else btn.textContent = `${left} 秒`;
      }, 1000);
    } catch (e) {
      btn.disabled = false;
      showErr(e.message);
    }
  });
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showErr('');
    const btn = $('#login-btn');
    btn.disabled = true;
    try {
      const r = await api('/api/auth/login', { method: 'POST', body: { phone: $('#phone').value, code: $('#code').value.trim(), agreed: $('#agree').checked } });
      state.token = r.token;
      store.set('pb.session', r.token);
      $('#code').value = '';
      start();
      if (r.isNew) toast('欢迎！已为你装好几个示例小应用');
    } catch (err) {
      showErr(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- 启动 ----------
  function start() {
    $('#login').hidden = true;
    $('#shell').hidden = false;
    switchTab('home');
    renderHome();
    renderInbox();
    renderStatus();
    connect();
    loadMe().catch(() => {});
    // 冷启动时如果是从桌面图标 / 卡片点进来的，直接打开那个小应用
    if (pendingLink) { const go = pendingLink; pendingLink = null; go(); }
    // 网页版从分享页点「用网页版收藏」进来：/#share/<分享 id>
    const sh = /^#share\/([a-z0-9]{10})$/.exec(location.hash);
    if (sh) { history.replaceState(null, '', location.pathname); showFork(sh[1]); }
    plugin('App')?.getLaunchUrl().then((r) => r?.url && handleLink(r.url)).catch(() => {});
  }
  setInterval(() => { if (state.token) renderHome(); }, 60000);

  // App 里的页面是本地文件，协议链接改成服务器上的公开地址（在系统浏览器里打开）
  if (API) for (const a of document.querySelectorAll('a[href="/terms.html"], a[href="/privacy.html"]')) a.href = API + a.getAttribute('href');

  // ---------- App 内更新：发现新版本 → 下载并校验 → 拉起系统安装 ----------
  let appInfo = null;      // { version, build }
  let pendingUpdate = null;
  let waitingInstallPermission = false;
  async function checkUpdate(manual = false) {
    const app = plugin('App');
    if (!app || !plugin('ApkUpdater')) return manual && toast('网页版无需更新');
    try {
      appInfo = appInfo || await app.getInfo();
      const latest = await fetch(`${API}/api/app/latest`).then((r) => r.json());
      if (!latest.versionCode || latest.versionCode <= Number(appInfo.build)) return manual && toast(`已是最新版本 ${appInfo.version}`);
      pendingUpdate = latest;
      $('#update-title').textContent = `发现新版本 ${latest.versionName}`;
      $('#update-notes').textContent = `${latest.notes}\n\n安装包 ${(latest.size / 1048576).toFixed(1)} MB，当前版本 ${appInfo.version}`;
      $('#update-later').hidden = !!latest.force;
      $('#update-progress').hidden = true;
      $('#update-status').textContent = '';
      $('#update-go').disabled = false;
      $('#update').hidden = false;
    } catch {
      if (manual) toast('检查更新失败，请稍后再试');
    }
  }
  async function runUpdate() {
    const updater = plugin('ApkUpdater');
    if (!pendingUpdate || !updater) return;
    // 安卓 8 起，第一次需要用户允许「安装未知应用」
    if (!(await updater.canInstall()).allowed) {
      $('#update-status').textContent = '请在接下来的设置页里打开「允许安装应用」，然后返回掌盒';
      waitingInstallPermission = true;
      await updater.openInstallSettings();
      return;
    }
    $('#update-go').disabled = true;
    $('#update-later').hidden = true;
    $('#update-progress').hidden = false;
    $('#update-status').textContent = '正在下载…';
    const sub = await updater.addListener('progress', ({ percent }) => {
      if (percent >= 0) { $('#update-bar').style.width = `${percent}%`; $('#update-status').textContent = `正在下载 ${percent}%`; }
    });
    try {
      await updater.downloadAndInstall({ url: pendingUpdate.url, sha256: pendingUpdate.sha256 });
      $('#update-status').textContent = '下载完成，请在系统弹窗里点「安装」';
      $('#update-go').disabled = false;
      $('#update-go').textContent = '重新打开安装';
    } catch (e) {
      $('#update-status').textContent = `更新失败：${e.message}`;
      $('#update-go').disabled = false;
      $('#update-later').hidden = !!pendingUpdate.force;
    } finally {
      sub.remove();
    }
  }
  $('#update-go').addEventListener('click', runUpdate);
  $('#update-later').addEventListener('click', () => { $('#update').hidden = true; });
  $('#btn-version').addEventListener('click', () => checkUpdate(true));
  // 从「允许安装应用」设置页返回后自动继续更新
  plugin('App')?.addListener('resume', () => {
    if (waitingInstallPermission && pendingUpdate) { waitingInstallPermission = false; runUpdate(); }
  });
  plugin('App')?.getInfo().then((info) => {
    appInfo = info;
    const ui = Number(document.querySelector('meta[name="pb-ui"]')?.content) || 0;
    $('#me-version').textContent = `${info.version}${ui ? `（界面 ${ui}）` : ''} · 检查更新`;
  }).catch(() => {});

  // ---------- 首次启动隐私同意：同意之前不发任何请求 ----------
  const CONSENT_VERSION = '1';
  // 安装时给的一次性登录链接：/#login/<令牌>。先从地址栏去掉，再拿去换登录状态
  async function loginByLink() {
    const m = /^#login\/([\w-]{43})$/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname);
    try { await loginWithToken(m[1]); } catch (e) { if (!state.token) showErr(e.message); }
  }
  async function boot() {
    $('#consent').hidden = true;
    await loginByLink();
    if (state.token) start(); else { await applyLoginMode(); $('#login').hidden = false; }
    // 有新安装包就提示安装；没有的话再看界面有没有热更新
    checkUpdate().then(() => { if (!pendingUpdate) checkUiUpdate(); });
  }

  // ---------- 界面热更新：后台下载新界面，下次打开生效（原生能力没变时不用重装安装包） ----------
  const UI_VERSION = Number(document.querySelector('meta[name="pb-ui"]')?.content) || 0;
  async function checkUiUpdate() {
    const lu = plugin('LiveUpdate');
    if (!lu) return;
    try {
      appInfo = appInfo || await plugin('App').getInfo();
      const latest = await fetch(`${API}/api/ui/latest`).then((r) => r.json());
      const st = await lu.status();
      if (!latest.version || latest.version <= UI_VERSION || Number(appInfo.build) < latest.minNative) return;
      if (String(latest.version) === st.bad || String(latest.version) === st.pending) return;
      await lu.download({ url: latest.url, sha256: latest.sha256, version: String(latest.version) });
      toast('掌盒已在后台更新，下次打开生效');
    } catch { /* 热更新失败不影响使用，下次再试 */ }
  }
  $('#consent-yes').addEventListener('click', () => { store.set('pb.consent', CONSENT_VERSION); boot(); });
  $('#consent-no').addEventListener('click', () => { $('#consent-main').hidden = true; $('#consent-refused').hidden = false; });
  $('#consent-back').addEventListener('click', () => { $('#consent-refused').hidden = true; $('#consent-main').hidden = false; });
  $('#consent-exit').addEventListener('click', () => {
    const app = window.Capacitor?.Plugins?.App;
    if (app) app.exitApp(); else toast('请关闭此页面');
  });
  if (store.get('pb.consent') === CONSENT_VERSION) boot(); else $('#consent').hidden = false;

  // 脚本能执行到这里，说明这版界面能正常启动：告诉原生“确认可用”，否则下次打开会退回旧界面
  plugin('LiveUpdate')?.confirm().catch(() => {});
})();

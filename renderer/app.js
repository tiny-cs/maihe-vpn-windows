// 麦禾 VPN — Windows 版渲染层（纯前端 JS，不直接访问 Node）
// 节点解析、订阅拉取、测速探针都在主进程（经 preload 的 window.maihe 调 IPC）；
// 连接/断开、sing-box 启动、持久化也都走 preload。
// 节点模型：groupId（free 预留 / 订阅 URL / manual-<时间戳>）、alias（改名）、
// latencyMs（-1 未测 / -2 测过不通 / >=0 延迟毫秒，与安卓 v29 同一约定）。
'use strict';

const DEFAULT_SERVER = 'cs334-site.pages.dev';

// ---------- 不内置节点 ----------
// 程序里不写任何 UUID：新用户第一次打开列表是空的，自己粘贴 VLESS 链接、
// 导入订阅或手动添加节点。已导入的节点存在本机，覆盖安装也不会丢。
const MB = 1024 * 1024;
const DAILY_FREE = 500 * MB;
const MONTHLY_FREE = 10 * 1024 * MB;

const $ = (id) => document.getElementById(id);

// ---------- 渲染层报错上报 Sentry ----------
// 渲染层不能直接 require Sentry，经 preload 转发到主进程上报；
// 上报前主进程会脱敏（UUID、节点链接、Windows 用户名都不发）。
function forwardRendererError(message, stack) {
  try {
    if (window.maihe && window.maihe.reportError) window.maihe.reportError(message, stack || '');
  } catch (_) { /* 上报失败不影响界面 */ }
}
window.addEventListener('error', (e) => {
  forwardRendererError(e.message || 'window error', (e.error && e.error.stack) || '');
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  forwardRendererError('unhandled rejection: ' + (r && r.message ? r.message : String(r)), (r && r.stack) || '');
});

let nodes = [];
let subscriptions = []; // [{ url, host, customName, addedAt, lastRefreshedAt, autoUpdate }]
let uiState = { collapsedGroups: [], groupNames: {} };
let currentNodeId = null;
let vpnState = { state: 'disconnected', node: null, error: '', sessionBytes: { up: 0, down: 0 }, speed: { upBps: 0, downBps: 0 }, connectedMs: 0 };
let lastUpdate = null;   // 上一次收到的更新状态（连接切换时会重建 vpnState，用它兜底）
let lastVersion = '';
let quota = null;
let ipBefore = '';
let timer = null;

// ---------- 工具 ----------
function fmtBytes(b) {
  if (!b || b <= 0) return '0 B';
  if (b < MB) return Math.round(b / 1024) + ' KB';
  if (b < 1024 * MB) return (b / MB).toFixed(1) + ' MB';
  return (b / (1024 * MB)).toFixed(2) + ' GB';
}
function fmtSpeed(bps) {
  if (!bps || bps <= 0) return '0 KB/s';
  if (bps < MB) return (bps / 1024).toFixed(1) + ' KB/s';
  return (bps / MB).toFixed(2) + ' MB/s';
}
function fmtDuration(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function todayKey(d) { const t = d || new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); }
function monthKey(d) { const t = d || new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0'); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtGroupTime(ts) {
  const d = new Date(ts);
  return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' +
    String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function truncateUrl(url) { const u = String(url || ''); return u.length > 24 ? u.slice(0, 24) + '…' : u; }
function subscriptionHost(url) { try { return new URL(url).host; } catch (_) { return ''; } }

// ---------- 手动添加表单用的空节点（解析走主进程的 src/nodeParser.js） ----------
function baseNode(type, name) {
  return { id: 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8), name: name || '', type, server: '', port: 443, uuid: '', password: '', alterId: 0, security: 'tls', network: 'ws', wsPath: '/', wsHost: '', sni: '', alpn: '', flow: '', method: '', createdAt: Date.now() };
}
function displayName(n) { return (n.alias && n.alias.trim()) || n.name || (n.server + ':' + n.port); }

// ---------- 额度（本地） ----------
function normalizeQuota(q) {
  const out = Object.assign({ day: todayKey(), dayUsed: 0, month: monthKey(), monthUsed: 0, pro: false, updatedAt: Date.now() }, q || {});
  if (out.day !== todayKey()) { out.day = todayKey(); out.dayUsed = 0; }
  if (out.month !== monthKey()) { out.month = monthKey(); out.monthUsed = 0; }
  return out;
}
function normalizeUiState(s) {
  const out = { collapsedGroups: [], groupNames: {} };
  if (s && Array.isArray(s.collapsedGroups)) out.collapsedGroups = s.collapsedGroups.filter((x) => typeof x === 'string');
  if (s && s.groupNames && typeof s.groupNames === 'object') out.groupNames = s.groupNames;
  return out;
}
async function saveQuota() { try { await window.maihe.quotaSave(quota); } catch (_) { /* 忽略 */ } }
function settleSession(bytes) {
  if (!quota) quota = normalizeQuota(null);
  const total = (bytes && (bytes.up + bytes.down)) || 0;
  if (total > 0) { quota.dayUsed += total; quota.monthUsed += total; quota.updatedAt = Date.now(); saveQuota(); renderQuota(); }
}

// ---------- 持久化 ----------
async function saveNodes() { try { await window.maihe.nodesSave(nodes); } catch (_) { /* 忽略 */ } }
async function saveSubscriptions() { try { await window.maihe.subscriptionsSave(subscriptions); } catch (_) { /* 忽略 */ } }
async function saveUiState() { try { await window.maihe.uiStateSave(uiState); } catch (_) { /* 忽略 */ } }

// ---------- 分组 ----------
function groupTimestamp(groupId) {
  if (groupId === 'manual-legacy') return 0;
  const m = /^manual-(\d+)$/.exec(groupId || '');
  return m ? parseInt(m[1], 10) : 0;
}
function groupTitle(groupId) {
  const sub = subscriptions.find((s) => s.url === groupId);
  if (sub) return sub.customName || sub.host || truncateUrl(sub.url);
  if (groupId === 'manual-legacy') return '手动导入（旧数据）';
  if (groupId === 'free') return '免费节点';
  if (uiState.groupNames[groupId]) return uiState.groupNames[groupId];
  const ts = groupTimestamp(groupId);
  if (ts) return '手动导入 ' + fmtGroupTime(ts);
  return '手动导入';
}
function orderedGroups() {
  const ids = [];
  for (const n of nodes) { if (n.groupId && !ids.includes(n.groupId)) ids.push(n.groupId); }
  // 订阅组按首次出现顺序（subscriptions.json 的顺序），手动批次按导入时间
  const subIds = subscriptions.map((s) => s.url).filter((id) => ids.includes(id));
  const manualIds = ids.filter((id) => !subscriptions.some((s) => s.url === id))
    .sort((a, b) => groupTimestamp(a) - groupTimestamp(b));
  return subIds.concat(manualIds);
}
function firstNodeInDisplayOrder() {
  for (const gid of orderedGroups()) {
    const m = nodes.find((n) => n.groupId === gid);
    if (m) return m;
  }
  return nodes.length ? nodes[0] : null;
}
function latencyClass(n) {
  if (typeof n.latencyMs !== 'number' || n.latencyMs < 0) return 'latency-grey';
  if (n.latencyMs < 500) return 'latency-green';
  if (n.latencyMs <= 1000) return 'latency-orange';
  return 'latency-red';
}
function latencyText(n) {
  if (typeof n.latencyMs === 'number' && n.latencyMs >= 0) return n.latencyMs + ' ms';
  if (n.latencyMs === -2) return '超时';
  return '未测速';
}
// 只改显示、不改存储顺序：可用按延迟升序在上，未测保持原顺序居中，不通沉底
function sortNodesForDisplay(members) {
  const usable = members.filter((n) => typeof n.latencyMs === 'number' && n.latencyMs >= 0)
    .sort((a, b) => a.latencyMs - b.latencyMs);
  const untested = members.filter((n) => !(typeof n.latencyMs === 'number') || n.latencyMs === -1);
  const failed = members.filter((n) => n.latencyMs === -2);
  return usable.concat(untested, failed);
}

// ---------- 弹窗（确认 / 输入 / 更多共用一个） ----------
function showModal(title, bodyHtml) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  const btns = $('modalButtons');
  btns.innerHTML = '';
  $('modalOverlay').hidden = false;
  return btns;
}
function closeModal() { $('modalOverlay').hidden = true; }
function addModalButton(label, primary, onClick) {
  const b = document.createElement('button');
  b.className = 'btn ' + (primary ? 'btn-primary' : 'btn-secondary');
  b.textContent = label;
  b.addEventListener('click', onClick);
  $('modalButtons').appendChild(b);
  return b;
}
function showConfirm(message) {
  return new Promise((resolve) => {
    showModal('确认', '<div class="modal-text">' + esc(message) + '</div>');
    addModalButton('取消', false, () => { closeModal(); resolve(false); });
    addModalButton('确定', true, () => { closeModal(); resolve(true); });
  });
}
function showTextPrompt(title, initialValue, placeholder) {
  return new Promise((resolve) => {
    showModal(title, '<input id="modalInput" type="text" placeholder="' + esc(placeholder || '') + '" />');
    const input = $('modalInput');
    input.value = initialValue || '';
    setTimeout(() => input.focus(), 0);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const v = input.value; closeModal(); resolve(v); } });
    addModalButton('取消', false, () => { closeModal(); resolve(null); });
    addModalButton('确定', true, () => { const v = input.value; closeModal(); resolve(v); });
  });
}

// ---------- 渲染 ----------
function renderStatus() {
  const pill = $('statusPill');
  const label = $('connectLabel');
  const shield = $('shieldBtn');
  const err = $('errorLine');
  const map = {
    disconnected: ['未连接', 'pill pill-off', '点盾牌连接'],
    connecting: ['连接中…', 'pill pill-ing', '正在连接…'],
    connected: ['已连接', 'pill pill-on', '已连接 · 点盾牌断开'],
    failed: ['连接失败', 'pill pill-fail', '连接失败 · 点盾牌重试'],
  };
  const item = map[vpnState.state] || map.disconnected;
  pill.textContent = item[0]; pill.className = item[1]; label.textContent = item[2];
  shield.classList.toggle('connected', vpnState.state === 'connected');
  if (vpnState.error) { err.hidden = false; err.textContent = vpnState.error; }
  else err.hidden = true;

  // 系统代理自动设置状态：连上且自动设置成功才显示已自动设置。
  const pl = $('proxyLine');
  if (pl) {
    if (vpnState.state === 'connected' && vpnState.systemProxy === 'on') {
      pl.textContent = '系统代理已自动设为 127.0.0.1:2080，断开后自动恢复。';
    } else if (vpnState.state === 'connected' && vpnState.systemProxy === 'failed') {
      pl.textContent = '系统代理自动设置失败，请点上面按钮手动设为 127.0.0.1:2080。';
    } else {
      pl.textContent = '';
    }
  }

  const cur = nodes.find((n) => n.id === currentNodeId) || vpnState.node;
  // vpnState.node 是主进程发来的简版对象，没有延迟；用节点列表里的完整对象取延迟。
  const curFull = (cur && cur.id) ? (nodes.find((n) => n.id === cur.id) || cur) : cur;
  $('currentNodeName').textContent = cur ? displayName(cur) : '未选择节点';
  $('currentNodeMeta').textContent = cur ? (cur.type.toUpperCase() +
    (curFull.latencyMs >= 0 ? ' · ' + curFull.latencyMs + ' ms' : (curFull.latencyMs === -2 ? ' · 超时' : ''))) : '请先在下方添加你的节点';
  const sp = vpnState.speed || { upBps: 0, downBps: 0 };
  const sb = vpnState.sessionBytes || { up: 0, down: 0 };
  $('speedLine').textContent = vpnState.state === 'connected'
    ? '↓ ' + fmtSpeed(sp.downBps) + ' / ↑ ' + fmtSpeed(sp.upBps) + '（sing-box Clash API 实时统计；若显示 0，见 README 故障排查）'
    : '↓ -- / ↑ --';
  $('sessionLine').textContent = '本次流量：↓ ' + fmtBytes(sb.down) + ' · ↑ ' + fmtBytes(sb.up) + ' · 已连接 ' + fmtDuration(vpnState.connectedMs || 0);
  renderUpdate();
}
// ---------- 首页更新状态 ----------
function renderUpdate() {
  const line = $('updateLine');
  const restartBtn = $('btnRestartUpdate');
  if (!line) return;
  if (vpnState.update) lastUpdate = vpnState.update;
  if (vpnState.version) lastVersion = vpnState.version;
  const u = lastUpdate;
  const ver = lastVersion;
  if (!u) {
    line.textContent = ver ? '当前版本 ' + ver + ' · 点击“检查更新”手动检查' : '点击“检查更新”手动检查';
    if (restartBtn) restartBtn.hidden = true;
    return;
  }
  switch (u.state) {
    case 'checking': line.textContent = '正在检查更新…'; break;
    case 'up-to-date': line.textContent = '已是最新版' + (ver ? '（' + ver + '）' : '') + '。'; break;
    case 'available': line.textContent = '发现新版' + (u.version ? ' ' + u.version : '') + '，正在下载…'; break;
    case 'downloading': line.textContent = '正在下载新版…' + (u.progress ? ' ' + u.progress + '%' : ''); break;
    case 'downloaded': line.textContent = '新版' + (u.version ? ' ' + u.version : '') + '已下载好，点下面按钮重启安装。'; break;
    case 'error': line.textContent = '检查更新失败' + (u.error ? '：' + u.error : '') + '，点“检查更新”重试。'; break;
    case 'dev': line.textContent = '开发版不检查更新。'; break;
    default: line.textContent = ver ? '当前版本 ' + ver + ' · 点击“检查更新”手动检查' : '点击“检查更新”手动检查';
  }
  if (restartBtn) restartBtn.hidden = u.state !== 'downloaded';
  const av = $('aboutVersionLine');
  if (av && ver) av.textContent = '版本 ' + ver + ' · Electron + sing-box · Windows 11';
}
function renderQuota() {
  if (!quota) quota = normalizeQuota(null);
  const used = quota.pro ? 0 : quota.dayUsed;
  $('quotaBar').style.width = quota.pro ? '0%' : Math.min(100, Math.round((used / DAILY_FREE) * 100)) + '%';
  $('quotaLine').textContent = quota.pro
    ? 'Pro（本地占位）：应用内不限流量 * 后端仍是 3 个免费节点'
    : '今日已用 ' + fmtBytes(quota.dayUsed) + ' / 500 MB · 本月已用 ' + fmtBytes(quota.monthUsed) + ' / 10 GB';
  $('proState').textContent = quota.pro ? '当前：Pro（本地占位，未收费）' : '当前：免费版';
}
function nodeRowHtml(n) {
  const cur = n.id === currentNodeId;
  const cls = 'node-item' + (n.latencyMs === -2 ? ' unavailable' : '');
  return '<div class="' + cls + '" data-id="' + esc(n.id) + '">'
    + '<div class="node-info"><strong>' + esc(displayName(n)) + '</strong>'
    + (cur ? ' <span class="badge">已选中</span>' : '')
    + '</div><span class="latency ' + latencyClass(n) + '">' + esc(latencyText(n)) + '</span>'
    + '<button class="btn btn-secondary btn-small" data-act="more" data-id="' + esc(n.id) + '">更多</button></div>';
}
function renderNodes() {
  const box = $('nodeList');
  const refreshBtn = $('btnRefreshSubs');
  if (refreshBtn) refreshBtn.style.display = subscriptions.length ? '' : 'none';
  if (!nodes.length) { box.innerHTML = '<div class="empty">还没有节点。先粘贴你的 VLESS 链接，或导入订阅。</div>'; return; }
  let html = '';
  for (const gid of orderedGroups()) {
    const members = nodes.filter((n) => n.groupId === gid);
    if (!members.length) continue;
    const collapsed = uiState.collapsedGroups.includes(gid);
    const tested = members.filter((n) => typeof n.latencyMs === 'number' && n.latencyMs !== -1);
    const usable = members.filter((n) => typeof n.latencyMs === 'number' && n.latencyMs >= 0).length;
    const countText = '共 ' + members.length + ' 个' + (tested.length ? ' · 可用 ' + usable + '/' + members.length : '');
    const sub = subscriptions.find((s) => s.url === gid) || null;
    html += '<div class="group-card"><div class="group-header" data-group="' + esc(gid) + '">'
      + '<div class="group-title">' + esc(groupTitle(gid)) + ' <span class="group-count">' + esc(countText) + '</span></div>'
      + '<div class="group-actions">'
      + (sub ? '<button class="btn btn-small" data-gact="refresh" data-group="' + esc(gid) + '">刷新</button>' : '')
      + ((sub && sub.autoUpdate === false) ? '<button class="btn btn-small" data-gact="reenable" data-group="' + esc(gid) + '">恢复自动更新</button>' : '')
      + '<button class="btn btn-small" data-gact="rename" data-group="' + esc(gid) + '">改名</button>'
      + '<button class="btn btn-small group-x" data-gact="delete" data-group="' + esc(gid) + '" title="删除整组">×</button>'
      + '<span class="group-chevron">' + (collapsed ? '▸' : '▾') + '</span>'
      + '</div></div>';
    if (!collapsed) {
      html += '<div class="group-body">';
      let failedStarted = false;
      for (const n of sortNodesForDisplay(members)) {
        if (n.latencyMs === -2 && !failedStarted) { html += '<div class="unavailable-label">不可用</div>'; failedStarted = true; }
        html += nodeRowHtml(n);
      }
      html += '</div>';
    }
    html += '</div>';
  }
  box.innerHTML = html;
  box.querySelectorAll('.group-header').forEach((h) => {
    h.addEventListener('click', () => { toggleGroupCollapse(h.getAttribute('data-group')); });
  });
  box.querySelectorAll('.group-actions button').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const gid = b.getAttribute('data-group');
      const act = b.getAttribute('data-gact');
      if (act === 'refresh') refreshSubscription(gid, false);
      if (act === 'rename') renameGroup(gid);
      if (act === 'delete') deleteGroup(gid);
      if (act === 'reenable') reenableSubscription(gid);
    });
  });
  box.querySelectorAll('.node-item').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      currentNodeId = row.getAttribute('data-id');
      renderAll();
    });
  });
  box.querySelectorAll('button[data-act="more"]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const n = nodes.find((x) => x.id === b.getAttribute('data-id'));
      if (n) showNodeMore(n);
    });
  });
}
function renderAll() { renderStatus(); renderQuota(); renderNodes(); }

async function toggleGroupCollapse(gid) {
  const i = uiState.collapsedGroups.indexOf(gid);
  if (i >= 0) uiState.collapsedGroups.splice(i, 1);
  else uiState.collapsedGroups.push(gid);
  await saveUiState();
  renderNodes();
}

// ---------- 更多 / 改名 / 删除 ----------
function showNodeMore(node) {
  const detail = esc(node.type.toUpperCase()) + ' · ' + esc(latencyText(node));
  showModal(displayName(node), '<div class="modal-text">' + detail + '</div>');
  addModalButton('设为当前', false, () => { currentNodeId = node.id; closeModal(); renderAll(); });
  const testBtn = addModalButton('测速', false, async () => {
    testBtn.disabled = true; testBtn.textContent = '测速中…';
    await testLatency(node.id);
    closeModal(); renderAll();
  });
  addModalButton('改名', false, async () => { closeModal(); await renameNode(node); });
  addModalButton('删除', false, async () => { closeModal(); await deleteNode(node.id); });
  addModalButton('关闭', true, () => { closeModal(); });
}
async function renameNode(node) {
  const v = await showTextPrompt('节点改名', node.alias || '', '输入新名字，留空恢复原名');
  if (v === null) return;
  node.alias = v.trim();
  await saveNodes(); renderAll();
}
async function renameGroup(groupId) {
  const sub = subscriptions.find((s) => s.url === groupId) || null;
  const current = sub ? (sub.customName || '') : (uiState.groupNames[groupId] || '');
  const v = await showTextPrompt('组改名', current, '输入组名，留空恢复默认');
  if (v === null) return;
  const name = v.trim();
  if (sub) { sub.customName = name; await saveSubscriptions(); }
  else {
    if (name) uiState.groupNames[groupId] = name;
    else delete uiState.groupNames[groupId];
    await saveUiState();
  }
  renderAll();
}
async function deleteNode(id) {
  const n = nodes.find((x) => x.id === id);
  if (!n) return;
  if (!(await showConfirm('确定删除节点「' + displayName(n) + '」吗？'))) return;
  if (vpnState.state === 'connected' && vpnState.node && vpnState.node.id === id) {
    const res = await window.maihe.vpnDisconnect();
    settleSession(res && res.sessionBytes);
    vpnState = await window.maihe.vpnStatus();
  }
  nodes = nodes.filter((x) => x.id !== id);
  if (currentNodeId === id) {
    const first = firstNodeInDisplayOrder();
    currentNodeId = first ? first.id : null;
  }
  await saveNodes(); renderAll();
}
async function deleteGroup(groupId) {
  const members = nodes.filter((n) => n.groupId === groupId);
  if (!members.length) return;
  const sub = subscriptions.find((s) => s.url === groupId) || null;
  const msg = '确定删除整组「' + groupTitle(groupId) + '」吗？共 ' + members.length + ' 个节点。' +
    (sub ? '同时取消自动更新。' : '');
  if (!(await showConfirm(msg))) return;
  if (vpnState.state === 'connected' && vpnState.node && members.some((n) => n.id === vpnState.node.id)) {
    const res = await window.maihe.vpnDisconnect();
    settleSession(res && res.sessionBytes);
    vpnState = await window.maihe.vpnStatus();
  }
  nodes = nodes.filter((n) => n.groupId !== groupId);
  if (sub) subscriptions = subscriptions.filter((s) => s.url !== groupId);
  delete uiState.groupNames[groupId];
  uiState.collapsedGroups = uiState.collapsedGroups.filter((g) => g !== groupId);
  if (currentNodeId && !nodes.find((n) => n.id === currentNodeId)) {
    const first = firstNodeInDisplayOrder();
    currentNodeId = first ? first.id : null;
  }
  await saveNodes(); await saveSubscriptions(); await saveUiState(); renderAll();
}

// ---------- 测速（主进程 TCP 直连探针） ----------
async function testLatency(id) {
  const n = nodes.find((x) => x.id === id);
  if (!n) return;
  const btn = $('btnTestCurrent');
  if (btn) { btn.disabled = true; btn.textContent = '测速中…'; }
  try {
    const res = await window.maihe.nodeTest({ server: n.server, port: n.port });
    n.latencyMs = (res && res.ok && typeof res.latencyMs === 'number') ? res.latencyMs : -2;
  } catch (_) { n.latencyMs = -2; }
  finally { if (btn) { btn.disabled = false; btn.textContent = '测速'; } }
  await saveNodes();
  renderAll();
}
let testAllRunning = false;
let testAllCancelRequested = false;
async function runTestAllNodes(onProgress) {
  // 返回 { cancelled }；取消时恢复测速前快照，本次结果不保存
  const snapshot = new Map(nodes.map((n) => [n.id, n.latencyMs]));
  testAllRunning = true;
  let result = { cancelled: false };
  const off = window.maihe.onNodeTestProgress((p) => {
    const n = nodes.find((x) => x.id === p.id);
    if (n) n.latencyMs = p.latencyMs;
    if (onProgress) onProgress(p);
    renderNodes();
  });
  try {
    const res = await window.maihe.nodeTestAllStart(nodes.map((n) => ({ id: n.id, server: n.server, port: n.port })));
    result = { cancelled: !!(res && res.cancelled) };
    if (res && Array.isArray(res.results)) {
      for (const r of res.results) {
        const n = nodes.find((x) => x.id === r.id);
        if (n) n.latencyMs = r.latencyMs;
      }
    }
  } catch (_) { result = { cancelled: testAllCancelRequested }; }
  finally {
    if (off) off();
    testAllRunning = false;
  }
  if (result.cancelled) {
    for (const n of nodes) { if (snapshot.has(n.id)) n.latencyMs = snapshot.get(n.id); }
  } else {
    await saveNodes();
  }
  return result;
}
async function testAllFromToolbar() {
  if (testAllRunning) {
    // 测速中再点就是取消
    testAllCancelRequested = true;
    try { await window.maihe.nodeTestAllCancel(); } catch (_) { /* 忽略 */ }
    return;
  }
  testAllCancelRequested = false;
  const btn = $('btnTestAll');
  if (!nodes.length) { await window.maihe.showMessage({ message: '还没有节点，请先添加节点。' }); return; }
  await runTestAllNodes((p) => {
    if (btn) btn.textContent = '测速中 ' + p.done + '/' + p.total;
  });
  if (btn) btn.textContent = '全部测速';
  renderAll();
}
async function autoSelect() {
  if (!nodes.length) { await window.maihe.showMessage({ message: '还没有节点，请先添加节点。' }); return; }
  if (testAllRunning) return;
  await runTestAllNodes(null);
  renderAll();
  const best = nodes.filter((n) => typeof n.latencyMs === 'number' && n.latencyMs >= 0)
    .sort((a, b) => a.latencyMs - b.latencyMs)[0];
  if (best) {
    currentNodeId = best.id; renderAll();
    await window.maihe.showMessage({ message: '已选最快节点：' + displayName(best) + '（' + best.latencyMs + ' ms）' });
  } else {
    await window.maihe.showMessage({ message: '没有可用的节点。' });
  }
}
async function checkIp() {
  $('ipLine').textContent = '出口 IP：检测中…';
  try {
    const r = await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(8000) });
    const t = await r.text();
    const ip = (t.match(/ip=([^\n]+)/) || [])[1] || '未知';
    const loc = (t.match(/loc=([^\n]+)/) || [])[1] || '';
    $('ipLine').textContent = '出口 IP：' + ip + (loc ? '（' + loc + '）' : '') + (ipBefore ? ' · 连接前：' + ipBefore : '');
    if (!ipBefore) ipBefore = ip;
  } catch (_) { $('ipLine').textContent = '出口 IP：检测失败，请检查网络。'; }
}

// ---------- 订阅 ----------
function upsertSubscription(url) {
  let sub = subscriptions.find((s) => s.url === url);
  if (!sub) {
    sub = { url, host: subscriptionHost(url) || truncateUrl(url), customName: '', addedAt: Date.now(), lastRefreshedAt: 0, autoUpdate: true };
    subscriptions.push(sub);
  }
  return sub;
}
function importSubscriptionNodes(url, imported) {
  // 重复导入同一订阅：按“服务器+端口+UUID”去重替换；
  // 显式保留旧节点的 id / alias / groupId / latencyMs，只更新其余字段
  let added = 0, updated = 0;
  for (const n of imported) {
    const idx = nodes.findIndex((x) => x.server === n.server && x.port === n.port && x.uuid === n.uuid);
    if (idx >= 0) {
      const old = nodes[idx];
      nodes[idx] = Object.assign({}, old, n, {
        id: old.id, alias: old.alias || '', groupId: old.groupId,
        latencyMs: (typeof old.latencyMs === 'number' ? old.latencyMs : -1), createdAt: old.createdAt,
      });
      updated += 1;
    } else {
      n.groupId = url;
      n.alias = '';
      n.latencyMs = -1;
      nodes.push(n);
      added += 1;
    }
  }
  return { added, updated };
}
async function refreshSubscription(url, silent) {
  const sub = subscriptions.find((s) => s.url === url);
  if (!sub) return false;
  try {
    const fetched = await window.maihe.subscriptionFetch(url);
    if (!fetched || !fetched.ok) {
      if (!silent) await window.maihe.showMessage({ message: '订阅刷新失败：' + ((fetched && fetched.error) || '下载失败') });
      return false;
    }
    const parsed = await window.maihe.nodeParseSubscription(fetched.text);
    if (!parsed || !parsed.ok) {
      if (!silent) await window.maihe.showMessage({ message: '订阅解析失败。' });
      return false;
    }
    const res = importSubscriptionNodes(url, parsed.nodes || []);
    sub.lastRefreshedAt = Date.now();
    await saveSubscriptions(); await saveNodes(); renderAll();
    if (!silent) await window.maihe.showMessage({ message: '刷新成功：新增 ' + res.added + ' 个，更新 ' + res.updated + ' 个。' });
    return true;
  } catch (e) {
    if (!silent) await window.maihe.showMessage({ message: '订阅刷新失败：' + (e && e.message ? e.message : String(e)) });
    return false;
  }
}
async function refreshAllSubscriptions() {
  if (!subscriptions.length) return;
  let okCount = 0;
  for (const sub of subscriptions.slice()) {
    if (await refreshSubscription(sub.url, true)) okCount += 1;
  }
  renderAll();
  await window.maihe.showMessage({ message: okCount === subscriptions.length ? '订阅全部刷新成功。' : '订阅刷新完成：' + okCount + '/' + subscriptions.length + ' 个成功。' });
}
async function autoUpdateSubscriptions() {
  // 启动自动更新：autoUpdate 且 6 小时内没刷过才拉一次，失败静默
  const now = Date.now();
  for (const sub of subscriptions.slice()) {
    if (sub.autoUpdate === false) continue;
    if (sub.lastRefreshedAt && now - sub.lastRefreshedAt < 6 * 3600 * 1000) continue;
    await refreshSubscription(sub.url, true);
  }
}
async function cancelSubscription(url) {
  const sub = subscriptions.find((s) => s.url === url);
  if (!sub) return;
  sub.autoUpdate = false;
  await saveSubscriptions(); renderAll();
}
async function reenableSubscription(url) {
  const sub = subscriptions.find((s) => s.url === url);
  if (!sub) return;
  sub.autoUpdate = true;
  await saveSubscriptions(); renderAll();
  await refreshSubscription(url, true);
}

// ---------- 导出（Clash / Quantumult X） ----------
// 格式与安卓版 ConfigExporter.kt 保持一致，不自己发明格式。
// 拦截规则：按 host 认麦禾免费节点——用户若把 3 个免费节点链接又粘贴导入了，
// 导出时按 host 拦下，不导出去。3 个 host 已由用户从手机 App「更多」弹窗逐个确认。
const MAIHE_FREE_HOSTS = ['maihe-free1.pages.dev', 'maihe-free2.pages.dev', 'maihe-free3.pages.dev'];
function exportableNodes() {
  return nodes.filter((n) => !MAIHE_FREE_HOSTS.includes(String(n.server || '').toLowerCase()));
}
function yamlQ(s) { return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }
function clashWsLines(n) {
  if (n.network !== 'ws') return '';
  let out = '    network: ws\n    ws-opts:\n      path: ' + yamlQ(n.wsPath || '/') + '\n';
  const host = n.wsHost || n.sni || '';
  if (host) out += '      headers:\n        Host: ' + yamlQ(host) + '\n';
  return out;
}
function toClashYaml(list) {
  let out = '# 麦禾 VPN 导出（Clash）\nproxies:\n';
  for (const n of list) {
    const name = displayName(n);
    const tls = n.security === 'tls';
    out += '  - name: ' + yamlQ(name) + '\n';
    if (n.type === 'vless') {
      out += '    type: vless\n    server: ' + yamlQ(n.server) + '\n    port: ' + n.port + '\n    uuid: ' + yamlQ(n.uuid) + '\n    tls: ' + tls + '\n';
      if (tls && n.sni) out += '    servername: ' + yamlQ(n.sni) + '\n';
      out += clashWsLines(n);
    } else if (n.type === 'vmess') {
      out += '    type: vmess\n    server: ' + yamlQ(n.server) + '\n    port: ' + n.port + '\n    uuid: ' + yamlQ(n.uuid) + '\n    alterId: ' + (n.alterId || 0) + '\n    cipher: auto\n    tls: ' + tls + '\n';
      if (tls && n.sni) out += '    servername: ' + yamlQ(n.sni) + '\n';
      out += clashWsLines(n);
    } else if (n.type === 'trojan') {
      out += '    type: trojan\n    server: ' + yamlQ(n.server) + '\n    port: ' + n.port + '\n    password: ' + yamlQ(n.password || n.uuid) + '\n';
      if (n.sni) out += '    sni: ' + yamlQ(n.sni) + '\n';
    } else if (n.type === 'ss') {
      out += '    type: ss\n    server: ' + yamlQ(n.server) + '\n    port: ' + n.port + '\n    cipher: ' + yamlQ(n.method || 'aes-256-gcm') + '\n    password: ' + yamlQ(n.password || n.uuid) + '\n';
    }
  }
  out += 'proxy-groups:\n  - name: "PROXY"\n    type: select\n    proxies:\n';
  for (const n of list) out += '      - ' + yamlQ(displayName(n)) + '\n';
  out += 'rules:\n  - MATCH,PROXY\n';
  return out;
}
function qxObfs(n) {
  const tls = n.security === 'tls';
  if (n.network === 'ws' && tls) return 'wss';
  if (n.network === 'ws') return 'ws';
  if (tls) return 'over-tls';
  return '';
}
function qxWsSuffix(n) {
  if (n.network !== 'ws') return '';
  let out = '';
  const host = n.wsHost || n.sni || '';
  if (host) out += ', obfs-host=' + host;
  out += ', obfs-uri=' + (n.wsPath || '/');
  return out;
}
function toQuantumultX(list) {
  let out = '# 麦禾 VPN 导出（Quantumult X）\n';
  for (const n of list) {
    const tag = displayName(n).replace(/,/g, ' ').replace(/\n/g, ' ').trim();
    if (n.type === 'vless') {
      out += 'vless=' + n.server + ':' + n.port + ', method=none, password=' + n.uuid;
      const obfs = qxObfs(n);
      if (obfs) out += ', obfs=' + obfs;
      out += qxWsSuffix(n) + ', tag=' + tag + '\n';
    } else if (n.type === 'vmess') {
      out += 'vmess=' + n.server + ':' + n.port + ', method=auto, password=' + n.uuid;
      const obfs = qxObfs(n);
      if (obfs) out += ', obfs=' + obfs;
      out += qxWsSuffix(n) + ', tag=' + tag + '\n';
    } else if (n.type === 'trojan') {
      out += 'trojan=' + n.server + ':' + n.port + ', password=' + (n.password || n.uuid) + ', over-tls=true';
      if (n.sni) out += ', tls-host=' + n.sni;
      out += ', tag=' + tag + '\n';
    } else if (n.type === 'ss') {
      out += 'shadowsocks=' + n.server + ':' + n.port + ', method=' + (n.method || 'aes-256-gcm') + ', password=' + (n.password || n.uuid) + ', tag=' + tag + '\n';
    }
  }
  return out;
}
async function doExport(kind) {
  const list = exportableNodes();
  if (!list.length) { await window.maihe.showMessage({ message: '没有可导出的节点。' }); return; }
  const isClash = kind === 'clash';
  const content = isClash ? toClashYaml(list) : toQuantumultX(list);
  const filename = isClash ? 'maihe-clash.yaml' : 'maihe-quantumultx.conf';
  const res = await window.maihe.exportSave({ filename, content });
  if (res && res.ok) await window.maihe.showMessage({ message: '已导出 ' + list.length + ' 个节点到：' + res.filePath });
  else if (res && res.error) await window.maihe.showMessage({ message: '导出失败：' + res.error });
  // 用户取消保存框：什么都不做
}

// ---------- ⋯ 菜单 ----------
function toggleNodeMenu() {
  const menu = $('nodeMenu');
  if (!menu.hidden) { menu.hidden = true; return; }
  let html = '';
  html += '<button class="menu-item" data-menu="export-clash">导出 Clash 配置</button>';
  html += '<button class="menu-item" data-menu="export-qx">导出 Quantumult X</button>';
  if (subscriptions.length) {
    html += '<div class="menu-sep"></div>';
    for (const s of subscriptions) {
      if (s.autoUpdate === false) html += '<button class="menu-item" data-menu="reenable" data-url="' + esc(s.url) + '">恢复自动更新 ' + esc(s.host || truncateUrl(s.url)) + '</button>';
      else html += '<button class="menu-item" data-menu="cancel-sub" data-url="' + esc(s.url) + '">取消订阅 ' + esc(s.host || truncateUrl(s.url)) + '</button>';
    }
  }
  menu.innerHTML = html;
  menu.hidden = false;
  menu.querySelectorAll('[data-menu]').forEach((b) => {
    b.addEventListener('click', async () => {
      menu.hidden = true;
      const act = b.getAttribute('data-menu');
      if (act === 'export-clash') doExport('clash');
      if (act === 'export-qx') doExport('qx');
      if (act === 'cancel-sub') { await cancelSubscription(b.getAttribute('data-url')); }
      if (act === 'reenable') { await reenableSubscription(b.getAttribute('data-url')); }
    });
  });
}

// ---------- 连接 / 断开 ----------
async function toggleConnect() {
  if (vpnState.state === 'connected' || vpnState.state === 'connecting') {
    const res = await window.maihe.vpnDisconnect();
    settleSession(res && res.sessionBytes);
    vpnState = await window.maihe.vpnStatus();
    renderAll();
    return;
  }
  const node = nodes.find((n) => n.id === currentNodeId) || nodes[0];
  if (!node) { await window.maihe.showMessage({ message: '还没有节点。请先粘贴你的 VLESS 链接，或去 cs334-site 的 /admin 后台复制 UUID 手动添加。' }); return; }
  // 先显示“连接中”再查连接前 IP：查 IP 没超时时界面会假死、看起来点了没反应。
  vpnState = { state: 'connecting', node, error: '', sessionBytes: { up: 0, down: 0 }, speed: { upBps: 0, downBps: 0 }, connectedMs: 0 };
  renderAll();
  if (!ipBefore) { try { const r = await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) }); const t = await r.text(); ipBefore = (t.match(/ip=([^\n]+)/) || [])[1] || ''; } catch (_) { /* 忽略 */ } }
  const res = await window.maihe.vpnConnect(node);
  vpnState = await window.maihe.vpnStatus();
  if (!res.ok) vpnState.error = res.error || vpnState.error;
  renderAll();
  if (vpnState.state === 'connected') checkIp();
}

// ---------- 事件 ----------
function bindEvents() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      tab.classList.add('active');
      $(tab.getAttribute('data-view')).classList.add('active');
    });
  });
  $('shieldBtn').addEventListener('click', toggleConnect);
  $('btnAutoSelect').addEventListener('click', autoSelect);
  // 首页“测速”：原来只在 currentNodeId 有值时才测，但点盾连接并不设置 currentNodeId，
  // 所以没点过“设为当前”就点了没反应。改成按“已选 → 已连接 → 第一个节点”兜底。
  $('btnTestCurrent').addEventListener('click', () => {
    const target = nodes.find((n) => n.id === currentNodeId) ||
      (vpnState.node && nodes.find((n) => n.id === vpnState.node.id)) || nodes[0];
    if (target) { currentNodeId = target.id; testLatency(target.id); }
  });
  $('btnCheckIp').addEventListener('click', checkIp);
  $('btnCheckUpdate').addEventListener('click', async () => {
    try {
      const r = await window.maihe.updateCheck();
      if (r && r.update) lastUpdate = r.update;
    } catch (_) { /* 忽略，主进程会通过状态推送更新 */ }
    renderUpdate();
  });
  $('btnRestartUpdate').addEventListener('click', async () => {
    try { await window.maihe.updateRestart(); } catch (_) { /* 忽略 */ }
  });
  $('btnProxySettings').addEventListener('click', () => window.maihe.openExternal('ms-settings:network-proxy'));
  $('btnPro').addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    document.querySelector('[data-view="view-pro"]').classList.add('active');
    $('view-pro').classList.add('active');
  });
  // 节点页工具栏
  $('btnTestAll').addEventListener('click', testAllFromToolbar);
  $('btnRefreshSubs').addEventListener('click', refreshAllSubscriptions);
  $('btnNodeMenu').addEventListener('click', (e) => { e.stopPropagation(); toggleNodeMenu(); });
  document.addEventListener('click', (e) => {
    const menu = $('nodeMenu');
    if (menu && !menu.hidden && !e.target.closest('#nodeMenu') && !e.target.closest('#btnNodeMenu')) menu.hidden = true;
  });
  $('btnAddLink').addEventListener('click', async () => {
    const res = await window.maihe.nodeParseLink($('linkInput').value);
    const n = res && res.ok ? res.node : null;
    if (!n) { window.maihe.showMessage({ message: '解析失败：请粘贴完整的 vless:// / vmess:// / trojan:// / ss:// 链接。' }); return; }
    n.groupId = 'manual-' + Date.now();
    n.alias = '';
    n.latencyMs = -1;
    nodes.push(n); currentNodeId = n.id; $('linkInput').value = ''; await saveNodes(); renderAll();
  });
  $('btnImportSub').addEventListener('click', async () => {
    const url = $('subInput').value.trim();
    let text = $('subText').value.trim();
    if (url) {
      const fetched = await window.maihe.subscriptionFetch(url);
      if (!fetched || !fetched.ok) {
        window.maihe.showMessage({ message: '订阅下载失败：' + ((fetched && fetched.error) || '下载失败') + '。请检查订阅地址，或直接粘贴订阅内容。' });
        return;
      }
      text = fetched.text;
    }
    const parsed = await window.maihe.nodeParseSubscription(text);
    const imported = (parsed && parsed.ok && parsed.nodes) || [];
    if (!imported.length) { window.maihe.showMessage({ message: '订阅里没有解析到节点，请检查订阅地址或内容。' }); return; }
    if (url) {
      const sub = upsertSubscription(url);
      const res = importSubscriptionNodes(url, imported);
      sub.lastRefreshedAt = Date.now();
      await saveSubscriptions();
      currentNodeId = nodes.length ? nodes[nodes.length - 1].id : currentNodeId;
      $('subInput').value = ''; $('subText').value = ''; await saveNodes(); renderAll();
      window.maihe.showMessage({ message: '导入成功：新增 ' + res.added + ' 个，更新 ' + res.updated + ' 个。' });
    } else {
      const batch = 'manual-' + Date.now();
      for (const n of imported) { n.groupId = batch; n.alias = ''; n.latencyMs = -1; nodes.push(n); }
      currentNodeId = nodes.length ? nodes[nodes.length - 1].id : currentNodeId;
      $('subInput').value = ''; $('subText').value = ''; await saveNodes(); renderAll();
      window.maihe.showMessage({ message: '导入成功：' + imported.length + ' 个节点。' });
    }
  });
  $('btnAddManual').addEventListener('click', async () => {
    const server = $('mServer').value.trim() || DEFAULT_SERVER;
    const uuid = $('mUuid').value.trim();
    if (!uuid) { window.maihe.showMessage({ message: '请填写 UUID：去 cs334-site 的 /admin 后台复制你的 UUID。' }); return; }
    const n = baseNode($('mType').value, $('mName').value.trim() || server);
    n.server = server; n.port = parseInt($('mPort').value, 10) || 443; n.uuid = uuid;
    n.password = uuid; n.wsPath = $('mPath').value.trim() || '/'; n.wsHost = $('mHost').value.trim() || server; n.sni = n.wsHost;
    n.groupId = 'manual-' + Date.now(); n.alias = ''; n.latencyMs = -1;
    nodes.push(n); currentNodeId = n.id; $('mUuid').value = ''; await saveNodes(); renderAll();
  });
  $('btnEnableProPlaceholder').addEventListener('click', () => {
    quota = normalizeQuota(quota); quota.pro = true; saveQuota(); renderQuota();
    window.maihe.showMessage({ message: '已开启本地 Pro 占位（仅测试，不收费）。后端仍是 3 个免费节点，不要对外收费宣传。' });
  });
  $('btnDisablePro').addEventListener('click', () => {
    quota = normalizeQuota(quota); quota.pro = false; saveQuota(); renderQuota();
  });
  if (window.maihe && window.maihe.onVpnState) {
    window.maihe.onVpnState((s) => { vpnState = Object.assign({}, vpnState, s); renderStatus(); });
  }
}

// ---------- 启动 ----------
async function init() {
  try { nodes = (await window.maihe.nodesLoad()) || []; } catch (_) { nodes = []; }
  try { subscriptions = (await window.maihe.subscriptionsLoad()) || []; } catch (_) { subscriptions = []; }
  try { uiState = normalizeUiState(await window.maihe.uiStateLoad()); } catch (_) { uiState = normalizeUiState(null); }
  try { quota = normalizeQuota(await window.maihe.quotaLoad()); } catch (_) { quota = normalizeQuota(null); }
  // 一次性迁移：旧 nodes.json 没有 groupId / alias / latencyMs 字段。
  // 旧节点全进“手动导入（旧数据）”组；bug 时代的旧延迟值一律视为未测（重置为 -1）。
  let migrated = false;
  for (const n of nodes) {
    if (!n.groupId) { n.groupId = 'manual-legacy'; migrated = true; }
    if (typeof n.alias !== 'string') { n.alias = ''; migrated = true; }
    if (typeof n.latencyMs !== 'number' || n.latencyMs >= 0) { n.latencyMs = -1; migrated = true; }
  }
  if (migrated) await saveNodes();
  if (nodes.length) currentNodeId = nodes[0].id;
  try { vpnState = await window.maihe.vpnStatus(); } catch (_) { /* 保持默认 */ }
  bindEvents();
  renderAll();
  // 启动自动更新订阅：autoUpdate 且 6 小时内没刷过才拉一次，失败静默
  autoUpdateSubscriptions().catch(() => {});
  timer = setInterval(async () => {
    if (vpnState.state === 'connected') {
      try { vpnState = await window.maihe.vpnStatus(); renderStatus(); } catch (_) { /* 忽略 */ }
    }
  }, 2000);
}
document.addEventListener('DOMContentLoaded', init);

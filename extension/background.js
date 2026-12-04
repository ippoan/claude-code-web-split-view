// service worker: 自動更新まわりだけ (分割画面そのものは content.js)。
// 仕組みは ippoan/gh-actions-live と同じ 2 段:
//   ① installer/update.ps1 が GitHub Release の update.xml を見て extension\ を差し替える
//      (native messaging host 経由でボタン/コマンドから、または update.ps1 -Register でタスク登録)
//   ② ここが「ディスク上の manifest.json の版」と「動いている版」を比べ、違えば chrome.runtime.reload() する
//      (10 分ごとの alarm + 起動時 + アイコンを押したとき + ①の直後)
const REPO = 'ippoan/claude-code-web-split-view';
const NATIVE_HOST = 'jp.ippoan.claude_code_web_split_view';
const UPDATE_XML = `https://github.com/${REPO}/releases/latest/download/update.xml`;

const cmpVer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; };
const running = () => chrome.runtime.getManifest().version;

// 結果はユーザーに見える形で出す (無反応に見える、が v0.0.1〜0.0.3 の実害)
function notify(title, message) {
  try { chrome.notifications.create({ type: 'basic', iconUrl: 'icon128.png', title, message: String(message).slice(0, 400) }); } catch (e) { console.warn('[bg] notify', e); }
}

// ディスク上の版を読む (update.ps1 が差し替えた後は動いている版と違う)
async function diskVersion() {
  try { const r = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' }); return (await r.json()).version || null; }
  catch (e) { console.warn('[bg] diskVersion', e); return null; }
}

// ②: ディスク上の版が動いている版と違えば自分をリロード
async function checkDiskVersion(reason = '') {
  const onDisk = await diskVersion();
  if (!onDisk || onDisk === running()) return false;
  console.log('[bg] on-disk', onDisk, '!= running', running(), '-> reload', reason);
  await chrome.storage.local.set({ lastSelfUpdate: `${running()} -> ${onDisk}` });
  setTimeout(() => chrome.runtime.reload(), 300);
  return true;
}

// Release に新版があるか (badge に UP を出すだけ。取りに行くのは native host)
async function checkLatest() {
  try {
    const r = await fetch(UPDATE_XML, { cache: 'no-store' });
    if (!r.ok) return null;
    // <?xml version='1.0'?> を拾わないよう updatecheck 要素の version だけを見る (v0.0.4 で 1.0 と誤認してバッジが消えなかった)
    const m = (await r.text()).match(/<updatecheck\b[^>]*\sversion=['"]([0-9.]+)['"]/);
    const latest = m && m[1];
    const newer = !!latest && cmpVer(latest, running()) > 0;
    await chrome.action.setBadgeText({ text: newer ? 'UP' : '' });
    await chrome.action.setBadgeBackgroundColor({ color: '#da7756' });
    await chrome.storage.local.set({ latestVersion: latest || null });
    return newer ? latest : null;
  } catch (e) { console.warn('[bg] checkLatest', e); return null; }
}

async function nativeCall(cmd) {
  try { return await chrome.runtime.sendNativeMessage(NATIVE_HOST, { cmd }); }
  catch (e) { return { ok: false, noHost: true, error: (e && e.message) || String(e) }; }
}

// ①をボタンから起動する: native host (installer/host.ps1) に update.ps1 を走らせる。
// 同時に 2 本走らせない (連打で update.ps1 が並走して update.log / zip のロックで衝突した実害 2026-09-10)。
let inflight = null;
function runUpdate() {
  if (inflight) return inflight;
  inflight = (async () => {
    await chrome.action.setBadgeText({ text: '…' });
    const from = running();
    const r = await nativeCall('update');
    console.log('[bg] update', r);
    await chrome.storage.local.set({ lastUpdateResult: { at: new Date().toISOString(), ...r } });
    if (r.noHost) {
      notify('更新できません (native host 無し)', 'MSI で入れた端末だけボタン更新が使えます。zip 展開なら新しい zip を上書きして拡張カードの ↻ を押してください。\n' + (r.error || ''));
    } else if (!r.ok) {
      notify('更新に失敗', (r.error || r.output || '不明').split('\n').slice(-3).join('\n'));
    } else if (r.updated || (r.to && r.to !== from)) {
      notify(`v${from} → v${r.to} に更新`, '拡張をリロードします');
    } else {
      notify('ディスク上は最新', `v${r.to || from}`);
    }
    await checkLatest();
    // r.updated に頼らず、ディスクと動いている版を実測して決める
    await checkDiskVersion('after update');
    return r;
  })().finally(() => { inflight = null; });
  return inflight;
}

// ツールバーのアイコン: ディスクが新しければリロード → Release に新版があれば更新 → 無ければ claude.ai/code を開く
chrome.action.onClicked.addListener(async () => {
  if (await checkDiskVersion('action click')) return;
  if (await checkLatest()) { await runUpdate(); return; }
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/code*' });
  if (tabs.length) { await chrome.windows.update(tabs[0].windowId, { focused: true }); await chrome.tabs.update(tabs[0].id, { active: true }); }
  else await chrome.tabs.create({ url: 'https://claude.ai/code' });
});

// claude.ai のタブから診断・操作できる口 (externally_connectable)。
// Claude in Chrome の javascript_tool で chrome.runtime.sendMessage('<拡張ID>', { command }) を打つ用。
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  (async () => {
    const command = msg && msg.command;
    switch (command) {
      case 'get-version': {
        const { lastUpdateResult, lastSelfUpdate, latestVersion } = await chrome.storage.local.get(['lastUpdateResult', 'lastSelfUpdate', 'latestVersion']);
        return { ok: true, running: running(), onDisk: await diskVersion(), latestVersion, lastSelfUpdate, lastUpdateResult, inflight: !!inflight };
      }
      case 'check-update':  return { ok: true, latest: await checkLatest(), running: running() };
      case 'native-ping':   return await nativeCall('ping');
      case 'update':        return await runUpdate();
      case 'reload':        setTimeout(() => chrome.runtime.reload(), 300); return { ok: true };
      case 'get-log':       { const { 'ccw:log': log } = await chrome.storage.local.get('ccw:log'); return { ok: true, running: running(), log: log || [] }; }
      case 'clear-log':     await chrome.storage.local.remove('ccw:log'); return { ok: true };
      default:              return { ok: false, error: `unknown command: ${command}` };
    }
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
  return true;
});

// ---- Chrome のタブを並べ替える (order.js が #ccw-order=... を受けて送ってくる) ----
// ids の順に claude.ai/code/session_… のタブを並べる。窓ごとに、該当タブを一番左の該当タブの位置へ詰めて並べる
// (他のタブ・ピン留めは動かさない)。並べ終えたら合図に使ったタブを閉じ、先頭のタブを前に出す。
// open のときは、タブの無いセッションを先に開く (該当タブが一番多い窓の末尾。1 枚も無ければ合図のタブの窓)。
const sessionOf = (url) => { try { const m = new URL(url).pathname.match(/^\/code\/(session_[A-Za-z0-9]+)/); return m ? m[1] : null; } catch { return null; } };
const tabSession = (t) => sessionOf(t.url || t.pendingUrl || '');
async function orderTabs(ids, helper, open) {
  const helperTabId = helper ? helper.id : null;
  const rank = new Map(ids.map((id, i) => [id, i]));
  const tabs = (await chrome.tabs.query({ url: 'https://claude.ai/code/*' }))
    .filter((t) => t.id !== helperTabId && !t.pinned && rank.has(tabSession(t)));
  const found = new Set(tabs.map(tabSession));
  const missingIds = ids.filter((id) => !found.has(id));
  let opened = 0;
  if (open && missingIds.length) {
    const count = new Map();
    for (const t of tabs) count.set(t.windowId, (count.get(t.windowId) || 0) + 1);
    const windowId = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (helper ? helper.windowId : undefined);
    for (const id of missingIds) {
      const t = await chrome.tabs.create({ url: `https://claude.ai/code/${id}`, active: false, ...(windowId != null ? { windowId } : {}) });
      tabs.push(t); opened++;
    }
  }
  const byWin = new Map();
  for (const t of tabs) { if (!byWin.has(t.windowId)) byWin.set(t.windowId, []); byWin.get(t.windowId).push(t); }
  for (const [windowId, list] of byWin) {
    const at = Math.min(...list.map((t) => t.index));
    list.sort((a, b) => rank.get(tabSession(a)) - rank.get(tabSession(b)) || a.index - b.index);
    await chrome.tabs.move(list.map((t) => t.id), { windowId, index: at });
  }
  if (helperTabId != null) await chrome.tabs.remove(helperTabId).catch(() => {});
  const first = tabs.slice().sort((a, b) => rank.get(tabSession(a)) - rank.get(tabSession(b)))[0];
  if (first) { await chrome.windows.update(first.windowId, { focused: true }); await chrome.tabs.update(first.id, { active: true }); }
  const missing = missingIds.length - opened;
  notify(tabs.length ? (opened ? `${opened} 枚開いて、` : '') + `タブを ${tabs.length} 枚並べ替えました` : '並べ替えるタブがありません',
    missing ? `開いていないセッション ${missing} 件は飛ばしました` : '起動パネルと同じ順です');
  return { ok: true, moved: tabs.length, opened, missing };
}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'ccw:order-tabs' || !Array.isArray(msg.ids)) return;
  orderTabs(msg.ids.filter((s) => typeof s === 'string'), sender.tab, msg.open === true)
    .then(sendResponse, (e) => { notify('タブを並べ替えられませんでした', (e && e.message) || String(e)); sendResponse({ ok: false }); });
  return true;
});


// ---- 1 つのセッションのタブを前に出す (order.js が #ccw-focus=session_X を受けて送ってくる) ----
// 起動パネルの行のホバーで来るので、タブが無くても新しくは開かない (誤ホバーでタブが増えないように)。通知も出さない。
// 合図に使ったタブは、見つかっても見つからなくても閉じる。
async function focusTab(id, helper) {
  const helperTabId = helper ? helper.id : null;
  const t = (await chrome.tabs.query({ url: 'https://claude.ai/code/*' }))
    .filter((x) => x.id !== helperTabId && tabSession(x) === id)
    .sort((a, b) => (b.active - a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  if (t) { await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true }); }
  if (helperTabId != null) await chrome.tabs.remove(helperTabId).catch(() => {});
  return { ok: true, found: !!t };
}
// 合図のタブは、ページの読み込み (order.js) を待たずに、タブができた / URL が付いた時点で URL を見て片付ける。
// claude.ai を描かせないので、ちらつきがタブバーの一瞬で済む。order.js 側は取りこぼし用に残す (同じタブは 1 回だけ扱う)
const FOCUS_RE = /^https:\/\/claude\.ai\/code\/?#ccw-focus=(session_[A-Za-z0-9]+)$/;
const focusHandled = new Set();
function focusFromTab(tab) {
  const m = (tab.pendingUrl || tab.url || '').match(FOCUS_RE);
  if (!m || focusHandled.has(tab.id)) return false;
  focusHandled.add(tab.id);
  setTimeout(() => focusHandled.delete(tab.id), 60000);
  focusTab(m[1], tab).catch(() => {});
  return true;
}
chrome.tabs.onCreated.addListener(focusFromTab);
chrome.tabs.onUpdated.addListener((id, info, tab) => { if (info.url) focusFromTab(tab); });
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'ccw:focus-tab' && sender.tab && focusHandled.has(sender.tab.id)) { sendResponse({ ok: true, dup: true }); return; }
  if (!msg || msg.type !== 'ccw:focus-tab' || typeof msg.id !== 'string' || !/^session_[A-Za-z0-9]+$/.test(msg.id)) return;
  focusTab(msg.id, sender.tab).then(sendResponse, () => sendResponse({ ok: false }));
  return true;
});

// ---- 起動パネル (アプリ版) の受け口 ws://127.0.0.1:47831 につなぎっぱなしにする (panel/focus-bridge.ps1) ----
// 合図のタブを出さずに切り替えるための経路。拡張 → パネル: 開いているセッションのタブの一覧。パネル → 拡張: そのタブを前に。
// パネルが閉じていれば繋がらないので、30 秒ごとの alarm と 5 秒ごとの再試行で待つ。繋がっている間は 20 秒ごとに ping して
// service worker を寝かせない (Chrome 116+ は WebSocket の行き来で寿命が延びる)。
const PANEL_WS = 'ws://127.0.0.1:47831';
let pws = null, pwsRetry = 0, pwsPing = 0, pwsTabsTimer = 0;
async function panelSendTabs() {
  if (!pws || pws.readyState !== WebSocket.OPEN) return;
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/code/*' });
  const sessions = [...new Set(tabs.map(tabSession).filter(Boolean))];
  try { pws.send(JSON.stringify({ type: 'tabs', sessions, version: running() })); } catch {}
}
function panelTabsSoon() { clearTimeout(pwsTabsTimer); pwsTabsTimer = setTimeout(panelSendTabs, 300); }
function panelConnect() {
  if (pws && pws.readyState <= WebSocket.OPEN) return;
  clearTimeout(pwsRetry);
  let ws;
  try { ws = new WebSocket(PANEL_WS); } catch { pwsRetry = setTimeout(panelConnect, 5000); return; }
  pws = ws;
  ws.onopen = () => {
    panelSendTabs();
    clearInterval(pwsPing);
    pwsPing = setInterval(() => { try { ws.send('{"type":"ping"}'); } catch {} }, 20000);
  };
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m && m.type === 'focus' && typeof m.id === 'string' && /^session_[A-Za-z0-9]+$/.test(m.id)) {
      focusTab(m.id, null).then((r) => { try { ws.send(JSON.stringify({ type: 'focused', id: m.id, found: r.found })); } catch {} }, () => {});
    } else if (m && m.type === 'tabs?') panelSendTabs();
  };
  ws.onerror = () => {};
  ws.onclose = () => {
    if (pws === ws) pws = null;
    clearInterval(pwsPing);
    pwsRetry = setTimeout(panelConnect, 5000);
  };
}
chrome.tabs.onCreated.addListener(panelTabsSoon);
chrome.tabs.onRemoved.addListener(panelTabsSoon);
chrome.tabs.onUpdated.addListener((id, info) => { if (info.url) panelTabsSoon(); });
chrome.alarms.create('panel-ws', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'panel-ws') panelConnect(); });
panelConnect();

const arm = () => { chrome.alarms.create('self-update-check', { periodInMinutes: 10 }); };
chrome.runtime.onInstalled.addListener(() => { arm(); checkLatest(); });
chrome.runtime.onStartup.addListener(() => { arm(); checkDiskVersion('startup').then((r) => { if (!r) checkLatest(); }); });
chrome.alarms.onAlarm.addListener(async (a) => { if (a.name === 'self-update-check') { if (!(await checkDiskVersion('alarm'))) checkLatest(); } });

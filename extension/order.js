// Chrome のタブを外から並べ替える入口 (content.js とは別に document_start で走らせる)。
// 起動パネル (artifact) などが https://claude.ai/code#ccw-order=session_A,session_B,... を開くと、
// claude.ai の SPA が URL を書き換える前にここで hash を読み、background.js に渡す。
// background は claude.ai/code のタブをこの順に並べ、合図に使ったこのタブを閉じる。
// 末尾に &open=1 が付いていれば、タブの無いセッションを先に開いてから並べる (起動パネルの「全部開いて並べる」)。
// #ccw-focus=session_X は、そのセッションのタブを前に出すだけ (起動パネルの行のホバー。アプリ版のパネルが既定ブラウザで開く)。
(() => {
  const f = location.hash.match(/^#ccw-focus=(session_[A-Za-z0-9]+)$/);
  if (f) {
    history.replaceState(null, '', location.pathname + location.search);
    chrome.runtime.sendMessage({ type: 'ccw:focus-tab', id: f[1] }).catch(() => {});
    return;
  }
  const m = location.hash.match(/^#ccw-order=([A-Za-z0-9_,]*)(&open=1)?$/);
  if (!m) return;
  const ids = m[1].split(',').filter((s) => /^session_[A-Za-z0-9]+$/.test(s));
  history.replaceState(null, '', location.pathname + location.search);
  chrome.runtime.sendMessage({ type: 'ccw:order-tabs', ids, open: !!m[2] }).catch(() => {});
})();

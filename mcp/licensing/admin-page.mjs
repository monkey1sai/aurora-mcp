// Single-file creator admin page. Embedded JS renders API data only via textContent / createElement
// (never innerHTML). Written with String.raw: do not use backticks or dollar-brace inside the page.
export const ADMIN_HTML = String.raw`<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Aurora 金鑰管理</title>
<style>
  :root { --bg:#0f1115; --fg:#e8eaf0; --muted:#9aa3b2; --card:#181b22; --line:#2a2f3a; --accent:#6ea8ff; --bad:#ff7a7a; --ok:#6fd49a; --warn:#f0c060; }
  @media (prefers-color-scheme: light) { :root { --bg:#f5f6f8; --fg:#1b1e25; --muted:#5b6575; --card:#fff; --line:#d8dce4; --accent:#1a5fd0; --bad:#c62828; --ok:#1b7a43; --warn:#9a6a00; } }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.5 system-ui,"Noto Sans TC","Microsoft JhengHei",sans-serif; }
  main { max-width:1100px; margin:0 auto; padding:16px; }
  header { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
  h1 { font-size:20px; margin:8px 0; } h2 { font-size:16px; margin:0 0 10px; }
  section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; margin:14px 0; }
  button { font:inherit; padding:6px 12px; border-radius:6px; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; }
  button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
  button.danger { color:var(--bad); }
  button:disabled { opacity:.5; cursor:default; }
  input[type=text], input[type=password], input[type=email] { font:inherit; padding:6px 8px; border-radius:6px; border:1px solid var(--line); background:var(--bg); color:var(--fg); max-width:100%; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  .muted { color:var(--muted); } .bad { color:var(--bad); } .ok { color:var(--ok); } .warn { color:var(--warn); }
  .scroll { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; min-width:760px; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; word-break:break-all; }
  th { color:var(--muted); font-weight:600; white-space:nowrap; }
  td.actions { white-space:nowrap; } td.actions button { margin:2px 4px 2px 0; }
  #msg { min-height:1.4em; margin:8px 0; }
  #owner-out input { width:min(100%,420px); font-family:ui-monospace,Consolas,monospace; }
  [hidden] { display:none !important; }
</style>
</head>
<body>
<main>
  <header>
    <h1>Aurora 金鑰管理</h1>
    <div class="row"><button id="refresh" hidden>重新整理</button><button id="logout" hidden>登出</button></div>
  </header>
  <div id="msg" role="status" aria-live="polite"></div>

  <section id="login">
    <h2>管理員登入</h2>
    <form id="login-form" class="row">
      <input id="token" type="password" autocomplete="off" placeholder="ADMIN_TOKEN" aria-label="ADMIN_TOKEN" required>
      <button class="primary" type="submit">登入</button>
    </form>
    <p class="muted">權杖只存在此分頁的 sessionStorage，關閉分頁或按「登出」即清除。</p>
  </section>

  <div id="app" hidden>
    <section>
      <h2>金鑰清單</h2>
      <div class="scroll"><table>
        <thead><tr><th>訂單</th><th>Email</th><th>類型</th><th>狀態</th><th>來源</th><th>寄送</th><th>今日用量</th><th>操作</th></tr></thead>
        <tbody id="keys"></tbody>
      </table></div>
      <p id="keys-empty" class="muted" hidden>目前沒有金鑰。</p>
    </section>

    <section>
      <h2>待處理</h2>
      <div class="scroll"><table>
        <thead><tr><th>原因</th><th>訂單</th><th>Email</th><th>說明</th><th>時間</th><th>操作</th></tr></thead>
        <tbody id="pending"></tbody>
      </table></div>
      <p id="pending-empty" class="muted" hidden>沒有待處理項目。</p>
    </section>

    <section>
      <h2>匯入 Portaly 訂單 CSV</h2>
      <div class="row">
        <input id="csv" type="file" accept=".csv,text/csv" aria-label="CSV 檔案">
        <button id="import" class="primary">匯入</button>
        <button id="import-more" hidden>繼續匯入</button>
      </div>
      <div id="import-out" style="margin-top:10px"></div>
    </section>

    <section>
      <h2>擁有者金鑰</h2>
      <p class="muted">產生後只會顯示這一次，請立即複製。重新產生會讓舊的擁有者金鑰立刻失效。</p>
      <button id="owner" class="danger">產生擁有者金鑰</button>
      <div id="owner-out" class="row" style="margin-top:10px" hidden>
        <input id="owner-key" type="text" readonly aria-label="擁有者金鑰">
        <button id="owner-copy">複製</button>
        <span class="warn">此金鑰不會再次顯示。</span>
      </div>
    </section>
  </div>
</main>
<script>
(function () {
  var TOKEN_KEY = 'aurora-admin-token';
  var $ = function (id) { return document.getElementById(id); };
  var lastCsv = null;

  function getToken() { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setToken(v) { try { if (v) sessionStorage.setItem(TOKEN_KEY, v); else sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* storage unavailable */ } }
  function el(tag, text, cls) { var n = document.createElement(tag); if (text !== undefined && text !== null) n.textContent = String(text); if (cls) n.className = cls; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function say(text, cls) { var m = $('msg'); m.textContent = text || ''; m.className = cls || ''; }

  var ERRORS = {
    ADMIN_UNAUTHORIZED: '權杖錯誤，請重新登入', ADMIN_NOT_CONFIGURED: '伺服器尚未設定 ADMIN_TOKEN',
    PAYLOAD_TOO_LARGE: 'CSV 檔案超過 1,000,000 位元組', KEYSTORE_FAILED: '金鑰儲存服務失敗，請稍後再試',
    ORDER_NOT_FOUND: '找不到該訂單', INVALID_ARGUMENT: '參數不正確', NOT_FOUND: '找不到路徑', METHOD_NOT_ALLOWED: '方法不允許'
  };

  function showLogin() { $('login').hidden = false; $('app').hidden = true; $('logout').hidden = true; $('refresh').hidden = true; }
  function showApp() { $('login').hidden = true; $('app').hidden = false; $('logout').hidden = false; $('refresh').hidden = false; }
  function logout(message) {
    setToken(''); lastCsv = null;
    $('owner-key').value = ''; $('owner-out').hidden = true;
    clear($('keys')); clear($('pending')); clear($('import-out')); $('import-more').hidden = true;
    showLogin(); say(message || '', message ? 'bad' : '');
  }

  // Returns {ok,status,data}; a 401 sends the user back to the login form.
  function api(route, method, body, raw) {
    var headers = { authorization: 'Bearer ' + getToken() };
    var init = { method: method, headers: headers };
    if (body !== undefined) { init.body = raw ? body : JSON.stringify(body); headers['content-type'] = raw ? 'text/csv; charset=utf-8' : 'application/json'; }
    return fetch('/admin/api/' + route, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) { logout(ERRORS.ADMIN_UNAUTHORIZED); }
        return { ok: res.ok, status: res.status, data: data };
      });
    }, function () { return { ok: false, status: 0, data: { error: 'NETWORK' } }; });
  }
  function errText(r) { var c = r.data && r.data.error; return (c && ERRORS[c]) || (c === 'NETWORK' ? '網路錯誤' : '失敗：' + (c || r.status)); }

  function button(label, cls, onclick) { var b = el('button', label, cls); b.type = 'button'; b.addEventListener('click', onclick); return b; }

  function act(route, body, doneText) {
    return api(route, 'POST', body).then(function (r) {
      if (r.status === 401) return;
      if (r.ok) { say(doneText, 'ok'); return load(true); }
      say(errText(r), 'bad');
    });
  }

  function keyRow(k) {
    var tr = document.createElement('tr');
    var del = k.delivery ? String(k.delivery) : '-';
    var delCell = el('td', del + (k.deliveryError ? '（' + k.deliveryError + '）' : ''), k.deliveryError ? 'bad' : '');
    var usage = k.today ? (k.today.requests + ' 請求 / ' + k.today.jobs + ' 工作') : '-';
    [k.orderId, k.email || '-', k.kind, k.status, k.source || '-'].forEach(function (v, i) {
      tr.appendChild(el('td', v, i === 3 ? (k.status === 'active' ? 'ok' : 'bad') : ''));
    });
    tr.appendChild(delCell);
    tr.appendChild(el('td', usage));
    var td = el('td', null, 'actions');
    if (k.status === 'disabled') {
      td.appendChild(button('啟用', '', function () { act('enable', { orderId: k.orderId }, '已啟用 ' + k.orderId); }));
    } else {
      td.appendChild(button('停用', 'danger', function () {
        if (confirm('確定停用訂單 ' + k.orderId + ' 的金鑰？該金鑰將立即無法使用。')) act('disable', { orderId: k.orderId }, '已停用 ' + k.orderId);
      }));
    }
    td.appendChild(button('重寄', '', function () {
      if (!confirm('重寄會產生新金鑰並寄給 ' + (k.email || '買家') + '，舊金鑰立即失效。確定？')) return;
      api('resend', 'POST', { orderId: k.orderId }).then(function (r) {
        if (r.status === 401) return;
        if (r.ok) { say('已重寄 ' + k.orderId + '，寄送狀態：' + (r.data.delivery || '-'), 'ok'); load(true); } else say(errText(r), 'bad');
      });
    }));
    td.appendChild(button('改 Email', '', function () {
      var v = prompt('新的 Email（訂單 ' + k.orderId + '）', k.email || '');
      if (v && v.trim()) act('set-email', { orderId: k.orderId, email: v.trim() }, '已更新 Email');
    }));
    tr.appendChild(td);
    return tr;
  }

  function pendingRow(p) {
    var tr = document.createElement('tr');
    [p.reason, p.orderId || '-', p.email || '-', p.detail || '-', p.createdAt || '-'].forEach(function (v) { tr.appendChild(el('td', v)); });
    var td = el('td', null, 'actions');
    td.appendChild(button('清除', '', function () { act('pending-clear', { id: p.id }, '已清除'); }));
    tr.appendChild(td);
    return tr;
  }

  function load(keepMsg) {
    if (!keepMsg) say('');
    return api('list', 'GET').then(function (r) {
      if (r.status === 401) return;
      if (!r.ok) { say(errText(r), 'bad'); return; }
      showApp();
      var keys = r.data.keys || [], pending = r.data.pending || [];
      var kb = $('keys'), pb = $('pending');
      clear(kb); clear(pb);
      keys.forEach(function (k) { kb.appendChild(keyRow(k)); });
      pending.forEach(function (p) { pb.appendChild(pendingRow(p)); });
      $('keys-empty').hidden = keys.length > 0;
      $('pending-empty').hidden = pending.length > 0;
    });
  }

  function renderImport(d) {
    var out = $('import-out'); clear(out);
    out.appendChild(el('p', '新發放 ' + d.issued + '、略過 ' + d.skipped + '、拒絕 ' + (d.rejected || []).length + '、尚待處理 ' + d.remaining, 'ok'));
    if (d.productFilter === false) {
      out.appendChild(el('p', '警告：尚未設定 PORTALY_PRODUCT_ID，未依商品篩選。其他商品的訂單也會被發放金鑰，請確認匯出檔只含本商品。', 'warn'));
    }
    if (d.undelivered > 0) {
      out.appendChild(el('p', '其中 ' + d.undelivered + ' 筆金鑰已建立但寄送失敗，請至待處理清單重新寄送。', 'warn'));
    }
    if (d.remaining > 0) {
      out.appendChild(el('p', '本次還有 ' + d.remaining + ' 筆未處理（受單次請求上限限制）。請再次匯入同一份檔案以繼續，已發放的訂單會自動略過。', 'warn'));
    }
    if (d.rejected && d.rejected.length) {
      var ul = document.createElement('ul');
      d.rejected.forEach(function (x) { ul.appendChild(el('li', '第 ' + x.line + ' 行：' + x.reason, 'bad')); });
      out.appendChild(ul);
    }
    $('import-more').hidden = !(d.remaining > 0);
  }

  function sendCsv(text) {
    $('import').disabled = true; $('import-more').disabled = true; say('匯入中…');
    return api('import-csv', 'POST', text, true).then(function (r) {
      $('import').disabled = false; $('import-more').disabled = false;
      if (r.status === 401) return;
      if (!r.ok) { say(errText(r), 'bad'); return; }
      say('匯入完成', 'ok'); renderImport(r.data); return load(true);
    });
  }

  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var v = $('token').value.trim(); $('token').value = '';
    if (!v) return;
    setToken(v); load();
  });
  $('logout').addEventListener('click', function () { logout('已登出'); say('已登出'); });
  $('refresh').addEventListener('click', function () { load(); });
  $('import').addEventListener('click', function () {
    var f = $('csv').files && $('csv').files[0];
    if (!f) { say('請先選擇 CSV 檔案', 'bad'); return; }
    f.text().then(function (text) { lastCsv = text; return sendCsv(text); });
  });
  $('import-more').addEventListener('click', function () { if (lastCsv !== null) sendCsv(lastCsv); });
  $('owner').addEventListener('click', function () {
    if (!confirm('重新產生擁有者金鑰後，舊的擁有者金鑰會立即失效。確定繼續？')) return;
    api('owner-key', 'POST', {}).then(function (r) {
      if (r.status === 401) return;
      if (!r.ok) { say(errText(r), 'bad'); return; }
      $('owner-key').value = r.data.key || ''; $('owner-out').hidden = false; say('已產生擁有者金鑰，請立即複製', 'ok');
    });
  });
  $('owner-copy').addEventListener('click', function () {
    var inp = $('owner-key'); inp.select();
    var done = function () { say('已複製', 'ok'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(inp.value).then(done, function () { say('請手動複製', 'warn'); });
    else { try { document.execCommand('copy'); done(); } catch (e) { say('請手動複製', 'warn'); } }
  });

  if (getToken()) load(); else showLogin();
})();
</script>
</body>
</html>
`;

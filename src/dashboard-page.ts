// The dashboard's single page: plain HTML/CSS/JS, no build step and no external requests.
// Everything from the server is inserted with textContent, never as HTML.

export function dashboardPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ptero-mcp</title>
<style>
  :root { --bg:#0f1311; --panel:#161c19; --line:#243029; --text:#dfe7e2; --dim:#8a9a90; --accent:#7ee05a; --warn:#f2c94c; --bad:#ff6b6b; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; height:100vh; display:flex; flex-direction:column; }
  header { display:flex; align-items:center; gap:1rem; padding:.6rem 1rem; border-bottom:1px solid var(--line); background:var(--panel); }
  header h1 { font-size:15px; margin:0; letter-spacing:.02em; }
  header h1 span { color:var(--accent); }
  nav button { background:none; border:0; color:var(--dim); font:inherit; padding:.35rem .7rem; border-radius:6px; cursor:pointer; }
  nav button[aria-selected="true"] { color:var(--text); background:var(--line); }
  .grow { flex:1; }
  .pill { font-size:12px; padding:.15rem .55rem; border-radius:999px; border:1px solid var(--line); color:var(--dim); }
  .pill.ok { color:var(--accent); border-color:#2f4d2a; } .pill.warn { color:var(--warn); border-color:#4d4320; } .pill.bad { color:var(--bad); border-color:#4d2525; }
  main { flex:1; min-height:0; display:flex; flex-direction:column; }
  section { flex:1; min-height:0; display:none; flex-direction:column; }
  section.active { display:flex; }
  .stats { display:flex; gap:1.5rem; padding:.5rem 1rem; color:var(--dim); font-size:13px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  .stats b { color:var(--text); font-weight:600; }
  #log { flex:1; min-height:0; overflow:auto; margin:0; padding:.6rem 1rem; font:12.5px/1.5 ui-monospace, "Cascadia Mono", Consolas, monospace; white-space:pre-wrap; word-break:break-word; }
  #log .warn { color:var(--warn); } #log .err { color:var(--bad); } #log .me { color:var(--accent); }
  form.cmd { display:flex; gap:.5rem; padding:.6rem 1rem; border-top:1px solid var(--line); background:var(--panel); }
  input, select { background:#0b0f0d; color:var(--text); border:1px solid var(--line); border-radius:6px; padding:.45rem .6rem; font:inherit; }
  input:focus, select:focus { outline:2px solid #3a6b2e; border-color:transparent; }
  form.cmd input { flex:1; font-family:ui-monospace, Consolas, monospace; }
  button.primary { background:var(--accent); color:#0b1408; border:0; border-radius:6px; padding:.45rem .9rem; font:inherit; font-weight:600; cursor:pointer; }
  button.ghost { background:none; color:var(--text); border:1px solid var(--line); border-radius:6px; padding:.45rem .9rem; font:inherit; cursor:pointer; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  #msg { padding:0 1rem .4rem; min-height:1.2em; font-size:13px; color:var(--dim); background:var(--panel); }
  .settings { overflow:auto; padding:1rem; }
  .settings form { max-width:720px; display:grid; gap:1rem; }
  fieldset { border:1px solid var(--line); border-radius:8px; padding:.8rem 1rem 1rem; display:grid; gap:.7rem; }
  legend { color:var(--dim); padding:0 .4rem; font-size:13px; }
  label { display:grid; gap:.25rem; } label.check { display:flex; align-items:center; gap:.5rem; }
  .hint { color:var(--dim); font-size:12.5px; }
  .row { display:flex; gap:.6rem; align-items:center; flex-wrap:wrap; }
  .banner { margin:1rem; padding:.7rem 1rem; border:1px solid #4d4320; border-radius:8px; color:var(--warn); display:none; }
</style>
</head>
<body>
<header>
  <h1>ptero<span>-mcp</span></h1>
  <nav role="tablist">
    <button role="tab" data-tab="console" aria-selected="true">Console</button>
    <button role="tab" data-tab="post" aria-selected="false">Post update</button>
    <button role="tab" data-tab="settings" aria-selected="false">Settings</button>
  </nav>
  <div class="grow"></div>
  <select id="server" aria-label="Server"></select>
  <span id="mode" class="pill">…</span>
  <span id="link" class="pill">…</span>
</header>
<div id="banner" class="banner"></div>
<main>
  <section id="tab-console" class="active">
    <div class="stats">
      <span>State <b id="st-state">–</b></span><span>CPU <b id="st-cpu">–</b></span>
      <span>Memory <b id="st-mem">–</b></span><span>Disk <b id="st-disk">–</b></span><span>Uptime <b id="st-up">–</b></span>
      <span class="grow"></span>
      <label class="check"><input type="checkbox" id="autoscroll" checked> Auto-scroll</label>
    </div>
    <pre id="log" aria-live="off"></pre>
    <form class="cmd" id="cmdform" autocomplete="off">
      <input id="cmd" placeholder="Console command (no leading slash needed)" spellcheck="false" aria-label="Console command">
      <button class="primary" id="send">Send</button>
    </form>
    <div id="msg"></div>
  </section>
  <section id="tab-post" class="settings">
    <form id="postform" autocomplete="off">
      <fieldset><legend>Post an update to Discord</legend>
        <label>Channel <select name="channel" id="postchannel">
          <option value="dev">Staff / dev channel (technical notes are fine)</option>
          <option value="public">Public updates channel (every player sees it)</option>
        </select></label>
        <div class="hint" id="posthint"></div>
        <label>Message <textarea name="message" id="postmsg" rows="12" maxlength="8000" placeholder="**Update**&#10;• What changed for players"></textarea></label>
        <div class="row">
          <button class="primary" type="submit" id="postbtn">Post</button>
          <span class="hint" id="postcount">0 / 8000</span>
          <span id="poststate"></span>
        </div>
      </fieldset>
    </form>
  </section>
  <section id="tab-settings" class="settings">
    <form id="setform" autocomplete="off">
      <div class="hint" id="setpath"></div>
      <fieldset><legend>Panel</legend>
        <label>Panel URL <input name="panelUrl" placeholder="https://panel.example.com"></label>
        <label>Client API key <input name="clientKey" type="password" placeholder="ptlc_… (leave blank to keep the saved key)"></label>
        <div class="row hint"><span id="keystate"></span><label class="check"><input type="checkbox" name="clearClientKey"> Remove saved key</label></div>
        <label>Live server ID <input name="liveServerId" placeholder="e.g. 7d5ceee4"></label>
        <label>Staging server ID (optional) <input name="stagingServerId"></label>
      </fieldset>
      <fieldset><legend>Guardrails</legend>
        <label class="check"><input type="checkbox" name="readOnly"> Read-only (no write tools for Claude; view-only console here)</label>
        <label>Max writes per MCP session <input name="maxWritesPerSession" placeholder="20" pattern="[0-9]{1,3}|[Uu]nlimited" title="A number from 1 to 500, or unlimited"> <span class="hint">1 to 500, or <code>unlimited</code> for no cap</span></label>
        <label class="check"><input type="checkbox" name="allowReadServerProperties"> Allow reading server.properties (secrets redacted)</label>
        <label class="check"><input type="checkbox" name="allowEditServerProperties"> Allow editing safe server.properties keys (MOTD, max-players…)</label>
        <label class="check"><input type="checkbox" name="allowInsecureHttp"> Allow plain http panel URL (private networks only)</label>
      </fieldset>
      <fieldset><legend>Backups</legend>
        <label>Forced backups before changes <select name="backupPolicy">
          <option value="every-change">Before every change (safest)</option>
          <option value="once-per-session">Once per MCP session (first change only)</option>
          <option value="off">Off (no forced backups)</option>
        </select> <span class="hint">Installs, uploads, updates, removals, restarts and promotions. Panel backups still count against its cap and rate limit.</span></label>
        <label class="check"><input type="checkbox" name="backupRotate"> <b>Delete the oldest backup when the cap is full</b>: lets Claude free a slot so the forced backup can run (locked backups are never deleted)</label>
      </fieldset>
      <fieldset><legend>Updates</legend>
        <label>Check interval (hours, 0 = on demand) <input name="checkIntervalHours" type="number" min="0" max="168"></label>
      </fieldset>
      <fieldset><legend>Discord</legend>
        <label>Staff / dev webhook <input name="discordWebhook" type="password"> <span class="hint">Private channel. Gets update-check reports and dev posts.</span></label>
        <div class="row hint"><span id="hookstate" class="pill"></span><button type="button" class="ghost" id="rm-discordWebhook" data-clear="clearDiscordWebhook">Remove</button></div>
        <label>Public updates webhook <input name="publicWebhook" type="password"> <span class="hint">Every player can read it. Only hand-written posts go here, never automatic reports.</span></label>
        <div class="row hint"><span id="pubhookstate" class="pill"></span><button type="button" class="ghost" id="rm-publicWebhook" data-clear="clearPublicWebhook">Remove</button></div>
      </fieldset>
      <fieldset><legend>Dashboard</legend>
        <label>Port (used next start) <input name="dashboardPort" type="number" min="1024" max="65535"></label>
      </fieldset>
      <div class="hint" id="envnote"></div>
      <div class="row">
        <button class="primary" type="submit">Save</button>
        <button class="ghost" type="button" id="test">Test connection</button>
        <span id="setmsg" class="hint"></span>
      </div>
      <div class="hint">Claude Code reads these at its next start. Settings passed with <code>claude mcp add -e …</code> override this file.</div>
    </form>
  </section>
</main>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const log = $('log'); const MAX = 2000;
  let state = null; let es = null; const hist = []; let hi = -1;

  async function api(path, body) {
    const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({ error: 'HTTP ' + r.status }));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  const fmtBytes = (b) => !b ? '–' : b > 1e9 ? (b / 1073741824).toFixed(2) + ' GB' : (b / 1048576).toFixed(0) + ' MB';
  const fmtUp = (ms) => { if (!ms) return '–'; const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return (d ? d + 'd ' : '') + (h ? h + 'h ' : '') + m + 'm'; };
  function pill(el, text, cls) { el.textContent = text; el.className = 'pill ' + (cls || ''); }

  function addLine(text, cls) {
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const div = document.createElement('div');
    div.textContent = text;
    if (cls) div.className = cls; else if (/\\b(ERROR|SEVERE)\\b|Exception/.test(text)) div.className = 'err'; else if (/\\bWARN\\b/.test(text)) div.className = 'warn';
    log.appendChild(div);
    while (log.childNodes.length > MAX) log.removeChild(log.firstChild);
    if ($('autoscroll').checked && atBottom) log.scrollTop = log.scrollHeight;
  }

  function connect() {
    if (es) es.close();
    log.textContent = '';
    const server = $('server').value || 'live';
    if (!state || !state.configured || !state.servers[server]) return;
    es = new EventSource('/api/events?server=' + encodeURIComponent(server));
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'reset') log.textContent = '';
      else if (e.type === 'line') addLine(e.line);
      else if (e.type === 'link') pill($('link'), e.status === 'connected' ? 'console connected' : e.status, e.status === 'connected' ? 'ok' : e.status === 'connecting' ? 'warn' : 'bad');
      else if (e.type === 'state') $('st-state').textContent = e.state;
      else if (e.type === 'stats') {
        $('st-state').textContent = e.stats.state; $('st-cpu').textContent = e.stats.cpu.toFixed(1) + '%';
        $('st-mem').textContent = fmtBytes(e.stats.memoryBytes) + (e.stats.memoryLimitBytes ? ' / ' + fmtBytes(e.stats.memoryLimitBytes) : '');
        $('st-disk').textContent = fmtBytes(e.stats.diskBytes); $('st-up').textContent = fmtUp(e.stats.uptimeMs);
      }
    };
    es.onerror = () => pill($('link'), 'dashboard reconnecting', 'warn');
  }

  function render(fillForm) {
    const s = state.settings;
    const banner = $('banner');
    if (!state.configured) { banner.style.display = 'block'; banner.textContent = 'Not connected: ' + (state.configError || 'fill in Settings.'); }
    else banner.style.display = 'none';
    pill($('mode'), state.readOnly ? 'read-only' : 'maintenance', state.readOnly ? '' : 'warn');
    const sel = $('server'); const prev = sel.value; sel.textContent = '';
    for (const name of Object.keys(state.servers)) { const o = document.createElement('option'); o.value = name; o.textContent = name + ' (' + state.servers[name].id + ')'; sel.appendChild(o); }
    sel.style.display = Object.keys(state.servers).length > 1 ? '' : 'none';
    if (prev && state.servers[prev]) sel.value = prev;
    $('cmd').disabled = $('send').disabled = !state.configured || state.readOnly;
    $('cmd').placeholder = state.readOnly ? 'Console is view-only while read-only mode is on' : 'Console command (no leading slash needed)';
    if (!state.configured) pill($('link'), 'not configured', 'bad');
    if (!fillForm) return;
    const f = $('setform');
    $('setpath').textContent = 'Settings file: ' + s.path;
    for (const k of ['panelUrl', 'liveServerId', 'stagingServerId', 'maxWritesPerSession', 'backupPolicy', 'checkIntervalHours', 'dashboardPort']) f.elements[k].value = s[k];
    for (const k of ['readOnly', 'backupRotate', 'allowInsecureHttp', 'allowReadServerProperties', 'allowEditServerProperties']) f.elements[k].checked = !!s[k];
    f.elements.clientKey.value = '';
    f.elements.clearClientKey.checked = false;
    $('keystate').textContent = s.clientKeySet ? 'A key is saved.' : 'No key saved.';
    hookField(f.elements.discordWebhook, $('hookstate'), $('rm-discordWebhook'), s.discordWebhookSet);
    hookField(f.elements.publicWebhook, $('pubhookstate'), $('rm-publicWebhook'), s.publicWebhookSet);
    postHint();
    $('envnote').textContent = s.envOverrides.length ? 'Set by environment variables for this dashboard (they win over the file): ' + s.envOverrides.join(', ') : '';
  }

  async function load(reconnect) {
    try { state = await api('/api/state'); render(reconnect); if (reconnect) connect(); }
    catch (e) { $('msg').textContent = e.message; }
  }

  document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('nav button').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    document.querySelectorAll('section').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + b.dataset.tab));
  }));
  $('server').addEventListener('change', connect);

  $('cmdform').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = $('cmd'); const command = input.value.trim();
    if (!command) return;
    hist.unshift(command); hist.length = Math.min(hist.length, 100); hi = -1;
    input.value = ''; $('msg').textContent = '';
    try { const r = await api('/api/command', { server: $('server').value || 'live', command }); addLine('> ' + r.sent, 'me'); }
    catch (e) { $('msg').textContent = e.message; addLine('✖ ' + e.message, 'err'); }
  });
  $('cmd').addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowUp' && hi < hist.length - 1) { hi++; $('cmd').value = hist[hi]; ev.preventDefault(); }
    else if (ev.key === 'ArrowDown') { hi = Math.max(-1, hi - 1); $('cmd').value = hi < 0 ? '' : hist[hi]; ev.preventDefault(); }
  });

  $('setform').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target; const body = {};
    for (const el of f.elements) { if (!el.name) continue; body[el.name] = el.type === 'checkbox' ? el.checked : el.value; }
    $('setmsg').textContent = 'Saving…';
    try { const r = await api('/api/settings', body); state = r.state; render(true); connect(); $('setmsg').textContent = 'Saved.'; }
    catch (e) { $('setmsg').textContent = e.message; }
  });
  $('test').addEventListener('click', async () => {
    $('setmsg').textContent = 'Testing…';
    try {
      const r = await api('/api/test', {});
      $('setmsg').textContent = Object.entries(r.result).map(([n, v]) => n + ': ' + (v.ok ? 'OK (' + v.name + ')' : v.error)).join(' · ') || 'No servers configured.';
    } catch (e) { $('setmsg').textContent = e.message; }
  });

  // A saved webhook is locked: it shows as loaded and must be removed before a new one can be entered.
  function hookField(input, stateEl, rmBtn, set) {
    input.value = ''; input.disabled = !!set;
    input.placeholder = set ? 'Loaded (hidden). Remove it to add a different one.' : 'https://discord.com/api/webhooks/…';
    pill(stateEl, set ? 'Loaded' : 'Not set', set ? 'ok' : '');
    rmBtn.style.display = set ? '' : 'none';
  }
  document.querySelectorAll('[data-clear]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Remove this saved webhook? You can then paste a new one.')) return;
    $('setmsg').textContent = 'Removing…';
    try { const r = await api('/api/settings', { [b.dataset.clear]: true }); state = r.state; render(true); connect(); $('setmsg').textContent = 'Webhook removed.'; }
    catch (e) { $('setmsg').textContent = e.message; }
  }));

  function postHint() {
    const ch = $('postchannel').value; const s = state && state.settings;
    const set = s && (ch === 'public' ? s.publicWebhookSet : s.discordWebhookSet);
    $('posthint').textContent = !set ? 'No webhook is saved for this channel yet (Settings → Discord).'
      : ch === 'public' ? 'Public: write for players. No file paths, commands, configs, plugin internals or security details.' : 'Staff only.';
    $('postbtn').disabled = !set;
  }
  $('postchannel').addEventListener('change', postHint);
  $('postmsg').addEventListener('input', () => { $('postcount').textContent = $('postmsg').value.length + ' / 8000'; });
  $('postform').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const channel = $('postchannel').value; const message = $('postmsg').value.trim();
    if (!message) return;
    if (channel === 'public' && !confirm('Post this to the PUBLIC channel? Every player will see it.')) return;
    $('poststate').textContent = 'Posting…';
    try { const r = await api('/api/post', { channel, message }); $('poststate').textContent = 'Posted (' + r.parts + ' message' + (r.parts === 1 ? '' : 's') + ').'; $('postmsg').value = ''; $('postcount').textContent = '0 / 8000'; }
    catch (e) { $('poststate').textContent = e.message; }
  });

  load(true);
  setInterval(() => load(false), 15000);
})();
</script>
</body>
</html>`;
}

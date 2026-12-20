/* popup.js — unlock flow, active-context breakdown, search, sync controls, settings, backup. */
(() => {
  'use strict';

  const D = window.GDTDomain;
  const $ = (sel) => document.querySelector(sel);
  const VIEWS = ['loading', 'setup', 'locked', 'main'];
  const isTabView = new URLSearchParams(location.search).has('tab');
  if (isTabView) document.body.classList.add('tab-view');

  let sortMode = localStorage.getItem('gdt-sort') || 'recent';
  let ctxData = null;
  let pollTimer = null;
  let searchTimer = null;
  let searchSeq = 0;
  let mainReady = false;

  /* ---------- helpers ---------- */

  async function bg(msg) {
    const res = await chrome.runtime.sendMessage(msg);
    if (!res) throw new Error('No response from the extension background');
    if (!res.ok) {
      if (res.error === 'LOCKED') { stopPolling(); mainReady = false; show('locked'); }
      throw new Error(res.error || 'Unknown error');
    }
    return res;
  }

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const c of children) if (c != null) el.append(c);
    return el;
  }

  function show(name) {
    for (const v of VIEWS) $('#view-' + v).hidden = v !== name;
    const unlocked = name === 'main';
    $('#btn-lock').hidden = !unlocked;
    $('#lock-dot').classList.toggle('unlocked', unlocked);
  }

  function setMsg(sel, text, kind) {
    const el = $(sel);
    el.textContent = text || '';
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString();
  }

  function note(text) {
    return h('div', { class: 'note', text });
  }

  function sortContacts(list, mode) {
    const arr = list.slice();
    const by = (a, b) => String(a || '').localeCompare(String(b || ''));
    if (mode === 'oldest') arr.sort((a, b) => by(a.lastSeen, b.lastSeen));
    else if (mode === 'most') arr.sort((a, b) => (b.messageCount - a.messageCount) || by(b.lastSeen, a.lastSeen));
    else if (mode === 'name') arr.sort((a, b) => by((a.displayName || a.email).toLowerCase(), (b.displayName || b.email).toLowerCase()));
    else arr.sort((a, b) => by(b.lastSeen, a.lastSeen));
    return arr;
  }

  function contactMeta(c) {
    const count = c.messageCount > 0 ? fmtNum(c.messageCount) + ' email' + (c.messageCount === 1 ? '' : 's') : 'seen live in Gmail';
    const dir = c.lastDirection === 'sent' ? 'you last emailed them' : 'last seen';
    return count + ' · ' + dir + ' ' + D.formatDate(c.lastSeen) + ' · first ' + D.formatMonthYear(c.firstSeen);
  }

  function contactRow(c, highlight) {
    const isCurrent = highlight && highlight.has(c.email);
    const copyBtn = h('button', { class: 'btn tiny', type: 'button', text: 'Copy', title: 'Copy ' + c.email });
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(c.email);
        copyBtn.textContent = 'Copied';
      } catch (_) {
        copyBtn.textContent = 'Failed';
      }
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
    });
    const name = h('div', { class: 'c-name' }, document.createTextNode(c.displayName || c.email));
    if (isCurrent) name.append(h('span', { class: 'tag you', text: 'in view' }));
    if (c.lastDirection === 'sent') name.append(h('span', { class: 'tag', text: 'sent' }));
    return h('li', { class: 'contact' + (isCurrent ? ' current' : '') },
      h('div', { class: 'c-main' },
        name,
        h('div', { class: 'c-email', text: c.email, title: c.email }),
        h('div', { class: 'c-meta', text: contactMeta(c) })
      ),
      copyBtn
    );
  }

  function contactList(list, highlight) {
    const ul = h('ul', { class: 'contact-list' });
    for (const c of list) ul.append(contactRow(c, highlight));
    return ul;
  }

  /* ---------- boot ---------- */

  async function init() {
    show('loading');
    $('#ctx-sort').value = sortMode;
    try {
      const st = await bg({ type: 'status' });
      if (!st.setUp) { show('setup'); $('#setup-pass').focus(); return; }
      if (!st.unlocked) { show('locked'); $('#unlock-pass').focus(); return; }
      await enterMain(st);
    } catch (err) {
      show('locked');
      setMsg('#unlock-msg', err.message, 'error');
    }
  }

  async function enterMain(st) {
    const status = st || await bg({ type: 'status' });
    show('main');
    fillSettings(status.settings);
    showRedirect(status.redirectUrl);
    renderSync(status.sync);
    if (status.sync && status.sync.running) startPolling();
    mainReady = true;
    loadContext().catch((err) => {
      $('#ctx-body').textContent = '';
      $('#ctx-body').append(note('Could not load context: ' + err.message));
    });
    const q = $('#search').value.trim();
    if (q) runSearch(q);
  }

  /* ---------- setup / unlock / lock ---------- */

  $('#form-setup').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pass = $('#setup-pass').value;
    const confirm = $('#setup-confirm').value;
    if (pass.length < 8) { setMsg('#setup-msg', 'Use at least 8 characters.', 'error'); return; }
    if (pass !== confirm) { setMsg('#setup-msg', 'Passphrases do not match.', 'error'); return; }
    const btn = $('#btn-setup');
    btn.disabled = true;
    btn.textContent = 'Deriving key…';
    setMsg('#setup-msg', '');
    try {
      await bg({ type: 'setup', passphrase: pass });
      $('#setup-pass').value = '';
      $('#setup-confirm').value = '';
      await enterMain();
    } catch (err) {
      setMsg('#setup-msg', err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create & unlock';
    }
  });

  $('#form-unlock').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#btn-unlock');
    btn.disabled = true;
    btn.textContent = 'Unlocking…';
    setMsg('#unlock-msg', '');
    try {
      await bg({ type: 'unlock', passphrase: $('#unlock-pass').value });
      $('#unlock-pass').value = '';
      await enterMain();
    } catch (err) {
      setMsg('#unlock-msg', err.message, 'error');
      $('#unlock-pass').select();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Unlock';
    }
  });

  $('#btn-lock').addEventListener('click', async () => {
    await bg({ type: 'lock' }).catch(() => {});
    stopPolling();
    mainReady = false;
    $('#search').value = '';
    $('#search-results').textContent = '';
    show('locked');
    $('#unlock-pass').focus();
  });

  $('#btn-open-tab').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?tab=1') });
    if (!isTabView) window.close();
  });

  /* ---------- active context ---------- */

  async function loadContext() {
    const body = $('#ctx-body');
    const title = $('#ctx-title');
    body.textContent = '';
    ctxData = null;
    if (isTabView) {
      title.textContent = 'Current tab';
      body.append(note('Open this from the toolbar icon to see the contacts for the page you are on. Search works here.'));
      return;
    }
    let tab = null;
    try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch (_) { tab = null; }
    const host = tab ? D.hostFromUrl(tab.url || '') : '';
    if (!host) {
      title.textContent = 'Current tab';
      body.append(note('No website in this tab.'));
      return;
    }
    if (host === 'mail.google.com') {
      title.textContent = 'Gmail';
      let ctx = null;
      try { ctx = await chrome.tabs.sendMessage(tab.id, { type: 'getGmailContext' }); } catch (_) { ctx = null; }
      if (!ctx) {
        body.append(note('Reload the Gmail tab so the extension can read it.'));
        return;
      }
      if (!ctx.emails || !ctx.emails.length) {
        body.append(note('Open an email thread or add recipients to a compose window to see everyone you know at that domain.'));
        return;
      }
      const res = await bg({ type: 'lookupEmails', emails: ctx.emails, self: ctx.self });
      ctxData = { kind: 'gmail', results: res.results || [] };
      renderContext();
      return;
    }
    title.textContent = D.getRootDomain(host);
    const res = await bg({ type: 'lookupHost', host });
    ctxData = { kind: 'host', result: res.result };
    renderContext();
  }

  function renderDomainBlock(container, r, highlight, showHeader) {
    if (showHeader) {
      const n = r.all.length;
      container.append(h('h3', { text: '@' + r.rootDomain + (r.excludedFreeMail ? ' (free-mail)' : ' — ' + n + ' contact' + (n === 1 ? '' : 's')) }));
    }
    if (r.excludedFreeMail) {
      if (r.all.length) container.append(contactList(sortContacts(r.all, sortMode), highlight));
      container.append(note('@' + r.rootDomain + ' is a free-mail provider, so its senders are not grouped together.'));
      return;
    }
    if (!r.known || !r.all.length) {
      container.append(note('No one from @' + r.rootDomain + ' is in your index yet.'));
      return;
    }
    container.append(contactList(sortContacts(r.all, sortMode), highlight));
  }

  function renderContext() {
    const body = $('#ctx-body');
    body.textContent = '';
    if (!ctxData) return;
    if (ctxData.kind === 'host') {
      const r = ctxData.result;
      if (!r || !r.rootDomain) { body.append(note('Nothing to look up for this page.')); return; }
      if (r.known && r.all.length) {
        body.append(h('div', { class: 'small muted', text: fmtNum(r.all.length) + ' contact' + (r.all.length === 1 ? '' : 's') + ' · ' + fmtNum(r.totalMessages) + ' messages indexed' }));
      }
      renderDomainBlock(body, r, null, false);
      return;
    }
    if (!ctxData.results.length) { body.append(note('No addresses found in this view.')); return; }
    for (const r of ctxData.results) renderDomainBlock(body, r, new Set(r.queried), true);
  }

  $('#ctx-sort').addEventListener('change', (e) => {
    sortMode = e.target.value;
    localStorage.setItem('gdt-sort', sortMode);
    renderContext();
  });

  /* ---------- search ---------- */

  async function runSearch(q) {
    const seq = ++searchSeq;
    const box = $('#search-results');
    if (!q) { box.textContent = ''; return; }
    try {
      const res = await bg({ type: 'search', query: q });
      if (seq !== searchSeq) return;
      renderSearch(res.results || []);
    } catch (err) {
      if (seq !== searchSeq) return;
      box.textContent = '';
      box.append(note(err.message));
    }
  }

  function renderSearch(list) {
    const box = $('#search-results');
    box.textContent = '';
    if (!list.length) { box.append(note('No matches.')); return; }
    box.append(h('div', { class: 'result-count', text: list.length >= 300 ? 'Showing first 300 matches' : list.length + ' match' + (list.length === 1 ? '' : 'es') }));
    const groups = new Map();
    for (const c of list) {
      const key = c.individual ? '~free' : c.rootDomain;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    for (const [key, items] of groups) {
      box.append(h('h3', { text: key === '~free' ? 'Free-mail contacts' : '@' + key }));
      box.append(contactList(items));
    }
  }

  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => runSearch(q), 180);
  });

  /* ---------- sync ---------- */

  const PHASE_LABEL = { idle: 'idle', auth: 'signing in', profile: 'starting', scanning: 'scanning', done: 'up to date', error: 'error' };

  function renderSync(s) {
    if (!s) return;
    const stats = s.stats || { uniqueDomains: 0, totalContacts: 0 };
    $('#stat-scanned').textContent = fmtNum(s.messagesScanned);
    $('#stat-domains').textContent = fmtNum(stats.uniqueDomains);
    $('#stat-contacts').textContent = fmtNum(stats.totalContacts);

    const phase = s.running ? s.phase : (s.phase === 'idle' && s.lastSyncAt ? 'done' : s.phase);
    const pill = $('#sync-phase');
    pill.textContent = PHASE_LABEL[phase] || phase;
    pill.className = 'pill' + (s.running ? ' running' : phase === 'error' ? ' error' : phase === 'done' ? ' done' : '');

    const prog = $('#sync-progress');
    const bar = $('#sync-bar');
    prog.hidden = !s.running;
    if (s.running && s.full && s.estimatedTotal) {
      prog.classList.remove('indeterminate');
      bar.style.width = Math.min(100, (s.sessionScanned / s.estimatedTotal) * 100).toFixed(1) + '%';
    } else if (s.running) {
      prog.classList.add('indeterminate');
      bar.style.width = '';
    }

    let detail = '';
    if (s.running) {
      detail = (s.full ? 'Full rebuild' : 'Syncing new mail') + ' · ' + fmtNum(s.sessionScanned) + ' processed';
      if (s.pageSize) detail += ' · page ' + fmtNum(s.pageFetched) + '/' + fmtNum(s.pageSize);
      if (s.full && s.estimatedTotal) detail += ' of ~' + fmtNum(s.estimatedTotal);
    } else if (s.lastSyncAt) {
      detail = 'Last sync ' + new Date(s.lastSyncAt).toLocaleString();
      if (s.stats && s.stats.individuals) detail += ' · ' + fmtNum(s.stats.individuals) + ' free-mail contacts';
    } else {
      detail = 'Not synced yet. "Sync new mail" reads From/To/Cc/Date headers only — never message bodies.';
    }
    $('#sync-detail').textContent = detail;

    $('#btn-sync').hidden = s.running;
    $('#btn-full').hidden = s.running;
    $('#set-history').disabled = s.running;
    $('#btn-sync').textContent = s.hasCheckpoint ? 'Sync new mail' : 'Start first sync';
    $('#btn-resume').hidden = s.running || !s.hasResume;
    $('#btn-cancel').hidden = !s.running;
    setMsg('#sync-msg', !s.running && s.error ? s.error : '', s.error ? 'error' : '');
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(async () => {
      try {
        const res = await bg({ type: 'getSyncStatus' });
        renderSync(res.sync);
        if (!res.sync.running) { stopPolling(); loadContext().catch(() => {}); }
      } catch (_) { stopPolling(); }
    }, 1000);
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  async function beginSync(opts) {
    setMsg('#sync-msg', '');
    try {
      const res = await bg({ type: 'startSync', ...opts });
      renderSync(res.sync);
      startPolling();
    } catch (err) {
      setMsg('#sync-msg', err.message, 'error');
    }
  }

  $('#set-history').addEventListener('change', async (e) => {
    try {
      await bg({ type: 'saveSettings', settings: { historyDays: Number(e.target.value) } });
      setMsg('#sync-msg', 'Saved. Applies to the first sync and to Full rebuild; later syncs only fetch new mail.', 'ok');
    } catch (err) {
      setMsg('#sync-msg', err.message, 'error');
    }
  });

  $('#btn-sync').addEventListener('click', () => beginSync({ full: false }));
  $('#btn-resume').addEventListener('click', () => beginSync({ resume: true }));
  $('#btn-full').addEventListener('click', () => {
    if (!window.confirm('Full rebuild clears the local index and re-reads all Gmail message headers. Continue?')) return;
    beginSync({ full: true });
  });
  $('#btn-cancel').addEventListener('click', async () => {
    try {
      const res = await bg({ type: 'cancelSync' });
      renderSync(res.sync);
    } catch (err) {
      setMsg('#sync-msg', err.message, 'error');
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'syncProgress' && mainReady) {
      renderSync(msg.status);
      if (msg.status.running) startPolling();
    }
  });

  /* ---------- settings ---------- */

  function fillSettings(s) {
    if (!s) return;
    $('#set-exclude').checked = Boolean(s.excludeFreeMail);
    $('#set-freemail').value = (s.freeMailDomains || []).join('\n');
    $('#set-banner').checked = Boolean(s.showBanner);
    $('#set-live').checked = Boolean(s.liveCapture);
    $('#set-badge').checked = Boolean(s.websiteBadge);
    $('#set-autolock').value = String(s.autoLockMinutes != null ? s.autoLockMinutes : 15);
    $('#set-screenlock').checked = s.lockOnScreenLock !== false;
    $('#set-history').value = String(s.historyDays || 0);
  }

  $('#form-settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await bg({
        type: 'saveSettings',
        settings: {
          excludeFreeMail: $('#set-exclude').checked,
          freeMailDomains: $('#set-freemail').value,
          showBanner: $('#set-banner').checked,
          liveCapture: $('#set-live').checked,
          websiteBadge: $('#set-badge').checked,
          autoLockMinutes: Number($('#set-autolock').value),
          lockOnScreenLock: $('#set-screenlock').checked
        }
      });
      fillSettings(res.settings);
      setMsg('#settings-msg', 'Saved.', 'ok');
      loadContext().catch(() => {});
    } catch (err) {
      setMsg('#settings-msg', err.message, 'error');
    }
  });

  function showRedirect(url) {
    $('#redirect-info').hidden = !url;
    if (url) $('#redirect-url').value = url;
  }

  $('#btn-copy-redirect').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#redirect-url').value);
      setMsg('#settings-msg', 'Redirect URI copied.', 'ok');
    } catch (err) {
      $('#redirect-url').select();
      setMsg('#settings-msg', 'Select the field and copy it manually.', 'error');
    }
  });

  $('#btn-reset-freemail').addEventListener('click', () => {
    $('#set-freemail').value = D.DEFAULT_FREE_MAIL.slice().sort().join('\n');
    setMsg('#settings-msg', 'Default list restored — press Save to apply.', '');
  });

  $('#btn-signout').addEventListener('click', async () => {
    try {
      await bg({ type: 'signOutGoogle' });
      setMsg('#settings-msg', 'Cached Google token cleared. You will be asked to sign in on the next sync.', 'ok');
    } catch (err) {
      setMsg('#settings-msg', err.message, 'error');
    }
  });

  /* ---------- backup ---------- */

  $('#btn-export').addEventListener('click', async () => {
    try {
      const res = await bg({ type: 'exportBackup' });
      const blob = new Blob([JSON.stringify(res.backup)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().slice(0, 10);
      const a = h('a', { href: url, download: 'domain-tracker-backup-' + stamp + '.json' });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setMsg('#backup-msg', 'Exported ' + fmtNum(res.backup.records.length) + ' encrypted records.', 'ok');
    } catch (err) {
      setMsg('#backup-msg', err.message, 'error');
    }
  });

  if (!isTabView) {
    $('#import-hint').textContent = 'Tip: if the popup closes when the file picker opens, use ⤢ to open this page in a tab and import there.';
  }

  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const count = Array.isArray(data.records) ? data.records.length : 0;
      if (!window.confirm('Replace ALL local data with this backup (' + count + ' records)? You will need the backup\'s passphrase to unlock.')) return;
      const res = await bg({ type: 'importBackup', backup: data });
      stopPolling();
      mainReady = false;
      show('locked');
      setMsg('#unlock-msg', 'Imported ' + fmtNum(res.imported) + ' records. Unlock with the passphrase used for that backup.', 'ok');
    } catch (err) {
      setMsg('#backup-msg', err instanceof SyntaxError ? 'That file is not valid JSON.' : err.message, 'error');
    }
  });

  window.addEventListener('unload', stopPolling);

  init();
})();

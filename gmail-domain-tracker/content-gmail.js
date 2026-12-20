/* content-gmail.js — runs on mail.google.com.
 * 1. Passively captures sender addresses visible in the inbox list / open threads.
 * 2. Detects the active context (open thread participants, or recipients in a compose window).
 * 3. Shows a dismissible floating card listing OTHER known contacts at the same @domain,
 *    with Copy and (in compose) Add to Cc buttons.
 * All data goes only to this extension's service worker. Nothing touches the network. */
(() => {
  'use strict';
  if (window.__gdtContentLoaded) return;
  window.__gdtContentLoaded = true;

  const D = window.GDTDomain;
  const ROOT_ID = 'gdt-root';
  const DEBOUNCE_MS = 450;
  const MAX_ROWS = 5;
  const RECIPIENT_FIELD_RE = /\b(to|cc|bcc)\b|recipient/i;

  let alive = true;
  let selfEmail = '';
  let lastSignature = '';
  let evalTimer = null;
  let liveTimer = null;
  let lastFocused = null;
  let lockedDismissed = false;
  let currentContext = { kind: 'none', emails: [], composeRoot: null };
  const liveSent = new Set();
  const livePending = [];
  const dismissed = new Set();
  const expanded = new Set();

  /* ---------- plumbing ---------- */

  function extensionAlive() {
    try { return Boolean(chrome.runtime && chrome.runtime.id); } catch (_) { return false; }
  }

  async function send(msg) {
    if (!extensionAlive()) { teardown(); return null; }
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (_) {
      if (!extensionAlive()) teardown();
      return null;
    }
  }

  function isVisible(el) {
    return Boolean(el) && el.isConnected && (el.offsetParent !== null || el.getClientRects().length > 0);
  }

  function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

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

  function detectSelf() {
    const fromTitle = D.extractEmails(document.title)[0];
    if (fromTitle) return fromTitle;
    const acct = document.querySelector('a[aria-label*="@"][href*="accounts.google.com"], [aria-label*="Google Account"][aria-label*="@"]');
    if (acct) {
      const e = D.extractEmails(acct.getAttribute('aria-label'))[0];
      if (e) return e;
    }
    return '';
  }

  /* ---------- live sender capture ---------- */

  function captureLive() {
    const nodes = document.querySelectorAll('tr.zA span[email], span.gD[email]');
    for (const el of nodes) {
      const email = D.normalizeEmail(el.getAttribute('email'));
      if (!D.isValidEmail(email) || email === selfEmail || liveSent.has(email)) continue;
      liveSent.add(email);
      let name = (el.getAttribute('name') || el.textContent || '').trim();
      if (!name || name.toLowerCase() === 'me' || name.toLowerCase() === email) name = '';
      livePending.push({ email, displayName: name });
    }
    if (livePending.length && !liveTimer) liveTimer = setTimeout(flushLive, 2000);
  }

  async function flushLive() {
    liveTimer = null;
    while (livePending.length) {
      const batch = livePending.splice(0, 200);
      const res = await send({ type: 'liveSeen', contacts: batch });
      if (!res || !res.ok || res.locked) {
        // Locked or unavailable: forget these so they are retried after unlock.
        for (const c of batch) liveSent.delete(c.email);
        livePending.length = 0;
        return;
      }
    }
  }

  /* ---------- context detection ---------- */

  function findComposeRoots() {
    const roots = new Set();
    for (const subj of document.querySelectorAll('input[name="subjectbox"]')) {
      const root = subj.closest('div[role="dialog"]') || subj.closest('.M9') || subj.closest('.AD') || subj.closest('form');
      if (root && isVisible(root)) roots.add(root);
    }
    return [...roots];
  }

  function composeRecipients(root) {
    const set = new Set();
    for (const el of root.querySelectorAll('[data-hovercard-id], [email]')) {
      if (el.closest('.gmail_quote, .adL, [contenteditable="true"]')) continue;
      const v = D.normalizeEmail(el.getAttribute('email') || el.getAttribute('data-hovercard-id'));
      if (D.isValidEmail(v)) set.add(v);
    }
    for (const inp of root.querySelectorAll('input, textarea')) {
      if (inp.name === 'subjectbox') continue;
      if (inp.type === 'hidden' && !/^(to|cc|bcc)$/i.test(inp.name || '')) continue;
      const label = (inp.getAttribute('aria-label') || '') + ' ' + (inp.name || '');
      if (!RECIPIENT_FIELD_RE.test(label)) continue;
      for (const e of D.extractEmails(inp.value)) set.add(e);
    }
    set.delete(selfEmail);
    return [...set];
  }

  function threadParticipants() {
    const subject = [...document.querySelectorAll('h2.hP')].find(isVisible);
    if (!subject) return [];
    const set = new Set();
    for (const el of document.querySelectorAll('span.gD[email], span.g2[email]')) {
      if (!isVisible(el)) continue;
      const v = D.normalizeEmail(el.getAttribute('email'));
      if (D.isValidEmail(v)) set.add(v);
    }
    set.delete(selfEmail);
    return [...set];
  }

  function computeContext() {
    const composes = findComposeRoots()
      .map((root) => ({ root, emails: composeRecipients(root) }))
      .filter((c) => c.emails.length);
    if (composes.length) {
      const preferred = composes.find((c) => lastFocused && c.root.contains(lastFocused)) || composes[composes.length - 1];
      return { kind: 'compose', emails: preferred.emails, composeRoot: preferred.root };
    }
    const participants = threadParticipants();
    if (participants.length) return { kind: 'thread', emails: participants, composeRoot: null };
    return { kind: 'none', emails: [], composeRoot: null };
  }

  /* ---------- evaluation loop ---------- */

  function schedule(delay) {
    if (!alive) return;
    clearTimeout(evalTimer);
    evalTimer = setTimeout(evaluate, delay == null ? DEBOUNCE_MS : delay);
  }

  async function evaluate() {
    if (!alive) return;
    if (!selfEmail) selfEmail = detectSelf();
    captureLive();
    const ctx = computeContext();
    currentContext = ctx;
    const sig = ctx.kind + '|' + ctx.emails.slice().sort().join(',');
    if (sig === lastSignature) return;
    lastSignature = sig;
    if (!ctx.emails.length) { render(ctx, []); return; }
    const res = await send({ type: 'lookupEmails', emails: ctx.emails, self: selfEmail });
    if (sig !== lastSignature) return;
    if (!res || !res.ok) { render(ctx, []); return; }
    if (res.showBanner === false) { render(ctx, []); return; }
    if (res.locked) { renderLocked(); return; }
    render(ctx, res.results || []);
  }

  /* ---------- UI ---------- */

  function ensureRoot() {
    let root = document.getElementById(ROOT_ID);
    if (!root) {
      root = h('div', { id: ROOT_ID, role: 'complementary', 'aria-label': 'Domain Tracker suggestions' });
      document.body.appendChild(root);
    }
    return root;
  }

  function toast(text) {
    const root = ensureRoot();
    const t = h('div', { class: 'gdt-toast', role: 'status', text });
    root.appendChild(t);
    setTimeout(() => t.remove(), 2200);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const ta = h('textarea', { style: 'position:fixed;opacity:0;top:0;left:0' });
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  }

  function findCcField(root) {
    for (const f of root.querySelectorAll('input[aria-label], textarea[name="cc"], input[name="cc"]')) {
      if (f.type === 'hidden') continue;
      const label = f.getAttribute('aria-label') || f.name || '';
      if (/\bcc\b/i.test(label) && isVisible(f)) return f;
    }
    return null;
  }

  async function addToCc(composeRoot, email) {
    if (!composeRoot || !composeRoot.isConnected) return false;
    let field = findCcField(composeRoot);
    if (!field) {
      const toggle = composeRoot.querySelector('[aria-label*="Add Cc" i], [data-tooltip*="Add Cc" i], span.aB.gQ.pE');
      if (toggle) {
        toggle.click();
        for (let i = 0; i < 10 && !field; i++) { await wait(80); field = findCcField(composeRoot); }
      }
    }
    if (!field) return false;
    field.focus();
    const inserted = document.execCommand('insertText', false, email + ', ');
    if (!inserted) field.value = (field.value ? field.value.replace(/[,\s]*$/, ', ') : '') + email + ', ';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function contactMeta(c) {
    const count = c.messageCount > 0 ? c.messageCount + ' email' + (c.messageCount === 1 ? '' : 's') : 'seen in inbox';
    const dir = c.lastDirection === 'sent' ? 'last emailed by you' : 'last seen';
    return count + ', ' + dir + ' ' + D.formatMonthYear(c.lastSeen);
  }

  function contactRow(c, ctx) {
    const label = c.displayName ? c.displayName + ' <' + c.email + '>' : c.email;
    const actions = h('div', { class: 'gdt-actions' },
      h('button', {
        class: 'gdt-btn', type: 'button', text: 'Copy', title: 'Copy ' + c.email,
        onclick: async (e) => {
          e.stopPropagation();
          toast((await copyText(c.email)) ? 'Copied ' + c.email : 'Copy failed');
        }
      })
    );
    if (ctx.kind === 'compose') {
      actions.append(h('button', {
        class: 'gdt-btn gdt-primary', type: 'button', text: 'Add to Cc', title: 'Add ' + c.email + ' to Cc',
        onclick: async (e) => {
          e.stopPropagation();
          const ok = await addToCc(currentContext.composeRoot || ctx.composeRoot, c.email);
          if (ok) { toast('Added ' + c.email + ' to Cc'); return; }
          const copied = await copyText(c.email);
          toast(copied ? 'Cc field not found — copied instead' : 'Cc field not found');
        }
      }));
    }
    return h('li', { class: 'gdt-row' },
      h('div', { class: 'gdt-who' },
        h('div', { class: 'gdt-name', text: label, title: label }),
        h('div', { class: 'gdt-meta', text: contactMeta(c) })
      ),
      actions
    );
  }

  function card(ctx, r) {
    const key = ctx.kind + ':' + r.rootDomain;
    const n = r.others.length;
    const allReceived = r.others.every((c) => c.lastDirection === 'received' || c.messageCount === 0);
    const headline = n + ' other contact' + (n === 1 ? '' : 's') + ' at @' + r.rootDomain + ' ' +
      (allReceived ? (n === 1 ? 'has emailed you before' : 'have emailed you before') : 'in your mail history');
    const list = h('ul', { class: 'gdt-list' });
    const showAll = expanded.has(key);
    const rows = showAll ? r.others : r.others.slice(0, MAX_ROWS);
    for (const c of rows) list.append(contactRow(c, ctx));
    const body = h('div', { class: 'gdt-card', 'data-domain': r.rootDomain },
      h('div', { class: 'gdt-head' },
        h('div', { class: 'gdt-title' }, h('strong', { text: headline })),
        h('button', {
          class: 'gdt-close', type: 'button', 'aria-label': 'Dismiss', title: 'Dismiss', text: '×',
          onclick: () => { dismissed.add(key); body.remove(); }
        })
      ),
      list
    );
    if (n > MAX_ROWS) {
      body.append(h('button', {
        class: 'gdt-more', type: 'button',
        text: showAll ? 'Show fewer' : 'Show ' + (n - MAX_ROWS) + ' more',
        onclick: () => {
          if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
          lastSignature = '';
          schedule(0);
        }
      }));
    }
    return body;
  }

  function render(ctx, results) {
    const root = ensureRoot();
    for (const node of [...root.querySelectorAll('.gdt-card, .gdt-locked')]) node.remove();
    for (const r of results) {
      if (r.excludedFreeMail || !r.others || !r.others.length) continue;
      if (dismissed.has(ctx.kind + ':' + r.rootDomain)) continue;
      root.appendChild(card(ctx, r));
    }
  }

  function renderLocked() {
    const root = ensureRoot();
    for (const node of [...root.querySelectorAll('.gdt-card, .gdt-locked')]) node.remove();
    if (lockedDismissed) return;
    const pill = h('div', { class: 'gdt-locked', role: 'status' },
      h('span', { text: 'Domain Tracker is locked — click the toolbar icon to unlock.' }),
      h('button', {
        class: 'gdt-close', type: 'button', 'aria-label': 'Dismiss', text: '×',
        onclick: () => { lockedDismissed = true; pill.remove(); }
      })
    );
    root.appendChild(pill);
  }

  /* ---------- lifecycle ---------- */

  const observer = new MutationObserver((mutations) => {
    const root = document.getElementById(ROOT_ID);
    if (root && mutations.every((m) => root.contains(m.target))) return;
    schedule();
  });

  function onFocusIn(e) {
    lastFocused = e.target;
    schedule();
  }

  function onInput(e) {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) schedule();
  }

  function onHashChange() {
    lastSignature = '';
    schedule(150);
  }

  function onMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string') return false;
    if (msg.type === 'getGmailContext') {
      if (!selfEmail) selfEmail = detectSelf();
      const ctx = computeContext();
      sendResponse({ kind: ctx.kind, emails: ctx.emails, self: selfEmail });
      return false;
    }
    if (msg.type === 'gdtRefresh') {
      lastSignature = '';
      schedule(0);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  }

  function teardown() {
    if (!alive) return;
    alive = false;
    observer.disconnect();
    clearTimeout(evalTimer);
    clearTimeout(liveTimer);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('input', onInput, true);
    window.removeEventListener('hashchange', onHashChange);
    const root = document.getElementById(ROOT_ID);
    if (root) root.remove();
  }

  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('input', onInput, true);
  window.addEventListener('hashchange', onHashChange);
  chrome.runtime.onMessage.addListener(onMessage);
  schedule(1000);
})();

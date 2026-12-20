/* background.js — MV3 service worker.
 * Owns the unlocked key, the decrypted in-memory index, IndexedDB writes,
 * Gmail sync, toolbar badges, and all lookups for the popup / content script. */
// Chrome runs this as a service worker (needs importScripts). Firefox runs it as an
// event page where manifest background.scripts already loaded the helpers first.
if (typeof importScripts === 'function' && typeof self.GDTDomain === 'undefined') {
  importScripts('domain-utils.js', 'crypto.js', 'db.js', 'gmail-api.js');
}

const D = self.GDTDomain;
const C = self.GDTCrypto;
const DB = self.GDTDB;
const G = self.GDTGmail;

const DEFAULT_SETTINGS = Object.freeze({
  excludeFreeMail: true,
  freeMailDomains: D.DEFAULT_FREE_MAIL.slice(),
  showBanner: true,
  liveCapture: true,
  websiteBadge: true,
  autoLockMinutes: 15,
  lockOnScreenLock: true,
  historyDays: 0
});

const ALLOWED_HISTORY_DAYS = [0, 7, 30, 90, 180, 365, 730];

const AUTOLOCK_ALARM = 'gdt-autolock';
const ALLOWED_AUTOLOCK = [0, 5, 10, 15, 30, 60, 120];

const CONTENT_ALLOWED = new Set(['lookupEmails', 'liveSeen', 'status']);
const BADGE_COLOR = '#3b82f6';
const VERIFIER_AAD = 'gdt-verifier';

const state = {
  keys: null,
  cache: null,          // Map<recordId, record>
  loading: null,
  dirty: new Set(),
  idMemo: new Map(),
  settings: null,
  flushTimer: null,
  lastBroadcast: 0,
  lastActivity: 0,
  lastActivitySaved: 0,
  sync: freshSync()
};

function freshSync() {
  return {
    running: false, phase: 'idle', full: false, abort: false,
    messagesScanned: 0, pageFetched: 0, pageSize: 0, estimatedTotal: 0,
    startedAt: null, finishedAt: null, error: null
  };
}

if (chrome.storage.session.setAccessLevel) {
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
}

/* ---------------- settings ---------------- */

async function getSettings() {
  if (state.settings) return state.settings;
  const { settings } = await chrome.storage.local.get('settings');
  state.settings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  state.settings.freeMailDomains = D.normalizeDomainList(state.settings.freeMailDomains);
  return state.settings;
}

async function saveSettings(input) {
  const current = await getSettings();
  const next = {
    excludeFreeMail: input.excludeFreeMail !== undefined ? Boolean(input.excludeFreeMail) : current.excludeFreeMail,
    freeMailDomains: input.freeMailDomains !== undefined ? D.normalizeDomainList(input.freeMailDomains) : current.freeMailDomains,
    showBanner: input.showBanner !== undefined ? Boolean(input.showBanner) : current.showBanner,
    liveCapture: input.liveCapture !== undefined ? Boolean(input.liveCapture) : current.liveCapture,
    websiteBadge: input.websiteBadge !== undefined ? Boolean(input.websiteBadge) : current.websiteBadge,
    autoLockMinutes: input.autoLockMinutes !== undefined && ALLOWED_AUTOLOCK.includes(Number(input.autoLockMinutes))
      ? Number(input.autoLockMinutes) : current.autoLockMinutes,
    lockOnScreenLock: input.lockOnScreenLock !== undefined ? Boolean(input.lockOnScreenLock) : current.lockOnScreenLock,
    historyDays: input.historyDays !== undefined && ALLOWED_HISTORY_DAYS.includes(Number(input.historyDays))
      ? Number(input.historyDays) : current.historyDays
  };
  state.settings = next;
  await chrome.storage.local.set({ settings: next });
  await touchActivity(true);
  await armAutoLock();
  refreshAllBadges();
  notifyGmailTabs();
  return next;
}

async function getSyncStore() {
  const { syncState } = await chrome.storage.local.get('syncState');
  return syncState || {};
}

async function setSyncStore(patch) {
  const next = { ...(await getSyncStore()), ...patch };
  await chrome.storage.local.set({ syncState: next });
  return next;
}

/* ---------------- keys & lock state ---------------- */

async function isSetUp() {
  return Boolean(await DB.getMeta('kdf'));
}

async function getKeys() {
  if (state.keys) return state.keys;
  const { gdtKeys } = await chrome.storage.session.get('gdtKeys');
  if (!gdtKeys) return null;
  state.keys = await C.importKeys({ aesRaw: C.fromB64(gdtKeys.a), hmacRaw: C.fromB64(gdtKeys.h) });
  return state.keys;
}

async function requireKeys() {
  const keys = await getKeys();
  if (!keys) throw new Error('LOCKED');
  return keys;
}

function validatePassphrase(pass) {
  if (typeof pass !== 'string' || pass.length < 8) throw new Error('Passphrase must be at least 8 characters');
  if (pass.length > 1024) throw new Error('Passphrase is too long');
}

async function activate(material, keys) {
  await chrome.storage.session.set({ gdtKeys: { a: C.toB64(material.aesRaw), h: C.toB64(material.hmacRaw) } });
  state.keys = keys;
  state.cache = null;
  state.idMemo.clear();
  await ensureLoaded();
  await touchActivity(true);
  await armAutoLock();
  refreshAllBadges();
  notifyGmailTabs();
}

async function setup(pass) {
  validatePassphrase(pass);
  if (await isSetUp()) throw new Error('A passphrase is already set');
  const salt = C.randomBytes(C.SALT_BYTES);
  const kdf = { v: 1, algo: 'PBKDF2-SHA256', salt: C.toB64(salt), iterations: C.PBKDF2_ITERATIONS };
  const material = await C.deriveKeyMaterial(pass, salt, kdf.iterations);
  const keys = await C.importKeys(material);
  const verifier = await C.encryptJSON(keys.aesKey, { check: 'gdt-ok', createdAt: new Date().toISOString() }, VERIFIER_AAD);
  await DB.setMeta('kdf', kdf);
  await DB.setMeta('verifier', verifier);
  await activate(material, keys);
}

async function unlock(pass) {
  if (typeof pass !== 'string' || !pass) throw new Error('Enter your passphrase');
  const kdf = await DB.getMeta('kdf');
  const verifier = await DB.getMeta('verifier');
  if (!kdf || !verifier) throw new Error('No passphrase has been set up');
  const material = await C.deriveKeyMaterial(pass, C.fromB64(kdf.salt), kdf.iterations);
  const keys = await C.importKeys(material);
  try {
    const v = await C.decryptJSON(keys.aesKey, verifier, VERIFIER_AAD);
    if (!v || v.check !== 'gdt-ok') throw new Error('bad');
  } catch (_) {
    throw new Error('Wrong passphrase');
  }
  await activate(material, keys);
}

async function lock() {
  state.sync.abort = true;
  if (state.flushTimer) { clearTimeout(state.flushTimer); state.flushTimer = null; }
  try { await flush(); } catch (_) { /* locked mid-flush; data already persisted up to last flush */ }
  await chrome.storage.session.remove(['gdtKeys', 'gdtLastActivity']);
  await chrome.alarms.clear(AUTOLOCK_ALARM).catch(() => {});
  state.keys = null;
  state.cache = null;
  state.dirty.clear();
  state.idMemo.clear();
  refreshAllBadges();
  notifyGmailTabs();
}

/* ---------------- auto-lock ---------------- */

// Activity = using the popup, or opening threads / typing recipients in Gmail.
async function touchActivity(force) {
  const now = Date.now();
  state.lastActivity = now;
  if (force || now - state.lastActivitySaved > 30000) {
    state.lastActivitySaved = now;
    await chrome.storage.session.set({ gdtLastActivity: now }).catch(() => {});
  }
}

async function getLastActivity() {
  if (state.lastActivity) return state.lastActivity;
  const { gdtLastActivity } = await chrome.storage.session.get('gdtLastActivity');
  state.lastActivity = gdtLastActivity || Date.now();
  return state.lastActivity;
}

async function armAutoLock() {
  const settings = await getSettings();
  if (!(await getKeys()) || !settings.autoLockMinutes) {
    await chrome.alarms.clear(AUTOLOCK_ALARM).catch(() => {});
    return;
  }
  const existing = await chrome.alarms.get(AUTOLOCK_ALARM).catch(() => null);
  if (!existing) chrome.alarms.create(AUTOLOCK_ALARM, { periodInMinutes: 1 });
}

async function checkAutoLock() {
  if (!(await getKeys())) { await chrome.alarms.clear(AUTOLOCK_ALARM).catch(() => {}); return; }
  const settings = await getSettings();
  if (!settings.autoLockMinutes || state.sync.running) return;
  const idleMs = Date.now() - (await getLastActivity());
  if (idleMs >= settings.autoLockMinutes * 60000) await lock();
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTOLOCK_ALARM) checkAutoLock().catch(() => {});
});

if (chrome.idle && chrome.idle.onStateChanged) {
  chrome.idle.onStateChanged.addListener(async (newState) => {
    if (newState !== 'locked') return;
    const settings = await getSettings();
    if (settings.lockOnScreenLock && !state.sync.running && (await getKeys())) await lock();
  });
}

/* ---------------- in-memory decrypted index ---------------- */

async function ensureLoaded() {
  const keys = await requireKeys();
  if (state.cache) return state.cache;
  if (!state.loading) {
    state.loading = (async () => {
      const rows = await DB.getAllRecords();
      const map = new Map();
      for (const row of rows) {
        try {
          map.set(row.id, await C.decryptJSON(keys.aesKey, row, row.id));
        } catch (_) {
          console.warn('[GDT] Skipping undecryptable record', row.id);
        }
      }
      if (state.keys === keys) state.cache = map;
      return map;
    })().finally(() => { state.loading = null; });
  }
  return state.loading;
}

async function idFor(key) {
  const memo = state.idMemo.get(key);
  if (memo) return memo;
  const keys = await requireKeys();
  const id = await C.hmacHex(keys.hmacKey, key);
  if (state.idMemo.size > 50000) state.idMemo.clear();
  state.idMemo.set(key, id);
  return id;
}

function classify(p, settings) {
  if (settings.excludeFreeMail && D.isFreeMailDomain(p.fullDomain, settings.freeMailDomains)) {
    return { key: 'e:' + p.email, individual: true };
  }
  return { key: 'd:' + p.rootDomain, individual: false };
}

function minIso(a, b) { return !a ? b : !b ? a : (a < b ? a : b); }
function maxIso(a, b) { return !a ? b : !b ? a : (a > b ? a : b); }

// obs: { date: ISO string, direction: 'received'|'sent', countable: bool, source: 'api'|'live' }
async function ingest(p, obs, settings) {
  const cache = await ensureLoaded();
  const cls = classify(p, settings);
  const id = await idFor(cls.key);
  let rec = cache.get(id);
  if (!rec) {
    rec = {
      rootDomain: p.rootDomain,
      individual: cls.individual,
      totalMessages: 0,
      firstSeen: null,
      lastSeen: null,
      contacts: {}
    };
    cache.set(id, rec);
  }
  let changed = false;
  let c = rec.contacts[p.email];
  const isNew = !c;
  if (!c) {
    c = rec.contacts[p.email] = {
      displayName: p.displayName || '',
      messageCount: 0,
      firstSeen: obs.date,
      lastSeen: obs.date,
      lastDirection: obs.direction,
      source: obs.source
    };
    rec.firstSeen = minIso(rec.firstSeen, obs.date);
    rec.lastSeen = maxIso(rec.lastSeen, obs.date);
    changed = true;
  }
  if (obs.countable) {
    if (!isNew && c.messageCount === 0) {
      // Contact was only seen live in the DOM; replace capture-time dates with real message dates.
      c.firstSeen = obs.date;
      c.lastSeen = obs.date;
      c.lastDirection = obs.direction;
    }
    c.messageCount += 1;
    rec.totalMessages += 1;
    c.source = 'api';
    c.firstSeen = minIso(c.firstSeen, obs.date);
    if (obs.date >= c.lastSeen) {
      c.lastSeen = obs.date;
      c.lastDirection = obs.direction;
      if (p.displayName) c.displayName = p.displayName;
    }
    rec.firstSeen = minIso(rec.firstSeen, obs.date);
    rec.lastSeen = maxIso(rec.lastSeen, obs.date);
    changed = true;
  }
  if (p.displayName && !c.displayName) {
    c.displayName = p.displayName;
    changed = true;
  }
  if (changed) state.dirty.add(id);
  return changed;
}

async function flush() {
  if (!state.dirty.size || !state.cache) return;
  const keys = await requireKeys();
  const ids = [...state.dirty];
  state.dirty.clear();
  const rows = [];
  for (const id of ids) {
    const rec = state.cache.get(id);
    if (!rec) continue;
    const { iv, ct } = await C.encryptJSON(keys.aesKey, rec, id);
    rows.push({ id, iv, ct });
  }
  try {
    await DB.putRecords(rows);
  } catch (err) {
    for (const id of ids) state.dirty.add(id);
    throw err;
  }
}

function scheduleFlush(delay) {
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    flush().catch((e) => console.warn('[GDT] flush failed', e));
  }, delay || 1500);
}

async function clearAllRecords() {
  await DB.clearRecords();
  state.cache = new Map();
  state.dirty.clear();
}

/* ---------------- views & queries ---------------- */

function contactView(email, c, rec) {
  return {
    email,
    displayName: c.displayName || '',
    messageCount: c.messageCount || 0,
    firstSeen: c.firstSeen,
    lastSeen: c.lastSeen,
    lastDirection: c.lastDirection || 'received',
    source: c.source || 'api',
    rootDomain: rec.rootDomain,
    individual: Boolean(rec.individual)
  };
}

function contactsOf(rec) {
  return Object.entries(rec.contacts)
    .map(([email, c]) => contactView(email, c, rec))
    .sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
}

function computeStats() {
  let uniqueDomains = 0;
  let totalContacts = 0;
  let individuals = 0;
  if (state.cache) {
    for (const rec of state.cache.values()) {
      const n = Object.keys(rec.contacts).length;
      totalContacts += n;
      if (rec.individual) individuals += n;
      else uniqueDomains += 1;
    }
  }
  return { uniqueDomains, totalContacts, individuals };
}

async function lookupEmails(emails, selfEmail) {
  const settings = await getSettings();
  const cache = await ensureLoaded();
  const self = D.normalizeEmail(selfEmail || '');
  const groups = new Map();
  for (const raw of Array.isArray(emails) ? emails.slice(0, 100) : []) {
    const p = D.parseAddress(String(raw));
    if (!p || p.email === self) continue;
    if (settings.excludeFreeMail && D.isFreeMailDomain(p.fullDomain, settings.freeMailDomains)) {
      const key = 'free:' + p.email;
      if (!groups.has(key)) groups.set(key, { individual: true, rootDomain: p.rootDomain, emails: new Set([p.email]) });
      continue;
    }
    if (!groups.has(p.rootDomain)) groups.set(p.rootDomain, { individual: false, rootDomain: p.rootDomain, emails: new Set() });
    groups.get(p.rootDomain).emails.add(p.email);
  }
  const results = [];
  for (const g of groups.values()) {
    if (g.individual) {
      const email = [...g.emails][0];
      const rec = cache.get(await idFor('e:' + email));
      results.push({
        rootDomain: g.rootDomain, excludedFreeMail: true, known: Boolean(rec),
        queried: [email], totalMessages: rec ? rec.totalMessages : 0, others: [], all: rec ? contactsOf(rec) : []
      });
      continue;
    }
    const rec = cache.get(await idFor('d:' + g.rootDomain));
    const all = rec ? contactsOf(rec).filter((c) => c.email !== self) : [];
    results.push({
      rootDomain: g.rootDomain, excludedFreeMail: false, known: Boolean(rec),
      queried: [...g.emails], totalMessages: rec ? rec.totalMessages : 0,
      others: all.filter((c) => !g.emails.has(c.email)), all
    });
  }
  return results;
}

async function lookupHost(host) {
  const settings = await getSettings();
  const h = String(host || '').toLowerCase();
  const rootDomain = D.getRootDomain(h);
  if (!rootDomain) return { rootDomain: '', known: false, all: [], excludedFreeMail: false, totalMessages: 0 };
  if (settings.excludeFreeMail && D.isFreeMailDomain(h, settings.freeMailDomains)) {
    return { rootDomain, known: false, all: [], excludedFreeMail: true, totalMessages: 0 };
  }
  const cache = await ensureLoaded();
  const rec = cache.get(await idFor('d:' + rootDomain));
  return {
    rootDomain, excludedFreeMail: false, known: Boolean(rec),
    totalMessages: rec ? rec.totalMessages : 0, all: rec ? contactsOf(rec) : []
  };
}

async function search(query) {
  const cache = await ensureLoaded();
  const needle = String(query || '').trim().toLowerCase().replace(/^@+/, '');
  if (!needle) return [];
  const out = [];
  for (const rec of cache.values()) {
    const domainHit = rec.rootDomain.includes(needle);
    for (const [email, c] of Object.entries(rec.contacts)) {
      const name = (c.displayName || '').toLowerCase();
      if (domainHit || email.includes(needle) || name.includes(needle)) {
        const v = contactView(email, c, rec);
        v._score = (rec.rootDomain === needle ? 4 : 0) + (email.startsWith(needle) ? 2 : 0) +
          (name.startsWith(needle) || name.includes(' ' + needle) ? 2 : 0) + (email === needle ? 8 : 0);
        out.push(v);
      }
    }
  }
  out.sort((a, b) => (b._score - a._score) || String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
  return out.slice(0, 300).map((v) => { delete v._score; return v; });
}

/* ---------------- Gmail sync ---------------- */

async function syncStatus() {
  const store = await getSyncStore();
  const unlocked = Boolean(await getKeys());
  if (unlocked && !state.cache) { try { await ensureLoaded(); } catch (_) { /* locked race */ } }
  const s = state.sync;
  return {
    running: s.running, phase: s.phase, full: s.full, error: s.error,
    messagesScanned: s.running ? s.messagesScanned : (store.totalScanned || 0),
    sessionScanned: s.messagesScanned,
    pageFetched: s.pageFetched, pageSize: s.pageSize, estimatedTotal: s.estimatedTotal,
    startedAt: s.startedAt, finishedAt: s.finishedAt,
    lastSyncAt: store.lastSyncAt || null,
    hasResume: Boolean(store.resume) && !s.running,
    hasCheckpoint: Boolean(store.lastInternalDate),
    stats: unlocked ? computeStats() : null
  };
}

async function broadcastSync(force) {
  const now = Date.now();
  if (!force && now - state.lastBroadcast < 500) return;
  state.lastBroadcast = now;
  const status = await syncStatus();
  chrome.runtime.sendMessage({ type: 'syncProgress', status }).catch(() => {});
}

function headerMap(meta) {
  const h = {};
  const headers = (meta.payload && meta.payload.headers) || [];
  for (const x of headers) {
    const name = String(x.name || '').toLowerCase();
    h[name] = h[name] ? h[name] + ', ' + x.value : x.value;
  }
  return h;
}

async function processMessage(meta, me, settings) {
  const h = headerMap(meta);
  const t = Number(meta.internalDate) || Date.parse(h.date || '') || Date.now();
  const date = new Date(t).toISOString();
  const from = D.parseAddressList(h.from || '');
  const fromMe = from.some((p) => p.email === me);
  if (fromMe) {
    const recipients = D.parseAddressList([h.to || '', h.cc || ''].filter(Boolean).join(', '));
    for (const p of recipients) {
      if (p.email === me) continue;
      await ingest(p, { date, direction: 'sent', countable: true, source: 'api' }, settings);
    }
  } else {
    for (const p of from) {
      if (p.email === me) continue;
      await ingest(p, { date, direction: 'received', countable: true, source: 'api' }, settings);
    }
  }
}

async function startSync(opts) {
  if (state.sync.running) throw new Error('A sync is already running');
  await ensureLoaded();
  runSync(opts || {}).catch((e) => console.error('[GDT] sync crashed', e));
  return syncStatus();
}

async function runSync(opts) {
  const s = state.sync = Object.assign(freshSync(), {
    running: true, phase: 'auth', full: Boolean(opts.full), startedAt: new Date().toISOString()
  });
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}); }, 20000);
  broadcastSync(true);
  try {
    const settings = await getSettings();
    const client = new G.GmailClient();
    await client.init(true);
    s.phase = 'profile';
    const profile = await client.getProfile();
    const me = D.normalizeEmail(profile.emailAddress || '');
    s.estimatedTotal = Number(profile.messagesTotal) || 0;

    const store = await getSyncStore();
    let checkpoint = 0;
    let newest = 0;
    let pageToken = null;
    let totalScanned = store.totalScanned || 0;
    // Oldest mail to read when there is no saved checkpoint (0 = all history).
    const cutoff = settings.historyDays ? Date.now() - settings.historyDays * 86400000 : 0;

    if (opts.resume && store.resume) {
      checkpoint = store.resume.checkpoint || 0;
      newest = store.resume.newest || 0;
      pageToken = store.resume.pageToken || null;
      s.full = Boolean(store.resume.full);
      s.messagesScanned = store.resume.scanned || 0;
      totalScanned = store.resume.totalScannedBase || totalScanned;
    } else if (s.full) {
      await clearAllRecords();
      totalScanned = 0;
      checkpoint = cutoff;
      newest = cutoff;
      await setSyncStore({ lastInternalDate: 0, totalScanned: 0, resume: null });
    } else {
      checkpoint = store.lastInternalDate || cutoff;
      newest = checkpoint;
    }
    const totalScannedBase = totalScanned;

    s.phase = 'scanning';
    broadcastSync(true);
    let stop = false;
    do {
      if (s.abort) throw new Error('Sync cancelled');
      const page = await client.listMessages(pageToken);
      const ids = (page.messages || []).map((m) => m.id);
      s.pageFetched = 0;
      s.pageSize = ids.length;
      const metas = await client.getMessagesMetadata(ids, 8, () => {
        s.pageFetched++;
        broadcastSync(false);
      }, () => s.abort);
      for (const meta of metas) {
        if (!meta) continue;
        const t = Number(meta.internalDate) || 0;
        if (checkpoint && t <= checkpoint) { stop = true; continue; }
        await processMessage(meta, me, settings);
        if (t > newest) newest = t;
        s.messagesScanned++;
      }
      await flush();
      pageToken = page.nextPageToken || null;
      await setSyncStore({
        resume: pageToken && !stop ? {
          pageToken, checkpoint, newest, full: s.full, scanned: s.messagesScanned, totalScannedBase
        } : null
      });
      broadcastSync(true);
    } while (pageToken && !stop);

    await setSyncStore({
      lastInternalDate: newest,
      lastSyncAt: new Date().toISOString(),
      totalScanned: totalScannedBase + s.messagesScanned,
      resume: null
    });
    s.phase = 'done';
  } catch (err) {
    s.error = err && err.message === 'LOCKED' ? 'Locked during sync — unlock and press Resume' : String((err && err.message) || err);
    s.phase = 'error';
  } finally {
    clearInterval(keepAlive);
    s.running = false;
    if (state.keys) await touchActivity(true);
    s.abort = false;
    s.finishedAt = new Date().toISOString();
    try { await flush(); } catch (_) { /* locked */ }
    broadcastSync(true);
    refreshAllBadges();
    notifyGmailTabs();
  }
}

/* ---------------- live DOM captures ---------------- */

async function ingestLive(contacts) {
  const settings = await getSettings();
  if (!settings.liveCapture) return { added: 0 };
  const now = new Date().toISOString();
  let added = 0;
  for (const item of Array.isArray(contacts) ? contacts.slice(0, 500) : []) {
    const p = D.parseAddress(String(item && item.email || ''));
    if (!p) continue;
    const name = String(item.displayName || '').trim().slice(0, 200);
    if (name && name.toLowerCase() !== p.email && name.toLowerCase() !== 'me') p.displayName = name;
    if (await ingest(p, { date: now, direction: 'received', countable: false, source: 'live' }, settings)) added++;
  }
  if (added) scheduleFlush(1500);
  return { added };
}

/* ---------------- backup ---------------- */

async function exportBackup() {
  if (state.keys) await flush();
  const kdf = await DB.getMeta('kdf');
  const verifier = await DB.getMeta('verifier');
  if (!kdf || !verifier) throw new Error('Nothing to export yet');
  const records = await DB.getAllRecords();
  const settings = await getSettings();
  const store = await getSyncStore();
  return {
    format: 'gdt-encrypted-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    kdf,
    verifier,
    settings,
    syncState: { lastInternalDate: store.lastInternalDate || 0, lastSyncAt: store.lastSyncAt || null, totalScanned: store.totalScanned || 0 },
    records: records.map((r) => ({ id: r.id, iv: r.iv, ct: r.ct }))
  };
}

function isB64(v) { return typeof v === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(v); }

async function importBackup(data) {
  if (state.sync.running) throw new Error('Stop the running sync first');
  if (!data || data.format !== 'gdt-encrypted-backup' || data.version !== 1) throw new Error('Not a Domain Tracker backup file');
  const { kdf, verifier, records } = data;
  if (!kdf || !isB64(kdf.salt) || !Number.isInteger(kdf.iterations) || kdf.iterations < 100000) throw new Error('Backup has invalid key parameters');
  if (!verifier || !isB64(verifier.iv) || !isB64(verifier.ct)) throw new Error('Backup has an invalid verifier');
  if (!Array.isArray(records)) throw new Error('Backup has no records');
  for (const r of records) {
    if (!r || typeof r.id !== 'string' || !/^[0-9a-f]{64}$/.test(r.id) || !isB64(r.iv) || !isB64(r.ct)) {
      throw new Error('Backup contains a malformed record');
    }
  }
  await lock();
  await DB.clearAll();
  await DB.setMeta('kdf', kdf);
  await DB.setMeta('verifier', verifier);
  for (let i = 0; i < records.length; i += 500) await DB.putRecords(records.slice(i, i + 500));
  if (data.settings) { state.settings = null; await saveSettings(data.settings); }
  const ss = data.syncState || {};
  await chrome.storage.local.set({
    syncState: {
      lastInternalDate: Number(ss.lastInternalDate) || 0,
      lastSyncAt: ss.lastSyncAt || null,
      totalScanned: Number(ss.totalScanned) || 0,
      resume: null
    }
  });
  return { imported: records.length };
}

/* ---------------- badges ---------------- */

async function setBadge(tabId, text) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
  } catch (_) { /* tab gone */ }
}

function badgeText(n) {
  return n > 0 ? (n > 999 ? '999+' : String(n)) : '';
}

async function updateBadgeForTab(tab) {
  if (!tab || tab.id == null || tab.id < 0) return;
  try {
    const host = D.hostFromUrl(tab.url || '');
    if (host === 'mail.google.com') {
      if (!(await getKeys())) await setBadge(tab.id, '');
      return;
    }
    const settings = await getSettings();
    if (!host || !settings.websiteBadge || !(await getKeys())) { await setBadge(tab.id, ''); return; }
    const r = await lookupHost(host);
    await setBadge(tab.id, badgeText(r.all.length));
  } catch (_) {
    await setBadge(tab.id, '');
  }
}

async function refreshAllBadges() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) updateBadgeForTab(t);
  } catch (_) { /* no tabs */ }
}

async function notifyGmailTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://mail.google.com/*' });
    for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'gdtRefresh' }).catch(() => {});
  } catch (_) { /* none */ }
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then(updateBadgeForTab).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') updateBadgeForTab(tab);
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR }).catch(() => {});
  refreshAllBadges();
});

chrome.runtime.onStartup.addListener(() => {
  refreshAllBadges();
});

/* ---------------- message router ---------------- */

function isExtensionPage(sender) {
  return sender.id === chrome.runtime.id && typeof sender.url === 'string' &&
    sender.url.startsWith(chrome.runtime.getURL(''));
}

async function handle(msg, sender) {
  const fromPage = isExtensionPage(sender);
  const fromGmail = Boolean(sender.tab) && D.hostFromUrl(sender.url || (sender.tab && sender.tab.url) || '') === 'mail.google.com';
  if (!fromPage && !(fromGmail && CONTENT_ALLOWED.has(msg.type))) throw new Error('Not allowed');

  if (fromPage && msg.type !== 'getSyncStatus' && msg.type !== 'status') await touchActivity(false);
  if (fromGmail && msg.type === 'lookupEmails') await touchActivity(false);

  const needsUnlock = async () => {
    if (!(await getKeys())) return false;
    await ensureLoaded();
    return true;
  };

  switch (msg.type) {
    case 'status': {
      const setUp = await isSetUp();
      const unlocked = setUp && Boolean(await getKeys());
      return { setUp, unlocked, settings: await getSettings(), sync: await syncStatus(), redirectUrl: G.redirectUrl() };
    }
    case 'setup':
      await setup(msg.passphrase);
      return { unlocked: true };
    case 'unlock':
      await unlock(msg.passphrase);
      return { unlocked: true };
    case 'lock':
      await lock();
      return { unlocked: false };
    case 'lookupEmails': {
      const settings = await getSettings();
      if (!(await needsUnlock())) {
        if (fromGmail && sender.tab) setBadge(sender.tab.id, '');
        return { locked: true, showBanner: settings.showBanner };
      }
      const results = await lookupEmails(msg.emails, msg.self);
      if (fromGmail && sender.tab) {
        const uniq = new Set();
        for (const r of results) for (const c of r.others) uniq.add(c.email);
        setBadge(sender.tab.id, badgeText(uniq.size));
      }
      return { locked: false, showBanner: settings.showBanner, results };
    }
    case 'lookupHost':
      if (!(await needsUnlock())) return { locked: true };
      return { locked: false, result: await lookupHost(msg.host) };
    case 'liveSeen':
      if (!(await needsUnlock())) return { locked: true };
      return { locked: false, ...(await ingestLive(msg.contacts)) };
    case 'search':
      if (!(await needsUnlock())) return { locked: true, results: [] };
      return { locked: false, results: await search(msg.query) };
    case 'startSync':
      if (!(await needsUnlock())) throw new Error('Unlock first');
      return { sync: await startSync({ full: Boolean(msg.full), resume: Boolean(msg.resume) }) };
    case 'cancelSync':
      state.sync.abort = true;
      return { sync: await syncStatus() };
    case 'getSyncStatus':
      return { sync: await syncStatus() };
    case 'getSettings':
      return { settings: await getSettings() };
    case 'saveSettings':
      return { settings: await saveSettings(msg.settings || {}) };
    case 'exportBackup':
      return { backup: await exportBackup() };
    case 'importBackup':
      return await importBackup(msg.backup);
    case 'signOutGoogle':
      await G.signOut();
      return {};
    default:
      throw new Error('Unknown message type: ' + msg.type);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || msg.type === 'syncProgress') return false;
  handle(msg, sender)
    .then((res) => sendResponse({ ok: true, ...res }))
    .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
  return true;
});

/* domain-utils.js — shared by the service worker, popup, and Gmail content script.
 * Parses RFC 5322-ish address headers, extracts root domains, and manages the
 * free-mail exclusion list. No network access, no storage. */
(function (root) {
  'use strict';

  const DEFAULT_FREE_MAIL = [
    'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com',
    'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
    'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.net',
    'mail.com', 'yandex.com', 'zoho.com', 'fastmail.com', 'hey.com'
  ];

  // Public suffixes made of two labels, so "a.b.co.uk" -> root "b.co.uk".
  const MULTI_PART_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'sch.uk', 'nhs.uk',
    'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
    'co.nz', 'org.nz', 'net.nz', 'govt.nz', 'ac.nz', 'school.nz',
    'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ad.jp', 'ed.jp',
    'co.kr', 'or.kr', 'ac.kr', 'go.kr', 're.kr',
    'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br',
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
    'com.mx', 'org.mx', 'gob.mx', 'edu.mx', 'net.mx',
    'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'edu.in', 'firm.in', 'gen.in', 'ind.in',
    'co.za', 'org.za', 'gov.za', 'ac.za', 'net.za', 'web.za',
    'com.sg', 'edu.sg', 'gov.sg', 'net.sg', 'org.sg',
    'com.hk', 'org.hk', 'edu.hk', 'gov.hk', 'net.hk',
    'com.tw', 'org.tw', 'edu.tw', 'gov.tw', 'net.tw',
    'co.il', 'org.il', 'ac.il', 'gov.il', 'net.il',
    'com.tr', 'org.tr', 'edu.tr', 'gov.tr', 'net.tr',
    'com.ar', 'org.ar', 'gob.ar', 'edu.ar', 'net.ar',
    'com.co', 'org.co', 'edu.co', 'gov.co', 'net.co',
    'com.pe', 'org.pe', 'gob.pe', 'edu.pe',
    'com.ve', 'co.ve', 'com.ec', 'com.uy', 'com.py', 'com.bo', 'com.gt', 'com.do',
    'co.id', 'or.id', 'ac.id', 'go.id', 'web.id',
    'co.th', 'ac.th', 'go.th', 'or.th', 'in.th',
    'com.my', 'edu.my', 'gov.my', 'org.my', 'net.my',
    'com.ph', 'edu.ph', 'gov.ph', 'org.ph', 'net.ph',
    'com.vn', 'edu.vn', 'gov.vn', 'net.vn', 'org.vn',
    'com.ua', 'org.ua', 'net.ua', 'edu.ua', 'gov.ua',
    'com.pl', 'net.pl', 'org.pl', 'edu.pl', 'gov.pl',
    'co.at', 'or.at', 'ac.at', 'gv.at',
    'com.pt', 'org.pt', 'edu.pt', 'gov.pt',
    'com.es', 'org.es', 'edu.es', 'gob.es', 'nom.es',
    'com.gr', 'edu.gr', 'gov.gr', 'org.gr',
    'com.ru', 'org.ru', 'net.ru',
    'co.ke', 'or.ke', 'ac.ke', 'go.ke',
    'com.ng', 'org.ng', 'edu.ng', 'gov.ng',
    'com.eg', 'edu.eg', 'gov.eg', 'org.eg',
    'com.sa', 'edu.sa', 'gov.sa', 'org.sa', 'net.sa',
    'com.pk', 'edu.pk', 'gov.pk', 'org.pk', 'net.pk',
    'com.bd', 'edu.bd', 'gov.bd', 'org.bd',
    'co.ug', 'co.tz', 'co.zw', 'co.zm', 'co.bw',
    'com.qa', 'com.kw', 'com.om', 'com.bh', 'com.lb', 'com.jo', 'co.ae', 'ac.ae', 'gov.ae',
    'com.cy', 'com.mt', 'com.np', 'com.lk', 'com.kh', 'com.mm', 'com.af',
    'com.cu', 'com.pa', 'com.ni', 'com.sv', 'com.hn', 'co.cr', 'com.jm', 'com.pr'
  ]);

  const EMAIL_SRC = "[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}";
  const EMAIL_EXACT = new RegExp('^' + EMAIL_SRC + '$', 'i');
  const DOMAIN_EXACT = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

  function normalizeEmail(value) {
    return String(value || '')
      .trim()
      .replace(/^mailto:/i, '')
      .replace(/^<+|>+$/g, '')
      .trim()
      .toLowerCase();
  }

  function isValidEmail(value) {
    const v = String(value || '');
    return v.length > 0 && v.length <= 254 && EMAIL_EXACT.test(v);
  }

  function extractEmails(text) {
    const out = new Set();
    const re = new RegExp(EMAIL_SRC, 'gi');
    const s = String(text || '');
    let m;
    while ((m = re.exec(s)) !== null) out.add(m[0].toLowerCase());
    return [...out];
  }

  function cleanDisplayName(name, email) {
    let n = String(name || '').trim();
    if (n.length >= 2 && n.startsWith('"') && n.endsWith('"')) n = n.slice(1, -1);
    n = n.replace(/\\(.)/g, '$1').replace(/\s+/g, ' ').trim();
    if (n.length >= 2 && n.startsWith("'") && n.endsWith("'")) n = n.slice(1, -1).trim();
    const lower = n.toLowerCase();
    if (!n || lower === email || lower === 'me' || lower === '<' + email + '>') return '';
    return n.slice(0, 200);
  }

  // Split "A <a@x.com>, "Last, First" <b@y.com>" on commas/semicolons outside quotes and angle brackets.
  function splitAddressList(header) {
    const parts = [];
    let cur = '';
    let inQuotes = false;
    let depth = 0;
    let escaped = false;
    for (const ch of String(header || '')) {
      if (escaped) { cur += ch; escaped = false; continue; }
      if (ch === '\\') { cur += ch; escaped = true; continue; }
      if (ch === '"') { inQuotes = !inQuotes; cur += ch; continue; }
      if (!inQuotes) {
        if (ch === '<') depth++;
        else if (ch === '>') depth = Math.max(0, depth - 1);
        else if ((ch === ',' || ch === ';') && depth === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = '';
          continue;
        }
      }
      cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }

  function getRootDomain(host) {
    const h = String(host || '').toLowerCase().trim().replace(/\.+$/, '');
    if (!h) return '';
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
    const labels = h.split('.').filter(Boolean);
    if (labels.length <= 2) return labels.join('.');
    const lastTwo = labels.slice(-2).join('.');
    if (MULTI_PART_SUFFIXES.has(lastTwo)) return labels.slice(-3).join('.');
    return lastTwo;
  }

  function parseAddress(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    let email = '';
    let name = '';
    const angle = s.match(/^([\s\S]*)<([^<>]+)>\s*$/);
    if (angle) {
      name = angle[1];
      email = angle[2];
    } else {
      const found = extractEmails(s)[0];
      if (!found) return null;
      email = found;
      const rest = s.replace(new RegExp(found.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '');
      const paren = rest.match(/\(([^)]*)\)/);
      name = paren ? paren[1] : rest;
    }
    email = normalizeEmail(email);
    if (!isValidEmail(email)) return null;
    const fullDomain = email.slice(email.lastIndexOf('@') + 1);
    return {
      email,
      displayName: cleanDisplayName(name, email),
      fullDomain,
      rootDomain: getRootDomain(fullDomain)
    };
  }

  function parseAddressList(header) {
    const seen = new Set();
    const out = [];
    for (const part of splitAddressList(header)) {
      const p = parseAddress(part);
      if (p && !seen.has(p.email)) { seen.add(p.email); out.push(p); }
    }
    return out;
  }

  function hostFromUrl(url) {
    try {
      const u = new URL(String(url || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.hostname.toLowerCase();
    } catch (_) {
      return '';
    }
  }

  function normalizeDomainList(input) {
    const items = Array.isArray(input) ? input : String(input || '').split(/[\s,;]+/);
    const out = new Set();
    for (const item of items) {
      const d = String(item || '').trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, '');
      if (d && DOMAIN_EXACT.test(d)) out.add(d);
    }
    return [...out].sort();
  }

  function isFreeMailDomain(domain, list) {
    const d = String(domain || '').toLowerCase();
    if (!d) return false;
    const set = list instanceof Set ? list : new Set(list || DEFAULT_FREE_MAIL);
    return set.has(d) || set.has(getRootDomain(d));
  }

  function formatMonthYear(iso) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return 'unknown';
    return new Date(t).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  }

  function formatDate(iso) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return 'unknown';
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  root.GDTDomain = Object.freeze({
    DEFAULT_FREE_MAIL: Object.freeze(DEFAULT_FREE_MAIL.slice()),
    normalizeEmail,
    isValidEmail,
    extractEmails,
    splitAddressList,
    parseAddress,
    parseAddressList,
    getRootDomain,
    hostFromUrl,
    normalizeDomainList,
    isFreeMailDomain,
    formatMonthYear,
    formatDate
  });
})(typeof self !== 'undefined' ? self : globalThis);

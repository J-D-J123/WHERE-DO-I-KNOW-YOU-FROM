/* gmail-api.js — OAuth + Gmail REST metadata fetcher.
 * Chrome:  chrome.identity.getAuthToken with the "Chrome Extension" OAuth client (oauth2.client_id).
 * Firefox: chrome.identity.launchWebAuthFlow (implicit flow) with a "Web application" OAuth client
 *          (oauth2.web_client_id) whose redirect URI is identity.getRedirectURL().
 * Scope: gmail.metadata (headers/labels only; bodies are never accessible).
 * Only From / To / Cc / Date headers are requested. */
(function (root) {
  'use strict';

  const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const backoff = (attempt) => Math.min(32000, 500 * 2 ** attempt) + Math.floor(Math.random() * 400);

  const hasNativeToken = typeof chrome.identity.getAuthToken === 'function';
  let webToken = null; // { token, exp } for the Firefox flow

  function oauthConfig() {
    const cfg = chrome.runtime.getManifest().oauth2 || {};
    return { clientId: cfg.client_id, webClientId: cfg.web_client_id, scopes: cfg.scopes || [] };
  }

  async function loadWebToken() {
    if (webToken) return webToken;
    try {
      const { gdtWebToken } = await chrome.storage.session.get('gdtWebToken');
      webToken = gdtWebToken || null;
    } catch (_) {
      webToken = null;
    }
    return webToken;
  }

  async function saveWebToken(t) {
    webToken = t;
    try {
      if (t) await chrome.storage.session.set({ gdtWebToken: t });
      else await chrome.storage.session.remove('gdtWebToken');
    } catch (_) { /* session storage unavailable; memory copy still works */ }
  }

  async function getWebToken(interactive) {
    const cached = await loadWebToken();
    if (cached && cached.exp - Date.now() > 120000) return cached.token;

    const { webClientId, scopes } = oauthConfig();
    if (!webClientId || webClientId.startsWith('YOUR_')) {
      throw new Error('Set oauth2.web_client_id in manifest.json (see README, Firefox section)');
    }
    const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    const redirectUri = chrome.identity.getRedirectURL();
    const url = new URL(GOOGLE_AUTH);
    url.searchParams.set('client_id', webClientId);
    url.searchParams.set('response_type', 'token');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', scopes.join(' '));
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('state', state);
    if (!interactive) url.searchParams.set('prompt', 'none');

    const responseUrl = await chrome.identity.launchWebAuthFlow({ url: url.toString(), interactive: Boolean(interactive) });
    if (!responseUrl) throw new Error('Google sign-in was cancelled');
    const params = new URLSearchParams(new URL(responseUrl).hash.slice(1));
    if (params.get('error')) throw new Error('Google sign-in failed: ' + params.get('error'));
    if (params.get('state') !== state) throw new Error('Google sign-in failed: state mismatch');
    const token = params.get('access_token');
    if (!token) throw new Error('Google sign-in did not return a token');
    const expiresIn = Number(params.get('expires_in')) || 3600;
    await saveWebToken({ token, exp: Date.now() + expiresIn * 1000 });
    return token;
  }

  async function getToken(interactive) {
    if (!hasNativeToken) return getWebToken(interactive);
    const result = await chrome.identity.getAuthToken({ interactive: Boolean(interactive) });
    const token = typeof result === 'string' ? result : result && result.token;
    if (!token) throw new Error('Google sign-in did not return a token');
    return token;
  }

  async function invalidateToken(token) {
    if (hasNativeToken) await chrome.identity.removeCachedAuthToken({ token });
    else await saveWebToken(null);
  }

  async function signOut() {
    if (hasNativeToken) await chrome.identity.clearAllCachedAuthTokens();
    else await saveWebToken(null);
  }

  function redirectUrl() {
    return hasNativeToken ? null : chrome.identity.getRedirectURL();
  }

  class GmailClient {
    constructor() {
      this.token = null;
    }

    async init(interactive) {
      this.token = await getToken(interactive !== false);
    }

    async request(path, params, opts) {
      const options = opts || {};
      const url = new URL(BASE + path);
      for (const [k, v] of params || []) url.searchParams.append(k, v);
      let attempt = 0;
      let reauthed = false;
      for (;;) {
        let res;
        try {
          res = await fetch(url.toString(), {
            headers: { Authorization: 'Bearer ' + this.token },
            cache: 'no-store',
            credentials: 'omit',
            referrerPolicy: 'no-referrer'
          });
        } catch (err) {
          if (attempt < 6) { attempt++; await sleep(backoff(attempt)); continue; }
          throw err;
        }
        if (res.ok) return res.json();
        if (res.status === 404 && options.allow404) return null;
        if (res.status === 401 && !reauthed) {
          reauthed = true;
          await invalidateToken(this.token);
          this.token = await getToken(false).catch(() => getToken(true));
          continue;
        }
        let body = null;
        try { body = await res.json(); } catch (_) { body = null; }
        const err = body && body.error ? body.error : {};
        const reason = (err.errors && err.errors[0] && err.errors[0].reason) || err.status || '';
        const retryable = res.status === 429 || res.status >= 500 ||
          (res.status === 403 && /rate|quota|backendError/i.test(reason));
        if (retryable && attempt < 8) {
          attempt++;
          const retryAfter = Number(res.headers.get('Retry-After'));
          await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
          continue;
        }
        throw new Error('Gmail API ' + res.status + ': ' + (err.message || res.statusText || 'request failed'));
      }
    }

    getProfile() {
      return this.request('/profile');
    }

    listMessages(pageToken) {
      const params = [['maxResults', '500'], ['includeSpamTrash', 'false'], ['fields', 'messages/id,nextPageToken,resultSizeEstimate']];
      if (pageToken) params.push(['pageToken', pageToken]);
      return this.request('/messages', params);
    }

    getMessageMetadata(id) {
      return this.request('/messages/' + encodeURIComponent(id), [
        ['format', 'metadata'],
        ['metadataHeaders', 'From'],
        ['metadataHeaders', 'To'],
        ['metadataHeaders', 'Cc'],
        ['metadataHeaders', 'Date'],
        ['fields', 'id,internalDate,payload/headers']
      ], { allow404: true });
    }

    // Fetches metadata for many ids with a bounded worker pool.
    // Result array preserves input order; deleted messages come back as null.
    async getMessagesMetadata(ids, concurrency, onEach, shouldAbort) {
      const results = new Array(ids.length).fill(null);
      let next = 0;
      const limit = Math.max(1, Math.min(concurrency || 8, 16));
      const worker = async () => {
        while (next < ids.length) {
          if (shouldAbort && shouldAbort()) throw new Error('Sync cancelled');
          const i = next++;
          results[i] = await this.getMessageMetadata(ids[i]);
          if (onEach) onEach(i);
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, worker));
      return results;
    }
  }

  root.GDTGmail = Object.freeze({ GmailClient, getToken, signOut, redirectUrl });
})(typeof self !== 'undefined' ? self : globalThis);

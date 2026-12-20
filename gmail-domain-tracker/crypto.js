/* crypto.js — Web Crypto helpers.
 * PBKDF2-SHA256 (600k iterations) derives 512 bits from the passphrase:
 *   first 256 bits  -> AES-GCM-256 key for record encryption
 *   second 256 bits -> HMAC-SHA256 key for the zero-leak domain index
 * The index key is passphrase-derived (a keyed, salted SHA-256), so the stored
 * hashes cannot be brute-forced against a list of known domains offline. */
(function (root) {
  'use strict';

  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const PBKDF2_ITERATIONS = 600000;
  const SALT_BYTES = 16;
  const IV_BYTES = 12;

  function toB64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function fromB64(b64) {
    const s = atob(String(b64 || ''));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function randomBytes(n) {
    return crypto.getRandomValues(new Uint8Array(n));
  }

  async function deriveKeyMaterial(passphrase, saltBytes, iterations) {
    const base = await crypto.subtle.importKey(
      'raw', enc.encode(String(passphrase).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']
    );
    const bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' }, base, 512
    ));
    return { aesRaw: bits.slice(0, 32), hmacRaw: bits.slice(32, 64) };
  }

  async function importKeys(material) {
    const aesKey = await crypto.subtle.importKey(
      'raw', material.aesRaw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']
    );
    const hmacKey = await crypto.subtle.importKey(
      'raw', material.hmacRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    return { aesKey, hmacKey };
  }

  function gcmParams(iv, aad) {
    const p = { name: 'AES-GCM', iv, tagLength: 128 };
    if (aad) p.additionalData = enc.encode(aad);
    return p;
  }

  // aad binds the ciphertext to its record id so encrypted rows cannot be swapped.
  async function encryptJSON(aesKey, obj, aad) {
    const iv = randomBytes(IV_BYTES);
    const ct = await crypto.subtle.encrypt(gcmParams(iv, aad), aesKey, enc.encode(JSON.stringify(obj)));
    return { iv: toB64(iv), ct: toB64(ct) };
  }

  async function decryptJSON(aesKey, payload, aad) {
    const pt = await crypto.subtle.decrypt(gcmParams(fromB64(payload.iv), aad), aesKey, fromB64(payload.ct));
    return JSON.parse(dec.decode(pt));
  }

  async function hmacHex(hmacKey, str) {
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(String(str))));
    let hex = '';
    for (const b of sig) hex += b.toString(16).padStart(2, '0');
    return hex;
  }

  root.GDTCrypto = Object.freeze({
    PBKDF2_ITERATIONS,
    SALT_BYTES,
    toB64,
    fromB64,
    randomBytes,
    deriveKeyMaterial,
    importKeys,
    encryptJSON,
    decryptJSON,
    hmacHex
  });
})(typeof self !== 'undefined' ? self : globalThis);

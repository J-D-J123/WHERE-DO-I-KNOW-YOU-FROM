/* db.js — minimal IndexedDB wrapper.
 * Stores:
 *   meta    { k, v }        kdf params, passphrase verifier (no plaintext data)
 *   records { id, iv, ct }  id = HMAC hex of "d:<rootDomain>" or "e:<email>";
 *                           iv/ct = AES-GCM encrypted JSON record */
(function (root) {
  'use strict';

  const DB_NAME = 'gdt-db';
  const DB_VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
        if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'id' });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        db.onclose = () => { dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
      req.onblocked = () => { dbPromise = null; reject(new Error('IndexedDB open blocked')); };
    });
    return dbPromise;
  }

  function reqP(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function done(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  async function getMeta(k) {
    const db = await open();
    const row = await reqP(db.transaction('meta', 'readonly').objectStore('meta').get(k));
    return row ? row.v : undefined;
  }

  async function setMeta(k, v) {
    const db = await open();
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ k, v });
    return done(tx);
  }

  async function getAllRecords() {
    const db = await open();
    return reqP(db.transaction('records', 'readonly').objectStore('records').getAll());
  }

  async function countRecords() {
    const db = await open();
    return reqP(db.transaction('records', 'readonly').objectStore('records').count());
  }

  async function putRecords(rows) {
    if (!rows || !rows.length) return;
    const db = await open();
    const tx = db.transaction('records', 'readwrite');
    const store = tx.objectStore('records');
    for (const row of rows) store.put(row);
    return done(tx);
  }

  async function clearRecords() {
    const db = await open();
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').clear();
    return done(tx);
  }

  async function clearAll() {
    const db = await open();
    const tx = db.transaction(['meta', 'records'], 'readwrite');
    tx.objectStore('meta').clear();
    tx.objectStore('records').clear();
    return done(tx);
  }

  root.GDTDB = Object.freeze({
    getMeta,
    setMeta,
    getAllRecords,
    countRecords,
    putRecords,
    clearRecords,
    clearAll
  });
})(typeof self !== 'undefined' ? self : globalThis);

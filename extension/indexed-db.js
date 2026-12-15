const DB_NAME = 'VDPDownloaderDB';
const STORE_NAME = 'segmentStore';
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };

    request.onsuccess = (event) => {
      resolve(event.target.result);
    };

    request.onerror = (event) => {
      reject(event.target.error);
    };
  });
}

async function set(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    store.put(value, key);

    transaction.oncomplete = () => resolve(true);
    const onerror = (event) => reject(event.target.error);
    transaction.onerror = onerror;
    transaction.onabort = onerror;
  });
}

async function get(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(key);

    request.onsuccess = (event) => resolve(event.target.result);
    request.onerror = (event) => reject(event.target.error);
  });
}

async function has(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.count(key);
    request.onsuccess = () => resolve((request.result || 0) > 0);
    request.onerror = (event) => reject(event.target.error);
  });
}

async function remove(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    store.delete(key);

    transaction.oncomplete = () => resolve(true);
    const onerror = (event) => reject(event.target.error);
    transaction.onerror = onerror;
    transaction.onabort = onerror;
  });
}

async function removeMany(keys) {
  if (!Array.isArray(keys) || !keys.length) {
    return true;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    for (const key of keys) {
      store.delete(key);
    }
    transaction.oncomplete = () => resolve(true);
    const onerror = (event) => reject(event.target.error);
    transaction.onerror = onerror;
    transaction.onabort = onerror;
  });
}

async function keysByPrefix(prefix) {
  if (typeof prefix !== 'string' || !prefix.length) {
    return [];
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, false);
    const keys = [];
    const request = store.openCursor(range);
    request.onsuccess = (event) => {
      const cursor = event.target.result;
      if (!cursor) {
        resolve(keys);
        return;
      }
      keys.push(cursor.key);
      cursor.continue();
    };
    request.onerror = (event) => reject(event.target.error);
  });
}

async function removeByPrefix(prefix) {
  if (typeof prefix !== 'string' || !prefix.length) {
    return true;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, false);
    const request = store.openCursor(range);
    request.onsuccess = (event) => {
      const cursor = event.target.result;
      if (!cursor) {
        resolve(true);
        return;
      }
      cursor.delete();
      cursor.continue();
    };
    request.onerror = (event) => reject(event.target.error);
    transaction.onerror = (event) => reject(event.target.error);
    transaction.onabort = (event) => reject(event.target.error);
  });
}

export { set, get, has, remove, removeMany, keysByPrefix, removeByPrefix };

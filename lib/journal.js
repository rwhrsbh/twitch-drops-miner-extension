// Журнал в IndexedDB: фон пишет, попап читает порциями. В chrome.storage остаётся только короткий хвост.
const DB = "journal";
const STORE = "log";
const KEEP = 15000;
const DAY = 24 * 60 * 60 * 1000;
let opening = null;
const written = new Set();

function open() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  opening ||= new Promise((resolve) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: ["at", "key"] });
    request.onsuccess = () => {
      const db = request.result;
      // Браузер может закрыть подключение сам (нехватка памяти или диска, очистка данных). Запомненное
      // закрытое подключение роняло бы каждую транзакцию, и журнал молча переставал писаться навсегда.
      live = db;
      db.onclose = () => forget(db);
      db.onversionchange = () => {
        db.close();
        forget(db);
      };
      resolve(db);
    };
    request.onerror = () => {
      opening = null;
      resolve(null);
    };
  });
  return opening;
}

// Подключение, которое сейчас отдаёт open(): забываем только его, а не уже открытое заново.
let live = null;
function forget(db) {
  if (live !== db) return;
  live = null;
  opening = null;
}

// Транзакция по живому подключению. Подключение оказалось закрытым (db.transaction бросает
// InvalidStateError) — открываем заново и пробуем ещё раз.
async function transaction(mode) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const db = await open();
    if (!db) return null;
    try {
      return db.transaction(STORE, mode);
    } catch {
      forget(db);
    }
  }
  return null;
}

// Строки приходят хвостом журнала при каждом сохранении: ключ из времени и содержимого не даёт дублей.
export async function journalAdd(source, lines, extra = {}) {
  // Старше суток не пишем: хвост в chrome.storage иначе вернул бы уже вычищенные строки.
  const edge = Date.now() - DAY;
  const rows = (lines || []).map((line) => {
    const row = { ...line, ...extra, source };
    row.key = JSON.stringify([source, row.who || "", row.text ?? "", row.channel || "", row.game || "", row.phase || "", row.message || ""]);
    return row;
  }).filter((row) => row.at > edge && !written.has(row.at + row.key));
  if (!rows.length) return;
  const tx = await transaction("readwrite");
  if (!tx) return;
  try {
    await new Promise((resolve, reject) => {
      const store = tx.objectStore(STORE);
      for (const row of rows) store.put(row);
      const count = store.count();
      count.onsuccess = () => {
        const excess = count.result - KEEP;
        if (excess <= 0) return;
        const oldest = store.getAllKeys(null, excess);
        oldest.onsuccess = () => store.delete(IDBKeyRange.upperBound(oldest.result[oldest.result.length - 1]));
      };
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    for (const row of rows) written.add(row.at + row.key);
  } catch {
    // Журнал не должен ронять фарм: строки запишутся при следующем сохранении.
  }
}

// Раз в сутки удаляет строки старше суток. Зовётся из минутного будильника: отметка времени лежит в
// хранилище, поэтому перезапуски фонового скрипта отсчёт не сбивают.
export async function journalPrune(now = Date.now()) {
  const { journalPrunedAt = 0 } = await chrome.storage.local.get("journalPrunedAt");
  if (now - journalPrunedAt < DAY) return;
  const tx = await transaction("readwrite");
  if (!tx) return;
  await new Promise((resolve, reject) => {
    tx.objectStore(STORE).delete(IDBKeyRange.upperBound([now - DAY]));
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  written.clear();
  await chrome.storage.local.set({ journalPrunedAt: now });
}

// Свежие сверху, не больше limit. before — ключ последней уже показанной строки.
export async function journalPage(limit, before = null) {
  const tx = await transaction("readonly");
  if (!tx) return [];
  return new Promise((resolve) => {
    const rows = [];
    const range = before ? IDBKeyRange.upperBound(before, true) : null;
    const request = tx.objectStore(STORE).openCursor(range, "prev");
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || rows.length >= limit) return resolve(rows);
      rows.push(cursor.value);
      cursor.continue();
    };
    request.onerror = () => resolve(rows);
  });
}

import test from "node:test";
import assert from "node:assert/strict";

// Минимальный IndexedDB: хватает того, чем пользуется lib/journal.js.
const rows = new Map();
let opens = 0;
const dbs = [];
function fakeDb() {
  const db = {
    closed: false,
    transaction() {
      if (db.closed) throw Object.assign(new Error("The database connection is closing."), { name: "InvalidStateError" });
      const tx = {
        objectStore: () => ({
          put: (row) => rows.set(JSON.stringify([row.at, row.key]), row),
          count: () => {
            const request = {};
            setTimeout(() => { request.result = rows.size; request.onsuccess?.(); });
            return request;
          },
          delete: () => {},
          getAllKeys: () => ({}),
          openCursor: () => ({}),
        }),
      };
      setTimeout(() => tx.oncomplete?.(), 5);
      return tx;
    },
    close() { db.closed = true; },
  };
  return db;
}
globalThis.indexedDB = {
  open() {
    opens += 1;
    const request = {};
    setTimeout(() => {
      request.result = fakeDb();
      dbs.push(request.result);
      request.onsuccess?.();
    });
    return request;
  },
};

const { journalAdd } = await import("../lib/journal.js");

test("журнал: подключение закрыл браузер — открываем заново и пишем дальше", async () => {
  await journalAdd("twitch", [{ at: Date.now(), text: "one" }]);
  assert.equal(rows.size, 1);
  assert.equal(opens, 1);
  // Браузер закрыл подключение без события: транзакция бросает InvalidStateError.
  dbs[0].closed = true;
  await journalAdd("twitch", [{ at: Date.now() + 1, text: "two" }]);
  assert.equal(rows.size, 2, "строка записана через новое подключение");
  assert.equal(opens, 2);
});

test("журнал: событие onclose сбрасывает подключение", async () => {
  dbs[dbs.length - 1].closed = true;
  dbs[dbs.length - 1].onclose();
  await journalAdd("twitch", [{ at: Date.now() + 2, text: "three" }]);
  assert.equal(rows.size, 3);
  assert.equal(opens, 3);
});

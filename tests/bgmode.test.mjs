import test from "node:test";
import assert from "node:assert/strict";

const store = {};
let allowed = true;
let windows = [{ type: "normal" }];
globalThis.chrome = {
  storage: { local: {
    get: async (key) => (typeof key === "string" ? (key in store ? { [key]: store[key] } : {}) : { ...store }),
    set: async (patch) => Object.assign(store, structuredClone(patch)),
    remove: async (key) => { delete store[key]; },
  } },
  permissions: { contains: async () => allowed },
  windows: { getAll: async () => windows },
};

const bg = await import("../lib/bgmode.js");

test("фон: окон нет — будильник отмечает, что фон работает", async () => {
  allowed = true;
  await bg.bgGranted(1000);
  windows = [];
  assert.equal(await bg.headless(), true);
  await bg.bgAlarm(70000);
  assert.equal(store.bgMode.aliveAt, 70000);
  assert.equal(bg.bgStatus(true, store.bgMode), "works");
});

test("фон: закрыли браузер, фон не отметился, браузер стартовал заново — не сработало", async () => {
  allowed = true;
  await bg.bgGranted(1000);
  windows = [{ type: "normal" }];
  assert.equal(bg.bgStatus(true, store.bgMode), "waiting");
  windows = [];
  await bg.bgWindowClosed(5000);
  // Будильника без окон не было: браузер закрылся целиком.
  windows = [{ type: "normal" }];
  await bg.bgStartup(900000);
  assert.equal(store.bgMode.failedAt, 900000);
  assert.equal(bg.bgStatus(true, store.bgMode), "failed");
  // Позже фон заработал (включили настройку): подсказка уходит.
  windows = [];
  await bg.bgAlarm(1000000);
  assert.equal(bg.bgStatus(true, store.bgMode), "works");
});

test("фон: после закрытия фон отметился — запуск позже (перезагрузка, выход из трея) не считается ошибкой", async () => {
  allowed = true;
  await bg.bgGranted(1000);
  windows = [];
  await bg.bgWindowClosed(5000);
  await bg.bgAlarm(65000);
  windows = [{ type: "normal" }];
  await bg.bgStartup(900000);
  assert.equal(store.bgMode.failedAt || 0, 0);
  assert.equal(bg.bgStatus(true, store.bgMode), "works");
});

test("фон: без разрешения ничего не пишется, окна devtools окнами не считаются", async () => {
  allowed = false;
  delete store.bgMode;
  windows = [];
  await bg.bgAlarm(70000);
  await bg.bgWindowClosed(70000);
  await bg.bgStartup(70000);
  assert.equal(store.bgMode, undefined);
  assert.equal(bg.bgStatus(false, {}), "off");
  windows = [{ type: "devtools" }];
  assert.equal(await bg.headless(), true);
});

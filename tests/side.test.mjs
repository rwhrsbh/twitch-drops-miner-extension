// node --test tests/  — параллельный фарм остальных аккаунтов: lib/kickside.js (целиком) и каркас lib/side.js.
import test from "node:test";
import assert from "node:assert/strict";

const store = { local: {}, session: {} };
const sockets = [];
const claims = [];
const asked = [];
// Bearer -> { progress: { rewardId: { progress, claimed } }, points: { slug: n } }
let users = {};
// slug -> { id, stream, category, live }
let channels = {};
let twitchUsers = {};

const area = (bag) => ({
  get: async (key) => {
    if (key == null) return { ...bag() };
    const keys = Array.isArray(key) ? key : [key];
    // Как в настоящем хранилище: наружу отдаётся копия, а не сам объект.
    return structuredClone(Object.fromEntries(keys.filter((name) => name in bag()).map((name) => [name, bag()[name]])));
  },
  set: async (value) => Object.assign(bag(), structuredClone(value)),
  remove: async (key) => { delete bag()[key]; },
});

globalThis.chrome = {
  runtime: { id: "ext" },
  storage: { local: area(() => store.local), session: area(() => store.session) },
  cookies: { get: async () => null, getAll: async () => [], remove: async () => {}, set: async () => {} },
  tabs: { query: async () => [], create: async () => ({ id: 1 }), remove: async () => {}, reload: async () => {} },
  windows: { create: async () => ({ id: 1 }), remove: async () => {} },
  scripting: { executeScript: async () => [{ result: null }] },
  declarativeNetRequest: { updateDynamicRules: async () => {}, updateSessionRules: async () => {} },
};

class FakeSocket {
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    this.closed = false;
    sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.closed = true; this.readyState = 3; }
}
globalThis.WebSocket = FakeSocket;

const CAMPAIGNS = [
  {
    id: "camp1", name: "Rust drops", status: "active", category: { id: 5, name: "Rust", image_url: "" }, connect_url: "",
    channels: [], rewards: [{ id: "r1", name: "Skin", required_units: 60 }, { id: "r2", name: "Door", required_units: 120 }],
  },
  {
    id: "camp2", name: "Dota drops", status: "active", category: { id: 9, name: "Dota 2", image_url: "" }, connect_url: "",
    channels: [], rewards: [{ id: "d1", name: "Ward", required_units: 30 }],
  },
];

globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const bearer = String(init.headers?.Authorization || "").replace("Bearer ", "");
  if (target.includes("oauth2/validate")) {
    const user = twitchUsers[String(init.headers?.Authorization || "").replace("OAuth ", "")];
    return json(user || {}, user ? 200 : 401);
  }
  if (target.includes("/viewer/v1/token")) return users[bearer] ? json({ data: { token: `viewer-${bearer}-${sockets.length}` } }) : json({}, 401);
  if (target.includes("/drops/campaigns")) return users[bearer] ? json({ data: CAMPAIGNS }) : json({}, 401);
  if (target.includes("/drops/progress")) {
    const mine = users[bearer]?.progress || {};
    return json({ data: [{ rewards: Object.entries(mine).map(([id, value]) => ({ id, ...value })) }] });
  }
  if (target.includes("/drops/claim")) {
    const body = JSON.parse(init.body);
    claims.push(`${bearer}:${body.reward_id}`);
    return json({ message: "Success" });
  }
  if (target.includes("/gamification/challenges")) return json({ data: [] });
  const anyLive = /livestreams\?limit=\d+&sort=viewer_count_desc$/.test(target);
  if (anyLive) {
    const rows = Object.entries(channels).filter(([, row]) => row.live);
    return json({ data: { livestreams: rows.map(([slug, row]) => ({ id: row.stream, channel: { slug, id: row.id } })) } });
  }
  const list = /livestreams\?.*category_id=(\d+)/.exec(target);
  if (list) {
    const rows = Object.entries(channels).filter(([, row]) => row.live && row.category === Number(list[1]));
    return json({ data: { livestreams: rows.map(([slug, row]) => ({ id: row.stream, channel: { slug, id: row.id } })) } });
  }
  const points = /\/api\/v2\/channels\/([^/]+)\/points$/.exec(target);
  if (points) {
    asked.push(`${bearer}:${points[1]}`);
    return json({ data: { points: users[bearer]?.points?.[points[1]] ?? 0 } });
  }
  const card = /\/api\/v2\/channels\/([^/]+)$/.exec(target);
  if (card) {
    const row = channels[card[1]];
    if (!row) return json({}, 404);
    return json({ id: row.id, slug: card[1], user: { username: card[1] }, livestream: row.live ? { id: row.stream, categories: [{ id: row.category }], viewer_count: 5 } : null });
  }
  return json({}, 404);
};

// Баллы Kick выключены флагом; код оставлен, поэтому тесты проверяют его с включённым флагом.
const { FEATURES } = await import("../lib/constants.js");
FEATURES.kickPoints = true;
const kickSide = await import("../lib/kickside.js");
const side = await import("../lib/side.js");
const miner = await import("../lib/miner.js");
const history = await import("../lib/history.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const kickAccount = (id, login, token, extra = {}) => ({
  id, login, cookies: [{ name: "session_token", value: encodeURIComponent(token) }], picked: ["Rust"], points: [], ...extra,
});

async function reset() {
  kickSide.resetKickSide();
  side.resetSide();
  sockets.length = 0;
  claims.length = 0;
  asked.length = 0;
  users = { "1|a": { progress: {}, points: {} }, "2|b": { progress: { r1: { progress: 0.5 } }, points: { rusty: 40 } }, "3|c": { progress: {}, points: {} } };
  channels = {
    rusty: { id: 11, stream: 101, category: 5, live: true },
    rusty2: { id: 12, stream: 102, category: 5, live: true },
    chat: { id: 13, stream: 103, category: 1, live: true },
    dota: { id: 14, stream: 104, category: 9, live: true },
  };
  twitchUsers = {};
  store.session = {};
  store.local = {
    settings: { autoAll: false, blacklist: [], picked: [] },
    points: { enabled: false },
    kick: { enabled: true, user: "main" },
    state: { enabled: true },
    accounts: {
      twitch: { active: "", list: [], done: 0 },
      kick: { active: "1", done: 0, list: [kickAccount("1", "main", "1|a"), kickAccount("2", "second", "2|b")] },
      rotate: { mode: "all", limit: 1 },
      warned: true,
    },
  };
  await history.clearHistory();
}

test("kick: второй аккаунт фармит параллельно по своему токену, активный не трогается", async () => {
  await reset();
  const out = await kickSide.kickSideTick();
  await settle();
  assert.deepEqual(Object.keys(out), ["2"], "только неактивный аккаунт");
  assert.equal(out["2"].phase, "watching");
  assert.equal(out["2"].watching.dropId, "r1");
  assert.equal(out["2"].watching.current, 30, "прогресс свой, а не активного аккаунта");
  assert.equal(sockets.length, 1);
  assert.match(sockets[0].url, /viewer-2%7Cb/, "сокет открыт токеном зрителя этого аккаунта");
  assert.deepEqual(sockets[0].sent[1].data.message, { name: "tracking.user.watch.livestream", channel_id: 11, livestream_id: 101 });
  assert.equal(out["2"].queue.length, 2, "очередь аккаунта для вкладки Kick");
});

test("kick: повторный проход держит тот же сокет", async () => {
  await reset();
  await kickSide.kickSideTick();
  await kickSide.kickSideTick();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closed, false);
});

test("kick: у каждого аккаунта свой выбор игр", async () => {
  await reset();
  store.local.accounts.kick.list.push(kickAccount("3", "third", "3|c", { picked: ["Dota 2"] }));
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.game, "Rust");
  assert.equal(out["3"].watching.game, "Dota 2");
  assert.equal(out["3"].watching.login, "dota");
  assert.equal(sockets.length, 2);
});

test("kick: готовый дроп забирается токеном своего аккаунта и пишется в историю с его ником", async () => {
  await reset();
  users["2|b"].progress = { r1: { progress: 1 } };
  const out = await kickSide.kickSideTick();
  assert.deepEqual(claims, ["2|b:r1"]);
  assert.equal(out["2"].watching.dropId, "r2", "после клейма фармится следующий дроп");
  const rows = await history.readHistory();
  assert.equal(rows[0].account, "second");
  assert.equal(rows[0].platform, "kick");
});

test("kick: пока идёт дроп, каналы баллов не смотрятся; без дропа смотрятся", async () => {
  await reset();
  store.local.points = { enabled: true };
  store.local.accounts.kick.list[1].points = [{ login: "chat", name: "chat" }];
  let out = await kickSide.kickSideTick();
  assert.equal(sockets.length, 1, "только сокет дропа");
  assert.equal(out["2"].points.status.rusty.drop, true);
  assert.equal(out["2"].points.status.rusty.balance, 40);
  assert.equal(out["2"].points.status.chat.watching, false);
  assert.ok(asked.every((item) => item.startsWith("2|b:")), "баланс читается токеном этого аккаунта");
  // Дропы кончились: канал баллов можно смотреть.
  users["2|b"].progress = { r1: { progress: 1, claimed: true }, r2: { progress: 1, claimed: true } };
  out = await kickSide.kickSideTick();
  assert.equal(out["2"].phase, "all-claimed");
  assert.equal(sockets[0].closed, true, "сокет дропа закрыт");
  assert.equal(sockets.length, 2);
  assert.equal(out["2"].points.status.chat.watching, true);
});

test("kick: выбранный кликом дроп фармится первым", async () => {
  await reset();
  await kickSide.kickSideTick();
  store.local.kickSide["2"].preferDropId = "r2";
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.dropId, "r2");
});

test("kick: мёртвая сессия не роняет остальных и закрывает свои сокеты", async () => {
  await reset();
  store.local.accounts.kick.list.push(kickAccount("3", "third", "3|c"));
  await kickSide.kickSideTick();
  assert.equal(sockets.length, 2);
  delete users["3|c"];
  const out = await kickSide.kickSideTick();
  assert.equal(out["3"].phase, "need-login");
  assert.equal(out["2"].phase, "watching");
  assert.equal(sockets.filter((item) => item.closed).length, 1);
});

test("kick: другой режим, выключенный майнер, удалённый или истёкший аккаунт — сокеты закрыты", async () => {
  for (const change of [
    () => { store.local.accounts.rotate.mode = "campaigns"; },
    () => { store.local.kick.enabled = false; },
    () => { store.local.accounts.kick.list.pop(); },
    () => { store.local.accounts.kick.list[1].expired = true; },
    () => { store.local.accounts.kick.active = "2"; },
  ]) {
    await reset();
    await kickSide.kickSideTick();
    assert.equal(sockets.length, 1);
    change();
    const out = await kickSide.kickSideTick();
    assert.equal(sockets[0].closed, true);
    assert.equal(out["2"], undefined);
  }
});

const twitchAccount = (id, login, token, extra = {}) => ({
  id, login, cookies: [{ name: "auth-token", value: token }, { name: "unique_id", value: `dev-${id}` }], whitelist: ["g1"], points: [], ...extra,
});

async function twitchReset() {
  await reset();
  twitchUsers = { tokA: { user_id: "1", login: "alice" }, tokB: { user_id: "2", login: "bob" } };
  store.local.accounts.twitch = { active: "1", done: 0, list: [twitchAccount("1", "alice", "tokA"), twitchAccount("2", "bob", "tokB")] };
}

test("twitch: без каталога основного майнера второй аккаунт ждёт, а не дёргает активный", async () => {
  await twitchReset();
  const result = await side.sideTick();
  assert.deepEqual(result, {}, "переключать аккаунт не просит");
  assert.equal(store.local.side["2"].phase, "waiting");
  assert.equal(store.local.side["1"], undefined, "активным аккаунтом занимается основной майнер");
});

test("twitch: мёртвый токен, не выбранные игры, выключенный режим", async () => {
  await twitchReset();
  delete twitchUsers.tokB;
  await side.sideTick();
  assert.equal(store.local.side["2"].phase, "need-login");

  await twitchReset();
  store.local.accounts.twitch.list[1].whitelist = [];
  await side.sideTick();
  assert.equal(store.local.side["2"].phase, "pick-game");

  for (const change of [
    () => { store.local.accounts.rotate.mode = "never"; },
    () => { store.local.state.enabled = false; },
    () => { store.local.accounts.twitch.list[1].expired = true; },
  ]) {
    await twitchReset();
    await side.sideTick();
    change();
    await side.sideTick();
    assert.deepEqual(store.local.side, {});
  }
});

test("twitch: клик по дропу в очереди второго аккаунта сохраняется за ним", async () => {
  await twitchReset();
  await side.sideTick();
  await side.watchSideDrop("2", "drop9");
  assert.equal(store.local.side["2"].preferDropId, "drop9");
  await side.sideTick();
  assert.equal(store.local.side["2"].preferDropId, "drop9", "выбор переживает следующий проход");
  assert.deepEqual(Object.keys(await side.watchSideDrop("nope", "x")), ["2"], "чужой id ничего не создаёт");
});

test("kick: нечего фармить, но у аккаунта есть кейс — смотрит любой эфир", async () => {
  await reset();
  users["2|b"].progress = { r1: { progress: 1, claimed: true }, r2: { progress: 1, claimed: true } };
  store.local.kickCases = { enabled: true, accounts: { "2": { items: [
    { name: "Sunset Reward Case", status: "in_progress", progress: 40, threshold: 180 },
  ] } } };
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].phase, "watching");
  assert.equal(out["2"].watching.case, true);
  assert.equal(out["2"].watching.name, "Sunset Reward Case");
  assert.equal(out["2"].watching.required, 180);
  assert.equal(sockets.length, 1);
  // Второй проход: канал в эфире, кейсу всё ещё нужны минуты — тот же сокет, а не новый.
  await kickSide.kickSideTick();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closed, false);
});

test("kick: аккаунт без выбранных игр всё равно смотрит ради кейса", async () => {
  await reset();
  store.local.accounts.kick.list[1].picked = [];
  store.local.settings.autoAll = false;
  users["2|b"].progress = { r1: { progress: 1, claimed: true }, r2: { progress: 1, claimed: true } };
  store.local.kickCases = { enabled: true, accounts: { "2": { items: [
    { name: "Sunset Reward Case", status: "in_progress", progress: 40, threshold: 180 },
  ] } } };
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.case, true, "кейс важнее пустого выбора игр");
  assert.equal(sockets.length, 1);
});

test("kick: появившийся дроп важнее кейс-эфира у побочного аккаунта", async () => {
  await reset();
  users["2|b"].progress = { r1: { progress: 1, claimed: true }, r2: { progress: 1, claimed: true } };
  store.local.kickCases = { enabled: true, accounts: { "2": { items: [
    { name: "Sunset Reward Case", status: "in_progress", progress: 40, threshold: 180 },
  ] } } };
  let out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.case, true);
  // Дроп снова доступен и канал в эфире: кейс-эфир уступает.
  users["2|b"].progress = {};
  out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.dropId, "r1");
  assert.ok(!out["2"].watching.case);
});

test("kick: появившийся дроп важнее соло-эфира у побочного аккаунта", async () => {
  await reset();
  store.local.settings.soloKick = "Apex";
  store.local.kick = { enabled: true, user: "main", soloGame: "Apex", soloCategory: 1 };
  let out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.solo, true, "эфир ради соло-игры");
  // У выбранной игры появилась кампания и живой канал.
  store.local.settings.soloKick = "Rust";
  out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.dropId, "r1");
});

test("kick: дроп ждёт канал, кейс-сокет побочного аккаунта не пересоздаётся", async () => {
  await reset();
  channels.rusty.live = false;
  channels.rusty2.live = false;
  store.local.kickCases = { enabled: true, accounts: { "2": { items: [
    { name: "Sunset Reward Case", status: "in_progress", progress: 40, threshold: 180 },
  ] } } };
  await kickSide.kickSideTick();
  await kickSide.kickSideTick();
  await kickSide.kickSideTick();
  assert.equal(sockets.length, 1, "один сокет на три прохода");
  assert.equal(sockets[0].closed, false);
});

test("kick: кейса нет и фармить нечего — сокет закрыт", async () => {
  await reset();
  users["2|b"].progress = { r1: { progress: 1, claimed: true }, r2: { progress: 1, claimed: true } };
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].phase, "all-claimed");
  assert.equal(sockets.length, 0);
});

test("kick solo: параллельный аккаунт фармит выбранную игру, его собственный выбор не в счёт", async () => {
  await reset();
  store.local.settings.soloKick = "Rust";
  // У аккаунта выбран Dota, но соло-настройка сильнее: фармится Rust.
  store.local.accounts.kick.list[1].picked = ["Dota 2"];
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching.game, "Rust");
  assert.equal(out["2"].watching.login, "rusty");
  assert.ok(out["2"].queue.every((row) => row.game === "Rust"), "очередь только из этой игры");
});

test("kick solo: без кампаний смотрим любой эфир игры по категории основного майнера", async () => {
  await reset();
  store.local.settings.soloKick = "Apex";
  store.local.kick = { enabled: true, user: "main", soloGame: "Apex", soloCategory: 1 };
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].phase, "watching");
  assert.equal(out["2"].watching.solo, true);
  assert.equal(out["2"].watching.login, "chat", "канал из категории игры");
  assert.equal(sockets.length, 1);
});

test("kick solo: соло-сокет не перезапускается каждую минуту", async () => {
  await reset();
  store.local.settings.soloKick = "Apex";
  store.local.kick = { enabled: true, user: "main", soloGame: "Apex", soloCategory: 1 };
  await kickSide.kickSideTick();
  await kickSide.kickSideTick();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closed, false);
});

test("kick solo: эфиров игры нет — параллельный аккаунт фармит кейс, сокет не пересоздаётся", async () => {
  await reset();
  // Категория 4040 пуста: ни одного эфира соло-игры.
  store.local.settings.soloKick = "Apex";
  store.local.kick = { enabled: true, user: "main", soloGame: "Apex", soloCategory: 4040 };
  store.local.kickCases = { enabled: true, accounts: { "2": { items: [
    { name: "Sunset Reward Case", status: "in_progress", progress: 40, threshold: 180 },
  ] } } };
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].phase, "watching");
  assert.equal(out["2"].watching.case, true, "как у основного аккаунта: без эфиров игры минуты идут кейсу");
  await kickSide.kickSideTick();
  await kickSide.kickSideTick();
  assert.equal(sockets.length, 1, "один сокет на три прохода");
  assert.equal(sockets[0].closed, false);
});

// Заглушка GraphQL: инвентарь пуст, канал alice в эфире в игре g1.
function twitchGql() {
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("gql.twitch.tv")) {
      const payload = JSON.parse(init.body || "{}");
      const operation = (Array.isArray(payload) ? payload[0] : payload)?.operationName;
      const json = (body) => new Response(JSON.stringify(body), { status: 200 });
      if (operation === "Inventory") return json({ data: { currentUser: { inventory: { dropCampaignsInProgress: [] } } } });
      if (operation === "VideoPlayerStreamInfoOverlayChannel") {
        return json({ data: { user: { login: "alice", id: "1", stream: { id: "s1" }, broadcastSettings: { game: { id: "g1", displayName: "Rust" } } } } });
      }
      return json({ data: {} });
    }
    return inner(url, init);
  };
  return () => { globalThis.fetch = inner; };
}

test("twitch solo: устаревший каталог не останавливает параллельный аккаунт", async () => {
  await twitchReset();
  store.local.settings.soloTwitch = "g1";
  store.local.soloHint = { gameId: "g1", name: "Rust", login: "alice", kind: "any", at: Date.now() };
  // Каталог старше 10 минут: раньше это давало «waiting» и аккаунт стоял.
  miner.seedCatalog([], Date.now() - 11 * 60 * 1000);
  const restore = twitchGql();
  try {
    await side.sideTick();
    assert.notEqual(store.local.side["2"].phase, "waiting");
    assert.equal(store.local.side["2"].watching.solo, true);
    assert.equal(store.local.side["2"].watching.login, "alice");
  } finally {
    restore();
  }
});

test("twitch solo: второй аккаунт держит канал, который нашёл основной майнер", async () => {
  await twitchReset();
  store.local.settings.soloTwitch = "g1";
  store.local.soloHint = { gameId: "g1", name: "Rust", login: "alice", kind: "drops", at: Date.now() };
  miner.seedCatalog([{
    id: "c1", name: "Rust drops", linked: true, game: { id: "g1", name: "Rust", slug: "rust", image: "" }, channels: [],
    drops: [{
      id: "d1", name: "Skin", benefits: ["Skin"], benefitIds: [], required: 60, current: 60, claimed: true,
      channels: [], preconditionIds: [], campaignId: "c1", campaignName: "Rust drops", game: { id: "g1", name: "Rust" },
    }],
  }]);
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("gql.twitch.tv")) {
      const payload = JSON.parse(init.body || "{}");
      const operation = (Array.isArray(payload) ? payload[0] : payload)?.operationName;
      const json = (body) => new Response(JSON.stringify(body), { status: 200 });
      if (operation === "Inventory") return json({ data: { currentUser: { inventory: { dropCampaignsInProgress: [] } } } });
      if (operation === "VideoPlayerStreamInfoOverlayChannel") {
        return json({ data: { user: { login: "alice", id: "1", stream: { id: "s1" }, broadcastSettings: { game: { id: "g1", displayName: "Rust" } } } } });
      }
      return json({ data: {} });
    }
    return inner(url, init);
  };
  try {
    const result = await side.sideTick();
    assert.deepEqual(result, {}, "аккаунт менять не просит");
    const slot = store.local.side["2"];
    assert.equal(slot.watching.solo, true, "минуты идут не за дропом, а за игрой");
    assert.equal(slot.watching.login, "alice");
    assert.equal(slot.watching.gameId, "g1");
    assert.equal(slot.queue.length, 1, "очередь игры в попапе");
  } finally {
    globalThis.fetch = inner;
  }
});

test("twitch: аккаунт, чей дроп не забрался и в прошлый раз, не поднимается ради того же дропа", async () => {
  await twitchReset();
  const drop = (id) => ({
    id, name: id, benefits: [id], benefitIds: [], required: 60, current: 0, claimed: false,
    channels: [], preconditionIds: [], campaignId: "c1", campaignName: "Rust drops", game: { id: "g1", name: "Rust" },
  });
  let ready = ["d1"];
  const setCatalog = () => miner.seedCatalog([{
    id: "c1", name: "Rust drops", linked: true, game: { id: "g1", name: "Rust", slug: "rust", image: "" }, channels: [],
    drops: [drop("d1"), drop("d2")],
  }]);
  setCatalog();
  store.local.accounts.twitch.list[1].whitelist = ["g1"];
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes("gql.twitch.tv")) {
      const payload = JSON.parse(init.body || "{}");
      const operation = (Array.isArray(payload) ? payload[0] : payload)?.operationName;
      const json = (body) => new Response(JSON.stringify(body), { status: 200 });
      if (operation === "Inventory") {
        return json({ data: { currentUser: { inventory: { dropCampaignsInProgress: [{ id: "c1", timeBasedDrops: ready.map((id) => ({
          id, self: { currentMinutesWatched: 60, dropInstanceID: `inst-${id}`, isClaimed: false },
        })) }] } } } });
      }
      // Клейм без integrity отклоняется — аккаунту нужен браузер.
      if (/Claim/i.test(operation || "")) return json({ errors: [{ message: "failed integrity check" }] });
      return json({ data: {} });
    }
    return inner(url, init);
  };
  const home = await import("../lib/home.js");
  try {
    let result = await side.sideTick();
    assert.deepEqual(store.local.side["2"].needIds, ["d1"], "ради чего нужен браузер");
    assert.deepEqual(result, { switchTo: "2" }, "без блока поднимаем");
    // Браузер вернулся домой, а d1 так и не забрался.
    await home.blockAccount("2", ["d1"]);
    side.resetSide();
    store.session.sidePromo = { at: 0, by: {} };
    setCatalog();
    result = await side.sideTick();
    assert.deepEqual(result, {}, "тот же дроп — браузер не уводим");
    // Созрел ещё один дроп: поднимаем, и майнер заберёт оба.
    ready = ["d1", "d2"];
    side.resetSide();
    store.session.sidePromo = { at: 0, by: {} };
    setCatalog();
    result = await side.sideTick();
    assert.deepEqual(store.local.side["2"].needIds, ["d1", "d2"]);
    assert.deepEqual(result, { switchTo: "2" });
  } finally {
    globalThis.fetch = inner;
  }
});

// ---- Находки ревью ----

const baseFetch = globalThis.fetch;
const sent = [];
let onCampaigns = null;
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  sent.push({ target, bearer: String(init.headers?.Authorization || "").replace("Bearer ", ""), credentials: init.credentials });
  if (target.includes("/drops/campaigns") && onCampaigns) {
    const hook = onCampaigns;
    onCampaigns = null;
    await hook();
  }
  return baseFetch(url, init);
};

test("kick: запросы чужого аккаунта идут без кук браузера", async () => {
  await reset();
  sent.length = 0;
  store.local.points = { enabled: true };
  await kickSide.kickSideTick();
  const mine = sent.filter((item) => item.bearer === "2|b");
  assert.ok(mine.length >= 4, "кампании, прогресс, токен зрителя, баланс");
  assert.deepEqual([...new Set(mine.map((item) => item.credentials))], ["omit"]);
});

test("kick: чужой аккаунт ходит за эфирами без кук браузера", async () => {
  await reset();
  users["2|b"].progress = { r1: { progress: 1, claimed: true }, r2: { progress: 1, claimed: true } };
  store.local.kickCases = { enabled: true, accounts: { "2": { items: [
    { name: "Sunset Reward Case", status: "in_progress", progress: 40, threshold: 180 },
  ] } } };
  sent.length = 0;
  await kickSide.kickSideTick();
  // Второй проход проверяет «канал ещё в эфире» — это тоже карточка чужого аккаунта.
  await kickSide.kickSideTick();
  const streams = sent.filter((item) => /livestreams|api\/v2\/channels/.test(item.target));
  assert.ok(streams.length > 1, "список эфиров и карточки запрошены несколько раз");
  assert.deepEqual([...new Set(streams.map((item) => item.credentials))], ["omit"]);
});

test("kick: клик по дропу посреди прохода не теряется", async () => {
  await reset();
  await kickSide.kickSideTick();
  onCampaigns = () => kickSide.watchKickSideDrop("2", "r2");
  await kickSide.kickSideTick();
  assert.equal(store.local.kickSide["2"].preferDropId, "r2", "выбор пережил запись прохода");
  await settle();
  await kickSide.kickSideTick();
  assert.equal(store.local.kickSide["2"].watching.dropId, "r2");
});

test("kick: список игр Twitch на параллельный аккаунт Kick не влияет", async () => {
  await reset();
  store.local.accounts.kick.list[1].picked = [];
  store.local.state = { enabled: true, whitelist: ["77"], games: [{ id: "77", name: "Dota 2" }] };
  const out = await kickSide.kickSideTick();
  assert.equal(out["2"].watching, null);
});

test("баллы kick: Kick не ответил про канал, а дроп начался — сокет баллов всё равно закрыт", async () => {
  await reset();
  const points = await import("../lib/kickpoints.js");
  const { createWatchers } = await import("../lib/kicksocket.js");
  const pool = createWatchers();
  const ctx = (dropLogin, previous) => ({
    token: "2|b", viewer: async () => "v", channels: [{ login: "chat", name: "chat" }], dropLogin, previous, prefix: "x:", account: "second", own: false,
  });
  const free = await points.pointsPass(ctx(""), pool);
  assert.deepEqual(pool.keys(), ["x:chat"]);
  // Карточка канала перестала читаться (WAF): без дропа сокет сохраняется, с дропом закрывается.
  const real = channels.chat;
  delete channels.chat;
  const failing = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).endsWith("/channels/chat") ? new Response("{}", { status: 403 }) : failing(url, init));
  try {
    await points.pointsPass(ctx("", free), pool);
    assert.deepEqual(pool.keys(), ["x:chat"], "без дропа сокет не трогаем");
    await points.pointsPass(ctx("rusty", free), pool);
    assert.deepEqual(pool.keys(), [], "идёт дроп: сокет баллов закрыт");
  } finally {
    globalThis.fetch = failing;
    channels.chat = real;
  }
});

test("twitch: активный аккаунт умер — активным становится первый рабочий", async () => {
  await twitchReset();
  store.local.accounts.twitch.list[0].expired = true;
  // Три минуты ждём: пользователь мог выйти, чтобы войти заново руками.
  assert.deepEqual(await side.sideTick(), {});
  assert.deepEqual(await side.sideTick(), {});
  store.session.sideOrphan = Date.now() - 4 * 60 * 1000;
  assert.deepEqual(await side.sideTick(), { switchTo: "2", orphan: true });
  // Активный вернулся: отсчёт сброшен.
  await twitchReset();
  store.session.sideOrphan = Date.now() - 4 * 60 * 1000;
  await side.sideTick();
  assert.equal(store.session.sideOrphan, undefined);
  // Активного нет вовсе (его удалили, а следующий не подхватился).
  await twitchReset();
  store.local.accounts.twitch.active = "";
  store.session.sideOrphan = Date.now() - 4 * 60 * 1000;
  const result = await side.sideTick();
  assert.ok(["1", "2"].includes(result.switchTo));
});

test("twitch: смена ради клейма не чаще раза в 10 минут и по очереди", async () => {
  await twitchReset();
  const t0 = 1_000_000_000_000;
  assert.equal(await side.choosePromotion([], t0), "");
  assert.equal(await side.choosePromotion(["a", "b"], t0), "a");
  assert.equal(await side.choosePromotion(["a", "b"], t0 + 60_000), "", "через минуту никого не меняем");
  assert.equal(await side.choosePromotion(["a", "b"], t0 + 9 * 60_000), "", "и через девять минут тоже");
  assert.equal(await side.choosePromotion(["a", "b"], t0 + 11 * 60_000), "b", "следующим идёт тот, кого ещё не делали активным");
  assert.equal(await side.choosePromotion(["a", "b"], t0 + 22 * 60_000), "a");
  assert.equal(await side.choosePromotion(["b"], t0 + 23 * 60_000, true), "b", "активного нет: ждать нечего");
});

test("название, ставшее выбранной игрой, уходит из ожидающих", async () => {
  const miner = await import("../lib/miner.js");
  const games = [{ id: "7", name: "Alpha" }, { id: "8", name: "Beta" }];
  assert.deepEqual(miner.unmetWishes(["alpha", "Beta", "Gamma"], games, ["7"]), ["Beta", "Gamma"]);
  assert.deepEqual(miner.unmetWishes(["Alpha"], [{ game: { id: "7", name: "Alpha" } }], ["7"]), []);
});

// ---- Сундуки и значки reward-кампаний у параллельного аккаунта ----

function rewardCatalog() {
  const row = (id, extra = {}) => ({
    id, kind: "reward", name: id, required: 60, current: 60, claimed: true, claimId: "", badge: true, status: "CLAIMABLE",
    grantCount: 3, startsAt: Date.now() + 3600e3, windowEndsAt: Date.now() + 3600e3, unknown: true, benefits: [id], benefitIds: [], preconditionIds: [],
    campaignId: "rc1", campaignName: "GTA", game: { id: "g1", name: "Rust" }, games: [{ id: "g1", name: "Rust" }], channels: [], linked: true, ...extra,
  });
  return [
    {
      id: "rc1", kind: "reward", name: "GTA", linked: true, status: "ACTIVE", startsAt: 0, endsAt: Date.now() + 86400e3,
      game: { id: "g1", name: "Rust", slug: "rust", image: "" }, games: [{ id: "g1", name: "Rust" }], channels: [], drops: [row("chest")],
    },
    {
      id: "c1", name: "Rust drops", linked: true, game: { id: "g1", name: "Rust", slug: "rust", image: "" }, channels: [],
      drops: [{
        id: "d1", name: "Skin", benefits: ["Skin"], benefitIds: [], required: 60, current: 60, claimed: true, channels: [],
        preconditionIds: [], campaignId: "c1", campaignName: "Rust drops", game: { id: "g1", name: "Rust" },
      }],
    },
  ];
}

// own: ответ на запрос прогресса сундука (null — Twitch отказал без integrity-токена).
function rewardGql(own, seen) {
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (!target.includes("gql.twitch.tv")) return inner(url, init);
    const payload = JSON.parse(init.body || "{}");
    const body = Array.isArray(payload) ? payload[0] : payload;
    const text = String(body?.query || "");
    const operation = body?.operationName || (/RewardCampaignProgress/.test(text) ? "RewardCampaignProgress" : /selectDropsRewardOption/.test(text) ? "SelectDropsRewardOption" : /dropsRewardOptions/.test(text) ? "dropsRewardOptions" : "");
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    seen.push(operation || text.slice(0, 40));
    if (operation === "Inventory") {
      return json({ data: { currentUser: { inventory: { dropCampaignsInProgress: [{
        id: "c1", timeBasedDrops: [{ id: "d1", self: { currentMinutesWatched: 30, isClaimed: false, dropInstanceID: "" } }],
      }] } } } });
    }
    if (operation === "RewardCampaignProgress") {
      return own ? json({ data: { dropsCampaign: own } }) : json({ errors: [{ message: "failed integrity check" }] });
    }
    return json({ data: {} });
  };
  return () => { globalThis.fetch = inner; };
}

const chestGroup = (self) => ({
  id: "chest",
  rewards: [{ id: "r1", name: "GTA DVD Chest", thumbnailURL: "", distributionType: "POOL" }],
  progressCriteria: {
    requirementType: "WATCH", requirements: { minutesWatched: 60 }, isRepeatable: true,
    repeatableConfig: { repeatableTimes: 6, resetIntervalSeconds: 86400 }, categories: [{ id: "g1", displayName: "Rust" }],
  },
  self,
});
const chestCampaign = (self) => ({
  id: "rc1", name: "GTA", status: "ACTIVE", startAt: "2026-11-18T11:00:00Z", endAt: "2099-12-01T07:59:59.999Z", game: null, rewardGroups: [chestGroup(self)],
});

test("twitch reward: второй аккаунт видит свой прогресс сундука, а не чужой статус основного", async () => {
  await twitchReset();
  miner.seedCatalog(rewardCatalog());
  const seen = [];
  const restore = rewardGql(chestCampaign({ status: "IN_PROGRESS", currentMinutesWatched: 25, grantCount: 0, nextEligibleAt: null, currentWindow: null }), seen);
  try {
    const result = await side.sideTick();
    assert.deepEqual(result, {}, "аккаунт менять не просит");
    assert.ok(seen.includes("RewardCampaignProgress"), "прогресс сундука запрошен токеном этого аккаунта");
    assert.ok(!seen.some((name) => /ClaimDrop|SelectDropsReward|dropsRewardOptions/i.test(name)), "чужой CLAIMABLE не клеймится");
    const queue = store.local.side["2"].queue;
    const chest = queue.find((row) => row.id === "chest");
    assert.ok(chest, "сундук в очереди");
    assert.equal(chest.current, 25);
    assert.equal(chest.claimed, false);
    const regular = queue.find((row) => row.id === "d1");
    assert.equal(regular.current, 30, "обычный дроп читается из инвентаря как раньше");
  } finally {
    restore();
  }
});

test("twitch reward: Twitch не отдал прогресс — сундука нет, чужие данные не подставляются, обычные дропы идут", async () => {
  await twitchReset();
  miner.seedCatalog(rewardCatalog());
  const seen = [];
  const restore = rewardGql(null, seen);
  try {
    const result = await side.sideTick();
    assert.deepEqual(result, {}, "отказ по сундуку не заставляет менять аккаунт");
    assert.ok(!seen.some((name) => /ClaimDrop|SelectDropsReward|dropsRewardOptions/i.test(name)), "ничего не клеймится вслепую");
    const slot = store.local.side["2"];
    assert.notEqual(slot.phase, "error");
    assert.notEqual(slot.phase, "needs-main");
    assert.ok(!slot.queue.some((row) => row.id === "chest"), "сундук остаётся только у активного аккаунта");
    assert.equal(slot.queue.find((row) => row.id === "d1").current, 30);
  } finally {
    restore();
  }
});

test("twitch reward: значок основного не засчитывается второму аккаунту", async () => {
  await twitchReset();
  const campaigns = rewardCatalog();
  campaigns[0].drops[0].badge = true;
  miner.seedCatalog(campaigns);
  const seen = [];
  const restore = rewardGql(chestCampaign({ status: "IN_PROGRESS", currentMinutesWatched: 5, grantCount: 0, nextEligibleAt: null, currentWindow: null }), seen);
  try {
    await side.sideTick();
    const chest = store.local.side["2"].queue.find((row) => row.id === "chest");
    assert.equal(chest.claimed, false, "5 минут из 60 у этого аккаунта: значок не выдан");
    assert.equal(chest.current, 5);
  } finally {
    restore();
  }
});

test("twitch: клик по выполненному дропу берёт другой, как у основного", async () => {
  await twitchReset();
  await side.sideTick();
  store.local.side["2"].queue = [
    { id: "done", name: "Done", required: 60, current: 60, channels: [] },
    { id: "open", name: "Open", required: 60, current: 5, channels: [{ login: "rusty", online: true }] },
  ];
  await side.watchSideDrop("2", "done");
  assert.equal(store.local.side["2"].preferDropId, "open");
  assert.equal(store.local.side["2"].watching.login, "rusty");
});

test("twitch: клик по дропу из настоящей очереди сразу виден и держится после прохода", async () => {
  await twitchReset();
  await side.sideTick();
  // Очередь той же формы, что у прохода: собирает её buildQueue.
  const queue = miner.buildQueue([{
    id: "c1", name: "Team", linked: true, game: { id: "5", name: "Rust" },
    drops: [{ id: "q1", name: "Door", benefits: ["Door"], required: 60, current: 5, channels: [{ login: "rusty" }] }],
  }], { rusty: true });
  store.local.side["2"].queue = queue;
  const target = queue[queue.length - 1];
  await side.watchSideDrop("2", target.id);
  assert.equal(store.local.side["2"].watching.dropId, target.id);
  await side.sideTick();
  assert.equal(store.local.side["2"].preferDropId, target.id);
});

test("twitch: отметка клика живёт один проход и не тянется дальше", async () => {
  await twitchReset();
  await side.sideTick();
  store.local.side["2"].queue = [
    { id: "open", name: "Open", required: 60, current: 5, channels: [{ login: "rusty", online: true }] },
  ];
  await side.watchSideDrop("2", "open");
  assert.equal(store.local.side["2"].clicked, "Open");
  assert.ok(store.local.side["2"].clickedAt);
  // Первый проход после клика пишет его итог и снимает отметку: иначе итог писался бы каждую минуту.
  await side.sideTick();
  assert.equal(store.local.side["2"].clicked, undefined);
  assert.equal(store.local.side["2"].clickedAt, undefined);
  assert.equal(store.local.side["2"].preferDropId, "open");
});

// Twitch для запасного пути: инвентарь с начатой кампанией и канал в эфире.
function inventoryGql(inventory) {
  const inner = globalThis.fetch;
  const live = (login) => ({ data: { user: { login, id: "77", stream: { id: "s77" }, broadcastSettings: { game: { id: "g1", displayName: "Rust" } } } } });
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).includes("gql.twitch.tv")) return inner(url, init);
    const payload = JSON.parse(init.body || "{}");
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (Array.isArray(payload)) return json(payload.map((item) => (item.operationName === "VideoPlayerStreamInfoOverlayChannel" ? live(item.variables.channel) : { data: {} })));
    if (payload.operationName === "Inventory") return json({ data: { currentUser: { inventory: inventory() } } });
    if (payload.operationName === "VideoPlayerStreamInfoOverlayChannel") return json(live(payload.variables.channel));
    return json({ data: {} });
  };
  return () => { globalThis.fetch = inner; };
}

const startedCampaign = () => ({
  id: "c9", name: "Rust drops", status: "ACTIVE", endAt: new Date(Date.now() + 86400e3).toISOString(),
  game: { id: "g1", displayName: "Rust", slug: "rust" }, self: { isAccountConnected: true },
  allow: { isEnabled: true, channels: [{ id: "77", name: "rusty" }] },
  timeBasedDrops: [{
    id: "dx", name: "Skin", requiredMinutesWatched: 60, benefitEdges: [{ benefit: { id: "b1", name: "Skin" } }],
    self: { currentMinutesWatched: 10, isClaimed: false },
  }],
});

test("twitch: общего каталога нет — начатую кампанию аккаунт берёт из своего инвентаря", async () => {
  await twitchReset();
  miner.seedCatalog([], 0);
  store.local.accounts.twitch.list[1].whitelist = ["g1"];
  const restore = inventoryGql(() => ({ dropCampaignsInProgress: [startedCampaign()] }));
  try {
    await side.sideTick();
    const slot = store.local.side["2"];
    assert.notEqual(slot.phase, "waiting", "не стоит без основного майнера");
    assert.ok(slot.queue.some((row) => row.id === "dx"), "дроп из инвентаря в очереди");
    assert.equal(slot.watching?.login, "rusty");
  } finally {
    restore();
  }
});

test("twitch: без каталога и без начатых кампаний — ждёт список", async () => {
  await twitchReset();
  miner.seedCatalog([], 0);
  store.local.accounts.twitch.list[1].whitelist = ["g1"];
  const restore = inventoryGql(() => ({ dropCampaignsInProgress: [] }));
  try {
    await side.sideTick();
    assert.equal(store.local.side["2"].phase, "waiting");
  } finally {
    restore();
  }
});

test("twitch: каталог переживает перезапуск фона и годится часами", async () => {
  await twitchReset();
  miner.seedCatalog([], 0);
  store.local.accounts.twitch.list[1].whitelist = ["g1"];
  store.local.sideCatalog = {
    at: Date.now() - 2 * 60 * 60 * 1000,
    campaigns: [{
      id: "c1", name: "Rust drops", linked: true, game: { id: "g1", name: "Rust", slug: "rust", image: "" },
      channels: [{ id: "77", login: "rusty" }],
      drops: [{
        id: "d1", name: "Skin", benefits: ["Skin"], benefitIds: [], required: 60, current: 0, claimed: false,
        channels: [{ id: "77", login: "rusty" }], preconditionIds: [], campaignId: "c1", campaignName: "Rust drops",
        game: { id: "g1", name: "Rust" },
      }],
    }],
  };
  const restore = inventoryGql(() => ({ dropCampaignsInProgress: [] }));
  try {
    await side.sideTick();
    const slot = store.local.side["2"];
    assert.notEqual(slot.phase, "waiting");
    assert.ok(slot.queue.some((row) => row.id === "d1"), "очередь из сохранённого каталога");
  } finally {
    restore();
  }
});

test("twitch: непривязанная у этого аккаунта кампания из приоритета фармится, но не клеймится и браузер не просит", async () => {
  await twitchReset();
  store.local.accounts.twitch.list[1].whitelist = ["g1"];
  const claimsSeen = [];
  // В каталоге (от основного аккаунта) кампания привязана, а у этого аккаунта — нет.
  miner.seedCatalog([{
    id: "c1", name: "Rust drops", linked: true, game: { id: "g1", name: "Rust", slug: "rust", image: "" }, channels: [],
    drops: [{
      id: "d1", name: "Bolt", benefits: ["Bolt"], benefitIds: [], required: 60, current: 0, claimed: false,
      channels: [], preconditionIds: [], campaignId: "c1", campaignName: "Rust drops", game: { id: "g1", name: "Rust" },
    }],
  }]);
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).includes("gql.twitch.tv")) return inner(url, init);
    const payload = JSON.parse(init.body || "{}");
    const operation = (Array.isArray(payload) ? payload[0] : payload)?.operationName;
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (operation === "Inventory") {
      return json({ data: { currentUser: { inventory: { dropCampaignsInProgress: [{
        id: "c1", self: { isAccountConnected: false }, accountLinkURL: "https://twitch.facepunch.com/connect",
        timeBasedDrops: [{ id: "d1", self: { currentMinutesWatched: 60, dropInstanceID: "inst-d1", isClaimed: false } }],
      }] } } } });
    }
    if (/Claim/i.test(operation || "")) { claimsSeen.push(operation); return json({ data: { claimDropRewards: { status: "ELIGIBLE_FOR_ALL" } } }); }
    return json({ data: {} });
  };
  try {
    const result = await side.sideTick();
    assert.deepEqual(claimsSeen, [], "клейм непривязанного не отправляется");
    assert.deepEqual(result, {}, "браузер ради него не просим");
    assert.deepEqual(store.local.side["2"].needIds || [], []);
  } finally {
    globalThis.fetch = inner;
  }
});

test("twitch: ложная отметка клейма непривязанного дропа и запись в истории стираются", async () => {
  await twitchReset();
  store.local.accounts.twitch.list[1].whitelist = ["g1"];
  store.local.claimedDrops = { "2:d1": Date.now() - 60000, "2:keep": Date.now() };
  store.local.history = [
    { at: 1, kind: "drop", platform: "twitch", account: "bob", name: "Bolt", game: "Rust" },
    { at: 2, kind: "drop", platform: "twitch", account: "alice", name: "Bolt", game: "Rust" },
  ];
  miner.seedCatalog([{
    id: "c1", name: "Rust drops", linked: true, game: { id: "g1", name: "Rust", slug: "rust", image: "" }, channels: [],
    drops: [{
      id: "d1", name: "Bolt", benefits: ["Bolt"], benefitIds: [], required: 60, current: 0, claimed: false,
      channels: [], preconditionIds: [], campaignId: "c1", campaignName: "Rust drops", game: { id: "g1", name: "Rust" },
    }],
  }]);
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).includes("gql.twitch.tv")) return inner(url, init);
    const payload = JSON.parse(init.body || "{}");
    const operation = (Array.isArray(payload) ? payload[0] : payload)?.operationName;
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (operation === "Inventory") {
      return json({ data: { currentUser: { inventory: { dropCampaignsInProgress: [{
        id: "c1", self: { isAccountConnected: false }, accountLinkURL: "https://twitch.facepunch.com/connect",
        timeBasedDrops: [{ id: "d1", self: { currentMinutesWatched: 60, dropInstanceID: "inst-d1", isClaimed: false } }],
      }] } } } });
    }
    return json({ data: {} });
  };
  try {
    await side.sideTick();
    assert.deepEqual(Object.keys(store.local.claimedDrops), ["2:keep"], "ложная отметка стёрта, чужая цела");
    assert.deepEqual(store.local.history.map((entry) => entry.account), ["alice"], "запись bob про Bolt убрана");
  } finally {
    globalThis.fetch = inner;
  }
});

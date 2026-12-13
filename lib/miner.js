import {
  CONNECT_URL,
  INVENTORY_URL,
  channelCampaignIds,
  channelHasDrops,
  applyInventory,
  claimDrop,
  claimReward,
  currentDrop,
  discoverSpadeUrl,
  readInventory,
  gameDirectory,
  gameSlug,
  getStream,
  getStreams,
  hydrateCampaigns,
  inventoryCampaigns,
  listCampaigns,
  readAuth,
  resetSession,
  sameGame,
  sendMinuteWatched,
  sendWatch,
} from "./client.js";
import { mark, resolveLang, t } from "./i18n.js";
import { isBlocked, isSolo, readSettings, readSettingsFor, soloGame, writeSettings } from "./settings.js";
import { addHistory, dropHistory } from "./history.js";
import { REPEAT_BUCKET, claimKey, repeatable } from "./keys.js";

export { claimKey };
import { noteCampaignDone } from "./accounts.js";
import { signLog } from "./sidelog.js";
import { journalAdd } from "./journal.js";

const MISS_LIMIT = 3;
const ONLINE_TTL = 2 * 60 * 1000;
const onlineCache = new Map();
const DROPS_TTL = 3 * 60 * 1000;
const dropsCache = new Map();

// Эфиры каналов общие для всех аккаунтов: основной майнер и параллельные аккаунты (lib/side.js) живут в одном
// фоновом скрипте и смотрят на одни и те же каналы. Что один уже узнал, остальным не запрашивается снова:
// запрос, который сейчас в полёте, тоже общий (проход основного и проход параллельных идут почти вместе).
const STREAM_TTL = 75 * 1000;
const streamShare = new Map();
const streamPending = new Map();

async function streamsFor(auth, logins) {
  const out = new Map();
  const waits = [];
  const need = [];
  const now = Date.now();
  for (const login of new Set(logins.filter(Boolean).map((item) => String(item)))) {
    const key = login.toLowerCase();
    const hit = streamShare.get(key);
    if (hit && now - hit.at < STREAM_TTL) out.set(key, hit.stream);
    else if (streamPending.has(key)) waits.push([key, streamPending.get(key)]);
    else need.push(login);
  }
  if (need.length) {
    const batch = getStreams(auth, need).catch(() => new Map());
    for (const login of need) {
      const key = login.toLowerCase();
      const one = batch.then((found) => {
        if (!found.has(key)) return undefined;
        const stream = found.get(key);
        streamShare.set(key, { at: Date.now(), stream });
        return stream;
      });
      streamPending.set(key, one);
      one.finally(() => {
        if (streamPending.get(key) === one) streamPending.delete(key);
      });
      waits.push([key, one]);
    }
  }
  for (const [key, promise] of waits) {
    const stream = await promise;
    // undefined — канал не попал в пачку: вызывающий добирает его сам.
    if (stream !== undefined) out.set(key, stream);
  }
  // Каждому свой экземпляр: аккаунты помечают эфир своими полями, общий объект им бы мешал.
  for (const [key, stream] of out) out.set(key, stream && { ...stream, game: stream.game && { ...stream.game } });
  return out;
}

let revision = 0;
let ticking = false;
let tickNumber = 0;
const TICK_STALE = 90000;
let tickStarted = 0;
let activeSeen = 0;

function defaultState() {
  return {
    enabled: true,
    phase: "idle",
    lang: "",
    message: "",
    updatedAt: 0,
    user: null,
    games: [],
    whitelist: [],
    watching: null,
    lastPing: null,
    queue: [],
    log: [],
    stickDropId: "",
    // Сундуки, где Twitch предлагает выбрать награду, а автовыбор выключен: [{id, campaignId, name, game}].
    rewardChoice: [],
    // Соло-игра переживает смену аккаунта: настройка общая, а имя и slug иначе пришлось бы ждать
    // до следующей кампании.
    soloGameId: "",
    soloGameName: "",
    soloGameSlug: "",
    channels: {},
    spade: null,
    missCount: 0,
    linkUrl: CONNECT_URL,
  };
}

export async function readState() {
  const stored = await chrome.storage.local.get("state");
  return { ...defaultState(), ...(stored.state || {}) };
}

async function save(state, seen) {
  if (seen !== undefined && seen !== revision) return readState();
  const next = { ...state, updatedAt: Date.now() };
  next.log = signLog(next.log, next.user?.login);
  await journalAdd("twitch", next.log);
  await chrome.storage.local.set({ state: next });
  await paint(next);
  return next;
}

function pushLog(state, text) {
  const previous = (state.log || []).filter((line) => !/нет соединения/.test(line.text));
  return [{ at: Date.now(), text }, ...previous].slice(0, 40);
}

async function paint(state) {
  let text = "";
  let color = "#868e96";
  if (!state.enabled) {
    text = "";
  } else if (state.phase === "watching" && state.watching) {
    const left = Math.max(0, state.watching.required - state.watching.current);
    // Непрерывный фарм одной игры: дропа может не быть, счётчика минут тоже.
    text = state.watching.solo ? "ON" : left >= 90 ? `${Math.ceil(left / 60)}h` : `${left}m`;
    if (text.length > 4) text = "ON";
    color = "#1f8a4c";
  } else if (state.phase === "need-login" || state.phase === "error") {
    text = "!";
    color = "#c92a2a";
  } else if (state.phase === "all-claimed") {
    text = "OK";
    color = "#1971c2";
  } else if (state.phase === "pick-game" || state.phase === "not-linked" || state.phase === "no-channel"
    || state.phase === "claim-pending") {
    text = "...";
    color = "#c47d12";
  }
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
  const title = state.watching
    ? `${state.watching.game} · ${state.watching.login}`
    : "Drops Miner";
  await chrome.action.setTitle({ title });
}

function activeCampaign(campaign, now) {
  if (campaign.status === "EXPIRED") return false;
  if (campaign.startsAt && now < campaign.startsAt) return false;
  if (campaign.endsAt && now >= campaign.endsAt) return false;
  return true;
}

// Кампании, которые не засчитывают минуты (недоступны в регионе, сломаны, лимит): id -> до какого времени пропускать.
let bench = {};
const BENCH_MS = 30 * 60 * 1000;
const STALL_MS = 10 * 60 * 1000;

// benched — чья скамейка: у аккаунтов, фармящих параллельно, она своя (lib/side.js).
// unlinked: брать и непривязанные кампании — запасной круг chooseTarget, когда привязанного смотреть нечего.
function earnableDrops(campaigns, now, benched = bench, unlinked = false) {
  const drops = [];
  for (const campaign of campaigns) {
    // farmUnlinked: игра из приоритета — минуты набираем и без привязки, но забрать такой дроп нельзя.
    if (!(unlinked || campaign.linked || campaign.farmUnlinked) || !activeCampaign(campaign, now)) continue;
    if ((benched[campaign.id] || 0) > now) continue;
    const claimed = new Set(campaign.drops.filter((drop) => drop.claimed).map((drop) => drop.id));
    for (const drop of campaign.drops) {
      if (drop.claimed || drop.required <= 0 || drop.current >= drop.required) continue;
      if (drop.startsAt && now < drop.startsAt) continue;
      if (drop.endsAt && now >= drop.endsAt) continue;
      if (!drop.preconditionIds.every((id) => claimed.has(id))) continue;
      drops.push(drop);
    }
  }
  return drops;
}

function pickDrop(campaigns, stickDropId, now) {
  const drops = earnableDrops(campaigns, now);
  const stick = drops.find((drop) => drop.id === stickDropId);
  if (stick) return stick;
  drops.sort((left, right) => {
    const leftLeft = left.required - left.current;
    const rightLeft = right.required - right.current;
    if (leftLeft !== rightLeft) return leftLeft - rightLeft;
    return (right.channels.length > 0) - (left.channels.length > 0);
  });
  return drops[0] || null;
}

function gameRows(summaries, detailed, whitelist) {
  const selected = new Set(whitelist);
  const progress = new Map();
  for (const campaign of detailed) {
    const id = campaign.game.id;
    const row = progress.get(id) || { total: 0, left: 0 };
    for (const drop of campaign.drops) {
      if (drop.required <= 0) continue;
      row.total += 1;
      if (!drop.claimed) row.left += 1;
    }
    progress.set(id, row);
  }
  const games = new Map();
  for (const campaign of summaries) {
    const id = campaign.game.id;
    const row = games.get(id) || {
      id,
      name: campaign.game.name || t(undefined, "gameFallback"),
      slug: gameSlug(campaign.game),
      image: campaign.game.image || campaign.image || "",
      campaigns: 0,
      linked: false,
      endsAt: 0,
      total: 0,
      left: 0,
      selected: selected.has(id),
    };
    row.campaigns += 1;
    row.linked = row.linked || campaign.linked;
    row.endsAt = Math.max(row.endsAt, campaign.endsAt || 0);
    row.selected = selected.has(id);
    if (!row.image) row.image = campaign.game.image || campaign.image || "";
    const known = progress.get(id);
    if (known) {
      row.total = known.total;
      row.left = known.left;
    }
    games.set(id, row);
  }
  return [...games.values()].sort((left, right) => left.name.localeCompare(right.name, "ru"));
}

export function buildQueue(campaigns, online = {}) {
  return campaigns.flatMap((campaign) => campaign.drops.map((drop) => ({
    id: drop.id,
    name: drop.benefits[0] || drop.name,
    game: campaign.game.name,
    gameId: campaign.game.id || "",
    required: drop.required,
    current: drop.current,
    image: itemArt(drop.image),
    campaignImage: campaignArt(drop.campaignImage || campaign.image),
    claimId: drop.claimId || "",
    campaignId: drop.campaignId || campaign.id,
    claimed: drop.claimed,
    streamer: drop.channels.length > 0,
    channels: drop.channels.map((channel) => {
      const key = channel.login.toLowerCase();
      return {
        login: channel.login,
        online: Object.prototype.hasOwnProperty.call(online, key) ? online[key] : null,
      };
    }),
    campaignName: campaign.name,
    linked: campaign.linked,
    kind: drop.kind || "drop",
    badge: Boolean(drop.badge),
    status: drop.status || "",
    grantCount: drop.grantCount || 0,
    repeatableTimes: drop.repeatableTimes || 1,
    windowEndsAt: drop.windowEndsAt || 0,
  })));
}

async function liveStream(auth, login, game) {
  const stream = await getStream(auth, login);
  if (!stream || !sameGame(stream.game, game)) return null;
  return stream;
}

function byRemaining(left, right) {
  return (left.required - left.current) - (right.required - right.current);
}

// Статусы всех каналов из списков кампаний для параллельных аккаунтов (lib/side.js): поиск канала
// заполняет только кампанию, где ищет, остальные в попапе так и висели бы «проверяется».
export async function channelStatuses(auth, campaigns) {
  const gameOf = new Map();
  for (const drop of campaigns.flatMap((campaign) => campaign.drops)) {
    for (const channel of drop.channels || []) {
      const key = channel.login.toLowerCase();
      if (!gameOf.has(key)) gameOf.set(key, []);
      gameOf.get(key).push(drop.game);
    }
  }
  const seen = await streamsFor(auth, [...gameOf.keys()].slice(0, 400));
  const online = {};
  for (const [key, stream] of seen) online[key] = Boolean(stream && gameOf.get(key).some((game) => sameGame(stream.game, game)));
  return online;
}

// У эксклюзивного дропа бывают сотни каналов. Раньше их опрашивали по одному и тик шёл минутами,
// поэтому выбранная кампания могла так и не начать фармиться. Сначала текущий канал, потом пачками по 8.
async function findOnline(auth, drop, memory, online) {
  const excluded = (memory.excludeLogin || "").toLowerCase();
  const currentLogin = (memory.login || "").toLowerCase();
  const channels = drop.channels.filter((channel) => channel.login.toLowerCase() !== excluded);
  // Эфиры всех каналов кампании одной-двумя пачками (client.js getStreams), а не запросом на канал:
  // сотни каналов проверялись минутами. Канал, не попавший в пачку, добирается по одному ниже.
  const seen = await streamsFor(auth, channels.map((channel) => channel.login));
  if (drop.channels.length) {
    for (const channel of channels) {
      const key = channel.login.toLowerCase();
      if (!seen.has(key)) continue;
      const found = seen.get(key);
      const value = Boolean(found && sameGame(found.game, drop.game));
      online[key] = value;
      onlineCache.set(key, { at: Date.now(), value });
    }
  }
  const check = async (channel) => {
    const key = channel.login.toLowerCase();
    let stream = null;
    if (seen.has(key)) {
      stream = seen.get(key);
    } else {
      try {
        stream = await getStream(auth, channel.login);
      } catch {
        stream = null;
      }
    }
    let live = Boolean(stream && sameGame(stream.game, drop.game));
    // В эфире и в игре мало: на канале должна быть включена именно эта кампания.
    // Но только для кампаний без списка каналов. Эксклюзивную («Team …») Twitch не отдаёт в
    // viewerDropCampaigns: там лежит только общая кампания игры (Rustmas), и стример из списка
    // кампании ошибочно считался «не в сети». Канал из списка кампании, в эфире и в её игре, годится.
    // Язык интерфейса, тегов и названий здесь не участвует: только id игры и id канала.
    if (live && drop.campaignId && !drop.channels?.length) {
      const cacheKey = `${stream.channelId}`;
      let known = dropsCache.get(cacheKey);
      if (!known || Date.now() - known.at > DROPS_TTL) {
        try {
          known = { at: Date.now(), ids: await channelCampaignIds(auth, stream.channelId) };
          dropsCache.set(cacheKey, known);
        } catch {
          known = null;
        }
      }
      if (known && !known.ids.has(drop.campaignId)) {
        online[key] = false;
        return null;
      }
    }
    online[key] = live;
    onlineCache.set(key, { at: Date.now(), value: live });
    return live ? stream : null;
  };
  const current = channels.find((channel) => channel.login.toLowerCase() === currentLogin);
  if (current) {
    const stream = await check(current);
    if (stream) return { stream, stay: true };
  }
  // Недавно проверенные офлайн-каналы пропускаем, иначе сотни каналов опрашиваются каждый проход.
  // Свежая пачка эфиров уже в руках: тогда пропускать нечего, проверка бесплатная.
  const rest = channels.filter((channel) => {
    if (channel === current) return false;
    const key = channel.login.toLowerCase();
    if (seen.has(key)) return true;
    const hit = onlineCache.get(key);
    return !(hit && hit.value === false && Date.now() - hit.at < ONLINE_TTL);
  });
  for (let index = 0; index < rest.length; index += 8) {
    const found = (await Promise.all(rest.slice(index, index + 8).map(check))).find(Boolean);
    if (found) return { stream: found, stay: false };
  }
  return null;
}

export async function chooseTarget(auth, campaigns, now, memory) {
  // Непривязанные кампании — последний круг: смотрим их, только когда привязанного в эфире нет. Минуты
  // у Twitch копятся и без привязки, а забрать дроп можно будет после неё (клейм их не трогает).
  const drops = earnableDrops(campaigns, now, memory.bench || bench, Boolean(memory.unlinked));
  const counted = new Set(earnableDrops(campaigns, now, memory.bench || bench).map((drop) => drop.id));
  // Игры, выбранные вручную, идут раньше остальных привязанных кампаний из авторежима.
  const first = new Set(memory.priorityGames || []);
  const tier = (drop) => (!counted.has(drop.id) ? 2 : first.has(String(drop.game?.id)) ? 0 : 1);
  const unique = drops.filter((drop) => drop.channels.length).sort((left, right) => {
    if (tier(left) !== tier(right)) return tier(left) - tier(right);
    const leftStarted = left.current > 0 ? 0 : 1;
    const rightStarted = right.current > 0 ? 0 : 1;
    if (leftStarted !== rightStarted) return leftStarted - rightStarted;
    const leftPercent = left.required ? left.current / left.required : 0;
    const rightPercent = right.required ? right.current / right.required : 0;
    if (leftPercent !== rightPercent) return rightPercent - leftPercent;
    return left.required - right.required;
  });
  const general = drops.filter((drop) => !drop.channels.length)
    .sort((left, right) => (tier(left) - tier(right)) || byRemaining(left, right));
  const currentLogin = (memory.login || "").toLowerCase();
  const online = {};
  const preferred = memory.preferDropId
    ? drops.find((drop) => drop.id === memory.preferDropId)
    : null;
  let leftOffline = false;
  if (preferred?.channels.length) {
    const hit = await findOnline(auth, preferred, memory, online);
    if (hit) return { drop: preferred, stream: hit.stream, reason: "pick", online };
    leftOffline = true;
  } else if (preferred) {
    const stream = await openGeneral(auth, preferred, memory, false);
    if (stream) return { drop: preferred, stream, reason: "pick", online };
    leftOffline = true;
  }

  // Приоритет сильнее вида дропа: сначала все дропы игр из приоритета (с каналами, потом общие),
  // затем остальные. Раньше общие дропы шли после всех дропов с каналами, и приоритетная игра без списка
  // каналов уступала любой неприоритетной игре со списком.
  const tried = new Set();
  for (const level of [0, 1, 2]) {
    for (const drop of unique) {
      if (tier(drop) !== level) continue;
      const hit = await findOnline(auth, drop, memory, online);
      if (hit) {
        return { drop, stream: hit.stream, reason: hit.stay ? "stay" : leftOffline ? "offline" : "unique", online };
      }
    }
    const found = await tryGeneral(general.filter((drop) => tier(drop) === level));
    if (found) return found;
  }
  return { online };

  // Дропы без списка каналов: эфир игры ищется в каталоге. Раньше пробовался только первый: если у его игры
  // не было эфиров (значок PAYDAY 3 «Clover»), майнер вставал в no-channel, хотя у следующих игр эфиры были.
  // Теперь идём по играм по очереди; игру без эфиров на несколько минут пропускаем, чтобы не опрашивать
  // каталог каждой такой игры каждый проход.
  async function tryGeneral(list) {
    const now2 = Date.now();
    for (const generalDrop of list) {
      const key = generalKey(generalDrop);
      if (tried.has(key)) continue;
      tried.add(key);
      const stay = memory.dropId === generalDrop.id;
      const missed = generalMiss.get(key) || 0;
      if (!stay && now2 - missed < GENERAL_MISS_TTL) continue;
      const stream = await openGeneral(auth, generalDrop, memory, stay);
      if (stream) {
        generalMiss.delete(key);
        const reason = leftOffline ? "offline" : stream.login.toLowerCase() === currentLogin ? "stay" : "general";
        return { drop: generalDrop, stream, reason, online };
      }
      generalMiss.set(key, now2);
    }
    return null;
  }
}

// Игра (или набор категорий reward-кампании), у которой недавно не нашлось ни одного эфира.
const GENERAL_MISS_TTL = 5 * 60 * 1000;
const generalMiss = new Map();
function generalKey(drop) {
  const games = drop.kind === "reward" && drop.games?.length ? drop.games : [drop.game];
  return games.map((game) => String(game?.id || game?.name || "")).sort().join(",");
}

async function openGeneral(auth, drop, memory, stay) {
  const excluded = (memory.excludeLogin || "").toLowerCase();
  const currentLogin = (memory.login || "").toLowerCase();
  // У reward-кампании бывает несколько категорий: годится эфир в любой из них.
  const games = drop.kind === "reward" && drop.games?.length ? drop.games : [drop.game];
  const serves = async (channelId) => {
    if (drop.kind === "reward") {
      // У reward-кампании нет дропов: канал должен участвовать именно в ней.
      const ids = await channelCampaignIds(auth, channelId).catch(() => null);
      return Boolean(ids?.has(String(drop.campaignId)));
    }
    return channelHasDrops(auth, channelId).catch(() => false);
  };
  if (stay && currentLogin) {
    for (const game of games) {
      const current = await liveStream(auth, memory.login, game);
      if (current) return current;
    }
  }
  if (!stay && currentLogin) {
    for (const game of games) {
      const current = await liveStream(auth, memory.login, game);
      if (!current) continue;
      if (await serves(current.channelId)) return current;
    }
  }
  let checked = 0;
  for (const game of games) {
    if (checked >= 8) break;
    const directory = await gameDirectory(auth, gameSlug(game));
    for (const candidate of directory) {
      if (checked >= 8) break;
      if (candidate.login.toLowerCase() === excluded) continue;
      checked += 1;
      if (!await serves(candidate.channelId)) continue;
      const stream = await liveStream(auth, candidate.login, game);
      if (stream) return stream;
    }
  }
  return null;
}

const CLAIM_MEMORY = 6 * 60 * 60 * 1000;
// Значок чата Twitch выдаёт сам и нигде не сообщает, что выдал: isClaimed у такого дропа
// навсегда false. Единственный след — наша отметка, поэтому помним её дольше обычного клейма,
// иначе майнер фармит уже полученный значок заново.
const BADGE_MEMORY = 60 * 24 * 60 * 60 * 1000;

// Отметка сильнее ответа Twitch только пока Twitch сам показывает набранные минуты. Повторяемая
// группа с новым окном (минуты снова с нуля) фармится, даже если отметка ещё жива.
function markApplies(drop) {
  return !repeatable(drop) || (drop.required > 0 && (drop.current || 0) >= drop.required);
}

async function recentClaims(userId) {
  const { claimedDrops = {}, badgeDrops = {} } = await chrome.storage.local.get(["claimedDrops", "badgeDrops"]);
  const now = Date.now();
  const prefix = `${userId}:`;
  const done = new Set(Object.entries(claimedDrops)
    .filter(([key, at]) => key.startsWith(prefix) && now - at < CLAIM_MEMORY)
    .map(([key]) => key.slice(prefix.length)));
  for (const [key, at] of Object.entries(badgeDrops)) {
    if (key.startsWith(prefix) && now - at < BADGE_MEMORY) done.add(key.slice(prefix.length));
  }
  return done;
}

// До 1.14.3 дропы непривязанных кампаний клеймились: Twitch отвечал ELIGIBLE_FOR_ALL, но не выдавал
// (в инвентаре isClaimed: false), а расширение запоминало их забранными и писало в историю. Такие отметки
// и записи стираем, как только инвентарь показывает, что дроп не забран, а кампания не привязана.
export async function healClaims(auth, campaigns) {
  await forgetFalseClaims(auth, campaigns, await recentClaims(auth.userId));
}

async function forgetFalseClaims(auth, campaigns, done) {
  const wrong = [];
  for (const campaign of campaigns) {
    if (campaign.linked !== false) continue;
    for (const drop of campaign.drops) {
      if (drop.claimed || drop.badge || drop.kind === "reward" || !done.has(claimKey(drop))) continue;
      wrong.push({ drop, game: campaign.game.name });
    }
  }
  if (!wrong.length) return;
  const { claimedDrops = {}, grantedDrops = {} } = await chrome.storage.local.get(["claimedDrops", "grantedDrops"]);
  for (const { drop } of wrong) {
    delete claimedDrops[`${auth.userId}:${drop.id}`];
    delete claimedDrops[`${auth.userId}:${claimKey(drop)}`];
    delete grantedDrops[`${auth.userId}:${claimKey(drop)}`];
    done.delete(claimKey(drop));
  }
  await chrome.storage.local.set({ claimedDrops, grantedDrops });
  const names = new Set(wrong.map(({ drop, game }) => `${drop.benefits?.[0] || drop.name}|${game}`));
  await dropHistory((entry) => entry.kind === "drop" && entry.platform === "twitch" && entry.account === auth.login
    && names.has(`${entry.name}|${entry.game}`));
}

async function rememberClaim(userId, id) {
  const { claimedDrops = {} } = await chrome.storage.local.get("claimedDrops");
  const now = Date.now();
  const kept = Object.fromEntries(Object.entries(claimedDrops).filter(([, at]) => now - at < CLAIM_MEMORY));
  kept[`${userId}:${id}`] = now;
  await chrome.storage.local.set({ claimedDrops: kept });
}

// Стирает отметки шестичасовых отрезков группы и возвращает стёртые ключи (без userId).
// Не трогаем отметку сундука, заклейменного в этом же проходе: после своего клейма он в памяти обнулён
// (current = 0), и второй вызов claimReady принял бы это за сброс у Twitch — отметка пропала бы, а
// следующий проход, где Twitch ещё показывает CLAIMABLE, заклеймил бы и записал в историю второй раз.
// Защита по проходу, а не по времени: короткий сундук (норма в пару минут) иначе после своего клейма
// успевал набрать минуты до конца «окна защиты» и висел бы закрытым до конца шестичасового отрезка.
// ключ -> { pass, at }: pass — токен вызова/прохода, в котором сундук заклеймлен.
const ownMarks = new Map();
async function forgetSlices(userId, id, pass = claimPass) {
  const prefix = `${userId}:${id}@h`;
  const stored = await chrome.storage.local.get(["claimedDrops", "badgeDrops", "grantedDrops"]);
  const gone = new Set();
  const strip = (bag) => Object.fromEntries(Object.entries(bag || {}).filter(([key]) => {
    if (!key.startsWith(prefix) || ownMarks.get(key)?.pass === pass) return true;
    gone.add(key.slice(userId.length + 1));
    return false;
  }));
  const claimedDrops = strip(stored.claimedDrops);
  const badgeDrops = strip(stored.badgeDrops);
  // Отметка истории той же выдачи тоже уходит: следующая выдача в этом же отрезке — новая награда.
  const grantedDrops = strip(stored.grantedDrops);
  if (gone.size) await chrome.storage.local.set({ claimedDrops, badgeDrops, grantedDrops });
  return gone;
}

// Запись в историю о полученной награде — одна на выдачу. Ключ — claimKey (у повторяемого сундука своя
// запись на каждое окно). Нужна, потому что награду пишут несколько путей: наш клейм, значок, сундук и
// выдача самим Twitch (предмет Twitch вроде маски «Joy» приходит без клейма — инвентарь просто говорит isClaimed).
const GRANT_MEMORY = 60 * 24 * 60 * 60 * 1000;
async function recordGrant(auth, drop, game, image) {
  const key = `${auth.userId}:${claimKey(drop)}`;
  const { grantedDrops = {} } = await chrome.storage.local.get("grantedDrops");
  const now = Date.now();
  if (grantedDrops[key] && now - grantedDrops[key] < GRANT_MEMORY) return false;
  const kept = Object.fromEntries(Object.entries(grantedDrops).filter(([, at]) => now - at < GRANT_MEMORY));
  kept[key] = now;
  await chrome.storage.local.set({ grantedDrops: kept });
  await addHistory({
    kind: "drop", platform: "twitch", account: auth.login,
    name: drop.benefits?.[0] || drop.name, game: game || "", image: image || "",
  });
  return true;
}

// Дропы, которые были в прошлой очереди незабранными, а теперь Twitch отдаёт их полученными без нашего
// клейма (выдал сам, забрали на сайте): пишем в историю. previous — строки прошлой очереди этого аккаунта.
export async function noteAutoGrants(auth, previous, campaigns) {
  const waiting = new Map((previous || []).filter((row) => !row.claimed).map((row) => [String(row.id), row]));
  if (!waiting.size) return [];
  const got = [];
  for (const campaign of campaigns || []) {
    for (const drop of campaign.drops || []) {
      if (!drop.claimed || !waiting.has(String(drop.id))) continue;
      const row = waiting.get(String(drop.id));
      if (await recordGrant(auth, drop, campaign.game?.name || row.game, itemArt(drop.image) || row.image)) got.push(drop.id);
    }
  }
  return got;
}

async function rememberBadge(userId, id) {
  const { badgeDrops = {} } = await chrome.storage.local.get("badgeDrops");
  const now = Date.now();
  const kept = Object.fromEntries(Object.entries(badgeDrops).filter(([, at]) => now - at < BADGE_MEMORY));
  kept[`${userId}:${id}`] = now;
  await chrome.storage.local.set({ badgeDrops: kept });
}

// Номер прохода майнера: ответ «выбирай сам» помним только внутри одного прохода.
let claimPass = 0;
const choiceSeen = new Map();

// options.trustReset — можно ли считать «минуты ниже нормы» сбросом у Twitch и стирать отметки отрезков.
// Нельзя для сохранённой очереди (claimQueueExtras, готовые дропы других игр в соло): там лежит наш же
// обнулённый после клейма сундук, а не свежий ответ Twitch.
// options.pass — токен прохода для защиты своей отметки; по умолчанию проход основного майнера.
// Параллельные аккаунты (lib/side.js) передают свой: проход основного майнера может длиться дольше минуты.
export async function claimReady(auth, campaigns, lang, options = {}) {
  const trustReset = options.trustReset !== false;
  const pass = options.pass ?? claimPass;
  const claimed = [];
  const failed = [];
  // Сундуки, где Twitch предлагает выбрать награду, а автовыбор выключен: их покажет попап.
  const choice = [];
  // Сундук с несколькими вариантами открывает только включённый автовыбор (lib/client.js).
  const { autoRewardChoice } = await readSettings();
  const done = await recentClaims(auth.userId);
  await forgetFalseClaims(auth, campaigns, done);
  for (const campaign of campaigns) {
    for (const drop of campaign.drops) {
      // Повторяемая группа без окна: Twitch снова показывает минуты ниже нормы — прошлая выдача позади.
      // Её отметки по шестичасовым отрезкам стираем, иначе следующая настоящая выдача сочлась бы старой
      // и не попала бы в историю.
      if (trustReset && repeatable(drop) && !(Number(drop.windowEndsAt) > 0) && drop.required > 0 && (drop.current || 0) < drop.required
        && [...done].some((key) => key.startsWith(`${drop.id}@h`))) {
        const gone = await forgetSlices(String(auth.userId), drop.id, pass);
        for (const key of gone) done.delete(key);
      }
      if (!drop.claimed && done.has(claimKey(drop)) && markApplies(drop)) {
        drop.claimed = true;
        drop.current = Math.max(drop.current, drop.required);
      }
      const finished = drop.required > 0 && drop.current >= drop.required;
      if (drop.claimed || !finished) continue;
      // Непривязанный дроп Twitch «забирает» с ответом ELIGIBLE_FOR_ALL, но ничего не выдаёт.
      if (campaign.linked === false && !drop.badge && drop.kind !== "reward") continue;
      const label = `${drop.benefits[0] || drop.name} (${campaign.game.name})`;
      if (drop.kind === "reward" && !drop.badge) {
        // Сундук открывается отдельной мутацией и только когда Twitch сам перевёл группу в CLAIMABLE.
        if (drop.status !== "CLAIMABLE") continue;
        try {
          // За один проход claimReady зовут до трёх раз (очередь, первый и второй клейм): ответ «выбирай сам»
          // в пределах прохода не перезапрашиваем. Включённый автовыбор кэш обходит.
          const seenKey = `${auth.userId}:${drop.id}`;
          const fresh = !autoRewardChoice && choiceSeen.get(seenKey) === claimPass;
          const ok = fresh ? "choice" : await claimReward(auth, drop, { auto: autoRewardChoice });
          if (ok === "choice") choiceSeen.set(seenKey, claimPass);
          else choiceSeen.delete(seenKey);
          // "choice" — вариантов несколько, а автовыбор выключен: оставляем человеку и говорим ему об этом.
          if (ok === "choice") {
            choice.push({
              id: drop.id, campaignId: drop.campaignId || campaign.id,
              name: drop.benefits[0] || drop.name, game: campaign.game.name,
            });
            continue;
          }
          if (ok === "wait") continue;
          if (!ok) {
            failed.push(label);
            continue;
          }
          // Повторяемый сундук: считаем забранные дни, пока не кончится repeatableTimes.
          drop.grantCount = (drop.grantCount || 0) + 1;
          drop.claimed = drop.repeatableTimes > 0 && drop.grantCount >= drop.repeatableTimes;
          drop.status = drop.claimed ? "CLAIMED" : "IN_PROGRESS";
          drop.current = drop.claimed ? Math.max(drop.current, drop.required) : 0;
          await rememberClaim(auth.userId, claimKey(drop));
          ownMarks.set(`${auth.userId}:${claimKey(drop)}`, { pass, at: Date.now() });
          claimed.push(label);
          await recordGrant(auth, drop, campaign.game.name, itemArt(drop.image));
        } catch (error) {
          failed.push(`${label}: ${error?.message || tr({ lang }, "claimFail")}`);
        }
        continue;
      }
      // У значка чата нет dropInstanceID и нет кнопки «Забрать»: Twitch выдаёт его сам.
      // Поэтому не зовём claimDrop (он бы упал), а сразу отмечаем как полученный.
      // Так же поступает TwitchDropsMiner после issue #817 (badges are auto-redeemed).
      if (drop.badge) {
        drop.claimed = true;
        drop.current = Math.max(drop.current, drop.required);
        // Повторяемая группа без окна: ключ — шестичасовой отрезок. Если та же выдача была отмечена
        // в прошлом отрезке, это не новая награда: отметку продлеваем, но в историю второй раз не пишем.
        const already = repeatable(drop) && !(Number(drop.windowEndsAt) > 0)
          && done.has(`${drop.id}@h${Math.floor(Date.now() / REPEAT_BUCKET) - 1}`);
        await rememberBadge(auth.userId, claimKey(drop));
        if (already) continue;
        if (await recordGrant(auth, drop, campaign.game.name, itemArt(drop.image))) claimed.push(label);
        continue;
      }
      try {
        const ok = await claimDrop(auth, drop);
        if (!ok) {
          failed.push(label);
          continue;
        }
        drop.claimed = true;
        drop.current = Math.max(drop.current, drop.required);
        await rememberClaim(auth.userId, drop.id);
        // «already» — Twitch уже выдал сам (предмет Twitch) или забрали на сайте: в историю тоже, но один раз.
        if (await recordGrant(auth, drop, campaign.game.name, itemArt(drop.image)) && ok === "claimed") claimed.push(label);
      } catch (error) {
        failed.push(`${label}: ${error?.message || tr({ lang }, "claimFail")}`);
      }
    }
  }
  return { claimed, failed, choice };
}

export function watchingOf(drop, stream) {
  return {
    login: stream.login,
    channelId: stream.channelId,
    streamer: drop.channels.length > 0,
    name: drop.benefits[0] || drop.name,
    image: drop.image || "",
    campaignImage: drop.campaignImage || "",
    game: drop.game?.name || "",
    gameId: drop.game?.id || "",
    current: drop.current,
    required: drop.required,
    dropId: drop.id,
  };
}

let langChain = Promise.resolve();

// Тексты переводит попап при показе, здесь достаточно сохранить язык. Сохранения идут по очереди,
// чтобы при быстрых кликах последним записался последний выбранный язык.
export function setLanguage(lang) {
  const run = langChain.then(async () => {
    const state = await readState();
    return save({ ...state, lang: resolveLang(lang) });
  });
  langChain = run.catch(() => {});
  return run;
}

export async function setEnabled(enabled) {
  const state = await readState();
  const editSeq = (state.editSeq || 0) + 1;
  if (!enabled) {
    revision += 1;
    return save({
      ...state,
      editSeq,
      enabled: false,
      phase: "idle",
      message: tr(state, "turnedOff"),
      watching: null,
      log: pushLog(state, tr(state, "minerOff")),
    });
  }
  const next = await save({
    ...state,
    editSeq,
    enabled: true,
    phase: "idle",
    message: tr(state, "waitFirst"),
    log: pushLog(state, tr(state, "minerOn")),
  });
  revision += 1;
  // Проход идёт в фоне: попап обновится из storage, а очередь записей не ждёт сеть.
  tick("toggle");
  return next;
}

function channelLogin(channel) {
  return typeof channel === "string" ? channel : channel?.login || "";
}

function gameArt(url) {
  return /ttv-boxart|\/boxart\//i.test(String(url || ""));
}

function itemArt(url) {
  const value = String(url || "");
  if (!value.startsWith("https://") || gameArt(value) || /\/CAMPAIGN\//i.test(value)) return "";
  return value;
}

function campaignArt(url) {
  const value = String(url || "");
  if (!value.startsWith("https://") || gameArt(value) || /\/REWARD\//i.test(value)) return "";
  return value;
}

function tr(_state, key, vars) {
  return mark(key, vars);
}

function watchLine(state) {
  const item = state.watching;
  // Без канала оставляем статус фазы («каналы офлайн…»), иначе промежуточные сохранения тика его перетирают.
  if (!item) return state.message || tr(state, "watchingIdle");
  // Непрерывный фарм игры: дропа может не быть вовсе, тогда счётчика минут нет.
  if (item.solo) return soloLine(state, { game: item.game, login: item.login, kind: item.kind });
  const current = item.current || 0;
  const required = item.required || 0;
  const ratio = required ? Math.min(100, Math.round((current / required) * 100)) : 0;
  return tr(state, "watchLine", {
    game: item.game || "",
    name: item.name || "",
    login: item.login || tr(state, "channelWord"),
    current,
    required,
    ratio,
  });
}

function farmLogin(drop) {
  const channels = drop?.channels || [];
  const live = channels.find((channel) => channel?.online === true);
  if (live) return channelLogin(live);
  if (!channels.length) return "";
  const unknown = channels.find((channel) => typeof channel === "string" || channel?.online == null);
  return unknown ? channelLogin(unknown) : "";
}

function needsTime(drop) {
  return drop && !drop.claimed && drop.required > 0 && (drop.current || 0) < drop.required;
}

// Порядок для автоматического выбора следующего дропа: игры из приоритета, потом начатые, потом по проценту.
function byPriority(priority) {
  const first = new Set((priority || []).map(String));
  const tier = (drop) => (first.has(String(drop.gameId || "")) ? 0 : 1);
  return (left, right) => tier(left) - tier(right)
    || (right.current > 0) - (left.current > 0)
    || ((right.current || 0) / (right.required || 1)) - ((left.current || 0) / (left.required || 1));
}

export function onlineTarget(queue, avoidId, priority = []) {
  const ranked = (queue || []).filter((drop) => needsTime(drop) && (drop.channels || []).some((channel) => channel?.online === true));
  ranked.sort(byPriority(priority));
  const drop = ranked.find((item) => item.id !== avoidId);
  const live = drop && (drop.channels || []).find((channel) => channel?.online === true);
  if (!drop || !live) return null;
  return { drop, login: channelLogin(live) };
}

// pick: выбор человека (клик в очереди). Только он ставит preferDropId — метку, которая весит больше
// приоритета. Автоматический выбор (канал ушёл в офлайн, дроп забран) ставит лишь stickDropId,
// иначе случайный дроп с прогрессом навсегда перебивал игры из приоритета.
export function applyWatch(state, drop, login, pick = true) {
  if (pick) state.preferDropId = drop.id;
  state.stickDropId = drop.id;
  state.watching = {
    dropId: drop.id,
    name: drop.name,
    game: drop.game,
    gameId: drop.gameId || "",
    image: drop.image || "",
    campaignImage: drop.campaignImage || "",
    current: drop.current || 0,
    required: drop.required || 0,
    display: drop.current || 0,
    login,
    channelId: "",
    streamer: Boolean(drop.channels?.length),
  };
}

function retargetIfOffline(state) {
  const login = state.watching?.login || "";
  const key = login.toLowerCase();
  const current = (state.queue || []).find((drop) => drop.id === state.watching?.dropId);
  const allowed = !current || !(current.channels || []).length || (current.channels || []).some((channel) => (
    channelLogin(channel).toLowerCase() === key && channel?.online !== false
  ));
  if (!key || !allowed) {
    const picked = onlineTarget(state.queue, current?.id || "", state.whitelist);
    if (!picked) return "";
    applyWatch(state, picked.drop, picked.login, false);
    return tr(state, "badChannel", { login: login || tr(state, "channelWord"), next: picked.login });
  }
  const offline = (state.queue || []).some((drop) => (drop.channels || []).some((channel) => (
    channelLogin(channel).toLowerCase() === key && channel?.online === false
  )));
  if (!offline) return "";
  const same = (current?.channels || []).find((channel) => (
    channel?.online === true && channelLogin(channel).toLowerCase() !== key
  ));
  if (same) {
    state.watching = { ...state.watching, login: channelLogin(same) };
    return tr(state, "wentOffline", { login, next: channelLogin(same) });
  }
  const open = (state.queue || [])
    .filter((drop) => !drop.claimed && (drop.channels || []).some((channel) => channel?.online === true))
    .sort(byPriority(state.whitelist));
  const drop = open.find((item) => item.id !== current?.id) || open[0];
  const live = drop && (drop.channels || []).find((channel) => (
    channel?.online === true && channelLogin(channel).toLowerCase() !== key
  ));
  if (!drop || !live) return "";
  state.stickDropId = drop.id;
  state.watching = {
    ...(state.watching || {}),
    dropId: drop.id,
    name: drop.name,
    game: drop.game,
    gameId: drop.gameId || "",
    image: drop.image || "",
    campaignImage: drop.campaignImage || "",
    current: drop.current || 0,
    required: drop.required || 0,
    display: drop.current || 0,
    login: channelLogin(live),
    streamer: true,
  };
  return tr(state, "wentOffline", { login, next: channelLogin(live) });
}

export async function watchDrop(dropId) {
  const state = await readState();
  const drop = (state.queue || []).find((item) => item.id === dropId);
  // Соло-режим игнорирует другие игры: клик по такому дропу не должен пропадать молча.
  const settings = await readSettings();
  const solo = soloGame(settings, "twitch");
  if (solo && drop && !isSolo(settings, "twitch", { id: drop.gameId, name: drop.game })) {
    const game = state.soloGameName || solo;
    return save({ ...state, message: tr(state, "soloIgnored", { game }) });
  }
  const channels = drop?.channels || [];
  if (channels.length && !channels.some((channel) => channel?.online === true)) return state;
  let target = drop;
  const finished = drop && drop.required > 0 && (drop.current || 0) >= drop.required;
  let login = drop && !finished ? farmLogin(drop) : "";
  let note = drop ? tr(state, "farming", { name: drop.name }) : tr(state, "switching");
  if (drop && ((drop.channels || []).length && !login || finished)) {
    const picked = onlineTarget(state.queue, drop.id, state.whitelist);
    const offlineName = channelLogin((drop.channels || []).find((channel) => channel?.online === false) || drop.channels[0]);
    if (picked) {
      target = picked.drop;
      login = picked.login;
      note = tr(state, "offlineWatch", { name: offlineName, next: login });
    }
  } else if (drop && !(drop.channels || []).length) {
    const previous = state.watching?.login || "";
    const previousOffline = (state.queue || []).some((item) => (item.channels || []).some((channel) => (
      channelLogin(channel).toLowerCase() === previous.toLowerCase() && channel?.online === false
    )));
    login = previous && !previousOffline ? previous : "";
  }
  const next = await save({
    ...state,
    editSeq: (state.editSeq || 0) + 1,
    preferDropId: target?.id || dropId,
    stickDropId: target?.id || dropId,
    lastPing: login && login !== state.watching?.login ? { at: 0, ok: false, status: 0 } : state.lastPing,
    watching: target ? {
      dropId: target.id,
      name: target.name,
      game: target.game,
      gameId: target.gameId || "",
      image: target.image || "",
      campaignImage: target.campaignImage || "",
      current: target.current || 0,
      required: target.required || 0,
      login,
      channelId: "",
      streamer: Boolean(target.channels?.length),
      display: target.current || 0,
    } : state.watching,
    log: pushLog(state, note),
  });
  revision += 1;
  tick("prefer");
  return next;
}

// Смена аккаунта: всё, что относилось к прежнему (очередь, канал, integrity), сбрасывается.
export async function resetForAccount(whitelist) {
  const state = await readState();
  onlineCache.clear();
  streamShare.clear();
  generalMiss.clear();
  dropsCache.clear();
  bench = {};
  await resetSession();
  await save({
    ...defaultState(),
    enabled: state.enabled,
    lang: state.lang,
    log: state.log,
    // Соло-настройка одна на все аккаунты: помним игру, чтобы после возврата не показывать сырой id.
    soloGameId: state.soloGameId || "",
    soloGameName: state.soloGameName || "",
    soloGameSlug: state.soloGameSlug || "",
    editSeq: (state.editSeq || 0) + 1,
    whitelist: (whitelist || []).map(String),
    picks: rememberPicks(state.picks, state.games, (state.whitelist || []).map(String)),
    message: tr(state, "waitFirst"),
  });
  revision += 1;
  tick("account");
}

export function settingsChanged() {
  revision += 1;
  return tick("settings");
}

// Названия и картинки выбранных игр. Список игр строится из кампаний, которые Twitch отдаёт сейчас:
// когда у игры кампании кончаются, она из него пропадает, а выбор остаётся. Чтобы игра не исчезала
// из попапа (и было видно, что она ждёт новую кампанию), помним, как она называлась.
// ---- Каталог кампаний для аккаунтов, фармящих параллельно (lib/side.js) ----
// Список кампаний и их дропы Twitch отдаёт только с integrity-токеном, а он есть лишь у аккаунта
// браузера. Но сами кампании от аккаунта не зависят, поэтому основной майнер делится тем, что прочитал:
// остальные аккаунты берут отсюда состав кампаний, а свой прогресс читают из инвентаря (ему integrity не нужен).
const EXTRA_TTL = 5 * 60 * 1000;
let catalog = { at: 0, campaigns: [] };
let sideWanted = { on: false, games: new Set() };
let extra = { at: 0, key: "", campaigns: [] };

// Игры, выбранные у остальных аккаунтов: их кампании тоже попадают в каталог.
export function wantSideGames(ids, on) {
  sideWanted = { on: Boolean(on), games: new Set((ids || []).map(String)) };
  if (!on) {
    catalog = { at: 0, campaigns: [] };
    extra = { at: 0, key: "", campaigns: [] };
    catalogSaved = { at: 0, key: "" };
    Promise.resolve().then(() => chrome.storage.local.remove(CATALOG_KEY)).catch(() => {});
  }
}

export function readCatalog() {
  return catalog;
}

// Каталог переживает перезапуск фонового скрипта: кампании общие для всех аккаунтов и меняются редко,
// а без каталога параллельные аккаунты стояли бы, пока основной майнер не прочитает его заново
// (а без integrity-токена — например, в фоне без окон — он не прочитает долго).
const CATALOG_KEY = "sideCatalog";
// Пишем, когда сменился состав кампаний, и не реже раза в 30 минут — чтобы отметка времени не устаревала.
const CATALOG_SAVE_GAP = 30 * 60 * 1000;
let catalogSaved = { at: 0, key: "" };

export async function loadCatalog() {
  if (catalog.at) return catalog;
  const stored = (await chrome.storage.local.get(CATALOG_KEY))[CATALOG_KEY];
  if (stored?.at && Array.isArray(stored.campaigns) && !catalog.at) {
    catalog = { at: stored.at, campaigns: stored.campaigns };
    catalogSaved = { at: stored.at, key: catalogKey(stored.campaigns) };
  }
  return catalog;
}

function catalogKey(campaigns) {
  return (campaigns || []).map((campaign) => `${campaign.id}:${(campaign.drops || []).map((drop) => drop.id).join(",")}:${(campaign.channels || []).length}`).join("|");
}

// Кампании без integrity: сохранённый каталог (любой давности: закончившиеся отсеиваются по датам, а при
// первом удачном проходе каталог перезапишется) плюс начатые этим аккаунтом из инвентаря.
// Прогресс в каталоге сброшен — свой подставит applyInventory. Reward-дропы с неизвестным прогрессом
// вслепую не фармим.
async function offlineCampaigns(auth) {
  const now = Date.now();
  const saved = await loadCatalog();
  const out = saved.at
    ? structuredClone(saved.campaigns)
      .filter((campaign) => !campaign.endsAt || campaign.endsAt > now)
      .map((campaign) => ({ ...campaign, drops: campaign.drops.filter((drop) => !drop.unknown) }))
      .filter((campaign) => campaign.drops.length)
    : [];
  const known = new Set(out.map((campaign) => campaign.id));
  const own = await inventoryCampaigns(auth, now).catch(() => []);
  for (const campaign of own) if (!known.has(campaign.id)) out.push(campaign);
  return out;
}

async function saveCatalog() {
  const key = catalogKey(catalog.campaigns);
  if (key === catalogSaved.key && catalog.at - catalogSaved.at < CATALOG_SAVE_GAP) return;
  catalogSaved = { at: catalog.at, key };
  await chrome.storage.local.set({ [CATALOG_KEY]: catalog }).catch(() => {});
}

// Для тестов: подставить каталог, который основной майнер отдаёт параллельным аккаунтам.
export function seedCatalog(campaigns, at = Date.now()) {
  catalog = { at, campaigns: structuredClone(campaigns || []) };
}

async function refreshCatalog(auth, summaries, campaigns, chosen, shouldStop) {
  if (!sideWanted.on) return;
  const taken = new Set(chosen.map((campaign) => campaign.id));
  const more = summaries.filter((campaign) => sideWanted.games.has(String(campaign.game.id)) && !taken.has(campaign.id));
  const key = more.map((campaign) => campaign.id).join(",");
  if (!more.length) extra = { at: 0, key: "", campaigns: [] };
  else if (key !== extra.key || Date.now() - extra.at > EXTRA_TTL) {
    try {
      extra = { at: Date.now(), key, campaigns: await hydrateCampaigns(auth, more, shouldStop) };
    } catch {
      // Останется прежний состав, обновим на следующем проходе.
    }
  }
  // Прогресс и клеймы здесь чужие (активного аккаунта): каждый аккаунт подставит свои.
  const wipe = (campaign) => ({
    ...campaign,
    drops: campaign.drops.map((drop) => (drop.kind === "reward"
      // У сундуков и значков reward-кампаний чужие и статус, и счётчик выдач, и окно: без сброса
      // параллельный аккаунт пытался бы забрать то, что набрал активный. Свои значения подставит
      // applyRewardProgress; если Twitch их не отдал, строка честно помечена как неизвестная.
      ? { ...drop, current: 0, claimed: false, claimId: "", badge: false, status: "", grantCount: 0, startsAt: 0, windowEndsAt: 0, unknown: true }
      : { ...drop, current: 0, claimed: false, claimId: "" })),
  });
  catalog = { at: Date.now(), campaigns: structuredClone([...campaigns, ...extra.campaigns]).map(wipe) };
  await saveCatalog();
}

// Id игр из кампаний Twitch, чьи названия пользователь добавил вручную и которые ещё не выбраны.
export function wishedGames(names, summaries, whitelist) {
  const wanted = new Set((names || []).map((name) => String(name).trim().toLowerCase()).filter(Boolean));
  const have = new Set((whitelist || []).map(String));
  const found = new Set();
  for (const campaign of summaries || []) {
    const id = String(campaign.game?.id || "");
    if (id && !have.has(id) && wanted.has(String(campaign.game?.name || "").trim().toLowerCase())) found.add(id);
  }
  return [...found];
}

// Названия из списка ожидающих, которые ещё не превратились в выбранную игру.
export function unmetWishes(names, games, whitelist) {
  const have = new Set((whitelist || []).map(String));
  const met = new Set();
  for (const item of games || []) {
    const game = item.game || item;
    if (have.has(String(game?.id || ""))) met.add(String(game?.name || "").trim().toLowerCase());
  }
  return (names || []).filter((name) => !met.has(String(name).trim().toLowerCase()));
}

export function rememberPicks(previous, games, whitelist) {
  // Старые записи не выбрасываем: у другого аккаунта свой выбор, а после сброса состояния
  // (смена аккаунта, выход из Twitch) список игр пуст и взять название больше неоткуда.
  const picks = { ...(previous || {}) };
  for (const id of whitelist) {
    const game = (games || []).find((item) => String(item.id) === String(id));
    if (game?.name) picks[id] = { name: game.name, image: game.image || "", slug: game.slug || "" };
  }
  const ids = Object.keys(picks);
  for (const id of ids.slice(0, Math.max(0, ids.length - 300))) delete picks[id];
  return picks;
}

export async function setWhitelist(ids) {
  const state = await readState();
  const whitelist = [...new Set((ids || []).map((id) => String(id)).filter(Boolean))];
  const names = new Set((state.games || []).filter((game) => whitelist.includes(game.id)).map((game) => game.name));
  const auto = (await readSettings()).autoAll;
  const queue = auto ? state.queue || [] : (state.queue || []).filter((drop) => names.has(drop.game));
  const watchingKept = state.watching && (auto || names.has(state.watching.game));
  const next = await save({
    ...state,
    editSeq: (state.editSeq || 0) + 1,
    whitelist,
    picks: rememberPicks(state.picks, state.games, whitelist),
    games: (state.games || []).map((game) => ({ ...game, selected: whitelist.includes(game.id) })),
    queue,
    watching: watchingKept ? state.watching : null,
    stickDropId: watchingKept ? state.stickDropId : "",
    preferDropId: watchingKept ? state.preferDropId : "",
    // Пока список игр не загрузился, имён нет, но выбор не пустой: «список пуст» тут было бы враньём.
    log: names.size || whitelist.length
      ? pushLog(state, tr(state, "gamesList", { names: names.size ? [...names].join(", ") : String(whitelist.length) }))
      : pushLog(state, tr(state, "gamesEmpty")),
  });
  revision += 1;
  tick("whitelist");
  return next;
}

async function pagePictures() {
  try {
    const tabs = await chrome.tabs.query({ url: ["https://www.twitch.tv/*", "https://twitch.tv/*"] });
    const tab = tabs.find((item) => /\/drops/.test(item.url || "")) || tabs[0];
    if (!tab?.id) return [];
    // Зависшая вкладка не отвечает на executeScript: без срока весь проход ждал бы её вечно.
    const [injected] = await Promise.race([chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => [...document.images].flatMap((img) => {
        const src = img.currentSrc || img.src || "";
        if (!/quests-assets|drop-assets/i.test(src) || /boxart/i.test(src)) return [];
        let text = img.alt || "";
        let node = img.parentElement;
        for (let depth = 0; depth < 6 && node; depth += 1) {
          const chunk = (node.innerText || "").replace(/\s+/g, " ").trim();
          if (chunk.length > text.length && chunk.length < 220) text = `${img.alt || ""} ${chunk}`.trim();
          node = node.parentElement;
        }
        return [{ src, alt: img.alt || "", text: text.slice(0, 220) }];
      }).slice(0, 120),
    }), new Promise((_, reject) => setTimeout(() => reject(new Error("tab timeout")), 4000))]);
    return injected?.result || [];
  } catch {
    return [];
  }
}

function pictureTitle(picture) {
  const match = String(picture?.alt || "").match(/для\s+(.+)$/i);
  return match ? match[1].trim().toLowerCase() : "";
}

function applyPictures(queue, pictures) {
  const items = pictures || [];
  return (queue || []).map((drop) => {
    const name = (drop.name || "").toLowerCase();
    const campaignName = (drop.campaignName || "").toLowerCase();
    const reward = items.find((picture) => {
      if (!/\/REWARD\/|drop-assets/i.test(picture.src) || /\/CAMPAIGN\/|boxart/i.test(picture.src)) return false;
      const titled = pictureTitle(picture);
      if (titled && titled === name) return true;
      const text = `${picture.alt || ""} ${picture.text || ""}`.toLowerCase();
      return name.length > 3 && text.includes(name) && text.length < 200;
    });
    const camp = items.find((picture) => {
      if (!/\/CAMPAIGN\//i.test(picture.src)) return false;
      const text = `${picture.alt || ""} ${picture.text || ""}`.toLowerCase();
      return campaignName && text.includes(campaignName);
    });
    return {
      ...drop,
      image: itemArt(reward?.src) || itemArt(drop.image),
      campaignImage: campaignArt(camp?.src) || campaignArt(drop.campaignImage),
    };
  });
}

// Значки и сундуки не клеймятся через claimDrop: их обрабатывает claimReady. В обычном
// проходе он раньше не вызывался, поэтому значок на 100% висел в очереди до перезапуска.
export async function claimQueueExtras(auth, queue, lang) {
  const rows = (queue || []).filter((row) => !row.claimed && (row.badge || row.kind === "reward"));
  if (!rows.length) return { claimed: [], failed: [], choice: [], changed: false };
  const campaigns = rows.map(queueRowAsCampaign);
  // Строки сохранённой очереди — не свежий ответ Twitch: сбросом их минуты не считаем.
  const result = await claimReady(auth, campaigns, lang, { trustReset: false });
  let changed = false;
  for (let index = 0; index < rows.length; index += 1) {
    const drop = campaigns[index].drops[0];
    if (!drop.claimed) continue;
    rows[index].claimed = true;
    rows[index].current = Math.max(rows[index].current || 0, rows[index].required || 0);
    rows[index].status = drop.status || rows[index].status;
    rows[index].image = drop.image || rows[index].image;
    changed = true;
  }
  // changed нужен, когда отметка уже была: claimReady молча ставит drop.claimed, не добавляя
  // название в claimed, и без этого проход не сохранил бы строку очереди.
  return { ...result, changed };
}

async function claimQueue(auth, state) {
  const claimed = [];
  const failed = [];
  let attempts = 0;
  let movedFrom = "";
  const done = await recentClaims(auth.userId);
  for (const drop of state.queue || []) {
    if (!drop.claimed && done.has(claimKey(drop)) && markApplies(drop)) {
      drop.claimed = true;
      drop.current = Math.max(drop.current || 0, drop.required || 0);
    }
    if (attempts >= 3) break;
    if (drop.claimed) continue;
    // Reward-сундуки и значки забирает claimReady: у них нет dropInstanceID, которым клеймит claimDrop.
    if (drop.kind === "reward" || drop.badge) continue;
    // Непривязанный: Twitch ответит «ок», но не выдаст. Забрать можно только после привязки.
    if (drop.linked === false) continue;
    const ready = drop.required > 0 && drop.current >= drop.required;
    if (!ready) continue;
    const label = `${drop.name}${drop.game ? ` (${drop.game})` : ""}`;
    attempts += 1;
    const watched = state.watching?.dropId ? state.watching.dropId === drop.id : state.watching?.name === drop.name;
    let ok = false;
    try {
      ok = await claimDrop(auth, drop);
      if (!ok) failed.push(label);
    } catch (error) {
      failed.push(`${label}: ${error?.message || tr(state, "claimFail")}`);
    }
    if (ok) {
      drop.claimed = true;
      drop.current = Math.max(drop.current || 0, drop.required || 0);
      await rememberClaim(auth.userId, drop.id);
      if (await recordGrant(auth, drop, drop.game || "", drop.image || "") && ok === "claimed") claimed.push(label);
    }
    if (watched) {
      state.watching = null;
      state.preferDropId = "";
      state.stickDropId = "";
      if (!ok) movedFrom = drop.name;
    }
  }
  return { claimed, failed, movedFrom };
}

function fillWatching(state) {
  if (state.watching?.login) return;
  const open = (state.queue || []).filter((drop) => needsTime(drop));
  open.sort(byPriority(state.whitelist));
  for (const drop of open) {
    const live = (drop.channels || []).find((channel) => channel?.online === true);
    if (!live) continue;
    // Автовыбор: без preferDropId, иначе он перебил бы приоритет на следующем полном проходе.
    state.stickDropId = drop.id;
    state.watching = {
      dropId: drop.id,
      name: drop.name,
      game: drop.game,
      gameId: drop.gameId || "",
      image: drop.image || "",
      campaignImage: drop.campaignImage || "",
      current: drop.current || 0,
      required: drop.required || 0,
      display: drop.current || 0,
      login: channelLogin(live),
      streamer: true,
    };
    return;
  }
}

async function syncTwitchProgress(auth, state) {
  const rows = await readInventory(auth);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byName = new Map();
  // По названию ищем только как запасной вариант и только если оно одно: у кампании бывает
  // несколько дропов с одинаковым названием (30, 60, 120 минут), их нельзя путать между собой.
  const twice = new Set();
  for (const row of rows) {
    for (const key of [row.name, row.benefit]) {
      const name = (key || "").toLowerCase();
      if (!name) continue;
      if (byName.has(name) && byName.get(name) !== row) twice.add(name);
      byName.set(name, row);
    }
  }
  for (const name of twice) byName.delete(name);
  state.queue = (state.queue || []).map((drop) => {
    const live = byId.get(drop.id) || byName.get((drop.name || "").toLowerCase());
    if (!live) return drop;
    return {
      ...drop,
      current: live.claimed ? Math.max(live.current, live.required || drop.required || 0) : live.current,
      required: live.required || drop.required,
      claimed: Boolean(live.claimed || drop.claimed),
      claimId: live.claimId || drop.claimId || "",
      // Очередь после смены аккаунта собрана по чужой привязке: подставляем привязку этого аккаунта,
      // иначе claimQueue «забирал» непривязанное (Twitch отвечает «ок», но не выдаёт).
      linked: live.linked ?? drop.linked,
      campaignId: live.campaignId || drop.campaignId || "",
      campaignName: live.campaignName || drop.campaignName || "",
      image: itemArt(live.image) || itemArt(drop.image),
      campaignImage: campaignArt(live.campaignImage) || campaignArt(drop.campaignImage),
    };
  });
  if (state.watching) {
    const named = (state.queue || []).filter((drop) => drop.name === state.watching.name);
    const live = (state.queue || []).find((drop) => drop.id === state.watching.dropId)
      || (named.length === 1 ? named[0] : null);
    if (live) {
      state.watching = {
        ...state.watching,
        current: live.current,
        display: live.current,
        required: live.required || state.watching.required,
        image: live.image || "",
        campaignImage: live.campaignImage || "",
      };
    }
  }
  state.message = watchLine(state);
}

async function persist(draft) {
  const fresh = await readState();
  if ((fresh.editSeq || 0) > (draft.editSeq || 0)) return fresh;
  if (!fresh.enabled && draft.enabled !== false) return fresh;
  const whitelist = (fresh.whitelist || []).map(String);
  const settings = await readSettingsFor("twitch");
  // Непрерывный фарм одной игры: выбор из списка игр и чёрный список при нём не действуют.
  const soloOn = Boolean(soloGame(settings, "twitch"));
  const names = new Set();
  for (const game of [...(fresh.games || []), ...(draft.games || [])]) {
    if (whitelist.includes(String(game.id))) names.add(game.name);
  }
  let queue = draft.queue || [];
  if (soloOn) {
    // Кроме игры соло в очереди остаются незабранные дропы других игр: их ещё нужно забрать,
    // а соло-проход обновляет их прогресс и берёт готовые из этой же очереди.
    queue = queue.filter((drop) => isSolo(settings, "twitch", { id: drop.gameId, name: drop.game }) || !drop.claimed);
  } else if (settings.autoAll) {
    queue = queue.filter((drop) => !isBlocked(settings, drop.game));
  } else if (!whitelist.length) queue = [];
  else if (names.size) queue = queue.filter((drop) => names.has(drop.game));
  // Выбор пользователя посреди тика уже отсекает editSeq выше, поэтому здесь верим черновику.
  const prefer = draft.preferDropId ?? "";
  let watching = draft.watching ?? null;
  if (soloOn) {
    // Соло-эфир не привязан к выбранным играм, поэтому его не сбрасываем.
    if (watching && !watching.solo && !isSolo(settings, "twitch", { id: watching.gameId, name: watching.game })) watching = null;
  } else if (settings.autoAll) {
    if (watching && isBlocked(settings, watching.game)) watching = null;
  } else if (watching && names.size && !names.has(watching.game)) watching = null;
  // Раньше в сообщении оставалась строка про дроп, который уже убрали из очереди.
  let message = draft.message;
  let phase = draft.phase;
  if (!watching && (draft.watching || phase === "watching")) {
    if (!soloOn && !settings.autoAll && !whitelist.length) {
      phase = "pick-game";
      message = tr(draft, "pickGames");
    } else {
      message = "";
      if (phase === "watching") phase = "idle";
    }
  }
  const games = (draft.games?.length ? draft.games : fresh.games || []).map((game) => ({
    ...game,
    selected: whitelist.includes(String(game.id)),
  }));
  // Долгий проход не должен затирать свежую отметку пинга, сделанного параллельно по будильнику.
  const lastPing = (fresh.lastPing?.at || 0) > (draft.lastPing?.at || 0) ? fresh.lastPing : draft.lastPing;
  return save({
    ...draft,
    lastPing,
    message,
    phase,
    enabled: fresh.enabled,
    lang: fresh.lang ?? draft.lang,
    editSeq: fresh.editSeq || 0,
    whitelist,
    preferDropId: prefer,
    games,
    queue,
    watching,
  });
}

export async function tick(reason = "alarm") {
  if (ticking && Date.now() - tickStarted < TICK_STALE) return readState();
  const mine = ++tickNumber;
  ticking = true;
  tickStarted = Date.now();
  activeSeen = revision;
  const seen = activeSeen;
  try {
    return await runTick(reason);
  } catch (error) {
    if (activeSeen !== revision) return readState();
    const state = await readState();
    const message = error?.message || String(error);
    const needsLogin = /HTTP 401|unauthorized|invalid token/i.test(message);
    if (!needsLogin && state.watching) {
      return save({
        ...state,
        phase: "watching",
        message: watchLine(state),
        log: pushLog(state, /integrity|не ответил|Failed to fetch/i.test(message)
          ? tr(state, "catalogStale")
          : message.slice(0, 140)),
      });
    }
    return save({
      ...state,
      phase: needsLogin ? "need-login" : "error",
      message: needsLogin
        ? tr(state, "sessionExpired")
        : message,
      user: needsLogin ? null : state.user,
      watching: needsLogin ? null : state.watching,
      log: pushLog(state, message),
    });
  } finally {
    if (tickNumber === mine) ticking = false;
    if (revision !== seen) tick("follow");
  }
}

// Минута просмотра: раз в минуту по будильнику, отдельно от полного прохода.
// Полный проход в авторежиме бывает дольше минуты, и пинг в его конце уходил раз в две минуты,
// то есть дроп набирался вдвое медленнее.
async function pingWatching(auth, state) {
  if (!state.watching?.login || Date.now() - (state.lastPing?.at || 0) <= 50000) return false;
  try {
    const stream = await getStream(auth, state.watching.login);
    if (!stream) return false;
    const spadeUrl = state.spade?.login?.toLowerCase() === stream.login.toLowerCase()
      ? state.spade.url
      : await discoverSpadeUrl(stream.login);
    const ping = await sendMinuteWatched(auth, stream, spadeUrl);
    if (!ping.ok) return false;
    try {
      const progress = await currentDrop(auth, stream.channelId);
      if (progress?.dropId) {
        state.queue = (state.queue || []).map((item) => (
          item.id === progress.dropId ? { ...item, current: progress.current } : item
        ));
        if (state.watching?.dropId === progress.dropId) {
          const tracked = (state.queue || []).find((item) => item.id === progress.dropId);
          state.watching = {
            ...state.watching,
            current: progress.current,
            display: progress.current,
            required: tracked?.required || state.watching.required,
          };
        }
      }
    } catch {
      // Минуты остаются теми, что Twitch уже отдал в инвентаре.
    }
    state.message = watchLine(state);
    state.lastPing = { at: Date.now(), ok: true, status: ping.status, via: ping.via };
    state.spade = { login: stream.login, url: spadeUrl };
    state.log = pushLog(state, tr(state, "pingLog", { login: stream.login, status: ping.status }));
    await persist({ ...state, phase: "watching" });
    return true;
  } catch {
    // Полный проход выберет живой канал.
    return false;
  }
}

// Между минутными пингами: ещё один заход на плейлист, чтобы просмотр был непрерывным
// (TDM шлёт раз в ~20 секунд, будильник расширения срабатывает раз в 30).
export async function watchNow() {
  try {
    const state = await readState();
    if (!state.enabled || !state.watching?.login) return false;
    const auth = await readAuth();
    if (!auth) return false;
    const stream = await getStream(auth, state.watching.login);
    return stream ? await sendWatch(auth, stream) : false;
  } catch {
    return false;
  }
}

let pinging = false;
export async function pingNow() {
  if (pinging) return;
  pinging = true;
  try {
    const state = await readState();
    if (!state.enabled || !state.watching?.login) return;
    if (Date.now() - (state.lastPing?.at || 0) <= 50000) return;
    const auth = await readAuth();
    if (auth) await pingWatching(auth, state);
  } catch {
    // Следующий будильник попробует снова.
  } finally {
    pinging = false;
  }
}

// Сохранённая строка могла быть собрана старым кодом и не знать, что значок/пул выдаётся Twitch сам.
// Reward-группа, которую Twitch не перевёл в CLAIMABLE, хотя минут набрано на одну больше нормы,
// клеймить нечем: считаем её выданной, как значок.
function stuckRewardRow(row) {
  return row.kind === "reward" && row.status !== "CLAIMABLE" && row.status !== "CLAIMED"
    && row.required > 0 && (row.current || 0) >= row.required + 1;
}

// Сундуки, ждущие выбора награды: без повторов по id группы.
function mergeChoice(...lists) {
  const out = new Map();
  for (const row of lists.flat()) if (row?.id && !out.has(row.id)) out.set(row.id, row);
  return [...out.values()];
}

// В журнал — один раз, когда сундук впервые попросил выбора, а не каждую минуту.
function noteChoice(state, log, choice) {
  const before = new Set((state.rewardChoice || []).map((row) => row.id));
  const fresh = (choice || []).filter((row) => !before.has(row.id));
  if (!fresh.length) return log;
  return pushLog({ log }, tr(state, "rewardChoiceLog", { names: fresh.map((row) => `${row.name} (${row.game})`).join(", ") }));
}

// Строка очереди попапа обратно в кампанию с одним дропом, чтобы claimReady забрал её как обычно.
// kind, badge и status нужны: сундук reward и значок чата забираются не через claimDrop,
// и без этих полей claimReady пытался бы клеймить их как обычный дроп и каждую минуту падал.
export function queueRowAsCampaign(row) {
  const game = { id: row.gameId || "", name: row.game || "" };
  return {
    id: row.campaignId || row.id,
    name: row.campaignName || row.game || "",
    game,
    drops: [{
      id: row.id, name: row.name, benefits: [row.name], claimId: row.claimId || "",
      required: row.required, current: row.current, claimed: false,
      campaignId: row.campaignId || row.id, game,
      kind: row.kind || "drop", badge: Boolean(row.badge) || stuckRewardRow(row), status: row.status || "",
      image: row.image || "", campaignImage: row.campaignImage || "",
      grantCount: row.grantCount || 0, repeatableTimes: row.repeatableTimes || 1,
      windowEndsAt: row.windowEndsAt || 0,
    }],
  };
}
// Кампании игры, которую фармим непрерывно. Пусто — режим выключен.
export function soloCampaigns(summaries, solo) {
  const key = String(solo || "").toLowerCase();
  if (!key) return [];
  // linked || selfLink: у значковой кампании со ссылкой на twitch.tv привязка видна только в деталях.
  // Категорий у reward-кампании бывает несколько: годится любая.
  return (summaries || []).filter((campaign) => (campaign.linked || campaign.selfLink)
    && [campaign.game, ...(campaign.games || [])].some((game) => String(game?.id || "").toLowerCase() === key));
}

// Непрерывный фарм одной игры Twitch: сначала дропы этой игры, без них — любой её эфир.
// Всё остальное (другие игры, чёрный список, ручной выбор) в этом режиме не рассматривается.
async function runSolo(auth, state, settings) {
  const solo = soloGame(settings, "twitch");
  const summaries = await listCampaigns(auth).catch(() => []);
  const sameSolo = String(state.soloGameId || "") === String(solo);
  const known = (state.games || []).find((game) => String(game.id) === String(solo))
    || (state.picks || {})[String(solo)] || {};
  // Имя и slug помним сами: когда кампании игры кончаются, в summaries её уже нет, а без slug
  // каталог игры не запросить и «без остановки» молча останавливалось бы.
  // У reward-кампании категорий бывает несколько: соло-игра может быть не первой из них.
  const game = summaries.flatMap((campaign) => [campaign.game, ...(campaign.games || [])])
    .find((item) => item && String(item.id) === String(solo))
    || {
      id: String(solo),
      name: (sameSolo && state.soloGameName) || known.name || String(solo),
      slug: (sameSolo && state.soloGameSlug) || known.slug || "",
    };
  // Привязка нужна только дропам: без неё смотрим просто эфир игры.
  const chosen = soloCampaigns(summaries, solo);
  // Кампании со ссылкой на сам twitch.tv привязку узнают только по деталям (значок чата): отсеиваем после них.
  const hydrated = chosen.length ? await hydrateCampaigns(auth, chosen, () => false).catch(() => []) : [];
  const campaigns = hydrated.filter((campaign) => campaign.linked);
  let log = state.log || [];
  const now = Date.now();
  let rewardChoice = [];
  if (campaigns.length) {
    await applyInventory(auth, campaigns).catch(() => {});
    await noteAutoGrants(auth, state.queue, campaigns).catch(() => []);
    const claimed = await claimReady(auth, campaigns, state.lang).catch(() => ({ claimed: [], failed: [], choice: [] }));
    if (claimed.claimed.length) log = pushLog({ log }, tr(state, "claimed", { names: claimed.claimed.join(", ") }));
    rewardChoice = mergeChoice(rewardChoice, claimed.choice || []);
  }
  // Дропы других игр в соло не смотрятся, но их клейм видео не требует: обновляем их прогресс
  // одним запросом инвентаря, чтобы дозревший дроп не истёк незабранным.
  const outside = (state.queue || []).filter((row) => !row.claimed
    && !isSolo(settings, "twitch", { id: row.gameId, name: row.game }));
  if (outside.length) {
    const live = await readInventory(auth).catch(() => []);
    const byId = new Map(live.map((row) => [row.id, row]));
    for (const row of outside) {
      const hit = byId.get(row.id);
      if (!hit) continue;
      row.current = Math.max(row.current || 0, hit.current || 0);
      // Выдан без нашего клейма (Twitch сам, или забрали на сайте) — в историю.
      if (!row.claimed && hit.claimed) await recordGrant(auth, row, row.game, row.image).catch(() => false);
      row.claimed = row.claimed || Boolean(hit.claimed);
    }
  }
  // Готовые дропы других игр: соло их не смотрит, но клейм видео не требует — забираем по прежней очереди,
  // иначе дроп висит до выключения соло и может истечь вместе с кампанией.
  const soloDrops = new Set(campaigns.flatMap((campaign) => campaign.drops.map((drop) => drop.id)));
  // Только кампании, которые Twitch всё ещё показывает: у завершившейся клейм не пройдёт,
  // и такая строка висела бы «готовой» и дёргалась каждую минуту.
  const aliveCampaigns = new Set(summaries
    .filter((campaign) => !campaign.endsAt || campaign.endsAt > now)
    .map((campaign) => campaign.id));
  const readyElsewhere = (state.queue || []).filter((row) => !row.claimed && row.required > 0
    && (row.current || 0) >= row.required && !soloDrops.has(row.id) && aliveCampaigns.has(row.campaignId));
  if (readyElsewhere.length) {
    const rows = readyElsewhere.map(queueRowAsCampaign);
    // Строки прежней очереди: их «минуты ниже нормы» — наш же сброс после клейма, а не сброс у Twitch.
    const claimed = await claimReady(auth, rows, state.lang, { trustReset: false }).catch(() => ({ claimed: [], failed: [], choice: [] }));
    if (claimed.claimed.length) log = pushLog({ log }, tr(state, "claimed", { names: claimed.claimed.join(", ") }));
    rewardChoice = mergeChoice(rewardChoice, claimed.choice || []);
    // Отмечаем забранное и в прежней очереди, иначе оно висело бы «готовым» до выключения соло.
    for (const row of readyElsewhere) {
      if (rows.some((campaign) => campaign.drops.some((drop) => drop.id === row.id && drop.claimed))) {
        row.claimed = true;
        row.current = row.required;
      }
    }
  }
  log = noteChoice(state, log, rewardChoice);
  // Каталог для параллельных аккаунтов обновляется в обычном проходе, а соло идёт мимо него.
  // В каталог — всё загруженное, и непривязанное у этого аккаунта: другой аккаунт мог его привязать.
  await refreshCatalog(auth, summaries, hydrated, chosen, () => false).catch(() => {});
  // Цель — дроп этой игры, до которого ближе всего; выбранный пользователем дроп идёт первым.
  const drops = earnableDrops(campaigns, now).sort(byRemaining);
  const preferId = state.preferDropId || "";
  const ordered = preferId
    ? [...drops.filter((drop) => drop.id === preferId), ...drops.filter((drop) => drop.id !== preferId)]
    : drops;
  const memory = { login: state.watching?.login, excludeLogin: "" };
  let drop = null;
  let stream = null;
  let kind = "";
  for (const candidate of ordered) {
    const hit = candidate.channels.length
      ? await findOnline(auth, candidate, memory, {})
      : { stream: await openGeneral(auth, candidate, memory, false) };
    if (hit?.stream) {
      drop = candidate;
      stream = hit.stream;
      kind = "drop";
      break;
    }
  }
  // Дропов нет или их каналы офлайн: канал игры с включёнными дропами — там минуты тоже идут.
  if (!stream) {
    const drops = await soloDropChannel(auth, game, memory, new Set(chosen.map((campaign) => campaign.id)));
    if (drops) {
      stream = drops;
      kind = "drops";
    }
  }
  // И только если таких нет — любой живой эфир игры.
  if (!stream) {
    const any = await soloStream(auth, game, memory);
    if (any) {
      stream = any;
      kind = "any";
    }
  }
  await saveSoloHint(solo, game, stream, kind);
  let watching = null;
  let ping = null;
  let spadeUrl = "";
  if (stream) {
    spadeUrl = state.spade?.login?.toLowerCase() === stream.login.toLowerCase() ? state.spade.url : "";
    if (!spadeUrl) spadeUrl = await discoverSpadeUrl(stream.login).catch(() => "");
    // Тот же канал мог только что пингануть будильник: второй пинг в ту же минуту не нужен.
    const recent = state.lastPing?.ok && Date.now() - (state.lastPing.at || 0) < 50000
      && state.spade?.login?.toLowerCase() === stream.login.toLowerCase();
    if (!recent) ping = await sendMinuteWatched(auth, stream, spadeUrl).catch(() => null);
    watching = {
      solo: true,
      kind,
      dropId: drop?.id || "",
      name: drop ? (drop.benefits[0] || drop.name) : game.name,
      game: game.name,
      gameId: String(solo),
      image: drop?.image || "",
      campaignImage: drop?.campaignImage || "",
      current: drop?.current || 0,
      required: drop?.required || 0,
      login: stream.login,
      channelId: stream.channelId,
      streamer: Boolean(drop?.channels?.length),
      display: drop?.current || 0,
    };
  }
  // Ротация «после кампаний»: чужие кампании не трогаем, свои закрытые отмечаем и из открытых убираем.
  const isClosed = (campaign) => campaign.linked && campaign.drops.length > 0
    && campaign.drops.every((drop) => drop.claimed);
  const wasOpen = new Set(state.openIds || []);
  // Открытые кампании соло-игры тоже попадают в набор, иначе закрытие не заметит noteCampaignDone.
  const openIds = [...new Set([...wasOpen, ...campaigns.filter((campaign) => !isClosed(campaign)).map((campaign) => campaign.id)])];
  for (const campaign of campaigns) {
    if (!isClosed(campaign) || !wasOpen.has(campaign.id)) continue;
    await noteCampaignDone("twitch");
    const at = openIds.indexOf(campaign.id);
    if (at >= 0) openIds.splice(at, 1);
  }
  return persist({
    ...state,
    user: { login: auth.login, id: auth.userId },
    log,
    openIds,
    whitelist: (state.whitelist || []).map(String),
    games: soloGames(summaries, campaigns, state, solo, game),
    // Очередь попапа: дропы соло-игры плюс незабранные дропы других игр (их прогресс обновлён выше).
    queue: [
      ...buildQueue(campaigns),
      ...outside.filter((row) => !row.claimed && aliveCampaigns.has(row.campaignId)),
    ],
    watching,
    preferDropId: drop?.id || "",
    stickDropId: drop?.id || "",
    stall: null,
    rewardChoice,
    soloGameId: String(solo),
    soloGameName: game.name,
    soloGameSlug: game.slug || "",
    lastPing: ping ? { at: Date.now(), ok: ping.ok, status: ping.status, via: ping.via } : state.lastPing,
    spade: stream ? { login: stream.login, url: spadeUrl } : state.spade,
    phase: watching ? "watching" : "no-channel",
    message: watching ? soloLine(state, { game: game.name, login: stream.login, kind }) : tr(state, "soloOffline", { game: game.name }),
  });
}

// Список игр для попапа плюс сама соло-игра: у неё может не быть кампаний, но пользователь должен
// видеть её название, а не сырой id.
function soloGames(summaries, campaigns, state, solo, game) {
  const games = gameRows(summaries, campaigns, (state.whitelist || []).map(String));
  if (!solo || games.some((row) => String(row.id) === String(solo))) return games;
  games.push({
    id: String(solo), name: game.name, slug: game.slug || "", image: "",
    campaigns: 0, linked: false, endsAt: 0, total: 0, left: 0, selected: false,
  });
  return games;
}

// Строка про соло-просмотр: чем именно он занят — дропом, каналом с дропами или просто эфиром.
function soloLine(state, { game, login, kind }) {
  const key = kind === "drops" ? "soloLineDrops" : kind === "any" ? "soloLineAny" : "soloLine";
  return tr(state, key, { game: game || "", login: login || tr(state, "channelWord") });
}

// Канал, который основной майнер нашёл для соло-игры. Параллельные аккаунты Twitch не могут посмотреть
// каталог игры без integrity, поэтому берут канал отсюда — игра у всех одна, настройка общая.
async function saveSoloHint(solo, game, stream, kind) {
  const hint = {
    gameId: String(solo || ""),
    name: game?.name || "",
    login: stream?.login || "",
    kind: kind || "",
    at: Date.now(),
  };
  await chrome.storage.local.set({ soloHint: hint }).catch(() => {});
}

// Канал игры в эфире, на котором включены дропы ИМЕННО этой игры: «любые дропы» не годятся,
// иначе минуты уйдут в чужую кампанию и не наберут ничего.
async function soloDropChannel(auth, game, memory, campaignIds = new Set()) {
  if (!campaignIds.size) return null;
  const hasGame = async (channelId) => {
    try {
      const ids = await channelCampaignIds(auth, channelId);
      return [...ids].some((id) => campaignIds.has(id));
    } catch {
      return false;
    }
  };
  const login = memory.login || "";
  if (login) {
    const current = await liveStream(auth, login, game);
    if (current && await hasGame(current.channelId)) return current;
  }
  const slug = gameSlug(game);
  if (!slug) return null;
  const directory = await gameDirectory(auth, slug).catch(() => []);
  for (const candidate of directory.slice(0, 8)) {
    if (!(await hasGame(candidate.channelId))) continue;
    const stream = await liveStream(auth, candidate.login, game);
    if (stream) return stream;
  }
  return null;
}

// Любой живой эфир игры: ни дропы, ни включённые на канале кампании не нужны.
async function soloStream(auth, game, memory) {
  const login = memory.login || "";
  if (login) {
    const current = await liveStream(auth, login, game);
    if (current) return current;
  }
  const slug = gameSlug(game);
  if (!slug) return null;
  const directory = await gameDirectory(auth, slug).catch(() => []);
  for (const candidate of directory.slice(0, 8)) {
    const stream = await liveStream(auth, candidate.login, game);
    if (stream) return stream;
  }
  return null;
}

async function runTick() {
  claimPass += 1;
  for (const [key, mark] of ownMarks) if (Date.now() - mark.at > 10 * 60 * 1000) ownMarks.delete(key);
  const state = await readState();
  if (!state.enabled) return state;
  if (activeSeen !== revision) return readState();

  const auth = await readAuth();
  if (!auth) {
    return persist({
      ...state,
      phase: "need-login",
      message: tr(state, "needLogin"),
      user: null,
      watching: null,
      games: [],
      log: state.phase === "need-login" ? state.log : pushLog(state, tr(state, "noSession")),
    });
  }

  // Непрерывный фарм одной игры: остальные кампании не читаем и не рассматриваем вовсе.
  const quick = await readSettingsFor("twitch");
  if (soloGame(quick, "twitch")) return runSolo(auth, state, quick);

  // Очереди ещё нет (включили, сменили аккаунт, первый запуск): не ждём полный проход — он читает и грузит
  // все кампании и идёт долго. Сразу собираем очередь из сохранённого каталога и своего инвентаря и майним
  // незакончившееся; полный проход ниже всё равно перепроверит и заменит очередь.
  if (!(state.queue || []).length) {
    try {
      const wanted = (state.whitelist || []).map(String);
      const seed = (await offlineCampaigns(auth)).filter((campaign) => (quick.autoAll
        ? wanted.includes(String(campaign.game.id)) || (campaign.linked && !isBlocked(quick, campaign.game.name))
        : wanted.includes(String(campaign.game.id))))
        .map((campaign) => (wanted.includes(String(campaign.game.id)) ? { ...campaign, farmUnlinked: true } : campaign));
      if (seed.length) {
        await applyInventory(auth, seed).catch(() => {});
        state.queue = buildQueue(seed);
      }
    } catch {
      // Нет сохранённого — ждём полный проход, как раньше.
    }
  }
  let knownOnline = {};
  if (/молчит|не ответил/i.test(state.message || "")) state.message = watchLine(state);
  try {
    await syncTwitchProgress(auth, state);
  } catch {
    state.log = pushLog(state, tr(state, "inventoryMiss"));
  }
  state.queue = applyPictures(state.queue, await Promise.race([
    pagePictures(),
    new Promise((resolve) => setTimeout(() => resolve([]), 4000)),
  ]));
  state.message = watchLine(state);
  await persist({ ...state, phase: state.watching ? "watching" : state.phase, message: state.message });
  if (activeSeen !== revision) return readState();
  if ((state.queue || []).length) {
    try {
      const logins = [];
      const gameOf = {};
      for (const drop of state.queue) {
        if (drop.claimed) continue;
        for (const channel of drop.channels || []) {
          const login = channelLogin(channel);
          if (!login) continue;
          logins.push(login);
          gameOf[login.toLowerCase()] = { id: drop.gameId || "", name: drop.game || "" };
        }
      }
      const unique = [...new Map(logins.map((login) => [login.toLowerCase(), login])).values()];
      const online = {};
      // Каналов в авторежиме сотни: статус держим 5 минут и за проход обновляем не больше 60,
      // иначе проход идёт дольше минуты (было 1000+ запросов за две минуты).
      const now = Date.now();
      const stale = [];
      for (const login of unique) {
        const hit = onlineCache.get(login.toLowerCase());
        if (hit && now - hit.at < ONLINE_TTL) online[login.toLowerCase()] = hit.value;
        else stale.push(login);
      }
      const watchingKey = (state.watching?.login || "").toLowerCase();
      stale.sort((left, right) => (right.toLowerCase() === watchingKey) - (left.toLowerCase() === watchingKey));
      // Эфиры пачками по 30 каналов (client.js getStreams): сотни каналов за секунду-две, поэтому
      // потолок в 60 за проход больше не нужен. Канал, не попавший в пачку, добирается по одному.
      const fresh = stale.slice(0, 400);
      const seen = await streamsFor(auth, fresh);
      for (let index = 0; index < fresh.length; index += 10) {
        const batch = fresh.slice(index, index + 10);
        await Promise.all(batch.map(async (login) => {
          const key = login.toLowerCase();
          try {
            // Канал в сети, но не в игре кампании, минуты дропа не набирает.
            const stream = seen.has(key) ? seen.get(key) : await getStream(auth, login);
            const live = Boolean(stream && sameGame(stream.game, gameOf[key]));
            // Здесь только каналы из списков кампаний (эксклюзив). Twitch не отдаёт такую кампанию в
            // viewerDropCampaigns, поэтому сверка с этим списком давала ложное «не в сети» у стримеров,
            // которые в эфире и в игре. Статус считаем по эфиру и id игры, язык и теги не нужны.
            online[key] = live;
            onlineCache.set(key, { at: Date.now(), value: online[key] });
          } catch {
            online[key] = null;
          }
        }));
      }
      state.queue = state.queue.map((drop) => ({
        ...drop,
        channels: (drop.channels || []).map((channel) => {
          const login = channelLogin(channel);
          const key = login.toLowerCase();
          const previous = typeof channel === "object" && (channel.online === true || channel.online === false)
            ? channel.online
            : null;
          const value = Object.prototype.hasOwnProperty.call(online, key) ? online[key] : null;
          return {
            login,
            online: value === null ? previous : value,
          };
        }),
      }));
      knownOnline = online;
      if (state.watching?.required && (state.watching.current || 0) >= state.watching.required) {
        state.watching = null;
        state.preferDropId = "";
        state.stickDropId = "";
      }
      state.queue = applyPictures(state.queue, await pagePictures());
      const switched = retargetIfOffline(state);
      if (switched) state.log = pushLog(state, switched);
      fillWatching(state);
      state.message = watchLine(state);
      await persist({ ...state, phase: state.watching ? "watching" : state.phase, message: state.message });
    } catch {
      // Статус сети догонится на следующем проходе.
    }
  }
  try {
    // Сначала значки и сундуки: обычный claimQueue их пропускает, а без claimReady они
    // оставались бы в очереди навсегда, даже когда минуты давно набраны.
    let extras = { claimed: [], failed: [], changed: false };
    try {
      extras = await claimQueueExtras(auth, state.queue, state.lang);
    } catch {
      // Повторим на следующем проходе.
    }
    const earned = await claimQueue(auth, state);
    const claimed = [...extras.claimed, ...earned.claimed];
    const failed = [...extras.failed, ...earned.failed];
    if (claimed.length || failed.length || extras.changed) {
      if (claimed.length) state.log = pushLog(state, tr(state, "claimed", { names: claimed.join(", ") }));
      if (failed.length) state.log = pushLog(state, tr(state, "notClaimed", { names: failed.join(", ") }));
      fillWatching(state);
      if (earned.movedFrom && state.watching) {
        state.log = pushLog(state, tr(state, "finishedMoved", {
          name: earned.movedFrom,
          next: state.watching.login || state.watching.name,
        }));
      }
      state.message = watchLine(state);
      await persist({ ...state, phase: state.watching ? "watching" : state.phase, message: state.message });
    }
  } catch {
    state.log = pushLog(state, tr(state, "claimRetry"));
  }
  if (activeSeen !== revision) return readState();

  let alreadyPinged = "";
  if (await pingWatching(auth, state)) alreadyPinged = state.watching.login.toLowerCase();

  if (activeSeen !== revision) return readState();
  // Список кампаний Twitch отдаёт только с integrity-токеном. Нет токена (фон без окон, вкладка не
  // отдала) или сеть моргнула — проход не встаёт: кампании берём из сохранённого каталога и из своего
  // инвентаря (ему integrity не нужен). Список пробуем прочитать заново на каждом проходе.
  let summaries;
  let offline = null;
  let log0 = null;
  try {
    summaries = await listCampaigns(auth);
  } catch (error) {
    if (!/integrity|не ответил|Failed to fetch/i.test(String(error?.message || error))) throw error;
    offline = await offlineCampaigns(auth);
    if (!offline.length) throw error;
    summaries = offline;
  }
  const whitelist = (state.whitelist || []).map(String);
  const settings = await readSettingsFor("twitch");
  // Игры, добавленные по названию, пока кампании не было: как только Twitch показал игру с таким
  // названием, она становится выбранной сама.
  const arrived = wishedGames(settings.wishes, summaries, whitelist);
  // Что из выбранного действительно сохранено: по нему решаем, какие названия больше не ждут.
  let kept = [...whitelist];
  if (arrived.length) {
    whitelist.push(...arrived);
    const fresh = await readState();
    if ((fresh.editSeq || 0) === (state.editSeq || 0)) {
      await save({ ...fresh, whitelist });
      kept = whitelist;
    }
  }
  // Название, которое уже стало выбранной игрой, из ожидающих убираем: иначе оно добавилось бы и другим аккаунтам.
  // После смены аккаунта этот проход устарел, и список ожидающих уже чужой.
  const left = offline ? settings.wishes || [] : unmetWishes(settings.wishes, summaries, kept);
  if (activeSeen === revision && left.length !== (settings.wishes || []).length) await writeSettings({ wishes: left });
  const selected = new Set(whitelist);
  const auto = settings.autoAll;
  // Авторежим: все привязанные кампании, кроме игр из чёрного списка.
  // selfLink: значковая кампания со ссылкой на сам twitch.tv. В сводке Twitch не отдаёт её дропы,
  // поэтому привязку видно только после деталей — их и запрашиваем, а непривязанные отсеиваем ниже.
  // Авторежим берёт только привязанные кампании, но игры из приоритета — всегда: человек выбрал их сам.
  // Если привязки правда нет, минуты не пойдут, и сторож отложит кампанию — как у параллельных аккаунтов
  // (lib/side.js).
  // С настройкой farmUnlinked грузим и непривязанные: их смотрим последним кругом (chooseTarget).
  const chosen = auto
    ? summaries.filter((campaign) => (settings.farmUnlinked || campaign.linked || campaign.selfLink || selected.has(campaign.game.id))
      && !isBlocked(settings, campaign.game.name))
    : summaries.filter((campaign) => selected.has(campaign.game.id));
  const hydrated = offline
    ? structuredClone(chosen)
    : chosen.length
      ? await hydrateCampaigns(auth, chosen, () => activeSeen !== revision)
      : [];
  // Авторежим берёт только привязанные; без него выбранные остаются, чтобы попап сказал «привяжи».
  const campaigns = auto
    ? hydrated.filter((campaign) => settings.farmUnlinked || campaign.linked || selected.has(campaign.game.id))
      .map((campaign) => (selected.has(campaign.game.id) ? { ...campaign, farmUnlinked: true } : campaign))
    : hydrated;
  if (activeSeen !== revision) return readState();
  // В каталог — всё загруженное: кампания, непривязанная у этого аккаунта, может быть привязана у другого.
  // Иначе она числилась бы «взятой» (chosen), но в каталог не попала бы вовсе.
  if (!offline) await refreshCatalog(auth, summaries, hydrated, chosen, () => activeSeen !== revision);
  else {
    // В журнал — раз в 10 минут, а не на каждом проходе.
    const text = tr(state, "catalogFallback");
    const last = (state.log || []).find((line) => line.text === text);
    if (!last || Date.now() - last.at > 10 * 60 * 1000) log0 = pushLog(state, text);
  }
  if (activeSeen !== revision) return readState();
  const games = gameRows(summaries, campaigns, whitelist);
  let log = log0 || state.log || [];
  const base = {
    ...state,
    log,
    // Подсказка про выбор награды живёт только до следующего полного прохода: её заново собирает
    // claimReady, а ранние выходы (кампаний нет, игра не выбрана) не должны оставлять старую.
    rewardChoice: [],
    user: { login: auth.login, id: auth.userId },
    games,
    whitelist,
    picks: rememberPicks(state.picks, games, whitelist),
  };

  if (!whitelist.length && !auto) {
    return persist({
      ...base,
      phase: "pick-game",
      message: games.length
        ? tr(state, "pickGames")
        : tr(state, "noCampaignsListed"),
      watching: null,
      queue: [],
      linkUrl: CONNECT_URL,
    });
  }

  if (!campaigns.length) {
    return persist({
      ...base,
      phase: "no-campaign",
      message: tr(state, "noCampaignsNow"),
      watching: null,
      queue: [],
      stickDropId: "",
    });
  }

  const now = Date.now();
  try {
    await applyInventory(auth, campaigns);
    await healClaims(auth, campaigns).catch(() => {});
    // Twitch выдал дроп сам (предмет Twitch) или его забрали на сайте: в историю, раз нашего клейма не было.
    await noteAutoGrants(auth, state.queue, campaigns).catch(() => []);
  } catch (error) {
    base.log = pushLog(base, tr(state, "inventoryMissWhy", { reason: String(error?.message || error).slice(0, 120) }));
  }
  // Забранный дроп обратно не «разбирается»: если инвентарь не прочитался, берём отметки прошлой очереди.
  // Reward-группы не переносим: их закрытость Twitch отдаёт сам, а повторяемый сундук завтра
  // должен вернуться, а не остаться «забранным» навсегда из-за вчерашней отметки очереди.
  const wasClaimed = new Set((state.queue || []).filter((item) => item.claimed && item.kind !== "reward").map((item) => item.id));
  for (const campaign of campaigns) {
    for (const drop of campaign.drops) {
      if (drop.claimed || !wasClaimed.has(drop.id)) continue;
      drop.claimed = true;
      drop.current = Math.max(drop.current, drop.required);
    }
  }
  // Счётчик игры считаем после инвентаря, иначе полностью забранные кампании выглядят незабранными.
  base.games = gameRows(summaries, campaigns, whitelist);
  const firstClaim = await claimReady(auth, campaigns, state.lang);
  if (firstClaim.claimed.length) log = pushLog({ log }, tr(state, "claimed", { names: firstClaim.claimed.join(", ") }));
  if (firstClaim.failed.length) log = pushLog({ log }, tr(state, "notClaimed", { names: firstClaim.failed.join(", ") }));
  base.rewardChoice = firstClaim.choice || [];
  log = noteChoice(state, log, base.rewardChoice);
  base.log = log;

  // Для смены аккаунтов: кампания, которую мы видели незакрытой, теперь забрана целиком.
  const closed = (campaign) => campaign.linked && campaign.drops.length > 0 && campaign.drops.every((drop) => drop.claimed);
  const wasOpen = new Set(state.openIds || []);
  for (const campaign of campaigns) {
    if (closed(campaign) && wasOpen.has(campaign.id)) await noteCampaignDone("twitch");
  }
  base.openIds = campaigns.filter((campaign) => campaign.linked && !closed(campaign)).map((campaign) => campaign.id);

  let missCount = state.missCount || 0;
  // Скамейка и сторож: минуты дропа не растут 10 минут, хотя пинги уходят.
  bench = Object.fromEntries(Object.entries(state.bench || {}).filter(([, until]) => until > now));
  let stall = state.stall || null;
  let strikes = state.strikes || {};
  const watched = state.watching
    ? campaigns.flatMap((campaign) => campaign.drops).find((item) => item.id === state.watching.dropId)
    : null;
  if (watched) {
    // Считаем минуты всей кампании: Twitch может засчитывать соседний дроп той же кампании, это тоже прогресс.
    const units = campaigns.filter((campaign) => campaign.id === watched.campaignId)
      .flatMap((campaign) => campaign.drops)
      .reduce((sum, item) => sum + (item.claimed ? item.required : item.current || 0), 0);
    if (!stall || stall.dropId !== watched.id || units > stall.units) {
      if (stall && stall.dropId === watched.id) strikes = { ...strikes, [watched.campaignId]: 0 };
      stall = { dropId: watched.id, units, since: now };
    } else if (now - stall.since >= STALL_MS) {
      missCount = MISS_LIMIT;
      stall = { ...stall, since: now };
    }
  } else {
    stall = null;
  }
  const channels = { ...(state.channels || {}) };
  let stickDropId = state.stickDropId;
  let excludeLogin = "";
  let preferDropId = state.preferDropId || "";
  const watchingKey = (state.watching?.login || "").toLowerCase();
  if (!excludeLogin && watchingKey && knownOnline[watchingKey] === false) {
    excludeLogin = state.watching.login;
    base.log = pushLog(base, tr(state, "offlineLooking", { login: state.watching.login }));
  }
  if (missCount >= MISS_LIMIT) {
    // Первый раз меняем канал. Если и на другом канале не пошло, дело в кампании: откладываем её.
    const campaignId = watched?.campaignId || "";
    const count = (strikes[campaignId] || 0) + 1;
    if (campaignId && count >= 2) {
      bench = { ...bench, [campaignId]: now + BENCH_MS };
      strikes = { ...strikes, [campaignId]: 0 };
      base.log = pushLog(base, tr(state, "campaignBenched", { name: watched.game?.name || watched.campaignName || "", n: Math.round(BENCH_MS / 60000) }));
    } else {
      if (campaignId) strikes = { ...strikes, [campaignId]: count };
      base.log = pushLog(base, tr(state, "progressStuck"));
    }
    missCount = 0;
    stickDropId = "";
    preferDropId = "";
    excludeLogin = state.watching?.login || "";
  }
  base.preferDropId = preferDropId;
  base.bench = bench;
  base.stall = stall;
  base.strikes = strikes;

  if (activeSeen !== revision) return readState();
  const target = await chooseTarget(auth, campaigns, now, {
    login: excludeLogin ? "" : state.watching?.login,
    dropId: excludeLogin ? "" : stickDropId,
    preferDropId,
    excludeLogin,
    scanCursor: state.scanCursor || 0,
    priorityGames: whitelist,
    // Что показано, то и майним: состав очереди решает настройка farmUnlinked, а непривязанное
    // из очереди смотрится последним кругом (клейма у него нет).
    unlinked: true,
  });
  const queue = applyPictures(
    buildQueue(campaigns, { ...knownOnline, ...(target.online || {}) }),
    await pagePictures(),
  );
  const drop = target.drop || null;

  if (!drop) {
    // Непривязанные смотрим сами (настройка farmUnlinked) — тогда «привяжи» не показываем.
    const pendingUnlinked = !settings.farmUnlinked && campaigns.some((campaign) => (
      activeCampaign(campaign, now)
      && !campaign.linked
      && campaign.drops.some((item) => !item.claimed)
    ));
    if (pendingUnlinked) {
      const pending = campaigns.find((campaign) => !campaign.linked && activeCampaign(campaign, now));
      return persist({
        ...base,
        phase: "not-linked",
        message: tr(state, "notLinked", { name: pending?.game?.name || tr(state, "campaignWord") }),
        queue,
        watching: null,
        linkUrl: pending?.linkUrl || CONNECT_URL,
      });
    }
    // Reward-сундук с набранными минутами, но без статуса CLAIMABLE, Twitch ещё не отдаёт:
    // это не «ждёт клейма», иначе аккаунт навсегда застревал бы в claim-pending.
    const unclaimed = campaigns.flatMap((campaign) => (activeCampaign(campaign, now) && campaign.linked
      ? campaign.drops.filter((item) => !item.claimed && item.required > 0 && item.current >= item.required
        && (item.kind !== "reward" || item.status === "CLAIMABLE")
        // Сундук ждёт выбора награды человеком: повтор клейма ничего не даст, об этом говорит подсказка.
        && !(base.rewardChoice || []).some((row) => row.id === item.id))
      : []));
    const waiting = earnableDrops(campaigns, now);
    if (waiting.length && !unclaimed.length) {
      const first = waiting[0];
      return persist({
        ...base,
        phase: "no-channel",
        message: tr(state, "channelsOffline", { name: first.benefits[0] || first.name, game: first.game?.name || tr(state, "gameWord") }),
        queue,
        watching: null,
        stickDropId: "",
      });
    }
    if (unclaimed.length) {
      return persist({
        ...base,
        phase: "claim-pending",
        message: tr(state, "claimPending", { names: unclaimed.map((item) => item.benefits[0] || item.name).join(", ") }),
        queue,
        watching: null,
        stickDropId: "",
      });
    }
    return persist({
      ...base,
      phase: "all-claimed",
      message: tr(state, "allClaimed"),
      queue,
      watching: null,
      stickDropId: "",
    });
  }

  const gameId = drop.game?.id || "";
  if (excludeLogin && channels[gameId]?.login?.toLowerCase() === excludeLogin.toLowerCase()) {
    delete channels[gameId];
  }
  const stream = target.stream;
  if (!stream) {
    const where = drop.channels.length
      ? tr(state, "channelsOffline", { name: drop.benefits[0] || drop.name, game: drop.game?.name || tr(state, "gameWord") })
      : tr(state, "noLiveChannel", { game: drop.game?.name || tr(state, "gameWord") });
    return persist({
      ...base,
      phase: "no-channel",
      message: where,
      queue,
      watching: null,
      stickDropId: drop.id,
      scanCursor: target.scanCursor || 0,
      channels,
      missCount,
    });
  }

  if (!drop.channels.length) {
    channels[gameId] = { login: stream.login, channelId: stream.channelId };
  }
  const previousLogin = state.watching?.login || "";
  if (previousLogin && previousLogin.toLowerCase() !== stream.login.toLowerCase()) {
    const note = target.reason === "unique"
      ? tr(state, "uniqueSwitch", { login: stream.login })
      : tr(state, "wentOffline", { login: previousLogin || tr(state, "channelWord"), next: stream.login });
    base.log = pushLog(base, note);
  }

  let spadeUrl = base.spade?.login?.toLowerCase() === stream.login.toLowerCase() ? base.spade.url : "";
  if (!spadeUrl) spadeUrl = await discoverSpadeUrl(stream.login);
  // Этот же канал мог только что пингануть будильник (pingNow): второй пинг в ту же минуту не нужен.
  const latestPing = (await readState()).lastPing;
  const pingedHere = latestPing?.ok && Date.now() - (latestPing.at || 0) < 50000
    && (await readState()).spade?.login?.toLowerCase() === stream.login.toLowerCase();
  const reusedPing = (alreadyPinged === stream.login.toLowerCase() && state.lastPing?.ok) || pingedHere;
  let ping = reusedPing
    ? (pingedHere ? latestPing : state.lastPing)
    : await sendMinuteWatched(auth, stream, spadeUrl);
  if (!ping.ok) {
    spadeUrl = await discoverSpadeUrl(stream.login);
    ping = await sendMinuteWatched(auth, stream, spadeUrl);
  }

  let progressNote = "";
  let shown = drop;
  const sameChannel = state.watching?.login?.toLowerCase() === stream.login.toLowerCase();
  try {
    const progress = await currentDrop(auth, stream.channelId);
    if (progress) {
      const tracked = campaigns.flatMap((campaign) => campaign.drops)
        .find((item) => item.id === progress.dropId);
      // Twitch отдаёт один дроп сессии (часто общий с большим процентом), а показываем тот, ради которого выбран канал.
      if (progress.dropId && tracked) tracked.current = progress.current;
      else if (!progress.dropId) drop.current = progress.current;
      shown = drop;
      missCount = 0;
      progressNote = tr(state, "outOf", { current: shown.current, required: shown.required });
    } else if (sameChannel) {
      missCount += 1;
      progressNote = tr(state, "minutePending");
    } else {
      progressNote = tr(state, "firstMinute");
    }
  } catch (error) {
    progressNote = error?.message || tr(state, "progressUnread");
  }

  const earned = await claimReady(auth, campaigns, state.lang);
  if (earned.claimed.length) base.log = pushLog(base, tr(state, "claimed", { names: earned.claimed.join(", ") }));
  if (earned.failed.length) base.log = pushLog(base, tr(state, "notClaimed", { names: earned.failed.join(", ") }));
  const before = base.rewardChoice || [];
  base.rewardChoice = mergeChoice(before, earned.choice);
  // Выбор мог впервые прийти отсюда: журнал — по тем, кого не было ни в прошлом проходе, ни выше.
  base.log = noteChoice({ ...state, rewardChoice: mergeChoice(state.rewardChoice || [], before) }, base.log, earned.choice);

  const pingText = ping.ok
    ? tr(state, "pingLog", { login: stream.login, status: ping.status })
    : tr(state, "pingRejected", { login: stream.login, status: ping.status });
  const claimNote = earned.claimed.length ? tr(state, "claimedCount", { count: earned.claimed.length }) : "";
  return persist({
    ...base,
    phase: ping.ok ? "watching" : "error",
    message: ping.ok
      ? `${shown.game?.name || ""} · ${shown.benefits[0] || shown.name} · ${stream.login} · ${progressNote}${claimNote}`
      : tr(state, "spadeRejected", { status: ping.status }),
    queue: applyPictures(
      buildQueue(campaigns, { ...knownOnline, ...(target.online || {}) }),
      await pagePictures(),
    ),
    games: gameRows(summaries, campaigns, whitelist),
    watching: watchingOf(shown, stream),
    // Пинг будильника взят повторно: время — его, а не конца прохода. Иначе попап всегда писал бы
    // «только что», а отсчёт 50 с до следующего настоящего пинга сдвигался бы каждым проходом.
    lastPing: reusedPing && ping.at ? ping : { at: Date.now(), ok: ping.ok, status: ping.status, via: ping.via },
    stickDropId: drop.id,
    channels,
    spade: { login: stream.login, url: spadeUrl },
    missCount,
    log: reusedPing ? base.log : pushLog(base, pingText),
  });
}

export { CONNECT_URL, INVENTORY_URL };

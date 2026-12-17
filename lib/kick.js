// Kick drops. Протокол по PBA4EVSKY/kickautodrops и JourneyDocker/GrubDrops:
// токен просмотра → WebSocket viewer/v1/connect → handshake/ping → user_event (интервал и vod_id — kicksocket.js) → claim.
// Сессия берётся из cookie session_token, которую Kick ставит после обычного входа в браузере.
import { mark } from "./i18n.js";
import { headless } from "./bgmode.js";
import { signLog } from "./sidelog.js";
import { journalAdd } from "./journal.js";
import { learnVod, watchEvery, watchMessage } from "./kicksocket.js";
import { isBlocked, readSettings, readSettingsFor } from "./settings.js";
import { addHistory } from "./history.js";
import { accountLabel, activeAccount, noteCampaignDone, readAccounts } from "./accounts.js";

const WEB = "https://web.kick.com/api/v1";
const SITE = "https://kick.com";
// Публичный идентификатор веб-клиента Kick, одинаковый у всех. Если Kick его сменит,
// свежий берётся из запросов самого сайта (kick-hook.js) и хранится в storage.
const CLIENT_TOKEN = "e1393935a959b4020a4491574f6490129f678acdaa92760471263db43487f823";
let clientToken = "";
const KEY = "kick";
const STALL_MS = 8 * 60 * 1000;

let session = null;
let timer = 0;
let ticking = false;
let again = false;
let running = Promise.resolve();
// Растёт при смене аккаунта. Проход, начатый для прежнего, сверяется с ней и бросает работу.
let epoch = 0;
const STALE = new Error("stale kick run");

// Дождаться, пока закончатся все проходы (нужно тестам).
export async function kickSettled() {
  while (ticking || again) await running;
}

function defaults() {
  return {
    enabled: true,
    phase: "idle",
    user: "",
    message: "",
    watching: null,
    queue: [],
    log: [],
    // Категория игры, которую фармим непрерывно: нужна, когда кампании у игры кончились.
    soloCategory: 0,
    soloGame: "",
    // Категория каждой игры, которую смотрели в соло: у игры без кампаний взять её больше негде.
    soloCategories: {},
    updatedAt: 0,
  };
}

export async function readKick() {
  const stored = await chrome.storage.local.get(KEY);
  return { ...defaults(), ...(stored[KEY] || {}) };
}

// Переключатель мог сработать посреди тика: берём его актуальное значение, а не то, что тик прочитал в начале.
async function save(state, { force = false } = {}) {
  const enabled = force ? state.enabled : (await readKick()).enabled;
  const fresh = force ? state : await readKick();
  const next = { ...state, enabled, preferDropId: state.preferDropId ?? fresh.preferDropId, updatedAt: Date.now() };
  next.log = signLog(next.log, next.user);
  await journalAdd("kick", next.log);
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}

function push(state, text) {
  return [{ at: Date.now(), text }, ...(state.log || [])].slice(0, 30);
}

// fetch из service worker уходит с Origin расширения; Kick и WebSocket его отбивают.
export async function installKickRules() {
  const condition = (types) => ({
    requestDomains: ["kick.com", "web.kick.com", "websockets.kick.com"],
    resourceTypes: types,
    initiatorDomains: [chrome.runtime.id],
  });
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [101, 102],
    addRules: [
      {
        id: 101,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "Origin", operation: "set", value: SITE },
            { header: "Referer", operation: "set", value: `${SITE}/` },
          ],
        },
        condition: condition(["xmlhttprequest", "websocket"]),
      },
    ],
  });
}

async function readToken() {
  const found = await chrome.cookies.get({ url: `${SITE}/`, name: "session_token" });
  const raw = found?.value || "";
  if (!raw) return [];
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  // LurkLoot (jamezrin/lurkloot) шлёт Bearer уже декодированным.
  return decoded === raw ? [raw] : [decoded, raw];
}

function headers(token) {
  return {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
    "X-Client-Token": clientToken || CLIENT_TOKEN,
  };
}

// own = false: токен не того аккаунта, под которым залогинен браузер (lib/kickside.js).
// Тогда куки браузера не шлём, иначе запрос чужого аккаунта ушёл бы с сессией активного.
async function getJson(url, token, own = true) {
  const response = await fetch(url, {
    headers: token ? headers(token) : { Accept: "application/json" },
    credentials: own ? "include" : "omit",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export async function loadClientToken() {
  if (clientToken) return;
  const stored = await chrome.storage.local.get("kickClientToken");
  clientToken = stored.kickClientToken || "";
}

async function readHookToken(tabId) {
  const [injected] = await Promise.race([
    chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: () => window.__dropsKickClientToken || "" }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("tab timeout")), 4000)),
  ]);
  return injected?.result || "";
}

// Сессия есть, а Kick отвечает 401/403: возможно, сменился X-Client-Token. Берём его из вкладки kick.com,
// а если её нет, открываем закреплённую беззвучную и закрываем после. Не чаще раза в 10 минут.
let refreshAt = 0;

// Для тестов: сбросить запомненный токен и паузу между обновлениями.
export function resetClientToken() {
  refreshAt = 0;
  cardCache.clear();
  clientToken = "";
}
async function refreshClientToken() {
  if (Date.now() - refreshAt < 10 * 60 * 1000) return false;
  refreshAt = Date.now();
  let found = "";
  let opened = 0;
  try {
    const tabs = await chrome.tabs.query({ url: "https://kick.com/*" });
    for (const tab of tabs) {
      found = await readHookToken(tab.id).catch(() => "");
      if (found) break;
    }
    // Без окон (работа в фоне) вкладка открыла бы окно браузера: токен обновим, когда браузер откроют.
    if (!found && !(await headless())) {
      const tab = await chrome.tabs.create({ url: `${SITE}/drops/inventory`, active: false, pinned: true });
      opened = tab.id;
      await chrome.tabs.update(opened, { muted: true });
      for (let attempt = 0; attempt < 20 && !found; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        found = await readHookToken(opened).catch(() => "");
      }
    }
  } finally {
    if (opened) await chrome.tabs.remove(opened).catch(() => {});
  }
  if (!found || found === (clientToken || CLIENT_TOKEN)) return false;
  clientToken = found;
  await chrome.storage.local.set({ kickClientToken: found });
  return true;
}

async function workingToken(candidates) {
  await loadClientToken();
  try {
    return await viewerToken(candidates);
  } catch (error) {
    if (/HTTP 40[13]/.test(error.message) && await refreshClientToken().catch(() => false)) {
      return viewerToken(candidates);
    }
    throw error;
  }
}

async function viewerToken(candidates, own = true) {
  let last = "";
  for (const token of candidates) {
    try {
      const body = await getJson("https://websockets.kick.com/viewer/v1/token", token, own);
      const viewer = body?.data?.token;
      if (viewer) return { token, viewer };
    } catch (error) {
      last = error.message;
    }
  }
  throw new Error(last || "HTTP 401");
}

// Проверенный логин по токену: им пользуются кейсы, чтобы не доверять устаревшему состоянию.
export async function kickUserName(token) {
  return userName(token);
}

async function userName(token) {
  try {
    const body = await getJson(`${SITE}/api/v1/user`, token);
    return body?.username || body?.streamer_channel?.slug || "";
  } catch {
    return "";
  }
}

// Kick сам не знает, привязан ли игровой аккаунт. connect_url у кампании постоянный и значит только
// «для неё нужна привязка» (фронт Kick рисует кнопку Connect по нему же), а user_app_connected в
// /drops/progress ложный даже у забранных кампаний. Отказ приходит только на claim: ошибка с connect_url
// внутри. Такую кампанию аккаунта не смотрим и не забираем LINK_RETRY, потом пробуем снова.
const LINK_RETRY = 30 * 60 * 1000;
let linkWrite = Promise.resolve();

async function linkBlocks(key) {
  const all = (await chrome.storage.local.get("kickLinkBlocks")).kickLinkBlocks || {};
  const now = Date.now();
  return new Map(Object.entries(all[key] || {}).filter(([, item]) => item?.until > now));
}

// Записи по очереди: параллельные аккаунты пишут в тот же ключ.
function blockLink(key, campaignId, url) {
  linkWrite = linkWrite.catch(() => {}).then(async () => {
    const all = (await chrome.storage.local.get("kickLinkBlocks")).kickLinkBlocks || {};
    const now = Date.now();
    const mine = Object.fromEntries(Object.entries(all[key] || {}).filter(([, item]) => item?.until > now));
    mine[campaignId] = { until: now + LINK_RETRY, url };
    await chrome.storage.local.set({ kickLinkBlocks: { ...all, [key]: mine } });
  });
  return linkWrite;
}

// Готовые награды: забираем, а отказ «нет привязки» запоминаем и снимаем кампанию с просмотра.
async function claimReady(token, everything, blocks, key, own, onClaimed) {
  for (const row of everything.filter((item) => item.progress >= 1 && !item.claimed && !blocks.has(item.campaignId))) {
    const result = await claim(token, row.campaignId, row.id, own).catch(() => false);
    if (result === true) {
      row.claimed = true;
      await onClaimed(row);
    } else if (result?.link) {
      blocks.set(row.campaignId, { url: result.link });
      await blockLink(key, row.campaignId, result.link);
    }
  }
  for (const row of everything) {
    if (!blocks.has(row.campaignId)) continue;
    row.linked = false;
    row.connectUrl = blocks.get(row.campaignId).url || row.connectUrl;
  }
}

// true — забрали; { link } — Kick отказал, потому что игровой аккаунт не привязан; false — прочее.
async function claim(token, campaignId, rewardId, own = true) {
  const response = await fetch(`${WEB}/drops/claim`, {
    method: "POST",
    headers: { ...headers(token), "Content-Type": "application/json" },
    credentials: own ? "include" : "omit",
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ reward_id: rewardId, campaign_id: campaignId }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Тот же разбор, что у фронта Kick: { data: { type: "INVALID_CLAIM" | "FAILED_TO_CLAIM", connect_url } }.
    const link = body?.connect_url || body?.data?.connect_url || body?.data?.data?.connect_url || "";
    return link ? { link: String(link) } : false;
  }
  return body?.message === "Success";
}

// Игры, выбранные вручную: свои для Kick плюс те, что отмечены в списке Twitch (по названию).
// Игры, выбранные в списке Twitch: на Kick они фармятся под тем же названием. Так же считают и
// аккаунты, фармящие параллельно, иначе набор игр зависел бы от того, какой аккаунт активен.
// Названия игр, выбранных сейчас в списке Twitch. Раньше они считались выбранными и на Kick;
// теперь у каждого аккаунта свой список, а эта функция нужна только для разового переноса.
// missing — сколько выбранных игр пока без названия (у игры нет кампании и она не запомнена).
// only — id игр, названия которых ещё не перенесены (по умолчанию весь выбор Twitch).
// missing — id, у которых названия пока нет.
export async function twitchPickedNames(only) {
  const names = new Map();
  const missing = [];
  const stored = (await chrome.storage.local.get("state")).state || {};
  const known = new Map((stored.games || []).map((game) => [String(game.id), game.name]));
  for (const id of (only || stored.whitelist || []).map(String)) {
    const name = known.get(id) || stored.picks?.[id]?.name;
    if (name) names.set(String(name).toLowerCase(), String(name));
    else missing.push(id);
  }
  return { names: [...names.values()], missing };
}

function pickedGames(settings) {
  return new Set((settings.picked || []).map((name) => name.toLowerCase()));
}

function gameList(rows) {
  const games = new Map();
  for (const row of rows) {
    if (row.claimed && !rows.some((item) => item.game === row.game && !item.claimed)) continue;
    const key = row.game.toLowerCase();
    const entry = games.get(key) || { name: row.game, image: row.campaignImage, linked: false, campaigns: new Set(), categoryId: row.categoryId };
    entry.linked = entry.linked || row.linked;
    entry.campaigns.add(row.campaignId);
    // Категория игры нужна соло-режиму, когда её кампании уже кончились: по названию Kick её не ищет.
    entry.categoryId = entry.categoryId || row.categoryId;
    games.set(key, entry);
  }
  return [...games.values()]
    .map((game) => ({ name: game.name, image: game.image, linked: game.linked, campaigns: game.campaigns.size, categoryId: game.categoryId }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function rewardArt(path) {
  if (!path) return "";
  return /^https?:/.test(path) ? path : `https://ext.kick.com/${path.replace(/^\/+/, "")}`;
}

// Кампании + личный прогресс в один список наград.
function mergeQueue(campaigns, progress, blocks = new Map()) {
  const mine = new Map();
  for (const campaign of progress || []) {
    for (const reward of campaign.rewards || []) mine.set(String(reward.id), reward);
  }
  const now = Date.now();
  const rows = [];
  for (const campaign of campaigns || []) {
    if (campaign.status === "expired") continue;
    const ends = Date.parse(campaign.ends_at || "");
    if (ends && ends < now) continue;
    const starts = Date.parse(campaign.starts_at || "");
    if (starts && starts > now) continue;
    const categoryId = campaign.category?.id;
    if (categoryId == null) continue;
    const channels = (campaign.channels || []).map((channel) => channel.slug).filter(Boolean);
    for (const reward of campaign.rewards || []) {
      const own = mine.get(String(reward.id)) || {};
      const fraction = Number(own.progress ?? reward.progress ?? 0);
      const required = Number(reward.required_units || 0);
      // Только награды за просмотр.
      if (required <= 0) continue;
      rows.push({
        id: String(reward.id),
        campaignId: campaign.id,
        campaign: campaign.name || "",
        name: reward.name || campaign.name || "",
        game: campaign.category?.name || "",
        categoryId,
        image: rewardArt(reward.image_url || reward.image),
        campaignImage: campaign.category?.image_url || "",
        // Не привязан — только если Kick отказал в claim (см. LINK_RETRY); connect_url — где привязывают.
        linked: !blocks.has(campaign.id),
        connectUrl: blocks.get(campaign.id)?.url || campaign.connect_url || "",
        url: campaign.url || "",
        channels,
        required,
        current: Math.min(required, Math.round(fraction * required)),
        progress: fraction,
        claimed: Boolean(own.claimed ?? reward.claimed),
      });
    }
  }
  return rows;
}

// Эфиры категории по убыванию зрителей, страницами по 100 (курсор after). wanted: какие каналы ищем; null: хватит первой страницы.
async function liveMap(categoryId, wanted = null, maxPages = 8, own = true) {
  const found = new Map();
  let cursor = "";
  for (let page = 0; page < maxPages; page += 1) {
    const url = `${WEB}/livestreams?limit=100&sort=viewer_count_desc&category_id=${categoryId}${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`;
    const body = await getJson(url, "", own);
    for (const stream of body?.data?.livestreams || []) {
      const slug = stream.channel?.slug || stream.channel?.username;
      if (!slug || !stream.channel?.id) continue;
      found.set(slug, { channelId: stream.channel.id, livestreamId: stream.id, login: slug });
    }
    cursor = body?.data?.pagination?.next_cursor || "";
    if (!cursor || !wanted) break;
    if ([...wanted].every((slug) => found.has(slug))) break;
  }
  return found;
}

// Список эфиров отдаёт id трансляции как UUID, а событие просмотра Kick засчитывает только с числовым id.
// С UUID сокет живой, пинги идут, но минуты не растут. Числовые id берём из карточки канала, как LurkLoot.
// Карточка канала: числовые id для события просмотра и настоящая категория эфира.
// Список эфиров категории у Kick запаздывает и отдаёт каналы, которые уже стримят другое:
// тогда минуты уходят в чужую кампанию (так Minecraft стоял, а рос Daily Drop из IRL).
async function channelCard(login, own = true) {
  try {
    const body = await getJson(`${SITE}/api/v2/channels/${encodeURIComponent(login)}`, "", own);
    const live = body?.livestream;
    if (!live?.id || body?.id == null) return { live: false };
    const categories = [...(live.categories || []), ...(live.category ? [live.category] : [])].map((item) => item.id);
    return { live: true, channelId: body.id, livestreamId: live.id, categories, viewers: Number(live.viewer_count) || 0 };
  } catch {
    return null;
  }
}

// Карточки каналов с кэшем на 3 минуты: у эксклюзивной кампании бывает 100+ каналов.
const CARD_TTL = 3 * 60 * 1000;
const cardCache = new Map();
async function channelCards(slugs, own = true) {
  const out = new Map();
  const stale = [];
  for (const slug of slugs) {
    const hit = cardCache.get(slug);
    if (hit && Date.now() - hit.at < CARD_TTL) out.set(slug, hit.card);
    else stale.push(slug);
  }
  for (let index = 0; index < stale.length; index += 10) {
    await Promise.all(stale.slice(index, index + 10).map(async (slug) => {
      const card = await channelCard(slug, own);
      if (!card) return;
      cardCache.set(slug, { at: Date.now(), card });
      out.set(slug, card);
    }));
  }
  return out;
}

// Канал годится, если он в эфире и именно в категории дропа. null от карточки (сеть) не считаем отказом.
async function verify(live, categoryId, own = true) {
  const card = await channelCard(live.login, own);
  if (!card) return live;
  if (!card.live) return null;
  if (categoryId != null && card.categories.length && !card.categories.includes(categoryId)) return null;
  return { ...live, channelId: card.channelId, livestreamId: card.livestreamId };
}

// Только привязанные и неполученные; игры, выбранные вручную, идут раньше остальных, потом эксклюзивные и те, что ближе к финишу.
function order(rows, first = new Set()) {
  const tier = (row) => (first.has(row.game.toLowerCase()) ? 0 : 1);
  return rows
    .filter((row) => row.linked && !row.claimed && row.progress < 1)
    .sort((left, right) => (tier(left) - tier(right))
      || (Boolean(right.channels.length) - Boolean(left.channels.length))
      || (right.progress - left.progress));
}

// Кандидаты по порядку: у эксклюзивного дропа его каналы в эфире, у обычного верх списка эфиров категории.
function candidates(row, maps, limit = 6) {
  const live = maps.get(row.categoryId) || new Map();
  const slugs = row.channels.length ? (row.live || []).filter((name) => live.has(name)) : [...live.keys()];
  return slugs.slice(0, limit).map((slug) => live.get(slug));
}

async function firstVerified(row, maps, skip = "", own = true) {
  for (const live of candidates(row, maps)) {
    if (live.login === skip) continue;
    const checked = await verify(live, row.categoryId, own);
    if (checked) return checked;
  }
  return null;
}

async function pickTarget(rows, first, maps, skip, own = true) {
  for (const row of order(rows, first)) {
    const live = await firstVerified(row, maps, skip, own);
    if (live) return { row, live };
  }
  return null;
}

// Запасной путь: если WebSocket или API не работают (WAF, обрыв), стрим смотрит закреплённая беззвучная вкладка.
// Как только сокет снова живой, вкладка закрывается сама.
async function tabId() {
  const stored = await chrome.storage.session.get("kickTabId");
  return stored.kickTabId || 0;
}

export async function closeKickTab() {
  const id = await tabId();
  if (!id) return;
  await chrome.storage.session.remove("kickTabId");
  try {
    await chrome.tabs.remove(id);
  } catch {
    // Вкладку уже закрыли.
  }
}

async function ensureKickTab(login) {
  const url = `${SITE}/${encodeURIComponent(login)}`;
  const id = await tabId();
  if (id) {
    try {
      const tab = await chrome.tabs.get(id);
      if (!tab.url?.toLowerCase().startsWith(url.toLowerCase())) await chrome.tabs.update(id, { url });
      return;
    } catch {
      await chrome.storage.session.remove("kickTabId");
    }
  }
  // Работа в фоне без окон: запасную вкладку не открываем, иначе браузер выскочит на экран.
  if (await headless()) return;
  const tab = await chrome.tabs.create({ url, active: false, pinned: true });
  await chrome.storage.session.set({ kickTabId: tab.id });
  await chrome.tabs.update(tab.id, { muted: true });
}

// Время последнего события просмотра: попап пишет «пинг N с назад», как у Twitch.
// Отдельный ключ, чтобы проход с устаревшим состоянием его не затирал.
// ---- Для баллов каналов (lib/kickpoints.js) ----

// Рабочий Bearer и свежий токен зрителя. null, если на Kick не вошли.
export async function kickAuth() {
  const found = await readToken();
  if (!found.length) return null;
  return workingToken(found);
}

export function kickHeaders(token) {
  return headers(token);
}

// Канал, который сейчас смотрит майнер дропов.
export function kickWatchingLogin() {
  return session && !session.dead ? session.login || "" : "";
}

// Карточка канала для баллов: id нужен и вне эфира. null — Kick не ответил.
export async function kickCard(login, own = true) {
  try {
    const body = await getJson(`${SITE}/api/v2/channels/${encodeURIComponent(login)}`, "", own);
    if (body?.id == null) return { live: false };
    const live = body.livestream;
    return {
      live: Boolean(live?.id),
      channelId: body.id,
      livestreamId: live?.id || 0,
      name: body.user?.username || body.slug || login,
      image: body.user?.profile_pic || "",
    };
  } catch {
    return null;
  }
}

// ---- Для аккаунтов, фармящих параллельно (lib/kickside.js) ----

// Очередь дропов и эфиры по токену конкретного аккаунта. Готовые дропы сразу забираются.
// key — id аккаунта: по нему помнятся кампании, где Kick отказал в claim из-за привязки.
export async function kickPlan(token, picked, settings, own = false, key = "") {
  const [campaigns, progress, blocks] = await Promise.all([
    getJson(`${WEB}/drops/campaigns`, token, false),
    getJson(`${WEB}/drops/progress`, token, false).catch(() => ({ data: [] })),
    linkBlocks(key),
  ]);
  const everything = mergeQueue(campaigns?.data, progress?.data, blocks);
  // Непрерывный фарм одной игры: у параллельного аккаунта выбор и автомайнинг тоже не в счёт.
  const solo = String(settings.soloKick || "").trim().toLowerCase();
  const rows = solo
    ? everything.filter((row) => row.game.toLowerCase() === solo)
    : settings.autoAll
      ? everything.filter((row) => !isBlocked(settings, row.game))
      : everything.filter((row) => picked.has(row.game.toLowerCase()));
  const claimed = [];
  await claimReady(token, everything, blocks, key, false, (row) => claimed.push(row));
  const maps = new Map();
  const general = new Set(rows.filter((row) => !row.claimed && !row.channels.length).map((row) => row.categoryId));
  for (const categoryId of general) maps.set(categoryId, await liveMap(categoryId, null, 8, own).catch(() => new Map()));
  const exclusive = rows.filter((row) => row.linked && !row.claimed && row.progress < 1 && row.channels.length);
  const cards = await channelCards([...new Set(exclusive.flatMap((row) => row.channels))], own);
  for (const row of exclusive) {
    const map = maps.get(row.categoryId) || new Map();
    for (const slug of row.channels) {
      const card = cards.get(slug);
      if (card?.live && (!card.categories.length || card.categories.includes(row.categoryId))) {
        map.set(slug, { channelId: card.channelId, livestreamId: card.livestreamId, login: slug, viewers: card.viewers });
      }
    }
    maps.set(row.categoryId, map);
  }
  for (const row of rows) {
    const live = maps.get(row.categoryId);
    row.live = live ? row.channels.filter((slug) => live.has(slug)) : [];
    row.live.sort((left, right) => (live.get(right).viewers || 0) - (live.get(left).viewers || 0));
  }
  return { rows, maps, claimed };
}

export function kickOpen(rows, picked) {
  return order(rows, picked);
}

// preferId — дроп, выбранный пользователем: пробуем его первым, пока его можно набирать.
export async function kickTarget(rows, picked, maps, skip, preferId = "", own = true) {
  const wanted = preferId ? order(rows, picked).find((row) => row.id === preferId) : null;
  if (wanted) {
    const live = await firstVerified(wanted, maps, skip, own);
    if (live) return { row: wanted, live };
  }
  return pickTarget(rows, picked, maps, skip, own);
}

export async function kickViewer(token) {
  await loadClientToken();
  return (await viewerToken([token], false)).viewer;
}

// Любой живой эфир вообще: нужен, когда фармить нечего, а кейсу аккаунта ещё нужны минуты.
// Канал берём из общего списка эфиров, а числовые id — из карточки: по UUID Kick минуты не считает.
export async function kickAnyLive(own = true, seed = "") {
  const body = await getJson(`${WEB}/livestreams?limit=20&sort=viewer_count_desc`, "", own).catch(() => null);
  const slugs = [];
  for (const stream of body?.data?.livestreams || []) {
    const slug = stream.channel?.slug || stream.channel?.username;
    if (slug) slugs.push(slug);
    if (slugs.length >= 8) break;
  }
  if (!slugs.length) return null;
  // Аккаунты не должны садиться все на один и тот же топовый канал: точку входа сдвигаем по нику.
  let hash = 0;
  for (const char of String(seed || "")) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const start = hash % slugs.length;
  const order = [...slugs.slice(start), ...slugs.slice(0, start)];
  for (const slug of order) {
    const card = await channelCard(slug, own);
    if (card?.live) return { channelId: card.channelId, livestreamId: card.livestreamId, login: slug };
  }
  return null;
}

// Кейс этого аккаунта, которому ещё нужны минуты. id пустой — аккаунт браузера.
export async function kickCaseNeed(id = "") {
  const { kickCases, kick } = await chrome.storage.local.get(["kickCases", "kick"]);
  // Тумблер выключен — кейсы не открываются, значит и минуты им не нужны.
  if (kickCases?.enabled === false) return null;
  const accounts = kickCases?.accounts || {};
  const data = await readAccounts();
  const key = String(id || data.kick.active || "current");
  // Активный аккаунт мог разойтись с живой кукой: тогда верим логину, который проверил майнер.
  const user = String(kick?.user || "").toLowerCase();
  const byUser = user
    ? Object.values(accounts).find((entry) => String(entry?.login || "").toLowerCase() === user)
    : null;
  // Порядок: явный id, затем более свежий из двух — запись живого аккаунта (liveId пишет проход
  // кейсов) и логин, который проверил майнер. state.user устаревает, если проверка не удалась,
  // а liveId — если аккаунт в браузере сменили уже после прохода.
  const liveId = String(kickCases?.liveId || "");
  const live = liveId ? accounts[liveId] : null;
  const liveAt = Number(kickCases?.liveIdAt) || 0;
  const userAt = Number(kick?.userAt) || 0;
  const entry = id
    ? accounts[String(id)]
    : ((byUser && userAt > liveAt) ? byUser : live) || byUser || accounts[key] || accounts.current;
  const now = Date.now();
  const rows = (entry?.items || []).filter((row) => row.status !== "claimed" && !row.claimedAt
    // Окно кончилось — минуты этому кейсу больше не нужны.
    && (!row.endsAt || row.endsAt > now)
    // Считаем только условия про минуты просмотра: другие минутами не двигаются.
    && (!row.type || row.type === "watch_time_minutes")
    && row.threshold > 0 && row.progress < row.threshold);
  return rows[0] || null;
}

// Любой живой эфир категории: пара для сокета просмотра. Так же ищет канал основной майнер,
// когда у соло-игры нет дропов, — параллельный аккаунт берёт эфир отсюда.
export async function kickCategoryLive(categoryId, own = true) {
  if (!categoryId) return null;
  const map = await liveMap(categoryId, null, 1, own).catch(() => new Map());
  const live = [...map.values()][0];
  if (!live) return null;
  // Числовой id трансляции: список отдаёт UUID, по нему Kick минуты не считает.
  const card = await channelCard(live.login, own);
  if (!card?.live) return null;
  return { channelId: card.channelId, livestreamId: card.livestreamId, login: live.login };
}

// Канал всё ещё в эфире и в нужной категории. Kick не ответил — считаем, что да.
export async function kickStillLive(login, categoryId, own = true) {
  const card = await channelCard(login, own);
  if (!card) return true;
  if (!card.live) return false;
  // Без категории (соло-эфир, эфир «на кейс») проверяем только то, что канал в эфире.
  if (categoryId && card.categories.length && !card.categories.includes(categoryId)) return false;
  return true;
}

function notePing(login) {
  chrome.storage.local.set({ kickPing: { at: Date.now(), login } }).catch(() => {});
}

export function stopWatch() {
  clearTimeout(timer);
  timer = 0;
  if (session?.ws) {
    session.ws.onclose = null;
    try {
      session.ws.close();
    } catch {
      // Сокет уже закрыт.
    }
  }
  session = null;
}

function startWatch(viewer, live) {
  stopWatch();
  const ws = new WebSocket(`wss://websockets.kick.com/viewer/v1/connect?token=${encodeURIComponent(viewer)}`);
  const mine = { ws, channelId: live.channelId, livestreamId: live.livestreamId, login: live.login, beat: 0, sentAt: Date.now(), dead: false, opened: false, failed: false };
  session = mine;
  learnVod(live.login, live.livestreamId);
  const loop = () => {
    if (session !== mine || ws.readyState !== WebSocket.OPEN) return;
    mine.beat += 1;
    ws.send(JSON.stringify(mine.beat % 2 === 0
      ? { type: "ping" }
      : { type: "channel_handshake", data: { message: { channelId: mine.channelId } } }));
    if (Date.now() - mine.sentAt >= watchEvery() && mine.livestreamId) {
      mine.sentAt = Date.now();
      ws.send(JSON.stringify(watchMessage(mine.channelId, mine.livestreamId)));
      notePing(mine.login);
    }
    timer = setTimeout(loop, 13000 + Math.floor(Math.random() * 6000));
  };
  ws.onopen = () => {
    mine.opened = true;
    // Сразу заявляем просмотр, чтобы прогресс шёл без ожидания первой минуты.
    ws.send(JSON.stringify({ type: "channel_handshake", data: { message: { channelId: mine.channelId } } }));
    if (mine.livestreamId) {
      ws.send(JSON.stringify(watchMessage(mine.channelId, mine.livestreamId)));
      mine.sentAt = Date.now();
      notePing(mine.login);
    }
    timer = setTimeout(loop, 13000);
  };
  ws.onclose = () => {
    if (session === mine) {
      mine.dead = true;
      if (!mine.opened) mine.failed = true;
      clearTimeout(timer);
    }
  };
  ws.onerror = () => {
    mine.dead = true;
    if (!mine.opened) mine.failed = true;
  };
}

function alive(login) {
  return session && !session.dead && session.ws.readyState <= WebSocket.OPEN && session.login === login;
}

export async function kickTick() {
  // Изменение настроек посреди тика не теряется: после него сразу идёт ещё один проход.
  if (ticking) {
    again = true;
    return readKick();
  }
  ticking = true;
  let done;
  running = new Promise((resolve) => {
    done = resolve;
  });
  try {
    return await run();
  } catch (error) {
    if (error === STALE) return readKick();
    const state = await readKick();
    const text = error?.message || String(error);
    const expired = /HTTP 401/.test(text);
    if (expired) {
      stopWatch();
      await closeKickTab();
    } else if (state.enabled && state.watching?.login && !/timeout|timed out|aborted/i.test(text)) {
      // 403/WAF или сеть: пока API молчит, вкладка продолжает набирать время.
      // Просто медленный ответ (таймаут) вкладку не открывает: фоновый сокет при этом жив.
      await ensureKickTab(state.watching.login).catch(() => {});
    }
    return save({
      ...state,
      phase: expired ? "need-login" : "error",
      message: expired ? mark("kickNeedLogin") : text,
      watching: expired ? null : state.watching,
      log: push(state, text.slice(0, 120)),
    });
  } finally {
    ticking = false;
    done();
    if (again) {
      again = false;
      kickTick();
    }
  }
}

// ---- Непрерывный фарм одной игры ----
// Сокет на любой живой эфир игры: прогресса дропа тут нет, минуты идут на кейсы и баллы.
// Канал и «канал ещё в эфире» — те же kickCategoryLive/kickStillLive, что у параллельных аккаунтов.
// Эфира игры нет — null без stopWatch: решает вызывающий, иначе сокет «на кейс» рвался бы каждый проход.
async function beginSolo(viewer, name, categoryId) {
  const live = await kickCategoryLive(categoryId);
  if (!live) return null;
  startWatch(viewer, live);
  return {
    solo: true,
    dropId: "",
    name: name || live.login,
    game: name || "",
    login: live.login,
    current: 0,
    required: 0,
    exclusive: false,
    image: "",
    campaignImage: "",
  };
}

// Фармить нечего, но у аккаунта есть кейс с недобранными минутами: смотрим любой живой эфир,
// минуты кейса Kick считает по любому просмотру.
async function beginCase(viewer) {
  const row = await kickCaseNeed();
  if (!row) return null;
  const live = await kickAnyLive(true, "main");
  if (!live) {
    stopWatch();
    return null;
  }
  startWatch(viewer, live);
  return {
    case: true,
    dropId: "",
    name: row.name,
    game: "Kick",
    login: live.login,
    current: row.progress,
    required: row.threshold,
    exclusive: false,
    image: "",
    campaignImage: "",
  };
}

async function run() {
  const state = await readKick();
  if (!state.enabled) {
    stopWatch();
    await closeKickTab();
    return save({ ...state, phase: "idle", message: "", watching: null });
  }
  const candidates = await readToken();
  if (!candidates.length) {
    stopWatch();
    await closeKickTab();
    return save({ ...state, phase: "need-login", message: mark("kickNeedLogin"), user: "", userAt: 0, watching: null, queue: [] });
  }
  const mine = epoch;
  const fresh = () => {
    if (mine !== epoch) throw STALE;
  };
  const failedBefore = Boolean(session?.failed);
  const { token, viewer } = await workingToken(candidates);
  // Логин проверяем каждый проход: при ручном входе и неудавшемся syncCurrent в состоянии
  // остаётся прежний ник, и кейсы открывались бы за чужой аккаунт.
  const checked = await userName(token).catch(() => "");
  const user = checked || state.user || "";
  // Момент проверки: kickCaseNeed сравнивает его с моментом записи liveId в кейсах и верит свежему.
  const userAt = checked ? Date.now() : Number(state.userAt) || 0;
  fresh();

  const account = await activeAccount("kick").catch(() => null);
  const linkKey = account?.id || user;
  const [campaigns, progress, blocks] = await Promise.all([
    getJson(`${WEB}/drops/campaigns`, token),
    getJson(`${WEB}/drops/progress`, token).catch(() => ({ data: [] })),
    linkBlocks(linkKey),
  ]);
  fresh();
  // Чёрный список активного аккаунта Kick вместо общего.
  const settings = await readSettingsFor("kick");
  const everything = mergeQueue(campaigns?.data, progress?.data, blocks);
  const picked = pickedGames(settings);
  let games = gameList(everything);
  // Непрерывный фарм одной игры: всё остальное (выбор, автомайнинг, чёрный список) не рассматривается.
  const solo = String(settings.soloKick || "").trim().toLowerCase();
  const rows = solo
    ? everything.filter((row) => row.game.toLowerCase() === solo)
    : settings.autoAll
      ? everything.filter((row) => !isBlocked(settings, row.game))
      : everything.filter((row) => picked.has(row.game.toLowerCase()));
  // Категорию игры для соло-просмотра присылают кампании, даже если аккаунт к игре не привязан.
  // Когда кампании кончились, остаётся последняя известная.
  // Кампании выбранной игры: имя и категорию берём из них, а сохранённые — только если это та же игра.
  // Иначе после смены игры в попапе майнер продолжал бы смотреть старую категорию.
  const soloRow = solo ? everything.find((row) => row.game.toLowerCase() === solo) : null;
  const sameSolo = String(state.soloGame || "").toLowerCase() === solo;
  const soloName = solo ? (soloRow?.game || (sameSolo && state.soloGame) || settings.soloKick) : "";
  // Категории помним по игре: вернулись к прежней игре без кампаний — она снова находится.
  const book = { ...(state.soloCategories || {}) };
  if (soloRow) book[solo] = soloRow.categoryId;
  // Состояние прежних версий хранило одну категорию: засеваем карту, чтобы соло не встало после обновления.
  else if (sameSolo && state.soloCategory) book[solo] = state.soloCategory;
  // Категорию запоминает и попап при выборе игры: тогда соло работает, даже когда кампании кончились.
  if (solo && !book[solo] && Number(settings.soloKickCat)) book[solo] = Number(settings.soloKickCat);
  const soloCategory = solo ? (soloRow?.categoryId || book[solo] || 0) : 0;
  const soloCategories = Object.fromEntries(Object.entries(book).slice(-30));

  let log = state.log;
  // В историю — ник, а если Kick его не отдал, то id аккаунта в браузере: пустой строки там быть не должно.
  // Сам state.user остаётся только настоящим ником: по нему кейсы ищут запись аккаунта.
  const who = user || accountLabel(account);
  await claimReady(token, everything, blocks, linkKey, true, async (row) => {
    log = push({ log }, mark("kickClaimed", { name: row.name }));
    await addHistory({ kind: "drop", platform: "kick", account: who, name: row.name, game: row.game, image: row.image });
  });
  // Отказ в claim только что снял привязку: список игр должен это показать сразу.
  games = gameList(everything);
  // Для смены аккаунтов: кампания, которую видели незакрытой, теперь забрана целиком.
  const byCampaign = new Map();
  for (const row of everything.filter((item) => item.linked)) {
    byCampaign.set(row.campaignId, (byCampaign.get(row.campaignId) ?? true) && row.claimed);
  }
  const wasOpen = new Set(state.openIds || []);
  for (const [campaignId, closed] of byCampaign) {
    if (closed && wasOpen.has(campaignId)) await noteCampaignDone("kick");
  }
  const openIds = [...byCampaign].filter(([, closed]) => !closed).map(([campaignId]) => campaignId);

  // Обычные дропы: верх списка эфиров категории. Эксклюзивные: карточки их каналов напрямую,
  // потому что список категории у Kick неполный (serpias стримил Minecraft, но в список не попал).
  const maps = new Map();
  const general = new Set(rows.filter((row) => !row.claimed && !row.channels.length).map((row) => row.categoryId));
  for (const categoryId of general) {
    maps.set(categoryId, await liveMap(categoryId).catch(() => new Map()));
  }
  const exclusive = rows.filter((row) => row.linked && !row.claimed && row.progress < 1 && row.channels.length);
  // Смотрит аккаунт браузера: куки уходят вместе с запросом, как и раньше.
  const cards = await channelCards([...new Set(exclusive.flatMap((row) => row.channels))], true);
  for (const row of exclusive) {
    const map = maps.get(row.categoryId) || new Map();
    for (const slug of row.channels) {
      const card = cards.get(slug);
      if (card?.live && (!card.categories.length || card.categories.includes(row.categoryId))) {
        map.set(slug, { channelId: card.channelId, livestreamId: card.livestreamId, login: slug, viewers: card.viewers });
      }
    }
    maps.set(row.categoryId, map);
  }
  for (const row of rows) {
    const live = maps.get(row.categoryId);
    row.live = live ? row.channels.filter((slug) => live.has(slug)) : [];
    // Больше зрителей раньше: такой эфир реже внезапно заканчивается.
    row.live.sort((left, right) => (live.get(right).viewers || 0) - (live.get(left).viewers || 0));
  }
  const open = order(rows, picked);
  // Выбор пользователя: клик по дропу в попапе. Держится, пока дроп можно набирать; иначе идёт обычная очередь.
  const preferId = (await readKick()).preferDropId || "";
  const preferRow = preferId ? open.find((row) => row.id === preferId) : null;
  const preferLive = preferRow && !(state.watching?.dropId === preferRow.id && alive(state.watching.login))
    ? await firstVerified(preferRow, maps)
    : null;
  const current = state.watching && open.find((row) => row.id === state.watching.dropId);
  let watching = null;
  const keep = (row) => ({
    ...state.watching,
    current: row.current,
    required: row.required,
    image: row.image,
    campaignImage: row.campaignImage,
  });
  const begin = async (row, live) => {
    fresh();
    startWatch(viewer, live);
    log = push({ log }, mark("kickWatching", { login: live.login }));
    return {
      dropId: row.id,
      name: row.name,
      game: row.game,
      login: live.login,
      current: row.current,
      required: row.required,
      exclusive: row.channels.length > 0,
      image: row.image,
      campaignImage: row.campaignImage,
    };
  };
  // Текущий канал перепроверяем каждый проход: стример мог сменить игру, а сокет при этом жив.
  let skip = "";
  // Сторож тишины: ошибок нет, а минуты на сервере не растут (так было с UUID вместо id и с каналом,
  // ушедшим в другую игру). 8 минут без роста: меняем канал. Опять стоит: подключаем вкладку с плеером.
  let stall = state.stall || null;
  let stalled = false;
  // Сторож следит за минутами дропа. У соло-эфира и эфира «на кейс» счётчика дропа нет вовсе,
  // поэтому для них он молчит: иначе каждые 8 минут ложное «минуты стоят» и через 16 — вкладка с плеером.
  const plainWatch = Boolean(state.watching && !state.watching.solo && !state.watching.case);
  if (!plainWatch) stall = null;
  if (plainWatch) {
    const row = rows.find((item) => item.id === state.watching.dropId);
    const units = row ? row.current : null;
    if (!stall || stall.dropId !== state.watching.dropId || (units != null && units > stall.units)) {
      stall = { dropId: state.watching.dropId, units: units ?? 0, since: Date.now(), strikes: 0 };
    } else if (Date.now() - stall.since >= STALL_MS) {
      stalled = true;
      stall = { ...stall, since: Date.now(), strikes: (stall.strikes || 0) + 1 };
      log = push({ log }, mark("kickStalled", { login: state.watching.login, n: Math.round(STALL_MS / 60000) }));
    }
  }
  const stillHere = async (row) => {
    if (!alive(state.watching?.login)) return false;
    if (stalled && (stall.strikes || 0) < 2) {
      skip = state.watching.login;
      stopWatch();
      return false;
    }
    const card = await channelCard(state.watching.login);
    const ok = !card || (card.live && (!card.categories.length || card.categories.includes(row.categoryId)));
    if (!ok) {
      skip = state.watching.login;
      log = push({ log }, mark("kickLeftCategory", { login: state.watching.login, game: row.game }));
      stopWatch();
    }
    return ok;
  };
  // Уже запущенный соло- или кейс-сокет держим на том же канале: перезапуск каждый проход стоил бы
  // набранных минут (событие просмотра уходит только у сокета, прожившего минуту).
  // Возвращает готовое состояние наблюдения или null, если сокет мёртв, канал ушёл или нужда пропала.
  const keepSolo = async () => {
    const item = state.watching;
    if (!solo || !item?.solo || !item.login || !alive(item.login)) return null;
    if (!(await kickStillLive(item.login, soloCategory))) return null;
    return { ...item, game: item.game || soloName };
  };
  const keepCase = async () => {
    const item = state.watching;
    if (!item?.case || !item.login || !alive(item.login)) return null;
    const row = await kickCaseNeed();
    if (!row) return null;
    if (!(await kickStillLive(item.login, 0))) return null;
    return { ...item, name: row.name, current: row.progress, required: row.threshold };
  };
  // Соло: эфир игры важнее кейса. Эфира нет — держим уже идущий сокет «на кейс», а новый
  // открываем только если его нет: раньше beginSolo закрывал сокет, и кейс перезапускался каждый проход.
  const soloOrCase = async () => (await beginSolo(viewer, soloName, soloCategory))
    || (await keepCase())
    || (await beginCase(viewer));
  // Игра из приоритета важнее текущего дропа другой игры (как у Twitch): как только у неё есть живой
  // канал, переключаемся, а не досматриваем текущий до конца.
  const upgrade = current && !preferRow && !picked.has(current.game.toLowerCase())
    && open.some((row) => picked.has(row.game.toLowerCase()))
    ? await pickTarget(open.filter((row) => picked.has(row.game.toLowerCase())), picked, maps, "")
    : null;
  // Фармить нечего — держим то, что уже смотрим.
  const idle = !open.length && !preferRow;
  const held = idle ? (solo ? await keepSolo() : await keepCase()) : null;
  if (held) {
    watching = held;
  } else if (idle && !solo && state.watching?.case) {
    // Кейс набран или окно кончилось: сокет закрываем, иначе он продолжал бы считать минуты.
    stopWatch();
  } else if (preferRow && state.watching?.dropId === preferRow.id && await stillHere(preferRow)) {
    watching = keep(preferRow);
  } else if (preferRow && preferLive) {
    watching = await begin(preferRow, preferLive);
  } else if (upgrade) {
    watching = await begin(upgrade.row, upgrade.live);
  } else if (current && !preferRow && await stillHere(current)) {
    watching = keep(current);
  } else if (open.length) {
    const target = await pickTarget(rows, picked, maps, skip);
    if (target) {
      watching = await begin(target.row, target.live);
    } else {
      // Дроп есть, но живого канала нет: держим уже запущенный сокет, а не пересоздаём его каждый проход.
      const kept = solo ? await keepSolo() : await keepCase();
      if (kept) {
        watching = kept;
      } else if (solo) {
        // У дропа игры нет живого канала: сначала другой эфир этой игры, потом кейс.
        watching = await soloOrCase();
      } else {
        // Кейсу минуты всё равно нужны — смотрим любой эфир.
        watching = await beginCase(viewer);
      }
    }
    if (!watching) stopWatch();
  } else if (solo) {
    // Дропов этой игры нет или их каналы офлайн: смотрим любой её эфир. Если и эфиров игры нет,
    // фармить нечего — тогда годится любой эфир ради кейса (явное требование: «фармим кейс на любом стриме»).
    watching = await soloOrCase();
    if (!watching) stopWatch();
  } else if (await kickCaseNeed()) {
    // Дропов нет вовсе, но кейсу аккаунта нужны минуты: годится любой эфир.
    watching = await beginCase(viewer);
  } else {
    stopWatch();
  }
  // Дроп, который выбрали, набран или забран: выбор снимаем.
  const keepPrefer = preferRow ? preferId : "";

  if (!watching) {
    await closeKickTab();
  } else if (session?.opened && !session.dead) {
    await closeKickTab();
  } else if (failedBefore || session?.failed) {
    await ensureKickTab(watching.login).catch(() => {});
    watching = { ...watching, via: "tab" };
  }
  // Сменили канал, а минуты всё равно стоят: смотрим настоящим плеером во вкладке, пока не пойдут.
  if (watching && stall && stall.dropId === watching.dropId && (stall.strikes || 0) >= 2) {
    await ensureKickTab(watching.login).catch(() => {});
    watching = { ...watching, via: "tab" };
  } else if (watching && stall && (stall.strikes || 0) === 0 && session?.opened && !session.dead) {
    await closeKickTab();
  }
  if (mine !== epoch) {
    // Аккаунт сменили, пока шёл проход: его сокет новому аккаунту не нужен.
    stopWatch();
    throw STALE;
  }
  if (!(await readKick()).enabled) {
    stopWatch();
    await closeKickTab();
    return save({ ...state, phase: "idle", message: "", watching: null });
  }
  const unlinked = rows.find((row) => !row.linked && !row.claimed);
  let phase = "all-claimed";
  let message = mark("kickAllDone");
  if (watching) {
    phase = "watching";
    message = "";
  } else if (solo) {
    // Соло-игра выбрана, а живых эфиров нет: про выбор игр тут говорить нечего.
    phase = "no-channel";
    // Категории нет — Kick не ищет её по названию, поэтому просим выбрать игру в списке заново.
    message = soloCategory
      ? mark("soloOffline", { game: soloName || settings.soloKick })
      : mark("soloNoCategory", { game: soloName || settings.soloKick });
  } else if (!settings.autoAll && !picked.size) {
    phase = "pick-game";
    message = mark("kickPick");
  } else if (open.length) {
    phase = "no-channel";
    message = mark("kickNoLive");
  } else if (unlinked) {
    phase = "not-linked";
    message = mark("kickNotLinked", { name: unlinked.game });
  }
  return save({
    ...state, phase, message, user, userAt, watching, games, queue: rows, log, preferDropId: keepPrefer, openIds,
    soloCategory, soloGame: solo ? soloName : "", soloCategories,
    // Отсчёт тишины начинается с первого прохода, где дроп смотрится.
    // Соло-эфир и эфир «на кейс» счётчика дропа не имеют — сторож для них выключен.
    stall: !watching || watching.solo || watching.case ? null
      : stall && stall.dropId === watching.dropId ? stall
        : { dropId: watching.dropId, units: watching.current || 0, since: Date.now(), strikes: 0 },
    linkUrl: unlinked?.connectUrl || `${SITE}/drops/campaigns`,
  });
}

// Клик по дропу Kick в попапе: фармить именно его, как выбор дропа у Twitch.
export async function watchKickDrop(id) {
  const state = await readKick();
  stopWatch();
  const row = (state.queue || []).find((item) => item.id === String(id));
  // Карточка сверху переключается сразу, а не после следующего прохода.
  const watching = row && row.linked && !row.claimed
    ? {
      dropId: row.id,
      name: row.name,
      game: row.game,
      login: row.channels.length ? (row.live || [])[0] || "" : state.watching?.login || "",
      current: row.current,
      required: row.required,
      exclusive: row.channels.length > 0,
      image: row.image,
      campaignImage: row.campaignImage,
    }
    : state.watching;
  const next = await save({ ...state, preferDropId: String(id || ""), watching });
  kickTick();
  return next;
}

// Смена аккаунта Kick: прежняя очередь и канал к новому не относятся.
export async function resetKickAccount() {
  epoch += 1;
  const state = await readKick();
  stopWatch();
  await closeKickTab();
  cardCache.clear();
  await save({
    ...state, user: "", userAt: 0, watching: null, queue: [], games: [], stall: null, preferDropId: "", openIds: [],
    phase: "idle", message: "",
  }, { force: true });
  kickTick();
}

export async function setKickEnabled(enabled) {
  const state = await readKick();
  if (!enabled) stopWatch();
  const next = await save({ ...state, enabled }, { force: true });
  kickTick();
  return next;
}

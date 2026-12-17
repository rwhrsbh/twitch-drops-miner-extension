// Одновременный фарм остальных аккаунтов Kick (режим «Все сразу»).
//
// Kick принимает запросы по Bearer-токену из заголовка, куки браузера ему не нужны: поэтому каждый
// сохранённый аккаунт фармит параллельно по своему токену. На аккаунт один сокет «просмотра» ради дропа
// и до двух сокетов на каналы баллов. Активным аккаунтом (под которым залогинен браузер) по-прежнему
// занимается lib/kick.js.
import { accountLabel, readAccounts } from "./accounts.js";
import { FEATURES } from "./constants.js";
import { addHistory } from "./history.js";
import { kickAnyLive, kickCaseNeed, kickCategoryLive, kickOpen, kickPlan, kickStillLive, kickTarget, kickViewer } from "./kick.js";
import { cleanKickChannels, pointsPass } from "./kickpoints.js";
import { createWatchers } from "./kicksocket.js";
import { readPoints } from "./points.js";
import { forAccount, readSettings } from "./settings.js";
import { sideLog } from "./sidelog.js";
import { journalAdd } from "./journal.js";

const KEY = "kickSide";
const STALL_MS = 8 * 60 * 1000;
const TICK_STALE = 4 * 60 * 1000;
const pings = new Map();
const watchers = createWatchers(notePing);
// Записи в хранилище по очереди: пинги шести аккаунтов и конец прохода не затирают друг друга.
let writing = Promise.resolve();

function queued(job) {
  writing = writing.then(job).catch(() => {});
  return writing;
}

// Время пинга пишется сразу, а не в конце общего прохода, иначе на экране оно отстаёт на минуты.
function notePing(key) {
  pings.set(key, Date.now());
  if (!key.endsWith(":drop")) return;
  const id = key.slice(0, -":drop".length);
  queued(async () => {
    const all = await readKickSide();
    if (!all[id]) return;
    all[id] = { ...all[id], lastPing: pings.get(key) || all[id].lastPing };
    await chrome.storage.local.set({ [KEY]: all });
  });
}
let tickingAt = 0;
// Клик по дропу пришёл посреди прохода: после него сразу идёт ещё один.
let again = false;

export async function readKickSide() {
  return (await chrome.storage.local.get(KEY))[KEY] || {};
}

async function clear() {
  watchers.stopAll();
  pings.clear();
  if (Object.keys(await readKickSide()).length) await chrome.storage.local.set({ [KEY]: {} });
  return {};
}

function bearer(account) {
  const raw = (account.cookies || []).find((item) => item.name === "session_token")?.value || "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function farm(account, rawSettings, previous, pointsOn) {
  // Чёрный список этого аккаунта вместо общего.
  const settings = forAccount(rawSettings, account);
  const now = Date.now();
  const dropKey = `${account.id}:drop`;
  const pointsPrefix = `${account.id}:p:`;
  // preferDropId — дроп, который пользователь выбрал кликом в очереди этого аккаунта.
  const preferId = previous?.preferDropId || "";
  const base = { login: account.login, watching: null, queue: [], updatedAt: now, preferDropId: preferId };
  const token = bearer(account);
  if (!token) return { ...base, phase: "need-login" };
  const picked = new Set((account.picked || []).map((name) => String(name).toLowerCase()));
  // Непрерывный фарм одной игры: выбор игр аккаунта и автомайнинг здесь не действуют.
  const solo = String(settings.soloKick || "").trim().toLowerCase();

  let watching = null;
  let rows = [];
  let stall = null;
  let phase = "pick-game";
  // Кейс этого аккаунта: если фармить нечего, он повод смотреть эфир и без выбранных игр.
  // В соло он тоже нужен: когда эфиров игры нет, минуты идут кейсу, как у основного аккаунта.
  const caseNeed = await kickCaseNeed(account.id);
  if (solo || settings.autoAll || picked.size || caseNeed) {
    const plan = await kickPlan(token, picked, settings, false, account.id);
    rows = plan.rows;
    for (const row of plan.claimed) {
      await addHistory({ kind: "drop", platform: "kick", account: accountLabel(account), name: row.name, game: row.game, image: row.image });
    }
    const open = kickOpen(rows, picked);
    const before = previous?.watching || null;
    const current = before && open.find((row) => row.id === before.dropId);
    // Категория и название соло-игры: у параллельного аккаунта кампаний может не быть вовсе,
    // тогда берём то, что запомнил основной майнер.
    let soloCategory = 0;
    let soloName = "";
    if (solo) {
      const row = rows.find((item) => item.categoryId);
      const main = (await chrome.storage.local.get("kick")).kick || {};
      const mine = String(main.soloGame || "").toLowerCase() === solo;
      soloName = row?.game || (mine && main.soloGame) || settings.soloKick;
      // Категория из настроек: её сохраняет попап при выборе игры, когда кампаний у аккаунта нет.
      soloCategory = row?.categoryId || (mine && main.soloCategory) || Number(settings.soloKickCat) || 0;
    }
    // Минуты не растут 8 минут при живом сокете: меняем канал.
    let skip = "";
    stall = previous?.stall || null;
    if (current) {
      if (!stall || stall.dropId !== current.id || current.current > stall.units) {
        stall = { dropId: current.id, units: current.current, since: now };
      } else if (now - stall.since >= STALL_MS) {
        skip = before.login;
        stall = { ...stall, since: now };
      }
    }
    const socket = watchers.get(dropKey);
    const wanted = preferId && preferId !== before?.dropId && open.some((row) => row.id === preferId);
    // Игра из приоритета важнее текущего дропа другой игры (как у Twitch и у основного аккаунта).
    const upgrade = current && !wanted && !picked.has(current.game.toLowerCase())
      && open.some((row) => picked.has(row.game.toLowerCase()))
      ? await kickTarget(open.filter((row) => picked.has(row.game.toLowerCase())), picked, plan.maps, "", "", false)
      : null;
    // Соло-эфир и эфир «на кейс» держим тем же сокетом: перезапуск каждую минуту стоил бы минут.
    // Эфир «на кейс» и соло-эфир держим, только пока фармить нечего: появившийся дроп важнее.
    if (!solo && !open.length && before?.case && !skip && !wanted && watchers.alive(dropKey) && socket?.login === before.login
      && await kickStillLive(before.login, 0, false)) {
      if (caseNeed) {
        watching = { ...before, name: caseNeed.name, current: caseNeed.progress, required: caseNeed.threshold };
      } else {
        // Кейс набран или окно кончилось: сокет закрываем сразу, а не на следующем проходе.
        watchers.close(dropKey);
      }
    } else if (solo && !open.length && before?.solo && !skip && !wanted && watchers.alive(dropKey) && socket?.login === before.login
      && await kickStillLive(before.login, soloCategory, false)) {
      watching = { ...before };
    } else if (current && !skip && !wanted && !upgrade && watchers.alive(dropKey) && socket.login === before.login
      && await kickStillLive(before.login, current.categoryId, false)) {
      watching = { ...before, current: current.current, required: current.required, image: current.image, campaignImage: current.campaignImage };
    } else {
      const target = upgrade || (open.length ? await kickTarget(rows, picked, plan.maps, skip, preferId, false) : null);
      if (target) {
        watchers.open(dropKey, await kickViewer(token), target.live);
        watching = {
          dropId: target.row.id,
          name: target.row.name,
          game: target.row.game,
          login: target.live.login,
          current: target.row.current,
          required: target.row.required,
          exclusive: target.row.channels.length > 0,
          image: target.row.image,
          campaignImage: target.row.campaignImage,
        };
        stall = { dropId: target.row.id, units: target.row.current, since: now };
      } else if (solo) {
        // Дроп ждёт канала, а соло-сокет жив: держим его, иначе он пересоздавался бы каждый проход
        // и событие просмотра не успевало бы уйти.
        const kept = before?.solo && watchers.alive(dropKey) && socket?.login === before.login
          && await kickStillLive(before.login, soloCategory, false);
        // Дропов игры нет или их каналы офлайн: смотрим любой её эфир.
        const live = kept ? null : await kickCategoryLive(soloCategory, false);
        // Эфира игры нет, а кейсу аккаунта нужны минуты: уже идущий сокет «на кейс» держим,
        // иначе смотрим любой эфир — так же поступает основной аккаунт.
        const keptCase = !kept && !live && caseNeed && before?.case && watchers.alive(dropKey)
          && socket?.login === before.login && await kickStillLive(before.login, 0, false);
        if (kept) {
          watching = { ...before };
        } else if (live) {
          watchers.open(dropKey, await kickViewer(token), live);
          watching = {
            solo: true,
            dropId: "",
            name: soloName,
            game: soloName,
            login: live.login,
            current: 0,
            required: 0,
            exclusive: false,
            image: "",
            campaignImage: "",
          };
        } else if (keptCase) {
          watching = { ...before, name: caseNeed.name, current: caseNeed.progress, required: caseNeed.threshold };
        } else if (caseNeed) {
          const any = await kickAnyLive(false, account.login);
          if (any) {
            watchers.open(dropKey, await kickViewer(token), any);
            watching = {
              case: true,
              dropId: "",
              name: caseNeed.name,
              game: "Kick",
              login: any.login,
              current: caseNeed.progress,
              required: caseNeed.threshold,
              exclusive: false,
              image: "",
              campaignImage: "",
            };
          } else {
            watchers.close(dropKey);
          }
        } else {
          watchers.close(dropKey);
        }
      } else if (caseNeed) {
        // Дроп ждёт канала, а сокет «на кейс» жив — держим его по той же причине.
        const kept = before?.case && watchers.alive(dropKey) && socket?.login === before.login
          && await kickStillLive(before.login, 0, false);
        if (kept) {
          watching = { ...before, name: caseNeed.name, current: caseNeed.progress, required: caseNeed.threshold };
        } else {
          // Дропов нет, но кейсу аккаунта нужны минуты: смотрим любой живой эфир.
          const live = await kickAnyLive(false, account.login);
          if (live) {
            watchers.open(dropKey, await kickViewer(token), live);
            watching = {
              case: true,
              dropId: "",
              name: caseNeed.name,
              game: "Kick",
              login: live.login,
              current: caseNeed.progress,
              required: caseNeed.threshold,
              exclusive: false,
              image: "",
              campaignImage: "",
            };
          } else {
            watchers.close(dropKey);
          }
        }
      } else {
        watchers.close(dropKey);
      }
    }
    if (watching) phase = "watching";
    else if (solo) phase = "no-channel";
    else if (open.length) phase = "no-channel";
    else if (rows.some((row) => !row.linked && !row.claimed)) phase = "not-linked";
    else phase = "all-claimed";
  } else {
    watchers.close(dropKey);
  }

  let points = null;
  if (pointsOn) {
    points = await pointsPass({
      token,
      viewer: () => kickViewer(token),
      channels: cleanKickChannels(account.points),
      dropLogin: watching?.login || "",
      previous: previous?.points || {},
      prefix: pointsPrefix,
      // Ник для истории (или id, если Kick его не отдал) и id — по нему ищется запись кейсов аккаунта.
      account: accountLabel(account),
      accountId: account.id,
      own: false,
    }, watchers).catch(() => previous?.points || null);
  } else {
    watchers.stopAll(pointsPrefix);
  }
  return { ...base, phase, watching, queue: rows, stall, points, lastPing: pings.get(dropKey) || 0 };
}

// Вызывается раз в минуту после прохода основного майнера Kick.
export async function kickSideTick() {
  if (tickingAt && Date.now() - tickingAt < TICK_STALE) return readKickSide();
  tickingAt = Date.now();
  try {
    const data = await readAccounts();
    const kick = (await chrome.storage.local.get("kick")).kick || {};
    const others = data.kick.list.filter((item) => item.id !== data.kick.active && !item.expired);
    if (data.rotate.mode !== "all" || kick.enabled === false || !data.kick.active || !others.length) return clear();
    const settings = await readSettings();
    const pointsOn = FEATURES.kickPoints && Boolean((await readPoints()).enabled);
    const previous = await readKickSide();
    const next = {};
    for (const account of others) {
      try {
        next[account.id] = await farm(account, settings, previous[account.id], pointsOn);
      } catch (error) {
        const text = String(error?.message || error);
        next[account.id] = {
          ...(previous[account.id] || {}),
          login: account.login,
          updatedAt: Date.now(),
          // 401/403: сохранённая сессия больше не действует.
          phase: /HTTP 40[13]/.test(text) ? "need-login" : "error",
          message: text.slice(0, 120),
        };
        if (next[account.id].phase === "need-login") {
          next[account.id].watching = null;
          watchers.stopAll(`${account.id}:`);
        }
      }
    }
    // Аккаунт убрали, сделали активным или его сессия умерла: его сокеты закрываем.
    for (const key of watchers.keys()) if (!next[key.split(":")[0]]) watchers.close(key);
    // Клик по дропу мог прийти, пока шёл проход: его выбор не теряем.
    const latest = await readKickSide();
    for (const id of Object.keys(next)) {
      if (latest[id] && latest[id].preferDropId !== previous[id]?.preferDropId) next[id].preferDropId = latest[id].preferDropId || "";
    }
    await queued(async () => {
      for (const [id, entry] of Object.entries(next)) {
        entry.lastPing = pings.get(`${id}:drop`) || entry.lastPing || 0;
        entry.log = sideLog(previous[id], entry);
        await journalAdd("kick", entry.log, { who: entry.login, side: true });
      }
      await chrome.storage.local.set({ [KEY]: next });
    });
    return next;
  } finally {
    tickingAt = 0;
    if (again) {
      again = false;
      kickSideTick().catch(() => {});
    }
  }
}

// Клик по дропу в очереди параллельного аккаунта: фармить именно его.
export async function watchKickSideDrop(id, dropId) {
  const all = await readKickSide();
  if (!all[id]) return all;
  all[id] = { ...all[id], preferDropId: dropId };
  await chrome.storage.local.set({ [KEY]: all });
  if (tickingAt) again = true;
  else kickSideTick().catch(() => {});
  return all;
}

// Для тестов.
export function resetKickSide() {
  watchers.stopAll();
  pings.clear();
  tickingAt = 0;
  again = false;
}

// «Просмотр» канала Kick по WebSocket без видео: channel_handshake, ping и tracking.user.watch.livestream.
// Так набираются и минуты дропов, и баллы канала.

// Как у фронта Kick (декабрь 2026): событие просмотра идёт раз в interval секунд из
// /api/internal/settings/global (сейчас 120) и несёт vod_id эфира из /api/v2/channels/{slug}/info.
const SITE = "https://kick.com";
const WATCH_EVENT = "tracking.user.watch.livestream";
let every = 120000;
let everyAt = 0;
// livestreamId -> vod_id; пустая строка — запрос ещё идёт.
const vods = new Map();

async function getJson(url) {
  const response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(15000) });
  return response.ok ? response.json() : null;
}

// Интервал события просмотра в мс. Настройку Kick перечитываем раз в 10 минут, ответ не ждём.
export function watchEvery() {
  if (Date.now() - everyAt >= 10 * 60 * 1000) {
    everyAt = Date.now();
    getJson(`${SITE}/api/internal/settings/global`)
      .then((body) => {
        const seconds = Number(body?.events?.[WATCH_EVENT]?.interval);
        if (seconds > 0) every = seconds * 1000;
      })
      .catch(() => {});
  }
  return every;
}

// Узнать vod_id эфира заранее: событие без него фронт Kick не шлёт вовсе.
export function learnVod(login, livestreamId) {
  if (!login || !livestreamId || vods.has(livestreamId)) return;
  if (vods.size > 200) vods.delete(vods.keys().next().value);
  vods.set(livestreamId, "");
  getJson(`${SITE}/api/v2/channels/${encodeURIComponent(login)}/info`)
    .then((body) => {
      const live = body?.livestream;
      if (live && Number(live.id) === Number(livestreamId) && live.vod_id) vods.set(livestreamId, String(live.vod_id));
      else vods.delete(livestreamId);
    })
    .catch(() => vods.delete(livestreamId));
}

export function watchMessage(channelId, livestreamId) {
  const message = { name: WATCH_EVENT, channel_id: channelId, livestream_id: livestreamId };
  const vod = vods.get(livestreamId);
  if (vod) message.vod_id = vod;
  return { type: "user_event", data: { message } };
}
// Набор сокетов по ключам: у баллов и у параллельных аккаунтов их несколько сразу.
export function createWatchers(onWatch) {
  const sockets = new Map();

  function close(key) {
    const item = sockets.get(key);
    if (!item) return;
    clearTimeout(item.timer);
    item.ws.onclose = null;
    try {
      item.ws.close();
    } catch {
      // Сокет уже закрыт.
    }
    sockets.delete(key);
  }

  // card: { channelId, livestreamId, login } — числовые id из карточки канала.
  function open(key, viewer, card) {
    close(key);
    const ws = new WebSocket(`wss://websockets.kick.com/viewer/v1/connect?token=${encodeURIComponent(viewer)}`);
    const mine = { ws, timer: 0, beat: 0, sentAt: 0, dead: false, opened: false, livestreamId: card.livestreamId, login: card.login || "" };
    sockets.set(key, mine);
    learnVod(card.login, card.livestreamId);
    const send = (value) => ws.send(JSON.stringify(value));
    const handshake = () => send({ type: "channel_handshake", data: { message: { channelId: card.channelId } } });
    const watch = () => {
      mine.sentAt = Date.now();
      send(watchMessage(card.channelId, card.livestreamId));
      onWatch?.(key, mine);
    };
    const loop = () => {
      if (sockets.get(key) !== mine || ws.readyState !== WebSocket.OPEN) return;
      mine.beat += 1;
      if (mine.beat % 2) handshake();
      else send({ type: "ping" });
      if (Date.now() - mine.sentAt >= watchEvery()) watch();
      mine.timer = setTimeout(loop, 13000 + Math.floor(Math.random() * 6000));
    };
    ws.onopen = () => {
      mine.opened = true;
      handshake();
      watch();
      mine.timer = setTimeout(loop, 13000);
    };
    ws.onmessage = (event) => {
      if (typeof event.data === "string" && /^\s*(ping|\{"type":"ping")/.test(event.data)) send({ type: "pong" });
    };
    ws.onclose = () => {
      mine.dead = true;
      clearTimeout(mine.timer);
    };
    ws.onerror = () => {
      mine.dead = true;
    };
    return mine;
  }

  return {
    open,
    close,
    get: (key) => sockets.get(key) || null,
    has: (key) => sockets.has(key),
    keys: () => [...sockets.keys()],
    // Сокет жив и смотрит именно этот эфир (у нового эфира того же канала другой id).
    alive(key, livestreamId) {
      const item = sockets.get(key);
      return Boolean(item && !item.dead && item.ws.readyState <= WebSocket.OPEN && (livestreamId == null || item.livestreamId === livestreamId));
    },
    stopAll(prefix = "") {
      for (const key of [...sockets.keys()]) if (key.startsWith(prefix)) close(key);
    },
  };
}

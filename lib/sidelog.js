// Свежим строкам журнала основного аккаунта дописывается, чьи они: после смены аккаунта старые строки
// остаются в том же журнале. Строки старше минуты без имени не трогаем: чьи они, уже неизвестно.
export function signLog(log, who) {
  const edge = Date.now() - 60000;
  return (log || []).map((line) => (line.who === undefined && line.at >= edge ? { ...line, who: who || "" } : line));
}

// Журнал параллельного аккаунта: строка добавляется, только когда сменился канал, игра или состояние.
const LIMIT = 20;
const keyOf = (entry) => (entry?.watching
  ? `${entry.watching.login}|${entry.watching.game}`
  : `${entry?.phase || ""}|${entry?.message || ""}`);

export function sideLog(previous, next) {
  const log = previous?.log || [];
  if (previous && keyOf(previous) === keyOf(next)) return log;
  const row = {
    at: Date.now(),
    channel: next.watching?.login || "",
    game: next.watching?.game || "",
    phase: next.phase || "",
    message: next.message || "",
  };
  return [row, ...log].slice(0, LIMIT);
}

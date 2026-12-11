// Работа в фоне при закрытом браузере. Держит её разрешение "background": пока оно выдано, Chrome и Edge
// после закрытия последнего окна остаются в трее, и майнер продолжает фармить. Включается тумблером в
// настройках попапа (по умолчанию выключено, разрешение опциональное).
//
// Сработает ли это, решает и настройка самого браузера («Продолжать работу фоновых расширений и приложений
// после закрытия»), а прочитать её расширению нечем. Поэтому проверяем по факту:
// - будильник пришёл, а окон нет — значит, фон работает (aliveAt);
// - браузер стартовал заново (onStartup), а после последнего закрытия окон фон ни разу не отметился —
//   значит, браузер закрылся целиком (failedAt), и попап подсказывает, что включить.
const KEY = "bgMode";
const PERMISSION = { permissions: ["background"] };
// Отметку «окна есть» обновляем не чаще, чем раз в 5 минут: это всего лишь граница последней сессии.
const WINDOWED_GAP = 5 * 60 * 1000;

export async function bgAllowed() {
  try {
    return Boolean(await chrome.permissions?.contains?.(PERMISSION));
  } catch {
    return false;
  }
}

// Окон браузера нет: работаем в фоне. Вкладку в таком состоянии не открыть — chrome.tabs.create создал
// бы окно и выдернул браузер на экран, поэтому всё, что требует вкладку, ждёт, пока браузер откроют.
export async function headless() {
  if (!chrome.windows?.getAll) return false;
  try {
    const list = await chrome.windows.getAll();
    return list.every((item) => item.type === "devtools");
  } catch {
    return false;
  }
}

export async function readBg() {
  return (await chrome.storage.local.get(KEY))[KEY] || {};
}

async function writeBg(patch) {
  const next = { ...(await readBg()), ...patch };
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}

// Разрешение выдали: проверка начинается заново.
export async function bgGranted(now = Date.now()) {
  await chrome.storage.local.set({ [KEY]: { grantedAt: now } });
}

export async function bgRevoked() {
  await chrome.storage.local.remove(KEY);
}

// Минутный будильник.
export async function bgAlarm(now = Date.now()) {
  if (!(await bgAllowed())) return;
  const state = await readBg();
  if (await headless()) {
    if (now - (state.aliveAt || 0) >= 50000 || state.failedAt) await writeBg({ aliveAt: now, failedAt: 0 });
  } else if (now - (state.windowedAt || 0) >= WINDOWED_GAP) {
    await writeBg({ windowedAt: now });
  }
}

// Закрыли окно: если оно было последним, отмечаем время. Если браузер после этого не остался в фоне,
// следующий запуск это увидит.
export async function bgWindowClosed(now = Date.now()) {
  if (!(await bgAllowed())) return;
  if (await headless()) await writeBg({ closedAt: now });
}

// Новый запуск браузера. При работе в фоне процесс жив и onStartup не приходит, так что запуск после
// закрытия окон без единой отметки фона означает: браузер закрылся целиком.
export async function bgStartup(now = Date.now()) {
  if (!(await bgAllowed())) return;
  const state = await readBg();
  const closed = state.closedAt || 0;
  const failed = closed > (state.grantedAt || 0) && !((state.aliveAt || 0) >= closed);
  await writeBg({ closedAt: 0, failedAt: failed ? now : state.failedAt || 0 });
}

// Для попапа: off — выключено, waiting — включено, ещё не проверено, works — фон отметился,
// failed — браузер закрывался целиком.
export function bgStatus(allowed, state = {}) {
  if (!allowed) return "off";
  if (state.failedAt && !((state.aliveAt || 0) > state.failedAt)) return "failed";
  if (state.aliveAt) return "works";
  return "waiting";
}

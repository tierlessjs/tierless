// What may have changed the data without the page's gateway knowing: the user acts, here or
// in another tab; a message comes from the server, a worker or another tab; or the page
// writes without its session. No answer that was read ahead may be used after one of these
// (read-ahead.mts).

/** Called at each of them; by session socket. */
export const onNews = new Map<unknown, () => void>();
const news = (): void => { for (const tell of onNews.values()) tell(); };

/** A request the page makes without its session. If it writes, that is news. */
export async function pastSession<T>(method: string | undefined, answer: Promise<T>): Promise<T> {
  try { return await answer; } finally { if (!/^(get|head|options)$/i.test(method ?? "get")) news(); }
}

let watching = false;
/** Notice the user and the messages, from now on. */
export function watch(): void {
  if (watching) return;
  watching = true;
  for (const ev of ["pointerdown", "keydown", "input", "change", "click", "visibilitychange", "storage"]) addEventListener(ev, news, { capture: true, passive: true });

  // a listener of ours before the first one of the app
  const heard = (e: Event): void => { if (!onNews.has(e.currentTarget)) news(); };
  const { WebSocket, EventSource, BroadcastChannel, Worker, ServiceWorkerContainer } = globalThis, { addEventListener: add } = EventTarget.prototype;
  const first = (target: EventTarget, type: string): void => { if (!/^(open|close|error)$/.test(type)) add.call(target, type, heard); };
  for (const proto of [WebSocket, EventSource, BroadcastChannel, Worker, ServiceWorkerContainer].flatMap((C) => (C ? [C.prototype as EventTarget] : []))) {
    proto.addEventListener = function (type: string, ...rest: [any, any?]) { first(this, type); add.call(this, type, ...rest); };
    const on = Object.getOwnPropertyDescriptor(proto, "onmessage");  // a subclass that the app put in its place has none: see below
    if (on) Object.defineProperty(proto, "onmessage", { ...on, set(this: EventTarget, f: unknown) { first(this, "message"); on.set!.call(this, f); } });
  }
  // and for listeners we could not see being added: when they read the message. What a frame sends to
  // the window is no news: keycloak-js asks a frame of its own before every request
  const { get, ...rest } = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data")!;
  Object.defineProperty(MessageEvent.prototype, "data", { ...rest, get(this: MessageEvent) { if (this.target !== globalThis && !onNews.has(this.target)) news(); return get!.call(this) as unknown; } });
}

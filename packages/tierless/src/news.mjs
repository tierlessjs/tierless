// What may have changed the data without the page's gateway knowing: the user acts, here or
// in another tab; a message comes from the server or another tab; or the page writes without
// its session. No answer that was read ahead may be used after one of these (read-ahead.mts).
//
// Messages between the parts of a page are no news: there can be one for each thing it draws.
// Session replay (Sentry) has a worker answer each change, core-js runs React over a port of
// its own, keycloak-js asks a frame before every request.
import { INDEX_KEY } from "./adapt-cache.mjs";
import { isFrame } from "./transport.mjs";
/** Called at each of them; by session socket. */
export const onNews = new Map();
const news = () => { for (const tell of onNews.values())
    tell(); };
/** A request the page makes without its session. If it writes, that is news. */
export async function pastSession(method, answer) {
    try {
        return await answer;
    }
    finally {
        if (!/^(get|head|options)$/i.test(method ?? "get"))
            news();
    }
}
let watching = false;
/** Notice the user and the messages, from now on. */
export function watch() {
    if (watching)
        return;
    watching = true;
    for (const ev of ["pointerdown", "keydown", "input", "change", "click", "visibilitychange"])
        addEventListener(ev, news, { capture: true, passive: true });
    addEventListener("storage", (e) => { if (e.key !== INDEX_KEY)
        news(); });
    // a listener of ours before the first one of the app. Session frames are no news, on whichever socket
    const names = ["WebSocket", "EventSource", "BroadcastChannel", "ServiceWorkerContainer"], classes = globalThis;
    const heard = (e) => { if (!isFrame(e.data))
        news(); };
    for (const name of names) {
        const proto = classes[name]?.prototype, add = proto?.addEventListener; // a polyfill has its own
        if (!proto || !add)
            continue;
        const first = (target, type) => { if (!/^(open|close|error)$/.test(type))
            add.call(target, type, heard); };
        proto.addEventListener = function (type, ...rest) { first(this, type); add.call(this, type, ...rest); };
        const on = Object.getOwnPropertyDescriptor(proto, "onmessage"); // a subclass that the app put in its place has none: see below
        if (on?.set)
            Object.defineProperty(proto, "onmessage", { ...on, set(f) { first(this, "message"); on.set.call(this, f); } });
    }
    // and for listeners we could not see being added: when they read the message. By name, since
    // the app may have put something else in the place of the class
    const { get, ...rest } = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data");
    Object.defineProperty(MessageEvent.prototype, "data", { ...rest, get() { const data = get.call(this); if (names.includes(Object.prototype.toString.call(this.target).slice(8, -1)) && !isFrame(data))
            news(); return data; } });
}

// Learned read-ahead. Apps ask for data in chains: each read waits for the answer before
// it, one round trip per link. Which reads follow which is learned from the app's own test
// run. After that the gateway, which sits next to the backend, makes the following reads
// itself and sends their answers along, so they are there when the page asks.
//
//   recordRequests(exec, sink)     gateway, test run: one record per request of the page
//   learnReads(records)            offline: records -> rules (`tierless learn`)
//   readAhead(exec, rules, peer)   gateway: serves a page by the rules
//   earlyAnswers(peer, socket)     page: keeps early answers until it asks for them
//
// Nothing here is set per app. A wrong or outdated rule costs an unused read. It can't give
// the page another request's answer: an early answer is used once, for the exact address,
// with the same headers. It can be older than the page's own read would have been, by
// EARLY_MS at most, so whatever could have made a difference drops it: a write, something
// the user does, news from the server or another tab.
import { AUTH_FIELD, SESSION_AUTH_HEADER, applyRotation } from "./adapt-session-auth.mjs";
import { execReply } from "./host.mjs";
import { RawJsonBody } from "./transport.mjs";
import type { Exec, Peer, ResourceRequest } from "./types.mjs";

/** How long an early answer waits for the page to ask, in ms. */
export const EARLY_MS = 2000;
/** One request makes the gateway read this many addresses at most. */
const MOST = 50;
/** The browser keeps a copy of an answer with an ETag and only has it checked, which moves
 *  no body. An early answer moves it whole: worth a round trip up to this many bytes. */
const ETAG_BYTES = 50_000;

type Headers = Record<string, string>;
type Envelope = { status?: number; headers?: Headers; body?: unknown } & Record<string, unknown>;

const REST = /^api\.(get|post|put|patch|delete)$/;
const isRead = (name: string): boolean => name === "api.get";
const isWrite = (name: string): boolean => !/\.(get|head|options)$/.test(name);
/** It worked: 2xx, or 304 for "your copy is still right". */
const isOk = (env: Envelope | null): env is Envelope => typeof env?.status === "number" && ((env.status >= 200 && env.status < 300) || env.status === 304);
const headersOf = (args: unknown[]): Headers => (args[2] as { headers?: Headers } | undefined)?.headers ?? {};
const put = <V,>(m: Map<string, V[]>, k: string, v: V): void => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
const groupBy = <V,>(all: V[], key: (v: V) => string): Map<string, V[]> => { const m = new Map<string, V[]>(); for (const v of all) put(m, key(v), v); return m; };

/** The headers that say what is asked for, as one number. Left out: CSRF tokens, trace and
 *  request ids, the check of the browser's own copy, the sealed cookie (it changes when it
 *  is renewed), and empty ones. */
const ASIDE = new RegExp(`[cx]srf|trace|baggage|^b3$|^x-b3-|datadog|newrelic|request-?id|correlation|^if-none-match$|^${SESSION_AUTH_HEADER}$`, "i");
function headerHash(headers: Headers): number {
  const text = Object.entries(headers).filter(([k, v]) => v && !ASIDE.test(k)).map(([k, v]) => k.toLowerCase() + ":" + v).sort().join("\n");
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

// ---------------------------------------------------------------- addresses -----------
// Parts are kept exactly as they are written, so a filled-in address is byte-equal to the
// one the page asks for.

interface Address { segs: string[]; query: [string, string | null][] }
const cut = (s: string, at: string): [string, string] => { const i = s.indexOf(at); return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)]; };
const parse = (address: string): Address => {
  const [path, query] = cut(address, "?");
  return { segs: path.split("/"), query: query ? query.split("&").map((kv) => (kv.includes("=") ? cut(kv, "=") : [kv, null])) : [] };
};
/** Its parts by name: segments by position, query values by key. */
const partsOf = (a: Address): Map<string, string> => new Map([...a.segs.map((v, i): [string, string] => [String(i), v]), ...a.query.flatMap(([k, v]): [string, string][] => (v === null ? [] : [["?" + k, v]]))]);

const isId = (v: string): boolean => /^\d+$/.test(v) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(v) || (v.length >= 10 && /\d/.test(v) && /[a-z]/i.test(v));
/** Names for requests and pages that leave out the data they are about: what kind of request
 *  it is, `get /projects/ * /builds?page` without the spaces, and what kind of page, ` @/app#/projects/ *`. */
function namer(data: ReadRules["data"]) {
  const name = (start: string, segs: string[]): string => segs.slice(1).reduce((k, s) => k + "/" + (data[k + "/"]?.includes(s) ?? true ? s : "*"), start);
  return {
    kind: (method: string, path: string): string => { const a = parse(path); return method.slice(4) + " " + name("", a.segs) + (a.query.length ? "?" + a.query.map(([q]) => q).join("&") : ""); },
    on: (page: string): string => { const [path, hash] = cut(page, "#"); return " " + name("@", parse(path).segs) + name("#", parse(hash).segs); },
  };
}

/** The values around a request that a following address can be copied from: `request 3`,
 *  `page ?tab`, `page #1`. */
function around(a: Address, page: string): Map<string, string> {
  const [path, hash] = cut(page, "#");
  return new Map([["request ", a], ["page ", parse(path)], ["page #", parse(hash)]].flatMap(([from, x]) => [...partsOf(x as Address)].filter(([, v]) => v).map(([part, v]): [string, string] => [String(from) + part, v])));
}

/** Fill a rule's address in: `{place}` stands for the value there. Null if one is missing. */
const fill = (get: string, value: (place: string) => string | undefined): string | null => {
  let whole = true;
  const address = get.replace(/\{([^}]+)\}/g, (_, place: string) => { const v = value(place); whole &&= v !== undefined; return v ?? ""; });
  return whole ? address : null;
};

// Values inside an answer, by place: `answer [0].id`, and `answer @location` for the last
// part of a Location header, the id of what a write created.
const bodyOf = (env: Envelope): unknown => { try { return env.body instanceof RawJsonBody ? JSON.parse(env.body.text) : env.body; } catch { return undefined; } };
const created = (env: Envelope): string | undefined => env.headers?.location?.split("/").pop() || undefined;
const asPart = (v: unknown): string | undefined => { try { return (typeof v === "string" && v !== "" && v.length <= 200) || typeof v === "number" ? encodeURIComponent(v) : undefined; } catch { return undefined; } };
const valueAt = (env: Envelope, body: unknown, at: string): string | undefined => {
  if (at === "@location") return created(env);
  let v = body;
  for (const [, i, k] of at.matchAll(/\[(\d+)\]|([^.[\]]+)/g)) v = (v as Record<string, unknown> | null | undefined)?.[i ?? k];
  return asPart(v);
};
/** All of them, turned round: value -> places. Of a list only the first item: which other one
 *  a page opens is somebody's choice. Up to 300 values. */
function placesIn(env: Envelope): Map<string, string[]> {
  const m = new Map<string, string[]>();
  let left = 300;
  const walk = (v: unknown, at: string): void => {
    if (left <= 0 || v === null) return;
    if (Array.isArray(v)) walk(v[0], at + "[0]");
    else if (typeof v === "object") { for (const [k, x] of Object.entries(v)) if (!/[.[\]{}]/.test(k)) walk(x, at ? at + "." + k : k); }
    else { left--; const part = asPart(v); if (part) put(m, part, at); }
  };
  walk(bodyOf(env), "");
  const id = created(env);
  if (id) put(m, id, "@location");
  return m;
}

// ---------------------------------------------------------------- recording ------------

/** One request of a page, as the gateway saw it. */
export interface RequestRecord {
  /** The page load, and the request's place in it. */
  s: string; n: number;
  /** When it came and how long the backend took, in ms. */
  at: number; ms: number;
  name: string; path: string; page: string;
  /** The user acted, or news came from the server or another tab, since the request before. */
  prompted?: true;
  hdr: number; ok: boolean;
  /** The answer's size in characters, if it carried an ETag. */
  etag?: number;
  /** Parts of its address that earlier answers held: part -> [request n, place][]. */
  from?: Record<string, [number, string][]>;
  /** The places in its answer that hold a value. */
  has?: string[];
}

let pageLoads = 0;
/** Pass one page load's requests through and report each to `sink`. */
export function recordRequests(exec: Exec, sink: (r: RequestRecord) => void): Exec {
  const s = Date.now().toString(36) + "-" + pageLoads++;
  const answers: { n: number; places: Map<string, string[]> }[] = [];
  let count = 0;
  return async (req) => {
    if (req.page === undefined || !REST.test(req.name)) return exec(req);
    const at = Date.now(), t0 = performance.now(), n = count++, path = String(req.args[0]);
    const from: RequestRecord["from"] = {};
    for (const [part, v] of partsOf(parse(path))) {
      const hits = answers.flatMap((x) => (x.places.get(v) ?? []).slice(0, 8).map((p): [number, string] => [x.n, p]));
      if (hits.length) from[part] = hits;
    }
    let env: Envelope | null = null;
    try { return env = await exec(req) as Envelope; }
    finally {
      const ok = isOk(env), places = ok ? placesIn(env!) : undefined;
      sink({ s, n, at, ms: Math.round((performance.now() - t0) * 10) / 10, name: req.name, path, page: req.page, ...(req.prompted ? { prompted: true } : {}), hdr: headerHash(headersOf(req.args)), ok,
        ...(env?.headers?.etag ? { etag: env.body instanceof RawJsonBody ? env.body.text.length : 0 } : {}), ...(Object.keys(from).length ? { from } : {}),
        ...(places ? { has: [...places.values()].flat() } : {}) });
      if (places) { answers.push({ n, places }); if (answers.length > 20) answers.shift(); }
    }
  };
}

// ---------------------------------------------------------------- learning -------------

export interface ReadRules {
  /** The beginnings of addresses after which data comes, and the words that are no data there. */
  data: Record<string, string[]>;
  /** What to read after each kind of request on each kind of page. Without the page: on
   *  pages the test run saw too little of. */
  after: Record<string, string[]>;
  /** For each kind of read, the kinds of requests that were always answered before a page
   *  asked for it. */
  waits: Record<string, string[]>;
}

/** A read that followed `t`: asked for after `t` was answered. */
interface Follower { t: RequestRecord; b: RequestRecord }
const loadsOf = (all: Follower[]): number => new Set(all.map((x) => x.t.s)).size;

/** Learn which reads follow which. A rule is kept if the page made exactly that read after
 *  at least `share` of the requests of that kind, seen on `loads` page loads or more. The
 *  search ends where the user acts or news comes in: a read after that has a reason of its
 *  own. It goes on past a write unless the read is one that waits for it. */
export function learnReads(records: RequestRecord[], { share = 0.8, loads = 3 }: { share?: number; loads?: number } = {}): ReadRules {
  const pageLoads = [...groupBy(records, (r) => r.s).values()];
  for (const load of pageLoads) load.sort((a, b) => a.n - b.n);
  const data: ReadRules["data"] = {};
  dataPlaces("", records.map((r) => [r.s, parse(r.path).segs]), loads, data);
  dataPlaces("@", records.map((r) => [r.s, parse(cut(r.page, "#")[0]).segs]), loads, data);
  dataPlaces("#", records.map((r) => [r.s, parse(cut(r.page, "#")[1]).segs]), loads, data);
  const names = namer(data), kinds = new Map(records.map((r) => [r, names.kind(r.name, r.path)])), kind = (r: RequestRecord): string => kinds.get(r)!;
  const large = new Set(records.filter((r) => (r.etag ?? 0) > ETAG_BYTES).map(kind));
  const first = alwaysFirst(pageLoads, kind, share);

  const seen = new Map<string, { t: RequestRecord; followers: Follower[] }[]>();
  for (const load of pageLoads) {
    let hdr: number | undefined;                                  // what this page's reads carry
    load.forEach((t, i) => {
      if (isRead(t.name)) hdr = t.hdr;
      if (!t.ok) return;
      const answered = t.at + t.ms, followers: Follower[] = [], wrote: RequestRecord[] = [];
      for (const b of load.slice(i + 1)) {
        if (b.prompted || b.path === t.path || b.at > answered + EARLY_MS) break;
        if (isWrite(b.name)) wrote.push(b);
        else if (b.ok && b.hdr === hdr && b.at >= answered - 1 && !large.has(kind(b)) && !wrote.some((w) => w.at + w.ms <= b.at && first.get(kind(b))?.has(kind(w)))) followers.push({ t, b });
      }
      for (const k of [kind(t), kind(t) + names.on(t.page)]) put(seen, k, { t, followers });
    });
  }
  const after: ReadRules["after"] = {}, waits: ReadRules["waits"] = {};
  for (const [name, all] of seen) {
    if (new Set(all.map((x) => x.t.s)).size < loads) continue;
    const found: { get: string; ms: number }[] = [];               // ms: how long after the answer pages asked
    for (const [k, reads] of groupBy(all.flatMap((x) => x.followers), (x) => kind(x.b))) {
      let rest = reads;
      while (rest.length) {
        const { get, explained } = commonAddress(k, rest), needs = [...get.matchAll(/\{answer ([^}]+)\}/g)].map((m) => m[1]);
        const could = needs.length ? all.filter((x) => needs.every((at) => x.t.has?.includes(at))) : all;   // an answer without the value names nothing to read
        if (loadsOf(explained) < loads || new Set(explained.map((x) => x.t)).size < share * could.length) break;
        found.push({ get, ms: explained.reduce((sum, x) => sum + x.b.at - x.t.at - x.t.ms, 0) / explained.length });
        waits[k] = [...first.get(k) ?? []];
        const done = new Set(explained);
        rest = rest.filter((x) => !done.has(x));
      }
    }
    after[name] = found.sort((a, b) => a.ms - b.ms).map((x) => x.get);
  }
  // a page's own list counts only where it differs from what holds on every page
  const same = (a: string[] = [], b: string[] = []): boolean => a.length === b.length && a.every((x) => b.includes(x));
  for (const [k, all] of seen) if (k !== kind(all[0].t) && same(after[k], after[kind(all[0].t)])) delete after[k];
  for (const [k, all] of seen) if (k === kind(all[0].t) && !after[k]?.length) delete after[k];
  return { data, after, waits };
}

/** Where addresses hold data: after these beginnings, half or more of the values look like
 *  ids. A word seen there on `loads` page loads or more is no data. */
function dataPlaces(start: string, rows: [load: string, segs: string[]][], loads: number, data: ReadRules["data"], d = 1): void {
  const by = groupBy(rows.filter(([, segs]) => d < segs.length), ([, segs]) => segs[d]), ids = [...by.keys()].filter(isId).length;
  let words = [...by.keys()];
  if (ids && ids * 2 >= by.size) {
    words = data[start + "/"] = words.filter((v) => !isId(v) && (v === "" || new Set(by.get(v)!.map(([load]) => load)).size >= loads));
    dataPlaces(start + "/*", rows.filter(([, segs]) => d < segs.length && !words.includes(segs[d])), loads, data, d + 1);
  }
  for (const w of words) dataPlaces(start + "/" + w, by.get(w)!, loads, data, d + 1);
}

/** For each kind of read, the kinds of requests that had been answered in at least `share`
 *  of the times a page had asked for one shortly before. */
function alwaysFirst(pageLoads: RequestRecord[][], kind: (r: RequestRecord) => string, share: number): Map<string, Set<string>> {
  const times = new Map<string, Map<string, { asked: number; answered: number }>>();
  for (const load of pageLoads) load.forEach((b, i) => {
    if (!isRead(b.name)) return;
    const before = new Map<string, boolean>();                    // kind -> every one of them had its answer
    for (let j = i - 1; j >= 0 && !load[j + 1].prompted; j--) {
      const x = load[j], since = b.at - x.at - x.ms;
      if (since < EARLY_MS) before.set(kind(x), (before.get(kind(x)) ?? true) && since >= -1);
    }
    let of = times.get(kind(b));
    if (!of) times.set(kind(b), (of = new Map()));
    for (const [k, was] of before) {
      let n = of.get(k);
      if (!n) of.set(k, (n = { asked: 0, answered: 0 }));
      n.asked++; if (was) n.answered++;
    }
  });
  return new Map([...times].map(([b, of]) => [b, new Set([...of].filter(([, n]) => n.answered >= share * n.asked).map(([k]) => k))]));
}

/** The address that explains most of these followers, all of one kind. Each of its parts is
 *  a constant, or copied from the request they follow, from the page's address or from the
 *  answer. An id can also be copied into a longer part: `?at=%2Fpart%2F{page 3}`. Where the
 *  kind has data, a constant is an id of the test run's own and explains nothing. */
function commonAddress(kind: string, followers: Follower[]): { get: string; explained: Follower[] } {
  let explained = followers;
  const shape = parse(followers[0].b.path), chosen = new Map<string, string>(), segs = kind.split("?")[0].split("/");
  for (const part of partsOf(shape).keys()) {
    const votes = new Map<string, Follower[]>();
    let data = false;
    for (const x of explained) {
      const v = partsOf(parse(x.b.path)).get(part)!, from = new Set(segs[Number(part)] === "*" ? [] : [v]);
      for (const [place, w] of around(parse(x.t.path), x.t.page)) {
        if (w === v) from.add(`{${place}}`);
        else if (isId(w) && v.includes(w)) from.add(v.replace(new RegExp(`(?<=^|[^A-Za-z0-9]|%[0-9A-Fa-f]{2})${w.replace(/[^\w-]/g, "\\$&")}(?![A-Za-z0-9])`, "g"), `{${place}}`));
      }
      for (const [n, at] of x.b.from?.[part] ?? []) if (n === x.t.n) from.add(`{answer ${at}}`);
      data ||= isId(v) || [...from].some((s) => s.includes("{") && !s.startsWith("{"));
      for (const s of from) put(votes, s, x);
    }
    // most votes; if equal, ids are copied and anything else is a constant
    const unlikely = (s: string): number => (s.includes("{") === data ? 0 : 1);
    const [best, by] = [...votes].sort((a, b) => b[1].length - a[1].length || unlikely(a[0]) - unlikely(b[0]))[0] ?? ["", []];
    chosen.set(part, best);
    explained = by;
  }
  const query = shape.query.map(([k, v]) => (v === null ? k : k + "=" + chosen.get("?" + k)));
  return { get: shape.segs.map((_, i) => chosen.get(String(i))).join("/") + (query.length ? "?" + query.join("&") : ""), explained };
}

// ---------------------------------------------------------------- the gateway ----------

/** Serve one page load by the rules. Once a request of the page has its answer, the reads
 *  that follow it are made here, and once those have theirs, the reads that follow them. The
 *  backend sees the reads in the order it would have seen them from the page: each is held
 *  until the answers are in that the page always had when it asked for it.
 *
 *  The page gets three messages. "ahead": these reads are being made; it goes out before the
 *  answers that would make the page ask for them. "early": the answer to one, or null if it
 *  failed. "late": something was written, so nothing announced before may answer a new
 *  request.
 *
 *  `changed` tells about a write that `exec` did not see. `done` hears how each early answer
 *  ended: how long the page waited for it, or undefined if it never asked. */
export function readAhead(exec: Exec, rules: ReadRules, peer: Peer, done?: (path: string, waited: number | undefined) => void): { exec: Exec; changed(): void } {
  interface Read { path: string; kind: string; page: string; tier: string; chain: Set<string> }
  const { kind: kindOf, on } = namer(rules.data), busy = new Map<string, number>();    // kinds of requests under way
  const count = (kind: string, by: number): void => { busy.set(kind, (busy.get(kind) ?? 0) + by); };
  const out = new Map<string, number>();                           // announced and not used or dropped yet: path -> n
  let held: Read[] = [], last = 0, headers: Headers | undefined;   // headers: what the page's reads carry
  const send = (msg: object, bin?: Uint8Array): Promise<{ waited?: number } | undefined> => peer.request(msg, bin).then((r) => r.obj as object, () => undefined);   // undefined: the page is gone
  const changed = (): void => { if (out.size) { out.clear(); void send({ type: "late" }); } };

  /** A request has its answer: hold the reads that follow it, and make those with nothing left to wait for. */
  const answered = (name: string, path: string, env: Envelope | null, { page, tier, chain }: Omit<Read, "path" | "kind">): void => {
    if (peer.closed()) return;
    const renewed = env?.[AUTH_FIELD] as { blob: string } | undefined;
    if (renewed && headers) headers = { ...headers, [SESSION_AUTH_HEADER]: renewed.blob };
    const kind = kindOf(name, path), reads = (headers && isOk(env) && (rules.after[kind + on(page)] ?? rules.after[kind])) || [];
    const values = around(parse(path), page);
    const body = reads.some((r) => r.includes("{answer ")) ? bodyOf(env!) : undefined;
    for (const get of reads) {
      const p = fill(get, (at) => (at.startsWith("answer ") ? valueAt(env!, body, at.slice(7)) : values.get(at)));
      if (p === null || chain.has(p) || chain.size > MOST || out.has(p) || held.some((r) => r.path === p)) continue;
      chain.add(p);
      held.push({ path: p, kind: kindOf("api.get", p), page, tier, chain });
    }
    const go: [number, Read][] = [];
    held = held.filter((r) => {
      if (rules.waits[r.kind]?.some((k) => busy.get(k))) return true;
      go.push([++last, r]); count(r.kind, 1); out.set(r.path, last);
      return false;
    });
    if (!go.length) return;
    void send({ type: "ahead", hdr: headerHash(headers!), get: go.map(([n, r]) => [n, r.path]) });
    for (const [n, r] of go) void make(n, r);
  };
  const make = async (n: number, r: Read): Promise<void> => {
    let env: Envelope | null = null;
    try { env = await exec({ op: "resource", tier: r.tier, name: "api.get", args: [r.path, undefined, { headers }], raw: true }) as Envelope; } catch { /* the page asks itself */ }
    count(r.kind, -1);
    answered("api.get", r.path, env, r);
    const { obj, bin } = isOk(env) ? execReply(env) : { obj: null, bin: undefined };
    const reply = await send({ type: "early", n, reply: obj }, bin);
    if (out.get(r.path) === n) out.delete(r.path);
    done?.(r.path, reply?.waited);
  };

  return { changed, exec: async (req) => {
    if (req.page === undefined || !REST.test(req.name)) { try { return await exec(req); } finally { if (isWrite(req.name)) changed(); } }
    const path = String(req.args[0]), kind = kindOf(req.name, path);
    if (isRead(req.name)) headers = Object.fromEntries(Object.entries(headersOf(req.args)).filter(([k]) => !/^if-none-match$/i.test(k)));
    held = req.prompted ? [] : held.filter((r) => r.path !== path);
    count(kind, 1);
    let env: Envelope | null = null;
    try { return env = await exec(req) as Envelope; }
    finally {
      count(kind, -1);
      if (isWrite(req.name)) changed();
      answered(req.name, path, env, { page: req.page, tier: req.tier, chain: new Set([path]) });
    }
  } };
}

// ---------------------------------------------------------------- the page -------------

type Reply = { obj: any; bin: Uint8Array | null };
const sessions = new Map<unknown, { late(): void; news(): void }>();   // by socket
/** The page wrote something without its session (adapt-auto's direct fetch). */
export const wroteElsewhere = (): void => { for (const s of sessions.values()) s.late(); };

/** Tell every session when the page may ask for something new: the user acts, or the app
 *  reads the `data` of a message that brings news from the server or another tab. Messages
 *  inside the page are no news: keycloak-js asks a frame of its own before every request. */
const CHANNEL = /WebSocket|EventSource|BroadcastChannel/;
let watching = false;
function watch(): void {
  if (watching) return;
  watching = true;
  const news = (): void => { for (const s of sessions.values()) s.news(); };
  for (const ev of ["pointerdown", "keydown", "input", "change"]) addEventListener(ev, news, { capture: true, passive: true });
  const { get, ...rest } = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data")!;
  Object.defineProperty(MessageEvent.prototype, "data", { ...rest, get(this: MessageEvent) { if (!sessions.has(this.target) && CHANNEL.test(Object.prototype.toString.call(this.target))) news(); return get!.call(this) as unknown; } });
}

/** The page's side of one session, once the gateway's hello says it records or reads ahead.
 *  `ask` is called for each request: `from` is what the gateway wants to know about it,
 *  `answer` the early answer, if there is one; null means it failed and the page asks. */
export function earlyAnswers(peer: Peer, socket: { addEventListener(type: "close", cb: () => void): void }): { ask(req: ResourceRequest): { from: { page: string; prompted?: true }; answer?: Promise<Reply | null> } } {
  interface Early { path: string; hdr: number; answer: Promise<Reply | null>; arrive(r: Reply | null): void; asked?: number; ended: Promise<void>; end(): void }
  const coming = new Map<number, Early>();                         // announced, not here yet
  const free = new Map<string, Early>();                           // by path: the page may still ask for it
  const end = (e: Early): void => { if (free.get(e.path) === e) free.delete(e.path); e.end(); };
  const late = (): void => { for (const e of [...free.values()]) end(e); };
  let prompted = false;
  sessions.set(socket, { late, news: () => { prompted = true; late(); } });
  watch();
  socket.addEventListener("close", () => { sessions.delete(socket); for (const e of coming.values()) e.arrive(null); });

  peer.on("late", () => { late(); return { obj: { type: "ok" } }; });
  peer.on("ahead", ({ hdr, get }: { hdr: number; get: [number, string][] }) => {
    for (const [n, path] of get) {
      let arrive!: Early["arrive"], ended!: Early["end"];
      const e: Early = { path, hdr, answer: new Promise((r) => { arrive = r; }), arrive: (r) => { arrive(r); }, ended: new Promise((r) => { ended = r; }), end: () => { ended(); } };
      coming.set(n, e); free.set(path, e);
      setTimeout(() => { end(e); }, EARLY_MS);
    }
    return { obj: { type: "ok" } };
  });
  peer.on("early", async ({ n, reply }: { n: number; reply: any }, bin) => {
    const e = coming.get(n)!, at = performance.now();
    coming.delete(n);
    if (reply?.value) await applyRotation(reply.value as object);  // a renewed cookie counts even if the answer is never used
    e.arrive(reply && { obj: reply, bin });
    await e.ended;
    return { obj: { type: "ok", ...(e.asked === undefined ? {} : { waited: Math.max(0, Math.round(at - e.asked)) }) } };
  });
  return {
    ask(req) {
      const from = { page: location.pathname + location.search + location.hash, ...(prompted ? { prompted: true as const } : {}) };
      prompted = false;
      const e = isRead(req.name) ? free.get(String(req.args[0])) : undefined;
      if (!e || e.hdr !== headerHash(headersOf(req.args))) return { from };
      e.asked = performance.now();
      end(e);
      return { from, answer: e.answer };
    },
  };
}

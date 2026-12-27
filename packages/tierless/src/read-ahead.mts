// Learned read-ahead. Apps ask for data in chains: each read waits for the answer before
// it, one round trip per link. Which reads follow which is learned from the app's own test
// run. After that the gateway, which sits next to the backend, makes the following reads
// itself and sends their answers along, so they are there when the page asks.
//
//   recordRequests(exec, sink)     gateway, test run: one record per request of the page
//   learnReads(records)            offline: records -> rules (`tierless learn`)
//   readAhead(rules)               gateway: serves pages by the rules
//   earlyAnswers(peer, socket)     page: keeps early answers until it asks for them
//
// Nothing here is set per app. A wrong or outdated rule costs an unused read. It can't give
// the page another request's answer: an early answer is used once, for the exact address,
// with the same headers. It can be older than the page's own read would have been, by
// EARLY_MS or so, and what may have made a difference drops it: the page has the answer to a
// write, to something it had asked before, or to a request that the tests did not see beside
// that read; the user does something; or a message comes (news.mts).
import { AUTH_FIELD, SESSION_AUTH_HEADER, applyRotation, cookieId, sameLogin } from "./adapt-session-auth.mjs";
import { execReply } from "./host.mjs";
import { onNews, watch } from "./news.mjs";
import { RawJsonBody } from "./transport.mjs";
import type { Exec, Peer, ResourceRequest } from "./types.mjs";

/** How long an early answer waits for the page to ask, in ms. A read that a page makes this
 *  long after an answer doesn't follow it: it waits for a timer, or an index. */
export const EARLY_MS = 1000;
/** So many reads are made ahead for a page at once, counting those it has no use for any more. */
const MOST = 50;
/** A rule has to hold this often, on this many page loads. */
const SHARE = 0.8, LOADS = 3;
/** What a page asks for within this time of an answer, in ms, it asks for at once. */
const AT_ONCE = 100;
/** After this many reads of a kind that were of no use, a page gets no more of them until it
 *  asks for one: it may be polling, or going through a list. After this many pages in a row
 *  that had no use for a rule, the rule rests. */
const ENOUGH = 10;

type Headers = Record<string, string>;
type Envelope = { status?: number; headers?: Headers; body?: unknown } & Record<string, unknown>;

const REST = /^api\.(get|post|put|patch|delete)$/;
const isRead = (name: string): boolean => name === "api.get";
const isWrite = (name: string): boolean => !/\.(get|head|options)$/.test(name);
/** It worked: 2xx, or 304 for "your copy is still right". */
const isOk = (env: Envelope | null): env is Envelope => typeof env?.status === "number" && ((env.status >= 200 && env.status < 300) || env.status === 304);
/** Not to be read ahead once this is known. Pages fetch an answer over 1 MB themselves
 *  (TIERLESS_BROWSE_OVER). Of one with an ETag the browser keeps a copy and only has it
 *  checked, which moves no body; moving it early is worth a round trip up to 50 kB. */
const isLarge = ({ headers, body }: Envelope): boolean => (body instanceof RawJsonBody ? body.text : typeof body === "string" ? body : "").length > (headers?.etag ? 50_000 : 1_000_000);
const headersOf = (args: unknown[]): Headers => (args[2] as { headers?: Headers } | undefined)?.headers ?? {};
const put = <V,>(m: Map<string, V[]>, k: string, v: V): void => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
const groupBy = <V,>(all: V[], key: (v: V) => string): Map<string, V[]> => { const m = new Map<string, V[]>(); for (const v of all) put(m, key(v), v); return m; };

/** The headers that say what is asked for and for whom, as one number. Left out: CSRF tokens,
 *  trace and request ids, the check of the browser's own copy, empty ones, and the sealed
 *  cookie, which is a new one after each renewal (`sameLogin`). */
const ASIDE = /[cx]srf|trace|baggage|^b3$|^x-b3-|datadog|newrelic|request-?id|correlation|^if-none-match$|^x-tierless-session-auth$/i;
function headerHash(headers: Headers): number {
  const text = Object.entries(headers).filter(([k, v]) => v && !ASIDE.test(k)).map(([k, v]) => k.toLowerCase() + ":" + v).sort().join("\n");
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

// ---------------------------------------------------------------- addresses -----------
// Parts are kept exactly as they are written, so a filled-in address is byte-equal to the
// one the page asks for.

/** `part` names a query value: its key, and its turn if the key is there more than once. */
interface Address { segs: string[]; query: { key: string; part: string; v: string | null }[] }
const cut = (s: string, at: string): [string, string] => { const i = s.indexOf(at); return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)]; };
const parse = (address: string): Address => {
  const [path, query] = cut(address, "?"), turns = new Map<string, number>();
  return { segs: path.split("/"), query: (query ? query.split("&") : []).map((kv) => {
    const [key, v] = kv.includes("=") ? cut(kv, "=") : [kv, null], turn = (turns.get(key) ?? 0) + 1;
    turns.set(key, turn);
    return { key, part: "?" + key + (turn > 1 ? " " + turn : ""), v };
  }) };
};
/** Its parts by name: segments by position, query values by key. */
const partsOf = (a: Address): Map<string, string> => new Map([...a.segs.map((v, i): [string, string] => [String(i), v]), ...a.query.flatMap(({ part, v }): [string, string][] => (v === null ? [] : [[part, v]]))]);

/** Numbers and UUIDs are ids wherever they are, also with an ending: `42.json`. */
const isSure = (v: string): boolean => /^\d+(\.[a-z]+)?$/i.test(v) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(v);
const isId = (v: string): boolean => isSure(v) || (v.length >= 10 && /\d/.test(v) && /[a-z]/i.test(v));
/** A query value with an id or a date of the test run's own in it. A number of up to 5 digits
 *  may as well be a page size. */
const isOwn = (v: string): boolean => v.split(/%[0-9a-f]{2}|[^\w-]/i).some((w) => w.length > 5 && (isId(w) || /^\d{4}-\d\d-\d\d/.test(w)));
/** A number of up to 5 digits in these is a size, not an id. */
const PAGING = /^\?\$?(limit|offset|page|per_?page|page_?(size|number)|size|skip|take|top|first|last|max|start|count)$/i;
/** Names for requests and pages that leave out the data they are about: what kind of request
 *  it is, `get /projects/ * /builds?page` without the spaces, and what kind of page, ` @/app#/projects/ *`. */
function namer(data: ReadRules["data"]) {
  const longest = Math.max(0, ...Object.keys(data).map((at) => at.length));   // nothing to look up past it, however long the address
  const words = (at: string): string[] | undefined => (at.length > longest ? undefined : data[at]);
  const name = (start: string, segs: string[]): string => segs.slice(1).reduce((at, s) => at + "/" + (words(at + "/")?.includes(s) === false ? "*" : s), start);
  return {
    kind: (method: string, address: string): string => {
      const a = parse(address), path = name("", a.segs);
      return method.slice(4) + " " + path + (a.query.length ? "?" + a.query.map(({ key, v }) => key + (v === null ? "!" : words(path + "?" + key)?.includes(v) ? "=" + v : "")).join("&") : "");
    },
    on: (page: string): string => { const [path, hash] = cut(page, "#"); return " " + name("@", parse(path).segs) + name("#", parse(hash).segs); },
  };
}

/** The values around a request that a following address can be copied from: `request 3`,
 *  `page ?tab`, `page #1`. */
function around(a: Address, page: string): Map<string, string> {
  const [path, hash] = cut(page, "#");
  return new Map([["request ", a], ["page ", parse(path)], ["page #", parse(hash)]].flatMap(([from, x]) => [...partsOf(x as Address)].filter(([, v]) => v).map(([part, v]): [string, string] => [String(from) + part, v])));
}

/** Fill a rule's address in: `{place}` stands for the value there. Null if there is none, or
 *  one that would make it another address: links can hold `..` or `&`. */
const PLACES = /\{((?:page|request|answer) [^}]*)\}/g;
const fill = (get: string, value: (place: string) => string | undefined): string | null => {
  let whole = true;
  const address = get.replace(PLACES, (_, place: string) => { const v = value(place); whole &&= v !== undefined && !/[/\\?#&\s]|^(\.|%2e){1,2}$/i.test(v); return v ?? ""; });
  return whole ? address : null;
};
const isCopy = (s: string): boolean => s.search(PLACES) >= 0;
const needsAnswer = (get: string): boolean => get.includes("{answer ");

// Values inside an answer, by place: `answer [0].id`, and `answer @location` for the last
// part of a Location header, the id of what a write created.
const bodyOf = (env: Envelope): unknown => { try { return env.body instanceof RawJsonBody ? JSON.parse(env.body.text) : env.body; } catch { return undefined; } };
const created = (env: Envelope): string | undefined => env.headers?.location?.split("/").pop() || undefined;
const asPart = (v: unknown): string | undefined => { try { return (typeof v === "string" && v !== "" && v.length <= 200) || typeof v === "number" ? encodeURIComponent(v) : undefined; } catch { return undefined; } };
const valueAt = (env: Envelope, body: unknown, at: string): string | undefined => {
  if (at === "@location") return created(env);
  let v = body;
  for (const [k] of at.matchAll(/[^.[\]]+/g)) v = (v as Record<string, unknown> | null | undefined)?.[k];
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
  /** The page had news (news.mts) since the request before: the user acted, or a message came. */
  prompted?: true;
  hdr: number; ok: boolean;
  /** Its answer is too large to be read ahead (isLarge). */
  large?: true;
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
  let count = 0, news = 0;
  return async (req) => {
    if (req.page === undefined || !REST.test(req.name)) return exec(req);
    const at = Date.now(), t0 = performance.now(), n = count++, path = String(req.args[0]), prompted = req.news !== news;
    news = req.news!;
    const from: RequestRecord["from"] = {};
    for (const [part, v] of partsOf(parse(path))) {
      const hits = answers.flatMap((x) => (x.places.get(v) ?? []).slice(0, 8).map((p): [number, string] => [x.n, p]));
      if (hits.length) from[part] = hits;
    }
    let env: Envelope | null = null;
    try { return env = await exec(req) as Envelope; }
    finally {
      const ok = isOk(env), places = ok ? placesIn(env!) : undefined;
      sink({ s, n, at, ms: Math.round((performance.now() - t0) * 10) / 10, name: req.name, path, page: req.page, ...(prompted ? { prompted } : {}), ok,
        hdr: headerHash(headersOf(req.args)),
        ...(env && isLarge(env) ? { large: true } : {}), ...(Object.keys(from).length ? { from } : {}),
        ...(places ? { has: [...places.values()].flat() } : {}) });
      if (places) { answers.push({ n, places }); if (answers.length > 20) answers.shift(); }
    }
  };
}

// ---------------------------------------------------------------- learning -------------

export interface ReadRules {
  /** The beginnings of addresses after which data comes, and the words that are no data there. */
  data: Record<string, string[]>;
  /** What to read after each kind of request on each kind of page. Without the page: on all others. */
  after: Record<string, string[]>;
  /** For each kind of read, the kinds of requests it does not wait for. On LOADS page loads or
   *  more they had no answer yet when the page made it, and it did not make it just after their
   *  answer SHARE of the times; or they only ever came after it, within EARLY_MS. Any other
   *  request, also one the tests never saw near it, may change its answer. Another look at
   *  something the page has had is a kind of its own: "again get /me". */
  beside: Record<string, string[]>;
}

/** A read that followed `t`: asked for after `t` was answered. */
interface Follower { t: RequestRecord; b: RequestRecord }
const gapOf = ({ t, b }: Follower): number => b.at - t.at - t.ms;
const loadsOf = (all: { s: string }[]): number => new Set(all.map((r) => r.s)).size;

/** Learn which reads follow which. A rule is kept if the page made exactly that read after
 *  SHARE of the requests of that kind, seen on LOADS page loads or more. The search ends
 *  where the user acts or news comes in: a read after that has a reason of its own. It goes on
 *  past a write unless the read is one that waits for it. After a save the page may pause on
 *  purpose, for an index to catch up: no rule if it did each time. */
export function learnReads(records: RequestRecord[]): ReadRules {
  const pageLoads = [...groupBy(records, (r) => r.s).values()];
  for (const load of pageLoads) load.sort((a, b) => a.n - b.n);
  const data: ReadRules["data"] = {};
  dataPlaces("", records.map((r) => ({ r, segs: parse(r.path).segs })), data);
  dataPlaces("@", records.map((r) => ({ r, segs: parse(cut(r.page, "#")[0]).segs })), data);
  dataPlaces("#", records.map((r) => ({ r, segs: parse(cut(r.page, "#")[1]).segs })), data);
  operations(records, data);
  const names = namer(data), kinds = new Map(records.map((r) => [r, names.kind(r.name, r.path)])), kind = (r: RequestRecord): string => kinds.get(r)!;
  const large = new Set(records.filter((r) => r.large).map(kind)), { free, saved } = neighbours(pageLoads, kind);

  const seen = new Map<string, { t: RequestRecord; followers: Follower[]; cut?: string }[]>();
  for (const load of pageLoads) {
    let hdr: number | undefined;                                  // what this page's reads carry
    load.forEach((t, i) => {
      if (isRead(t.name)) hdr = t.hdr;
      if (!t.ok) return;
      const answered = t.at + t.ms, followers: Follower[] = [], wrote: string[] = [];
      let cut: string | undefined;                                // the kind of a read that came at once, but after the test had clicked: no telling which it followed
      for (const b of load.slice(i + 1)) {
        if (b.prompted && b.at >= answered - 1 && b.at <= answered + AT_ONCE) cut = kind(b);
        if (b.prompted || (b.path === t.path && b.name === t.name) || b.at > answered + EARLY_MS) break;
        if (isWrite(b.name)) wrote.push(kind(b));
        else if (b.ok && b.hdr === hdr && b.at >= answered - 1 && !large.has(kind(b)) && wrote.every((w) => free.get(kind(b))!.has(w)) && !followers.some((x) => x.b.path === b.path)) followers.push({ t, b });
      }
      for (const k of [kind(t), kind(t) + names.on(t.page)]) put(seen, k, { t, followers, cut });
    });
  }
  const after: ReadRules["after"] = {}, beside: ReadRules["beside"] = {};
  for (const [name, all] of seen) {
    if (loadsOf(all.map((x) => x.t)) < LOADS) continue;
    const found: { get: string; ms: number }[] = [];               // ms: how long after the answer pages asked
    for (const [k, reads] of groupBy(all.flatMap((x) => x.followers), (x) => kind(x.b))) {
      const copied = new Set<string>();
      let rest = reads;
      while (rest.length) {
        const { get, explained } = commonAddress(k, rest, copied), needs = [...get.matchAll(PLACES)].flatMap(([, at]) => (at.startsWith("answer ") ? [at.slice(7)] : []));
        const could = all.filter((x) => x.cut !== k && needs.every((at) => x.t.has?.includes(at)));   // an answer without the value names nothing to read
        if (loadsOf(explained.map((x) => x.t)) < LOADS || explained.length < SHARE * could.length || explained.every((x) => saved.has(x.b) && gapOf(x) > AT_ONCE)) break;
        const gaps = explained.map(gapOf).sort((a, b) => a - b);
        found.push({ get, ms: gaps[gaps.length >> 1] });
        beside[k] = [...free.get(k)!];
        const done = new Set(explained);
        rest = rest.filter((x) => !done.has(x));
      }
    }
    after[name] = found.sort((a, b) => a.ms - b.ms).map((x) => x.get);
  }
  // a page's own list counts only where it differs from what holds on every page
  const same = (a: string[] = [], b: string[] = []): boolean => a.length === b.length && a.every((x) => b.includes(x));
  for (const [k, all] of seen) { const every = kind(all[0].t); if (same(after[k], k === every ? [] : after[every])) delete after[k]; }
  return { data, after, beside };
}

/** Where addresses hold data: after these beginnings there are numbers or UUIDs, or half or
 *  more of the values look like ids. A word seen there on LOADS page loads or more is no data. */
function dataPlaces(start: string, rows: { r: RequestRecord; segs: string[] }[], data: ReadRules["data"], d = 1): void {
  const by = groupBy(rows.filter(({ segs }) => d < segs.length), ({ segs }) => segs[d]);
  let words = [...by.keys()];
  const id = words.filter(isId).length * 2 >= by.size ? isId : isSure;
  if (words.some(id)) {
    words = data[start + "/"] = words.filter((v) => !id(v) && (v === "" || loadsOf(by.get(v)!.map((x) => x.r)) >= LOADS));
    dataPlaces(start + "/*", rows.filter(({ segs }) => !words.includes(segs[d])), data, d + 1);
  }
  for (const w of words) dataPlaces(start + "/" + w, by.get(w)!, data, d + 1);
}

/** Query values that name what is asked for: `?method=users.list`. There are two or more of
 *  them, each seen on LOADS page loads or more. */
function operations(records: RequestRecord[], data: ReadRules["data"]): void {
  const { kind } = namer(data), values = records.flatMap((r) => { const path = cut(cut(kind(r.name, r.path), " ")[1], "?")[0]; return parse(r.path).query.map(({ key, v }) => ({ r, at: path + "?" + key, v: v ?? "" })); });
  for (const [at, all] of groupBy(values, (x) => x.at)) {
    const words = [...groupBy(all, (x) => x.v)].filter(([v, of]) => v && !isId(v) && loadsOf(of.map((x) => x.r)) >= LOADS).map(([v]) => v);
    if (words.length > 1) data[at] = words;
  }
}

/** A kind of request, for ReadRules.beside. */
const lookOf = (kind: string, again: boolean): string => (again && kind.startsWith("get ") ? "again " + kind : kind);

/** What was asked for around each read, with no user action or news in between. `free`: for
 *  each kind of read, the kinds of requests it did not wait for (ReadRules.beside). `saved`:
 *  the reads after a write that the user had the page make. */
function neighbours(pageLoads: RequestRecord[][], kind: (r: RequestRecord) => string): { free: Map<string, Set<string>>; saved: Set<RequestRecord> } {
  // what a page had of a kind of request when it made a read. OLD: an answer from before AT_ONCE, which says nothing. LATER: it only asked afterwards
  const [LATER, OPEN, OLD, NEW] = [0, 1, 2, 3];
  const times = new Map<string, Map<string, { s: string; was: number }[]>>(), saved = new Set<RequestRecord>();
  for (const load of pageLoads) {
    const first = new Map<string, number>();                      // by path: when the page had its first answer
    for (const r of load) if (isRead(r.name)) first.set(r.path, Math.min(first.get(r.path) ?? Infinity, r.at + r.ms));
    const look = (r: RequestRecord): string => lookOf(kind(r), first.get(r.path)! < r.at);
    load.forEach((b, i) => {
      if (!isRead(b.name)) return;
      if (!times.has(kind(b))) times.set(kind(b), new Map());
      const had = new Map<string, number>(), met = new Set<string>();   // had, by kind: the most of one. met: of several looks at one address the last one counts
      let wrote = false, j = i - 1;
      for (; j >= 0 && !load[j + 1].prompted; j--) {
        const x = load[j], since = b.at - x.at - x.ms, k = look(x);
        wrote ||= isWrite(x.name);
        if (!met.has(k + x.path)) had.set(k, Math.max(had.get(k) ?? OPEN, since < -1 ? OPEN : since > AT_ONCE ? OLD : NEW));
        met.add(k + x.path);
      }
      if (wrote && load[j + 1].prompted) saved.add(b);
      for (const x of load.slice(i + 1)) { if (x.prompted || x.at - b.at - b.ms > EARLY_MS) break; if (!had.has(look(x))) had.set(look(x), LATER); }
      for (const [k, was] of had) put(times.get(kind(b))!, k, { s: b.s, was });
    });
  }
  const isFree = (all: { s: string; was: number }[]): boolean => {
    const open = all.filter((x) => x.was === OPEN), recent = all.filter((x) => x.was === NEW).length;
    return open.length ? loadsOf(open) >= LOADS && recent < SHARE * (recent + open.length) : loadsOf(all) >= LOADS && all.every((x) => x.was === LATER);
  };
  return { free: new Map([...times].map(([b, of]) => [b, new Set([...of].filter(([, all]) => isFree(all)).map(([k]) => k))])), saved };
}

/** The address that explains most of these followers, all of one kind. Each of its parts is
 *  a constant, or copied from the request they follow, from the page's address or from the
 *  answer. An id in one of the two addresses can also be copied into a longer part:
 *  `?at=%2Fpart%2F{page 3}`. An id of the test run's own is no constant: one where the kind
 *  has data, one in a query, or a number where an address found before (`copied`) has a copy. */
function commonAddress(kind: string, followers: Follower[], copied: Set<string>): { get: string; explained: Follower[] } {
  let explained = followers;
  const shape = parse(followers[0].b.path), chosen = new Map<string, string>(), segs = kind.split("?")[0].split("/");
  for (const part of partsOf(shape).keys()) {
    const votes = new Map<string, Follower[]>(), own = (v: string): boolean => (part.startsWith("?") ? isOwn(v) || (copied.has(part) && isId(v)) : segs[Number(part)] === "*");
    let data = false;
    for (const x of explained) {
      const v = partsOf(parse(x.b.path)).get(part)!, from = new Set(own(v) ? [] : [v]);
      for (const [place, w] of around(parse(x.t.path), x.t.page)) {
        const inside = !isId(w) ? v : v.replace(new RegExp(`(?<=^|[^\\w%.-]|%[0-9A-Fa-f]{2})${w.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`, "g"), `{${place}}`);
        if (w === v) from.add(`{${place}}`);
        else if (inside !== v) { from.add(inside); data = true; }
      }
      for (const [n, at] of x.b.from?.[part] ?? []) if (n === x.t.n) from.add(`{answer ${at}}`);
      data ||= isId(v) || isOwn(v);
      for (const s of from) put(votes, s, x);
    }
    // most votes; if equal, the id of what was just created, then a copy for an id or a date, and a constant for anything else
    const unlikely = (s: string): number => (s === "{answer @location}" ? 0 : isCopy(s) === (data && !PAGING.test(part)) ? 1 : 2);
    const [best, by] = [...votes].sort((a, b) => b[1].length - a[1].length || unlikely(a[0]) - unlikely(b[0]))[0] ?? ["", []];
    if (isCopy(best)) copied.add(part);
    chosen.set(part, best);
    explained = by;
  }
  const query = shape.query.map(({ key, part, v }) => (v === null ? key : key + "=" + chosen.get(part)));
  return { get: shape.segs.map((_, i) => chosen.get(String(i))).join("/") + (query.length ? "?" + query.join("&") : ""), explained };
}

// ---------------------------------------------------------------- the gateway ----------

/** One page load: its requests go through `exec`. `changed` tells about a write that `exec`
 *  did not see. `done` hears how each early answer ended: how long the page waited for it, or
 *  undefined if it was of no use. */
export type ReadAhead = (exec: Exec, peer: Peer, done?: (path: string, waited: number | undefined) => void) => { exec: Exec; changed(): void };

/** Serve pages by the rules. Once a request of a page has its answer, the reads that follow
 *  it are made here, and once those have theirs, the reads that follow them. Each is held
 *  while a request is under way that it waits for, for EARLY_MS at most.
 *
 *  An answer can put reads out of date that began before it: all of them if it is to a write
 *  or to something the page had asked before, since then it looks for a change; else those
 *  that wait for it. The page drops them when it gets that answer.
 *
 *  The page is sent three messages. "ahead": this read is being made; it goes out before the
 *  answer that would make the page ask for it, and says how much of the page's news the
 *  gateway knew of. "early": its answer, or null if there is none, and the reads this answer
 *  puts out of date. "late": these reads are out of date. */
export function readAhead(rules: ReadRules): ReadAhead {
  /** `n`: its place in the order of events. `at`: when it began. `change`: a write, or a read the page had an
   *  answer to before. `above`: the kinds of early reads that led to it. `leads`: where it
   *  leads, as far as that can be told without its answer. */
  interface Request { n: number; at: number; path: string; kind: string; change: boolean; page: string; tier: string; above: string[]; leads?: Set<string> }
  /** `by`: the kind of the request it follows, `get`: with this address. `behind`: the request it is held for. */
  interface Read extends Request { by: string; get: string; rule: string; behind?: Request }
  const { kind: kindOf, on } = namer(rules.data);
  const ruleAfter = (kind: string, page: string): string => { const here = kind + on(page); return here in rules.after ? here : kind; };
  /** The reads that follow a request. Before its answer is there, only those that need nothing from it. */
  const next = ({ path, kind, page }: Request, env?: Envelope): { path: string; get: string; rule: string }[] => {
    const after = ruleAfter(kind, page), reads = rules.after[after] ?? [], values = around(parse(path), page), body = env && reads.some(needsAnswer) ? bodyOf(env) : undefined;
    return reads.flatMap((get) => {
      const p = fill(get, (at) => (at.startsWith("answer ") ? env && valueAt(env, body, at.slice(7)) : values.get(at)));
      return p === null ? [] : [{ path: p, get, rule: after + " > " + get }];
    });
  };
  /** By rule: how many pages in a row had no use for its reads. That happens where they have
   *  other rights than the tests' user, or where the app has changed. From ENOUGH on it counts
   *  how often the rule came up, and one read in ENOUGH is made. */
  const idle = new Map<string, number>();
  /** Paths with a large answer (isLarge). */
  const large = new Set<string>();
  const rests = (rule: string): boolean => { const n = idle.get(rule) ?? 0; if (n < ENOUGH) return false; idle.set(rule, n + 1); return (n + 1) % ENOUGH > 0; };

  return (exec, peer, done) => {
    const busy = new Set<Request>();                                   // under way: the page's own, and those made here
    const out = new Set<Read>();                                       // read ahead, and not used or dropped yet
    const had = new Map<string, number>();                             // by path: when the page last had an answer
    const wasted = new Map<string, number>();                          // by kind: reads of no use since the page last asked for one
    let held: Read[] = [], making = 0, last = 0, news = 0, headers: Headers | undefined, cookie: string | undefined;   // headers: what the page's last read carried
    const send = (msg: object, bin?: Uint8Array): Promise<{ waited?: number } | undefined> => peer.request(msg, bin).then((r) => r.obj as object, () => undefined);
    /** Does `r` wait for `x`? Rows of a list don't wait for each other. And of the kind that a read follows, it waits only for one that may lead to the same address. */
    const waitsFor = (r: Read, x: Request): boolean => x.kind !== r.kind && !rules.beside[r.kind]?.includes(lookOf(x.kind, x.change)) && (x.kind !== r.by || needsAnswer(r.get) || (x.leads ??= new Set(next(x).map((y) => y.path))).has(r.path));
    /** Worth holding a read for. One that takes longer may be a long poll, or an export. */
    const isNew = (x?: Request): boolean => !!x && busy.has(x) && Date.now() - x.at < EARLY_MS;
    const outdated = (x: Request): Read[] => [...out].filter((r) => x.change || r.path === x.path || waitsFor(r, x));
    const drop = (old: Read[]): void => { if (!old.length) return; for (const r of old) out.delete(r); void send({ type: "late", old: old.map((r) => r.n) }); };
    const changed = (): void => { drop([...out]); };
    const call = async (req: ResourceRequest): Promise<Envelope> => {
      const env = await exec(req) as Envelope;
      cookie = (env?.[AUTH_FIELD] as { blob: string } | undefined)?.blob ?? cookie;   // any answer may renew it
      if (large.size > 1000) large.clear();
      if (env && isLarge(env)) large.add(String(req.args[0]));
      return env;
    };

    /** A request has its answer: hold the reads that follow it, and make those with nothing left to wait for. */
    const answered = (x: Request, env: Envelope | null): void => {
      if (peer.closed()) return;
      for (const { path, get, rule } of headers && isOk(env) ? next(x, env) : []) {
        if (held.length + making >= MOST || large.has(path) || had.get(path)! > x.n || [...held, ...busy, ...out].some((r) => r.path === path)) continue;
        const kind = kindOf("api.get", path);
        if (x.above.includes(kind) || wasted.get(kind)! >= ENOUGH || rests(rule)) continue;
        held.push({ n: ++last, at: 0, path, kind, change: had.has(path), page: x.page, tier: x.tier, above: [...x.above, kind], by: x.kind, get, rule });
      }
      held = held.filter((r) => {
        if (!isNew(r.behind)) r.behind = [...busy].find((x) => isNew(x) && waitsFor(r, x));
        if (r.behind) return true;
        r.at = Date.now(); busy.add(r); out.add(r); making++;
        void send({ type: "ahead", n: r.n, path: r.path, hdr: headerHash(headers!), who: cookieId(cookie), news });
        void make(r);
        return false;
      });
    };
    const make = async (r: Read): Promise<void> => {
      let env: Envelope | null = null, early: ReturnType<typeof execReply> | undefined;
      try { env = await call({ op: "resource", tier: r.tier, name: "api.get", args: [r.path, undefined, { headers: { ...headers, ...(cookie ? { [SESSION_AUTH_HEADER]: cookie } : {}) } }], raw: true, alone: true }); early = execReply(env); } catch { env = null; }
      busy.delete(r);
      const old = outdated(r), none = { type: "early", n: r.n, reply: null, old: [] };   // none: the page asks itself, since it failed or can't be sent
      answered(r, out.has(r) ? env : null);                            // one that was dropped starts nothing
      const reply = await send({ ...none, reply: early?.obj ?? null, old: old.map((x) => x.n) }, early?.bin) ?? await send(none);
      if (reply?.waited !== undefined) { had.set(r.path, ++last); wasted.delete(r.kind); idle.delete(r.rule); }
      else if (reply) {
        const n = wasted.get(r.kind) ?? 0, pages = idle.get(r.rule) ?? 0;
        wasted.set(r.kind, n + 1);
        if (!n && pages < ENOUGH) idle.set(r.rule, pages + 1);
      }
      out.delete(r); making--;
      done?.(r.path, reply?.waited);
    };

    return { changed, exec: async (req) => {
      news = req.news ?? news;
      if (req.page === undefined || !REST.test(req.name)) { try { return await exec(req); } finally { if (isWrite(req.name)) changed(); } }
      const path = String(req.args[0]), kind = kindOf(req.name, path), read = isRead(req.name), { "if-none-match": tag, ...sent } = headersOf(req.args);
      // The page has a copy and asks whether it is still right. If the next reads need a value
      // from it, the whole answer is fetched and compared here.
      const whole = tag !== undefined && rules.after[ruleAfter(kind, req.page)]?.some(needsAnswer);
      cookie = sent[SESSION_AUTH_HEADER];
      if (read) {
        headers = Object.fromEntries(Object.entries(sent).filter(([k, v]) => typeof v === "string" && k !== SESSION_AUTH_HEADER && !/^if-none-match$/i.test(k)));
        held = held.filter((r) => r.path !== path);
        if (had.size > 1000) had.clear();
        wasted.delete(kind);
      }
      const r: Request = { n: ++last, at: Date.now(), path, kind, change: !read || had.has(path), page: req.page, tier: req.tier, above: [] };
      busy.add(r);
      let env: Envelope | null = null;
      try {
        env = await call(whole ? { ...req, args: [path, req.args[1], { ...req.args[2] as object, headers: sent }] } : req);
        return whole && env.headers?.etag === tag ? { ...env, status: 304, body: "" } : env;
      } finally {
        busy.delete(r);
        if (read) had.set(path, ++last);
        drop(outdated(r));
        answered(r, env);
      }
    } };
  };
}

// ---------------------------------------------------------------- the page -------------

type Reply = { obj: any; bin: Uint8Array | null };

/** The page's side of one session, once the gateway's hello says it records or reads ahead.
 *  `ask` is called for each request: `from` is what the gateway wants to know about it,
 *  `answer` the early answer, if there is one; null means the page asks. */
export function earlyAnswers(peer: Peer, socket: { addEventListener(type: "close", cb: () => void): void }): { ask(req: ResourceRequest): { from: { page: string; news: number }; answer?: Promise<Reply | null> } } {
  /** `at`: when the answer came. `old`: the reads it puts out of date. */
  interface Early { n: number; path: string; hdr: number; who: string; answer: Promise<Reply | null>; arrive(r: Reply | null): void; at?: number; old: number[]; asked?: number; ended: Promise<void>; end(): void }
  const coming = new Map<number, Early>();                         // announced, not here yet
  const free = new Map<string, Early>();                           // by path: the page may still ask for it
  const end = (e: Early): void => { if (free.get(e.path) === e) free.delete(e.path); e.end(); };
  const late = (old?: number[]): void => { for (const e of free.values()) if (!old || old.includes(e.n)) end(e); };
  let news = 0;
  onNews.set(socket, () => { news++; late(); });
  watch();
  socket.addEventListener("close", () => { onNews.delete(socket); late(); for (const e of coming.values()) e.arrive(null); });

  peer.on("late", ({ old }: { old: number[] }) => { late(old); return { obj: { type: "ok" } }; });
  peer.on("ahead", ({ n, path, hdr, who, news: known }: { n: number; path: string; hdr: number; who: string; news: number }) => {
    let arrive!: Early["arrive"], over!: Early["end"];
    const e: Early = { n, path, hdr, who, old: [], answer: new Promise((r) => { arrive = r; }), arrive, ended: new Promise((r) => { over = r; }), end: over };
    coming.set(n, e); free.set(path, e);
    if (known !== news) end(e);                                    // it may have begun before the last of it
    return { obj: { type: "ok" } };
  });
  peer.on("early", async ({ n, reply, old }: { n: number; reply: any; old: number[] }, bin) => {
    const e = coming.get(n)!, at = e.at = Date.now();                // unlike performance.now it goes on while the computer sleeps
    coming.delete(n);
    e.old = old;
    setTimeout(() => { end(e); }, EARLY_MS);
    if (reply) await applyRotation(reply.value as object, e.who); // a renewed cookie counts even if the answer is never used
    const status = (reply?.value as Envelope | undefined)?.status ?? 0;
    const good = (status && status < 400) || status === 504;       // else it may have been too early to ask. A 504 has taken its time already
    e.arrive(good ? { obj: reply, bin } : null);
    await e.ended;
    return { obj: { type: "ok", ...(good && e.asked !== undefined ? { waited: Math.max(0, at - e.asked) } : {}) } };
  });
  return {
    ask(req) {
      const from = { page: location.pathname + location.search + (/^#!?\//.test(location.hash) ? location.hash : ""), news };
      const e = isRead(req.name) ? free.get(String(req.args[0])) : undefined;
      if (!e || Date.now() - (e.at ?? Infinity) > EARLY_MS || e.hdr !== headerHash(headersOf(req.args)) || !sameLogin(e.who)) return { from };
      e.asked = Date.now();
      end(e);
      return { from, answer: e.answer.then((r) => { if (r) late(e.old); return r; }) };
    },
  };
}

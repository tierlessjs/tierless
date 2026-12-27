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
// EARLY_MS or so, so what may have made a difference drops it: a write, once it is answered,
// something the user does, news from the server or another tab (news.mts), and a request
// that comes before it by what the tests showed (`waits`).
import { AUTH_FIELD, SESSION_AUTH_HEADER, applyRotation, cookieId, sameLogin } from "./adapt-session-auth.mjs";
import { execReply } from "./host.mjs";
import { onNews, watch } from "./news.mjs";
import { RawJsonBody } from "./transport.mjs";
/** How long an early answer waits for the page to ask, in ms. */
export const EARLY_MS = 1000;
/** One request makes the gateway read this many addresses at most. */
const MOST = 50;
/** A rule has to hold this often, on this many page loads. */
const SHARE = 0.8, LOADS = 3;
/** A read follows a request if the page makes it within this time of the answer, in ms. One
 *  that comes later waits for something else: a timer, or an index that has to catch up. */
const SOON = 500;
/** After a write at least one of them has to come within this time: a page that always waits
 *  longer may do so on purpose. */
const AT_ONCE = 100;
/** After this many reads in a row that no page had a use for, a rule rests. */
const ENOUGH = 10;
const REST = /^api\.(get|post|put|patch|delete)$/;
const isRead = (name) => name === "api.get";
const isWrite = (name) => !/\.(get|head|options)$/.test(name);
/** It worked: 2xx, or 304 for "your copy is still right". */
const isOk = (env) => typeof env?.status === "number" && ((env.status >= 200 && env.status < 300) || env.status === 304);
/** Not worth sending early. Pages fetch an answer over 1 MB themselves (TIERLESS_BROWSE_OVER).
 *  Of one with an ETag the browser keeps a copy and only has it checked, which moves no body;
 *  moving it early is worth a round trip up to 50 kB. */
const isLarge = ({ headers, body }) => (body instanceof RawJsonBody ? body.text : typeof body === "string" ? body : "").length > (headers?.etag ? 50_000 : 1_000_000);
const headersOf = (args) => args[2]?.headers ?? {};
const put = (m, k, v) => { const l = m.get(k); if (l)
    l.push(v);
else
    m.set(k, [v]); };
const groupBy = (all, key) => { const m = new Map(); for (const v of all)
    put(m, key(v), v); return m; };
/** The headers that say what is asked for and for whom, as one number. Left out: CSRF tokens,
 *  trace and request ids, the check of the browser's own copy, empty ones, and the sealed
 *  cookie, which is a new one after each renewal (`sameLogin`). */
const ASIDE = /[cx]srf|trace|baggage|^b3$|^x-b3-|datadog|newrelic|request-?id|correlation|^if-none-match$|^x-tierless-session-auth$/i;
function headerHash(headers) {
    const text = Object.entries(headers).filter(([k, v]) => v && !ASIDE.test(k)).map(([k, v]) => k.toLowerCase() + ":" + v).sort().join("\n");
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}
const cut = (s, at) => { const i = s.indexOf(at); return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)]; };
const parse = (address) => {
    const [path, query] = cut(address, "?"), turns = new Map();
    return { segs: path.split("/"), query: (query ? query.split("&") : []).map((kv) => {
            const [key, v] = kv.includes("=") ? cut(kv, "=") : [kv, null], turn = (turns.get(key) ?? 0) + 1;
            turns.set(key, turn);
            return { key, part: "?" + key + (turn > 1 ? " " + turn : ""), v };
        }) };
};
/** Its parts by name: segments by position, query values by key. */
const partsOf = (a) => new Map([...a.segs.map((v, i) => [String(i), v]), ...a.query.flatMap(({ part, v }) => (v === null ? [] : [[part, v]]))]);
/** Numbers and UUIDs are ids wherever they are, also with an ending: `42.json`. */
const isSure = (v) => /^\d+(\.[a-z]+)?$/i.test(v) || /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(v);
const isId = (v) => isSure(v) || (v.length >= 10 && /\d/.test(v) && /[a-z]/i.test(v));
/** A query value with an id or a date of the test run's own in it. A number of up to 5 digits
 *  may as well be a page size. */
const isOwn = (v) => v.split(/%[0-9a-f]{2}|[^\w-]/i).some((w) => w.length > 5 && (isId(w) || /^\d{4}-\d\d-\d\d/.test(w)));
/** Numbers in these are never ids. */
const PAGING = /^\?\$?(limit|offset|page|per_?page|page_?(size|number)|size|skip|take|top|first|last|max|start|count)$/i;
/** Names for requests and pages that leave out the data they are about: what kind of request
 *  it is, `get /projects/ * /builds?page` without the spaces, and what kind of page, ` @/app#/projects/ *`. */
function namer(data) {
    const longest = Math.max(0, ...Object.keys(data).map((at) => at.length)); // nothing to look up past it, however long the address
    const words = (at) => (at.length > longest ? undefined : data[at]);
    const name = (start, segs) => segs.slice(1).reduce((at, s) => at + "/" + (words(at + "/")?.includes(s) === false ? "*" : s), start);
    return {
        kind: (method, address) => {
            const a = parse(address), path = name("", a.segs);
            return method.slice(4) + " " + path + (a.query.length ? "?" + a.query.map(({ key, v }) => key + (v === null ? "!" : words(path + "?" + key)?.includes(v) ? "=" + v : "")).join("&") : "");
        },
        on: (page) => { const [path, hash] = cut(page, "#"); return " " + name("@", parse(path).segs) + name("#", parse(hash).segs); },
    };
}
/** The values around a request that a following address can be copied from: `request 3`,
 *  `page ?tab`, `page #1`. */
function around(a, page) {
    const [path, hash] = cut(page, "#");
    return new Map([["request ", a], ["page ", parse(path)], ["page #", parse(hash)]].flatMap(([from, x]) => [...partsOf(x)].filter(([, v]) => v).map(([part, v]) => [String(from) + part, v])));
}
/** Fill a rule's address in: `{place}` stands for the value there. Null if there is none, or
 *  one that would make it another address: links can hold `..` or `&`. */
const PLACES = /\{((?:page|request|answer) [^}]+)\}/g;
const fill = (get, value) => {
    let whole = true;
    const address = get.replace(PLACES, (_, place) => { const v = value(place); whole &&= v !== undefined && !/[/\\?#&\s]|^(\.|%2e){1,2}$/i.test(v); return v ?? ""; });
    return whole ? address : null;
};
const isCopy = (s) => s.search(PLACES) >= 0;
// Values inside an answer, by place: `answer [0].id`, and `answer @location` for the last
// part of a Location header, the id of what a write created.
const bodyOf = (env) => { try {
    return env.body instanceof RawJsonBody ? JSON.parse(env.body.text) : env.body;
}
catch {
    return undefined;
} };
const created = (env) => env.headers?.location?.split("/").pop() || undefined;
const asPart = (v) => { try {
    return (typeof v === "string" && v !== "" && v.length <= 200) || typeof v === "number" ? encodeURIComponent(v) : undefined;
}
catch {
    return undefined;
} };
const valueAt = (env, body, at) => {
    if (at === "@location")
        return created(env);
    let v = body;
    for (const [, i, k] of at.matchAll(/\[(\d+)\]|([^.[\]]+)/g))
        v = v?.[i ?? k];
    return asPart(v);
};
/** All of them, turned round: value -> places. Of a list only the first item: which other one
 *  a page opens is somebody's choice. Up to 300 values. */
function placesIn(env) {
    const m = new Map();
    let left = 300;
    const walk = (v, at) => {
        if (left <= 0 || v === null)
            return;
        if (Array.isArray(v))
            walk(v[0], at + "[0]");
        else if (typeof v === "object") {
            for (const [k, x] of Object.entries(v))
                if (!/[.[\]{}]/.test(k))
                    walk(x, at ? at + "." + k : k);
        }
        else {
            left--;
            const part = asPart(v);
            if (part)
                put(m, part, at);
        }
    };
    walk(bodyOf(env), "");
    const id = created(env);
    if (id)
        put(m, id, "@location");
    return m;
}
let pageLoads = 0;
/** Pass one page load's requests through and report each to `sink`. */
export function recordRequests(exec, sink) {
    const s = Date.now().toString(36) + "-" + pageLoads++;
    const answers = [];
    let count = 0, news = 0;
    return async (req) => {
        if (req.page === undefined || !REST.test(req.name))
            return exec(req);
        const at = Date.now(), t0 = performance.now(), n = count++, path = String(req.args[0]), prompted = req.news !== news;
        news = req.news;
        const from = {};
        for (const [part, v] of partsOf(parse(path))) {
            const hits = answers.flatMap((x) => (x.places.get(v) ?? []).slice(0, 8).map((p) => [x.n, p]));
            if (hits.length)
                from[part] = hits;
        }
        let env = null;
        try {
            return env = await exec(req);
        }
        finally {
            const ok = isOk(env), places = ok ? placesIn(env) : undefined;
            sink({ s, n, at, ms: Math.round((performance.now() - t0) * 10) / 10, name: req.name, path, page: req.page, ...(prompted ? { prompted } : {}), ok,
                hdr: headerHash(headersOf(req.args)),
                ...(env && isLarge(env) ? { large: true } : {}), ...(Object.keys(from).length ? { from } : {}),
                ...(places ? { has: [...places.values()].flat() } : {}) });
            if (places) {
                answers.push({ n, places });
                if (answers.length > 20)
                    answers.shift();
            }
        }
    };
}
const loadsOf = (all) => new Set(all.map((r) => r.s)).size;
/** Learn which reads follow which. A rule is kept if the page made exactly that read after
 *  SHARE of the requests of that kind, seen on LOADS page loads or more. The search ends
 *  where the user acts or news comes in: a read after that has a reason of its own. It goes
 *  on past a write unless the read is one that waits for it. */
export function learnReads(records) {
    const pageLoads = [...groupBy(records, (r) => r.s).values()];
    for (const load of pageLoads)
        load.sort((a, b) => a.n - b.n);
    const data = {};
    dataPlaces("", records.map((r) => ({ r, segs: parse(r.path).segs })), data);
    dataPlaces("@", records.map((r) => ({ r, segs: parse(cut(r.page, "#")[0]).segs })), data);
    dataPlaces("#", records.map((r) => ({ r, segs: parse(cut(r.page, "#")[1]).segs })), data);
    operations(records, data);
    const names = namer(data), kinds = new Map(records.map((r) => [r, names.kind(r.name, r.path)])), kind = (r) => kinds.get(r);
    const large = new Set(records.filter((r) => r.large).map(kind)), first = alwaysFirst(pageLoads, kind);
    const seen = new Map();
    for (const load of pageLoads) {
        let hdr; // what this page's reads carry
        load.forEach((t, i) => {
            if (isRead(t.name))
                hdr = t.hdr;
            if (!t.ok)
                return;
            const answered = t.at + t.ms, followers = [], wrote = [];
            for (const b of load.slice(i + 1)) {
                if (b.prompted || (b.path === t.path && b.name === t.name) || b.at > answered + SOON)
                    break;
                if (isWrite(b.name))
                    wrote.push(kind(b));
                else if (b.ok && b.hdr === hdr && b.at >= answered - 1 && !large.has(kind(b)) && !wrote.some((w) => first.get(kind(b))?.has(w)) && !followers.some((x) => x.b.path === b.path))
                    followers.push({ t, b });
            }
            for (const k of [kind(t), kind(t) + names.on(t.page)])
                put(seen, k, { t, followers });
        });
    }
    const after = {}, waits = {};
    for (const [name, all] of seen) {
        if (loadsOf(all.map((x) => x.t)) < LOADS)
            continue;
        const found = []; // ms: how long after the answer pages asked
        for (const [k, reads] of groupBy(all.flatMap((x) => x.followers), (x) => kind(x.b))) {
            const copied = new Set();
            let rest = reads;
            while (rest.length) {
                const { get, explained } = commonAddress(k, rest, copied), needs = [...get.matchAll(PLACES)].flatMap(([, at]) => (at.startsWith("answer ") ? [at.slice(7)] : []));
                const could = all.filter((x) => needs.every((at) => x.t.has?.includes(at))); // an answer without the value names nothing to read
                const gaps = explained.map((x) => x.b.at - x.t.at - x.t.ms);
                if (loadsOf(explained.map((x) => x.t)) < LOADS || explained.length < SHARE * could.length || (isWrite(all[0].t.name) && gaps.every((ms) => ms > AT_ONCE)))
                    break;
                found.push({ get, ms: gaps.reduce((sum, ms) => sum + ms, 0) / gaps.length });
                waits[k] = [...first.get(k) ?? []];
                const done = new Set(explained);
                rest = rest.filter((x) => !done.has(x));
            }
        }
        after[name] = found.sort((a, b) => a.ms - b.ms).map((x) => x.get);
    }
    // a page's own list counts only where it differs from what holds on every page
    const same = (a = [], b = []) => a.length === b.length && a.every((x) => b.includes(x));
    for (const [k, all] of seen) {
        const every = kind(all[0].t);
        if (same(after[k], k === every ? [] : after[every]))
            delete after[k];
    }
    return { data, after, waits };
}
/** Where addresses hold data: after these beginnings there are numbers or UUIDs, or half or
 *  more of the values look like ids. A word seen there on LOADS page loads or more is no data. */
function dataPlaces(start, rows, data, d = 1) {
    const by = groupBy(rows.filter(({ segs }) => d < segs.length), ({ segs }) => segs[d]);
    let words = [...by.keys()];
    const id = words.filter(isId).length * 2 >= by.size ? isId : isSure;
    if (words.some(id)) {
        words = data[start + "/"] = words.filter((v) => !id(v) && (v === "" || loadsOf(by.get(v).map((x) => x.r)) >= LOADS));
        dataPlaces(start + "/*", rows.filter(({ segs }) => d < segs.length && !words.includes(segs[d])), data, d + 1);
    }
    for (const w of words)
        dataPlaces(start + "/" + w, by.get(w), data, d + 1);
}
/** Query values that name what is asked for: `?method=users.list`. There are two or more of
 *  them, each seen on LOADS page loads or more. */
function operations(records, data) {
    const { kind } = namer(data), values = records.flatMap((r) => { const path = cut(cut(kind(r.name, r.path), " ")[1], "?")[0]; return parse(r.path).query.map(({ key, v }) => ({ r, at: path + "?" + key, v: v ?? "" })); });
    for (const [at, all] of groupBy(values, (x) => x.at)) {
        const words = [...groupBy(all, (x) => x.v)].filter(([v, of]) => v && !isId(v) && loadsOf(of.map((x) => x.r)) >= LOADS).map(([v]) => v);
        if (words.length > 1)
            data[at] = words;
    }
}
/** For each kind of read, the kinds of requests that had been answered in at least SHARE
 *  of the times a page had asked for one shortly before. */
function alwaysFirst(pageLoads, kind) {
    const times = new Map(); // had it been answered, each time
    for (const load of pageLoads)
        load.forEach((b, i) => {
            if (!isRead(b.name))
                return;
            const before = new Map(); // kind -> every one of them had its answer
            for (let j = i - 1; j >= 0 && !load[j + 1].prompted; j--) {
                const x = load[j], since = b.at - x.at - x.ms;
                if (since < EARLY_MS)
                    before.set(kind(x), (before.get(kind(x)) ?? true) && since >= -1);
            }
            if (!times.has(kind(b)))
                times.set(kind(b), new Map());
            for (const [k, was] of before)
                put(times.get(kind(b)), k, was);
        });
    return new Map([...times].map(([b, of]) => [b, new Set([...of].filter(([, was]) => was.filter(Boolean).length >= SHARE * was.length).map(([k]) => k))]));
}
/** The address that explains most of these followers, all of one kind. Each of its parts is
 *  a constant, or copied from the request they follow, from the page's address or from the
 *  answer. An id can also be copied into a longer part: `?at=%2Fpart%2F{page 3}`. An id of
 *  the test run's own is no constant: one where the kind has data, one in a query, or a
 *  number where an address found before (`copied`) has a copy. */
function commonAddress(kind, followers, copied) {
    let explained = followers;
    const shape = parse(followers[0].b.path), chosen = new Map(), segs = kind.split("?")[0].split("/");
    for (const part of partsOf(shape).keys()) {
        const votes = new Map(), own = (v) => (part.startsWith("?") ? isOwn(v) || (copied.has(part) && isId(v)) : segs[Number(part)] === "*");
        let data = false;
        for (const x of explained) {
            const v = partsOf(parse(x.b.path)).get(part), from = new Set(own(v) ? [] : [v]);
            for (const [place, w] of around(parse(x.t.path), x.t.page)) {
                const inside = !isId(w) ? v : v.replace(new RegExp(`(?<=^|[^\\w%.-]|%[0-9A-Fa-f]{2})${w.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`, "g"), `{${place}}`);
                if (w === v)
                    from.add(`{${place}}`);
                else if (inside !== v) {
                    from.add(inside);
                    data = true;
                }
            }
            for (const [n, at] of x.b.from?.[part] ?? [])
                if (n === x.t.n)
                    from.add(`{answer ${at}}`);
            data ||= isId(v);
            for (const s of from)
                put(votes, s, x);
        }
        // most votes; if equal, ids are copied and anything else is a constant
        const unlikely = (s) => (isCopy(s) === (data && !PAGING.test(part)) ? 0 : 1);
        const [best, by] = [...votes].sort((a, b) => b[1].length - a[1].length || unlikely(a[0]) - unlikely(b[0]))[0] ?? ["", []];
        if (isCopy(best))
            copied.add(part);
        chosen.set(part, best);
        explained = by;
    }
    const query = shape.query.map(({ key, part, v }) => (v === null ? key : key + "=" + chosen.get(part)));
    return { get: shape.segs.map((_, i) => chosen.get(String(i))).join("/") + (query.length ? "?" + query.join("&") : ""), explained };
}
/** Serve pages by the rules. Once a request of a page has its answer, the reads that follow
 *  it are made here, and once those have theirs, the reads that follow them. Each is held
 *  while a request is under way that comes before it.
 *
 *  The page gets three messages. "ahead": these reads are being made; it goes out before the
 *  answers that would make the page ask for them, and says how much of the page's news the
 *  gateway knew of. "early": the answer to one, or null if there is none. "late": something
 *  was written, or the page asked for something that comes before a read made already, so
 *  nothing announced so far may answer a new request. */
export function readAhead(rules) {
    const { kind: kindOf, on } = namer(rules.data);
    const tooLarge = new Set(); // kinds of reads whose answer was too large once
    /** By rule: how many of its reads in a row, for any page, were of no use. That happens where
     *  a page has other rights than the tests' user, or where the app has changed. */
    const idle = new Map();
    return (exec, peer, done) => {
        const busy = new Map(); // kinds of requests under way
        const count = (kind, by) => { busy.set(kind, (busy.get(kind) ?? 0) + by); };
        const asking = new Set(), unasked = new Set(); // paths: the page is asking for it itself; it was read ahead and the page has not asked since
        const resting = new Map(); // rule -> the last read it would have made
        const out = new Map(); // announced, and not used or dropped yet
        let held = [], last = 0, news = 0, headers; // headers: what the page's reads carry
        const send = (msg, bin) => peer.request(msg, bin).then((r) => r.obj, () => undefined); // undefined: the page is gone
        /** Drop them all. What was read too early may be read again. */
        const changed = () => { if (!out.size)
            return; for (const r of out.values())
            unasked.delete(r.path); out.clear(); void send({ type: "late" }); };
        /** A request has its answer: hold the reads that follow it, and make those with nothing left to wait for. */
        const answered = (name, { path, kind, page, tier, above, chain }, env) => {
            if (peer.closed())
                return;
            const renewed = env?.[AUTH_FIELD];
            if (renewed && headers)
                headers = { ...headers, [SESSION_AUTH_HEADER]: renewed.blob };
            const here = kind + on(page), after = here in rules.after ? here : kind, reads = (headers && isOk(env) && rules.after[after]) || [];
            const values = around(parse(path), page);
            const body = reads.some((r) => r.includes("{answer ")) ? bodyOf(env) : undefined;
            for (const get of reads) {
                const p = fill(get, (at) => (at.startsWith("answer ") ? valueAt(env, body, at.slice(7)) : values.get(at)));
                if (p === null || chain.has(p) || chain.size > MOST || asking.has(p) || unasked.has(p) || held.some((r) => r.path === p))
                    continue;
                const k = kindOf("api.get", p), rule = after + " > " + get;
                if (above.includes(k) || tooLarge.has(k))
                    continue;
                if (idle.get(rule) >= ENOUGH) {
                    resting.set(rule, p);
                    continue;
                }
                chain.add(p);
                held.push({ path: p, kind: k, page, tier, above: [...above, k], chain, rule });
            }
            const go = [];
            held = held.filter((r) => {
                if (rules.waits[r.kind]?.some((k) => busy.get(k)))
                    return true;
                go.push([++last, r]);
                count(r.kind, 1);
                out.set(last, r);
                unasked.add(r.path);
                return false;
            });
            if (!go.length)
                return;
            void send({ type: "ahead", news, hdr: headerHash(headers), who: cookieId(headers[SESSION_AUTH_HEADER]), get: go.map(([n, r]) => [n, r.path]) });
            for (const [n, r] of go)
                void make(n, r);
        };
        const make = async (n, r) => {
            let env = null;
            try {
                env = await exec({ op: "resource", tier: r.tier, name: "api.get", args: [r.path, undefined, { headers }], raw: true });
            }
            catch { /* the page asks itself */ }
            if (env && isLarge(env))
                tooLarge.add(r.kind);
            count(r.kind, -1);
            answered("api.get", r, env);
            const { obj, bin } = env ? execReply(env) : { obj: null, bin: undefined };
            const reply = await send({ type: "early", n, reply: obj }, bin), waited = isOk(env) ? reply?.waited : undefined;
            out.delete(n);
            if (reply?.waited !== undefined)
                unasked.delete(r.path);
            if (waited !== undefined)
                idle.delete(r.rule);
            else if (reply)
                idle.set(r.rule, (idle.get(r.rule) ?? 0) + 1);
            done?.(r.path, waited);
        };
        return { changed, exec: async (req) => {
                if (req.news !== undefined && req.news !== news) {
                    news = req.news;
                    held = [];
                }
                if (req.page === undefined || !REST.test(req.name)) {
                    try {
                        return await exec(req);
                    }
                    finally {
                        if (isWrite(req.name))
                            changed();
                    }
                }
                const path = String(req.args[0]), kind = kindOf(req.name, path);
                if (isRead(req.name))
                    headers = Object.fromEntries(Object.entries(headersOf(req.args)).filter(([k, v]) => typeof v === "string" && !/^if-none-match$/i.test(k)));
                held = held.filter((r) => r.path !== path);
                if (isRead(req.name))
                    unasked.delete(path);
                if ([...out.values()].some((r) => rules.waits[r.kind]?.includes(kind)))
                    changed(); // it comes before that read
                asking.add(path);
                count(kind, 1);
                let env = null;
                try {
                    return env = await exec(req);
                }
                finally {
                    asking.delete(path);
                    count(kind, -1);
                    if (isWrite(req.name))
                        changed();
                    else if (isOk(env))
                        for (const [rule, p] of resting)
                            if (p === path)
                                idle.delete(rule); // there is a use for it again
                    answered(req.name, { path, kind, page: req.page, tier: req.tier, above: [], chain: new Set(isRead(req.name) ? [path] : []) }, env);
                }
            } };
    };
}
/** The page's side of one session, once the gateway's hello says it records or reads ahead.
 *  `ask` is called for each request: `from` is what the gateway wants to know about it,
 *  `answer` the early answer, if there is one; null means the page asks. */
export function earlyAnswers(peer, socket) {
    const coming = new Map(); // announced, not here yet
    const free = new Map(); // by path: the page may still ask for it
    const end = (e) => { if (free.get(e.path) === e)
        free.delete(e.path); e.end(); };
    const late = () => { for (const e of [...free.values()])
        end(e); };
    let news = 0;
    onNews.set(socket, () => { news++; late(); });
    watch();
    socket.addEventListener("close", () => { onNews.delete(socket); for (const e of coming.values())
        e.arrive(null); });
    peer.on("late", () => { late(); return { obj: { type: "ok" } }; });
    peer.on("ahead", ({ news: known, hdr, who, get }) => {
        for (const [n, path] of get) {
            let arrive, ended;
            const e = { path, hdr, who, at: performance.now(), answer: new Promise((r) => { arrive = r; }), arrive: (r) => { arrive(r); }, ended: new Promise((r) => { ended = r; }), end: () => { ended(); } };
            coming.set(n, e);
            free.set(path, e);
            setTimeout(() => { end(e); }, EARLY_MS);
        }
        if (known !== news)
            late(); // these reads may have begun before the last of it
        return { obj: { type: "ok" } };
    });
    peer.on("early", async ({ n, reply }, bin) => {
        const e = coming.get(n), at = performance.now();
        coming.delete(n);
        if (reply)
            await applyRotation(reply.value, e.who); // a renewed cookie counts even if the answer is never used
        const status = reply?.value?.status ?? 0;
        e.arrive(!reply || (status >= 400 && status < 500) ? null : { obj: reply, bin }); // 4xx: it may have been too early to ask
        await e.ended;
        return { obj: { type: "ok", ...(e.asked === undefined ? {} : { waited: Math.max(0, Math.round(at - e.asked)) }) } };
    });
    return {
        ask(req) {
            const from = { page: location.pathname + location.search + (/^#!?\//.test(location.hash) ? location.hash : ""), news };
            const e = isRead(req.name) ? free.get(String(req.args[0])) : undefined;
            if (!e || performance.now() - e.at > EARLY_MS || e.hdr !== headerHash(headersOf(req.args)) || !sameLogin(e.who))
                return { from };
            e.asked = performance.now();
            end(e);
            return { from, answer: e.answer };
        },
    };
}

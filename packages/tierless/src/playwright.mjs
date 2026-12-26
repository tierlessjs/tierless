// Transport-agnostic Playwright waits — the corpus run protocol's test-accommodation
// surface (docs/corpus.md), generalized out of the per-port patches.
//
// A ported build serves an app's same-origin REST over the tierless session socket, so
// the HTTP response a stock test waits on (`page.waitForResponse(...)`) can never fire —
// the request leaves as a ws frame the browser's network stack never sees. The per-port
// answer was to rewrite every such wait by hand: ~1,450 patch lines across the first
// four ports were exactly this rewrite. This module is the general answer:
// `installTransportWaits(pageOrContext)` re-binds `page.waitForResponse` /
// `page.waitForRequest` IN PLACE to race the original HTTP wait against the page's
// tierless exec log (the opt-in per-crossing record in browser.mts). The caller's own
// matcher runs unchanged — predicate, glob, or RegExp form — against a Response-shaped
// facade of each crossing, and the resolved value keeps the caller's read surface
// (`.json()`, `.ok()`, `.request().postDataJSON()`, …), so upstream tests pass with NO
// edit to the spec files.
//
// Honesty posture (identical to the per-port patches it replaces — corpus.md "test
// accommodations", applied to BOTH arms):
// - On the stock build no crossing is ever logged, so every wait reduces to the original
//   HTTP wait exactly: same matcher, same options, and the TIMEOUT stays Playwright's
//   own — the crossing side keeps no timer of its own, so a timed-out wait rejects with
//   the untouched TimeoutError from the untouched clock on both arms.
// - A wait is never weakened: a crossing wins the race only by passing the caller's own
//   matcher (their predicate, their glob) against what the crossing truthfully carries.
// - Facades answer only what the log records (url, method, status, headers, bodies). A
//   predicate that reads beyond that (e.g. `frame()`) makes the facade THROW; the throw
//   is caught, warned once, and treated as no-match — the wait can then only be
//   satisfied by real HTTP, never by a fabricated answer.
//
// What still needs hand patches: tests that assert transport SEMANTICS the port
// deliberately changes — a `page.route` mock the socket would bypass (the force-browser
// seam), or a wait whose removal reorders the app (semantic accommodations, each with
// its own why-comment in the recipe's testPatches).
import { Buffer } from "node:buffer";
import { appendFileSync } from "node:fs";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import path from "node:path";
const BINDING = "__tierlessCrossingPush";
// Page-side wiring, per document (init script for future documents, evaluate for the
// current one): turn the exec log on and forward each push to the Node-side binding.
// The runtime does `__tierlessExecLog ||= []`, so wiring the array FIRST keeps ours; if
// the runtime got there first, we wrap the existing array's own push in place AND drain
// what already landed — the lazy (prototype-patched) path wires on a page's first wait,
// which may be after crossings settled; the arm-time filter below keeps drained history
// from satisfying a wait it predates. Entries ride as JSON strings — they crossed the
// wire already, so they are JSON-safe by construction. On a stock build nothing ever
// pushes and this is inert.
const PAGE_WIRE = `(() => {
  const g = globalThis;
  g.__TIERLESS_EXEC_LOG__ = true;
  const log = (g.__tierlessExecLog = g.__tierlessExecLog || []);
  if (log.__tierlessPushWired) return;
  Object.defineProperty(log, "__tierlessPushWired", { value: true });
  const fwd = (it) => {
    try { const p = g.${BINDING}(JSON.stringify(it)); if (p && typeof p.catch === "function") p.catch(() => {}); } catch (e) { /* binding gone mid-navigation */ }
  };
  for (let i = 0; i < log.length; i++) fwd(log[i]);
  const base = log.push.bind(log);
  log.push = function () {
    for (let i = 0; i < arguments.length; i++) fwd(arguments[i]);
    return base.apply(null, arguments);
  };
})()`;
const STATES = new WeakMap();
const PATCHED = new WeakSet();
const BOUND = new WeakSet();
function stateFor(page, warn) {
    let st = STATES.get(page);
    if (st)
        return st;
    let open;
    const warned = new Set();
    st = {
        seq: 0,
        entries: [],
        gate: new Promise((r) => (open = r)),
        bump: () => { const o = open; st.gate = new Promise((r) => (open = r)); o(); },
        push: (e, frameUrl) => {
            // absolute URL: the log records the crossing's own arg (usually an origin-relative
            // path); upstream matchers see full URLs, so resolve against the logging document
            let url = String(e.url ?? "");
            try {
                url = new URL(url, frameUrl || undefined).href;
            }
            catch { /* keep raw */ }
            st.entries.push({ seq: ++st.seq, url, e });
            if (st.entries.length > 2000)
                st.entries.splice(0, st.entries.length - 2000);
            st.bump();
        },
        warnOnce: (key, msg) => { if (!warned.has(key)) {
            warned.add(key);
            warn("[tierless/playwright] " + msg);
        } },
    };
    STATES.set(page, st);
    return st;
}
// ---------------------------------------------------------------------- facades ----
// Only what a crossing truthfully carries. Everything else throws a descriptive error —
// caught by the matcher (no-match + one warning), loud if reached from a resolved value.
const unsupported = (member) => new Error("tierless crossing facade: " + member + " is not carried by a session crossing — match on url/method/status/headers/bodies instead");
const methodOf = (e) => (String(e.name || "").split(".").pop() || "").toUpperCase();
const lower = (h) => { const out = {}; for (const [k, v] of Object.entries(h || {}))
    out[k.toLowerCase()] = v; return out; };
const textOf = (e) => (typeof e.body === "string" ? e.body : e.body === undefined ? "" : JSON.stringify(e.body));
const reqTextOf = (e) => (e.reqBody === undefined ? null : typeof e.reqBody === "string" ? e.reqBody : JSON.stringify(e.reqBody));
function requestFacade(c) {
    const e = c.e, headers = lower(e.reqHeaders);
    return {
        __tierlessCrossing: true,
        url: () => c.url,
        method: () => methodOf(e),
        headers: () => ({ ...headers }),
        allHeaders: async () => ({ ...headers }),
        headersArray: async () => Object.entries(headers).map(([name, value]) => ({ name, value })),
        headerValue: async (name) => headers[String(name).toLowerCase()] ?? null,
        postData: () => reqTextOf(e),
        postDataBuffer: () => { const t = reqTextOf(e); return t === null ? null : Buffer.from(t); },
        postDataJSON: () => (typeof e.reqBody === "string" ? JSON.parse(e.reqBody) : e.reqBody),
        resourceType: () => "fetch",
        isNavigationRequest: () => false,
        failure: () => null,
        redirectedFrom: () => null,
        redirectedTo: () => null,
        serviceWorker: () => null,
        response: async () => (e.status === undefined ? null : responseFacade(c)),
        frame: () => { throw unsupported("request.frame()"); },
        sizes: async () => { throw unsupported("request.sizes()"); },
        timing: () => { throw unsupported("request.timing()"); },
    };
}
function responseFacade(c) {
    const e = c.e, headers = lower(e.headers);
    return {
        __tierlessCrossing: true,
        url: () => c.url,
        status: () => e.status ?? 0,
        ok: () => (e.status ?? 0) >= 200 && (e.status ?? 0) <= 299,
        statusText: () => "", // Playwright itself returns "" for HTTP/2
        headers: () => ({ ...headers }),
        allHeaders: async () => ({ ...headers }),
        headersArray: async () => Object.entries(headers).map(([name, value]) => ({ name, value })),
        headerValue: async (name) => headers[String(name).toLowerCase()] ?? null,
        headerValues: async (name) => { const v = headers[String(name).toLowerCase()]; return v === undefined ? [] : [v]; },
        json: async () => (typeof e.body === "string" ? JSON.parse(e.body) : e.body),
        text: async () => textOf(e),
        body: async () => Buffer.from(textOf(e)),
        finished: async () => null,
        fromServiceWorker: () => false,
        request: () => requestFacade(c),
        securityDetails: async () => null,
        serverAddr: async () => null,
        frame: () => { throw unsupported("response.frame()"); },
    };
}
// ------------------------------------------------------------------ url matching ----
// Playwright-faithful glob → regex, shared with the force-browser seam (url-glob.mts;
// the live proof differentially verifies it against the installed playwright-core).
import { globToRegexPattern } from "./url-glob.mjs";
import { decodeMessage } from "./transport.mjs";
import { decodeArgs } from "./wire-binary.mjs";
export { globToRegexPattern, matchesForceBrowser } from "./url-glob.mjs";
// Playwright resolves a non-`*`-leading string pattern against the context baseURL,
// which a Page doesn't expose; the crossing's own absolute URL is the closest truthful
// base (these suites' baseURL IS the page origin). Patterns starting with `*` — every
// one observed across the four ports — never touch this path.
function globMatches(pattern, url) {
    let resolved = pattern;
    if (!pattern.startsWith("*")) {
        try {
            resolved = new URL(pattern, url).href;
        }
        catch { /* keep raw */ }
    }
    return new RegExp(globToRegexPattern(resolved)).test(url);
}
function matcherFor(arg, kind, st) {
    const make = (c) => (kind === "response" ? responseFacade(c) : requestFacade(c));
    // a RESPONSE wait needs a settled REST envelope (a status); request waits take any
    // logged crossing — note a crossing is recorded when it SETTLES, so a request-side
    // wait observes the send later than stock would (the send provably happened)
    const gate = (c) => kind === "request" || c.e.status !== undefined;
    if (typeof arg === "function") {
        return async (c) => {
            if (!gate(c))
                return null;
            const facade = make(c);
            try {
                return (await arg(facade)) ? facade : null;
            }
            catch (err) {
                st.warnOnce(kind + ":" + String(err), "a waitFor" + (kind === "response" ? "Response" : "Request") + " predicate threw against a tierless crossing facade (" + String(err) + "); this wait can now only be satisfied by real HTTP");
                return null;
            }
        };
    }
    if (arg instanceof RegExp)
        return async (c) => (gate(c) && arg.test(c.url) ? make(c) : null);
    if (typeof arg === "string")
        return async (c) => (gate(c) && globMatches(arg, c.url) ? make(c) : null);
    return async () => null;
}
const STOPPED = Symbol("tierless-crossing-wait-stopped");
// Resolve with the first crossing after `cursor` the matcher accepts; reject STOPPED
// when the HTTP side settled first. Entries arriving mid-scan are picked up by seq.
// `armT` (wall clock, same machine as the page) excludes crossings that COMPLETED
// before this wait was armed — Playwright's own semantics — which matters on the lazy
// path, where wiring a page's first wait drains crossings that predate it.
function firstCrossing(st, accept, armT) {
    let stopped = false;
    const cursor = st.seq;
    const promise = (async () => {
        let last = cursor;
        while (!stopped) {
            const gate = st.gate; // capture BEFORE scanning: a push during the scan re-arms it
            const next = st.entries.find((c) => c.seq > last);
            if (next) {
                last = next.seq;
                if (next.e.t < armT)
                    continue;
                const facade = await accept(next);
                if (facade != null)
                    return facade;
                continue;
            }
            await gate;
        }
        throw STOPPED;
    })();
    return { promise, stop: () => { stopped = true; st.bump(); } };
}
// First success wins; rejection (timeout, page close) only ever comes from the HTTP
// side — Playwright's own clock and error, untouched on both arms.
function raced(http, crossing) {
    return new Promise((resolve, reject) => {
        let done = false;
        http.then((v) => { if (!done) {
            done = true;
            crossing.stop();
            resolve(v);
        } }, (e) => { if (!done) {
            done = true;
            crossing.stop();
            reject(e);
        } });
        crossing.promise.then((v) => { if (!done) {
            done = true;
            resolve(v);
        } }, () => { });
    });
}
function patchPage(page, warn) {
    if (PATCHED.has(page))
        return;
    PATCHED.add(page);
    const st = stateFor(page, warn);
    for (const [method, kind] of [["waitForResponse", "response"], ["waitForRequest", "request"]]) {
        const orig = page[method].bind(page);
        page[method] = (urlOrPredicate, options) => raced(orig(urlOrPredicate, options), firstCrossing(st, matcherFor(urlOrPredicate, kind, st), Date.now()));
    }
}
async function bindTarget(target, warn) {
    if (BOUND.has(target))
        return;
    BOUND.add(target);
    try {
        await target.exposeBinding(BINDING, (source, json) => {
            const page = source && source.page;
            if (!page)
                return;
            let e;
            try {
                e = JSON.parse(String(json));
            }
            catch {
                return;
            }
            const frameUrl = source.frame && typeof source.frame.url === "function" ? source.frame.url() : "";
            stateFor(page, warn).push(e, frameUrl);
        });
    }
    catch (err) {
        // page-level install after a context-level one (or vice versa): the binding is
        // already reachable from the page — anything else is a real error
        if (!/already registered|has been already registered/i.test(String(err)))
            throw err;
    }
    await target.addInitScript(PAGE_WIRE);
}
// Per-page wiring for the LAZY (prototype-patched) path: binding + init script + the
// current document, memoized. Fire-and-forget from a wait call — the crossing watcher
// reads the page's state, which fills as soon as this lands; a wait armed at the same
// call only matches later crossings anyway (its cursor is taken at arm time).
const WIRED = new WeakMap();
function wirePage(page, warn) {
    let p = WIRED.get(page);
    if (!p) {
        p = bindTarget(page, warn).then(() => page.evaluate(PAGE_WIRE).then(() => undefined, () => undefined));
        WIRED.set(page, p);
    }
    return p;
}
/** Patch `waitForResponse`/`waitForRequest` on a Page — or on a BrowserContext and every
 *  page it ever creates (popups included) — to also accept tierless session crossings.
 *  Idempotent. Call it once from the suite's fixture/setup; upstream spec files need no
 *  edits. `warn` (default console.warn) receives the once-per-cause notes when a
 *  caller's predicate reads something a crossing can't carry. */
export async function installTransportWaits(target, { warn = (msg) => console.warn(msg) } = {}) {
    await bindTarget(target, warn);
    if (typeof target.pages === "function") {
        const ctx = target;
        for (const p of ctx.pages()) {
            patchPage(p, warn);
            void p.evaluate(PAGE_WIRE).catch(() => { });
        }
        ctx.on("page", (p) => patchPage(p, warn)); // its documents get the init script
    }
    else {
        const page = target;
        patchPage(page, warn);
        // current document (the init script only reaches documents created from now on)
        await page.evaluate(PAGE_WIRE).catch(() => { });
    }
}
// a function matcher can't be serialized into the page (and is the rare case). Skipped:
// worst case that one request rides the socket and its mock misses — the run surfaces it.
const describeMatcher = (url) => typeof url === "string" ? { glob: url } : url instanceof RegExp ? { re: [url.source, url.flags] } : null;
const PUSH_FORCE = (g) => {
    const w = window;
    (w.__tierlessForceBrowser ??= []).push(g);
};
const seedForce = (page, d) => {
    // current document (route() may be called after the page loaded)…
    void page.evaluate(PUSH_FORCE, d).catch(() => { });
    // …and every future document (navigations reset window; init scripts re-run per doc)
    void page.addInitScript(PUSH_FORCE, d).catch(() => { });
};
const ROUTE_WRAPPED = new WeakSet();
/** Wrap a BrowserContext's route() — and every page's, current and future — so each
 *  intercepted URL pattern registers as force-browser on the ported build's seam
 *  (`window.__tierlessForceBrowser`, read by adapt-auto). Mocked requests then stay on
 *  the browser's fetch where the intercept can fire. Idempotent per target. */
export function recordForceBrowserRoutes(context) {
    if (ROUTE_WRAPPED.has(context))
        return;
    ROUTE_WRAPPED.add(context);
    // context.route() applies to every page including future ones: remember its patterns
    // and seed them onto each page as it appears
    const contextDescriptors = [];
    const ctxRoute = context.route.bind(context);
    context.route = async (url, handler, options) => {
        const d = describeMatcher(url);
        if (d) {
            contextDescriptors.push(d);
            for (const p of context.pages())
                seedForce(p, d);
        }
        return ctxRoute(url, handler, options);
    };
    const wrapPage = (page) => {
        if (ROUTE_WRAPPED.has(page))
            return;
        ROUTE_WRAPPED.add(page);
        for (const d of contextDescriptors)
            seedForce(page, d);
        const pageRoute = page.route.bind(page);
        page.route = async (url, handler, options) => {
            const d = describeMatcher(url);
            if (d)
                seedForce(page, d);
            return pageRoute(url, handler, options);
        };
    };
    for (const p of context.pages())
        wrapPage(p);
    context.on("page", wrapPage);
}
/** Dig the suite's own playwright-core client classes out of its dependency tree
 *  (absolute-path require — the internals aren't in the exports map). `fromDir` is the
 *  suite directory whose resolution should be used, so the patched Page class is the
 *  SAME class the suite's fixtures hand to tests. Version-bounded and honest about it:
 *  playwright-core ≤1.5x ships lib/client/*.js; 1.60 sealed the client classes inside
 *  a bundle closure with no reachable export — there this THROWS with a message naming
 *  the fallback (the suite's own fixture seam + installTransportWaits), and the config
 *  wrapper catches it and runs the suite unpatched rather than killing it. */
export function resolveSuitePlaywright(fromDir) {
    const req = createRequire(path.join(fromDir, "__tierless_resolve__.js"));
    let corePkg;
    try {
        corePkg = req.resolve("playwright-core/package.json");
    }
    catch {
        corePkg = createRequire(req.resolve("@playwright/test/package.json")).resolve("playwright-core/package.json");
    }
    const core = path.dirname(corePkg);
    try {
        const { Page } = req(path.join(core, "lib/client/page.js"));
        const { BrowserContext } = req(path.join(core, "lib/client/browserContext.js"));
        return { Page, BrowserContext };
    }
    catch {
        throw new Error("tierless/playwright: this playwright-core (" + core + ") does not expose lib/client/*.js — playwright ≥1.60 seals the client classes in a bundle. Use the suite's own fixture seam instead: installTransportWaits(context) + recordForceBrowserRoutes(context).");
    }
}
const PROTO_PATCHED = new WeakSet();
/** Patch the suite's Page class so EVERY page's waits are transport-agnostic — the
 *  zero-touch form of installTransportWaits, applied from a generated config wrapper
 *  or the NODE_OPTIONS register. `initScript` (optional) is added to every context
 *  before its first page — the harness's channel for page-visible run parameters
 *  (e.g. seeding the tierlessWsUrl localStorage override on shaped runs) without
 *  touching the app or the suite. `recordRoutes` (default true) is the zero-touch form
 *  of recordForceBrowserRoutes: every route()'d pattern registers on the force-browser
 *  seam so upstream mocks keep firing on the ported build; on stock the global is
 *  inert. */
export function patchPlaywrightPages({ Page, BrowserContext }, { warn = (msg) => console.warn(msg), initScript, recordRoutes = true } = {}) {
    if (!PROTO_PATCHED.has(Page)) {
        PROTO_PATCHED.add(Page);
        for (const [method, kind] of [["waitForResponse", "response"], ["waitForRequest", "request"]]) {
            const orig = Page.prototype[method];
            Page.prototype[method] = function (urlOrPredicate, options) {
                void wirePage(this, warn).catch(() => { }); // lazy per-page wiring; no-op once wired
                const st = stateFor(this, warn);
                return raced(orig.call(this, urlOrPredicate, options), firstCrossing(st, matcherFor(urlOrPredicate, kind, st), Date.now()));
            };
        }
        if (recordRoutes) {
            const origRoute = Page.prototype.route;
            Page.prototype.route = function (url, handler, options) {
                const d = describeMatcher(url);
                if (d)
                    seedForce(this, d);
                return origRoute.call(this, url, handler, options);
            };
        }
    }
    if (!PROTO_PATCHED.has(BrowserContext)) {
        PROTO_PATCHED.add(BrowserContext);
        if (initScript) {
            const seeded = new WeakSet();
            const origNewPage = BrowserContext.prototype.newPage;
            BrowserContext.prototype.newPage = async function () {
                if (!seeded.has(this)) {
                    seeded.add(this);
                    try {
                        await this.addInitScript(initScript);
                    }
                    catch { /* context already closing */ }
                }
                return origNewPage.call(this);
            };
        }
        if (recordRoutes) {
            const origCtxRoute = BrowserContext.prototype.route;
            BrowserContext.prototype.route = function (url, handler, options) {
                const d = describeMatcher(url);
                if (d) {
                    // context routes cover every page including future ones: current documents by
                    // evaluate, future documents by a context-level init script
                    for (const p of this.pages())
                        void p.evaluate(PUSH_FORCE, d).catch(() => { });
                    void this.addInitScript(PUSH_FORCE, d).catch(() => { });
                }
                return origCtxRoute.call(this, url, handler, options);
            };
        }
    }
}
/** Re-anchor a config object's relative paths to the directory of the config file it
 *  came from — what a `--config` wrapper OUTSIDE the suite tree needs, since Playwright
 *  resolves these against the wrapper's own location. Projects are anchored too. */
export function anchorPlaywrightConfig(config, dir) {
    const FIELDS = ["testDir", "outputDir", "globalSetup", "globalTeardown", "snapshotDir"];
    const anchor = (o) => {
        const out = { ...o };
        for (const f of FIELDS) {
            const v = out[f];
            if (typeof v === "string" && !path.isAbsolute(v))
                out[f] = path.resolve(dir, v);
        }
        return out;
    };
    const out = anchor(config);
    if (Array.isArray(out.projects))
        out.projects = out.projects.map(anchor);
    return out;
}
const ioRecorder = () => {
    const file = process.env.TIERLESS_IO_FILE;
    if (!file)
        return null;
    return (s, e, kind, label) => { if (e > s)
        appendFileSync(file, `${Math.round(s)} ${Math.round(e)} ${kind} ${label.replace(/\s/g, "_")}\n`); };
};
const IO_WIRED = new WeakSet();
const HEADER = 12; // transport.mts HEADER_BYTES: magic+version, jsonLen, binLen
// {"kind":"request"|"reply","id":…} leads every frame's JSON (transport.mts builds the
// object in that order); read only the prefix, never the (possibly large) payload
const FRAME_HEAD = /^\{"kind":"(request|reply)","id":("[^"]*"|-?\d+)/;
export function frameHead(payload) {
    if (typeof payload === "string" || payload.length < HEADER)
        return null;
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    if ((dv.getUint32(0) & 0xffffff00) !== 0x544c5700)
        return null; // not a tierless frame
    const json = Buffer.from(payload.buffer, payload.byteOffset + HEADER, Math.min(dv.getUint32(4), 64)).toString("utf8");
    const m = FRAME_HEAD.exec(json);
    return m ? { kind: m[1], id: m[2] } : null;
}
// a request frame's label: its payload type, plus the API path(s) an exec carries
function crossingLabel(payload) {
    try {
        const { obj, bin } = decodeMessage(payload);
        const type = String(obj?.payload?.type);
        if (!bin || (type !== "exec" && type !== "execBatch"))
            return type;
        const d = decodeArgs(bin);
        const items = (type === "exec" ? [d] : d);
        return type + ":" + items.map(([name, args]) => `${name}(${String(args?.[0] ?? "").split("?")[0]})`).join(",");
    }
    catch {
        return "?";
    }
}
function ioPage(page, record, ignore) {
    if (IO_WIRED.has(page))
        return;
    IO_WIRED.add(page);
    const http = (r) => {
        const type = r.resourceType();
        if (type !== "fetch" && type !== "xhr")
            return;
        if (ignore.some((p) => r.url().startsWith(p)))
            return;
        const t = r.timing();
        if (!(t.startTime > 0))
            return; // no timing at all (cancelled before it started): it can't be placed
        const u = new URL(r.url());
        record(t.startTime, t.responseEnd >= 0 ? t.startTime + t.responseEnd : Date.now(), "http", r.method() + ":" + u.pathname); // a failed request has no responseEnd
    };
    page.on("requestfinished", http);
    page.on("requestfailed", http);
}
/** Record this page's (or every page of this context's) HTTP I/O intervals to
 *  TIERLESS_IO_FILE for the measure reporter's `ioWaitMs`. No-op when unset. Idempotent.
 *  Session crossings are recorded at the network level by wsIoTap. */
export function installIoWait(target) {
    const record = ioRecorder();
    if (!record)
        return;
    const ignore = (process.env.TIERLESS_IO_IGNORE || "").split(",").filter(Boolean);
    if (typeof target.pages === "function") {
        const ctx = target;
        for (const p of ctx.pages())
            ioPage(p, record, ignore);
        ctx.on("page", (p) => ioPage(p, record, ignore));
    }
    else
        ioPage(target, record, ignore);
}
const WS_SEEDED = new WeakSet();
/** The fixture-seam form of patchPlaywrightPages' `initScript` for the session URL, for
 *  suites on a sealed playwright (≥1.60): when TIERLESS_WS_URL is set, every page of
 *  `context` gets it as the `tierlessWsUrl` localStorage override before its scripts run.
 *  No-op when unset. Idempotent. */
export async function seedWsUrl(context) {
    const url = process.env.TIERLESS_WS_URL;
    if (!url || WS_SEEDED.has(context))
        return;
    WS_SEEDED.add(context);
    await context.addInitScript("try { localStorage.setItem('tierlessWsUrl', " + JSON.stringify(url) + ") } catch {}");
}
/** One relayed TCP connection's crossing timer: a TCP relay in front of the session
 *  socket feeds it every chunk as it passes. It follows the WebSocket upgrade and frames
 *  (permessage-deflate with context takeover included), pairs each browser request with
 *  its reply by id, and records "cross" and "open" intervals to TIERLESS_IO_FILE (`close`
 *  records requests still unanswered when the connection closes). Returns null when that
 *  is unset. A connection that isn't a WebSocket upgrade is ignored. */
export function wsIoTap() {
    const record = ioRecorder();
    return record && socketTap(record, true);
}
const H2_PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1"); // RFC 9113 section 3.4
/** The same timer for session sockets that ride HTTP/2 (RFC 8441 Extended CONNECT): a
 *  TLS-terminating relay in front of an h2 server feeds it the connection's cleartext. It
 *  reads the h2 frame layer, keeps when each browser stream's HEADERS arrived, and gives
 *  the DATA of every stream `isWs` names to a socket timer of its own, opened at those
 *  HEADERS. The h2 server says which streams are sockets: header blocks are HPACK-coded,
 *  and the relay does not decode them. A connection that doesn't open with the HTTP/2
 *  client preface is ignored. Returns null when TIERLESS_IO_FILE is unset. */
export function h2WsIoTap(isWs) {
    const record = ioRecorder();
    if (!record)
        return null;
    const heads = new Map(); // stream -> when its HEADERS arrived
    const socks = new Map();
    const ended = new Set();
    const end = (id, at) => {
        heads.delete(id);
        const s = socks.get(id);
        if (s) {
            s.close(at);
            socks.delete(id);
            ended.add(id);
        }
    };
    let h2 = true; // until the client's first bytes say otherwise
    const side = (dir) => {
        let preface = dir === "up" ? H2_PREFACE.length : 0; // preface bytes still to match
        let head = Buffer.alloc(0); // a frame header split across chunks
        // the frame being read: `owed` body bytes to come, the last `pad` of them padding;
        // `sock` takes its payload as it arrives, `ends` is the stream it ends (0: none)
        let inFrame = false, owed = 0, padded = false, pad = 0, sock, ends = 0;
        return (chunk, at) => {
            for (let p = 0; h2 && p < chunk.length;) {
                if (preface) {
                    const n = Math.min(preface, chunk.length - p), from = H2_PREFACE.length - preface;
                    if (!chunk.subarray(p, p + n).equals(H2_PREFACE.subarray(from, from + n))) {
                        h2 = false;
                        return;
                    }
                    preface -= n;
                    p += n;
                    continue;
                }
                if (!inFrame) {
                    const n = Math.min(9 - head.length, chunk.length - p);
                    head = head.length ? Buffer.concat([head, chunk.subarray(p, p + n)]) : chunk.subarray(p, p + n);
                    p += n;
                    if (head.length < 9)
                        return;
                    const type = head[3], flags = head[4], id = head.readUInt32BE(5) & 0x7fffffff;
                    owed = head.readUIntBE(0, 3);
                    head = Buffer.alloc(0);
                    inFrame = true;
                    if (type === 0x1 && dir === "up" && !heads.has(id))
                        heads.set(id, at);
                    sock = undefined;
                    if (type === 0x0 && !ended.has(id)) {
                        sock = socks.get(id);
                        if (!sock && isWs(id)) {
                            sock = socketTap(record, false, heads.get(id) ?? at);
                            socks.set(id, sock);
                        }
                    }
                    padded = type === 0x0 && !!(flags & 0x8) && owed > 0;
                    pad = 0; // PADDED: a pad-length byte leads, that many pad bytes trail
                    ends = ((type === 0x0 || type === 0x1) && flags & 0x1) || type === 0x3 ? id : 0; // END_STREAM, RST_STREAM
                }
                if (padded) {
                    if (p === chunk.length)
                        return;
                    pad = chunk[p++];
                    owed--;
                    padded = false;
                }
                // a socket's payload goes to its timer with the chunk that carried it, not when the
                // h2 frame is whole: a reply at the head of a 16 KB frame was delivered with its own bytes
                const n = Math.min(owed, chunk.length - p), data = Math.min(n, owed - pad);
                if (sock && data > 0)
                    sock[dir](chunk.subarray(p, p + data), at);
                p += n;
                owed -= n;
                if (!owed) {
                    inFrame = false;
                    if (ends)
                        end(ends, at);
                }
            }
        };
    };
    const up = side("up"), down = side("down");
    return { up, down, close: (at) => { for (const id of [...socks.keys()])
            end(id, at); } };
}
// One websocket's timer. `upgrade`: its bytes start with the HTTP/1.1 upgrade (a socket
// on its own TCP connection). Without it they start at the first frame (a socket on an h2
// stream, whose handshake rode HEADERS frames): `opened` is when the browser asked for
// it, and RSV1 alone marks a compressed frame (RFC 7692 sets it only once negotiated).
function socketTap(record, upgrade, openedAt = -1) {
    const TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
    let deflate = !upgrade, dead = false, opened = openedAt, first = true;
    const pending = new Map();
    // onMessage: a whole message, when its last byte passed (`at`) and when its first did (`began`)
    const side = (onMessage) => {
        let buf = Buffer.alloc(0), http = upgrade, parts = [], compressed = false, window = Buffer.alloc(0);
        let firstAt = 0, began = 0; // when the first unparsed byte passed; when the message being read began
        // chunks wait in `more` until buf can hold the `need` bytes parsing waits for: joining
        // every chunk into buf would copy a large frame once per TCP segment
        let more = [], moreN = 0, need = 0;
        return (chunk, at, onHead) => {
            if (dead)
                return;
            if (!buf.length && !moreN)
                firstAt = at;
            more.push(chunk);
            moreN += chunk.length;
            if (buf.length + moreN < need)
                return;
            buf = Buffer.concat([buf, ...more]);
            more = [];
            moreN = 0;
            if (http) {
                const end = buf.indexOf("\r\n\r\n");
                if (end < 0)
                    return;
                onHead?.(buf.subarray(0, end).toString("latin1"));
                if (dead)
                    return;
                http = false;
                buf = buf.subarray(end + 4);
                firstAt = at;
            }
            for (;;) {
                if (buf.length < 2) {
                    need = 2;
                    return;
                }
                const fin = buf[0] & 0x80, rsv1 = buf[0] & 0x40, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
                let len = buf[1] & 0x7f, off = 2;
                if (len === 126) {
                    if (buf.length < 4) {
                        need = 4;
                        return;
                    }
                    len = buf.readUInt16BE(2);
                    off = 4;
                }
                else if (len === 127) {
                    if (buf.length < 10) {
                        need = 10;
                        return;
                    }
                    len = Number(buf.readBigUInt64BE(2));
                    off = 10;
                }
                const mask = masked ? buf.subarray(off, off + 4) : null;
                if (masked)
                    off += 4;
                if (buf.length < off + len) {
                    need = off + len;
                    return;
                }
                const payload = Buffer.from(buf.subarray(off, off + len));
                if (mask)
                    for (let k = 0; k < payload.length; k++)
                        payload[k] ^= mask[k & 3];
                buf = buf.subarray(off + len);
                // this frame ended inside this chunk (or it would have been parsed sooner), so
                // whatever follows it arrived with this chunk
                const frameAt = firstAt;
                firstAt = at;
                if (op >= 8)
                    continue; // ping/pong/close
                if (op !== 0) {
                    parts = [];
                    compressed = deflate && !!rsv1;
                    began = frameAt;
                }
                parts.push(payload);
                if (!fin)
                    continue;
                let msg = Buffer.concat(parts);
                if (compressed) {
                    // context takeover: this message's deflate data may reference the previous 32 KB
                    // of the stream's output, which a preset dictionary supplies exactly (every
                    // message ends on a sync flush, so it starts on a block boundary)
                    msg = zlib.inflateRawSync(Buffer.concat([msg, TAIL]), { finishFlush: zlib.constants.Z_SYNC_FLUSH, ...(window.length ? { dictionary: window } : {}) });
                    window = Buffer.concat([window, msg]).subarray(-32768);
                }
                onMessage(msg, at, began);
            }
        };
    };
    // answers the gateway read ahead (read-ahead.mts) reach the page without a request; its
    // reply to one says how long it had been waiting for it
    const ahead = new Map(), early = new Map(); // label by number, by frame
    // a request is waited on from its first byte: one larger than the receiver's free
    // window (65,535 bytes on an h2 stream) arrives over several round trips
    const up = side((msg, at, began) => {
        const h = frameHead(msg);
        if (h?.kind === "request")
            pending.set(h.id, [began, crossingLabel(msg)]);
        else if (h && early.has(h.id)) {
            const { waited } = decodeMessage(msg).obj.payload;
            if (waited)
                record(at - waited, at, "cross", early.get(h.id));
            early.delete(h.id);
        }
    });
    const down = side((msg, at) => {
        const h = frameHead(msg);
        if (!h)
            return;
        if (first) {
            first = false;
            record(opened, at, "open", "socket");
        }
        if (h.kind === "request") {
            const p = decodeMessage(msg).obj.payload;
            if (p.type === "ahead")
                for (const [n, path] of p.get)
                    ahead.set(n, `exec:api.get(${path.split("?")[0]})`);
            if (p.type === "early") {
                early.set(h.id, ahead.get(p.n));
                ahead.delete(p.n);
            }
        }
        const sent = h.kind === "reply" ? pending.get(h.id) : undefined;
        if (sent) {
            pending.delete(h.id);
            record(sent[0], at, "cross", sent[1]);
        }
    });
    return {
        up: (chunk, at) => { if (opened < 0)
            opened = at; up(chunk, at); },
        // a request the socket closed on was waited on until then: record it, or a lost
        // reply would read as zero wait
        close: (at) => { for (const [start, label] of pending.values())
            record(start, at, "cross", label + ":unanswered"); pending.clear(); },
        down: (chunk, at) => down(chunk, at, (head) => {
            if (!/^HTTP\/1\.1 101/.test(head)) {
                dead = true;
                return;
            }
            deflate = /sec-websocket-extensions:[^\r\n]*permessage-deflate/i.test(head);
        }),
    };
}
/** Total length of the union of [s, e) intervals, clipped to [from, to). */
export function unionMs(intervals, from, to) {
    const xs = intervals.map(([s, e]) => [Math.max(s, from), Math.min(e, to)]).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
    let total = 0, cs = -Infinity, ce = -Infinity;
    for (const [s, e] of xs) {
        if (s > ce) {
            if (ce > cs)
                total += ce - cs;
            cs = s;
            ce = e;
        }
        else if (e > ce)
            ce = e;
    }
    if (ce > cs)
        total += ce - cs;
    return total;
}

// Probe: conditional crossings (adapt-cache.mts) — the browser cache's HTTP
// revalidation semantics, on the session socket. A miss crosses clean and stores the
// ETag'd envelope; a hit attaches If-None-Match; a 304 replays the stored envelope
// (server-validated THIS crossing, never a staleness heuristic); a changed ETag
// restores; un-ETag'd and non-GET traffic is untouched. This is the fix for n8n's +8%
// byte regression (one 12.4 MB payload re-crossed per page session that stock
// browsers revalidate to a 0-byte 304 — ports/n8n/README.md byte anatomy).
//
// Run:  node test/probes/adapt-cache.mts
import { conditionalCrossings, memoryStore } from "tierless/adapt-cache";
import { SKIP_EXEC_LOG } from "tierless/transport";
import type { ResourceRequest } from "../../packages/tierless/src/types.mjs";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();

// a fake backend-of-envelopes: versioned bodies per path, 304 on a matching validator
const versions = new Map<string, { etag: string; body: unknown }>();
versions.set("/big", { etag: 'W/"v1"', body: { nodes: Array.from({ length: 50 }, (_, i) => ({ i })) } });
versions.set("/plain", { etag: "", body: { ok: 1 } });
const seen: Array<{ name: string; path: string; inm?: string }> = [];
const inner = async (req: ResourceRequest): Promise<unknown> => {
  const [path, , opts] = req.args as [string, unknown?, { headers?: Record<string, string> }?];
  const inm = opts?.headers?.["if-none-match"];
  seen.push({ name: req.name, path, ...(inm ? { inm } : {}) });
  if (req.name !== "api.get") return { status: 200, headers: {}, body: "posted" };
  const v = versions.get(path)!;
  if (inm && inm === v.etag) return { status: 304, headers: { ...(v.etag ? { etag: v.etag } : {}) }, body: "" };
  return { status: 200, headers: { "content-type": "application/json", ...(v.etag ? { etag: v.etag } : {}) }, body: v.body };
};

const wrap = conditionalCrossings({ store: memoryStore() }).wrap(inner as never);
const get = (path: string): Promise<{ status?: number; body?: unknown }> =>
  wrap({ op: "res", tier: "server", name: "api.get", args: [path] } as never) as never;

console.log("Probe: conditional crossings — HTTP revalidation on the session socket\n");

// the store is DEFERRED to idle (never on the reply path — a page's boot window is
// contended); a tick between calls is part of the contract under test
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

const first = await get("/big");
check("cold cache: crosses clean (no validator) and returns the 200", seen[0].inm === undefined && first.status === 200 && Array.isArray((first.body as { nodes: unknown[] }).nodes));

await settle();
const second = await get("/big");
check("warm cache: the crossing carries If-None-Match", seen[1].inm === 'W/"v1"');
check("304 replays the stored envelope — full body, status 200, no re-ship", second.status === 200 && (second.body as { nodes: unknown[] }).nodes.length === 50);

versions.set("/big", { etag: 'W/"v2"', body: { nodes: [{ i: -1 }] } });
await settle();
const third = await get("/big");
check("changed content: validator misses, the new 200 comes through", third.status === 200 && (third.body as { nodes: unknown[] }).nodes.length === 1);
await settle();
const fourth = await get("/big");
check("…and the NEW etag revalidates next time", seen[3].inm === 'W/"v2"' && fourth.status === 200 && (fourth.body as { nodes: unknown[] }).nodes.length === 1);

await get("/plain"); await settle(); await get("/plain");
check("un-ETag'd GETs never attach a validator", seen[4].inm === undefined && seen[5].inm === undefined);

const posted = await wrap({ op: "res", tier: "server", name: "api.post", args: ["/big", { x: 1 }] } as never) as { body?: unknown };
check("non-GET traffic passes through untouched", posted.body === "posted" && seen[6].name === "api.post" && seen[6].inm === undefined);

// a 304 with NO cached entry (another tab primed the server-side validator path, or a
// cold wrap behind a shared proxy): surfaced as-is — never invent a body
const bare = await (conditionalCrossings({ store: memoryStore() }).wrap((async () => ({ status: 304, headers: {}, body: "" })) as never))({ op: "res", tier: "server", name: "api.get", args: ["/big"] } as never) as { status?: number };
check("a 304 without a cache entry surfaces as-is", bare.status === 304);

// INDEX DRIFT: the path->etag index says hit, but the body entry was evicted. The 304
// must fall back to ONE unconditional re-crossing (never a replayed undefined), and
// the dead index entry stops attaching validators.
const driftSeen: Array<string | undefined> = [];
const driftInner = async (req: ResourceRequest): Promise<unknown> => {
  const inm = (req.args as [string, unknown?, { headers?: Record<string, string> }?])[2]?.headers?.["if-none-match"];
  driftSeen.push(inm);
  return inm ? { status: 304, headers: {}, body: "" } : { status: 200, headers: { etag: 'W/"v9"' }, body: { real: true } };
};
const drift = conditionalCrossings({ store: { index: () => new Map([["/big", 'W/"v1"']]), body: async () => undefined, set: async () => {} } }).wrap(driftInner as never);
const recovered = await drift({ op: "res", tier: "server", name: "api.get", args: ["/big"] } as never) as { status?: number; body?: { real?: boolean } };
check("evicted body behind a live index: 304 falls back to one unconditional re-crossing", recovered.status === 200 && recovered.body?.real === true && driftSeen[0] === 'W/"v1"' && driftSeen[1] === undefined, JSON.stringify(driftSeen));
const again = await drift({ op: "res", tier: "server", name: "api.get", args: ["/big"] } as never) as { status?: number };
check("…and the dead index entry stops attaching validators", again.status === 200 && driftSeen[2] === undefined);

// THE WIRE SHAPE of a forwarded validator (regression for the n8n gateway finding):
// undici's fetch stamps `cache-control: no-cache` onto conditional requests, and
// Express fresh() then refuses the 304 — restResources must preempt with max-age=0
// (a browser reload's own shape) or revalidation silently never works through a
// gateway. Assert against a real HTTP round trip, not a mock.
{
  const { createServer } = await import("node:http");
  const { restResources } = await import("tierless/adapt");
  let got: Record<string, unknown> = {};
  const srv = createServer((req, res) => { got = { ...req.headers }; res.setHeader("etag", 'W/"e1"'); res.statusCode = 304; res.end(); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const exec = restResources("http://127.0.0.1:" + (srv.address() as { port: number }).port, { envelopeErrors: true });
  const env = await exec({ op: "res", tier: "server", name: "api.get", args: ["/big", undefined, { headers: { "if-none-match": 'W/"e1"' } }] } as never) as { status: number };
  srv.close();
  check("a forwarded If-None-Match rides with cache-control max-age=0, never undici's no-cache", got["if-none-match"] === 'W/"e1"' && got["cache-control"] === "max-age=0", JSON.stringify({ inm: got["if-none-match"], cc: got["cache-control"] }));
  check("the 304 comes back as a tiny envelope (envelopeErrors mode)", env.status === 304);
}

// NO UNNECESSARY RECOMPRESSION on the gateway hop: the session socket deflates every
// reply, so letting fetch negotiate gzip upstream buys nothing and costs a gzip in the
// backend plus a gunzip in the gateway (measured 46 ms + 147 ms on an 8.9 MB reply).
// upstreamIdentity asks for identity; an explicit caller header still wins; the
// decoded envelope is identical either way.
{
  const { createServer } = await import("node:http");
  const { gzipSync } = await import("node:zlib");
  const { restResources } = await import("tierless/adapt");
  const payload = { rows: Array.from({ length: 200 }, (_, i) => ({ i, name: "row" + i })) };
  const seenEnc: string[] = [];
  const srv = createServer((req, res) => {
    const enc = String(req.headers["accept-encoding"] ?? "");
    seenEnc.push(enc);
    res.setHeader("content-type", "application/json");
    if (/\bgzip\b/.test(enc)) { res.setHeader("content-encoding", "gzip"); res.end(gzipSync(Buffer.from(JSON.stringify(payload)))); }
    else res.end(JSON.stringify(payload));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + (srv.address() as { port: number }).port;
  const call = (opts: object, reqOpts?: object): Promise<{ body?: unknown }> =>
    restResources(base, { envelopeErrors: true, ...opts })({ op: "res", tier: "server", name: "api.get", args: ["/x", undefined, reqOpts] } as never) as never;

  const idEnv = await call({ upstreamIdentity: true });
  check("upstreamIdentity asks the backend for identity — no gzip to gunzip", seenEnc[0] === "identity", seenEnc[0]);
  check("…and the envelope is byte-for-byte the same data", JSON.stringify(idEnv.body) === JSON.stringify(payload));
  await call({});
  check("default still negotiates normally (browser-side execs unchanged)", /gzip/.test(seenEnc[1]), seenEnc[1]);
  await call({ upstreamIdentity: true }, { headers: { "accept-encoding": "gzip" } });
  check("an explicit caller accept-encoding wins over upstreamIdentity", /gzip/.test(seenEnc[2]), seenEnc[2]);
  srv.close();
}

// GATEWAY REQUEST COALESCING: the stampede case a cache structurally cannot cover —
// duplicates issued while the first response is still in flight, so there is nothing
// cached yet to hit. Measured on n8n as three page sessions cold-fetching one 12.4 MB
// endpoint concurrently, 14-21 s each. Joining must key on the CREDENTIAL: never share
// across principals, and never let per-page noise headers defeat sharing within one.
{
  const { createServer } = await import("node:http");
  const { restResources, coalesceGets } = await import("tierless/adapt");
  let hits = 0;
  const srv = createServer((req, res) => {
    hits++;
    setTimeout(() => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ who: String(req.headers.cookie ?? "anon"), n: hits })); }, 60);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + (srv.address() as { port: number }).port;
  const exec = coalesceGets(restResources(base, { envelopeErrors: true }), ["/big"]);
  const get2 = (path: string, cookie: string, extra: Record<string, string> = {}): Promise<{ body: { who: string } }> =>
    exec({ op: "res", tier: "server", name: "api.get", args: [path, undefined, { headers: { cookie, ...extra } }] } as never) as never;
  const get = (cookie: string, extra: Record<string, string> = {}): Promise<{ body: { who: string } }> => get2("/big", cookie, extra);

  hits = 0;
  const [a, b] = await Promise.all([get("u=1"), get("u=1")]);
  check("two concurrent identical GETs cost the backend ONE request", hits === 1, String(hits));
  const asText = exec({ op: "res", tier: "server", name: "api.get", args: ["/big", undefined, { headers: { cookie: "u=1" } }], raw: true } as never), parsed = await get("u=1");
  check("…but one that wants the answer as text is not joined by one that wants it parsed", parsed.body.who === "u=1", parsed.body);
  await asText;
  check("…and both callers get the right data", a.body.who === "u=1" && b.body.who === "u=1");
  check("…as separate envelopes, so per-session mutation stays private", a !== b);

  hits = 0;
  await Promise.all([get("u=1", { "if-none-match": '"1"' }), get("u=1")]);
  check("…nor does a page without a copy join one that has its copy checked, and may get a 304", hits === 2, String(hits));

  hits = 0;
  const [x, y] = await Promise.all([get("u=1"), get("u=2")]);
  check("different credentials NEVER coalesce", hits === 2 && x.body.who === "u=1" && y.body.who === "u=2", String(hits));

  hits = 0;
  await Promise.all([get("u=1", { "push-ref": "p1" }), get("u=1", { "push-ref": "p2" })]);
  check("per-page noise headers do not defeat sharing within one principal", hits === 1, String(hits));

  hits = 0;
  await get("u=1"); await get("u=1");
  check("sequential GETs are not affected (that is the cache's job, not this)", hits === 2, String(hits));

  const answers: (() => void)[] = [], held = coalesceGets(async (r) => (r.name === "api.get" ? new Promise((done) => { answers.push(() => { done({ status: 200 }); }); }) : { status: 201 }), ["/big"]);
  const ask = (name: string): Promise<unknown> => held({ op: "res", tier: "server", name, args: ["/big"] } as never) as Promise<unknown>;
  const before = ask("api.get"); await ask("api.post"); const after = ask("api.get");
  check("a GET asked for after a write does not join one from before it", answers.length === 2, String(answers.length));
  answers[0](); await before;
  const third = ask("api.get");
  check("…whose end leaves the newer one to be joined", answers.length === 2, String(answers.length));
  answers[1](); await Promise.all([after, third]);
  const early = held({ op: "res", tier: "server", name: "api.get", args: ["/big"], alone: true } as never), own = ask("api.get");
  check("the page's own GET does not join one that the gateway makes ahead of it", answers.length === 4, String(answers.length));
  answers[2](); answers[3](); await Promise.all([early, own]);

  hits = 0;
  await Promise.all([
    exec({ op: "res", tier: "server", name: "api.post", args: ["/big", { a: 1 }, { headers: { cookie: "u=1" } }] } as never),
    exec({ op: "res", tier: "server", name: "api.post", args: ["/big", { a: 1 }, { headers: { cookie: "u=1" } }] } as never),
  ]);
  check("non-GET traffic is never coalesced", hits === 2, String(hits));

  hits = 0;
  await Promise.all([get2("/other", "u=1"), get2("/other", "u=1")]);
  check("a path NOT on the allow-list is never joined (the assumption is per endpoint)", hits === 2, String(hits));

  hits = 0;
  await Promise.all([get2("/big?page=1", "u=1"), get2("/big?page=2", "u=1")]);
  check("different query strings are different resources — not joined", hits === 2, String(hits));

  hits = 0;
  await Promise.all([get2("/big?page=1", "u=1"), get2("/big?page=1", "u=1")]);
  check("…while the SAME query on an allow-listed path still joins", hits === 1, String(hits));
  srv.close();
}

// THE TWO INVARIANTS (adapt-cache.mts header). These are the regression tests for a
// shipped deadlock: an earlier version AWAITED the envelope write on the crossing path,
// and a write that never settles is not an error — no catch sees it, the crossing hangs,
// the app hangs. Storage is now advisory: no crossing waits on a write at all, and a
// read may wait only where a fallback exists.

// 1a. A wedged WRITE cannot even delay a crossing — there is no await to hang.
//     (Discriminates all three designs: the awaited version hangs forever, the
//     2s-budget version takes ~2000ms, this one is immediate.)
{
  const wedged = {
    index: () => new Map<string, string>(),
    body: async () => undefined,
    set: () => new Promise<void>(() => { /* never settles, on purpose */ }),
  };
  const w = conditionalCrossings({ store: wedged }).wrap((async () => ({ status: 200, headers: { etag: 'W/"x"' }, body: { ok: 1 } })) as never);
  const t0 = Date.now();
  const env = await Promise.race([
    w({ op: "res", tier: "server", name: "api.get", args: ["/wedge"] } as never),
    new Promise((r) => setTimeout(() => r("HUNG"), 3000)),
  ]) as { status?: number } | string;
  const ms = Date.now() - t0;
  check("a wedged write cannot hang a crossing", env !== "HUNG", "crossing never resolved");
  check("…or even delay it: there is no await on the write path at all", ms < 500, ms + "ms");
  check("the crossing returns the real envelope", typeof env === "object" && env?.status === 200, JSON.stringify(env));
}

// 1b. The write is EAGER, not deferred — deferral is the measured failure mode
//     (requestIdleCallback starved for the page's whole life under n8n's render storm).
{
  const stored: string[] = [];
  const store = {
    index: () => new Map<string, string>(),
    body: async () => undefined,
    set: async (p: string) => { await new Promise((r) => setTimeout(r, 40)); stored.push(p); },
  };
  const w = conditionalCrossings({ store }).wrap((async () => ({ status: 200, headers: { etag: 'W/"e"' }, body: { v: 1 } })) as never);
  await w({ op: "res", tier: "server", name: "api.get", args: ["/eager"] } as never);
  check("the crossing resolves before the write lands (advisory)", stored.length === 0, JSON.stringify(stored));
  await new Promise((r) => setTimeout(r, 80));
  check("…and the write still lands on its own (eager, not idle-deferred)", stored.includes("/eager"), JSON.stringify(stored));
}

// 2. A wedged READ costs one refetch, not a hang: a 304 needs the cached body, so the
//    body read races a deadline whose loser is the always-available unconditional
//    refetch. This deadline is semantically required; the write path has none.
{
  const store = {
    index: () => new Map([["/wedge-read", 'W/"1"']]),
    body: () => new Promise<unknown>(() => { /* never settles */ }),
    set: async () => { /* not exercised */ },
  };
  let calls = 0;
  const inner = async (rq: unknown) => {
    calls++;
    if (calls === 1) {
      const hdrs = ((rq as { args?: unknown[] }).args?.[2] as { headers?: Record<string, string> })?.headers ?? {};
      check("the conditional request still carried the validator", hdrs["if-none-match"] === 'W/"1"', JSON.stringify(hdrs));
      return { status: 304, headers: {}, body: "" };
    }
    return { status: 200, headers: {}, body: { fresh: 1 } };
  };
  const t0 = Date.now();
  const env = await Promise.race([
    conditionalCrossings({ store }).wrap(inner as never)({ op: "res", tier: "server", name: "api.get", args: ["/wedge-read"] } as never),
    new Promise((r) => setTimeout(() => r("HUNG"), 6000)),
  ]) as { body?: { fresh?: number } } | string;
  const ms = Date.now() - t0;
  check("a 304 whose body read never answers falls back to one unconditional refetch", typeof env === "object" && env?.body?.fresh === 1, JSON.stringify(env));
  check("…after the read budget, not a hang", ms >= 800 && ms < 5000, ms + "ms");
  check("exactly one refetch", calls === 2, String(calls));
}

// FENCE: cross-page read-your-writes without any crossing waiting. Two "pages" share a
// durable backing; page A's crossing resolves while its write is still in flight, page
// B constructs with a stale index, and B's queued refresh fires when A's writes drain —
// so B's crossing revalidates and replays a 304 instead of paying full price.
{
  const backing = { index: new Map<string, string>(), bodies: new Map<string, unknown>() };
  const realmStore = (writeMs: number) => {
    const idx = new Map(backing.index);   // construction-time snapshot, like localStorage at page load
    return {
      index: () => idx,
      body: async (p: string) => backing.bodies.get(p),
      set: async (p: string, etag: string, env: unknown) => {
        await new Promise((r) => setTimeout(r, writeMs));
        backing.bodies.set(p, env); backing.index.set(p, etag);   // body first, then index
      },
      refresh: () => { for (const [k, v] of backing.index) idx.set(k, v); },
    };
  };
  // FIFO grants over one name — Web Locks semantics, in-process
  const fifo = (() => { let q: Promise<unknown> = Promise.resolve(); return { request: (_n: string, cb: () => unknown): Promise<unknown> => (q = q.then(() => cb())) }; })();

  const bodyA = { rows: [1, 2, 3] };
  const a = conditionalCrossings({ store: realmStore(50), fence: fifo })
    .wrap((async () => ({ status: 200, headers: { etag: 'W/"f1"' }, body: bodyA })) as never);
  await a({ op: "res", tier: "server", name: "api.get", args: ["/fence"] } as never);
  check("page A's crossing resolved while its write was still in flight", backing.index.size === 0, "index already written");

  const storeB = realmStore(0);           // page B: constructed mid-write, so its snapshot is stale
  const seenB: Record<string, string>[] = [];
  const b = conditionalCrossings({ store: storeB, fence: fifo }).wrap((async (rq: unknown) => {
    seenB.push(((rq as { args?: unknown[] }).args?.[2] as { headers?: Record<string, string> })?.headers ?? {});
    return { status: 304, headers: {}, body: "" };
  }) as never);
  check("page B's snapshot is stale at construction (the write had not landed)", storeB.index().size === 0, String(storeB.index().size));

  await new Promise((r) => setTimeout(r, 120));   // A's write drains; the fence releases; B's queued refresh runs
  const envB = await b({ op: "res", tier: "server", name: "api.get", args: ["/fence"] } as never) as { body?: unknown };
  check("the fence delivered A's etag to B without B ever waiting on a crossing", seenB[0]?.["if-none-match"] === 'W/"f1"', JSON.stringify(seenB));
  check("and B replays A's envelope from the shared backing on the 304", JSON.stringify((envB as { body?: unknown })?.body) === JSON.stringify(bodyA), JSON.stringify(envB));
}

// OBSERVABILITY SHOWS BROWSER-CACHE SEMANTICS. Stock pages never see a revalidating
// 304 — fetch() reports a transparent 200 — and harness waits consume log entries
// EXACTLY ONCE, so the wire's 304 must never be pushed at all (a rewrite-after-push
// "fix" was shipped and lost the race to the poller: nocodb's 32 waitForResponse
// timeouts survived it). The wrap marks its wire request SKIP_EXEC_LOG and logs the one
// app-visible entry itself. The inner exec here emulates the wire layer's contract:
// log the crossing UNLESS the request is marked — exactly what browser.mts does now.
{
  const g = globalThis as { __TIERLESS_EXEC_LOG__?: boolean; __tierlessExecLog?: Array<Record<string, unknown>> };
  g.__TIERLESS_EXEC_LOG__ = true; g.__tierlessExecLog = [];
  const wireLog = (rq: unknown, env: { status?: number; body?: unknown }): void => {
    if ((rq as { [SKIP_EXEC_LOG]?: boolean })[SKIP_EXEC_LOG]) return;   // the wire layer's side of the contract
    g.__tierlessExecLog!.push({ t: Date.now(), name: "api.get", url: String((rq as { args?: unknown[] }).args?.[0] ?? ""), status: env.status, reqHeaders: ((rq as { args?: unknown[] }).args?.[2] as { headers?: Record<string, string> })?.headers, body: env.body });
  };

  // replay: the marked 304 is never logged; the wrap logs the 200 the app received
  const cachedEnv = { status: 200, headers: { etag: 'W/"p1"' }, body: { rows: [7] } };
  const store = { index: () => new Map([["/present", 'W/"p1"']]), body: async () => cachedEnv, set: async () => { /* not exercised */ } };
  let sawMarker = false;
  const inner = async (rq: unknown) => {
    sawMarker = (rq as { [SKIP_EXEC_LOG]?: boolean })[SKIP_EXEC_LOG] === true;
    const env = { status: 304, headers: {}, body: "" };
    wireLog(rq, env);
    return env;
  };
  const env = await conditionalCrossings({ store }).wrap(inner as never)(
    { op: "res", tier: "server", name: "api.get", args: ["/present", undefined, { headers: { "x-app": "1" } }] } as never,
  ) as { status?: number };
  check("the wire request carries SKIP_EXEC_LOG (the wire layer stays silent)", sawMarker);
  check("the app receives the replayed 200", env?.status === 200, JSON.stringify(env));
  const entries = g.__tierlessExecLog!.filter((e) => e.url === "/present");
  check("exactly ONE entry, pushed by the wrap — no 304 ever existed to race a poller", entries.length === 1 && entries[0].status === 200, JSON.stringify(entries));
  check("…with the replayed body and the app's OWN headers (no injected if-none-match)", JSON.stringify(entries[0]?.body) === JSON.stringify(cachedEnv.body) && JSON.stringify(entries[0]?.reqHeaders) === JSON.stringify({ "x-app": "1" }), JSON.stringify(entries[0]));

  // changed resource: fresh 200 over the marked wire request — the wrap logs the fresh env
  g.__tierlessExecLog = [];
  const store2 = { index: () => new Map([["/changed", 'W/"old"']]), body: async () => undefined, set: async () => { /* eager, untracked */ } };
  const fresh = { status: 200, headers: { etag: 'W/"new"' }, body: { v: 2 } };
  const env2 = await conditionalCrossings({ store: store2 }).wrap((async (rq: unknown) => { wireLog(rq, fresh); return fresh; }) as never)(
    { op: "res", tier: "server", name: "api.get", args: ["/changed"] } as never,
  ) as { status?: number };
  const e2 = g.__tierlessExecLog!.filter((e) => e.url === "/changed");
  check("a changed resource logs one fresh 200 (wrap-owned), app sees it too", env2?.status === 200 && e2.length === 1 && e2[0].status === 200, JSON.stringify(e2));

  // drift: evicted body on a 304 — the marked 304 is silent, the UNMARKED refetch logs itself
  g.__tierlessExecLog = [];
  const store3 = { index: () => new Map([["/drift", 'W/"d"']]), body: async () => undefined, set: async () => { /* not exercised */ } };
  let calls3 = 0;
  const inner3 = async (rq: unknown) => {
    calls3++;
    const env3 = calls3 === 1 ? { status: 304, headers: {}, body: "" } : { status: 200, headers: {}, body: { re: 1 } };
    wireLog(rq, env3);
    return env3;
  };
  await conditionalCrossings({ store: store3 }).wrap(inner3 as never)({ op: "res", tier: "server", name: "api.get", args: ["/drift"] } as never);
  const e3 = g.__tierlessExecLog!.filter((e) => e.url === "/drift");
  check("drift: one entry — the unmarked refetch's own 200, never the wire 304", e3.length === 1 && e3[0].status === 200, JSON.stringify(e3));

  // cold path: unmarked, wire layer logs as always, the wrap adds nothing
  g.__tierlessExecLog = [];
  const store4 = memoryStore();
  await conditionalCrossings({ store: store4 }).wrap((async (rq: unknown) => { const env4 = { status: 200, headers: { etag: 'W/"c"' }, body: { c: 1 } }; wireLog(rq, env4); return env4; }) as never)(
    { op: "res", tier: "server", name: "api.get", args: ["/cold"] } as never,
  );
  const e4 = g.__tierlessExecLog!.filter((e) => e.url === "/cold");
  check("cold path unchanged: one wire-layer entry, none from the wrap", e4.length === 1 && e4[0].status === 200, JSON.stringify(e4));

  delete g.__TIERLESS_EXEC_LOG__; delete g.__tierlessExecLog;
}

// ---- FRESHNESS: max-age is honored without a crossing (RFC 9111 4.2) ----------------
// The gap InvenTree exposed: /api/icons/ is `public, max-age=86400` with NO etag, so
// revalidation never engaged and the port re-crossed 643 KB on every request where the
// browser served its own memory cache. A crossing that never happens is the fix.
{
  let hits = 0;
  const inner = async (): Promise<unknown> => { hits++; return { status: 200, headers: { "cache-control": "public, max-age=60", vary: "Accept, Cookie" }, body: { icons: 1 } }; };
  const wrap = conditionalCrossings({ store: memoryStore() }).wrap(inner as never);
  const get = (headers?: Record<string, string>): Promise<unknown> =>
    wrap({ op: "res", tier: "server", name: "api.get", args: ["/api/icons/", undefined, { headers: headers ?? {} }] } as never) as never;
  const first = await get() as { body: { icons: number } };
  const second = await get() as { body: { icons: number } };
  check("a fresh response is reused with NO second crossing", hits === 1, `${hits} crossings`);
  check("the reused envelope is the one the app got the first time", second.body.icons === first.body.icons);
  // vary is load-bearing: a request whose vary-named header moved must NOT reuse it
  await get({ accept: "text/csv" });
  check("a vary-named header change forces a real crossing", hits === 2, `${hits} crossings`);
  // and the no-store family is never held
  let nsHits = 0;
  const ns = conditionalCrossings({ store: memoryStore() }).wrap((async () => { nsHits++; return { status: 200, headers: { "cache-control": "no-store" }, body: { x: 1 } }; }) as never);
  await ns({ op: "res", tier: "server", name: "api.get", args: ["/ns"] } as never);
  await ns({ op: "res", tier: "server", name: "api.get", args: ["/ns"] } as never);
  check("no-store is never reused", nsHits === 2, `${nsHits} crossings`);
  // an expired entry falls back to the normal path, it does not serve stale
  let exHits = 0;
  const ex = conditionalCrossings({ store: memoryStore() }).wrap((async () => { exHits++; return { status: 200, headers: { "cache-control": "max-age=0" }, body: { x: 1 } }; }) as never);
  await ex({ op: "res", tier: "server", name: "api.get", args: ["/ex"] } as never);
  await ex({ op: "res", tier: "server", name: "api.get", args: ["/ex"] } as never);
  check("max-age=0 is never reused", exHits === 2, `${exHits} crossings`);
  // a POST to the same path is not a cache lookup
  let pHits = 0;
  const pw = conditionalCrossings({ store: memoryStore() }).wrap((async () => { pHits++; return { status: 200, headers: { "cache-control": "max-age=60" }, body: { x: 1 } }; }) as never);
  await pw({ op: "res", tier: "server", name: "api.get", args: ["/m"] } as never);
  await pw({ op: "res", tier: "server", name: "api.post", args: ["/m"] } as never);
  check("only api.get consults freshness", pHits === 2, `${pHits} crossings`);
}

// a fresh hit must present to a harness as the stock 200 the app saw, like a 304 replay
{
  const g = globalThis as { __TIERLESS_EXEC_LOG__?: boolean; __tierlessExecLog?: Array<{ url?: string; status?: number }> };
  g.__TIERLESS_EXEC_LOG__ = true; g.__tierlessExecLog = [];
  const wrap = conditionalCrossings({ store: memoryStore() }).wrap((async () => ({ status: 200, headers: { "cache-control": "max-age=60" }, body: { f: 1 } })) as never);
  await wrap({ op: "res", tier: "server", name: "api.get", args: ["/fresh"] } as never);
  await wrap({ op: "res", tier: "server", name: "api.get", args: ["/fresh"] } as never);
  const e = g.__tierlessExecLog!.filter((x) => x.url === "/fresh");
  check("a fresh hit logs one app-visible 200 (harness waits still fire)", e.length === 1 && e[0].status === 200, JSON.stringify(e));
  delete g.__TIERLESS_EXEC_LOG__; delete g.__tierlessExecLog;
}

const { pass, fail } = counts();
console.log(fail === 0
  ? `\nOK — conditional crossings give session GETs the browser cache's own revalidation: validated replay on 304, full fetch on change, untouched otherwise — and storage is advisory: no crossing ever waits on a write, a wedged read costs one refetch, cross-page read-your-writes rides the write fence, and replays present to harnesses as the 200 the app saw (${pass} checks)`
  : `\nFAIL (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);

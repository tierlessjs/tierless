// Probe: learned read-ahead (tierless/read-ahead) without a browser: what a recorded test
// run teaches, which reads the gateway then makes itself, what the page may use of them,
// and when it may not. Page and gateway are real peers over an in-memory pipe.
//
// Run:  node test/probes/read-ahead.mts
import { makeHost, answerWith, batchExec, execOver } from "tierless";
import { recordRequests, learnReads, readAhead, earlyAnswers, wroteElsewhere, EARLY_MS, type ReadRules, type RequestRecord } from "tierless/read-ahead";
import { AUTH_FIELD, SESSION_AUTH_HEADER, cookieSessionAuth } from "tierless/adapt-session-auth";
import { makePeer, RawJsonBody } from "tierless/transport";
import type { Exec, Peer, ResourceRequest } from "../../packages/tierless/src/types.mjs";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
console.log("Probe: learned read-ahead\n");

// ---- the parts of a browser the page's side touches ---------------------------------------
const g = globalThis as { location?: unknown; addEventListener?: unknown };
const onUser: (() => void)[] = [];
g.addEventListener = (_: string, cb: () => void) => { onUser.push(cb); };
const goTo = (address: string): void => { const u = new URL(address, "http://app"); g.location = { pathname: u.pathname, search: u.search, hash: u.hash }; };

interface Env { status: number; headers?: Record<string, string>; body?: any; [k: string]: unknown }
type Backend = (path: string, req: ResourceRequest) => Env | Promise<Env>;
const H = { authorization: "Bearer t" };
const id = (n: number): string => `0000000${n}-aaaa-4bbb-8ccc-00000000000${n}`;

/** A page load on a gateway: the page's requests, and what the backend and the page's
 *  socket saw. `by`: read ahead by these rules; `record`: write requests down instead;
 *  `batch`: requests made at once cross as one. */
function open(backend: Backend, { by, record, batch }: { by?: ReadRules; record?: RequestRecord[]; batch?: true } = {}) {
  const saw: string[] = [], sent: string[] = [], ended: [string, number | undefined][] = [], closing: (() => void)[] = [];
  const exec: Exec = async (req) => {
    saw.push(req.name.slice(4) + " " + String(req.args[0]));
    const { body, ...env } = await backend(String(req.args[0]), req);
    return body === undefined ? env : { ...env, body: req.raw ? new RawJsonBody(JSON.stringify(body)) : body };
  };
  const inbox: ((obj: any, bin: Uint8Array | null) => void)[] = [];
  const end = (mine: number): Peer => makePeer({
    send: (obj, bin) => { const text = JSON.stringify(obj); setTimeout(() => { inbox[1 - mine](JSON.parse(text), bin ?? null); }, 1); },
    onMessage: (cb) => { inbox[mine] = cb; }, onClose: (cb) => { closing.push(cb); }, close: () => {},
  });
  const page = end(0), gateway = end(1);
  const ahead = by && readAhead(exec, by, { ...gateway, request: (msg, bin) => { sent.push((msg as { type: string }).type); return gateway.request(msg, bin); } }, (p, waited) => { ended.push([p, waited]); });
  const host = makeHost({ bundle: { PROGRAMS: {}, __unwind: () => false } as never, tier: "server", exec: ahead ? ahead.exec : recordRequests(exec, (r) => { record?.push(JSON.parse(JSON.stringify(r)) as RequestRecord); }) });
  answerWith(gateway, () => host);
  const early = earlyAnswers(page, { addEventListener: (_, cb) => { closing.unshift(cb); } });
  const base = batch ? batchExec(page) : page, asked: string[] = [];   // asked: what had to cross
  const peer: Peer = { ...base, request: async (payload, bin, req) => {   // as connect() does it
    const a = req && early.ask(req), e = await a?.answer;
    if (!e) asked.push(req!.name.slice(4) + " " + String(req!.args[0]));
    return e ?? base.request({ ...payload, ...a?.from }, bin);
  } };
  const request = async (name: string, path: string, headers: Record<string, string> = H, exec: Exec = (r) => execOver(peer, r)): Promise<Env> => {
    message("Window");                                             // keycloak-js asks a frame before every request
    const env = await exec({ op: "resource", tier: "server", name: "api." + name, args: [path, undefined, { headers }] }) as Env;
    await wait(3);                                                 // the page works on the answer before it asks again
    return env;
  };
  return { get: (path: string, headers?: Record<string, string>) => request("get", path, headers), post: (path: string) => request("post", path), request, peer, asked, saw, sent, ended, host, ahead, close: () => { for (const f of closing) f(); } };
}
const act = (): void => { for (const f of onUser) f(); };
/** The app reads a message that came this way. */
const message = (channel: string): void => {
  const from = Object.defineProperty(new EventTarget(), Symbol.toStringTag, { value: channel }), e = new MessageEvent("message", { data: "x" });
  from.dispatchEvent(e);
  void e.data;
};

type Page = ReturnType<typeof open>;
/** What four test runs of this page script teach, the page being at `at(i)`. */
async function record(backend: Backend, at: (i: number) => string, script: (p: Page, i: number) => Promise<unknown>, loads = 4): Promise<RequestRecord[]> {
  const records: RequestRecord[] = [];
  for (let i = 1; i <= loads; i++) {
    goTo(at(i));
    const p = open(backend, { record: records });
    await script(p, i);
    await wait(5); p.close();
  }
  return records;
}
const learn = async (...a: Parameters<typeof record>): Promise<ReadRules> => learnReads(await record(...a));

// ---- an app: settings, then the workspace named in the page's address, then the user's
//      place in it. It marks the visit, and reads what is new after that. Opening a
//      project reads its builds, then the newest build ------------------------------------
let made = 0;
const app: Backend = (path, req) => {
  if (req.name === "api.post") return { status: 201, headers: { location: `http://b${path}/${id(5 + (made = (made + 1) % 4))}` } };
  if (path.endsWith("/builds")) return { status: 200, body: [{ id: id(9 - Number(path.at(-8))), n: 1 }, { id: id(9), n: 2 }] };
  if (path.startsWith("/api/builds/")) return { status: 200, body: { log: { key: "log-" + path.slice(12, 20) } } };
  return { status: 200, body: { path } };
};
const records = await record(app, (i) => `/app/?theme=dark#/${id(i)}/projects`, async (p, i) => {
  await p.get("/api/settings");
  await p.get(`/api/ws/${id(i)}`);
  await p.get(`/api/ws/${id(i)}/me?full=true`);
  if (i < 3) await p.get("/api/news");                             // half of the time: not a rule
  await p.post("/api/visits"); await p.get("/api/new");
  act();
  const builds = (await p.get(`/api/projects/${id(i + 4)}/builds`)).body as { id: string }[];
  const build = await p.get("/api/builds/" + builds[0].id);
  await p.get("/api/logs/" + (build.body as { log: { key: string } }).log.key);
  act();
  const note = await p.post(`/api/ws/${id(i)}/notes`);
  await p.get(`/api/ws/${id(i)}/notes/${note.headers!.location.split("/").pop()}`);
  message("EventSource");                                          // the server says a build is done
  await p.get("/api/status");
});
const rules = learnReads(records);
const after = (k: string): string[] => rules.after[k] ?? [];
check("one record per request, in the order the page asked", records.length === 4 * 11 + 2 && eq(records.filter((r) => r.s === records[0].s).map((r) => r.n), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), records.length);
check("ids in addresses are found without being told", eq(Object.keys(rules.data).sort(), ["#/", "/api/builds/", "/api/logs/", "/api/projects/", "/api/ws/", "/api/ws/*/notes/"]), rules.data);
check("of a list in an answer only the first item is looked at", eq(records.find((r) => r.path.endsWith("/builds"))!.has, ["[0].id", "[0].n"]), records.find((r) => r.path.endsWith("/builds")));
check("a constant and a value from the page's address", eq(after("get /api/settings"), ["/api/ws/{page #1}", "/api/ws/{page #1}/me?full=true"]), after("get /api/settings"));
check("a value from the address of the request before", eq(after("get /api/ws/*"), ["/api/ws/{request 3}/me?full=true"]), after("get /api/ws/*"));
check("an id from the answer, the first of a list", eq(after("get /api/projects/*/builds"), ["/api/builds/{answer [0].id}"]), after("get /api/projects/*/builds"));
check("one from deeper in an answer", eq(after("get /api/builds/*"), ["/api/logs/{answer log.key}"]), after("get /api/builds/*"));
check("the id of what a write created, from its Location", eq(after("post /api/ws/*/notes"), ["/api/ws/{request 3}/notes/{answer @location}"]), after("post /api/ws/*/notes"));
check("a read made half of the time is no rule", !JSON.stringify(rules.after).includes("/api/news"));
check("a read that waits for a write belongs to the write", eq(after("post /api/visits"), ["/api/new"]) && !JSON.stringify(after("get /api/settings")).includes("/api/new"), rules.after);
check("nothing follows across a user's action, or a message the page received", !JSON.stringify([after("get /api/settings"), after("get /api/ws/*/me?full"), after("post /api/ws/*/notes")]).match(/projects|status/));
check("what a page always had when it asked", eq(rules.waits["get /api/ws/*/me?full"].sort(), ["get /api/settings", "get /api/ws/*"]), rules.waits);
{
  const of = (...n: number[]): RequestRecord[] => { const s = [...new Set(records.map((r) => r.s))]; return records.filter((r) => n.includes(s.indexOf(r.s))); };
  check("two page loads teach nothing, three do", eq(learnReads(of(0, 1)).after, {}) && !eq(learnReads(of(0, 1, 2)).after, {}));
  const learnsMe = (f: (r: RequestRecord) => RequestRecord): boolean => JSON.stringify(learnReads(records.map((r) => (r.path.includes("/me") ? f(r) : r))).after).includes("/me");
  check("no rule for a read that fails or that sends other headers", learnsMe((r) => r) && !learnsMe((r) => ({ ...r, ok: false })) && !learnsMe((r) => ({ ...r, hdr: 1 })));
  check("an ETag is fine on a small answer; a large one is left to the browser's own copy", learnsMe((r) => ({ ...r, etag: 2_000 })) && !learnsMe((r) => ({ ...r, etag: 200_000 })));
}

{
  const batched: RequestRecord[] = [], p = open(app, { record: batched, batch: true });
  await Promise.all([p.get("/api/flags"), p.get("/api/limits")]);
  check("requests that cross as one are written down one by one", eq(batched.map((r) => [r.n, r.path, r.page]), [[0, "/api/flags", batched[0]?.page], [1, "/api/limits", batched[0]?.page]]) && !!batched[0].page, batched);
}

// ---- served by those rules ------------------------------------------------------------------
goTo(`/app/#/${id(8)}/projects`);
const WS = `/api/ws/${id(8)}`, ME = WS + "/me?full=true";
{
  const p = open(app, { by: rules });
  await p.get("/api/settings");
  const ws = await p.get(WS), me = await p.get(ME);
  check("a chain of three costs the page one round trip", eq(p.asked, ["get /api/settings"]) && ws.body.path === WS && me.body.path === ME, p.asked);
  check("the backend answers each once", p.saw.length === 3, p.saw);
  await p.get(WS);
  check("an early answer is good for one request", eq(p.asked, ["get /api/settings", "get " + WS]), p.asked);
  await wait(10);
  check("the gateway hears which ones were used", eq(p.ended.slice(0, 2).map(([path, waited]) => [path, waited !== undefined]), [[WS, true], [ME, true]]), p.ended);
}
{
  const p = open(app, { by: rules });
  await p.get(`/api/projects/${id(3)}/builds`);
  const build = await p.get("/api/builds/" + id(6)), log = await p.get("/api/logs/log-00000006");
  check("so does one whose ids come from the answers", eq(p.asked, [`get /api/projects/${id(3)}/builds`]) && build.status === 200 && log.status === 200, p.asked);
  const note = await p.post(WS + "/notes"), where = `${WS}/notes/${note.headers!.location.split("/").pop()}`;
  await p.get(where);
  check("a write brings what it created along", eq(p.asked.slice(1), ["post " + WS + "/notes"]), p.asked);
}

// ---- the backend sees them in the page's order -------------------------------------------------
/** A backend that takes its time and notes when it starts and ends each request. */
const timed = (takes: (path: string) => number | Promise<unknown>) => {
  const log: string[] = [];
  return { log, backend: (async (path) => { log.push("> " + path); const t = takes(path); await (typeof t === "number" ? wait(t) : t); log.push("< " + path); return { status: 200, body: { path } }; }) as Backend };
};
const gate = (): { open(): void; passed: Promise<unknown> } => { let open!: () => void; const passed = new Promise<void>((r) => { open = r; }); return { open, passed }; };
{
  const { log, backend } = timed((path) => (path === WS ? 20 : 0)), p = open(backend, { by: rules });
  await p.get("/api/settings"); await p.get(WS); await p.get(ME);
  check("a read waits for the answer the page always had first", eq(log, ["> /api/settings", "< /api/settings", "> " + WS, "< " + WS, "> " + ME, "< " + ME]) && p.asked.length === 1, log);
}
{
  let ws = gate();
  const { log, backend } = timed((path) => (path === WS ? ws.passed : 0)), p = open(backend, { by: rules });
  await p.get("/api/settings");
  const me = await p.get(ME);
  check("a page that asks sooner is not held up", me.status === 200 && eq(p.asked, ["get /api/settings", "get " + ME]), p.asked);
  ws.open(); await wait(20);
  check("and that read is not made again", log.includes("< " + WS) && log.filter((x) => x === "> " + ME).length === 1, log);
  ws = gate(); log.length = 0;
  const q = open(backend, { by: rules });
  await q.get("/api/settings"); act(); await q.get("/api/x"); ws.open(); await wait(20);
  check("what was not started when the user acts is not made", log.includes("< " + WS) && !log.includes("> " + ME), log);
}
{
  // two at once, then a plan that needs both; and a telemetry write nobody waits for
  const script = async (p: Page): Promise<void> => { await Promise.all([p.get("/api/flags"), p.get("/api/limits")]); const sent = p.post("/api/telemetry"); await p.get("/api/plan"); await sent; };
  const slow = (path: string): number => ({ "/api/telemetry": 40, "/api/limits": 25, "/api/flags": 10 })[path] ?? 0;
  const both = await learn(timed(slow).backend, () => "/app/", async (p) => { await p.get("/api/settings"); await script(p); });
  check("a write the page does not wait for is no end", eq(both.after["get /api/flags"], ["/api/plan"]) && eq(both.after["get /api/limits"], ["/api/plan"]), both.after);
  const reads = (log: string[]): string[] => log.filter((x) => !x.includes("telemetry"));
  const { log, backend } = timed(slow), p = open(backend, { by: both });
  await p.get("/api/settings"); await script(p);
  const order = ["> /api/flags", "> /api/limits", "< /api/flags", "< /api/limits", "> /api/plan", "< /api/plan"];
  check("what a page asks for at once is made at once, and what needs both after both", eq(reads(log), ["> /api/settings", "< /api/settings", ...order]) && eq(p.asked, ["get /api/settings", "post /api/telemetry"]), [log, p.asked]);
  const q = open(backend, { by: both }); log.length = 0;
  await script(q);
  check("two requests of the page bring one follower", eq(reads(log), order) && !q.asked.includes("get /api/plan"), log);
}
{
  // sometimes a banner comes in between, and the menu follows either way
  const script = async (p: Page, i: number): Promise<void> => { await p.get("/api/me"); if (i % 2) await p.get("/api/banner"); await p.get("/api/menu"); };
  const menu = await learn(app, () => "/app/", script, 6), p = open(app, { by: menu });
  await script(p, 1);
  check("a read that has been made and not used yet is not made again", eq(menu.after, { "get /api/me": ["/api/menu"], "get /api/banner": ["/api/menu"] }) && p.saw.length === 3 && !p.asked.includes("get /api/menu"), [menu.after, p.saw]);
}

// ---- what pages have in common, and what they don't ---------------------------------------------
{
  // an order names two people, and a customer or none; two of them have a parent. The actions
  // are asked for by the page's own address
  const order = (n: number): object => ({ owner: 20 + n, buyer: 40 + n, customer: n % 5 < 3 ? 70 + n : null, parent: n < 4 ? 90 + n : null });
  const backend: Backend = (path) => ({ status: 200, body: path.startsWith("/api/orders/") ? order(Number(path.slice(12))) : {} });
  const learned = await learn(backend, (i) => (i % 2 ? `/app/orders/${i}/edit` : `/app/parts/${i}`), async (p, i) => {
    await p.get("/api/me");
    if (i % 2 === 0) { await p.get(`/api/parts/${i}`); return; }
    const order = await p.get(`/api/orders/${i}`);
    await p.get(`/api/actions?at=%2Forders%2F${i}%2Fedit`);
    await p.get("/api/users/" + order.body.owner); await p.get("/api/users/" + order.body.buyer);
    await p.get("/api/users/61");                                  // the same one in every test, and nothing says why
    if (order.body.customer) await p.get("/api/customers/" + order.body.customer);
    if (order.body.parent) await p.get("/api/parents/" + order.body.parent);
    await p.get("/api/orders/stats");
  }, 14);
  const on = (page: string, kind = "get /api/me"): string[] => learned.after[kind + " " + page] ?? [];
  check("each kind of page has its own", eq(on("@/app/parts/*#"), ["/api/parts/{page 3}"]) && on("@/app/orders/*/edit#")[0] === "/api/orders/{page 3}" && !learned.after["get /api/me"], learned.after);
  check("an id inside a longer value", on("@/app/orders/*/edit#").includes("/api/actions?at=%2Forders%2F{page 3}%2Fedit"), on("@/app/orders/*/edit#"));
  const links = (learned.after["get /api/orders/*"] ?? []).filter((x) => x.includes("{answer"));
  check("no id of the test run's own gets into a rule", !JSON.stringify(learned.after).includes("/api/users/61"), learned.after);
  check("two links of one kind, and one that is sometimes empty; not one seen on two page loads", eq(links, ["/api/users/{answer owner}", "/api/users/{answer buyer}", "/api/customers/{answer customer}"]), links);
  check("a word where ids are is not one", eq(learned.data["/api/orders/"], ["stats"]) && !Object.keys(learned.after).some((k) => k.startsWith("get /api/orders/stats")), learned.data);
  for (const [n, name] of [[7, "is followed"], [9, "is not, when it is empty"]] as const) {
    goTo(`/app/orders/${n}/edit`);
    const p = open(backend, { by: learned });
    await p.get("/api/me"); await wait(20);
    check("it " + name, eq(p.saw.filter((x) => x.includes("customers")), n === 7 ? ["get /api/customers/77"] : []), p.saw);
  }
  const some = await learn(backend, (i) => (i > 30 ? "/app/print" : "/app/list"), async (p, i) => { await p.get("/api/me"); if (i <= 30) await p.get("/api/menu"); }, 33);
  check("so has a kind of page where nothing follows", eq(some.after, { "get /api/me": ["/api/menu"], "get /api/me @/app/print#": [] }), some.after);
  const twice = await learn(backend, () => "/app/", async (p) => { for (let i = 0; i < 12; i++) { await p.get("/api/jobs"); await p.get("/api/news"); } });
  check("a request made again does not follow itself", eq(twice.after, { "get /api/jobs": ["/api/news"], "get /api/news": ["/api/jobs"] }), twice.after);
  const { after: general } = await learn(backend, (i) => `/app/p${"abcd"[i]}`, async (p) => { await p.get("/api/me"); await p.get("/api/menu"); });
  check("what holds on every page is kept once, for pages the test run did not see", eq(general, { "get /api/me": ["/api/menu"] }), general);
}
goTo(`/app/#/${id(8)}/projects`);

// ---- and nothing out of date ---------------------------------------------------------------------
{
  // the backend counts writes; every read says how many it had seen
  const counting = (ws?: Promise<unknown>): Backend => { let version = 0; return async (path, req) => { if (req.name !== "api.get") { version++; return { status: 200 }; } const v = version; if (path === WS) await ws; return { status: 200, body: { v } }; }; };
  const p = open(counting(), { by: rules });
  await p.get("/api/settings"); await p.post("/api/other");
  check("after a write the page never gets an answer from before it", (await p.get(WS)).body.v === 1 && p.asked.length === 3, p.asked);
  await wait(10);
  check("the gateway hears which ones were not used", p.ended.length >= 2 && p.ended.every(([, waited]) => waited === undefined), p.ended);
  let ws = gate();
  const q = open(counting(ws.passed), { by: rules });
  await q.get("/api/settings"); await q.post("/api/other");
  const asked = q.get(WS); ws.open();
  check("not even one still on its way", (await asked).body.v === 1);
  ws = gate();
  const r = open(counting(ws.passed), { by: rules });
  await r.get("/api/settings");
  const waiting = r.get(WS); await wait(20); ws.open(); await waiting; await wait(10);
  check("a read asked for while its answer is on the way waits for it, and says how long", eq(r.asked, ["get /api/settings"]) && (r.ended[0]?.[1] ?? 0) >= 15, r.ended);
}
{
  const again = async (between: (p: ReturnType<typeof open>) => unknown, headers: Record<string, string> = H): Promise<boolean> => { const p = open(app, { by: rules }); await p.get("/api/settings"); await between(p); await p.get(WS, headers); return p.asked.length > 1; };
  const atGateway = (name: string) => async (p: ReturnType<typeof open>): Promise<void> => { await p.ahead!.exec({ op: "resource", tier: "server", name: "api." + name, args: ["/api/x"] }); await wait(5); };
  check("(nothing in between: no second round trip)", !await again(() => {}));
  check("the page asks itself after the user acted", await again(act));
  for (const c of ["WebSocket", "EventSource", "BroadcastChannel"]) check(`after a message on a ${c}`, await again(() => { message(c); }));
  check("not after one from inside the page", !await again(() => { for (const c of ["Window", "Worker", "MessagePort"]) message(c); }));
  check("after a write that went past the session", await again(wroteElsewhere));
  check("after code at the gateway wrote", await again(atGateway("delete")));
  check("after it called something unknown", await again(atGateway("quote")));
  check("after a run there that may have written", await again((p) => { p.ahead!.changed(); return wait(5); }));
  check("not after code there read", !await again(atGateway("get")));
  const p = open(app, { by: rules });
  await p.get("/api/x"); await p.ahead!.exec({ op: "resource", tier: "server", name: "api.get", args: ["/api/settings"] }); await wait(10);
  check("and nothing is read ahead for code there", p.sent.length === 0 && p.saw.length === 2, p.saw);
  check("with other headers", await again(() => {}, { authorization: "Bearer other" }));
  check("but not with another CSRF token or trace id, an empty header, or a check of the browser's copy", !await again(() => {}, { ...H, "X-CSRFToken": "a", traceparent: "00-1-2-01", "X-Request-Id": "7", "X-Extra": "", "if-none-match": '"1"' }));
  check(`after ${EARLY_MS} ms`, await again(() => wait(EARLY_MS + 20)));
}
{
  const p = open((path, req) => (path === WS ? { status: 404, body: {} } : app(path, req)), { by: rules });
  await p.get("/api/settings");
  check("a read that failed early is made by the page", (await p.get(WS)).status === 404 && p.asked.length === 2 && p.saw.filter((x) => x === "get " + WS).length === 2, p.saw);
  const q = open((path, req) => (path === "/api/settings" ? { status: 500, body: {} } : app(path, req)), { by: rules });
  await q.get("/api/settings"); await wait(10);
  check("nothing comes along with a failed answer", q.sent.length === 0, q.sent);
  const r = open((path, req) => (path === "/api/settings" ? { status: 304 } : app(path, req)), { by: rules });
  await r.get("/api/settings", { ...H, "If-None-Match": '"7"' }); await r.get(WS);
  check("a 304 is an answer like any other", r.asked.length === 1, r.asked);
  const conditional: unknown[] = [];
  const s = open((path, req) => { conditional.push(...Object.keys((req.args[2] as { headers: object }).headers).filter((k) => /none-match/i.test(k)).map(() => path)); return app(path, req); }, { by: rules });
  await s.get("/api/settings", { ...H, "If-None-Match": '"7"' });
  check("the check of one copy is not sent for another", eq(conditional, ["/api/settings"]), conditional);
}
{
  const endless = open((path) => ({ status: 200, body: { next: Number(path.slice(3)) + 1 } }), { by: { data: { "/n/": [] }, after: { "get /n/*": ["/n/{answer next}"] }, waits: {} } });
  await endless.get("/n/1"); await wait(100);
  check("an endless chain stops", endless.saw.length > 10 && endless.saw.length <= 51, endless.saw.length);
}
{
  // cookie sessions: an answer renews the cookie, and the reads after it must carry the new one
  const cookies: (string | undefined)[] = [];
  const renew = (at: string, blob: string): Backend => (path, req) => { cookies.push((req.args[2] as { headers: Record<string, string> }).headers[SESSION_AUTH_HEADER]); return { ...app(path, req) as Env, ...(path === at ? { [AUTH_FIELD]: { blob, claim: "c" } } : {}) }; };
  let p = open(renew("/api/settings", "second"), { by: rules });
  const as = cookieSessionAuth({ gateway: "http://gw", hello: Promise.resolve({ blob: "first" }), fetchImpl: async () => new Response("{}") }).wrap((r) => execOver(p.peer, r));
  await p.request("get", "/api/settings", H, as); await p.request("get", WS, H, as);
  check("reads after a renewed cookie carry the new one, and are used", p.asked.length === 1 && eq(cookies, ["first", "second", "second"]), [p.asked, cookies]);
  p = open(renew(WS, "third"), { by: rules }); cookies.length = 0;
  await p.request("get", "/api/settings", H, as); await wait(10); act();
  await p.request("get", "/api/x", H, as);
  check("one renewed by an early answer is used from then on, and kept if nobody asks for that answer", eq(cookies, ["second", "second", "third", "third"]), cookies);
}
{
  const p = open(async (path) => { if (path === WS) await wait(50); return { status: 200, body: {} }; }, { by: rules });
  await p.get("/api/settings");
  const waiting = p.get(WS).then(() => "answered", () => "failed");
  await wait(5); p.close();
  check("a page waiting when the socket closes is let go", await Promise.race([waiting, wait(500).then(() => "hangs")]) === "failed");
  const ws = gate(), q = open(timed((path) => (path === WS ? ws.passed : 0)).backend, { by: rules });
  await q.get("/api/settings"); q.close(); ws.open(); await wait(20);
  check("nothing more is read for a page that is gone", eq(q.saw, ["get /api/settings", "get " + WS]) && eq(q.ended, [[WS, undefined]]), [q.saw, q.ended]);
}

const { pass, fail } = counts();
if (fail) { console.log(`\nFAIL (${pass} passed, ${fail} failed)`); process.exit(1); }
console.log(`\nOK — learned read-ahead: a test run teaches which reads follow which, the gateway makes them in the page's order, and no answer outlives a write, a user's action, a message or its use (${pass} checks)`);
process.exit(0);

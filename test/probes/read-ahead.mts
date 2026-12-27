// Probe: learned read-ahead (tierless/read-ahead) without a browser: what a recorded test
// run teaches, which reads the gateway then makes itself, what the page may use of them,
// and when it may not. Page and gateway are real peers over an in-memory pipe.
//
// Run:  node test/probes/read-ahead.mts
import { makeHost, answerWith, batchExec, execOver } from "tierless";
import { axiosAdapter } from "tierless/adapt-axios";
import { fetchAdapter } from "tierless/adapt-fetch";
import { recordRequests, learnReads, readAhead, earlyAnswers, EARLY_MS, type ReadAhead, type ReadRules, type RequestRecord } from "tierless/read-ahead";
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
const onUser = new Map<string, () => void>();
g.addEventListener = (ev: string, cb: () => void) => { onUser.set(ev, cb); };
const crashed: unknown[] = [];
process.on("unhandledRejection", (e) => { crashed.push(e); });
const goTo = (address: string): void => { const u = new URL(address, "http://app"); g.location = { pathname: u.pathname, search: u.search, hash: u.hash }; };

interface Env { status: number; headers?: Record<string, string>; body?: any; [k: string]: unknown }
type Backend = (path: string, req: ResourceRequest) => Env | Promise<Env>;
const H = { authorization: "Bearer t" };
const id = (n: number): string => `0000000${n}-aaaa-4bbb-8ccc-00000000000${n}`;

/** A page load on a gateway: the page's requests, and what the backend and the page's
 *  socket saw. `by`: read ahead by these rules, on a gateway of its own or on one that has
 *  served others; `record`: write requests down instead; `batch`: requests made at once
 *  cross as one; `onSend`: when the gateway sends this. */
function open(backend: Backend, { by, record, batch, onSend }: { by?: ReadRules | ReadAhead; record?: RequestRecord[]; batch?: true; onSend?: (type: string) => void } = {}) {
  const saw: string[] = [], sent: string[] = [], ended: [string, number | undefined][] = [], closing: (() => void)[] = [];
  const exec: Exec = async (req) => {
    saw.push(req.name.slice(4) + " " + String(req.args[0]));
    const { body, ...env } = await backend(String(req.args[0]), req);
    return body === undefined ? env : { ...env, body: req.raw && typeof body !== "string" ? new RawJsonBody(JSON.stringify(body)) : body };
  };
  const inbox: ((obj: any, bin: Uint8Array | null) => void)[] = [];
  const end = (mine: number): Peer => makePeer({
    send: (obj, bin) => { const text = JSON.stringify(obj); setTimeout(() => { inbox[1 - mine](JSON.parse(text), bin ?? null); }, 1); },
    onMessage: (cb) => { inbox[mine] = cb; }, onClose: (cb) => { closing.push(cb); }, close: () => {},
  });
  const page = end(0), gateway = end(1);
  const ahead = by && (typeof by === "function" ? by : readAhead(by))(exec, { ...gateway, request: (msg, bin) => { const { type } = msg as { type: string }; sent.push(type); onSend?.(type); return gateway.request(msg, bin); } }, (p, waited) => { ended.push([p, waited]); });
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
const act = (ev = "pointerdown"): void => { onUser.get(ev)!(); };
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
  check("no rule for an answer that is not worth sending early", learnsMe((r) => r) && !learnsMe((r) => ({ ...r, large: true })));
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

// ---- each waits for what it needs ---------------------------------------------------------------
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
  check("a read is made again after a request that always came before it", eq(menu.after, { "get /api/me": ["/api/menu"], "get /api/banner": ["/api/menu"] }) && eq(p.asked, ["get /api/me", "get /api/banner"]) && eq(p.saw, ["get /api/me", "get /api/menu", "get /api/banner", "get /api/menu"]), [menu.after, p.saw]);
  const q = open(app, { by: menu });
  await q.get("/api/me"); await q.get("/api/settings"); await q.get("/api/menu");
  check("not after any other", eq(q.saw, ["get /api/me", "get /api/menu", "get /api/settings"]), q.saw);
}
{
  // an import runs until the page has looked `needed` times; in the tests once is enough. The
  // address of job 7 can't be learned, so nothing says that it comes before the items
  let looks = 0, needed = 1;
  const backend: Backend = (path, req) => {
    if (req.name === "api.post") { looks = 0; return { status: 202, body: { jobs: [{ id: 3 }, { id: 7 }] } }; }
    return { status: 200, body: path.startsWith("/api/jobs/") ? { done: ++looks >= needed } : { items: looks >= needed ? 1 : 0 } };
  };
  const script = (job: number) => async (p: Page): Promise<number> => { await p.get("/api/me"); await p.post("/api/imports"); while (!(await p.get(`/api/jobs/${job}`)).body.done) await wait(5); return (await p.get("/api/items")).body.items as number; };
  const first = await learn(backend, () => "/imports", script(3)), other = await learn(backend, () => "/imports", script(7));
  const p = open(backend, { by: first }), q = open(backend, { by: other });
  needed = 3;
  check("a page that asks until a job is done gets what the job made", await script(3)(p) === 1 && eq(first.after["post /api/imports"], ["/api/jobs/{answer jobs[0].id}", "/api/items"]), [first.after, p.saw]);
  check("in one round trip less", !p.asked.includes("get /api/items"), p.asked);
  needed = 1;
  check("also if it had been read before the page asked at all", await script(7)(q) === 1 && eq(other.after["post /api/imports"], ["/api/items"]) && q.saw.indexOf("get /api/items") < q.saw.indexOf("get /api/jobs/7"), [other.after, q.saw]);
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
  check("a read made again does not follow itself", eq(twice.after, { "get /api/jobs": ["/api/news"], "get /api/news": ["/api/jobs"] }), twice.after);
  const { after: general } = await learn(backend, (i) => `/app/p${"abcd"[i]}`, async (p) => { await p.get("/api/me"); await p.get("/api/menu"); });
  check("what holds on every page is kept once, for pages the test run did not see", eq(general, { "get /api/me": ["/api/menu"] }), general);
}
{
  const plain: Backend = (path, req) => (req.name === "api.post" ? { status: 201 } : { status: 200, body: { path } });
  const teach = async (at: (i: number) => string, script: (p: Page, i: number) => Promise<unknown>, backend = plain, loads?: number): Promise<ReadRules["after"]> => (await learn(backend, at, script, loads)).after;
  /** Ask for all of these, one after the other. */
  const all = async (p: Page, ...paths: string[]): Promise<void> => { for (const path of paths) await p.get(path); };

  // one project and one user in the test data: every number is a 1
  const ones = await teach(() => "/projects/1", (p) => all(p, "/api/me", "/api/tasks?project=1&owner=1&page=1&limit=1&$top=1"), () => ({ status: 200, body: { user: 1 } }));
  check("page numbers and sizes are no ids", eq(ones["get /api/me"], ["/api/tasks?project={page 2}&owner={page 2}&page=1&limit=1&$top=1"]), ones);
  const own = await teach((i) => `/orders/${i}`, (p) => all(p, "/api/me", "/api/users/1234", `/api/tasks?ws=${id(6)}`, "/api/tasks?from=2026-12-26", "/api/files?access_token=eyJhbGci0iJ9.eyJ1c2Vy", "/api/icons?max=100&at=%2Fparts%2Findex%2Fall"));
  check("an id, a date or a token of the test run's own gets into no rule, in a query either", eq(own["get /api/me"], ["/api/icons?max=100&at=%2Fparts%2Findex%2Fall"]), own);
  const inside = await teach(() => "/orders/20", (p) => all(p, "/api/me", "/api/tasks?q=status%20%3D%20open&days=30&ids=4,20,5"));
  check("an escape or part of a number is no id", eq(inside["get /api/me"], ["/api/tasks?q=status%20%3D%20open&days=30&ids=4,{page 2},5"]), inside);
  const rows = await teach(() => "/items", (p) => all(p, "/api/items", "/api/thumbs?item=101&w=64", "/api/thumbs?item=102&w=64", "/api/thumbs?item=103&w=64"), () => ({ status: 200, body: [{ id: 101 }, { id: 102 }, { id: 103 }] }));
  check("nor do the ids of a list's other items", eq(rows["get /api/items"], ["/api/thumbs?item={answer [0].id}&w=64"]), rows);
  const keys = await teach(() => "/tasks", (p, i) => all(p, "/api/me", "/api/tasks?s[]=open&s[]=late", i === 1 ? "/api/projects?page=1&filter=open" : "/api/projects?page=1&filter"), plain, 6);
  check("a query key without a value, and one that is there twice", eq(keys["get /api/me"], ["/api/tasks?s[]=open&s[]=late", "/api/projects?page=1&filter"]), keys);
  const words = await teach((i) => (i % 2 ? "/home" : `/projects/${id(i)}`), (p, i) => (i % 2 ? all(p, "/api/me", "/api/projects/recent", "/api/projects/stats", "/api/projects/tags") : all(p, "/api/me", `/api/projects/${id(i % 4)}`, `/api/projects/${id(i % 4)}/tasks`)), plain, 8);
  check("an id is one beside many words, too", eq(words["get /api/projects/*"], ["/api/projects/{request 3}/tasks"]) && eq(words["get /api/projects/recent"], ["/api/projects/stats", "/api/projects/tags"]), words);
  const ending = await teach((i) => `/orders/${i}`, (p, i) => all(p, "/api/me", `/orders/${i}.json`));
  check("and one with an ending", eq(ending["get /api/me"], ["/orders/{page 2}.json"]), ending);
  const rpc = await teach(() => "/", (p) => all(p, "/rpc?method=me", "/rpc?method=menu&limit=5", "/rpc?method=news"));
  check("a query can say what is asked for", eq(rpc["get /rpc?method=me"], ["/rpc?method=menu&limit=5", "/rpc?method=news"]), rpc);
  const json = await teach(() => "/", (p) => all(p, "/api/me", '/api/tasks?filter={"a":"b c"}')), served = open(plain, { by: { data: {}, after: json, waits: {} } });
  await all(served, "/api/me", '/api/tasks?filter={"a":"b c"}');
  check("braces in an address are only braces", served.asked.length === 1, [json, served.asked]);
  const often = await teach(() => "/", async (p) => { await all(p, "/api/me", "/api/realm", "/api/who"); await wait(40); await p.get("/api/realm"); });
  check("a read made twice has the place of the first", eq(often["get /api/me"], ["/api/realm", "/api/who"]), often);
  const timer = await teach(() => "/", async (p) => { await all(p, "/api/me", "/api/menu"); await wait(550); await p.get("/api/badge"); });
  check("a read half a second later waits for something else", eq(timer, { "get /api/me": ["/api/menu"] }), timer);
  const search = async (p: Page, pause: number): Promise<void> => { await p.get("/api/me"); await p.post("/api/notes"); await wait(pause); await p.get("/api/search"); };
  const paused = await teach(() => "/", (p) => search(p, 120)), once = await teach(() => "/", (p, i) => search(p, i === 1 ? 0 : 120));
  check("so does one that is never quick after a write", eq(paused, {}) && eq(once, { "post /api/notes": ["/api/search"] }), [paused, once]);
  const typing = await teach(() => "/", async (p) => { await p.get("/api/me"); await wait(120); await p.get("/api/search"); });
  check("after a read that is no reason", eq(typing, { "get /api/me": ["/api/search"] }), typing);
  const ping = await teach(() => "/", async (p) => { await p.get("/api/me"); act(); await p.request("head", "/api/ping"); await p.get("/api/details"); });
  check("a click counts, whatever is asked for first after it", eq(ping, {}), ping);
  const save = async (p: Page): Promise<void> => { await p.get("/api/x"); act(); await p.post("/api/notes"); await all(p, "/api/notes", "/api/stats"); };
  const saved = open(plain, { by: await learn(plain, () => "/", save) });
  await save(saved);
  check("what was written is read again, and what follows that", eq(saved.asked, ["get /api/x", "post /api/notes"]) && eq(saved.saw, ["get /api/x", "post /api/notes", "get /api/notes", "get /api/stats"]), [saved.asked, saved.saw]);

  const sizes: Record<string, Env> = { "/api/doc": { status: 200, headers: { etag: "1" }, body: "x".repeat(60_000) }, "/api/list": { status: 200, headers: { etag: "1" }, body: ["x".repeat(60_000)] }, "/api/small": { status: 200, headers: { etag: "1" }, body: ["x"] }, "/api/plain": { status: 200, body: ["x".repeat(60_000)] } };
  const big = await teach(() => "/", (p) => all(p, "/api/me", ...Object.keys(sizes)), (path, req) => sizes[path] ?? plain(path, req));
  check("a large answer with an ETag is left to the browser's own copy", eq(big["get /api/me"], ["/api/small", "/api/plain"]), big);
  const pages: RequestRecord[] = [];
  for (const at of ["/app/send?x=1#key=onlyForTheBrowser", "/app/#/orders/5", "/app/#!/orders/5"]) { goTo(at); await open(plain, { record: pages }).get("/api/me"); }
  check("what a page keeps behind the # stays there, unless it is a route", eq(pages.map((r) => r.page), ["/app/send?x=1", "/app/#/orders/5", "/app/#!/orders/5"]), pages);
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
  for (const ev of ["pointerdown", "keydown", "input", "change"]) check(`the page asks itself after a ${ev}`, await again(() => { act(ev); }));
  for (const c of ["WebSocket", "EventSource", "BroadcastChannel"]) check(`after a message on a ${c}`, await again(() => { message(c); }));
  /** What the page asks itself if this happens while word of its nth early read is on the way. */
  const during = async (nth: number, news: () => void): Promise<string[]> => { const p = open(app, { by: rules, onSend: (type) => { if (type === "ahead" && !--nth) news(); } }); await p.get("/api/settings"); await p.get(WS); await p.get(ME); return p.asked.slice(1); };
  const both = ["get " + WS, "get " + ME];
  check("after a click the gateway did not know of when it began to read", eq(await during(1, act), both) && eq(await during(2, act), both));
  check("or a message", eq(await during(2, () => { message("WebSocket"); }), both));
  check("(there are only two to interrupt)", eq(await during(3, act), []));
  check("not after one from inside the page", !await again(() => { for (const c of ["Window", "Worker", "MessagePort"]) message(c); }));
  const hears = (listen: (c: BroadcastChannel, heard: () => void) => void) => async (): Promise<void> => { const [a, b] = [new BroadcastChannel("x"), new BroadcastChannel("x")]; await new Promise<void>((r) => { listen(a, r); b.postMessage(1); }); a.close(); b.close(); };
  check("after one whose listener does not look at it", await again(hears((c, heard) => { c.onmessage = () => { heard(); }; })) && await again(hears((c, heard) => { c.addEventListener("message", () => { heard(); }); })));
  const never: Exec = () => { throw new Error("crossed"); }, xhr = axiosAdapter({ exec: never, fallback: async () => ({ status: 200 }) }), plainFetch = fetchAdapter({ exec: never, fetchImpl: async () => new Response("{}") });
  check("after an upload, which the browser sends itself", await again(() => xhr({ method: "post", url: "/api/x", baseURL: "http://app", data: new FormData() })) && await again(() => plainFetch("http://app/api/x", { method: "POST", body: new FormData() })));
  check("after a write to another origin", await again(() => xhr({ method: "put", url: "http://files/x", baseURL: "http://app", headers: {} })));
  check("not after a read the browser makes itself", !await again(() => xhr({ url: "http://files/x", baseURL: "http://app" })) && !await again(() => plainFetch("http://app/logo.svg")));
  check("after code at the gateway wrote", await again(atGateway("delete")));
  check("after it called something unknown", await again(atGateway("quote")));
  check("after a run there that may have written", await again((p) => { p.ahead!.changed(); return wait(5); }));
  check("not after code there read", !await again(atGateway("get")));
  const p = open(app, { by: rules });
  await p.get("/api/x"); await p.ahead!.exec({ op: "resource", tier: "server", name: "api.get", args: ["/api/settings"] }); await wait(10);
  check("and nothing is read ahead for code there", p.sent.length === 0 && p.saw.length === 2, p.saw);
  check("with other headers", await again(() => {}, { authorization: "Bearer other" }));
  check("but not with another CSRF token or trace id, an empty header, or a check of the browser's copy", !await again(() => {}, { ...H, "X-CSRFToken": "a", traceparent: "00-1-2-01", "X-Request-Id": "7", "X-Extra": "", "if-none-match": '"1"' }));
  let told = 0;
  check(`after ${EARLY_MS} ms, and the gateway hears of it`, await again(async (p) => { await wait(EARLY_MS + 30); told = p.ended.length; }) && told > 0, told);
  check("even if the page was too busy for its timers", await again(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, EARLY_MS + 20); }));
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
  const p = open((path, req) => (path === WS ? { status: 504, body: { why: "slow" } } : app(path, req)), { by: rules });
  await p.get("/api/settings");
  check("a backend that fails is not asked twice", (await p.get(WS)).status === 504 && p.saw.filter((x) => x === "get " + WS).length === 1, p.saw);
}
{
  // three independent reads. They follow each other in the rules because the test run was slow
  const some: Record<string, string[]> = { "get /a": ["/b", "/c"], "get /poll": ["/b"], "get /list": ["/long", "/tagged", "/b"] }, by: ReadRules = { data: {}, after: some, waits: {} };
  const answers: Record<string, Env> = { "/long": { status: 200, body: "x".repeat(1_000_001) }, "/tagged": { status: 200, headers: { etag: "1" }, body: "x".repeat(60_000) } };
  const backend: Backend = async (path) => { await wait(({ "/a": 5, "/b": 15, "/c": 15 })[path] ?? 0); return answers[path] ?? { status: 200, body: {} }; };
  const p = open(backend, { by });
  await Promise.all([p.get("/a"), p.get("/b"), p.get("/c")]);
  check("what the page is asking for itself is not read ahead", p.saw.length === 3, p.saw);
  const q = open(backend, { by }), times = (): number => q.saw.filter((x) => x === "get /b").length;
  for (let i = 0; i < 3; i++) { await q.get("/poll"); await wait(20); act(); await wait(5); }
  check("a read the page did not ask for is not made again", times() === 1, q.saw);
  await q.post("/b"); await q.get("/poll"); await wait(20);
  check("nor when the page writes there", times() === 1, q.saw);
  await q.get("/b"); act(); await q.get("/poll"); await wait(20); await q.get("/b");
  check("until the page asks for it", times() === 3 && q.asked.at(-1) === "get /poll", [q.saw, q.asked]);
  const s = open(backend, { by: { data: {}, after: { "get /poll": ["/b", "/c"] }, waits: {} } });
  for (let i = 0; i < 2; i++) { await s.get("/poll"); await s.get("/b"); await s.get("/c"); await wait(5); }
  check("one it did ask for is, every time", eq(s.asked, ["get /poll", "get /poll"]), s.asked);
  await s.get("/poll"); await s.get("/b"); await wait(5); await s.post("/w"); await s.get("/c");
  check("after a write none is left, whichever were used before", s.asked.at(-1) === "get /c", s.asked);
  // the user acts, the page asks for itself, and only then does the gateway hear that its answer was not used
  const r = open(backend, { by });
  await r.get("/poll"); act(); await r.get("/b"); await wait(20); await r.get("/poll"); await r.get("/b");
  check("nor is a read forgotten that the page asked for itself", eq(r.asked, ["get /poll", "get /b", "get /poll"]), r.asked);
  const same = readAhead(by);
  await open(backend, { by: same }).get("/list"); await wait(40);
  const next = open(backend, { by: same });
  await next.get("/list"); await wait(20);
  check("an answer that was too large once is not read ahead for the next page", eq(next.saw, ["get /list", "get /b"]), next.saw);
}
{
  // every visit is a page load of its own. Most users have no team, and nobody else may see it
  const by = readAhead({ data: {}, after: { "get /me": ["/team"] }, waits: {} });
  const backend = (team: number): Backend => async (path) => ({ status: path === "/team" ? team : 200, body: {} });
  const visits = async (n: number, needs: boolean, team = 200): Promise<number> => {
    let early = 0;
    for (let i = 0; i < n; i++) { const p = open(backend(team), { by }); await p.get("/me"); await p.get(needs ? "/team" : "/menu"); act(); await wait(5); early += p.ended.length; p.close(); }
    return early;
  };
  check("a rule nobody had a use for 10 times in a row rests", await visits(9, false) === 9 && await visits(1, true) === 1 && await visits(15, false) === 10);
  check("until a page makes that read itself", await visits(2, true) === 1 && await visits(15, false) === 10);
  await visits(1, true);
  for (let i = 0; i < 15; i++) { const p = open(backend(200), { by }); await p.get("/me"); p.close(); await wait(5); }
  check("a page that is gone before it could ask says nothing", await visits(15, false) === 10);
  check("not by failing at it", await visits(3, true, 403) === 0);
  await visits(1, true);
  check("one that keeps failing rests, too, for the page asks again itself", await visits(15, true, 403) === 10);
}
{
  // what comes from a page can be anything
  const link = async (part: string): Promise<string[]> => { goTo("/app/#/" + part); const p = open(app, { by: rules }); await p.get("/api/settings"); await wait(20); return p.saw; };
  for (const part of ["..", "%2e%2E", ".%2e", "..\\\\..\\\\invites", "7#b", "7&admin=1"]) check(`a link with ${part} in it makes the gateway read nothing else`, eq(await link(part), ["get /api/settings"]), await link(part));
  check("(a normal one does)", (await link("7")).length === 3);
  goTo(`/app/#/${id(8)}/projects`);
  const ws = gate(), p = open(timed((path) => (path === WS ? ws.passed : 0)).backend, { by: rules });
  await p.get("/api/settings"); await p.get("/api/x", { a: { toString: null } } as never);
  ws.open(); await wait(20);
  check("a header that is no text does not end the gateway", crashed.length === 0 && p.saw.includes("get " + ME), [crashed, p.saw]);
  const t0 = performance.now();
  for (const x of ["/", "/&a"]) await p.ahead!.exec({ op: "resource", tier: "server", name: "api.get", args: [x === "/" ? x.repeat(40_000) : "/" + "a".repeat(40_000) + "?" + x.repeat(40_000)], page: "/app/" + "#/".repeat(20_000) } as ResourceRequest);
  check("a long address costs no more than its length", performance.now() - t0 < 300, performance.now() - t0);
}
{
  const endless = open((path) => ({ status: 200, body: { next: Number(path.slice(3)) + 1 } }), { by: { data: { "/n/": [] }, after: { "get /n/*": ["/n/{answer next}"] }, waits: {} } });
  await endless.get("/n/1"); await wait(100);
  check("a poll that sends back what it got does not set itself off", endless.saw.length === 2, endless.saw.length);
  const turns = open((path) => ({ status: 200, body: { next: Number(path.split("=")[1]) + 1 } }), { by: { data: {}, after: { "get /a?n": ["/b?n={answer next}"], "get /b?n": ["/a?n={answer next}"] }, waits: {} } });
  await turns.get("/a?n=1"); await wait(100);
  check("nor do two that take turns", eq(turns.saw, ["get /a?n=1", "get /b?n=2", "get /a?n=3"]), turns.saw);
  const n = 60, long = open((path) => ({ status: 200, body: { path } }), { by: { data: {}, after: Object.fromEntries(Array.from({ length: n }, (_, i) => [`get /n${i}`, [`/n${i + 1}`]])), waits: {} } });
  await long.get("/n0"); await wait(200);
  check("a chain ends somewhere", long.saw.length > 40 && long.saw.length <= 51, long.saw.length);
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
// ---- the session cookie. Last, because from here on somebody is signed in ---------------------
{
  // cookie sessions: an answer renews the cookie, and the reads after it must carry the new one
  const cookies: (string | undefined)[] = [];
  const renew = (at: string, blob: string): Backend => (path, req) => { cookies.push((req.args[2] as { headers: Record<string, string> }).headers[SESSION_AUTH_HEADER]); return { ...app(path, req) as Env, ...(path === at ? { [AUTH_FIELD]: { blob, claim: "c" } } : {}) }; };
  let p = open(renew("/api/settings", "second"), { by: rules });
  const as = cookieSessionAuth({ gateway: "http://gw", hello: Promise.resolve({ blob: "first" }), fetchImpl: async () => new Response('{"blob":"bob"}') }).wrap((r) => execOver(p.peer, r));
  await p.request("get", "/api/settings", H, as); await p.request("get", WS, H, as);
  check("reads after a renewed cookie carry the new one, and are used", p.asked.length === 1 && eq(cookies, ["first", "second", "second"]), [p.asked, cookies]);
  p = open(renew(WS, "third"), { by: rules }); cookies.length = 0;
  await p.request("get", "/api/settings", H, as); await wait(10); act();
  await p.request("get", "/api/x", H, as);
  check("one renewed by an early answer is used from then on, and kept if nobody asks for that answer", eq(cookies, ["second", "second", "third", "third"]), cookies);
  p = open((path, req) => (path === WS ? { ...renew(WS, "fourth")(path, req) as Env, status: 404 } : renew("", "")(path, req)), { by: rules }); cookies.length = 0;
  await p.request("get", "/api/settings", H, as); await wait(10);
  await p.request("get", "/api/x", H, as);
  check("also if that read failed", eq(cookies, ["third", "third", "fourth", "fourth"]), cookies);
  p = open(renew(WS, "fourth!"), { by: rules });
  await p.request("get", "/api/settings", H, as); await wait(10); await p.request("get", WS, H, as);
  check("one that renews it is itself used", eq(p.asked, ["get /api/settings"]), p.asked);
  // a login while an early read is under way, which renews the cookie from before it
  const ws = gate(), login = renew("/api/login", "alice"), late = renew(WS, "fourth+");
  p = open(async (path, req) => { const env = await (path === WS ? late : login)(path, req); if (path === WS) await ws.passed; return env; }, { by: rules }); cookies.length = 0;
  await p.request("get", "/api/settings", H, as); await p.request("post", "/api/login", H, as); ws.open(); await wait(20);
  await p.request("get", "/api/x", H, as);
  check("but not if somebody signed in meanwhile", cookies.at(-1) === "alice", cookies);
  // a read of the one before was on its way during the login, and brings others along. The page
  // asks for itself, and what follows is read again, for the one who is signed in now
  const guest = renew("", ""), carol = renew("/api/login", "carol");
  p = open((path, req) => (path === "/api/login" ? carol : guest)(path, req), { by: rules });
  await p.request("post", "/api/login", H, as); await p.get("/api/settings", { ...H, [SESSION_AUTH_HEADER]: "alice" }); await wait(10); cookies.length = 0;
  await p.request("get", WS, H, as);
  check("nobody gets what was read for the one before", eq(cookies, ["carol", "carol"]), [cookies, p.saw]);
  // or was, when its answer renews the cookie: the page is the one before again
  const slow = gate(), dave = renew("/api/login", "dave"), back = renew("/api/x", "carol+");
  p = open(async (path, req) => { const env = await (path === "/api/x" ? back : dave)(path, req); if (path === "/api/x") await slow.passed; return env; }, { by: rules });
  const x = p.request("get", "/api/x", H, as); await wait(5);
  await p.request("post", "/api/login", H, as); await p.request("get", "/api/settings", H, as); await wait(10); slow.open(); await x; cookies.length = 0;
  await p.request("get", WS, H, as);
  check("or for the one after", eq(cookies, ["carol+", "carol+"]), [cookies, p.saw]);
  // another tab signed in: the cookie comes from the jar
  let out = false;
  p = open((path, req) => (path === "/api/x" && !out ? (out = true, { status: 401 }) : guest(path, req)), { by: rules });
  await p.request("get", "/api/settings", H, as); await wait(10); await p.request("get", "/api/x", H, as); cookies.length = 0;
  await p.request("get", WS, H, as);
  check("whichever way the other one signed in", eq(cookies, ["bob", "bob"]), [cookies, p.saw]);
}

const { pass, fail } = counts();
if (fail) { console.log(`\nFAIL (${pass} passed, ${fail} failed)`); process.exit(1); }
console.log(`\nOK — learned read-ahead: a test run teaches which reads follow which, the gateway makes them, and no answer outlives a write, a user's action, a message or its use (${pass} checks)`);
process.exit(0);

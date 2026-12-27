// Probe: learned read-ahead (tierless/read-ahead) without a browser: what a recorded test
// run teaches, which reads the gateway then makes itself, what the page may use of them,
// and when it may not. Page and gateway are real peers over an in-memory pipe.
//
// Run:  node test/probes/read-ahead.mts
import { makeHost, answerWith, batchExec, execOver } from "tierless";
import { axiosAdapter } from "tierless/adapt-axios";
import { fetchAdapter } from "tierless/adapt-fetch";
import { recordRequests, learnReads, readAhead, earlyAnswers, EARLY_MS, type ReadAhead, type ReadRules, type RequestRecord } from "tierless/read-ahead";
import { AUTH_FIELD, SESSION_AUTH_HEADER, cookieId, cookieSessionAuth, sameLogin } from "tierless/adapt-session-auth";
import { encodeMessage, makePeer, RawJsonBody } from "tierless/transport";
import { onNews } from "../../packages/tierless/src/news.mjs";
import type { Exec, Peer, ResourceRequest } from "../../packages/tierless/src/types.mjs";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
console.log("Probe: learned read-ahead\n");

// ---- the parts of a browser the page's side touches ---------------------------------------
const g = globalThis as { location?: unknown; addEventListener?: unknown };
const onUser = new Map<string, (e: object) => void>();
g.addEventListener = (ev: string, cb: (e: object) => void) => { onUser.set(ev, cb); };
/** What an app puts in the place of EventSource to send a header with it. */
class Polyfill { heard: ((e: object) => void)[] = []; addEventListener(_: string, cb: (e: object) => void): void { this.heard.push(cb); } }
Object.assign(Polyfill.prototype, { onmessage: null });
Object.assign(g, { EventSource: Polyfill, ServiceWorkerContainer: () => {} });   // and an odd one, without a prototype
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
    message("frame");                                              // keycloak-js asks one before every request
    const env = await exec({ op: "resource", tier: "server", name: "api." + name, args: [path, undefined, { headers }] }) as Env;
    await wait(3);                                                 // the page works on the answer before it asks again
    return env;
  };
  return { get: (path: string, headers?: Record<string, string>) => request("get", path, headers), post: (path: string) => request("post", path), request, peer, asked, saw, sent, ended, host, ahead, close: () => { for (const f of closing) f(); } };
}
const act = (ev = "pointerdown", e: object = {}): void => { onUser.get(ev)!(e); };
/** The app reads a message: from a frame, which reaches the window, from a port of its own, or from the server. */
const message = (from: "frame" | "port" | "server", data: unknown = "x"): void => { void (Object.defineProperty(new MessageEvent("message", { data }), "target", { value: { frame: globalThis, port: Object.create(MessagePort.prototype), server: Object.create(WebSocket.prototype) }[from] }) as MessageEvent).data; };

type Page = ReturnType<typeof open>;
/** Rules by hand. A read waits for what `waits` lists, and for nothing else. */
const rulesFor = (after: ReadRules["after"], waits: Record<string, string[]> = {}, data: ReadRules["data"] = {}): ReadRules => ({ data, after, beside: new Proxy({}, { get: (_, read: string) => ({ includes: (x: string) => !waits[read]?.includes(x) }) }) });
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
type Line = [at: number, path: string, more?: Partial<RequestRecord>];
/** What n page loads teach, written down by hand: the user acted before a request that is `prompted`. */
const byHand = (n: number, load: (i: number) => Line[]): ReadRules => learnReads(Array.from({ length: n }, (_, i) => load(i).map(([at, path, more], n) => ({ s: "" + i, n, at, ms: 10, name: "api.get", path, page: "/", hdr: 1, ok: true, ...more }))).flat());
const clicked = { prompted: true } as const, posted = { name: "api.post", ...clicked };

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
  message("server");                                               // it says a build is done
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
check("a read does not wait for requests that come later", eq(rules.beside["get /api/ws/*/me?full"].sort(), ["get /api/new", "post /api/visits"]), rules.beside);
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
  const both = open(app, { by: rules });
  await both.get("/api/settings"); await Promise.all([both.get(WS), both.get(WS)]);
  check("also if two ask at once", eq(both.asked, ["get /api/settings", "get " + WS]), both.asked);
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
  ws = gate(); log.length = 0;
  const own = open(backend, { by: rulesFor({ "get /me": [WS, "/menu"] }, { "get /menu": ["get " + WS] }) });
  await own.get("/me"); await own.get("/menu"); ws.open(); await wait(20);
  check("nor is that read made after it", log.includes("< " + WS) && log.filter((x) => x === "> /menu").length === 1, log);
  ws = gate(); log.length = 0;
  const q = open(backend, { by: rules });
  await q.get("/api/settings"); act(); await q.get("/api/x"); ws.open(); await wait(20); await q.get(ME);
  check("one still held when the user acts is made after that, so the page may use it", eq(q.asked, ["get /api/settings", "get /api/x"]) && log.indexOf("< " + WS) < log.indexOf("> " + ME), [q.asked, log]);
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
  const q = open(app, { by: { ...menu, beside: { "get /api/menu": ["get /api/settings"] } } });
  await q.get("/api/me"); await q.get("/api/settings"); await q.get("/api/menu");
  check("not after one that the tests saw beside it", eq(q.saw, ["get /api/me", "get /api/menu", "get /api/settings"]), q.saw);
}
{
  // a workspace names its last job. Asking how that went waits until it is done, and only then are there items
  let done = 0, log: string[] = [];
  const backend: Backend = async (path) => { log.push("> " + path); await wait(path.startsWith("/api/jobs/") ? 15 : 2); if (path.startsWith("/api/jobs/")) done++; log.push("< " + path); return { status: 200, body: path === "/api/me" ? { ws: 70 + done } : path.startsWith("/api/ws/") ? { job: 900 + done } : { items: done } }; };
  const script = async (p: Page): Promise<number> => { const me = await p.get("/api/me"), ws = await p.get("/api/ws/" + me.body.ws); await p.get(`/api/jobs/${ws.body.job}/wait`); return (await p.get("/api/items")).body.items as number; };
  const by = await learn(backend, () => "/app/", script), p = open(backend, { by }), before = done; log = [];
  check("a read made before all that comes before it was known is made again by the page", await script(p) === before + 1 && log.filter((x) => x === "> /api/items").length === 2 && eq(p.asked, ["get /api/me", "get /api/items"]), [log, p.asked]);
}
{
  // 12 rows load at once: each asks for its item, which takes 3 to 25 ms, and then for that item's detail
  const takes = (path: string): number => (path.endsWith("/detail") ? 5 : path.startsWith("/api/items/") ? 3 + Number(path.slice(11)) * 7 % 23 : 0);
  const script = async (p: Page, i: number): Promise<void> => { await p.get("/api/me"); await Promise.all(Array.from({ length: 12 }, async (_, k) => { const item = "/api/items/" + (100 * i + k); await p.get(item); await p.get(item + "/detail"); })); };
  const { log, backend } = timed(takes), by = await learn(backend, () => "/items", script), p = open(backend, { by });
  log.length = 0; await script(p, 9);
  check("rows of a list don't wait for each other", !p.asked.some((x) => x.endsWith("/detail")) && log.indexOf("> /api/items/907/detail") < log.indexOf("< /api/items/900"), log);
  check("nor is one read twice", log.length === 2 * 25 && !by.beside["get /api/items/*/detail"].includes("get /api/items/*"), [log.length, by.beside]);
}
{
  // the user has the page save 30 things at once, and after each it reads three
  const slow = gate(), names = ["a", "b", "c"]; let reads = 0;
  const p = open(async (path) => { if (/[a-d]$/.test(path)) { reads++; await slow.passed; } return { status: 200, body: {} }; }, { by: rulesFor({ "put /item/*": names.map((x) => `/item/{request 2}/${x}`), "post /note": ["/d"] }, {}, { "/item/": [] }) });
  await p.get("/me");
  await Promise.all(Array.from({ length: 30 }, (_, i) => p.request("put", "/item/" + i))); await wait(20);
  check("no more than 50 reads are under way at once, those of no use any more included", reads === 50, reads);
  slow.open(); await wait(20); await p.post("/note"); await wait(5);
  check("(when they are done there is room for others)", reads === 51, reads);
}
{
  // three jobs run at once, and the page asks for the result when all are done. Job 1 takes 25 ms, job 3 takes 5
  const by = (result: string): ReadRules => rulesFor({ "get /jobs/*": [result] }, { "get /result/*": ["get /jobs/*"] }, { "/jobs/": [], "/result/": [] });
  const jobs = async (result: string): Promise<string[]> => {
    const { log, backend } = timed((path) => (path.startsWith("/jobs/") ? 35 - 10 * Number(path.slice(6)) : 0)), p = open(async (path, req) => ({ ...await backend(path, req), body: { result: 7 } }), { by: by(result) });
    await Promise.all(["/jobs/1", "/jobs/2", "/jobs/3"].map((x) => p.get(x))); await p.get("/result/7");
    return [...log.slice(-3), ...p.asked.slice(3)];
  };
  check("a read that they all lead to waits for all", eq(await jobs("/result/7"), ["< /jobs/1", "> /result/7", "< /result/7"]), await jobs("/result/7"));
  check("so does one that they may all lead to", eq(await jobs("/result/{answer result}"), ["< /jobs/1", "> /result/7", "< /result/7"]), await jobs("/result/{answer result}"));
}
{
  // the soonest first: jobs are asked for before items, though the first page load had only items
  const order: string[] = [], script = async (p: Page, i: number): Promise<void> => { await p.get("/api/me"); if (i > 1) await p.get("/api/jobs"); await p.get("/api/items"); };
  const by = await learn(app, () => "/", script, 6), p = open(async (path) => { order.push("> " + path); await wait(5); order.push("< " + path); return { status: 200, body: {} }; }, { by });
  await p.get("/api/me"); await wait(40);
  check("a read is made after the one it waits for, whichever the tests had first", eq(order.slice(2), ["> /api/jobs", "< /api/jobs", "> /api/items", "< /api/items"]), [order, by]);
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
{
  // the page asks for the job, waits until it is done, and asks for the items. The tests saw it do
  // so in two orders: twice it was slow to ask for the job, and once it had the items at once
  const by = byHand(12, (i) => { const at = { page: "/imports" }; return [[0, "/me", at], [20, "/imports", { ...at, ...posted }], ...[[i < 2 ? 450 : 45, "/jobs", at], [i === 2 ? 32 : 70, "/items", at]].sort((a, b) => Number(a[0]) - Number(b[0])) as Line[]]; });
  check("reads go in their usual order, whatever a few page loads did", eq(by.after["post /imports"], ["/jobs", "/items"]), by);
}
{
  // a dashboard loads the state of imports and the items side by side, so the tests saw them in either order
  let left = 0, runs = 0;
  const backend: Backend = async (path, req) => {
    await wait(5);
    if (req.name === "api.post") { left = runs; return { status: 202 }; }
    if (path === "/api/state") return { status: 200, body: { left: left && left-- } };
    return { status: 200, body: { items: left ? "old" : "new" } };
  };
  const script = async (p: Page): Promise<unknown> => { await p.get("/api/me"); await Promise.all([p.get("/api/state"), p.get("/api/items")]); await p.post("/api/import"); while ((await p.get("/api/state")).body.left) await wait(5); return (await p.get("/api/items")).body.items; };
  const by = await learn(backend, () => "/imports", script), p = open(backend, { by });
  runs = 3;
  check("an answer to something asked before drops what was read before it: the page looks for a change", eq(by.after["post /api/import"], ["/api/state", "/api/items"]) && by.beside["get /api/items"].includes("get /api/state") && await script(p) === "new", [by, p.saw]);
  check("also if that answer was itself early", p.asked.filter((x) => x === "get /api/state").length < 4, p.asked);
}
{
  // the page asks for the state again to see what has changed, and then for the items
  let version = 0;
  const backend: Backend = () => ({ status: 200, body: { v: version } }), by = (after: ReadRules["after"]) => ({ by: rulesFor(after) });
  const upToDate = async (after: ReadRules["after"], ...first: string[]): Promise<boolean> => { const p = open(backend, by(after)); for (const path of first) { await p.get(path); await wait(5); } version++; await p.get("/state"); return (await p.get("/items")).body.v === version; };
  check("(the first answer does not tell the gateway that the page looks for a change)", !await upToDate({ "get /me": ["/items"] }, "/me"));
  check("the second does", await upToDate({ "get /me": ["/items"] }, "/state", "/me"));
  check("also if the first was read ahead", await upToDate({ "get /me": ["/state"], "get /x": ["/items"] }, "/me", "/state", "/x"));
  let looks = 0;
  const p = open(async (path) => { if (path === "/state" && looks++) { await wait(5); version++; } return backend(path, {} as never); }, by({ "get /me": ["/items", "/state"] }));
  await p.get("/state"); await p.get("/me"); await wait(15); await p.get("/state");
  check("and if the second was", (await p.get("/items")).body.v === version && eq(p.asked, ["get /state", "get /me", "get /items"]), [p.asked, p.saw]);
}
{
  // the page switches users with a GET. No test does that
  let who = "ann";
  const backend: Backend = (path) => { if (path === "/api/switch") who = "bob"; return { status: 200, body: { who } }; };
  const by = await learn(backend, () => "/", async (p) => { await p.get("/api/me"); await p.get("/api/menu"); await p.get("/api/orders"); });
  who = "ann"; const p = open(backend, { by });
  await p.get("/api/me"); await p.get("/api/switch");
  check("an answer that the tests never saw next to a read puts it out of date", eq(by.after["get /api/me"], ["/api/menu", "/api/orders"]) && (await p.get("/api/orders")).body.who === "bob", [by, p.saw]);
}
{
  // the page has a long poll under way all the time. The tests never saw it next to these reads
  const poll = gate(), p = open(async (path) => { if (path === "/poll") await poll.passed; return { status: 200, body: { n: path } }; }, { by: { data: {}, after: { "get /me": ["/menu"] }, beside: { "get /menu": [] } } });
  const polled = p.get("/poll"); await wait(5); await p.get("/me"); await wait(5);
  check("a read is held for a request that may change it", !p.saw.includes("get /menu"), p.saw);
  await wait(EARLY_MS); await p.get("/me"); await wait(5);
  check("not for one that is under way for a second already", p.saw.includes("get /menu"), p.saw);
  poll.open(); await polled; await p.get("/menu");
  check("whose answer still puts it out of date", p.asked.at(-1) === "get /menu", p.asked);
}
{
  const by: ReadRules = { data: { "/rows/": [] }, after: { "get /me": ["/menu", "/rows/1", "/rows/2"] }, beside: { "get /menu": ["again get /slow"], "get /rows/*": [] } };
  const slow = gate(), first = open(async (path) => { if (path === "/slow") await slow.passed; return { status: 200, body: { n: path } }; }, { by });
  void first.get("/slow"); await wait(5); await first.get("/me"); await wait(5);
  check("a read waits for the first look at something", !first.saw.includes("get /menu"), first.saw);
  let looks = 0; const once = gate();
  const p = open(async (path) => { if (path === "/slow" && looks++) await once.passed; return { status: 200, body: { n: path } }; }, { by });
  await p.get("/slow"); void p.get("/slow"); await wait(5); await p.get("/me"); await wait(5);
  check("but not for another look, if the tests say so", p.saw.includes("get /menu") && !p.saw.some((x) => x.includes("rows")), p.saw);
  slow.open(); once.open(); await wait(10);
  check("rows don't wait for each other, whatever the rules say", p.saw.indexOf("get /rows/2") === p.saw.indexOf("get /rows/1") + 1, p.saw);
}
{
  // the tests had only jobs with an id
  const slow = gate(), by: ReadRules = { data: { "/jobs/": ["latest"] }, after: { "get /me": ["/jobs/{answer job}"] }, beside: { "get /jobs/*": ["get /slow", "get /jobs/*"] } };
  const saw = async (job: string): Promise<boolean> => { const p = open(async (path) => { if (path === "/slow") await slow.passed; return { status: 200, body: { job } }; }, { by }); void p.get("/slow"); await wait(2); await p.get("/me"); await wait(5); return p.saw.includes("get /jobs/" + job); };
  check("a read of a kind the tests never saw waits for everything", await saw("7") && !await saw("latest"));
  slow.open();
}
{
  // /b is on its way when the page writes
  const b = gate(), p = open(async (path) => { if (path === "/b") await b.passed; return { status: 200, body: {} }; }, { by: rulesFor({ "get /a": ["/b"], "get /d": ["/c"] }, { "get /c": ["get /b"] }) });
  await p.get("/a"); await p.post("/w"); await p.get("/d"); await p.get("/a"); await wait(5);
  check("a read that was dropped is not made again while the backend is still at it", eq(p.saw.slice(2), ["post /w", "get /d", "get /a"]), p.saw);
  b.open(); await wait(5); await p.get("/a"); await wait(5);
  check("after that it is, and what waited for it is made", eq(p.saw.slice(5), ["get /c", "get /a", "get /b"]), p.saw);
}
{
  // the page asks for the items itself, just before it hears that they are being read
  let items = 0, own: Promise<Env> | undefined;
  const p: Page = open((path) => ({ status: 200, body: path === "/items" ? { items: items++ } : {} }), { by: rulesFor({ "get /me": ["/items"] }), onSend: (type) => { if (type === "ahead") own ??= p.get("/items"); } });
  await p.get("/me"); const first = (await own!).body.items as number, second = (await p.get("/items")).body.items as number;
  check("a page does not go back in time: its own answer drops an older one for the same address", first === 1 && second > first && p.saw.length === 4, [first, second, p.saw]);
}
{
  // the page writes while /b is being read. That answer is of no use, so neither is what it leads to
  const b = gate(), log: string[] = [], by: ReadRules = rulesFor({ "get /a": ["/b"], "get /b": ["/c"] });
  const p = open(async (path) => { log.push(path); if (path === "/b" && log.filter((x) => x === "/b").length === 1) await b.passed; return { status: 200, body: {} }; }, { by });
  await p.get("/a"); await p.post("/w"); b.open(); await wait(10);
  check("a read that was dropped leads to no others", eq(log, ["/a", "/b", "/w"]), log);
  await p.get("/b"); await p.get("/c");
  check("the page's own does", eq(log.slice(3), ["/b", "/c"]) && eq(p.asked, ["get /a", "post /w", "get /b"]), [log, p.asked]);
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
  const json = await teach(() => "/", (p) => all(p, "/api/me", '/api/tasks?filter={"a":"b c"}')), served = open(plain, { by: rulesFor(json) });
  await all(served, "/api/me", '/api/tasks?filter={"a":"b c"}');
  check("braces in an address are only braces", served.asked.length === 1, [json, served.asked]);
  const often = await teach(() => "/", async (p) => { await all(p, "/api/me", "/api/realm", "/api/who"); await wait(40); await p.get("/api/realm"); });
  check("a read made twice has the place of the first", eq(often["get /api/me"], ["/api/realm", "/api/who"]), often);
  const timer = await teach(() => "/", async (p) => { await all(p, "/api/me", "/api/menu"); await wait(EARLY_MS + 50); await p.get("/api/badge"); });
  check("a read a second later waits for something else", eq(timer, { "get /api/me": ["/api/menu"] }), timer);
  const search = async (p: Page, pause: number, between: string[] = []): Promise<void> => { await p.get("/api/me"); act(); await p.post("/api/notes"); await all(p, ...between); await wait(pause); await p.get("/api/search"); };
  const paused = await teach(() => "/", (p) => search(p, 120)), once = await teach(() => "/", (p, i) => search(p, i === 1 ? 0 : 120)), later = await teach(() => "/", (p) => search(p, 120, ["/api/tags"]));
  check("so does one that is never quick after the user's write", eq(paused, {}) && eq(once, { "post /api/notes": ["/api/search"] }), [paused, once]);
  check("nor quick after the reads that follow it", eq(later, { "post /api/notes": ["/api/tags"] }), later);
  const polled = byHand(4, (i) => [[0, "/x"], [20, "/notes", posted], ...(i ? [] : [[200, "/poll"] as Line]), [230, "/search"]]);
  check("whatever else had its answer in the meantime", eq(polled.after, {}), polled);
  const beacon = await teach(() => "/", async (p) => { await p.get("/api/me"); await p.post("/api/beacon"); await wait(120); await p.get("/api/search"); });
  check("a write the page makes on its own is no reason to pause", eq(beacon, { "get /api/me": ["/api/search"], "post /api/beacon": ["/api/search"] }) || eq(beacon, { "post /api/beacon": ["/api/search"] }), beacon);
  const typing = await teach(() => "/", async (p) => { await p.get("/api/me"); await wait(120); await p.get("/api/search"); });
  check("after a read that is no reason", eq(typing, { "get /api/me": ["/api/search"] }), typing);
  const ping = await teach(() => "/", async (p) => { await p.get("/api/me"); act(); await p.request("head", "/api/ping"); await p.get("/api/details"); });
  check("a click counts, whatever is asked for first after it", eq(ping, {}), ping);
  const save = async (p: Page): Promise<void> => { await p.get("/api/x"); act(); await p.post("/api/notes"); await all(p, "/api/notes", "/api/stats"); };
  const saved = open(plain, { by: await learn(plain, () => "/", save) });
  await save(saved);
  check("what was written is read again, and what follows that", eq(saved.asked, ["get /api/x", "post /api/notes"]) && eq(saved.saw, ["get /api/x", "post /api/notes", "get /api/notes", "get /api/stats"]), [saved.asked, saved.saw]);

  const words2 = await teach(() => "/", (p) => all(p, "/api/me", "/api/notifications", "/api/organizations", "/api/oauth2?next=%2Fnotifications&limit=10000"));
  check("a long word is no id, nor a short one with a digit, nor what follows an escape, nor a number of 5 digits", eq(words2["get /api/me"], ["/api/notifications", "/api/organizations", "/api/oauth2?next=%2Fnotifications&limit=10000"]), words2);
  const one = await teach(() => "/", (p) => all(p, "/api/me", "/api/menu", "/api/status", "/api/oauth2-clients"));
  check("one word that looks like an id beside plain ones is a word", eq(one["get /api/me"], ["/api/menu", "/api/status", "/api/oauth2-clients"]), one);
  const slugs = ["", "1", "2", "alpha", "beta"], slug = await teach((i) => "/projects/" + slugs[i], (p, i) => all(p, "/api/me", "/api/projects/" + slugs[i]));
  check("a name seen once or twice where ids are is data", eq(slug["get /api/me"], ["/api/projects/{page 2}"]), slug);
  const names = ["", "alpha", "beta", "gamma", "delta"], realm = await teach((i) => `/app/#/${names[i]}/tasks`, (p, i) => all(p, "/api/me", "/api/who?realm=" + names[i], "/api/search?q=" + names[i], "/api/recent"));
  check("a name in a query is copied from the page's address, too, and one typed there is no kind of its own", eq(realm["get /api/me"], ["/api/who?realm={page #1}", "/api/search?q={page #1}", "/api/recent"]) && eq(realm["get /api/search?q"], ["/api/recent"]), realm);
  const chance = await teach((i) => "/orders/" + i, (p) => all(p, "/api/me", "/api/flags?project=3"));
  check("a number that is the page's by chance stays what it is", eq(chance["get /api/me"], ["/api/flags?project=3"]), chance);
  const lists = await teach(() => "/", (p) => all(p, "/api/me", "/api/tasks?state=1", "/api/tasks?state=2"));
  check("two reads that differ in a number are two", eq(lists["get /api/me"], ["/api/tasks?state=1", "/api/tasks?state=2"]), lists);
  const day = await teach(() => "/calendar/2026-12-26", (p) => all(p, "/api/me", "/api/events/2026-12-26")), version = await teach(() => "/", (p) => all(p, "/session", "/api/2026-10/shop", "/api/2026-10/products"));
  check("a day in a path is the page's, the version of an API is not", eq(day["get /api/me"], ["/api/events/{page 2}"]) && eq(version["get /session"], ["/api/2026-10/shop", "/api/2026-10/products"]), [day, version]);
  const kinds = await teach(() => "/idp/oidc/add", async (p) => { await p.get("/api/me"); await p.post("/api/idp"); await p.get("/api/idp/oidc"); }, (path, req) => (req.name === "api.post" ? { status: 201, headers: { location: "http://b/api/idp/oidc" } } : { status: 200, body: { path } }));
  check("a name that is the page's and the created one's is the created one's", eq(kinds["post /api/idp"], ["/api/idp/{answer @location}"]), kinds);
  const who = await teach(() => "/", async (p) => { const name = (await p.get("/api/whoami")).body as string; await p.get("/api/users/" + name); }, (path) => ({ status: 200, body: path === "/api/whoami" ? "user-" + id(1 + (made = (made + 1) % 4)) : {} }));
  check("an answer can be the id itself", eq(who["get /api/whoami"], ["/api/users/{answer }"]), who);

  // when it was asked, and after what
  const split = await teach(() => "/", async (p) => { await p.get("/api/me"); act(); await Promise.all([p.get("/api/slow"), p.get("/api/fast")]); }, async (path) => { if (path === "/api/slow") await wait(20); return { status: 200, body: {} }; });
  check("nothing follows across a click, whichever of its reads is answered first", eq(split["get /api/me"], undefined), split);
  const early = await teach(() => "/", async (p, i) => { const go = p.get("/api/me").then(async () => { await wait(10); await p.get("/api/menu"); }); if (i < 5) { await wait(8); act(); } await go; }, plain, 10);
  check("a test that clicks just before a read says nothing about what it follows", eq(early["get /api/me"], ["/api/menu"]), early);
  const tour = await teach(() => "/", async (p, i) => { await p.get("/api/me"); if (i < 4) await p.get("/api/tour"); else { act(); await p.get("/api/item/" + "abcdefg"[i % 7]); } }, plain, 30);
  check("but it does say that the page asked for nothing else", eq(tour["get /api/me"], undefined), tour);
  const slowly = await teach(() => "/", async (p) => { await p.get("/api/me"); act(); await p.request("post", "/api/notes", { ...H, "content-type": "application/json" }); await p.get("/api/notes"); }, async (_, req) => { if (req.name === "api.post") await wait(150); return { status: 200, body: {} }; });
  check("a write may be slow and has headers of its own", eq(slowly["post /api/notes"], ["/api/notes"]), slowly);
  const others = await teach(() => "/", async (p) => { await p.get("/api/me"); for (const how of ["put", "patch", "delete"]) { act(); await p.request(how, "/api/" + how); await p.get("/api/after/" + how); } });
  check("what follows a PUT, a PATCH or a DELETE is learned like what follows a POST", ["put", "patch", "delete"].every((how) => eq(others[`${how} /api/${how}`], ["/api/after/" + how])), others);
  const team = (has: (i: number) => string, follows: (i: number) => boolean): Promise<ReadRules["after"]> => { let n = 0; return teach(() => "/", async (p, i) => { n = i; const me = (await p.get("/api/me")).body as { team: string }; if (follows(i)) await p.get("/api/teams/" + me.team); }, (path) => ({ status: 200, body: path === "/api/me" ? { team: has(n) } : {} }), 8); };
  const half = await team(id, (i) => i % 2 > 0), some = await team((i) => (i % 2 ? id(i) : ""), (i) => i % 2 > 0);
  check("an id from an answer that the page follows half of the time is no rule, one that is there half of the time is", eq(half, {}) && eq(some["get /api/me"], ["/api/teams/{answer team}"]), [half, some]);
  let ann = 0;
  const named = await teach(() => "/", async (p) => { const { name } = (await p.get("/api/me")).body as { name: string }; await p.get("/api/tasks?of=" + encodeURIComponent(name)); }, (path) => ({ status: 200, body: path === "/api/me" ? { name: "Ann " + ann++ } : {} }));
  check("a name with a space in it is found, too", eq(named["get /api/me"], ["/api/tasks?of={answer name}"]), named);
  let asked = 0;
  const rights = await teach(() => "/", async (p, i) => { if ((await p.get("/api/team")).status === 200) await p.get("/api/members"); await p.get("/api/x" + i); }, (path) => ({ status: path === "/api/team" && asked++ % 2 ? 403 : 200, body: {} }), 8);
  check("what follows a request counts only where it was answered", eq(rights["get /api/team"], ["/api/members"]), rights);
  const later1 = byHand(10, (i) => [[0, "/me"], i < 4 ? [15, "/menu"] : [200, "/menu", clicked]]), sooner = byHand(10, (i) => [[0, "/me", { ms: 50 }], i < 4 ? [65, "/menu"] : [20, "/menu", clicked]]);
  check("nor is it excused by a click long after the answer, or before it", eq(later1.after, {}) && eq(sooner.after, {}), [later1, sooner]);
  const busy = byHand(4, () => [[0, "/x"], [20, "/notes", posted], [35, "/slow", { ms: 500 }], [200, "/search"]]), looked = byHand(4, () => [[0, "/x"], [20, "/a", clicked], [200, "/b"]]);
  check("a request still under way does not end a pause after a save, and one after a click that saves nothing is none", eq(busy.after["post /notes"], ["/slow"]) && eq(looked.after["get /a"], ["/b"]), [busy, looked]);
  const few = byHand(12, (i) => { const at = { page: i < 10 ? "/app/list" : "/app/print" }; return [[0, "/me", at], ...(i < 10 ? [[15, "/menu", at] as Line] : [])]; });
  check("two page loads say nothing about a kind of page either", eq(few.after, { "get /me": ["/menu"] }), few);
  const slash = byHand(4, (i) => [[0, "/v1/me"], [15, "/v1/orders/" + (i || "")]]);
  check("a list and its items are two kinds, and a short word with a digit is a word", eq(slash.data, { "/v1/orders/": [""] }), slash);
  const icon = byHand(4, (i) => { const at = { page: "/parts/" + i }; return [[0, "/me", at], [15, "/icons?at=%2Fparts%2Findex", at]]; });
  check("inside a longer value only ids are copied", eq(icon.after["get /me"], ["/icons?at=%2Fparts%2Findex"]), icon);
  const end = (n: number, load: (i: number) => Line[]): string[] => byHand(n, (i) => [...load(i), [2040, "/end"], [2045, "/later"], ...(i < 2 ? [[2046, "/rare"] as Line] : []), [3500, "/last"]].sort((a, b) => (a[0] as number) - (b[0] as number)) as Line[]).beside["get /end"].sort();
  const waited = end(16, (i) => [[0, "/theme", { ms: i < 3 ? 3000 : 10 }], [1, "/locale", { ms: i < 2 ? 3000 : 10 }], [2, "/notes"], [2000, "/me"], [2014, "/notes", { name: "api.post", ms: 500 }], [2015, "/flags", { ms: i < 3 ? 500 : 10 }], [2016, "/limits", { ms: i < 4 ? 500 : 10 }]]);
  check("a read does not wait for what came later within a second, or had no answer yet more than 2 times out of 10, on 3 page loads or more", !waited.some((x) => ["get /last", "get /rare", "get /flags", "get /locale", "get /me"].includes(x)) && ["get /later", "get /limits"].every((x) => waited.includes(x)), waited);
  check("a write is one, whether or not the page has read the same address", waited.includes("post /notes") && !waited.includes("again post /notes"), waited);
  check("an answer from long before says nothing", waited.includes("get /theme"), waited);
  const parts = end(4, () => [[2000, "/me"], [2015, "/rows?part=2", { ms: 500 }], [2016, "/rows?part=1"], [2017, "/rows?part=3", { ms: 500 }], [2041, "/rows?part=4"], [2042, "/none", { ms: 0 }]]);
  check("of a kind, one that had its answer is enough, whatever comes later", eq(parts, ["get /later", "get /none"]), parts);
  const slow = byHand(4, () => [[0, "/me"], [900, "/menu"]]);
  check("tests may run on a slow machine", eq(slow.after, { "get /me": ["/menu"] }), slow);
  const again = end(10, (i) => [[0, "/config"], [1, "/user"], [2000, "/me"], [2005, "/config"], [2020, "/config", { ms: i < 3 ? 500 : 10 }], [2021, "/user", { ms: i < 2 ? 500 : 10 }]]);
  check("another look is a kind of its own, and the last one counts", eq(again, ["again get /config", "get /later"]), again);
  const signin = byHand(4, () => [[0, "/start"], [15, "/me", { ms: 5 }], [30, "/callback"], [45, "/me"]]);
  check("a request that came later, but also before, may change it", !signin.beside["get /me"].includes("get /callback"), signin);
  const { beside } = byHand(4, () => [[0, "/me", { ms: 500 }], [20, "/news", clicked], [40, "/end"], [60, "/more", clicked]]);
  check("what was asked for before a click or after the next says nothing", eq(beside["get /end"], []), beside);
  const print = await teach((i) => (i > 30 ? "/app/print" : "/app/list"), async (p, i) => { await p.get("/api/me"); await p.get(i > 30 ? "/api/template" : "/api/menu"); }, plain, 33);
  check("a kind of page can have as many reads as the others, but not the same", eq(print, { "get /api/me": ["/api/menu"], "get /api/me @/app/print#": ["/api/template"] }), print);

  const sizes: Record<string, Env> = { "/api/doc": { status: 200, headers: { etag: "1" }, body: "x".repeat(60_000) }, "/api/list": { status: 200, headers: { etag: "1" }, body: ["x".repeat(60_000)] }, "/api/small": { status: 200, headers: { etag: "1" }, body: ["x"] }, "/api/plain": { status: 200, body: ["x".repeat(60_000)] } };
  const big = await teach(() => "/", (p) => all(p, "/api/me", ...Object.keys(sizes)), (path, req) => sizes[path] ?? plain(path, req));
  check("a large answer with an ETag is left to the browser's own copy", eq(big["get /api/me"], ["/api/small", "/api/plain"]), big);
  const pages: RequestRecord[] = [];
  for (const at of ["/app/send?x=1#key=onlyForTheBrowser", "/app/#/orders/5", "/app/#!/orders/5"]) { goTo(at); await open(plain, { record: pages }).get("/api/me"); }
  check("what a page keeps behind the # stays there, unless it is a route", eq(pages.map((r) => r.page), ["/app/send?x=1", "/app/#/orders/5", "/app/#!/orders/5"]), pages);
  const seen: RequestRecord[] = [];
  await recordRequests(async () => ({ status: 200, body: {} }), (r) => { seen.push(r); })({ op: "resource", tier: "server", name: "api.get", args: ["/api/x"] });
  check("what code at the gateway asks for is not written down as the page's", seen.length === 0, seen);
  const away: RequestRecord[] = [], said = await Promise.resolve(recordRequests(async () => { throw new Error("no connection"); }, (r) => { away.push(r); })({ op: "resource", tier: "server", name: "api.get", args: ["/api/x"], page: "/", news: 0 })).catch(String);
  const odd: RequestRecord[] = [], bodies = [{ "a.b": 1, "x[0]": 1, text: "x".repeat(300), ok: 1 }, Object.fromEntries(Array.from({ length: 400 }, (_, i) => ["f" + i, i]))];
  for (const exec of bodies.map((body) => recordRequests(async () => ({ status: 200, body }), (r) => { odd.push(r); }))) await exec({ op: "resource", tier: "server", name: "api.get", args: ["/api/x"], page: "/", news: 0 });
  check("of an answer up to 300 short values are looked at, under names that can be found again", eq(odd[0].has, ["ok"]) && odd[1].has!.length === 300, odd);
  check("two page loads that begin at once are two", odd[0].s !== odd[1].s, odd.map((r) => r.s));
  check("a request that fails while recording fails with its own error", said === "Error: no connection" && away.length === 1 && !away[0].ok, [said, away]);
  const batched = open(plain, { record: seen, batch: true });
  await Promise.all([batched.get("/api/a"), batched.get("/api/b")]); act(); await Promise.all([batched.get("/api/c"), batched.get("/api/d")]);
  check("requests that cross as one say whether the user had acted", eq(seen.map((r) => [r.path, !!r.prompted]), [["/api/a", false], ["/api/b", false], ["/api/c", true], ["/api/d", false]]), seen);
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
  for (const ev of ["pointerdown", "keydown", "input", "change", "click", "visibilitychange", "storage"]) check(`the page asks itself after a ${ev}`, await again(() => { act(ev); }));
  check("after a message", await again(() => { message("server"); }));
  check("not after one from a frame, or over a port of the page's own", !await again(() => { message("frame"); }) && !await again(() => { message("port"); }));
  const arrives = (data: unknown) => (): void => { const to = new WebSocket("ws://127.0.0.1:9/"); to.onerror = () => {}; to.addEventListener("message", () => {}); to.dispatchEvent(new MessageEvent("message", { data })); };
  check("nor a session's own, on whichever socket, whether the app reads it or not", !await again(() => { message("server", encodeMessage({ kind: "req" }).buffer); }) && !await again(arrives(encodeMessage({ kind: "req" }).buffer)));
  check("but after other bytes", await again(arrives(new ArrayBuffer(100))) && await again(arrives(new ArrayBuffer(2))));
  check("nor when the cache of another tab notes what it holds", !await again(() => { act("storage", { key: "tierlessEnvelopeIndex" }); }));
  /** How much of the news two answers hold if it comes while word of the nth early read is on its way. */
  const during = async (nth: number, tell: () => void): Promise<number[]> => { let news = 0; const p = open(() => ({ status: 200, body: { news } }), { by: rules, onSend: (type) => { if (type === "ahead" && !--nth) setTimeout(() => { news++; tell(); }, 0); } }); await p.get("/api/settings"); return [(await p.get(WS)).body.news, (await p.get(ME)).body.news]; };
  check("after a click the gateway did not know of when it began to read", eq(await during(1, act), [1, 1]) && eq(await during(2, act), [1, 1]));
  check("or a message", eq(await during(2, () => { message("server"); }), [1, 1]));
  check("(there are only two to interrupt)", eq(await during(3, act), [0, 0]));
  const socket = new WebSocket("ws://127.0.0.1:9/"); socket.onerror = () => {};
  check("not after a socket opens or closes", !await again(() => { for (const ev of ["open", "close", "error"]) { socket.addEventListener(ev, () => {}); socket.dispatchEvent(new Event(ev)); } }));
  const hears = (listen: (c: BroadcastChannel, heard: () => void) => void) => async (): Promise<void> => { const [a, b] = [new BroadcastChannel("x"), new BroadcastChannel("x")]; await new Promise<void>((r) => { listen(a, r); b.postMessage(1); }); a.close(); b.close(); };
  check("after one whose listener does not look at it", await again(hears((c, heard) => { c.onmessage = () => { heard(); }; })) && await again(hears((c, heard) => { c.addEventListener("message", () => { heard(); }); })));
  check("also if a tool has put a wrapper in the place of the class, so that sockets are not of it", await again(() => { void (Object.defineProperty(new MessageEvent("message", { data: "x" }), "target", { value: { [Symbol.toStringTag]: "WebSocket" } }) as MessageEvent).data; }));
  const stand = new Polyfill(), said: object[] = []; stand.addEventListener("message", (e) => { said.push(e); });
  check("after one to a class that the app put in the browser's place, which works as before", await again(() => { for (const cb of stand.heard) cb({ data: "x" }); }) && said.length === 1, said);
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
  check("with another token, however alike", await again(() => {}, { authorization: "Bearer u" }));
  check("but not with another CSRF token or trace id, an empty header, or a check of the browser's copy", !await again(() => {}, { ...H, "X-CSRFToken": "a", traceparent: "00-1-2-01", "X-Request-Id": "7", "X-Extra": "", "if-none-match": '"1"' }));
  let told = 0;
  check(`after ${EARLY_MS} ms, and the gateway hears of it`, await again(async (p) => { await wait(EARLY_MS + 30); told = p.ended.length; }) && told > 0, told);
  check("(not sooner)", !await again(() => wait(EARLY_MS - 150)));
  const slow = open(async (path) => { if (path === WS) await wait(EARLY_MS - 200); return { status: 200, body: {} }; }, { by: rules });
  await slow.get("/api/settings"); await wait(EARLY_MS + 200); await slow.get(WS);
  check("that is after it came, however long the backend took", eq(slow.asked, ["get /api/settings"]), slow.asked);
  const twice = open(app, { by: rulesFor({ "get /a": ["/b"] }) });
  await twice.get("/a"); await twice.get("/b"); await wait(EARLY_MS - 100); await twice.get("/a"); await wait(150); await twice.get("/b");
  check("the time of one is not that of the next for the same address", eq(twice.asked, ["get /a", "get /a"]), twice.asked);
  check("even if the page was too busy for its timers", await again(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, EARLY_MS + 20); }));
}
{
  const p = open((path, req) => (path === WS ? { status: 404, body: {} } : app(path, req)), { by: rules });
  await p.get("/api/settings");
  check("a read that failed early is made by the page", (await p.get(WS)).status === 404 && p.asked.length === 2 && p.saw.filter((x) => x === "get " + WS).length === 2, p.saw);
  let refused = 0;
  for (const status of [500, 503]) {
    refused = 0;
    const l = open((path, req) => (path === WS && !refused++ ? { status } : app(path, req)), { by: rules });
    await l.get("/api/settings");
    check(`so is one that came too early for the backend, or was one too many (${status})`, (await l.get(WS)).status === 200 && l.asked.length === 2, l.asked);
  }
  const none = open((path, req) => { if (path === WS && refused++ === 2) throw new Error("no connection"); return app(path, req); }, { by: rules });
  await none.get("/api/settings"); await none.get(WS);
  const lost = open((path, req) => { if (path === WS && refused++ === 3) throw new Error("no connection"); return app(path, req); }, { by: rules });
  await lost.get("/api/settings");
  check("or that never got there", (await Promise.race([lost.get(WS), wait(500)]))?.status === 200, lost.asked);
  const odd = open((path, req) => ({ ...app(path, req) as Env, ...(path === WS ? { size: 1n } : {}) }), { by: rules });
  await odd.get("/api/settings");
  check("or whose answer can't be sent, which the page is told as ever", /BigInt/.test(await Promise.race([odd.get(WS).then(() => "answered", String), wait(500).then(() => "hangs")])), odd.asked);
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
  const alone: string[] = [], t = open((path, req) => { if (req.alone) alone.push(path); return app(path, req); }, { by: rules });
  await t.get("/api/settings"); await t.get(WS); await t.get("/api/x");
  check("early reads don't share an answer with those of a page", eq(alone, [WS, ME]), alone);
}
{
  // the page has a copy of an answer whose ids the next reads need, and asks if it is still right
  const checks: (string | undefined)[] = [], renewed = { [AUTH_FIELD]: { blob: "x", claim: "c" } }, by: ReadRules = rulesFor({ "get /me": ["/teams/{answer team}"], "get /menu": ["/news"] }, {}, { "/teams/": [] });
  let tag = '"1"';
  const backend: Backend = (path, req) => { const check = (req.args[2] as { headers: Record<string, string> }).headers["if-none-match"]; checks.push(check); return path !== "/me" ? { status: 200, body: {} } : check === tag ? { status: 304 } : { status: 200, headers: { etag: tag }, body: { team: 40 + Number(tag[1]) } }; };
  const mine = { ...H, "if-none-match": '"1"' }, p = open(backend, { by });
  const same = await p.get("/me", mine); await p.get("/teams/41");
  check("a 304 brings along what needs its ids", same.status === 304 && !same.body && eq(p.asked, ["get /me"]), [same, p.asked]);
  const kept = await open(async (path, req) => ({ ...await backend(path, req), ...renewed }), { by }).get("/me", mine);
  check("and a renewed cookie", kept.status === 304 && eq(kept[AUTH_FIELD], renewed[AUTH_FIELD]), kept);
  tag = '"2"';
  const other = await p.get("/me", mine); await p.get("/teams/42");
  check("a copy that is no longer right is replaced", other.status === 200 && other.body.team === 42 && eq(p.asked, ["get /me", "get /me"]), [other, p.asked]);
  checks.length = 0; await p.get("/menu", mine);
  check("the backend compares where no ids are needed", eq(checks[0], '"1"'), checks);
}
{
  // the state of a job is small in the tests and large in use, and the page asks for it until the job is done
  let done = false;
  const backend: Backend = (path) => ({ status: 200, headers: { etag: '"1"' }, body: path === "/api/job" ? { done, log: "x".repeat(60_000) } : { done } });
  const by = readAhead(rulesFor({ "get /api/me": ["/api/job", "/api/report"] })), p = open(backend, { by });
  await p.get("/api/me"); await p.get("/api/job"); done = true; await p.get("/api/job");
  check("a second look at a large answer is known as one", (await p.get("/api/report")).body.done === true && eq(p.asked, ["get /api/me", "get /api/job", "get /api/report"]), p.asked);
  const q = open(backend, { by });
  await q.get("/api/me"); await wait(5);
  check("from then on it is left to the browser, on every page", eq(q.saw, ["get /api/me", "get /api/report"]), q.saw);
}
{
  const p = open((path, req) => (path === WS ? { status: 504, body: { why: "slow" } } : app(path, req)), { by: rules });
  await p.get("/api/settings");
  check("a backend that took too long is not asked twice", (await p.get(WS)).status === 504 && p.saw.filter((x) => x === "get " + WS).length === 1, p.saw);
}
{
  // three independent reads. They follow each other in the rules because the test run was slow
  const by: ReadRules = rulesFor({ "get /a": ["/b", "/c"], "get /poll": ["/b"] });
  const backend: Backend = async (path) => { await wait(({ "/a": 5, "/b": 15, "/c": 15 })[path] ?? 0); return { status: 200, body: {} }; };
  const p = open(backend, { by });
  await Promise.all([p.get("/a"), p.get("/b"), p.get("/c")]);
  check("what the page is asking for itself is not read ahead", p.saw.length === 3, p.saw);
  const each = open(timed((path) => (path === "/a" ? 15 : 0)).backend, { by });
  for (let i = 0; i < 3; i++) { await Promise.all([each.get("/a"), each.get("/b"), each.get("/c")]); await wait(5); }
  check("nor what it asked for while the first was under way", each.saw.length === 9, each.saw);
  const q = open(backend, { by }), times = (): number => q.saw.filter((x) => x === "get /b").length;
  for (let i = 0; i < 12; i++) { await q.get("/poll"); await wait(20); act(); await wait(5); }
  check("a read the page never asks for is made ten times", times() === 10, q.saw);
  await q.post("/b"); await q.get("/poll"); await wait(20);
  check("not again when the page writes there", times() === 10, q.saw);
  await q.get("/b"); act(); await q.get("/poll"); await wait(20); await q.get("/b");
  check("but once the page has asked for it", times() === 12 && q.asked.at(-1) === "get /poll", [q.saw, q.asked]);
  const logs = readAhead(rulesFor({ "get /items/*": ["/items/{request 2}/log"] }, { "get /items/*/log": ["get /slow"] }, { "/items/": [] })), all = open(backend, { by: logs }), read = (p: Page): number => p.saw.filter((x) => x.endsWith("/log")).length;
  for (let i = 0; i < 12; i++) { await all.get("/items/" + i); act(); await wait(5); }
  check("nor are more of its kind, for a page that goes through a list", read(all) === 10, all.saw);
  const next = open(backend, { by: logs });
  await next.get("/items/1"); await wait(5);
  check("that one page says little about the rule", read(next) === 1, next.saw);
  const many = open(backend, { by: logs }), hung = gate(), waiting = open(async (path) => { if (path === "/slow") await hung.passed; return { status: 200, body: {} }; }, { by: logs });
  for (let i = 0; i < 60; i++) await many.get("/items/" + i);
  check("a page gets 50 at once at most", read(many) === 50, read(many));
  const slow = waiting.get("/slow"); await wait(5); await Promise.all(Array.from({ length: 60 }, (_, i) => waiting.get("/items/" + i))); hung.open(); await slow; await wait(5);
  check("also if they were waiting for something", read(waiting) === 50, read(waiting));
  const s = open(backend, { by: rulesFor({ "get /poll": ["/b"], "get /a": ["/b", "/c"] }) });
  for (let i = 0; i < 7; i++) { await s.get("/poll"); await s.get("/b"); await wait(5); }
  check("one it does ask for is, every time", eq(s.asked, Array(7).fill("get /poll")), s.asked);
  const sum = open(backend, { by: rulesFor({ "get /items/*": ["/sum"] }, {}, { "/items/": [] }) });
  for (let i = 0; i < 3; i++) { await sum.get("/items/" + i); await sum.get("/sum"); }
  check("also after a different request each time", !sum.asked.includes("get /sum"), sum.asked);
  const half = open(backend, { by: logs });
  for (let i = 0; i < 24; i++) { await half.get("/items/" + i); if (i % 2) await half.get(`/items/${i}/log`); act(); await wait(5); }
  check("one it asks for every other time is, too", !half.asked.some((x) => x.endsWith("/log")), half.asked);
  await s.get("/poll"); await wait(5); await s.get("/a"); await s.get("/b");
  check("but not while there is one the page has not asked for yet", s.saw.filter((x) => x === "get /b").length === 8, s.saw);
  await s.get("/a"); await s.get("/b"); await wait(5); await s.post("/w"); await s.get("/c");
  check("after a write none is left, whichever were used before", s.asked.at(-1) === "get /c", s.asked);
  // the user acts, the page asks for itself, and only then does the gateway hear that its answer was not used
  const r = open(backend, { by });
  await r.get("/poll"); act(); await r.get("/b"); await wait(20); await r.get("/poll"); await r.get("/b");
  check("nor is a read forgotten that the page asked for itself", eq(r.asked, ["get /poll", "get /b", "get /poll"]), r.asked);
}
{
  const by: ReadRules = rulesFor({ "get /a": ["/b"], "post /login": ["/me"], "post /notes": ["/notes"] }), plain: Backend = (_, req) => ({ status: req.name === "api.post" ? 201 : 200, body: {} });
  let p = open(plain, { by });
  await p.get("/a", { accept: "json", "x-team": "7" }); await p.get("/b", { "X-Team": "7", accept: "json" });
  check("the order of the headers is no difference", eq(p.asked, ["get /a"]), p.asked);
  p = open(plain, { by });
  await p.get("/a"); await p.request("post", "/notes", { ...H, "content-type": "application/json" }); await p.get("/notes");
  check("what follows a write is read with the headers of the page's reads", eq(p.asked, ["get /a", "post /notes"]), p.asked);
  p = open(plain, { by });
  await p.post("/login"); await wait(10);
  check("before a page's first read nothing is read ahead: nobody knows its headers", eq(p.saw, ["post /login"]) && p.sent.length === 0, [p.saw, p.sent]);
  p = open((path) => ({ status: 200, body: path === "/order" ? { owner: 7, buyer: 7 } : {} }), { by: rulesFor({ "get /order": ["/users/{answer owner}", "/users/{answer buyer}"] }) });
  await p.get("/order"); await wait(5);
  check("two rules that lead to one address make one read", eq(p.saw, ["get /order", "get /users/7"]), p.saw);
  p = open(plain, { by });
  await p.get("/a"); await wait(5);
  check("a write to an address that was read ahead is made", (await p.post("/b")).status === 201 && p.saw.at(-1) === "post /b", p.saw);
  const { length } = p.sent; await p.post("/w"); await wait(5);
  check("a write costs no message if nothing was read ahead", p.sent.length === length, p.sent);
  p = open(async (path) => { await wait(path === "/a" ? 20 : 0); return { status: 200, body: {} }; }, { by });
  const a = p.get("/a"); await wait(5); await p.ahead!.exec({ op: "resource", tier: "server", name: "api.get", args: ["/x"] }); await a; await p.get("/b");
  check("a request of code at the gateway in between changes nothing", eq(p.asked, ["get /a"]), p.asked);
}
{
  // every visit is a page load of its own, on one gateway. Most users have no team, and nobody else may see it
  const teams: Record<string, Env> = { none: { status: 403, body: {} }, some: { status: 200, body: {} }, long: { status: 200, body: "x".repeat(1_000_001) }, tagged: { status: 200, headers: { etag: "1" }, body: "x".repeat(60_000) } };
  /** How many teams were read ahead on n visits. */
  const visiting = () => { const by = readAhead(rulesFor({ "get /me": ["/team"] })); return async (n: number, page: "asks" | "does not ask" | "writes" | "is gone", team = "some"): Promise<number> => {
    let early = 0;
    for (let i = 0; i < n; i++) {
      const p = open((path) => (path === "/team" ? teams[team] : { status: 200, body: {} }), { by });
      await p.get("/me"); early += p.sent.filter((type) => type === "ahead").length;
      if (page === "writes") { await p.post("/w"); await wait(5); }
      else if (page !== "is gone") { await p.get(page === "asks" ? "/team" : "/menu"); act(); await wait(5); }
      p.close(); await wait(2);
    }
    return early;
  }; };
  const visits = visiting();
  check("a rule nobody had a use for 10 times in a row rests", await visits(9, "does not ask") === 9 && await visits(1, "asks") === 1 && await visits(19, "does not ask") === 10);
  check("then one read in ten is made", await visits(10, "does not ask") === 1);
  check("until one is used", await visits(1, "asks") === 1 && await visits(5, "asks") === 5);
  const by = readAhead(rulesFor({ "get /me": ["/team"], "get /menu": ["/team"] })), after = async (path: string): Promise<boolean> => { const p = open(app, { by }); await p.get(path); act(); await wait(5); p.close(); return p.sent.includes("ahead"); };
  for (let i = 0; i < 10; i++) await after("/me");
  check("another rule for the same read does not rest", !await after("/me") && await after("/menu"));
  const drops = visiting();
  check("one that a write puts out of date counts as well, once", await drops(10, "writes") === 10 && await drops(10, "writes") === 1);
  check("a page that is gone before it could ask says nothing", await visits(15, "is gone") === 15 && await visits(15, "does not ask") === 10);
  check("one that fails is of no use, even if the page asks", await visiting()(15, "asks", "none") === 10);
  for (const team of ["long", "tagged"]) check(`one with a large answer is made once (${team})`, await visiting()(15, "asks", team) === 1);
}
{
  // what comes from a page can be anything
  const link = async (part: string): Promise<string[]> => { goTo("/app/#/" + part); const p = open(app, { by: rules }); await p.get("/api/settings"); await wait(20); return p.saw; };
  for (const part of ["..", "%2e%2E", ".%2e", "..\\\\..\\\\invites", "7#b", "7&admin=1"]) check(`a link with ${part} in it makes the gateway read nothing else`, eq(await link(part), ["get /api/settings"]), await link(part));
  check("(a normal one does)", (await link("7")).length === 3);
  goTo("/projects/");
  const list = open(app, { by: rulesFor({ "get /api/me": ["/api/projects/{page 2}"] }) });
  await list.get("/api/me"); await wait(10);
  check("nor does a page without the part that a rule needs", eq(list.saw, ["get /api/me"]), list.saw);
  goTo(`/app/#/${id(8)}/projects`);
  const ws = gate(), p = open(timed((path) => (path === WS ? ws.passed : 0)).backend, { by: rules });
  await p.get("/api/settings"); await p.get("/api/x", { a: { toString: null } } as never);
  ws.open(); await wait(20);
  goTo("/app/#/../7");
  const two = open(app, { by: rulesFor({ "get /api/me": ["/api/ws/{page #1}/rows/{page #2}", "/api/ws/{page #2}/rows/{page #1}"] }) });
  await two.get("/api/me"); await wait(10);
  check("one bad part of a link is enough to read nothing", eq(two.saw, ["get /api/me"]), two.saw);
  for (const list of [[], [{ id: "" }], [{ id: null }]]) { const q = open((path) => ({ status: 200, body: path === "/items" ? list : {} }), { by: rulesFor({ "get /items": ["/items/{answer [0].id}"] }) }); const { status } = await q.get("/items"); await wait(10); check(`after ${JSON.stringify(list)} there is nothing to read`, status === 200 && eq(q.saw, ["get /items"]), q.saw); }
  goTo(`/app/#/${id(8)}/projects`);
  check("a header that is no text does not end the gateway", crashed.length === 0 && p.saw.includes("get " + ME), [crashed, p.saw]);
  const cpu = process.cpuUsage();
  for (const x of ["/", "/&a"]) await p.ahead!.exec({ op: "resource", tier: "server", name: "api.get", args: [x === "/" ? x.repeat(40_000) : "/" + "a".repeat(40_000) + "?" + x.repeat(40_000)], page: "/app/" + "#/".repeat(20_000) } as ResourceRequest);
  check("a long address costs no more than its length", process.cpuUsage(cpu).user < 300_000, process.cpuUsage(cpu));
}
{
  const endless = open((path) => ({ status: 200, body: { next: Number(path.slice(3)) + 1 } }), { by: rulesFor({ "get /n/*": ["/n/{answer next}"] }, {}, { "/n/": [] }) });
  await endless.get("/n/1"); await wait(100);
  check("a poll that sends back what it got does not set itself off", endless.saw.length === 2, endless.saw.length);
  const turns = open((path) => ({ status: 200, body: { next: Number(path.split("=")[1]) + 1 } }), { by: rulesFor({ "get /a?n": ["/b?n={answer next}"], "get /b?n": ["/a?n={answer next}"] }) });
  await turns.get("/a?n=1"); await wait(100);
  check("nor do two that take turns", eq(turns.saw, ["get /a?n=1", "get /b?n=2", "get /a?n=3"]), turns.saw);
  const n = 60, long = open((path) => ({ status: 200, body: { path } }), { by: rulesFor(Object.fromEntries(Array.from({ length: n }, (_, i) => [`get /n${i}`, [`/n${i + 1}`]]))) });
  await long.get("/n0"); await wait(200);
  check("a chain ends somewhere", long.saw.length > 40 && long.saw.length <= 51, long.saw.length);
}
{
  const p = open(app, { by: rulesFor({ "get /b": ["/c"] }) });
  await p.get("/a"); await Promise.all(Array.from({ length: 1001 }, (_, i) => p.get("/x" + i)));
  await p.get("/b"); await p.get("/a"); await p.get("/c");
  check("after 1000 addresses the gateway starts anew, so a long session does not grow", p.asked.at(-1) === "get /a", p.asked.slice(-3));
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
  const { size } = onNews, { addEventListener } = WebSocket.prototype, r = open(app, { by: rules });
  await r.get("/api/settings"); await wait(10); r.close();
  check("a session leaves nothing behind", onNews.size === size && WebSocket.prototype.addEventListener === addEventListener, [size, onNews.size]);
  check("after that no early answer is used, for nobody tells the page what changes", await r.get(WS).then(() => "answered", () => "failed") === "failed");
}
// ---- the session cookie. Last, because from here on somebody is signed in ---------------------
{
  check("two sealed cookies differ at the end", cookieId("v1.".padEnd(40, "0") + "a") !== cookieId("v1.".padEnd(40, "0") + "b"));
  // cookie sessions: an answer renews the cookie, and the reads after it must carry the new one
  const cookies: (string | undefined)[] = [];
  const renew = (at: string, blob: string): Backend => (path, req) => { cookies.push((req.args[2] as { headers: Record<string, string> }).headers[SESSION_AUTH_HEADER]); return { ...app(path, req) as Env, ...(path === at ? { [AUTH_FIELD]: { blob, claim: "c" } } : {}) }; };
  /** The rules of tests that saw this request next to every read. */
  const beside = (x: string): ReadRules => ({ ...rules, beside: Object.fromEntries(Object.entries(rules.beside).map(([k, v]) => [k, [...v, x]])) });
  let p = open(renew("/api/callback", "first"), { by: beside("get /api/callback") });
  const as = cookieSessionAuth({ gateway: "http://gw", hello: Promise.resolve({ blob: null, sealed: true }), fetchImpl: async () => new Response('{"blob":"bob"}') }).wrap((r) => execOver(p.peer, r));
  await p.request("get", "/api/settings", H, as); await wait(10); await p.request("get", "/api/callback", H, as); await p.request("get", WS, H, as);
  check("the first cookie is a login, even if a read brings it: nothing from before it is used", eq(p.asked.at(-1), "get " + WS) && cookies.at(-2) === "first", [p.asked, cookies]);
  p = open(renew("/api/settings", "second"), { by: rules }); cookies.length = 0;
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
  p = open(async (path, req) => { const env = await (path === "/api/x" ? back : dave)(path, req); if (path === "/api/x") await slow.passed; return env; }, { by: beside("get /api/x") });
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
  p = open((path) => ({ status: 200, body: {}, [AUTH_FIELD]: { blob: "bob" + path, claim: "c" } }));
  for (let i = 0; i < 101; i++) await p.request("get", "/" + i, H, as);
  check("of a login that is renewed all the time not every cookie is remembered", !sameLogin(cookieId("bob")) && sameLogin(cookieId("bob/100")));
}

{
  // a tracing tool may have put a class of its own in the place of WebSocket: the module again, on such a page
  const own = WebSocket, module = "../../packages/tierless/src/news.mjs?again";
  globalThis.WebSocket = class extends own {};
  const { onNews, watch } = await import(module) as typeof import("../../packages/tierless/src/news.mjs");
  let heard = 0; onNews.set({}, () => { heard++; }); watch();
  const ws = new WebSocket("ws://127.0.0.1:9/"); ws.onerror = () => {}; ws.onmessage = (e) => { void e.data; };
  ws.dispatchEvent(new MessageEvent("message", { data: "x" }));
  check("a message is heard on a WebSocket that something has replaced", heard > 0, heard);
}

const { pass, fail } = counts();
if (fail) { console.log(`\nFAIL (${pass} passed, ${fail} failed)`); process.exit(1); }
console.log(`\nOK — learned read-ahead: a test run teaches which reads follow which, the gateway makes them, and no answer outlives a write, a user's action, a message or its use (${pass} checks)`);
process.exit(0);

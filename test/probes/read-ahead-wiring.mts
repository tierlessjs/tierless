// Probe: learned read-ahead wired into a real gateway, page and backend, in one process and
// without a browser. Writes that exec never sees must drop what was read ahead: those the page
// makes past its session, and those a run makes at the gateway through a client of its own.
// Then what is shared between connections, what is said over HTTP/2, and the gateway command.
//
// Run:  node test/probes/read-ahead-wiring.mts
import { createServer, type RequestListener, type Server } from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restResources } from "tierless/adapt";
import { attachTierless, attachTierlessH2, type AttachOptions } from "tierless/server";
import type { ResourceRequest } from "../../packages/tierless/src/types.mjs";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
const listen = (s: Server): Promise<number> => new Promise((r) => { s.listen(0, "127.0.0.1", () => { r((s.address() as AddressInfo).port); }); });
const serve = async (handle: RequestListener): Promise<string> => "http://127.0.0.1:" + await listen(createServer(handle));
console.log("Probe: learned read-ahead, wired in\n");

const notes: string[] = [];
const origin = await serve((req, res) => {
  if (req.method === "POST") notes.push("n");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url === "/api/large" ? ["x".repeat(1_100_000)] : { notes: notes.length }));
});

// what the page's code reads of a browser
const g = globalThis as unknown as Record<string, unknown>, nodeFetch = fetch;
g.addEventListener = () => {};
g.location = { href: origin + "/app/", origin, pathname: "/app/", search: "", hash: "" };
g.window = g; g.document = { baseURI: origin + "/app/", cookie: "" };
g.fetch = (u: string, init?: RequestInit) => nodeFetch(new URL(u, origin), init);
const { autoSession } = await import("tierless/adapt-auto");
const { bindActions, bindMethods, connect: openSession } = await import("tierless/browser");

const get = (path: string, name = "get"): ResourceRequest => ({ op: "resource", tier: "server", name: "api." + name, args: [path, undefined, { headers: {} }] });
type Step = (F: { pc: number }) => object;
/** Takes these steps, one after the other. */
const steps = (...all: (() => object)[]): Step => (F) => all[F.pc++]();
const written = (): object => { notes.push("n"); return { op: "return", value: "ok" }; }, show = (what: string) => (): object => ({ op: "resource", tier: "browser", name: "ui.show", args: [what] });
const PROGRAMS: Record<string, Step> = {
  save: written,
  move: steps(() => get("/api/x"), written),                       // begins on the page, goes on at the gateway, and writes there
  upload: steps(() => ({ op: "resource", tier: "server", name: "http.post", args: ["/api/x", {}, { onUploadProgress: () => {} }] }), () => ({ op: "return", value: "ok" })),   // a callback can't cross: the page's own http makes this write
  main: steps(show("a page"), () => get("/api/x"), () => { notes.push("n"); return show("the notes")(); }, () => ({ op: "return", value: "ok" })),   // the server starts this one
};
const bundle = { PROGRAMS, __unwind: () => false } as never, readAhead = { data: {}, after: { "get /api/me": ["/api/notes"] }, beside: { "get /api/notes": ["get /api/x", "get /api/me"] } };
const seen: ResourceRequest[] = [];
/** A gateway of its own. */
const gatewayFor = async (more: Partial<AttachOptions>, setup: object = {}): Promise<string> => {
  const server = createServer(), rest = restResources(origin, { envelopeErrors: true });
  attachTierless(server, { bundle, ...more, session: () => ({ exec: (r) => { seen.push(r as ResourceRequest); return rest(r); }, ...setup }) });
  return `ws://127.0.0.1:${await listen(server)}/__tierless`;
};
/** Point the page at one: a new connection. */
const connect = async (more: Partial<AttachOptions> = { readAhead }) => autoSession({ url: await gatewayFor(more), storageKey: null, forceBrowser: ["**/api/direct"] }).exec;
let exec = await connect({});
await exec(get("/api/me"));
check("a gateway that neither records nor reads ahead is told nothing of the page, and leaves it alone", seen.length === 1 && seen[0].page === undefined && !Object.hasOwn(WebSocket.prototype, "addEventListener"), seen);
exec = await connect({ record: () => {} });
await exec(get("/api/me"));
check("one that records is", seen.at(-1)!.page === "/app/" && Object.hasOwn(WebSocket.prototype, "addEventListener"), seen);
{
  const { document } = globalThis, { length } = seen;
  delete (globalThis as { document?: unknown }).document;
  const worker = openSession({ url: await gatewayFor({ record: () => {} }) });
  await worker.hello; await worker.exec(get("/api/me"));
  check("a session without a page is left alone, too", seen.length === length + 1 && seen.at(-1)!.page === undefined, seen);
  worker.close(); globalThis.document = document;
  const { addEventListener: listenTo } = g;
  delete g.addEventListener;
  const renderer = openSession({ url: await gatewayFor({ record: () => {} }) });   // a server that renders, with a stand-in for the document
  await renderer.hello; await renderer.exec(get("/api/me"));
  check("so is one in a process that has a document and no events", seen.at(-1)!.page === undefined, seen.at(-1));
  renderer.close(); g.addEventListener = listenTo;
}
exec = await connect();
const ask = async (name: string, path: string): Promise<{ notes: number }> => { const { body } = await exec(get(path, name)) as { body: { text?: string; notes: number } }; return body.text ? JSON.parse(body.text) as { notes: number } : body; };
/** Is the list, asked for after this, from before it? */
const outOfDate = async (between: () => Promise<unknown>): Promise<boolean> => { await ask("get", "/api/me"); await wait(30); await between(); return (await ask("get", "/api/notes")).notes !== notes.length; };
const unseen = (): Promise<boolean> => outOfDate(async () => { notes.push("n"); });
check("(a write nobody can see does go unnoticed)", await unseen());
exec = await connect();
check("(on a second connection, too: its own messages are no news)", await unseen());
check("a write past the session is noticed", !await outOfDate(() => ask("post", "/api/direct")));
check("so is a run at the gateway that may have written", !await outOfDate(() => (bindActions(bundle) as { save(): Promise<unknown> }).save()));
{
  let run!: (program: string, self: unknown, args: unknown[]) => Promise<unknown>;
  bindMethods({ PROGRAMS, __unwind: () => false, __bindTierlessMethods: (f: typeof run) => { run = f; } } as never, { migrate: (r) => r.name === "api.get" });
  check("one that began on the page, too", !await outOfDate(() => run("move", {}, [])));
  check("and a compiled method whose write stays on the page", !await outOfDate(() => run("upload", { http: { post: async () => { notes.push("n"); return { status: 201, statusText: "", headers: {}, data: {} }; } } }, [])));
}
{
  let shown = -1, over!: () => void;
  const ended = new Promise<void>((r) => { over = r; });
  const page = openSession({ url: await gatewayFor({ readAhead }, { entry: "main", onDone: () => { over(); } }), bundle, exec: async (r) => {
    if (r.args[0] === "a page") { await page.exec(get("/api/me")); await wait(30); return; }
    shown = ((await page.exec(get("/api/notes"))) as { body: { notes: number } }).body.notes;
  } });
  await ended;
  check("and one that the server started", shown === notes.length, [shown, notes.length]);
}

// ---- every page load is a connection of its own -------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "tierless-wiring-")), file = join(dir, "rules.json");
{
  process.env.TIERLESS_WIRE_LOG = join(dir, "wire.jsonl");
  const url = await gatewayFor({ readAhead });
  const visit = async (uses: boolean): Promise<void> => { const page = openSession({ url }); await page.hello; await page.exec(get("/api/me")); await wait(10); if (uses) await page.exec(get("/api/notes")); await page.exec(get("/api/x", "post")); page.close(); };
  seen.length = 0;
  await visit(true);
  for (let i = 0; i < 12; i++) await visit(false);
  const early = readFileSync(process.env.TIERLESS_WIRE_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { ph?: string; used?: boolean }).filter((l) => l.ph === "early").map((l) => l.used);
  delete process.env.TIERLESS_WIRE_LOG;
  check("a rule that ten page loads had no use for rests on the next ones", seen.filter((r) => r.args[0] === "/api/notes").length === 11, seen.map((r) => r.args[0]));
  check("the gateway's log tells the answers that were used from the others", early.length === 11 && early[0] === true && !early.slice(1).includes(true), early);
}
for (const [what, more] of [["records", { record: () => {} }], ["reads ahead", { readAhead }]] as const) {
  const server = http2.createServer({ settings: { enableConnectProtocol: true } });
  attachTierlessH2(server as never, { bundle, ...more, session: () => ({ exec: async () => ({ status: 200 }) }) });
  await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
  const client = http2.connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  await new Promise((r) => { client.on("remoteSettings", r); });
  const stream = client.request({ ":method": "CONNECT", ":protocol": "websocket", ":path": "/__tierless" });
  const hello = await new Promise<string>((r) => { let b = ""; stream.on("data", (c: Buffer) => { b += c.toString("latin1"); if (b.includes("hello")) r(b); }); });
  check(`over HTTP/2 a gateway that ${what} says so, too`, hello.includes('"ahead":true'), hello);
  client.destroy(); server.close();
}

// ---- the gateway command ----------------------------------------------------------------------
/** Start it, and wait for `until` in what it says, or its end. */
const gateway = async (...args: string[]) => {
  const p = spawn(process.execPath, ["packages/tierless/bin/tierless.mjs", "gateway", "--backend", origin, "--port", "0", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "", code: number | null | undefined;
  p.stdout.on("data", (d) => { said += d; }); p.stderr.on("data", (d) => { said += d; }); p.on("exit", (c) => { code = c; });
  const until = async (re: RegExp): Promise<RegExpMatchArray | null> => { for (let i = 0; i < 500 && code === undefined && !re.test(said); i++) await wait(10); return re.exec(said); };
  return { until, stop: () => { p.kill(); }, said: () => said, code: () => code };
};
for (const [what, text] of [["is empty", ""], ["is another file", '{"name":"app"}'], ["has a read that is no list", '{"data":{},"after":{"get /a":"/b"},"beside":{}}']] as const) {
  writeFileSync(file, text);
  const gw = await gateway("--read-ahead", file);
  await gw.until(/-> /); gw.stop();
  check(`a rules file that ${what} ends the start with its name`, gw.code() !== 0 && gw.said().includes(`${file} holds no read-ahead rules`), gw.said().slice(0, 300));
}
{
  const gw = await gateway(), port = (await gw.until(/:(\d+) ->/))![1];
  const session = async (): Promise<WebSocket> => { const ws = new WebSocket(`ws://127.0.0.1:${port}/__tierless`, "tierless"); await new Promise((r) => { ws.onmessage = r; }); return ws; };
  for (let i = 0; i < 4; i++) { const ws = await session(); await new Promise((r) => { ws.onclose = r; ws.close(); }); }
  await wait(50);
  const { exec: last } = autoSession({ url: `ws://127.0.0.1:${port}/__tierless`, storageKey: null, cross: () => true });
  await last({ op: "resource", tier: "server", name: "api.get", args: ["/api/large", undefined, { headers: {} }] });
  const told = await gw.until(/\((\d+) live session/);
  check("a session that is closed is let go", told?.[1] === "1", gw.said().slice(-300));
  gw.stop();
}
{
  writeFileSync(file, '{"data":{},"after":{},"beside":{}}');
  for (const [flag, says] of [["--read-ahead", "reading ahead by"], ["--record", "recording to"]] as const) {
    const gw = await gateway(flag, file); await gw.until(/-> .*\n/); gw.stop();
    check(`the start says so with ${flag}`, gw.said().includes(`(${says} ${file})`), gw.said());
  }
  check("a recording starts anew", readFileSync(file, "utf8") === "", readFileSync(file, "utf8"));
  const learned = spawnSync(process.execPath, ["packages/tierless/bin/tierless.mjs", "learn", file, join(dir, "none.json")], { encoding: "utf8" });
  check("a record without a request teaches nothing, and says so", learned.status !== 0 && learned.stderr.includes(`${file} holds no requests`) && !existsSync(join(dir, "none.json")), learned);
  // four visits, one of them to a page where nothing follows
  writeFileSync(file, ["/a", "/b", "/a", "/b"].flatMap((page, s) => ["/api/me", "/api/menu", "/api/news"].map((path, n) => JSON.stringify({ s: "" + s, n, at: s * 5000 + n * 10, ms: 1, name: "api.get", path, page, hdr: 1, ok: true }) + "\n")).join(""));
  const { stdout } = spawnSync(process.execPath, ["packages/tierless/bin/tierless.mjs", "learn", file, join(dir, "learned.json")], { encoding: "utf8" });
  check("learning says what came of it", stdout.includes("12 requests on 4 page loads, 0 after a user action or news: 2 reads to make after 2 kinds of request"), stdout);
}
rmSync(dir, { recursive: true, force: true });

const { pass, fail } = counts();
if (fail) { console.log(`\nFAIL (${pass} passed, ${fail} failed)`); process.exit(1); }
console.log(`\nOK — learned read-ahead, wired in: a write the gateway can't see drops what was read ahead, a wrong rules file ends the start, and closed sessions are let go (${pass} checks)`);
process.exit(0);

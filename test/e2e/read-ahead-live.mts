// LIVE proof of learned read-ahead (tierless/read-ahead): a real Chromium page, the real
// `tierless gateway`, and an app that nothing was configured for. Three page loads are
// recorded, `tierless learn` makes rules of them, and a fourth load, of a workspace the
// record never saw, is served by those rules through a relay with an 80 ms round trip.
//
//   - the startup chain (three reads, each after the answer before) costs one round trip,
//     and the measured I/O wait falls with it
//   - the backend sees the same requests, none before the answer it needs
//   - ids copied from an answer and from a write's Location header are filled in right
//   - what may have changed is read again: after a click, after a write, and after a push
//     on the app's own EventSource, whether its handler looks at the message or not
//   - a cookie renewed by an early answer reaches the browser
//   - a gateway that neither records nor reads ahead tells the page nothing and gets
//     nothing extra
//
// Run:  node test/e2e/read-ahead-live.mts        (needs Playwright Chromium)
import { createServer, type ServerResponse } from "node:http";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unionMs, wsIoTap } from "tierless/playwright";
import type { ReadRules, RequestRecord } from "tierless/read-ahead";
import { delayProxy } from "../../ports/latency-proxy.mts";
import { makeCheck } from "../lib/check.mts";
import { launch } from "../lib/pw.mts";

const { check, ok } = makeCheck();
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = ROOT + "packages/tierless/bin/tierless.mjs";
const tmp = mkdtempSync(path.join(tmpdir(), "tierless-ahead-"));
const file = (name: string): string => path.join(tmp, name);
const lines = <T,>(name: string): T[] => readFileSync(file(name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
const IO = file("io.txt");
process.env.TIERLESS_IO_FILE = IO;

// ---- the backend: workspaces (20 ms each), projects with builds, notes, runs that take 150 ms
const id = (n: number): string => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-${String(n).padStart(12, "0")}`;
const hits: string[] = [], order: string[] = [], runs = new Map<string, string>(), notes: string[] = [];
let listeners: ServerResponse[] = [];
const backend = createServer((req, res) => {
  const url = req.url!, send = (status: number, body: unknown, headers: Record<string, string> = {}): void => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  hits.push(req.method + " " + url); order.push("> " + url);
  res.on("finish", () => { order.push("< " + url); });
  if (req.method === "POST" && url === "/api/runs") {
    const run = id(70 + runs.size);
    runs.set(run, "running");
    setTimeout(() => { runs.set(run, "finished"); for (const l of listeners) l.write(`data: ${run}\n\n`); }, 150);
    send(201, { id: run });
  } else if (req.method === "POST") { const note = id(50 + notes.push(url)); send(201, {}, { location: `http://${req.headers.host}${url}/${note}` }); }
  else if (url.startsWith("/api/runs/")) send(200, { state: runs.get(url.slice(10)) });
  else if (url.endsWith("/builds")) send(200, [{ id: id(100 + Number(url.split("/")[3].slice(0, 8))) }, { id: id(99) }]);
  else if (url.endsWith("/me")) send(200, { url }, String(req.headers.cookie).includes("sid=") ? { "set-cookie": "sid=renewed; Path=/" } : {});
  else setTimeout(() => { send(200, { url, notes: notes.length }); }, url.startsWith("/api/ws/") ? 20 : 0);
});
const listen = (s: { listen(port: number, cb: () => void): unknown; address(): unknown }): Promise<number> => new Promise((r) => { s.listen(0, () => { r((s.address() as { port: number }).port); }); });
const backendUrl = "http://127.0.0.1:" + await listen(backend);

// ---- the app -------------------------------------------------------------------------------
const HTML = `<!doctype html><html><body><button id="open">open</button><button id="note">note</button><button id="run">run</button><script type="module">
  import { autoSession } from "/pkg/adapt-auto.mjs";
  import { fetchAdapter } from "/pkg/adapt-fetch.mjs";
  const ask = fetchAdapter({ exec: autoSession({ url: new URLSearchParams(location.search).get("ws") }).exec });
  window.seen = [];
  const frame = document.body.appendChild(document.createElement("iframe"));
  frame.srcdoc = "<script>onmessage = (e) => e.source.postMessage('signed in', '*')</" + "script>";
  await new Promise((r) => { frame.onload = r; });
  const signedIn = () => new Promise((r) => { onmessage = (e) => { if (e.data === "signed in") r(); }; frame.contentWindow.postMessage("?", "*"); });
  const api = window.api = async (path, method = "GET") => {
    await signedIn();                                             // as keycloak-js does before every request
    const r = await ask(path, { method, headers: { accept: "application/json" } }), body = await r.json();
    seen.push([method + " " + path, r.status, body]);
    return { body, location: r.headers.get("location") };
  };
  const [, ws, project] = location.hash.split("/"), done = (what) => { document.body.dataset[what] = "yes"; };
  const button = (name, go) => { document.getElementById(name).onclick = async () => { delete document.body.dataset[name]; await go(); done(name); }; };
  button("open", async () => { const builds = await api("/api/projects/" + project + "/builds"); await api("/api/builds/" + builds.body[0].id); });
  button("note", async () => { const made = await api("/api/ws/" + ws + "/notes", "POST"); await api(new URL(made.location).pathname); });
  button("run", () => api("/api/runs", "POST"));
  new EventSource("/events").onmessage = async (e) => { await api("/api/runs/" + e.data); done("ran"); };
  await api("/api/settings"); await api("/api/ws/" + ws); await api("/api/ws/" + ws + "/me"); done("started");
</script></body></html>`;
const PKG = fileURLToPath(new URL("../../packages/tierless/src/", import.meta.url));
const pages = createServer((req, res) => {
  const p = req.url!.split("?")[0];
  if (p.startsWith("/pkg/") && !p.includes("..")) { res.setHeader("content-type", "text/javascript"); res.end(readFileSync(PKG + p.slice(5))); }
  else if (p === "/events") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(":\n\n"); listeners.push(res); res.on("close", () => { listeners = listeners.filter((l) => l !== res); }); }
  else { res.setHeader("content-type", "text/html"); res.end(HTML); }
});
const pageUrl = "http://127.0.0.1:" + await listen(pages);

// ---- gateways, each behind its own relay ----------------------------------------------------
const children: ChildProcess[] = [];
process.on("exit", () => { for (const c of children) c.kill(); });
async function gateway(oneWayMs: number, args: string[], log = "none.jsonl"): Promise<string> {
  const child = spawn(process.execPath, [CLI, "gateway", "--backend", backendUrl, "--port", "0", "--allow-origin", pageUrl, ...args], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, TIERLESS_WIRE_LOG: file(log) } });
  children.push(child);
  const port = await new Promise<number>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (c: Buffer) => { out += c; const m = /tierless gateway 127\.0\.0\.1:(\d+)/.exec(out); if (m) resolve(Number(m[1])); });
    child.on("exit", (code) => { reject(new Error("gateway exited " + code)); });
  });
  const relay = delayProxy(0, port, oneWayMs, undefined, undefined, () => wsIoTap());
  if (!relay.listening) await new Promise<void>((r) => { relay.once("listening", () => { r(); }); });
  return `ws://127.0.0.1:${(relay.address() as { port: number }).port}/__tierless`;
}
const browser = await launch();
type Seen = [string, number, Record<string, unknown>];
const load = async (ws: string, n: number) => {
  const context = await browser.newContext(), page = await context.newPage();
  const did = (what: string): Promise<void> => page.waitForSelector(`body[data-${what}]`, { state: "attached", timeout: 10_000 });
  const t0 = Date.now();
  await page.goto(`${pageUrl}/?ws=${encodeURIComponent(ws)}#/${id(n)}/${id(n + 4)}`);
  await did("started");
  return { context, page, t0, t1: Date.now(), did, click: async (what: string) => { await page.click("#" + what); await did(what); }, seen: (): Promise<Seen[]> => page.evaluate("window.seen") };
};
/** What the page had to send for itself, from the gateway's log. */
const crossed = (log: string): string[] => lines<{ d?: string; t?: string; p?: string }>(log).filter((l) => l.d === "in" && l.t === "exec").map((l) => l.p!);
const waited = (from: number, to: number): number => unionMs(readFileSync(IO, "utf8").split("\n").filter((l) => l.includes(" cross ")).map((l) => l.split(" ").slice(0, 2).map(Number) as [number, number]), from, to);

// ---- a test run is recorded -------------------------------------------------------------------
const recording = await gateway(0, ["--record", file("record.jsonl")]);
for (const n of [1, 2, 3]) {
  const p = await load(recording, n);
  await p.click("open"); await p.click("note"); await p.click("run"); await p.did("ran");
  await p.context.close();
}
const records = lines<RequestRecord>("record.jsonl");
check("the gateway wrote down every request of three page loads", records.length === 3 * 9 && new Set(records.map((r) => r.s)).size === 3, records.length);
check("a click and a push are marked: what the page asks next has its own reason", records.filter((r) => r.prompted).length === 3 * 4, records.filter((r) => r.prompted).map((r) => r.name + " " + r.path.slice(0, 20)).join(", "));

const said = execFileSync(process.execPath, [CLI, "learn", file("record.jsonl"), file("rules.json")], { encoding: "utf8" });
const { after } = JSON.parse(readFileSync(file("rules.json"), "utf8")) as ReadRules;
check("tierless learn finds the chains, and nothing else", said.startsWith("27 requests on 3 page loads, 12 after a user action or news: ") && JSON.stringify(after) === JSON.stringify({
  "get /api/settings": ["/api/ws/{page #1}", "/api/ws/{page #1}/me"],
  "get /api/ws/*": ["/api/ws/{request 3}/me"],
  "get /api/projects/*/builds": ["/api/builds/{answer [0].id}"],
  "post /api/ws/*/notes": ["/api/ws/{request 3}/notes/{answer @location}"],
}), said.trim() + " " + JSON.stringify(after));

// ---- without and with those rules, 80 ms away --------------------------------------------------
const plainWs = await gateway(40, [], "plain.jsonl"), servedWs = await gateway(40, ["--read-ahead", file("rules.json")], "served.jsonl");
order.length = 0;
const plain = await load(plainWs, 4), plainOrder = order.splice(0).join();
const served = await load(servedWs, 4), servedOrder = order.splice(0).join();
const start = `/api/settings,/api/ws/${id(4)},/api/ws/${id(4)}/me`;
await new Promise((r) => { setTimeout(r, 200); });
check("without rules the startup chain is three round trips", crossed("plain.jsonl").join() === start, crossed("plain.jsonl").join());
check("with them it is one", crossed("served.jsonl").join() === "/api/settings", crossed("served.jsonl").join());
check("and the page sees the same answers", JSON.stringify(await served.seen()) === JSON.stringify(await plain.seen()) && (await served.seen()).length === 3);
const [before, now] = [waited(plain.t0, plain.t1), waited(served.t0, served.t1)];
check("the backend sees the same in the same order", servedOrder === plainOrder && plainOrder.split(",").length === 6, servedOrder);
check("the measured wait falls from about 260 ms to about 100", before >= 235 && now >= 75 && now < before * 0.7, `${before} ms -> ${now} ms`);
const early = (): { p: string; used: boolean }[] => lines<{ ph?: string; p: string; used: boolean }>("served.jsonl").filter((l) => l.ph === "early");
check("the gateway's log says both early answers were used", early().length === 2 && early().every((e) => e.used), JSON.stringify(early()));
const frames = lines<{ d?: string; t?: string }>("plain.jsonl").filter((l) => l.d === "out").map((l) => l.t);
check("a gateway without rules announces nothing", !frames.includes("ahead") && !frames.includes("early"));

// ---- and nothing out of date --------------------------------------------------------------------
await plain.context.close();
await served.click("open"); await served.click("note");
const at = (await served.seen()).slice(3).map(([what, status]) => what + " " + status);
check("ids come from the answer before: a build, and the note just written", at.join() === [`GET /api/projects/${id(8)}/builds 200`, `GET /api/builds/${id(108)} 200`, `POST /api/ws/${id(4)}/notes 201`, `GET /api/ws/${id(4)}/notes/${id(54)} 200`].join(), at.join());
check("each cost one round trip", crossed("served.jsonl").length === 3, crossed("served.jsonl").join());
await served.click("run"); await served.did("ran");
check("a read after a push sees what the push was about", (await served.seen()).at(-1)![2].state === "finished" && hits.filter((h) => h === "GET /api/runs/" + [...runs.keys()].at(-1)).length === 1, JSON.stringify((await served.seen()).at(-1)));
const asks = (between: string): Promise<void> => served.page.evaluate(`(async () => { await api("/api/settings"); ${between}; await api("/api/ws/${id(4)}"); })()`);
const own = async (between: string): Promise<boolean> => { const n = crossed("served.jsonl").length; await asks(between); return crossed("served.jsonl").length - n === 2; };
const hears = (listen: string): Promise<boolean> => own(`await new Promise((heard) => { ${listen} })`);
check("so it does after a message its handler does not look at, from another tab", await hears(`const [a, b] = [new BroadcastChannel("x"), new BroadcastChannel("x")]; a.onmessage = () => { heard(); }; b.postMessage(1);`));
check("not after one from a worker of the page's own", !await hears(`new Worker(URL.createObjectURL(new Blob(["postMessage(1)"]))).onmessage = () => { heard(); };`));
check("nor over a port of its own", !await hears(`const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { heard(); }; port2.postMessage(1);`));
check("but after one from the service worker", await hears(`navigator.serviceWorker.addEventListener("message", () => { heard(); }); navigator.serviceWorker.dispatchEvent(new MessageEvent("message"));`));
check("not after one from a frame", !await hears(`onmessage = (e) => { if (e.data === "hi") heard(); }; document.body.append(Object.assign(document.createElement("iframe"), { srcdoc: "<script>parent.postMessage('hi', '*')</script>" }));`));
const tab = await served.context.newPage();
await tab.goto(pageUrl + "/other"); await tab.evaluate(`setInterval(() => { localStorage.setItem("x", String(Math.random())); }, 20)`);
check("but after another tab wrote to localStorage", await hears(`addEventListener("storage", heard, { once: true });`));
await tab.close();
const cached = await served.context.newPage();
await cached.goto(pageUrl + "/other"); await cached.evaluate(`setInterval(() => { localStorage.setItem("tierlessEnvelopeIndex", String(Math.random())); }, 20)`);
check("not if that was Tierless's own list of what its cache holds", !await hears(`addEventListener("storage", heard, { once: true });`));
await cached.close();
check("and after the user acted or came back to the tab, not otherwise", !await own("") && await own(`document.body.dispatchEvent(new Event("input", { bubbles: true }))`) && await own(`document.dispatchEvent(new Event("visibilitychange"))`));

// ---- a cookie session ------------------------------------------------------------------------------
{
  const ws = await gateway(0, ["--read-ahead", file("rules.json"), "--cookie-authority"], "cookie.jsonl");
  const context = await browser.newContext(), page = await context.newPage();
  await context.addCookies([{ name: "sid", value: "first", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${pageUrl}/?ws=${encodeURIComponent(ws)}#/${id(2)}/${id(6)}`);
  await page.waitForSelector("body[data-started]", { state: "attached", timeout: 10_000 });
  await page.waitForTimeout(200);
  const jar = (await context.cookies() as { name: string; value: string }[]).find((c) => c.name === "sid")?.value;
  check("a cookie renewed by an early answer reaches the browser", crossed("cookie.jsonl").join() === "/api/settings" && jar === "renewed", jar + " " + crossed("cookie.jsonl").join());
}

let refused = "";
try { execFileSync(process.execPath, [CLI, "gateway", "--backend", backendUrl, "--port", "0", "--record", file("x.jsonl"), "--read-ahead", file("rules.json")], { encoding: "utf8", stdio: "pipe", timeout: 10_000 }); } catch (e) { refused = String((e as { stderr: string }).stderr); }
check("recording and reading ahead at once is refused", refused.includes("--record"), refused.trim());

await browser.close();
console.log(ok() ? "\nPASS — learned read-ahead, live: three recorded page loads taught the gateway an app's chains, and a new page got them in one round trip, never out of date" : "\nFAIL");
process.exit(ok() ? 0 : 1);

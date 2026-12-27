// Probe: learned read-ahead wired into a real gateway, page and backend, in one process and
// without a browser. Writes that exec never sees must drop what was read ahead: one the page
// makes past its session, and one a run makes at the gateway through a client of its own.
//
// Run:  node test/probes/read-ahead-wiring.mts
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync, rmSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restResources } from "tierless/adapt";
import { attachTierless } from "tierless/server";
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
const { bindActions } = await import("tierless/browser");

const PROGRAMS = { save: () => { notes.push("n"); return { op: "return", value: "ok" }; } };
/** Point the page at a gateway of its own: a new connection. */
const connect = async () => {
  const server = createServer();
  attachTierless(server, { bundle: { PROGRAMS, __unwind: () => false } as never, readAhead: { data: {}, after: { "get /api/me": ["/api/notes"] }, waits: {} }, session: () => ({ exec: restResources(origin, { envelopeErrors: true }) }) });
  return autoSession({ url: `ws://127.0.0.1:${await listen(server)}/__tierless`, storageKey: null, forceBrowser: ["**/api/direct"] }).exec;
};
let exec = await connect();
const ask = async (name: string, path: string): Promise<{ notes: number }> => { const { body } = await exec({ op: "resource", tier: "server", name: "api." + name, args: [path, undefined, { headers: {} }] }) as { body: { text?: string; notes: number } }; return body.text ? JSON.parse(body.text) as { notes: number } : body; };
/** Is the list, asked for after this, from before it? */
const outOfDate = async (between: () => Promise<unknown>): Promise<boolean> => { await ask("get", "/api/me"); await wait(30); await between(); return (await ask("get", "/api/notes")).notes !== notes.length; };
const unseen = (): Promise<boolean> => outOfDate(async () => { notes.push("n"); });
check("(a write nobody can see does go unnoticed)", await unseen());
exec = await connect();
check("(on a second connection, too: its own messages are no news)", await unseen());
check("a write past the session is noticed", !await outOfDate(() => ask("post", "/api/direct")));
check("so is a run at the gateway that may have written", !await outOfDate(() => (bindActions({ PROGRAMS, __unwind: () => false } as never) as { save(): Promise<unknown> }).save()));

// ---- the gateway command ----------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "tierless-wiring-")), file = join(dir, "rules.json");
/** Start it, and wait for `until` in what it says, or its end. */
const gateway = async (...args: string[]) => {
  const p = spawn(process.execPath, ["packages/tierless/bin/tierless.mjs", "gateway", "--backend", origin, "--port", "0", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "", code: number | null | undefined;
  p.stdout.on("data", (d) => { said += d; }); p.stderr.on("data", (d) => { said += d; }); p.on("exit", (c) => { code = c; });
  const until = async (re: RegExp): Promise<RegExpMatchArray | null> => { for (let i = 0; i < 500 && code === undefined && !re.test(said); i++) await wait(10); return re.exec(said); };
  return { until, stop: () => { p.kill(); }, said: () => said, code: () => code };
};
for (const [what, text] of [["is empty", ""], ["is another file", '{"name":"app"}'], ["has a read that is no list", '{"data":{},"after":{"get /a":"/b"},"waits":{}}']] as const) {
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
  writeFileSync(file, '{"data":{},"after":{},"waits":{}}');
  for (const [flag, says] of [["--read-ahead", "reading ahead by"], ["--record", "recording to"]] as const) {
    const gw = await gateway(flag, file); await gw.until(/-> .*\n/); gw.stop();
    check(`the start says so with ${flag}`, gw.said().includes(`(${says} ${file})`), gw.said());
  }
  const learned = spawnSync(process.execPath, ["packages/tierless/bin/tierless.mjs", "learn", file, join(dir, "none.json")], { encoding: "utf8" });
  check("a record without a request teaches nothing, and says so", learned.status !== 0 && learned.stderr.includes(`${file} holds no requests`) && !existsSync(join(dir, "none.json")), learned);
}
rmSync(dir, { recursive: true, force: true });

const { pass, fail } = counts();
if (fail) { console.log(`\nFAIL (${pass} passed, ${fail} failed)`); process.exit(1); }
console.log(`\nOK — learned read-ahead, wired in: a write the gateway can't see drops what was read ahead, a wrong rules file ends the start, and closed sessions are let go (${pass} checks)`);
process.exit(0);

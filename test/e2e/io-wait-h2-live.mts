// LIVE proof of the I/O wait recorders over HTTP/2: a real Chromium loads a page over TLS +
// HTTP/2 through the shaping relay (ports/latency-proxy.mts, terminating TLS) and the h2
// front (ports/h2-front.mts), and its session socket rides the SAME connection as an
// Extended CONNECT stream, bridged to a plain-ws gateway. The relay times crossings with
// h2WsIoTap (tierless/playwright), which reads the cleartext h2 frames:
//
//   the page and the socket share one connection (one TLS accept, one CONNECT stream)
//   the socket's opening is one round trip, CONNECT to the gateway's hello
//   a 200 ms crossing reads 200 ms + one round trip
//   a busy main thread does not stretch a crossing
//   permessage-deflate passes the bridge, and compressed replies decode in sequence
//   HTTP fetches on the same connection are timed as before, and never read as crossings
//   a request still unanswered when the page closes its socket counts until the close
//   the browser TRUSTS the relay's certificate, so its HTTP cache works (a 304 on reload)
//   the page server sees the browser's scheme and host; gateway HTTP paths reach the gateway
//   an HTTP/1.1 client is served through the same TLS port
//   a request larger than the h2 flow-control window is timed from its first byte
// The relay runs the measured runs' line: 20 Mbit/s, 40 ms one way, the TCP sender.
//
// Run:  node test/e2e/io-wait-h2-live.mts        (needs Playwright Chromium and openssl)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { TLSSocket } from "node:tls";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachTierless, WS_PATH } from "tierless/server";
import { restResources } from "tierless/adapt";
import { installIoWait, unionMs, h2WsIoTap } from "tierless/playwright";
import { delayProxy, makeLink, relayCert } from "../../ports/latency-proxy.mts";
import { h2Front } from "../../ports/h2-front.mts";
import { makeCheck } from "../lib/check.mts";
import { launch } from "../lib/pw.mts";

const { check, ok } = makeCheck();
const ONE_WAY = 40;

const dir = mkdtempSync(path.join(tmpdir(), "tierless-io-h2-"));
const IO = path.join(dir, "io.txt");
process.env.TIERLESS_IO_FILE = IO;
const { key, cert, trustFlag } = relayCert(dir);

const BIG = JSON.stringify({ rows: Array.from({ length: 4000 }, (_, i) => ({ id: "org.keycloak.provider." + i, help: "descriptive help text " + (i % 29) })) });
const slow = (req: IncomingMessage, res: ServerResponse): boolean => {
  const u = new URL(req.url ?? "/", "http://x");
  if (u.pathname === "/big") { res.setHeader("content-type", "application/json"); res.end(BIG); return true; }
  if (u.pathname === "/sink") { req.resume(); req.on("end", () => { res.setHeader("content-type", "application/json"); res.end("{\"ok\":true}"); }); return true; }
  if (u.pathname !== "/slow") return false;
  setTimeout(() => { res.setHeader("content-type", "application/json"); res.end("{\"ok\":true}"); }, Number(u.searchParams.get("ms")));
  return true;
};
const listen = async (s: { listen(port: number, host: string): unknown; address(): unknown }): Promise<number> => {
  s.listen(0, "127.0.0.1");
  await once(s as never, "listening");
  return (s.address() as { port: number }).port;
};
const backend = createServer((req, res) => { if (!slow(req, res)) { res.statusCode = 404; res.end(); } });
const backendUrl = "http://127.0.0.1:" + await listen(backend);
const gwHttp = createServer((_req, res) => { res.end("gw"); });
attachTierless(gwHttp, {
  bundle: { PROGRAMS: {}, __unwind: () => false } as never,
  session: () => ({ exec: restResources(backendUrl, { envelopeErrors: true }) }),
});
const gwPort = await listen(gwHttp);

const PKG = fileURLToPath(new URL("../../packages/tierless/src/", import.meta.url));
const html = `<!doctype html><html><body><script src="/cached.js"></script><script type="module">
  import { configureTierless, sessionExec } from "/pkg/browser.mjs";
  configureTierless({ url: "wss://" + location.host + "${WS_PATH}" });
  const exec = sessionExec();
  window.cross = (ms) => exec({ op: "resource", tier: "server", name: "api.get", args: ["/slow?ms=" + ms] }).then((e) => e && e.status);
  window.crossPath = (p) => exec({ op: "resource", tier: "server", name: "api.get", args: [p] });
  // a request of n random characters (deflate leaves about 3/4 of them), and how long the page waited for it
  window.crossPost = async (n) => {
    const a = new Uint8Array(n);
    for (let o = 0; o < n; o += 65536) crypto.getRandomValues(a.subarray(o, o + 65536));
    const body = Array.from(a, (b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[b & 63]).join("");
    const t = performance.now();
    await exec({ op: "resource", tier: "server", name: "api.post", args: ["/sink", body] });
    return performance.now() - t;
  };
  window.f = (url) => fetch(url).then((r) => r.json());
  window.busy = (ms) => { const t = performance.now(); while (performance.now() - t < ms); };
</script></body></html>`;
let revalidated = 0;
const pages = createServer((req, res) => {
  if (slow(req, res)) return;
  const p = (req.url ?? "").split("?")[0];
  if (p === "/fwd") { res.end(req.headers["x-forwarded-proto"] + " " + req.headers["x-forwarded-host"]); return; }
  if (p === "/cached.js") {                                     // revalidated on every use, as Keycloak's dev-mode assets are
    res.setHeader("etag", "\"v1\""); res.setHeader("cache-control", "no-cache"); res.setHeader("content-type", "text/javascript");
    if (req.headers["if-none-match"] === "\"v1\"") { revalidated++; res.statusCode = 304; res.end(); } else res.end("window.cached = 1;");
    return;
  }
  if (p.startsWith("/pkg/") && !p.includes("..")) {
    try { res.setHeader("content-type", "text/javascript"); res.end(readFileSync(PKG + p.slice(5))); }
    catch { res.statusCode = 404; res.end(); }
  } else { res.setHeader("content-type", "text/html"); res.end(html); }
});
const pagePort = await listen(pages);

const front = h2Front({ listen: 0, listenH1: 0, page: pagePort, gateway: gwPort });
await Promise.all([once(front.server, "listening"), once(front.h1, "listening")]);
const port = (s: { address(): unknown }): number => (s.address() as { port: number }).port;
const relay = delayProxy(0, (cli) => ((cli as TLSSocket).alpnProtocol === "h2" ? port(front.server) : port(front.h1)), ONE_WAY, undefined, makeLink(20e6),
  (up) => h2WsIoTap((id) => front.isWs(up.localPort!, id)), { key, cert, ALPNProtocols: ["h2", "http/1.1"] });
await once(relay, "listening");
let accepts = 0;
relay.on("secureConnection", () => { accepts++; });
const origin = "https://localhost:" + port(relay);

const lines = (): string[] => readFileSync(IO, "utf8").trim().split("\n").filter(Boolean);
const intervals = (): Array<[number, number]> => lines().map((l) => l.split(" ").map(Number) as [number, number]);
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 150));
const measure = async (script: string): Promise<number> => {
  await settle();
  const t0 = Date.now();
  await page.evaluate(script);
  const t1 = Date.now();
  await settle();
  return unionMs(intervals(), t0, t1);
};
const near = (got: number, want: number): boolean => got >= want - 5 && got <= want + 60;
const RTT = 2 * ONE_WAY;

const browser = await launch([trustFlag]);
const context = await browser.newContext({ ignoreHTTPSErrors: true });   // as the measured runs set it, for page.request (pw-wrapper.mts)
installIoWait(context);
const page = await context.newPage();
await page.goto(origin + "/");
check("the page came over HTTP/2", await page.evaluate("performance.getEntriesByType('navigation')[0].nextHopProtocol") === "h2");

await page.evaluate("window.cross(0)");
await settle();
const open = lines().filter((l) => / open socket$/.test(l)).map((l) => { const [s, e] = l.split(" ").map(Number); return e - s; });
check("the socket rode the page's connection: one TLS accept, one CONNECT stream", accepts === 1 && front.counts.sockets === 1, `accepts ${accepts}, sockets ${front.counts.sockets}`);
check("its opening is one round trip, CONNECT to the gateway's hello", open.length === 1 && open[0] >= RTT - 2 && open[0] <= RTT + 40, JSON.stringify(open));
check("permessage-deflate passed the bridge", front.counts.deflated === 1, front.counts.deflated);

const crossing = await measure("cross(200)");
check("a 200 ms session crossing reads 200 ms + one round trip", near(crossing, 200 + RTT), crossing + " ms");
const busyCross = await measure("(async () => { const p = cross(100); await new Promise(r => setTimeout(r, 20)); busy(300); await p; })()");
check("a crossing during 300 ms of page CPU reads 100 ms + one round trip: network completion, not main-thread dispatch", near(busyCross, 100 + RTT), busyCross + " ms");
const seq = await measure("(async () => { await f('/slow?ms=150'); await f('/slow?ms=150'); })()");
check("two sequential 150 ms fetches on the same connection read 300 ms + two round trips", near(seq, 300 + 2 * RTT), seq + " ms");

const crossesBefore = lines().filter((l) => / cross /.test(l)).length;
await measure("(async () => { for (let k = 0; k < 3; k++) await f('/big?n=' + k); })()");
check("HTTP responses on the same connection are never read as crossings", lines().filter((l) => / cross /.test(l)).length === crossesBefore);
const before = lines().length;
await measure("(async () => { for (let k = 0; k < 5; k++) await crossPath('/big'); })()");
const bigs = lines().slice(before).filter((l) => l.includes("cross exec:api.get(/big)"));
check("five large compressed replies in a row each pair with their request (context takeover decodes)", bigs.length === 5, bigs.length + " recorded");

{
  // 200,000 random characters are about 150 KB on the wire: more than the front's 65,535-byte
  // stream window, so the browser sends them over several round trips. The wait starts at
  // the first byte; timed from the last, this crossing read one round trip.
  await settle();
  const t0 = Date.now();
  const waited = await page.evaluate("crossPost(200000)") as number;
  await settle();
  const recorded = unionMs(intervals(), t0, Date.now());
  check("a request larger than the flow-control window is timed from its first byte (its upload counts)", waited > 3 * RTT && recorded >= waited - 15 && recorded <= waited + 5, `page waited ${Math.round(waited)} ms, recorded ${recorded} ms`);
}

{
  const p2 = await context.newPage();
  await p2.goto(origin + "/");
  await p2.evaluate("window.cross(0)");                          // a second socket, on the same connection
  const t0 = Date.now();
  void p2.evaluate("window.cross(60000)").catch(() => {});       // a reply that never comes
  await new Promise((r) => setTimeout(r, 300));
  await p2.close();
  await settle();
  const un = lines().filter((l) => l.includes(":unanswered")).map((l) => { const [s, e] = l.split(" ").map(Number); return [s - t0, e - s]; });
  check("a second page's socket rides the same connection", accepts === 1 && front.counts.sockets === 2, `accepts ${accepts}, sockets ${front.counts.sockets}`);
  // --ignore-certificate-errors loads the page too, but Chromium then stores nothing in its
  // HTTP cache: the second page would download the script again, with no validator
  check("the certificate is trusted, so the HTTP cache works: the second page revalidated its script (304)", revalidated === 1, revalidated + " conditional request(s)");
  check("a request still unanswered when the page closes its stream counts until the close (~300 ms)", un.length === 1 && un[0][1] >= 280 && un[0][1] <= 400, JSON.stringify(un));
}

{
  // the front stands in for a TLS-terminating reverse proxy: the page server learns the
  // browser's scheme and host (Keycloak builds its redirects from them), and the gateway's
  // own HTTP paths (the reseal fetch) reach the gateway, as its sockets do
  const fwd = await page.evaluate("fetch('/fwd').then((r) => r.text())");
  check("the page server sees the browser's scheme and host", fwd === "https " + new URL(origin).host, fwd);
  const gw = await page.evaluate(`fetch('${WS_PATH}/reseal').then((r) => r.text())`);
  check("an HTTP request under the session path reaches the gateway", gw === "gw", gw);
  // Playwright's node-side client (page.request) negotiates HTTP/1.1: the relay routes it by ALPN
  const h1 = await new Promise<string>((resolve) => {
    https.get(origin + "/fwd", { rejectUnauthorized: false }, (res) => { let b = ""; res.on("data", (c) => { b += String(c); }); res.on("end", () => resolve(b)); }).on("error", (e) => resolve("error: " + e.message));
  });
  check("an HTTP/1.1 client is served through the same TLS port", h1 === "https " + new URL(origin).host && front.counts.h1 === 1, `${h1}; h1 ${front.counts.h1}`);
  const { failed, rejected, refused } = front.counts;
  check("the front saw nothing fail: no broken upstream, no socket rejected or off HTTP/2", failed + rejected + refused === 0, JSON.stringify(front.counts));
}

await browser.close();
for (const s of [backend, gwHttp, pages, front.server, front.h1, relay]) s.close();
console.log(`\n${ok() ? "PASS" : "FAIL"} — I/O wait over HTTP/2: the socket rides the page's connection and its crossings are timed from the h2 frames`);
process.exit(ok() ? 0 : 1);

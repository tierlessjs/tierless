// LIVE: where the two kinds of I/O interval are stamped, and how far apart that puts them.
// An HTTP call runs from the browser's request start to the browser's response end
// (installIoWait). A session crossing is stamped by the relay: request bytes in, reply
// bytes written (wsIoTap, h2WsIoTap). For the SAME exchange the browser's interval is the
// longer one, by its own send and receive path. This measures that gap on the measured
// runs' line (20 Mbit/s, 40 ms one way) over both transports: a real Chromium makes 30
// lone fetches through the relay, and each is timed both ways. A stock arm has only HTTP
// intervals and a ported arm mostly crossings, so the gap is what `ports/report-io.mts
// --cross-end=<ms>` adds to every crossing for a like-for-like reading against stock.
//
// Run:  node test/e2e/io-stamp-live.mts        (needs Playwright Chromium and openssl)
import { createServer } from "node:http";
import type { TLSSocket } from "node:tls";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installIoWait } from "tierless/playwright";
import { delayProxy, makeLink, relayCert } from "../../ports/latency-proxy.mts";
import { h2Front } from "../../ports/h2-front.mts";
import { makeCheck } from "../lib/check.mts";
import { launch } from "../lib/pw.mts";

const { check, ok } = makeCheck();
const dir = mkdtempSync(path.join(tmpdir(), "tierless-io-stamp-"));
const IO = path.join(dir, "io.txt");
process.env.TIERLESS_IO_FILE = IO;
const port = (s: { address(): unknown }): number => (s.address() as { port: number }).port;
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

const backend = createServer((req, res) => {
  if (req.url!.startsWith("/call")) setTimeout(() => { res.setHeader("content-type", "application/json"); res.end("{\"ok\":true}"); }, 20);
  else { res.setHeader("content-type", "text/html"); res.end("<!doctype html><script>window.f = (u) => fetch(u).then((r) => r.json())</script>"); }
});
backend.listen(0, "127.0.0.1");
await once(backend, "listening");

for (const h2 of [false, true]) {
  const wire: Array<[dir: "up" | "down", at: number]> = [];     // when each chunk reached the relay (up) or left it (down)
  const tap = () => ({ up: (_c: Buffer, at: number) => { wire.push(["up", at]); }, down: (_c: Buffer, at: number) => { wire.push(["down", at]); }, close: () => {} });
  const front = h2 ? h2Front({ listen: 0, listenH1: 0, page: port(backend) }) : null;
  if (front) await Promise.all([once(front.server, "listening"), once(front.h1, "listening")]);
  const { key, cert, trustFlag } = relayCert(dir);
  const relay = front
    ? delayProxy(0, (cli) => ((cli as TLSSocket).alpnProtocol === "h2" ? port(front.server) : port(front.h1)), 40, undefined, makeLink(20e6), tap, { key, cert, ALPNProtocols: ["h2", "http/1.1"] })
    : delayProxy(0, port(backend), 40, undefined, makeLink(20e6), tap);
  await once(relay, "listening");

  const browser = await launch(h2 ? [trustFlag] : []);
  const context = await browser.newContext();
  installIoWait(context);
  const page = await context.newPage();
  await page.goto(`${h2 ? "https" : "http"}://localhost:${port(relay)}/`);
  const starts: number[] = [], ends: number[] = [];
  for (let k = 0; k < 30; k++) {
    await new Promise((r) => setTimeout(r, 120));               // alone on the line
    const from = wire.length;
    await page.evaluate(`f('/call?k=${k}')`);
    await new Promise((r) => setTimeout(r, 30));
    const [s, e] = readFileSync(IO, "utf8").trim().split("\n").at(-1)!.split(" ").map(Number);
    const seen = wire.slice(from);
    starts.push(seen.find(([d]) => d === "up")![1] - s);
    ends.push(e - seen.filter(([d, at]) => d === "down" && at <= e + 10).at(-1)![1]);
  }
  await browser.close();
  relay.close(); front?.server.close(); front?.h1.close();
  const gap = mean(starts) + mean(ends);
  check(`${h2 ? "HTTP/2" : "HTTP/1.1"}: the browser's interval is the longer one, by under 5 ms`, gap > 0 && gap < 5,
    `${gap.toFixed(1)} ms: the relay has the request ${mean(starts).toFixed(1)} ms after the browser's start and writes the response ${mean(ends).toFixed(1)} ms before the browser's end`);
}

backend.close();
console.log(`\n${ok() ? "PASS" : "FAIL"} — I/O stamps: the browser times an exchange a few ms longer than the relay does, over both transports`);
process.exit(ok() ? 0 : 1);

// ports/h2-front.mts against upstreams that misbehave, no browser: a response the page
// server cuts off must reach the client as a broken response (a TCP relay would pass the
// close on), a socket the gateway does not accept must be answered, and the counters must
// say what happened, since the measured runs refuse rows from a front that saw any of it.
//
// Run:  node test/probes/h2-front.mts
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import { once } from "node:events";
import { WS_PATH } from "tierless/server";
import { h2Front } from "../../ports/h2-front.mts";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const port = (s: { address(): unknown }): number => (s.address() as { port: number }).port;

const page = http.createServer((req, res) => {
  const cut = (how: "end" | "reset", chunked: boolean): void => {
    if (!chunked) res.setHeader("content-length", "5000");
    res.write("x".repeat(1000), () => (how === "end" ? res.socket!.end() : res.socket!.resetAndDestroy()));
  };
  if (req.url === "/ok") res.end("fine");
  else if (req.url === "/fin-mid") cut("end", false);
  else if (req.url === "/fin-mid-chunked") cut("end", true);
  else if (req.url === "/rst-mid-chunked") cut("reset", true);
  else req.socket.destroy();                                   // "/no-answer"
});
// a gateway that accepts, forbids, or hangs up, by the request's x-case header
const gateway = net.createServer((sock) => {
  sock.once("data", (c) => {
    const kind = /x-case: (\w+)/.exec(String(c))?.[1];
    if (kind === "accept") { sock.write("HTTP/1.1 101 Switching Protocols\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n"); sock.pipe(sock); }
    else if (kind === "forbid") sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    else sock.destroy();
  });
});
for (const s of [page, gateway]) { s.listen(0, "127.0.0.1"); await once(s, "listening"); }
const front = h2Front({ listen: 0, listenH1: 0, page: port(page), gateway: port(gateway) });
await Promise.all([once(front.server, "listening"), once(front.h1, "listening")]);

const client = http2.connect("http://127.0.0.1:" + port(front.server));
await once(client, "remoteSettings");
// how a request ends: its status, the body bytes received, and whether the stream ended
// cleanly, with an error, or not at all within 2 s
const ask = (headers: http2.OutgoingHttpHeaders, send?: string): Promise<{ status: number; bytes: number; end: string }> => new Promise((resolve) => {
  const s = client.request(headers, { endStream: !send });
  let status = 0, bytes = 0, end = "";
  const done = (how: string): void => { if (!end) { end = how; resolve({ status, bytes, end }); } };
  s.on("response", (h) => { status = Number(h[":status"]); if (send) s.write(send); });
  s.on("data", (c: Buffer) => { bytes += c.length; if (send && bytes >= send.length) s.close(); });
  s.on("end", () => done("clean"));
  s.on("error", () => done("error"));
  s.on("close", () => done("closed"));
  setTimeout(() => done("STILL OPEN"), 2000);
});
const get = (path: string) => ask({ ":path": path });
const connect = (kind: string, send?: string, origin = "http://x") => ask({ ":method": "CONNECT", ":protocol": "websocket", ":path": WS_PATH, ":scheme": "http", ":authority": "x", origin, "x-case": kind }, send);

const ok = await get("/ok");
check("a whole response passes", ok.status === 200 && ok.bytes === 4 && ok.end === "clean", ok);
for (const p of ["/fin-mid", "/fin-mid-chunked", "/rst-mid-chunked"]) {
  const r = await get(p);
  check(`${p}: a body the page server cut off ends in a stream error, not a clean end and not a hang`, r.status === 200 && r.end === "error", r);
}
const none = await get("/no-answer");
check("a page server that hangs up before answering reads 502", none.status === 502 && none.end === "clean", none);
check("each of the four counts as failed", front.counts.failed === 4 && front.counts.requests === 5, front.counts);

const accepted = await connect("accept", "ping");
check("a socket the gateway accepts is bridged both ways", accepted.status === 200 && accepted.bytes === 4, accepted);
const forbidden = await connect("forbid");
check("a socket the gateway forbids gets its status", forbidden.status === 403 && forbidden.end === "clean", forbidden);
const dropped = await connect("drop");
check("a socket the gateway hangs up on gets 502", dropped.status === 502 && dropped.end === "clean", dropped);
const foreign = await connect("forbid", undefined, "http://elsewhere");
check("sockets counts the accepted, rejected the others, foreign the one another origin's page opened", foreign.status === 403 &&
  front.counts.sockets === 1 && front.counts.deflated === 1 && front.counts.rejected === 2 && front.counts.foreign === 1, front.counts);

// the HTTP/1.1 listener
const h1 = (path: string, headers: http.OutgoingHttpHeaders = {}): Promise<string> => new Promise((resolve) => {
  const r = http.get({ host: "127.0.0.1", port: port(front.h1), path, headers }, (res) => {
    res.resume();
    res.on("end", () => resolve(res.complete ? "clean " + res.statusCode : "cut"));
    res.on("error", () => resolve("cut"));
  });
  r.on("error", () => resolve("refused"));
});
check("HTTP/1.1: a whole response passes, a cut one is cut", await h1("/ok") === "clean 200" && await h1("/fin-mid") === "cut" && front.counts.failed === 5, front.counts);
const upgrade = (origin: string) => h1(WS_PATH, { connection: "Upgrade", upgrade: "websocket", host: "x", origin });
check("HTTP/1.1: a WebSocket upgrade is refused and counted, by whose page opened it",
  await upgrade("https://x") === "refused" && await upgrade("http://elsewhere") === "refused" && front.counts.refused === 1 && front.counts.foreign === 2, front.counts);

client.close();
for (const s of [page, gateway, front.server, front.h1]) s.close();
const { pass, fail } = counts();
console.log(fail === 0 ? `OK — the h2 front passes upstream failures on and counts them (${pass} checks)` : `FAIL (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);

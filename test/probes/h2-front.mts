// ports/h2-front.mts against upstreams that misbehave, no browser: a response the page
// server cuts off must reach the client as a broken response (a TCP relay would pass the
// close on), a socket the gateway does not accept must be answered, and the counters must
// say what happened, since the measured runs refuse rows from a front that saw any of it.
// With `gzip` it must compress what the page server sent uncompressed, and only that.
//
// Run:  node test/probes/h2-front.mts
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import { once } from "node:events";
import { gunzipSync } from "node:zlib";
import { WS_PATH } from "tierless/server";
import { gzipProxy } from "../../ports/gzip-proxy.mts";
import { h2Front } from "../../ports/h2-front.mts";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const port = (s: { address(): unknown }): number => (s.address() as { port: number }).port;

const JSON_BODY = JSON.stringify(Array.from({ length: 500 }, (_, id) => ({ id, name: "role-" + id })));
const page = http.createServer((req, res) => {
  const cut = (how: "end" | "reset", chunked: boolean): void => {
    if (!chunked) res.setHeader("content-length", "5000");
    res.write("x".repeat(1000), () => (how === "end" ? res.socket!.end() : res.socket!.resetAndDestroy()));
  };
  if (req.url === "/ok") res.end("fine");
  else if (req.url === "/fin-mid") cut("end", false);
  else if (req.url === "/fin-mid-chunked") cut("end", true);
  else if (req.url === "/rst-mid-chunked") cut("reset", true);
  else if (req.url === "/json" || req.url === "/json-cut" || req.url === "/encoded" || req.url === "/png") {
    res.setHeader("content-type", req.url === "/png" ? "image/png" : "application/json");
    if (req.url === "/encoded") res.setHeader("content-encoding", "br");
    if (req.url === "/json-cut") cut("reset", true);
    else { res.setHeader("content-length", JSON_BODY.length); res.end(JSON_BODY); }
  }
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

// a front that compresses
const zipFront = h2Front({ listen: 0, listenH1: 0, page: port(page), gzip: true });
await Promise.all([once(zipFront.server, "listening"), once(zipFront.h1, "listening")]);
const zipClient = http2.connect("http://127.0.0.1:" + port(zipFront.server));
const fetchVia = (c: http2.ClientHttp2Session, path: string, headers: http2.OutgoingHttpHeaders = { "accept-encoding": "gzip, br" }): Promise<{ status: number; encoding: unknown; length: unknown; body: Buffer; end: string }> => new Promise((resolve) => {
  const s = c.request({ ":path": path, ...headers });
  let h: http2.IncomingHttpHeaders = {}, end = "";
  const parts: Buffer[] = [];
  const done = (how: string): void => { if (!end) { end = how; resolve({ status: Number(h[":status"]), encoding: h["content-encoding"], length: h["content-length"], body: Buffer.concat(parts), end }); } };
  s.on("response", (got) => { h = got; });
  s.on("data", (d: Buffer) => { parts.push(d); });
  s.on("end", () => done("clean"));
  s.on("error", () => done("error"));
  setTimeout(() => done("STILL OPEN"), 2000);
});
const short = (r: Awaited<ReturnType<typeof fetchVia>>) => ({ ...r, body: r.body.length });
const zipped = await fetchVia(zipClient, "/json");
check("gzip: JSON arrives compressed, whole and without the old length", zipped.encoding === "gzip" && zipped.length === undefined && zipped.end === "clean" &&
  zipped.body.length < JSON_BODY.length / 4 && gunzipSync(zipped.body).toString() === JSON_BODY, short(zipped));
const asIs = [await fetchVia(zipClient, "/json", {}), await fetchVia(zipClient, "/encoded"), await fetchVia(zipClient, "/png"), await fetchVia(client, "/json")];
check("gzip: a client that does not offer it, an encoded body, an image and a front without it pass unchanged",
  asIs.every((r) => r.encoding !== "gzip" && r.length === String(JSON_BODY.length) && r.body.toString() === JSON_BODY), asIs.map(short));
const headOnly = await fetchVia(zipClient, "/json", { ":method": "HEAD", "accept-encoding": "gzip" });
check("gzip: a HEAD answer keeps its headers and has no body", headOnly.status === 200 && headOnly.encoding === undefined && headOnly.body.length === 0 && headOnly.end === "clean", short(headOnly));
const cutZip = await fetchVia(zipClient, "/json-cut");
check("gzip: a body the page server cut off ends in a stream error", cutZip.status === 200 && cutZip.end === "error", short(cutZip));
const h1Json = (at: number): Promise<{ encoding: unknown; body: string }> => new Promise((resolve) => http.get({ host: "127.0.0.1", port: at, path: "/json", headers: { "accept-encoding": "gzip" } }, (res) => {
  const parts: Buffer[] = [];
  res.on("data", (d: Buffer) => parts.push(d)).on("end", () => resolve({ encoding: res.headers["content-encoding"], body: gunzipSync(Buffer.concat(parts)).toString() }));
}));
const h1Zip = await h1Json(port(zipFront.h1));
check("gzip: the HTTP/1.1 listener compresses too, and the count is what was compressed",
  h1Zip.encoding === "gzip" && h1Zip.body === JSON_BODY && zipFront.counts.gzipped === 3 && zipFront.counts.failed === 1 && front.counts.gzipped === 0, zipFront.counts);

const plainProxy = gzipProxy(0, port(page));
await once(plainProxy, "listening");
const viaProxy = await h1Json(port(plainProxy));
check("the HTTP/1.1 compressing proxy (gzip-proxy.mts) does the same", viaProxy.encoding === "gzip" && viaProxy.body === JSON_BODY, viaProxy.encoding);

client.close(); zipClient.close();
for (const s of [page, gateway, front.server, front.h1, zipFront.server, zipFront.h1, plainProxy]) s.close();
const { pass, fail } = counts();
console.log(fail === 0 ? `OK — the h2 front passes upstream failures on and counts them (${pass} checks)` : `FAIL (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);

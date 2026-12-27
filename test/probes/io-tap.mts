// The two crossing timers on crafted bytes, no browser: wsIoTap reads a session socket on
// its own TCP connection (HTTP/1.1 upgrade), h2WsIoTap one on an HTTP/2 stream (RFC 8441).
// The same exchange must record the same lines through both, however the bytes are framed
// and cut, and each end of an interval must come from the right byte.
//
// Run:  node test/probes/io-tap.mts
import zlib from "node:zlib";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { encodeMessage } from "tierless/transport";
import { encodeArgs } from "tierless/wire";
import { h2WsIoTap, wsIoTap, type IoTap } from "tierless/playwright";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const dir = mkdtempSync(`${tmpdir()}/io-tap-`);
let seed = 12345;
const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const ri = (a: number, b: number): number => a + Math.floor(rnd() * (b - a + 1));
const bytes = (n: number): Buffer => Buffer.from(Array.from({ length: n }, () => ri(0, 255)));

// RFC 6455 frame; a browser's frames are masked
function wsFrame(op: number, fin: boolean, rsv1: boolean, payload: Buffer, mask: boolean): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0, n]) : n < 65536 ? Buffer.from([0, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0, 127]), Buffer.alloc(8)]);
  if (n >= 65536) head.writeBigUInt64BE(BigInt(n), 2);
  head[0] = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | op;
  if (!mask) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const key = bytes(4), p = Buffer.from(payload);
  for (let i = 0; i < p.length; i++) p[i] ^= key[i & 3];
  return Buffer.concat([head, key, p]);
}
// one direction's permessage-deflate with context takeover
function compressor(): (m: Buffer) => Buffer {
  let hist = Buffer.alloc(0);
  return (m) => {
    const out = zlib.deflateRawSync(m, { finishFlush: zlib.constants.Z_SYNC_FLUSH, ...(hist.length ? { dictionary: hist } : {}) });
    hist = Buffer.concat([hist, m]).subarray(-32768);
    return out.subarray(0, out.length - 4);
  };
}
// a message as 1-5 frames, compressed or not, with a ping between fragments now and then
function wsMessage(msg: Buffer, mask: boolean, z: ((m: Buffer) => Buffer) | null, plain = false): Buffer {
  if (plain) return wsFrame(2, true, false, msg, mask);
  const useZ = !!z && rnd() < 0.8, body = useZ ? z!(msg) : msg, frags = rnd() < 0.3 ? ri(2, 5) : 1, size = Math.max(1, Math.ceil(body.length / frags)), out: Buffer[] = [];
  for (let k = 0; k < frags; k++) {
    const last = k === frags - 1;
    out.push(wsFrame(k ? 0 : 2, last, !k && useZ, body.subarray(k * size, last ? body.length : (k + 1) * size), mask));
    if (!last && rnd() < 0.5) out.push(wsFrame(9, true, false, bytes(ri(0, 20)), mask));
  }
  return Buffer.concat(out);
}

const PREFACE = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", "latin1");
const DATA = 0, HEADERS = 1, RST = 3, END_STREAM = 0x1, END_HEADERS = 0x4, PADDED = 0x8;
function h2Frame(type: number, flags: number, id: number, payload: Buffer): Buffer {
  const h = Buffer.alloc(9);
  h.writeUIntBE(payload.length, 0, 3); h[3] = type; h[4] = flags; h.writeUInt32BE(id, 5);
  return Buffer.concat([h, payload]);
}
// frames that are not the socket's: SETTINGS, PING, WINDOW_UPDATE, another stream's DATA and HEADERS
const noise = (other: number): Buffer => [
  () => h2Frame(4, 0, 0, Buffer.from([0, 4, 0, 1, 0, 0])), () => h2Frame(6, 0, 0, bytes(8)), () => h2Frame(8, 0, 0, Buffer.from([0, 0, 0x40, 0])),
  () => h2Frame(DATA, 0, other, bytes(ri(0, 40000))), () => h2Frame(HEADERS, END_HEADERS | END_STREAM, other + 2 * ri(1, 50), bytes(ri(1, 30))),
][ri(0, 4)]();
// socket bytes as DATA frames of 1 to 70,000 bytes, some padded, some empty, noise between
function dataFrames(id: number, b: Buffer, other: number, max = 0): Buffer {
  const out: Buffer[] = [];
  for (let off = 0; off < b.length;) {
    const n = Math.min(b.length - off, max || (rnd() < 0.2 ? ri(1, 9) : rnd() < 0.2 ? ri(16385, 70000) : ri(1, 16384))), body = b.subarray(off, off + n);
    off += n;
    if (max) { out.push(h2Frame(DATA, 0, id, body)); continue; }
    if (rnd() < 0.25) { const pad = ri(0, 255); out.push(h2Frame(DATA, PADDED, id, Buffer.concat([Buffer.from([pad]), body, Buffer.alloc(pad, 0xee)]))); }
    else out.push(h2Frame(DATA, 0, id, body));
    if (rnd() < 0.4) out.push(noise(other));
    if (rnd() < 0.1) out.push(h2Frame(DATA, 0, id, Buffer.alloc(0)));
  }
  return Buffer.concat(out);
}

const request = (id: number, type = "exec", pad = ""): Buffer => Buffer.from(encodeMessage({ kind: "request", id, payload: { type, pad } }, type === "exec" ? encodeArgs(["api.get", ["/r" + id + "?q=1"]]) : new Uint8Array(0)));
const reply = (id: number, body = ""): Buffer => Buffer.from(encodeMessage({ kind: "reply", id, payload: { type: "done", body } }));
const hello = Buffer.from(encodeMessage({ kind: "request", id: 1, payload: { type: "hello" } }));

let fileN = 0;
function collect(feed: () => void): string[] {
  const file = `${dir}/${fileN++}.io`;
  process.env.TIERLESS_IO_FILE = file;
  feed();
  try { return readFileSync(file, "utf8").trim().split("\n"); } catch { return []; }
}
// every cut of 1 byte, a TCP segment, or anything up to 3,000 bytes
const chunked = (b: Buffer, f: (c: Buffer) => void): void => {
  const mode = ri(0, 3);
  for (let off = 0; off < b.length;) { const n = [b.length, 1448, ri(1, 5), ri(1, 3000)][mode]; f(b.subarray(off, off + n)); off += n; }
};

type Ev = { dir: "up" | "down"; at: number; ws: Buffer };
const T0 = 1_000_000;
// the socket opened at T0 on its own connection
function overH1(deflate: boolean, feed: (tap: IoTap, wrap: (b: Buffer) => Buffer) => void): string[] {
  return collect(() => {
    const tap = wsIoTap()!;
    chunked(Buffer.from("GET /__tierless HTTP/1.1\r\nUpgrade: websocket\r\nSec-WebSocket-Key: AAAA\r\n\r\n", "latin1"), (c) => tap.up(c, T0));
    chunked(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n" + (deflate ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : "") + "\r\n", "latin1"), (c) => tap.down(c, T0 + 1));
    feed(tap, (b) => b);
  });
}
// the socket opened at T0 as stream `sid` of a connection that already carried a page
function overH2(sid: number, feed: (tap: IoTap, wrap: (b: Buffer) => Buffer) => void, max = 0): string[] {
  const other = sid + 2 * ri(1, 5);
  return collect(() => {
    let known = false;
    const tap = h2WsIoTap((id) => known && id === sid)!;
    chunked(Buffer.concat([PREFACE, h2Frame(4, 0, 0, Buffer.alloc(0)), h2Frame(HEADERS, END_HEADERS | END_STREAM, other, bytes(30))]), (c) => tap.up(c, T0 - 500));
    chunked(Buffer.concat([h2Frame(4, 0, 0, Buffer.alloc(0)), h2Frame(DATA, END_STREAM, other, bytes(50000))]), (c) => tap.down(c, T0 - 400));
    chunked(h2Frame(HEADERS, END_HEADERS, sid, bytes(40)), (c) => tap.up(c, T0));
    known = true;
    chunked(h2Frame(HEADERS, END_HEADERS, sid, bytes(10)), (c) => tap.down(c, T0 + 1));
    feed(tap, (b) => dataFrames(sid, b, other, max));
  });
}

// --- the same random exchange through both
let lines = 0, unanswered = 0;
const mismatches: string[] = [];
for (let it = 0; it < 150; it++) {
  const deflate = rnd() < 0.8, zu = deflate ? compressor() : null, zd = deflate ? compressor() : null, evs: Ev[] = [], open: number[] = [];
  let t = T0 + ri(2, 90), id = 1;
  evs.push({ dir: "down", at: t, ws: wsMessage(hello, false, zd) });
  for (let s = ri(3, 30); s > 0; s--) {
    t += ri(1, 200);
    const r = rnd();
    if (r < 0.5 || !open.length) {
      // repeated text, so later messages reference earlier ones (context takeover)
      evs.push({ dir: "up", at: t, ws: wsMessage(request(++id, rnd() < 0.15 ? "resume" : "exec", "attribute-".repeat(ri(0, rnd() < 0.2 ? 6000 : 50))), true, zu) });
      open.push(id);
    } else if (r < 0.9) evs.push({ dir: "down", at: t, ws: wsMessage(reply(open.splice(ri(0, open.length - 1), 1)[0], "attribute-".repeat(ri(0, rnd() < 0.2 ? 20000 : 100))), false, zd) });
    else if (r < 0.95) evs.push({ dir: "down", at: t, ws: wsMessage(rnd() < 0.5 ? request(900000 + s) : reply(900000 + s), false, zd) });   // server-initiated, or a reply nobody asked for
    else evs.push({ dir: rnd() < 0.5 ? "up" : "down", at: t, ws: wsFrame(9, true, false, bytes(4), false) });
  }
  const closeAt = t + ri(1, 300), endBy = ri(0, 3), sid = 2 * ri(1, 400) + 1;
  const h1 = overH1(deflate, (tap) => { for (const e of evs) chunked(e.ws, (c) => tap[e.dir](c, e.at)); tap.close(closeAt); });
  const h2 = overH2(sid, (tap, wrap) => {
    for (const e of evs) chunked(wrap(e.ws), (c) => tap[e.dir](c, e.at));
    // the stream ends by the connection closing, a client RST, a client END_STREAM, or a server RST
    if (endBy === 1) tap.up(h2Frame(RST, 0, sid, Buffer.from([0, 0, 0, 8])), closeAt);
    if (endBy === 2) tap.up(h2Frame(DATA, END_STREAM, sid, Buffer.alloc(0)), closeAt);
    if (endBy === 3) tap.down(h2Frame(RST, 0, sid, Buffer.from([0, 0, 0, 2])), closeAt);
    tap.up(wrap(wsMessage(request(77777), true, null, true)), closeAt + 5);   // nothing records after the end
    tap.close(endBy ? closeAt + 999 : closeAt);
  });
  lines += h1.length; unanswered += h1.filter((l) => l.endsWith(":unanswered")).length;
  if (h1.join("\n") !== h2.join("\n")) mismatches.push(`exchange ${it} (end ${endBy})\n h1: ${h1.join(" | ")}\n h2: ${h2.join(" | ")}`);
}
check(`150 random exchanges record the same lines through both timers (${lines} lines, ${unanswered} unanswered)`, mismatches.length === 0 && lines > 1000 && unanswered > 100, mismatches.slice(0, 2));

// --- which byte ends an interval. A link delivers 1,448-byte segments at their own times.
const segments = (b: Buffer, at: (k: number) => number, f: (c: Buffer, at: number) => void): void => { for (let o = 0, k = 0; o < b.length; o += 1448, k++) f(b.subarray(o, o + 1448), at(k)); };
const cross = (ls: string[]): string[] => ls.filter((l) => l.includes(" cross ")).map((l) => l.split(" ").slice(0, 2).join(".."));
const both = (feed: (tap: IoTap, wrap: (b: Buffer) => Buffer) => void): [string[], string[]] => [cross(overH1(false, feed)), cross(overH2(7, feed, 16384))];

// a 1 KB reply and a 30 KB server message written together: over HTTP/2 they share a 16 KB
// DATA frame. The first ten segments arrive at +100, the rest one round trip later.
const [replyH1, replyH2] = both((tap, wrap) => {
  tap.down(wrap(wsMessage(hello, false, null, true)), T0 + 50);
  tap.up(wrap(wsMessage(request(2), true, null, true)), T0 + 2000);
  segments(wrap(Buffer.concat([wsMessage(reply(2, "b".repeat(1000)), false, null, true), wsMessage(request(5000, "advise", "b".repeat(30000)), false, null, true)])), (k) => T0 + (k < 10 ? 2100 : 2180), (c, at) => tap.down(c, at));
  tap.close(T0 + 9000);
});
check("a reply ends with the segment carrying its last byte, not with the h2 frame it shares", replyH1.join() === `${T0 + 2000}..${T0 + 2100}` && replyH2.join() === replyH1.join(), [replyH1, replyH2]);

// a 200 KB request the browser can only send as flow-control windows open: 400 ms
const [reqH1, reqH2] = both((tap, wrap) => {
  tap.down(wrap(wsMessage(hello, false, null, true)), T0 + 50);
  const r = wsMessage(request(4, "exec", "p".repeat(200000)), true, null, true);
  for (let o = 0, k = 0; o < r.length; o += 50000, k++) tap.up(wrap(r.subarray(o, o + 50000)), T0 + 3000 + k * 100);
  tap.down(wrap(wsMessage(reply(4), false, null, true)), T0 + 3490);
  tap.close(T0 + 9000);
});
check("a request starts at its first byte, so a slow upload counts", reqH1.join() === `${T0 + 3000}..${T0 + 3490}` && reqH2.join() === reqH1.join(), [reqH1, reqH2]);

// a second request whose first bytes share a chunk with the end of the first
const [packedH1] = both((tap, wrap) => {
  tap.down(wrap(wsMessage(hello, false, null, true)), T0 + 50);
  const a = wsMessage(request(2), true, null, true), b = wsMessage(request(3, "exec", "p".repeat(5000)), true, null, true);
  tap.up(wrap(Buffer.concat([a, b.subarray(0, 100)])), T0 + 1000);
  tap.up(wrap(b.subarray(100)), T0 + 1300);
  tap.down(wrap(Buffer.concat([wsMessage(reply(2), false, null, true), wsMessage(reply(3), false, null, true)])), T0 + 1400);
  tap.close(T0 + 9000);
});
check("a request that began behind another in one chunk starts with that chunk", packedH1.join() === `${T0 + 1000}..${T0 + 1400},${T0 + 1000}..${T0 + 1400}`, packedH1);

// --- the opening, and what is not a socket
const opened = (ls: string[]): string => ls.filter((l) => l.includes(" open ")).join();
const openFeed = (tap: IoTap, wrap: (b: Buffer) => Buffer): void => { tap.down(wrap(wsMessage(hello, false, null, true)), T0 + 83); tap.close(T0 + 9000); };
check("the opening runs from the upgrade (HTTP/1.1) or the CONNECT HEADERS (HTTP/2) to the first server message",
  opened(overH1(false, openFeed)) === `${T0} ${T0 + 83} open socket` && opened(overH2(9, openFeed)) === `${T0} ${T0 + 83} open socket`);
const notH2 = collect(() => {
  const tap = h2WsIoTap(() => true)!;
  tap.up(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n", "latin1"), T0);
  tap.down(Buffer.concat([h2Frame(HEADERS, END_HEADERS, 1, bytes(10)), h2Frame(DATA, 0, 1, wsMessage(hello, false, null, true))]), T0 + 50);
  tap.close(T0 + 100);
});
check("a connection without the HTTP/2 preface records nothing", notH2.length === 0, notH2);
const refused = collect(() => {
  const tap = wsIoTap()!;
  tap.up(Buffer.from("GET /__tierless HTTP/1.1\r\nUpgrade: websocket\r\n\r\n", "latin1"), T0);
  tap.down(Buffer.concat([Buffer.from("HTTP/1.1 403 Forbidden\r\n\r\n", "latin1"), wsMessage(hello, false, null, true)]), T0 + 50);
  tap.close(T0 + 100);
});
check("an upgrade the server refuses records nothing", refused.length === 0, refused);

// --- an answer the gateway read ahead comes without a request; the page's reply says how long it had waited for it
const fromServer = (id: number, payload: object): Buffer => wsMessage(Buffer.from(encodeMessage({ kind: "request", id, payload })), false, null, true);
const early = (tap: IoTap, wrap: (b: Buffer) => Buffer): void => {
  tap.down(wrap(wsMessage(hello, false, null, true)), T0 + 50);
  [["/a?x=1", 40], ["/b", 0], ["/c", undefined]].forEach(([path, waited], n) => {
    tap.down(wrap(fromServer(10 + n, { type: "ahead", n, path })), T0 + 100);
    tap.down(wrap(fromServer(20 + n, { type: "early", n })), T0 + 200 + n * 100);
    tap.up(wrap(wsMessage(Buffer.from(encodeMessage({ kind: "reply", id: 20 + n, payload: { type: "ok", waited } })), true, null, true)), T0 + 200 + n * 100);
  });
  tap.close(T0 + 9000);
};
const waits = [overH1(false, early), overH2(7, early, 16384)].map((ls) => ls.filter((l) => l.includes(" cross ")).join());
check("the wait for an early answer counts, where the page waited", waits.every((l) => l === `${T0 + 160} ${T0 + 200} cross exec:api.get(/a)`), waits);

rmSync(dir, { recursive: true });
const { pass, fail } = counts();
console.log(fail === 0 ? `OK — both crossing timers record the same intervals, each end from its own byte (${pass} checks)` : `FAIL (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);

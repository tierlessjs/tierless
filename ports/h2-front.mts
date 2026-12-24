// An HTTP/2 front for one origin: the measured runs' stand-in for the TLS reverse proxy a
// deployment puts in front of its app (docs/transports.md, "ws-over-H2"). It speaks
// cleartext HTTP/2 behind a TLS-terminating relay (latency-proxy.mts with tlsOptions),
// proxies every request to the page server over HTTP/1.1, and bridges every WebSocket
// that arrives as an Extended CONNECT stream (RFC 8441) to the session gateway as a
// plain HTTP/1.1 upgrade. Both carry RFC 6455 frames, so after the handshake the bridge
// copies bytes and permessage-deflate passes through as negotiated with the gateway.
// A second listener proxies the clients that negotiated HTTP/1.1 (the relay routes by
// ALPN): Playwright's node-side client (page.request) speaks nothing else.
//
// With `gzip` it also compresses responses, as such proxies commonly do (gzip-proxy.mts).
// Session sockets are untouched: their frames are already deflated.
//
// The browser then reaches page and session over ONE TCP connection per context, as it
// does behind a real HTTP/2 deployment, so the socket's first reply no longer starts a
// cold connection. `isWs(relayPort, stream)` says which streams are sockets, for the
// relay's crossing timer (tierless/playwright h2WsIoTap): the relay's upstream port is
// this server's view of the connection.
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { isWebSocketConnect, WS_PATH } from "tierless/server";
import { gzipFor } from "./gzip-proxy.mts";

// connection-specific headers: HTTP/2 forbids them, and the upstream hop sets its own
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "host", "http2-settings"]);
type Headers = Record<string, string | string[] | number | undefined>;

export interface H2Front {
  server: http2.Http2Server;
  /** The listener for clients that negotiated HTTP/1.1. */
  h1: http.Server;
  /** Whether `stream` on the connection from relay port `relayPort` is a WebSocket. */
  isWs(relayPort: number, stream: number): boolean;
  /** Requests proxied (`h1` of them over HTTP/1.1; `failed`: the upstream broke off, so
   *  the client got a 502 or a reset; `gzipped`: compressed here), sockets the gateway accepted (`deflated`: with
   *  permessage-deflate), sockets it did not (`rejected`), and WebSocket upgrades refused
   *  on the HTTP/1.1 listener (`refused`): a browser socket that did not ride its page's
   *  HTTP/2 connection. A healthy run has no failed, rejected or refused. `foreign`: sockets
   *  turned away either way that a page of ANOTHER origin opened (a test that loads the
   *  app at the server's own address); the gateway's origin gate stops them in any mode. */
  counts: { requests: number; h1: number; failed: number; gzipped: number; sockets: number; deflated: number; rejected: number; refused: number; foreign: number };
}

export function h2Front({ listen, listenH1, page, gateway, gzip }: { listen: number; listenH1: number; page: number; gateway?: number; gzip?: boolean }): H2Front {
  const sockets = new Map<number, Set<number>>();         // relay port -> its socket streams
  const counts = { requests: 0, h1: 0, failed: 0, gzipped: 0, sockets: 0, deflated: 0, rejected: 0, refused: 0, foreign: 0 };
  const agent = new http.Agent({ keepAlive: true });
  const server = http2.createServer({ settings: { enableConnectProtocol: true } });
  server.on("session", (session) => {
    const port = session.socket.remotePort!;
    session.on("close", () => sockets.delete(port));
  });

  // one request to the page server, or to the gateway for its own HTTP paths (the reseal
  // fetch), which share the origin as its sockets do
  const upstream = (method: string, path: string, authority: string | undefined, headers: Headers, onResponse: (res: http.IncomingMessage) => void): http.ClientRequest => {
    counts.requests++;
    // the TLS relay in front makes every request https; the page server builds its
    // redirects from these, as behind any TLS-terminating proxy
    const out: Headers = { host: authority, "x-forwarded-proto": "https", "x-forwarded-host": authority };
    for (const [k, v] of Object.entries(headers)) if (!k.startsWith(":") && !HOP.has(k)) out[k] = v;
    return http.request({ host: "127.0.0.1", port: gateway && (path === WS_PATH || path.startsWith(WS_PATH + "/")) ? gateway : page, method, path, headers: out as http.OutgoingHttpHeaders, agent }, onResponse);
  };
  // the upstream's answer as the client gets it: its headers and its body
  const answer = (res: http.IncomingMessage, method: unknown, offered: unknown): { headers: Headers; body: NodeJS.ReadableStream } => {
    const headers: Headers = Object.fromEntries(Object.entries(res.headers).filter(([k]) => !HOP.has(k)));
    const gz = gzip ? gzipFor(method, offered, res.statusCode!, headers) : null;
    if (gz) counts.gzipped++;
    return { headers, body: gz ? res.pipe(gz) : res };
  };

  // An upstream that breaks off must reach the client as a broken response, as it would
  // through a TCP pipe: `fail` answers 502 before the headers and resets after them.
  const proxy = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void => {
    let over = false;                                       // the response ended, or the client left
    const fail = (): void => {
      if (over) return;
      over = true; counts.failed++;
      if (stream.headersSent) stream.destroy(new Error("upstream broke off")); else { stream.respond({ ":status": 502 }); stream.end(); }
    };
    const req = upstream(String(headers[":method"]), String(headers[":path"]), headers[":authority"], headers, (res) => {
      res.on("end", () => { over = true; });
      res.on("close", fail);                                // closed before its end: a cut body
      const { headers: back, body } = answer(res, headers[":method"], headers["accept-encoding"]);
      try { stream.respond({ ":status": res.statusCode, ...back } as http2.OutgoingHttpHeaders); } catch { fail(); res.destroy(); return; }
      body.pipe(stream);
    });
    req.on("error", fail);
    stream.on("error", () => {});
    stream.on("close", () => { if (!over) { over = true; req.destroy(); } });
    stream.pipe(req);
  };

  const h1 = http.createServer((req, res) => {
    counts.h1++;
    let over = false;
    const fail = (): void => {
      if (over) return;
      over = true; counts.failed++;
      if (res.headersSent) res.destroy(); else { res.statusCode = 502; res.end(); }
    };
    const out = upstream(req.method!, req.url!, req.headers.host, req.headers, (back) => {
      back.on("end", () => { over = true; });
      back.on("close", fail);
      const { headers, body } = answer(back, req.method, req.headers["accept-encoding"]);
      res.writeHead(back.statusCode!, headers as http.OutgoingHttpHeaders);
      body.pipe(res);
    });
    out.on("error", fail);
    res.on("close", () => { if (!over) { over = true; out.destroy(); } });
    req.pipe(out);
  });
  // a WebSocket here is a browser socket that opened its own connection (the relay in
  // front terminates TLS, so this origin is https)
  h1.on("upgrade", (req, socket) => { counts[req.headers.origin === "https://" + req.headers.host ? "refused" : "foreign"]++; socket.destroy(); });

  const bridge = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void => {
    const port = stream.session!.socket.remotePort!;
    if (!sockets.has(port)) sockets.set(port, new Set());
    sockets.get(port)!.add(stream.id!);
    let answered = false, bridged = false;
    const reject = (status: number): void => {
      if (answered || stream.destroyed) return;
      answered = true; counts[headers.origin === `${headers[":scheme"]}://${headers[":authority"]}` ? "rejected" : "foreign"]++;
      stream.respond({ ":status": status }); stream.end();
    };
    if (!gateway) { reject(404); return; }
    const sock = net.connect(gateway, "127.0.0.1");
    sock.setNoDelay(true);
    const fwd = Object.entries(headers).filter(([k]) => !k.startsWith(":") && !HOP.has(k) && k !== "sec-websocket-key" && k !== "sec-websocket-version");
    sock.write(`GET ${headers[":path"]} HTTP/1.1\r\nhost: ${headers[":authority"]}\r\nupgrade: websocket\r\nconnection: Upgrade\r\n` +
      `sec-websocket-key: ${randomBytes(16).toString("base64")}\r\nsec-websocket-version: 13\r\n` +
      fwd.map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}\r\n`).join("") + "\r\n");
    let head = Buffer.alloc(0);
    const onHead = (c: Buffer): void => {
      head = Buffer.concat([head, c]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", onHead);
      const text = head.subarray(0, end).toString("latin1");
      const status = Number(text.split(" ")[1]);
      if (status !== 101) { reject(status || 502); sock.destroy(); return; }
      const ext = /\r\nsec-websocket-extensions:[ \t]*([^\r\n]*)/i.exec(text)?.[1];
      const proto = /\r\nsec-websocket-protocol:[ \t]*([^\r\n]*)/i.exec(text)?.[1];
      answered = bridged = true; counts.sockets++;
      if (ext && /permessage-deflate/.test(ext)) counts.deflated++;
      stream.respond({ ":status": 200, ...(ext ? { "sec-websocket-extensions": ext } : {}), ...(proto ? { "sec-websocket-protocol": proto } : {}) });
      const rest = head.subarray(end + 4);
      if (rest.length) stream.write(rest);
      sock.pipe(stream);
      stream.pipe(sock);
    };
    sock.on("data", onHead);
    sock.on("error", () => { if (bridged) stream.destroy(); });
    sock.on("close", () => reject(502));                     // the gateway left before answering
    stream.on("error", () => sock.destroy());
    stream.on("close", () => sock.destroy());
  };

  // a server's streams are server streams; @types/node types the event's argument as the base class
  server.on("stream", (s, headers) => { const stream = s as http2.ServerHttp2Stream; (isWebSocketConnect(headers) ? bridge : proxy)(stream, headers); });
  server.listen(listen, "127.0.0.1");
  h1.listen(listenH1, "127.0.0.1");
  return { server, h1, counts, isWs: (relayPort, id) => !!sockets.get(relayPort)?.has(id) };
}

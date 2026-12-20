// An HTTP/2 front for one origin: the measured runs' stand-in for the TLS reverse proxy a
// deployment puts in front of its app (docs/transports.md, "ws-over-H2"). It speaks
// cleartext HTTP/2 behind a TLS-terminating relay (latency-proxy.mts with tlsOptions),
// proxies every request to the page server over HTTP/1.1, and bridges every WebSocket
// that arrives as an Extended CONNECT stream (RFC 8441) to the session gateway as a
// plain HTTP/1.1 upgrade. Both carry RFC 6455 frames, so after the handshake the bridge
// copies bytes and permessage-deflate passes through as negotiated with the gateway.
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

// connection-specific headers: HTTP/2 forbids them, and the upstream hop sets its own
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "host", "http2-settings"]);
type Headers = Record<string, string | string[] | number | undefined>;

export interface H2Front {
  server: http2.Http2Server;
  /** Whether `stream` on the connection from relay port `relayPort` is a WebSocket. */
  isWs(relayPort: number, stream: number): boolean;
  /** Requests proxied, sockets bridged, and sockets whose handshake took permessage-deflate. */
  counts: { requests: number; sockets: number; deflated: number };
}

export function h2Front({ listen, page, gateway }: { listen: number; page: number; gateway?: number }): H2Front {
  const sockets = new Map<number, Set<number>>();         // relay port -> its socket streams
  const counts = { requests: 0, sockets: 0, deflated: 0 };
  const agent = new http.Agent({ keepAlive: true });
  const server = http2.createServer({ settings: { enableConnectProtocol: true } });
  server.on("session", (session) => {
    const port = session.socket.remotePort!;
    session.on("close", () => sockets.delete(port));
  });

  const proxy = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void => {
    counts.requests++;
    // the TLS relay in front makes every request https; the page server builds its
    // redirects from these, as behind any TLS-terminating proxy
    const out: Headers = { host: headers[":authority"], "x-forwarded-proto": "https", "x-forwarded-host": headers[":authority"] };
    for (const [k, v] of Object.entries(headers)) if (!k.startsWith(":") && !HOP.has(k)) out[k] = v;
    const p = String(headers[":path"]);
    let done = false;
    // the gateway's own HTTP endpoints (the reseal fetch) share the origin, as sockets do
    const req = http.request({ host: "127.0.0.1", port: gateway && (p === WS_PATH || p.startsWith(WS_PATH + "/")) ? gateway : page, method: headers[":method"], path: headers[":path"], headers: out as http.OutgoingHttpHeaders, agent }, (res) => {
      const back: Headers = { ":status": res.statusCode };
      for (const [k, v] of Object.entries(res.headers)) if (!HOP.has(k)) back[k] = v;
      res.on("end", () => { done = true; });
      try { stream.respond(back as http2.OutgoingHttpHeaders); } catch { res.destroy(); return; }
      res.pipe(stream);
    });
    req.on("error", () => {
      if (stream.destroyed) return;
      if (stream.headersSent) stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      else { stream.respond({ ":status": 502 }); stream.end(); }
    });
    stream.on("close", () => { if (!done) req.destroy(); });
    stream.pipe(req);
  };

  const bridge = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void => {
    counts.sockets++;
    const port = stream.session!.socket.remotePort!;
    if (!sockets.has(port)) sockets.set(port, new Set());
    sockets.get(port)!.add(stream.id!);
    if (!gateway) { stream.respond({ ":status": 404 }); stream.end(); return; }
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
      if (status !== 101) { stream.respond({ ":status": status || 502 }); stream.end(); sock.destroy(); return; }
      const ext = /\r\nsec-websocket-extensions:[ \t]*([^\r\n]*)/i.exec(text)?.[1];
      const proto = /\r\nsec-websocket-protocol:[ \t]*([^\r\n]*)/i.exec(text)?.[1];
      if (ext && /permessage-deflate/.test(ext)) counts.deflated++;
      stream.respond({ ":status": 200, ...(ext ? { "sec-websocket-extensions": ext } : {}), ...(proto ? { "sec-websocket-protocol": proto } : {}) });
      const rest = head.subarray(end + 4);
      if (rest.length) stream.write(rest);
      sock.pipe(stream);
      stream.pipe(sock);
    };
    sock.on("data", onHead);
    sock.on("error", () => stream.destroy());
    stream.on("error", () => sock.destroy());
    stream.on("close", () => sock.destroy());
  };

  // a server's streams are server streams; @types/node types the event's argument as the base class
  server.on("stream", (s, headers) => { const stream = s as http2.ServerHttp2Stream; (isWebSocketConnect(headers) ? bridge : proxy)(stream, headers); });
  server.listen(listen, "127.0.0.1");
  return { server, counts, isWs: (relayPort, id) => !!sockets.get(relayPort)?.has(id) };
}

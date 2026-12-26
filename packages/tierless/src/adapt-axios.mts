// The tierless axios adapter — the I/O-bottom cut for axios apps (docs/corpus.md).
//
// Axios's lowest layer is a pluggable slot: `adapter(config) -> Promise<AxiosResponse>`
// (the stock ones are XHR in browsers, node:http in Node). This adapter fulfills that
// contract by issuing a tierless RESOURCE REQUEST instead of performing host I/O. The
// app's code — services, interceptors, models — is untouched and axios's upper layers
// run as always; only the mechanism under them changes. A resource request is
// serializable (a legal continuation cut point), authority-carrying (the app's own
// interceptor attached Authorization before we see the config), and priceable (§6).
//
// Who executes the request depends on where the calling code is: browser code gets a
// direct-fetch exec (stock behavior, byte for byte); a migrated continuation's requests
// execute against the gateway's localhost exec. This module knows nothing about routes
// or pages — it is mechanism only.
//
// Browser-pinned configs — progress callbacks, blob/stream responses — are intrinsic
// browser behavior, not transportable I/O: they fall through to `fallback` (axios's own
// default adapter), and placement must not migrate across them.
import { pastSession } from "./news.mjs";
import type { Exec } from "./types.mjs";

/** The subset of an axios config the adapter reads (structurally — no axios dependency). */
export interface AxiosishConfig {
  method?: string;
  url?: string;
  baseURL?: string;
  params?: Record<string, unknown> | URLSearchParams;
  paramsSerializer?: { serialize?: (p: any) => string } | ((p: any) => string);   // axios's own serializer contract — it receives whatever `params` is
  data?: unknown;
  headers?: Record<string, unknown> & { toJSON?: () => Record<string, unknown> };
  responseType?: string;
  validateStatus?: ((status: number) => boolean) | null;
  onUploadProgress?: unknown;
  onDownloadProgress?: unknown;
  withCredentials?: boolean;
  withXSRFToken?: boolean | ((config: AxiosishConfig) => boolean);
  xsrfCookieName?: string;
  xsrfHeaderName?: string;
  timeout?: number;
  signal?: unknown;
  cancelToken?: unknown;
  auth?: { username?: string; password?: string };
  [key: string]: unknown;
}

export interface AxiosAdapterOpts {
  /** Fulfills api.* resource requests. Browser: restResources(origin) over fetch. */
  exec: Exec;
  /** Axios's own adapter, for browser-pinned configs (progress, blob). */
  fallback?: (config: AxiosishConfig) => Promise<unknown>;
  /** Cross requests marked `withCredentials` instead of pinning them to the browser.
   *  ONLY valid behind a `--cookie-authority` gateway, which holds the upgrade's cookie
   *  and replays it upstream — that is what makes the jar reproducible on the other
   *  tier. Off by default: without an authority a crossed credentialed request silently
   *  loses its cookies and the app sees 401/403.
   *
   *  Needed by any cookie-auth app that sets the flag globally: InvenTree's
   *  `api.defaults.withCredentials = true` pinned 100% of its traffic, so the port
   *  would have measured a session that carried nothing. */
  crossCredentialed?: boolean;
  /** Cross requests that carry a `timeout` instead of pinning them, enforcing the
   *  deadline here (the caller gets axios's own ECONNABORTED shape). Off by default
   *  because the semantics are NOT identical: XHR aborts the request, while a crossing
   *  that misses its deadline is abandoned by the caller and still completes upstream.
   *  For an app whose api client sets a blanket default timeout — InvenTree sets
   *  5000 ms — pinning on it would exclude every request. */
  crossTimeouts?: boolean;
}

// AUTH CONTRACT: this adapter is for HEADER-authenticated APIs (bearer/API-key tokens the
// interceptor chain attaches — both measured ports). Browsers also send same-origin
// cookies implicitly, and a crossing cannot carry the cookie jar: an app whose SAME-ORIGIN
// api relies on cookie auth must not install this adapter (withCredentials-marked requests
// pin to the fallback, but bare same-origin cookie reliance is invisible to a config scan).
//
// INSTALLATION CONTRACT: install on the app's OWN api client instance — that instance's
// baseURL IS the tier-owned api by definition, wherever it is hosted (both ports serve the
// api on a different origin than the page; that is normal). External services belong on
// separate axios instances without the adapter; only an explicit ABSOLUTE url on the api
// client that leaves the api's own origin falls through to the stock adapter.

/** axios-compatible default param serialization, the recursive visitor semantics:
 *  null/undefined/functions skipped (inside arrays too), arrays as repeated `key[]`,
 *  nested objects as bracketed keys (`filter[status]`), Dates as ISO strings. Standard
 *  percent-encoding (the backend parses url-encoding; axios's cosmetic un-escaping of
 *  [,] etc. is not semantic). */
export function serializeParams(params: Record<string, unknown>): string {
  const q = new URLSearchParams();
  const visit = (key: string, v: unknown): void => {
    if (v === null || v === undefined || typeof v === "function") return;
    if (v instanceof Date) { q.append(key, v.toISOString()); return; }
    if (Array.isArray(v)) {
      // axios's flat-array rule: primitives repeat as `key[]`; an element that needs
      // further descent (object/array) gets its INDEX (`items[0][id]`) — repeated
      // `items[][id]` parses differently on many backends
      const flat = v.every((x) => x === null || x === undefined || typeof x !== "object" || x instanceof Date);
      v.forEach((item, i) => visit(key + (flat ? "[]" : "[" + i + "]"), item));
      return;
    }
    if (typeof v === "object") { for (const [k, w] of Object.entries(v as Record<string, unknown>)) visit(key + "[" + k + "]", w); return; }
    q.append(key, String(v));
  };
  for (const [k, v] of Object.entries(params)) visit(k, v);
  return q.toString();
}

// `opts` relaxes two of these; see AxiosAdapterOpts for why each is pinned by default.
const pinned = (c: AxiosishConfig, o: { crossCredentialed?: boolean; crossTimeouts?: boolean } = {}): boolean =>
  // text: axios must return the RAW string even for JSON-labeled responses, but the
  // crossing's exec parses by content-type; document: browser-specific decoding
  !!(c.onUploadProgress || c.onDownloadProgress || c.responseType === "blob" || c.responseType === "stream" || c.responseType === "arraybuffer" || c.responseType === "text" || c.responseType === "document"
    || (c.withCredentials && !o.crossCredentialed)   // cookie-jar auth (incl. HttpOnly) exists only in the browser — unless a cookie-authority gateway replays it
    || c.signal || c.cancelToken || (typeof c.timeout === "number" && c.timeout > 0 && !o.crossTimeouts)   // in-flight abort/timeout semantics don't cross the exec boundary — the adapter owns them, so these run stock
    || (typeof FormData !== "undefined" && c.data instanceof FormData)
    || (typeof Blob !== "undefined" && c.data instanceof Blob)
    || (typeof ArrayBuffer !== "undefined" && (c.data instanceof ArrayBuffer || ArrayBuffer.isView(c.data))));   // binary bodies would JSON-serialize to {} on the crossing

/** axios's own timeout rejection shape, so app code that inspects err.code still works. */
const timeoutError = (c: AxiosishConfig): Error => {
  const e = new Error(`timeout of ${c.timeout}ms exceeded`) as Error & { code?: string; config?: unknown; isAxiosError?: boolean };
  e.code = "ECONNABORTED"; e.config = c; e.isAxiosError = true;
  return e;
};

/** Race a crossing against the config's deadline. NOT identical to XHR's abort: the
 *  upstream request is only ABANDONED — it still completes on the backend. */
const withDeadline = async <T,>(p: Promise<T>, c: AxiosishConfig): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(timeoutError(c)), c.timeout); })]);
  } finally { clearTimeout(timer); }
};

/** axios sets the XSRF header inside its ADAPTERS (v1 resolveConfig.js), so replacing the
 *  adapter silently drops it and every mutating request to a Django/Laravel-style backend
 *  403s. Same rule as theirs: an explicit `withXSRFToken`, else same-origin-only, and the
 *  value comes from the page's readable cookie jar (so a HttpOnly csrf cookie is out of
 *  reach here exactly as it is for stock axios). */
const xsrfHeader = (c: AxiosishConfig, url: URL): [string, string] | undefined => {
  if (typeof document === "undefined" || !c.xsrfCookieName || !c.xsrfHeaderName) return undefined;
  const want = typeof c.withXSRFToken === "function" ? c.withXSRFToken(c) : c.withXSRFToken;
  if (want === false || (want === undefined && url.origin !== location.origin)) return undefined;
  const m = new RegExp("(?:^|;\\s*)" + c.xsrfCookieName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]*)").exec(document.cookie);
  return m ? [c.xsrfHeaderName.toLowerCase(), decodeURIComponent(m[1])] : undefined;
};

export function axiosAdapter({ exec, fallback, crossCredentialed, crossTimeouts }: AxiosAdapterOpts) {
  return async function tierlessAxiosAdapter(config: AxiosishConfig): Promise<unknown> {
    if (pinned(config, { crossCredentialed, crossTimeouts })) {
      if (!fallback) throw new Error("tierless axios adapter: browser-pinned config (progress/blob) needs a fallback adapter");
      return pastSession(config.method, fallback(config));
    }

    const method = (config.method || "get").toLowerCase();
    // Full URL from baseURL + url, exactly as axios would combine them; params appended
    // with the config's own serializer when present.
    // a relative baseURL needs SOME base everywhere this adapter runs — the browser has
    // location; on a server tier the placeholder origin only anchors path joining and the
    // origin gate (crossing args stay origin-relative, so it never reaches a socket)
    const base = config.baseURL ? new URL(config.baseURL, typeof location !== "undefined" ? location.href : "http://localhost") : undefined;
    const baseOrigin = base ? base.origin : (typeof location !== "undefined" ? location.origin : "http://localhost");
    const joined = config.url && /^(https?:)?\/\//.test(config.url)   // absolute or protocol-relative
      ? new URL(config.url, baseOrigin)
      : base
        ? new URL(base.pathname.replace(/\/$/, "") + "/" + String(config.url || "").replace(/^\//, ""), baseOrigin)
        // no baseURL: axios resolves against the DOCUMENT, not the origin root — on a
        // page at /app/, get("items") targets /app/items
        : new URL(String(config.url || ""), typeof location !== "undefined" ? location.href : baseOrigin + "/");
    // only the app's OWN api crosses as a resource request; an explicit other-origin URL
    // is external I/O — stock behavior via the fallback, never a tier crossing
    if (joined.origin !== baseOrigin) {
      if (!fallback) throw new Error("tierless axios adapter: cross-origin request needs a fallback adapter: " + joined.origin);
      return pastSession(config.method, fallback(config));
    }
    let path = joined.pathname + joined.search;
    if (config.params) {
      // axios accepts URLSearchParams directly (Object.keys sees nothing in one)
      const s = typeof config.paramsSerializer === "function" ? config.paramsSerializer(config.params)
        : config.paramsSerializer?.serialize ? config.paramsSerializer.serialize(config.params)
        : config.params instanceof URLSearchParams ? config.params.toString()
        : serializeParams(config.params);
      if (s) path += (joined.search ? "&" : "?") + s;
    }

    const rawHeaders = config.headers?.toJSON ? config.headers.toJSON() : { ...(config.headers || {}) };
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) if (v !== undefined && v !== null && typeof v !== "function") headers[k.toLowerCase()] = String(v);
    // axios's adapter-level Basic auth: overwrites any configured Authorization header.
    // btoa is Latin-1-only — encode to UTF-8 bytes first so non-ASCII credentials work
    if (config.auth) {
      const cred = (config.auth.username || "") + ":" + (config.auth.password || "");
      headers.authorization = "Basic " + (typeof btoa === "function"
        ? btoa(String.fromCharCode(...new TextEncoder().encode(cred)))
        : Buffer.from(cred, "utf8").toString("base64"));
    }
    const xsrf = xsrfHeader(config, joined);
    if (xsrf) headers[xsrf[0]] = xsrf[1];

    // ORIGIN-RELATIVE on purpose: the api namespace is tier-owned — whoever executes the
    // request binds it to ITS OWN base (browser: restResources(origin); a session
    // gateway: its localhost backend). An absolute URL would weld the browser's origin
    // spelling (hostname, counting-relay port) into a request another tier executes.
    const crossing = exec({
      op: "resource", tier: "server", name: "api." + method,
      args: [path, config.data === undefined ? undefined : config.data, { headers }],
    }) as Promise<{ status: number; headers: Record<string, string>; body: unknown }>;
    // a timeout only reached this far under crossTimeouts — pinned() rejected it otherwise
    const envelope = typeof config.timeout === "number" && config.timeout > 0 ? await withDeadline(crossing, config) : await crossing;

    const response = {
      data: envelope.body,
      status: envelope.status,
      statusText: "",
      headers: envelope.headers,
      config,
      request: {},
    };
    const validate = config.validateStatus === undefined ? (s: number) => s >= 200 && s < 300 : config.validateStatus;
    if (validate && !validate(envelope.status)) {
      // shaped like AxiosError without depending on axios: their code reads .response/.isAxiosError,
      // and since axios 1.8 also err.status directly (InvenTree's password-change flow keys its
      // whole success path off `err.status === 401`, and hung without it)
      const err = new Error("Request failed with status code " + envelope.status) as Error & { response: unknown; config: unknown; isAxiosError: boolean; code: string; status: number };
      err.response = response; err.config = config; err.isAxiosError = true; err.status = envelope.status;
      err.code = envelope.status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST";
      throw err;
    }
    return response;
  };
}

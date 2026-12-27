// One-call session wiring for a corpus port — the browser side of the port recipe,
// generalized out of the per-port session-socket patches (each port re-derived the ws
// URL, the shaped-run override, preconnect, the same-origin/external split, the
// force-browser seam, and the cookie-auth wrap by hand — ~60 lines per app of pure
// convention). With this, an I/O-bottom patch is the seam line plus:
//
//   const tierless = autoSession();                       // or { gatewayPort, forceBrowser, ... }
//   axiosInstance.defaults.adapter = axiosAdapter({ exec: tierless.execFor(baseURL), ... });
//
// Conventions (each overridable):
//   - ws URL: `ws(s)://<page-hostname>:<page-port + 100>/__tierless`, scheme following
//     the page (an https page blocks ws:// as mixed content); explicit `url` or
//     `gatewayPort` override; a `tierlessWsUrl` localStorage key overrides everything —
//     the measured-run hook that routes the socket through a shaping relay.
//   - same-origin requests cross the session socket; an external origin keeps a direct
//     browser fetch (stock behavior — external I/O is never a crossing).
//   - force-browser: a request matching `forceBrowser` globs — or the page-global
//     `window.__tierlessForceBrowser` a test harness populates (tierless/playwright's
//     recordForceBrowserRoutes) — stays on the browser's own fetch, visible to service
//     workers, extensions, and route interception. Empty in production: a no-op.
//   - cookie authority: auth "auto" (default) wraps the exec in cookieSessionAuth and
//     lets the GATEWAY's hello declaration decide — a sealing gateway delivers the blob
//     in the ws upgrade, a header-auth gateway declares sealed:false and the wrap
//     no-ops. Costs header-auth apps nothing (attachTierless always sends a hello).
import { configureTierless, onSessionBrowse, sessionDown, sessionExec, sessionHello } from "./browser.mjs";
import { cookieSessionAuth } from "./adapt-session-auth.mjs";
import { conditionalCrossings } from "./adapt-cache.mjs";
import { pastSession } from "./news.mjs";
import { restResources } from "./adapt.mjs";
import { axiosAdapter, type AxiosAdapterOpts, type AxiosishConfig } from "./adapt-axios.mjs";
import { WS_PATH } from "./ws-path.mjs";
import { matchesForceBrowser, type ForceBrowserDescriptor } from "./url-glob.mjs";
import type { Exec, ResourceRequest } from "./types.mjs";

export interface AutoSessionOpts {
  /** Explicit ws URL (overrides the page-derived convention; the localStorage override
   *  still wins — shaped runs must be routable without a rebuild). */
  url?: string;
  /** Gateway port for the page-derived URL. Default: page port + 100. */
  gatewayPort?: number;
  /** ws path on the gateway. Default: /__tierless. */
  path?: string;
  /** localStorage key a measured run sets to reroute the socket. null disables. */
  storageKey?: string | null;
  /** Static force-browser patterns (merged with window.__tierlessForceBrowser). */
  forceBrowser?: (string | RegExp)[];
  /** "auto" (default): cookie-auth wrap engaged by the gateway's own hello declaration.
   *  "none": bare session exec (authority rides in each request's own headers). Requests
   *  made before that hello then start no read-ahead. */
  auth?: "auto" | "none";
  /** Which origins CROSS the session socket. Default: the page origin only. An app
   *  whose own API is served from another origin (NocoDB's test rig: UI on :3000, API
   *  on :8080) widens it — e.g. `cross: () => true` when the adapted client only ever
   *  talks to the app's own backend. Non-crossing origins get a direct browser fetch. */
  cross?: (origin: string) => boolean;
  /** cookieSessionAuth's awaitClaims (rotation jar-write ordering — see its doc). */
  awaitClaims?: boolean;
  /** Open the socket now so the upgrade handshake never lands on an interaction's
   *  critical path. Default true. */
  preconnect?: boolean;
  /** Conditional crossings (adapt-cache.mts): ETag'd GETs revalidate with
   *  If-None-Match instead of re-crossing in full — the browser cache's own
   *  semantics on the socket. Default true; false is the measurement ablation. */
  conditional?: boolean;
}

export interface AutoSession {
  /** The exec for the page's own origin (session socket + force-browser fallthrough). */
  exec: Exec;
  /** The exec for a request base: the page origin crosses the session socket, an
   *  external origin gets a direct browser fetch. Memoized per origin. */
  execFor(baseUrl?: string): Exec;
  /** The ws URL in effect (after overrides) — the gateway origin derives from it. */
  wsUrl: string;
}

export function autoSession({ url, gatewayPort, path = WS_PATH, storageKey = "tierlessWsUrl", forceBrowser = [], auth = "auto", cross, awaitClaims, preconnect = true, conditional = true }: AutoSessionOpts = {}): AutoSession {
  if (typeof location === "undefined") throw new Error("autoSession: browser-only (SSR/twin bundles keep their host fetch — gate the call on typeof location)");
  const pagePort = Number(location.port || (location.protocol === "https:" ? 443 : 80));
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const derived = url || `${scheme}://${location.hostname}:${gatewayPort ?? pagePort + 100}${path}`;
  const override = storageKey === null ? null : (() => { try { return localStorage.getItem(storageKey); } catch { return null; } })();
  const wsUrl = override || derived;
  configureTierless({ url: wsUrl, preconnect });

  const staticList: ForceBrowserDescriptor[] = forceBrowser.map((p) => (typeof p === "string" ? { glob: p } : { re: [p.source, p.flags] }));
  const pageList = (): ForceBrowserDescriptor[] => (window as { __tierlessForceBrowser?: ForceBrowserDescriptor[] }).__tierlessForceBrowser ?? [];
  // The gateway's hello may DECLARE oversize paths — GETs whose measured reply body
  // exceeds its browse threshold. Those go into the page's force-browser list: a few
  // huge responses gain nothing from the socket (per-request overhead is negligible at
  // that size) and cost real main-thread time as single frames (n8n hauled a 12.66 MB
  // node-types reply through the renderer mid-mount, +1.4-1.9 s/test), while stock HTTP
  // streams them off-thread, compressed, through the browser's own cache. ADVISORY:
  // merged whenever the hello lands; a request racing it crosses once at full price.
  // Gated so it never materializes a connection nothing else opens.
  const mergeDeclared = (paths: string[]): void => {
    const g = window as { __tierlessForceBrowser?: ForceBrowserDescriptor[] };
    const list = (g.__tierlessForceBrowser ||= []);
    for (const p of paths) {
      const glob = "**" + p;
      if (!list.some((d) => "glob" in d && d.glob === glob)) list.push({ glob });
    }
  };
  // The hello carries what the gateway knew AT CONNECT; the push carries what it learns
  // afterwards. Without the second channel a session that opened before the first oversize
  // reply completed never hears the declaration and keeps crossing the payload for its
  // whole life — 41% of n8n's ported session plaintext was exactly that.
  onSessionBrowse(mergeDeclared);
  if (auth !== "none" || preconnect) {
    void sessionHello().then((h) => {
      if (h.forceBrowser?.length) mergeDeclared(h.forceBrowser);
    }).catch(() => { /* no hello: list stays as configured */ });
  }
  // DELEGATION IS A DECISION, SO IT HAS TO BE VISIBLE. A request the session hands to the
  // browser's own fetch is indistinguishable in the logs from an asset the app always
  // fetched over HTTP, so nothing could report how much traffic a port put on the socket
  // versus delegated, or why — the exact number needed to judge whether delegating a class
  // of response (cacheable static) is worth it. This records that decision.
  //
  // NOT the exec log. That log is the harness-waits contract (tierless/playwright), and a
  // delegated request travels over real HTTP, so the browser already fires the truthful
  // response event those waits fall through to. A second, facade entry would make one
  // request matchable twice — the double-entry mode that cost 32 nocodb tests when
  // adapt-cache first tried to rewrite entries rather than push the right one.
  interface Delegation { t: number; name: string; path: string; why: "glob" | "advisory" }
  const noteDelegated = (req: ResourceRequest, path: string, why: Delegation["why"]): void => {
    const g = globalThis as { __tierlessDelegated?: Delegation[] };
    const log = (g.__tierlessDelegated ||= []);
    log.push({ t: Date.now(), name: String(req.name), path, why });
    if (log.length > 500) log.splice(0, 250);                // a long-lived page must not grow one
  };
  /** Whether this request is delegated to the browser's own fetch, recording the decision.
   *  `why` separates the port author's own globs from what the GATEWAY advised — they are
   *  different claims and a report must not blend them. */
  const forced = (req: ResourceRequest, origin: string): boolean => {
    const fromPage = pageList();
    if (!staticList.length && !fromPage.length) return false;
    const path0 = String((req.args ?? [])[0] ?? "");
    let full: string;
    try { full = new URL(path0, origin + "/").href; } catch { full = origin + path0; }
    if (staticList.length && matchesForceBrowser(staticList, full)) { noteDelegated(req, path0, "glob"); return true; }
    if (fromPage.length && matchesForceBrowser(fromPage, full)) { noteDelegated(req, path0, "advisory"); return true; }
    return false;
  };

  const bare: Exec = auth === "none"
    ? sessionExec()
    : cookieSessionAuth({ gateway: new URL(wsUrl.replace(/^ws/, "http")).origin, hello: sessionHello(), ...(awaitClaims !== undefined ? { awaitClaims } : {}) }).wrap(sessionExec());
  // stock HTTP caching semantics on the socket (adapt-cache.mts): an ETag'd GET
  // revalidates instead of re-crossing in full — what the browser's own cache would
  // have done for these requests. conditional:false is the measurement ablation.
  const session: Exec = conditional ? conditionalCrossings().wrap(bare) : bare;

  // THE TRANSPORT IS AN OPTIMIZATION, SO ITS FAILURE MUST COST STOCK BEHAVIOR, NOT THE
  // APP. A build whose gateway is unreachable — CSP, firewall, gateway down — runs on the
  // browser's own fetch instead. Grafana measured what the alternative costs: their e2e
  // CSP blocked ws://:3101 and 94 of 101 tests sat until the suite timeout.
  //
  // WHAT MAY BE REISSUED IS NOT THE SAME IN BOTH FAILURES (browser.mts DownReason).
  // "never-opened": nothing was ever sent, so every request may go direct. "dropped": the
  // socket lived, so a request that was in flight may ALREADY have been applied upstream —
  // reissuing a POST would double-apply it, so only idempotent requests are retried and
  // everything else surfaces the error the app would have seen from a failed fetch.
  let warned = false;
  const degrade = (why: string): void => {
    if (warned) return;
    warned = true;
    console.warn(`tierless: session socket unavailable (${why}) — falling back to the browser's own fetch (stock behavior)`);
  };
  const IDEMPOTENT = /^api\.(get|head|options)$/;
  const withFallback = (direct: Exec): Exec => async (req) => {
    // ALREADY known dead: this request has not been sent anywhere, so any method may go
    // direct — it is indistinguishable from an app that was never ported.
    if (sessionDown()) { degrade(sessionDown()); return direct(req); }
    try {
      return await session(req);
    } catch (err) {
      // It FAILED while we thought the socket was live, which is the ambiguous case: the
      // request may have reached the gateway and been applied before the reply was lost.
      // Reissuing a GET is free; reissuing a POST could double-apply it, so that error
      // surfaces exactly as a failed fetch would and the app decides.
      const why = sessionDown();
      if (why === "never-opened" || (why === "dropped" && IDEMPOTENT.test((req as ResourceRequest).name))) { degrade(why); return direct(req); }
      throw err;                                             // healthy socket, or an unsafe replay: the app's own error
    }
  };

  const crosses = cross ?? ((origin: string) => origin === location.origin);
  const byOrigin = new Map<string, Exec>();
  const execFor = (baseUrl = "/"): Exec => {
    const origin = new URL(baseUrl, location.href).origin;
    let e = byOrigin.get(origin);
    if (!e) {
      const fetched = restResources(origin, { envelopeErrors: true });
      const direct: Exec = (req) => pastSession(req.name.slice(4), Promise.resolve(fetched(req)));
      const crossed = withFallback(direct);
      e = crosses(origin) ? (req) => (forced(req, origin) ? direct(req) : crossed(req)) : direct;
      byOrigin.set(origin, e);
    }
    return e;
  };

  return { exec: execFor(), execFor, wsUrl };
}

// ------------------------------------------------------------- the 2-line port ----
// Structural slices of axios — no axios dependency; the app hands its own module in
// (it is also where the stock XHR fallback for browser-pinned configs comes from).
// `any` on both sides, deliberately: a structural slice narrower than axios's own
// signature is unassignable under strictFunctionTypes (parameters are contravariant),
// which rejects the real `axios` module at the call site.
interface AxiosModuleLike { getAdapter?: (names: any) => (config: any) => Promise<any> }
interface AxiosInstanceLike { defaults: { adapter?: unknown; baseURL?: string } }

let sharedAuto: AutoSession | undefined;
const INSTALLED = new WeakSet<object>();

/** The whole transport port for an axios app, one call at the app's own API client:
 *
 *     import { tierlessAxios } from 'tierless/adapt-auto'
 *     tierlessAxios(axios, api.instance)
 *
 *  Installs the tierless I/O bottom (adapt-axios) fed by autoSession() — every request
 *  through this instance crosses the session socket (the INSTALLATION CONTRACT in
 *  adapt-axios.mts: the instance's baseURL IS the app's own API, wherever it is hosted;
 *  explicit other-origin URLs still fall through at the adapter). Browser-pinned
 *  configs fall through to the app's own stock adapter via `axios.getAdapter`. Under
 *  SSR/Node this is a no-op — the stock adapter stays. Idempotent per instance; the
 *  first call's opts configure the shared session (one socket per page). */
export function tierlessAxios(axios: AxiosModuleLike, instance: AxiosInstanceLike, opts: AutoSessionOpts & Pick<AxiosAdapterOpts, "crossCredentialed" | "crossTimeouts"> = {}): void {
  if (typeof window === "undefined" || typeof location === "undefined") return;
  if (INSTALLED.has(instance)) return;
  INSTALLED.add(instance);
  sharedAuto ??= autoSession({ ...opts, cross: () => true });
  instance.defaults.adapter = axiosAdapter({
    exec: sharedAuto.execFor(instance.defaults.baseURL || "/"),
    fallback: typeof XMLHttpRequest !== "undefined" && axios.getAdapter ? axios.getAdapter(["xhr", "http"]) : undefined,
    crossCredentialed: opts.crossCredentialed,
    crossTimeouts: opts.crossTimeouts,
  });
}

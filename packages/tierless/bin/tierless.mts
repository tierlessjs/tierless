#!/usr/bin/env node
// The tierless CLI.
//
//   tierless build <in.js> <out.mjs> [--bare] [--head=<file>] [--auto-deref]
//                  [--auto-writeback] [--track-writes] [--source-map] [--resource=ns:tier]
//       Compile a module to a serializable-state-machine bundle (the transform CLI).
//
//   tierless explain <file.js> [--json] [--resource=ns:tier ...]
//       The suspendability report: which functions compile into migratable machines and
//       WHY (direct resource touches, or calls into suspendable functions), with every
//       suspension point — the compiler's analysis, made visible.
//
//   tierless api <service.mjs>
//       Pre-ship check of a trusted service module (a defineApi/factory export): create
//       it and list the surface — endpoint names and authorization KINDS. An endpoint
//       missing authorize fails HERE, at load time, not in production.
//
//   tierless gateway --backend <url> [--port 8180] [--host 127.0.0.1] [--allow-origin o1,o2]
//                    [--cookie-authority] [--preboot /path ...] [--preboot-file <f>]
//                    [--log-gets <f>] [--no-upgrade-seal] [--wire-truth]
//       The corpus-port session gateway in a box (docs/corpus.md rung 2/3) — what each
//       port used to carry as its own gateway.mts: a thin exec gateway colocated with
//       the backend. Same-origin crossings execute against --backend over localhost;
//       --cookie-authority turns on sealed cookie mediation (reseal/claim endpoints,
//       hello blob in the upgrade); --wire-truth serves TCP-true byte counters at
//       /__tierless/wire for the measurement reporter. Boot levers (measured-run
//       ablations, docs/migrate-arm boot): --preboot-file loads a frozen manifest of
//       GET paths to pre-fetch at the upgrade; --log-gets captures one (append each
//       distinct 2xx GET path); --no-upgrade-seal suppresses the hello blob so the
//       browser pays the HTTP reseal round trip (the pre-fix arm). --record <f> and
//       --read-ahead <f>: see learn.
//
//   tierless learn <record.jsonl> <rules.json>
//       Learned read-ahead (docs/read-ahead.md): run your tests once against a gateway with
//       --record, turn the record into rules here, and start the gateway with --read-ahead.
//       It then makes the reads that follow a page's request itself and sends their answers
//       along, a round trip saved per link of the chain.
//
//   tierless types <service.mjs> [out.d.ts]
//       Emit a `declare const api` declaration from the service's registered endpoints,
//       so `api.getQuote(...)` in a mix module is checked against the real surface. Each
//       endpoint's parameter list is read from its run signature where statically visible
//       (the `run: ([sym, n]) => …` array destructure IS the caller's signature); endpoints
//       whose run takes the raw args array fall back to (...args: any[]). Return types are
//       inferred by the TypeScript checker over each run body (Promise-unwrapped — the
//       monitor awaits run's result) and kept only when self-contained in a standalone
//       d.ts; typescript resolves from the consumer's project (it's who checks the output).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type Transform = require("../types/compiler.cjs");
import type { ReadRules, RequestRecord } from "tierless/read-ahead";
type FunctionReport = ReturnType<(typeof Transform)["analyze"]>["functions"][number];

const require = createRequire(import.meta.url);
const TX = fileURLToPath(new URL("../src/transform.cjs", import.meta.url));
// transform.cjs stays CommonJS (own conversion pass — see ROADMAP); require() through
// createRequire is untyped at the call site, so pin it to the real declared signature.
const analyze = require("../src/transform.cjs").analyze as (typeof Transform)["analyze"];
const [cmd, ...rest] = process.argv.slice(2);

const die = (msg: string, code = 2): never => { console.error(msg); process.exit(code); };
const usage = `usage:
  tierless build   <in.js> <out.mjs> [--bare] [--head=<file>] [--auto-deref] [--auto-writeback] [--track-writes] [--source-map] [--resource=ns:tier]
  tierless explain <file.js> [--json] [--resource=ns:tier ...]
  tierless api     <service.mjs>
  tierless gateway --backend <url> [--port 8180] [--host 127.0.0.1] [--allow-origin o1,o2] [--cookie-authority] [--preboot /path ...] [--preboot-file <f>] [--log-gets <f>] [--no-upgrade-seal] [--wire-truth] [--machines <dist-tierless>] [--coalesce-get /path ...] [--record <f> | --read-ahead <rules.json>]
  tierless learn   <record.jsonl> <rules.json>
  tierless types   <service.mjs> [out.d.ts]`;

const parseResources = (flags: string[]): Record<string, string> => {
  const resources: Record<string, string> = {};
  for (const f of flags) if (f.startsWith("--resource=")) { const [ns, tier] = f.slice("--resource=".length).split(":"); if (!ns || !tier) die("bad --resource (want ns:tier): " + f); resources[ns] = tier; }
  return resources;
};

// Statically read each endpoint's caller-visible signature from the service source: an endpoint's
// run receives the ARGS ARRAY first, so its array-destructure pattern `([to, msg, n = 1, ...tags])`
// names exactly what the mix module passes to api.<name>(...). Collect every `<name>: { run }`
// object-literal property plus every api.fn("<name>", { run }) call; the emitted surface only uses
// entries whose name the RUNTIME also reports (api.fns() stays the source of truth for what exists).
// A run that takes the raw array (`(args) => …`) or a source this parser can't read yields no entry
// — those endpoints keep the (...args: any[]) fallback rather than a guessed signature.
interface EndpointSig { params: string[]; rest: string | null }      // "n?" marks an optional (defaulted) element
function serviceSignatures(src: string): Map<string, EndpointSig> {
  const sigs = new Map<string, EndpointSig>();
  let ast: any;
  try { ast = require("@babel/parser").parse(src, { sourceType: "module", plugins: ["typescript"] }); } catch { return sigs; }
  const sigOf = (fn: any): EndpointSig | null => {
    if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) return null;
    const p0 = fn.params[0];
    if (!p0) return { params: [], rest: null };                      // run() — the endpoint takes no args
    if (p0.type !== "ArrayPattern") return null;                     // run(args) — arity unknowable statically
    const params: string[] = []; let rest: string | null = null;
    for (const el of p0.elements) {
      if (el && el.type === "Identifier") params.push(el.name);
      else if (el && el.type === "AssignmentPattern" && el.left.type === "Identifier") params.push(el.left.name + "?");
      else if (el && el.type === "RestElement" && el.argument.type === "Identifier") rest = el.argument.name;
      else params.push("arg" + params.length);                       // elision / nested pattern — positional name
    }
    return { params, rest };
  };
  const record = (name: unknown, val: any): void => {
    if (typeof name !== "string" || !val || val.type !== "ObjectExpression") return;
    const run = val.properties.find((p: any) => p.type === "ObjectProperty" && !p.computed && (p.key.name === "run" || p.key.value === "run"));
    const s = run && sigOf(run.value); if (s) sigs.set(name, s);
  };
  (function walk(n: any): void {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type === "ObjectProperty" && !n.computed && n.value && n.value.type === "ObjectExpression") record(n.key.name ?? n.key.value, n.value);
    if (n.type === "CallExpression" && n.callee?.type === "MemberExpression" && n.callee.property?.name === "fn" && n.arguments?.[0]?.type === "StringLiteral") record(n.arguments[0].value, n.arguments[1]);
    for (const k in n) if (k !== "loc" && k !== "start" && k !== "end" && k !== "leadingComments" && k !== "trailingComments") walk(n[k]);
  })(ast.program);
  return sigs;
}
// A d.ts parameter list from a signature. TS forbids a required param after an optional one
// (JS destructuring doesn't), so once one element is optional the rest are emitted optional too.
function paramList(s: EndpointSig): string {
  const out: string[] = []; let opt = false;
  for (const p of s.params) { opt = opt || p.endsWith("?"); out.push((p.endsWith("?") ? p.slice(0, -1) : p) + (opt ? "?" : "") + ": any"); }
  if (s.rest) out.push(`...${s.rest}: any[]`);
  return out.join(", ");
}

// typescript is not a dependency of tierless — it resolves from the project running the CLI,
// which is whoever consumes the emitted d.ts. Without it the surface keeps `any` returns.
let tsMod: any | null | undefined;                                  // undefined = not tried, null = unavailable
function loadTS(): any | null {
  if (tsMod !== undefined) return tsMod;
  try { tsMod = require("typescript"); }
  catch { tsMod = null; console.error("tierless: typescript not found — return types emitted as any (npm i -D typescript to infer them)"); }
  return tsMod;
}

// Infer each endpoint's RETURN type with the TypeScript checker over the run body — this is what
// a parse can't do (roadmap: "needs a type checker over the service body"). The monitor awaits
// run's result before answering (api.mts _call), so a Promise-returning run unwraps to the value
// the mix-module caller actually receives; literal types widen the way tsc's own declaration
// emit would. `any` results are dropped so the fallback stays a single spelling.
function serviceReturnTypes(abs: string): Map<string, string> {
  const rets = new Map<string, string>();
  const ts = loadTS();
  if (!ts) return rets;
  const program = ts.createProgram([abs], { allowJs: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext });
  const sf = program.getSourceFile(abs);
  if (!sf) return rets;
  const checker = program.getTypeChecker();
  const record = (name: unknown, obj: any): void => {
    if (typeof name !== "string" || !obj || !ts.isObjectLiteralExpression(obj)) return;
    const run = obj.properties.find((p: any) => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && p.name.text === "run");
    const fn = run && run.initializer;
    if (!fn || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn))) return;
    const sig = checker.getSignatureFromDeclaration(fn);
    if (!sig) return;
    const ret = sig.getReturnType();
    const t = checker.getWidenedType(checker.getAwaitedType(ret) ?? ret);
    const text = checker.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation).replace(/\s+/g, " ");
    if (text !== "any") rets.set(name, text);
  };
  (function walk(n: any): void {
    if (ts.isPropertyAssignment(n) && !ts.isComputedPropertyName(n.name) && ts.isObjectLiteralExpression(n.initializer)) record(n.name.text, n.initializer);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "fn" && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) record(n.arguments[0].text, n.arguments[1]);
    ts.forEachChild(n, walk);
  })(sf);
  return rets;
}

// The emitted d.ts is STANDALONE (`declare const api`), so an inferred return type may only use
// globals — a type naming a service-local class or an unresolvable import would break the
// consumer's typecheck, which is worse than `any`. Check the assembled declaration with the same
// compiler that will consume it; each endpoint is exactly two lines (doc comment + signature), so
// a diagnostic's line maps straight back to the endpoint to downgrade.
function invalidReturnTypes(dts: string, fns: { name: string }[]): string[] {
  const ts = loadTS();
  if (!ts) return [];
  const name = "tierless-api-check.d.ts";
  const sf = ts.createSourceFile(name, dts, ts.ScriptTarget.ES2022, true);
  const opts = { noEmit: true };
  const host = ts.createCompilerHost(opts);
  const orig = host.getSourceFile.bind(host);
  host.getSourceFile = (f: string, ...a: any[]) => (f === name ? sf : orig(f, ...a));
  const program = ts.createProgram([name], opts, host);
  const bad = new Set<string>();
  for (const d of [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]) {
    if (d.start == null) continue;
    const line = sf.getLineAndCharacterOfPosition(d.start).line;    // 0: GENERATED, 1: declare, then 2 lines per endpoint
    const f = fns[Math.floor((line - 2) / 2)];
    if (f) bad.add(f.name);
  }
  return [...bad];
}

// Find the service definition in a module: the default export or any named export that is
// a defineApi() result ({ create }) or a plain (secret) => Api factory. Arbitrary user code,
// so there is no static shape to check beyond this runtime duck-typing.
async function loadService(file: string) {
  const mod = await import(pathToFileURL(path.resolve(file)).href);
  const candidates = [mod.default, ...Object.values(mod)];
  const def = candidates.find((v: any) => v && typeof v.create === "function") || candidates.find((v: any) => typeof v === "function" && v.length >= 1);
  if (!def) die(`tierless: ${file} exports no service — export a defineApi(...) result (or a (secret) => Api factory)`);
  return (typeof def === "function" ? def : (def as any).create)("tierless-cli-inspect");
}

if (cmd === "build") {
  const files = rest.filter((a) => !a.startsWith("--"));
  if (files.length !== 2) die(usage);
  try { execFileSync(process.execPath, [TX, ...rest], { stdio: "inherit" }); }
  catch { process.exit(1); }                                       // transform.cjs already printed the clear message on stderr
} else if (cmd === "explain") {
  const [file] = rest.filter((a) => !a.startsWith("--"));
  if (!file) die(usage);
  let rep!: ReturnType<typeof analyze>;                             // definite-assignment: die() below never returns, so rep is always set past here
  try { rep = analyze(readFileSync(file, "utf8"), { resources: parseResources(rest), filename: file }); }
  catch (e) { die((e as Error).message); }                         // same rejection as build — a clear message, not a V8 stack
  if (rest.includes("--json")) { process.stdout.write(JSON.stringify({ file, ...rep }, null, 2) + "\n"); process.exit(0); }
  console.log(`${file} — resources: ${Object.entries(rep.resources).map(([ns, tier]) => `${ns}→${tier}`).join(", ")}\n`);
  for (const f of rep.functions as FunctionReport[]) {
    if (!f.suspendable) { console.log(`  ·  ${f.name}${f.exported ? " (exported)" : ""} — pure: runs wherever the continuation stands`); continue; }
    const why = f.direct
      ? `touches ${[...new Set(f.suspensions.map((s) => s.name))].join(", ")}`
      : `calls suspendable ${f.callsSuspendable.join(", ")}`;
    console.log(`  ✔  ${f.name}${f.exported ? " (exported)" : ""} — compiled to a migratable machine: ${why}`);
    for (const s of f.suspensions) console.log(`       line ${s.line}: ${s.name} → ${s.tier} tier`);
  }
  console.log(`\n${rep.functions.filter((f) => f.suspendable).length} compiled, ${rep.functions.filter((f) => !f.suspendable).length} pure.`);
} else if (cmd === "gateway") {
  // The port gateway in a box — replaces the per-port gateway.mts files (they were four
  // flags' worth of differences). Deployment posture unchanged: browser↔gateway is the
  // one real-latency hop, gateway↔backend is localhost.
  const flag = (name: string): string | undefined => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const multi = (name: string): string[] => rest.flatMap((a, i) => (a === name && rest[i + 1] ? [rest[i + 1]] : []));
  const backend = flag("--backend") || process.env.TIERLESS_API_URL || (die(usage) as never);
  const port = Number(flag("--port") || process.env.TIERLESS_GATEWAY_PORT || 8180);
  const host = flag("--host") || "127.0.0.1";                       // loopback by default: an unauthenticated exec bridge to the backend must not bind wide
  const origins = (flag("--allow-origin") || process.env.TIERLESS_ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const { readFileSync: readF, appendFileSync: appendF, existsSync: existsF } = await import("node:fs");
  const prebootFile = flag("--preboot-file") || process.env.TIERLESS_PREBOOT_FILE;
  const prebootPaths = [
    ...multi("--preboot"),
    ...(prebootFile && existsF(prebootFile) ? readF(prebootFile, "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : []),
  ];
  const logGets = flag("--log-gets") || process.env.TIERLESS_LOG_GETS;
  const upgradeSeal = !rest.includes("--no-upgrade-seal") && process.env.TIERLESS_HELLO_AUTH !== "0";
  const { createServer } = await import("node:http");
  // package self-reference: the bin's tsconfig compiles only bin/, so src modules are
  // reached the way any consumer reaches them — through the exports map
  const { attachTierless, makeWireStats, bearerFromUpgrade } = await import("tierless/server");
  const { restResources, coalesceGets } = await import("tierless/adapt");
  const wire = rest.includes("--wire-truth") || process.env.TIERLESS_WIRE_TRUTH ? makeWireStats() : undefined;
  // sealed cookie authority (session-auth.mts): crossings carry a sealed jar blob, the
  // gateway rotates in-band on mediated Set-Cookie and stores no credentials. Its
  // reseal/claim endpoints trade credentials, so --cookie-authority REQUIRES the origin
  // gate. Without it, hello declares sealed:false (attachTierless's default) and
  // adapt-auto's auth:"auto" no-ops.
  // GET paths whose concurrent duplicates join one upstream request (adapt.mts
  // coalesceGets). A path SET, not a switch: the safety condition is per endpoint.
  const coalescePaths = [...multi("--coalesce-get"), ...(process.env.TIERLESS_COALESCE_GETS || "").split(",").map((s) => s.trim()).filter(Boolean)];
  const authority = rest.includes("--cookie-authority")
    ? (await import("tierless/session-auth")).cookieAuthority({ backendUrl: backend, allowedOrigins: origins.length ? origins : (die("tierless gateway: --cookie-authority requires --allow-origin (reseal/claim trade credentials)") as never), prebootPaths , coalescePaths })
    : undefined;
  const server = createServer((req, res) => {
    if (wire && req.url === "/__tierless/wire") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(wire.read())); return; }
    if (authority?.handleHttp(req, res)) return;
    res.statusCode = 200; res.end("tierless gateway");              // the suite's boot readiness wait
  });
  // classifyHeaders is assigned below, once browseOver/browseFresh/declare exist — the
  // advisory has to see a reply's headers, and this is the only place they exist
  let classifyHeaders: ((p: string, h: Headers) => void) | undefined;
  const plainExec = restResources(backend, { envelopeErrors: true, upstreamIdentity: true, onHeaders: (p, h) => classifyHeaders?.(p, h) });
  const baseExec = authority ? authority.exec : (coalescePaths.length ? coalesceGets(plainExec, coalescePaths) : plainExec);
  // --log-gets: profiling for the preboot manifest — append each distinct 2xx GET path,
  // so one boot capture becomes the --preboot-file of the frozen arm. Zero cost unset.
  const seenGets = new Set<string>();
  const logged: typeof baseExec = !logGets ? baseExec : async (req) => {
    const v = await baseExec(req);
    const status = (v as { status?: number } | null)?.status ?? 0;
    if (req.name === "api.get" && status >= 200 && status < 400) {
      const p = String((req.args ?? [])[0] ?? "");
      if (p && !seenGets.has(p)) { seenGets.add(p); try { appendF(logGets, p + "\n"); } catch { /* best effort */ } }
    }
    return v;
  };
  // Oversize replies don't belong on the socket. A session wins on many-small traffic
  // (per-request overhead, cross-call compression); a body this large gains ~nothing
  // and costs real renderer main-thread time as ONE ws frame (n8n's 12.66 MB
  // node-types reply crossed mid-mount-storm — decode, deliver, persist all on the
  // main thread — where stock HTTP streams it off-thread, compressed, through the
  // browser's own cache). So the gateway LEARNS: each api.get whose JSON body text
  // exceeds TIERLESS_BROWSE_OVER bytes (default 1 MB plaintext, 0 disables) is
  // declared in every later hello, and autoSession returns those paths to stock
  // browser fetch. Advisory, not load-bearing: the first request still crosses (that
  // is how the size is learned), a raced hello just costs one more full crossing.
  //
  // SIZE IS NOT THE ONLY REASON, AND IT WAS THE WRONG DEFAULT. A response the origin
  // declares FRESH — a positive max-age — is one the browser's own cache serves on
  // repeat with ZERO network. Nothing on the socket can beat zero. Measured on
  // InvenTree (ports/inventree/README.md, the warm-cache arm): /api/icons/ is
  // `public, max-age=86400`, 643 KB, and slipped under the 1 MB size rule; the baseline
  // browser fetched it ONCE across 24 navigations while the port crossed it every time,
  // consuming 83% of the session's bytes. Delegating it took a warm returning user's
  // page cost from -19% to -51% against stock.
  //
  // The line is zero-network reuse, not cacheability in general. A response that only
  // carries a VALIDATOR (etag, no-cache, must-revalidate) still costs a round trip per
  // use, and the socket does round trips more cheaply than HTTP — those stay. This is
  // also why n8n's etag-only 12.66 MB catalogue still needs the size rule: it would
  // never trip the freshness one.
  const browseOver = Number(process.env.TIERLESS_BROWSE_OVER ?? 1_000_000);
  const browseFresh = process.env.TIERLESS_BROWSE_FRESH !== "0";
  const MAX_DECLARED = 200;                                  // the list rides every hello and is matched per request
  // SEED: paths known browser-side before the first reply. Learning cannot be instant for
  // a CHUNKED reply — n8n's 12.9 MB catalogue carries no content-length, so its size is
  // knowable only once the body has arrived, 24.8 s in, and every request issued during
  // that window crosses. Neither the mid-session push nor header classification can help
  // there: the first has nothing to retract, the second has nothing to read. A seed is
  // what makes a measured run deterministic, and what a deployment that already knows its
  // own big endpoints should use.
  const browsePaths = new Set<string>((process.env.TIERLESS_BROWSE_SEED ?? "").split(",").map((p) => p.trim()).filter(Boolean));
  if (browsePaths.size) console.log(`tierless gateway: seeded browser-side (TIERLESS_BROWSE_SEED): ${[...browsePaths].join(" ")}`);
  /** Seconds this response may be reused with no network at all, per its own headers. */
  const freshFor = (h: Record<string, string> | undefined): number => {
    const cc = (h?.["cache-control"] ?? "").toLowerCase();
    if (/(?:^|,)\s*no-(?:store|cache)\s*(?:,|$)/.test(cc)) return 0;
    const m = /(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*(\d+)/.exec(cc);
    return m ? Number(m[1]) : 0;
  };
  // Every session open RIGHT NOW, so a path learned mid-run reaches them too. Without
  // this the hello is the only channel and the advisory only ever reaches sessions that
  // connect afterwards: measured on n8n, 3 sessions kept crossing a 12.9 MB catalogue the
  // gateway had already classified, 41% of that arm's session plaintext.
  const liveSessions = new Set<(msg: object) => void>();
  const declare = (p: string, why: string): void => {
    if (!p || browsePaths.has(p) || browsePaths.size >= MAX_DECLARED) return;
    browsePaths.add(p);
    console.log(`tierless gateway: ${p} ${why} — declaring browser-side (${liveSessions.size} live session(s) told)`);
    for (const push of liveSessions) push({ type: "browse", forceBrowser: [p] });
  };
  // DECLARE FROM HEADERS, not from the finished body. content-length and cache-control are
  // both known one round trip in, where the body can be tens of seconds away.
  classifyHeaders = (rawPath, h) => {
    const p = String(rawPath).split("?")[0].replace(/^https?:\/\/[^/]+/, "");
    const age = browseFresh ? freshFor({ "cache-control": h.get("cache-control") ?? "" }) : 0;
    if (age > 0) { declare(p, `is fresh for ${age}s (the browser cache serves repeats with no network)`); return; }
    const len = Number(h.get("content-length") ?? 0);
    if (browseOver > 0 && len > browseOver) declare(p, `reply is ${(len / 1e6).toFixed(1)} MB (content-length, TIERLESS_BROWSE_OVER=${browseOver})`);
  };
  // The body-length rule stays as the FALLBACK: a chunked or compressed reply carries no
  // content-length, and then completion is the only place the size is knowable.
  const exec: typeof logged = !(browseOver > 0 || browseFresh) ? logged : async (req) => {
    const v = await logged(req);
    if (req.name === "api.get") {
      const env = v as { body?: { text?: unknown }; headers?: Record<string, string> } | null;
      const t = env?.body?.text;
      const p = String((req.args ?? [])[0] ?? "").split("?")[0];
      const age = browseFresh ? freshFor(env?.headers) : 0;
      if (age > 0) declare(p, `is fresh for ${age}s (the browser cache serves repeats with no network)`);
      else if (browseOver > 0 && typeof t === "string" && t.length > browseOver) declare(p, `reply is ${(t.length / 1e6).toFixed(1)} MB plaintext (TIERLESS_BROWSE_OVER=${browseOver})`);
    }
    return v;
  };
  // --machines <dist-tierless>: host this build's compiled machines (the manifest the
  // vite plugin emits — the same resolution the plugin's own preview server performs).
  // Compiled APP modules (wire ids m:<hash>) resolve to ONE merged machine world
  // (docs/migrate-arm.md slice 3): a migrated store frame's dynamic call park must find
  // the service module's programs whatever module id the wire carries. Sessions gain a
  // `http.*` twin of the app's client (compiled class methods park there) and, when the
  // manifest names a twins bundle, session twin INSTANCES of the app's own classes.
  // Without the flag the gateway stays exec-only, exactly as before.
  const machinesDir = flag("--machines") || process.env.TIERLESS_MACHINES;
  const EXEC_ONLY = { PROGRAMS: {}, __unwind: () => false };
  let bundleFor: ((id: string) => unknown | Promise<unknown>) | null = null;
  let makeTwinsFn: ((o: { token: string | null; apiUrl: string; bearer: () => string | null }) => (cls: string, handle?: { state?: Record<string, unknown> }) => object | undefined) | undefined;
  if (machinesDir) {
    const pathMod = await import("node:path");
    const { pathToFileURL } = await import("node:url");
    const { bundleResolverFromManifest } = await import("tierless/server");
    const manifestPath = pathMod.join(machinesDir, "tierless.manifest.json");
    const fromManifest = await bundleResolverFromManifest(manifestPath) as (id: string) => unknown;
    const manifest = JSON.parse(readF(manifestPath, "utf8")) as { modules: Record<string, string>; twins?: string };
    let appMerged: { PROGRAMS: Record<string, unknown>; __unwind: unknown; __slots: Record<string, unknown> } | null | undefined;
    const mergedApp = async (): Promise<typeof appMerged> => {
      if (appMerged !== undefined) return appMerged;
      const merged = { PROGRAMS: {} as Record<string, unknown>, __unwind: null as unknown, __slots: {} as Record<string, unknown> };
      for (const id of Object.keys(manifest.modules)) {
        if (!id.startsWith("m:")) continue;
        const b = await fromManifest(id) as { PROGRAMS: Record<string, unknown>; __unwind: unknown; __slots?: Record<string, unknown> };
        Object.assign(merged.PROGRAMS, b.PROGRAMS);
        if (b.__slots) Object.assign(merged.__slots, b.__slots);
        if (!merged.__unwind) merged.__unwind = b.__unwind;
      }
      return (appMerged = merged.__unwind ? merged : null);
    };
    bundleFor = async (id: string) => {
      if (id.startsWith("m:")) { try { const m = await mergedApp(); if (m) return m; } catch { /* fall through */ } }
      try { return await fromManifest(id); } catch { return EXEC_ONLY; }
    };
    if (manifest.twins) {
      try {
        const mod = await import(pathToFileURL(pathMod.join(machinesDir, manifest.twins)).href) as { makeTwins?: typeof makeTwinsFn };
        if (typeof mod.makeTwins === "function") makeTwinsFn = mod.makeTwins;
      } catch { /* no twins bundle: chains dispatch home, correctness unchanged */ }
    }
  }
  const { httpResources, twinHttp } = machinesDir ? await import("tierless/adapt") : { httpResources: null, twinHttp: null } as never;
  // learned read-ahead: --record writes down what a test run's pages ask for,
  // --read-ahead serves by the rules `tierless learn` made of it
  const recordTo = flag("--record") || process.env.TIERLESS_RECORD, rulesFile = flag("--read-ahead") || process.env.TIERLESS_READ_AHEAD;
  if (recordTo && rulesFile) die("tierless gateway: --record writes down what pages ask for themselves; it can't be combined with --read-ahead");
  if (recordTo) writeFileSync(recordTo, "");
  let rules: ReadRules | undefined;
  if (rulesFile) {
    try { rules = JSON.parse(readF(rulesFile, "utf8")) as ReadRules; } catch { /* said below */ }
    if (![rules?.data, rules?.after, rules?.beside].every((x) => x && Object.values(x).every(Array.isArray))) die(`tierless gateway: ${rulesFile} holds no read-ahead rules (make them with \`tierless learn\`)`);
  }
  attachTierless(server, {
    bundle: (bundleFor ?? (EXEC_ONLY as never)) as never,
    wire,
    ...(recordTo ? { record: (r: object) => { appendF(recordTo, JSON.stringify(r) + "\n"); } } : {}),
    ...(rules ? { readAhead: rules } : {}),
    session: async (req) => {
      // websockets don't do CORS: loopback binding alone doesn't stop a hostile page the
      // developer happens to visit from reaching the backend through this exec bridge
      const origin = String(req.headers.origin || "");
      if (origins.length && !origins.includes(origin)) throw new Error("tierless gateway: origin not allowed: " + JSON.stringify(origin));
      // machine-hosting sessions: compiled class methods park http.* against a twin of
      // the app's client; api.* stays the gateway exec (authority-mediated when on)
      const execRouted: typeof exec = !machinesDir ? exec : (r) => (String(r.name).startsWith("http.") ? httpResources(twinHttp(backend, {}))(r as never) : exec(r));
      // the LATEST bearer this session's crossings carried. A header-auth app sends its
      // Authorization on every call, refreshed by its own client (keycloak-js), so this
      // stays current where an upgrade-time token would expire — and an app that only
      // gets its token after the socket opens (keycloak: preconnect precedes login) has
      // no upgrade token at all.
      let lastBearer: string | null = bearerFromUpgrade(req) ?? null;
      const sessionExec: typeof exec = !machinesDir ? exec : (r) => {
        for (const a of (r as { args?: unknown[] }).args ?? []) {
          const h = a && typeof a === "object" ? (a as { headers?: Record<string, unknown> }).headers : undefined;
          const v = h && (h.authorization ?? h.Authorization);
          if (typeof v === "string" && /^bearer /i.test(v)) lastBearer = v.slice(7);
        }
        return execRouted(r);
      };
      // Twins run the app's OWN client code server-side; anything that reads auth at
      // call time (a localStorage token behind a shim) needs THIS session's credential.
      // The browser offers it as the bearer subprotocol (it cannot set headers), so the
      // upgrade is where it lives. token: null here silently de-authenticated every
      // twin: vikunja's first-compiled refreshUserInfo migrated, getToken() returned
      // null on the twin, and the method early-returned — user settings never loaded,
      // 16 e2e failures that were first blamed on the compiler.
      const twins = makeTwinsFn ? makeTwinsFn({ token: bearerFromUpgrade(req) ?? null, apiUrl: backend, bearer: () => lastBearer }) : undefined;
      // browse advisory rides every hello (authority or not): paths learned oversize
      // since the gateway booted return to stock browser HTTP on later sessions
      const browse = browsePaths.size ? { forceBrowser: [...browsePaths] } : {};
      const onOpen = (sess: { push(msg: object): void }): void => {
        if (req.socket.destroyed) return;                          // gone while its hello was made
        liveSessions.add(sess.push);
        req.socket.once("close", () => { liveSessions.delete(sess.push); });
      };
      return authority
        // TIERLESS_PREBOOT=0: the ablation arm — manifest configured, pre-fetch off
        ? { exec: sessionExec, onOpen, ...(twins ? { twins } : {}), hello: { ...await authority.hello(String(req.headers.cookie || ""), { auth: upgradeSeal, preboot: prebootPaths.length > 0 && process.env.TIERLESS_PREBOOT !== "0" }), ...browse } }
        : { exec: sessionExec, onOpen, ...(twins ? { twins } : {}), ...(browsePaths.size ? { hello: browse } : {}) };
    },
  });
  // print the BOUND port (--port 0 lets a harness pick a free one and parse it back)
  server.listen(port, host, () => console.log(`tierless gateway ${host}:${(server.address() as { port: number }).port} -> ${backend}${authority ? " (cookie authority)" : ""}${wire ? " (wire truth)" : ""}${recordTo ? ` (recording to ${recordTo})` : ""}${rules ? ` (reading ahead by ${rulesFile})` : ""}`));
} else if (cmd === "learn") {
  const [record, out] = rest;
  if (!record || !out) die(usage);
  const { learnReads } = await import("tierless/read-ahead");
  const records = readFileSync(record, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as RequestRecord);
  if (!records.length) die(`tierless learn: ${record} holds no requests. Did the tests' pages reach the gateway that wrote it, and are they built with this version of Tierless?`);
  const rules = learnReads(records), reads = new Set(Object.values(rules.after).flat()), kinds = new Set(Object.keys(rules.after).map((k) => k.split(" @")[0]));
  writeFileSync(out, JSON.stringify(rules, null, 1) + "\n");
  console.log(`${records.length} requests on ${new Set(records.map((r) => r.s)).size} page loads, ${records.filter((r) => r.prompted).length} after a user action or news: ${reads.size} reads to make after ${kinds.size} kinds of request, written to ${out}`);
} else if (cmd === "api") {
  const [file] = rest;
  if (!file) die(usage);
  const api = await loadService(file);                            // an endpoint without authorize throws right here
  const fns = api.fns();
  console.log(`${file} — ${fns.length} endpoints, every one authorized at load time:\n`);
  for (const f of fns) console.log(`  ${f.authorize.padEnd(8)} ${f.name}`);
  console.log(`\nOK — the service ships: no endpoint without an explicit authorize.`);
} else if (cmd === "types") {
  const [file, out] = rest;
  if (!file) die(usage);
  const api = await loadService(file);
  const sigs = serviceSignatures(readFileSync(file, "utf8"));
  const fns: { name: string; authorize: string }[] = api.fns();
  const rets = serviceReturnTypes(path.resolve(file));
  const assemble = (): string => {
    const lines = fns.map((f) => {
      const s = sigs.get(f.name);
      return `  /** authorize: ${f.authorize} */\n  ${f.name}(${s ? paramList(s) : "...args: any[]"}): ${rets.get(f.name) || "any"};`;
    });
    return `// GENERATED by \`tierless types ${file}\` — the api surface a mix module calls.\ndeclare const api: {\n${lines.join("\n")}\n};\n`;
  };
  for (const name of invalidReturnTypes(assemble(), fns)) rets.delete(name);   // a type the standalone d.ts can't express -> honest any
  const dts = assemble();
  if (out) { writeFileSync(out, dts); console.log("wrote " + out); } else process.stdout.write(dts);
} else {
  die(usage, cmd === "--help" || cmd === undefined ? 0 : 2);
}

// Probe: the TypeScript surface. Every public entry ships a hand-written .d.ts wired
// through the exports map. tsc type-checks a consumer fixture that exercises the main
// surfaces — and a deliberate misuse must FAIL, proving the types are load-bearing
// rather than any-soup.
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { makeCounter } from "../lib/check.mts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const dir = join(ROOT, "test", ".types-fixture");
mkdirSync(dir, { recursive: true });
const { check, counts } = makeCounter();
const tsc = (files: string[]) => spawnSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"),
  "--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "es2022",
  "--types", "node", ...files], { cwd: ROOT, encoding: "utf8" });

console.log("Probe: the TypeScript surface — every entry typed through the exports map\n");

writeFileSync(join(dir, "ok.ts"), `
import { makeHost, answerWith, type Bundle, type Host } from "tierless";
import { makePump, initialStack } from "tierless/runtime";
import { attachTierless, serveApp, WS_PATH, DEFAULT_MAX_CONNECTIONS } from "tierless/server";
import { connect, bindActions, configureTierless } from "tierless/browser";
import { useAction, type ActionStatus } from "tierless/react";
import tierlessPlugin from "tierless/vite";
import { defineApi, PUBLIC, DENY, JwtApi, startSidecar, makeApiExec, sidecarMain } from "tierless/api";
import { compile, analyze, DEFAULT_RESOURCES } from "tierless/compiler";
import { encodeWireBinary, decodeWireBinary } from "tierless/wire";
import { makePeer, wsPort, onEvent, encodeMessage, decodeMessage } from "tierless/transport";
import { encodeGraph, decodeGraph, isHandle, approxExceeds, GLOBALS } from "tierless/graph";
import { hashOf, ContentStore, newPeerView } from "tierless/content";
import { Heap, Channel } from "tierless/fetch";
import {
  makeDeltaSession, encodeDelta, applyDelta,
  makeTrackedSession, touch, planDelta, encodeDeltaTracked, applyDeltaTracked,
  adoptBaseline, subForFullWire, exciseForCapture,
  openSnapshot, diffSnapshot, wholeSnapshot, applySnapshot, dirtySnapshot,
} from "tierless/delta";
import { makeTier, encodeWire, decodeWire, wireHandles, writeBack, commitWrite, makeCoherentHost } from "tierless/heap";
import { makeLruStore, makeUnboundedStore, DEFAULT_CACHE_BYTES, type Store, type MaybePromise } from "tierless/store";
import { makeCoherence, usesHeap, type Coherence } from "tierless/coherence";
import { recordRequests, learnReads, readAhead, type ReadRules, type RequestRecord } from "tierless/read-ahead";

const bundle: Bundle = { PROGRAMS: {}, __unwind: () => false };
const pump = makePump(bundle);
void pump(initialStack("App"), (t) => t === "server", async () => 1);
const host = makeHost({ bundle, tier: "server", exec: () => 0 });
void host.call;
void answerWith; void WS_PATH;
const attached = attachTierless({} as any, { bundle, tier: "server", session: async () => ({ exec: async () => 1 }) });
void attached.close();
serveApp({ bundle, session: async () => ({ exec: async () => 1 }), maxConnections: DEFAULT_MAX_CONNECTIONS }).then((a) => { void a.port; a.close(); });
const conn = connect({ url: "ws://x", bundle });
void conn.call("f", [1]);
const regHost: Host = conn.register("m2", bundle);   // register() returns Host, not unknown (the old .d.ts's declared return)
void regHost.pump;
void bindActions(bundle, { module: "m" }); void configureTierless({});
const a = useAction((x: number) => Promise.resolve(x + 1));
void a.run(2); const r: boolean = a.running; void r;
const s: ActionStatus = a.status;   // only compiles if status is the real union, not widened to plain string
void s;
const plugin = tierlessPlugin({ api: "./api.server.mjs" });
void plugin.transform("code", "id");
const def = defineApi((api) => ({
  login: { authorize: PUBLIC, run: () => api.issue({ sub: "u" }, 60) },
  drop: { authorize: DENY, run: () => 1 },
  add: { authorize: (p) => p != null, run: (args, p) => p && p.sub },
}), { maxArgsBytes: 1024 });
const j: JwtApi = def.create("secret");
void j.fns(); void startSidecar; void makeApiExec; void sidecarMain;
void (async () => {
  const hr = await j.handle({ name: "login", args: [] });
  if (hr.ok) void hr.value; else void hr.error;   // HandleResult is a real discriminated union, not {ok,value,error} all-optional
  void j.handle(null); void j.handle(undefined);  // call is defensively nullable — arrives untrusted over the sidecar pipe
})();
const auditEntries = j.audit();
void auditEntries[0]?.who;
const { code, meta } = compile("function f(){}", { resources: { db: "server" } });
void code; void meta.exported;
void analyze("function f(){}"); void DEFAULT_RESOURCES.api;
const wbin = encodeWireBinary([{ fn: "F", pc: 0, x: 1 }], { op: "start", tier: "server", name: "x", args: [1] });   // op:"start", not "resource" — must NOT require the ResourceRequest literal
const wbout = decodeWireBinary(wbin);
void wbout.stack;
if (wbout.request && wbout.request.op === "start") void 0;   // only compiles if request.op is string, not pinned to the "resource" literal
const msgBytes = encodeMessage({ hello: 1 }, new Uint8Array([1, 2]));
void decodeMessage(msgBytes).obj;
const port = wsPort({ binaryType: "", send() {}, close() {}, on() {} });
void port.onMessage(() => {});
const rpcPeer = makePeer(port);
void rpcPeer.request({ a: 1 });
onEvent({ on: () => {} }, "open", () => {});   // was entirely missing from the old hand-written .d.ts
const g = encodeGraph([1, { a: 1 }]);
const back = decodeGraph(g);
void isHandle(back[0]); void approxExceeds(back, 1000);
const mathRef = GLOBALS.Math;   // only compiles if GLOBALS is the real object literal, not Map<string, unknown>
void mathRef;
const store = new ContentStore();
const h = store.register({ a: 1 });
void store.get(h); void store.has(h); void store.hashFor({ a: 1 });
const peer = newPeerView(); peer.add(h); peer.add(h, 512);   // 0-arg factory returning the peer's mirror (a ContentStore), not newPeerView(store); size optional
void hashOf({ a: 1 });
const heap = new Heap("t1");
const handle = heap.put({ a: 1 }); void heap.get(handle.id); void heap.version(handle.id); heap.drop(handle.id);
void new Channel({ t1: { heap } });
const dA = makeDeltaSession("server");
const dStack = [{ fn: "F", pc: 0, x: 1 }];
const denc = encodeDelta(dA, dStack, null);
void applyDelta(makeDeltaSession("z"), denc.bytes);
const dB = makeTrackedSession("browser");
const tenc = encodeDeltaTracked(dB, dStack, null, { exact: true });
void applyDeltaTracked(makeTrackedSession("z"), tenc.bytes);
void touch(dB, { n: 1 }, dStack[0]);          // variadic — must accept 2+ objects, not just 1
adoptBaseline(dB, dStack, null);
planDelta(dB, dStack, null).commit();
const rebuilt = subForFullWire(dB, dStack, null);
void rebuilt.stack; void rebuilt.request;
exciseForCapture(dB, dStack, null, { id: "server", heapPut: () => "h1" }, 1024);
const snap = openSnapshot("server", { a: 1 });
const isDirty: boolean = dirtySnapshot(snap, { a: 2 }); void isDirty;   // the pure query — no baseline advance
void diffSnapshot(snap, { a: 2 }).byteLength;
const wholeBytes = wholeSnapshot(snap, { a: 1 });
void applySnapshot("server", { a: 1 }, wholeBytes);
const hTier = makeTier("server");
const hWire = encodeWire(dStack, null, { tier: hTier, threshold: 8192 });
const hDecoded = decodeWire(hWire);
void hDecoded.stack; void hDecoded.request;
const hHandles = wireHandles(hWire); if (hHandles.length) void hHandles[0].owner;
const hHandle = hTier.heap.put({ big: true });
const wb = writeBack(hTier.heap, hHandle.id, hTier.heap.version(hHandle.id), { big: false });
void wb.ok; void wb.version;
const hChannel = new Channel({ [hTier.id]: { heap: hTier.heap } });
const cw = commitWrite(hChannel, hHandle, (copy) => { void copy; }, { tries: 3 });
void cw.ok; void cw.tries;
const chost = makeCoherentHost(hTier, hChannel);
void chost.stats.fetches; void chost.deref(hHandle); void chost.writeBack({});
const lru: Store<{ version: number; copy: unknown }> = makeLruStore({ max: 4096 });   // default unit weight -> a count cap
const byteLru = makeLruStore<{ bytes: number }>({ max: DEFAULT_CACHE_BYTES, weigh: (e) => e.bytes });   // a memory budget
void lru.get("x"); void lru.set("x", { version: 1, copy: 1 }); void lru.evict("x"); void byteLru;
const mp: MaybePromise<number> = Promise.resolve(1); void mp;   // the store contract is possibly-async by design
void makeUnboundedStore<number>();                                        // the non-evicting default, also public
void makeCoherentHost(hTier, hChannel, { cache: lru });                   // per-namespace policy: the cache store is injectable
const coh: Coherence = makeCoherence("server");                           // the live-path §5 coherence (excision + deref/write-back over the socket)
void coh.encodeOpts("sid-1"); void coh.owns("@writeback"); void coh.stats.wholeWrites; void coh.release("sid-1"); void usesHeap(bundle);
const seen: RequestRecord[] = [];
const learned: ReadRules = learnReads(seen);                              // a test run's records -> which reads follow which
// @ts-expect-error — nothing to configure
learnReads(seen, { loads: 1 });
void recordRequests(() => 1, (r) => { seen.push(r); }); readAhead(() => 1, learned, rpcPeer, (path, waited) => { path.trim(); waited?.toFixed(); }).changed();
`);
const ok = tsc([join("test", ".types-fixture", "ok.ts")]);
check("a consumer exercising every main entry type-checks under --strict", ok.status === 0, (ok.stdout || "").split("\n").slice(0, 3).join(" | "));

// Each misuse carries its OWN `@ts-expect-error`, so tsc compiles cleanly ONLY if every one of them
// still errors: if any single guard regresses (the line starts type-checking), its directive becomes
// unused and tsc fails — per-line coverage, not "at least one of seven errored somewhere".
writeFileSync(join(dir, "bad.ts"), `
import { useAction } from "tierless/react";
import { defineApi, PUBLIC } from "tierless/api";
import { ContentStore } from "tierless/content";
import { Heap } from "tierless/fetch";
import { exciseForCapture, makeTrackedSession } from "tierless/delta";
import { makeTier } from "tierless/heap";
import { Api } from "tierless/api";
// @ts-expect-error useAction takes an action function, not a string
useAction("not a function");
// @ts-expect-error an endpoint spec has no 'extra' property (excess-property check)
defineApi({ leak: { authorize: PUBLIC, run: () => 1, extra: true } });
// @ts-expect-error no such method — the real one is get()
new ContentStore().resolve("x");
// @ts-expect-error the real constructor takes a string tierId, not a number
new Heap(42);
// @ts-expect-error missing the required tier argument (4th) — no default
exciseForCapture(makeTrackedSession("x"), [{ fn: "F", pc: 0 }], null);
// @ts-expect-error the real function takes 1 argument (id); there is no options param
makeTier("server", {});
// @ts-expect-error _fns is private — must not be reachable from outside the class
void new Api()._fns;
`);
const bad = tsc([join("test", ".types-fixture", "bad.ts")]);
check("every one of the 7 deliberate misuses is individually rejected (a @ts-expect-error per line — tsc fails if ANY one silently type-checks)", bad.status === 0, (bad.stdout || "").split("\n").slice(0, 5).join(" | "));

const { pass, fail } = counts();
const okAll = fail === 0;
console.log(okAll
  ? `\nOK — the public surface is typed end to end: every exports-map entry resolves a declaration under strict nodenext, and misuse is rejected (${pass} checks)`
  : `\nFAILED (${pass} passed, ${fail} failed)`);
process.exit(okAll ? 0 : 1);

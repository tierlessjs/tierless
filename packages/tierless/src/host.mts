// Tierless — the session host. One small, browser-safe core that assembles the pieces
// every tier needs to carry live continuations: the pump (runtime.mjs), the binary wire
// (wire-binary.mjs), and the peer RPC (transport.mjs). Both tiers use the SAME host —
// only `tier` and `exec` differ — and the protocol is symmetric, so a session started on
// either side bounces freely between them.
//
// Protocol (all payloads may carry extra routing fields via `meta`, e.g. { module }):
//   → { type: "start", entry, ...meta }  bin: wire([], { args })     start entry(...args) HERE
//   → { type: "resume", ...meta }        bin: wire(stack, request)   continue this stack HERE
//   ← { type: "done", value } | { type: "suspend" } + bin | { type: "error", message }
//
// The host is STATELESS per message — the continuation carries all session state — so any
// number of sessions can be in flight on one peer concurrently; the transport's
// correlation ids keep their bounces apart.
import { makePump, initialStack, hydrateViews, twinDelta, viewDelta, type TrackedView } from "./runtime.mjs";
import { isCompiledFn, applyDeltas, type ContentStoreView, type ContentPeerView } from "./graph.mjs";
import { encodeWireBinary, decodeWireBinary, encodeArgs, decodeArgs } from "./wire-binary.mjs";
import { RawJsonBody, RAW_TEXT } from "./transport.mjs";
import { makeRecorder, decide, siteKey, argFeatures, type RecorderOpts, type Recorder, type Profile } from "./trace.mjs";
import { DEREF_TIER, usesHeap, type Coherence } from "./coherence.mjs";
import type { EncodeOptions } from "./graph.mjs";
import type { Bundle, Frame, Exec, ResourceRequest, PumpRequest, Peer, Host, HostReply, Pump, TwinDelta } from "./types.mjs";

const isRecorder = (t: RecorderOpts | Recorder): t is Recorder => typeof (t as Recorder).ship === "function";

export type { Bundle, Frame, MachineResult, ResourceRequest, HomePark, PumpRequest, Exec, Peer, Host } from "./types.mjs";
export type { Coherence } from "./coherence.mjs";

// What settle()/step() work with — the value a Pump's promise resolves to. Named here so
// it isn't spelled out three times.
type PumpResult = Awaited<ReturnType<Pump>>;

export interface MakeHostOpts {
  bundle: Bundle;
  tier: string;
  exec: Exec;
  owns?: (tier: string) => boolean;
  meta?: Record<string, unknown>;
  /** Observes every §5 HOME PARK a migrated-in step ends at — the stack's top frame and
   *  the slot (or sync call) that sent it home — to see where runs still return. */
  onPark?: (park: { fn: string; pc: number; name: string; tier: string; stack: string[] }) => void;
  /** Trace recording (trajectory design §3): head-sampled per run, the flag rides the
   *  continuation itself (F0.__trace), records stream to the sink. Absent = zero cost.
   *  Pass a pre-built Recorder to keep a handle on it (e.g. its `dropped` counter). */
  trace?: RecorderOpts | Recorder;
  /** §5 heap coherence for this connection (excision, deref and CAS write-back over the
   *  socket, bounded cache). Applied PER BUNDLE: it takes effect only when this host's
   *  bundle was compiled for the heap (--auto-deref/--auto-writeback — excision without
   *  the compiled guards would hand the machine a handle where it expects data), so the
   *  same connection-wide coherence can be passed to every module-host on a socket and
   *  only the heap-compiled ones excise and service §5 ops. */
  coherence?: Coherence;
  /** Session twin registry for dynamic call parks (docs/migrate-arm.md slice 3):
   *  class-stamped handles resolve to LOCAL instances here. Opt-in per class; key on
   *  `handle` (owner + heap id) when instances are stateful — see PumpOpts.twins. */
  twins?: (cls: string, handle?: { id: string; owner: string; path?: string[]; state?: Record<string, unknown> }) => object | undefined;
  /** The migrate arm's per-value size limit (bytes, approximate): a value over it crosses
   *  as a §5 handle instead of by copy — the engine's move-the-data-or-the-stack choice.
   *  Default 8192 (wire-binary). */
  threshold?: number;
  /** Views by content for this connection (docs/migrate-arm.md "views by content"): what
   *  the peer holds of ours (`peer`) and what we hold of the peer's (`store`), one pair per
   *  socket shared by every module-host on it — each side's pair mirrors the other's. */
  content?: { store: ContentStoreView; peer: ContentPeerView };
  /** §6 placement for the full-tierless drive path (docs/migrate-arm.md "§6 decide"):
   *  at each park the driver prices fetch-vs-migrate from the LOCKED profile — migrate
   *  ships the whole continuation (type:"resume"), fetch pulls just the value
   *  (type:"exec", the fetch arm) and pumps on at home. Absent, or a cold/unpriced site,
   *  keeps the pre-§6 floor: always migrate. Loaded per the run protocol (docs/corpus.md);
   *  comparison runs pass a locked profile, profiling runs pass none (they trace migrates). */
  placement?: { profile: Profile | null; mode?: "greedy" | "trajectory"; stability?: number };
}

// OWNERSHIP scan — the generic half of request pinning (a resource family adds its
// declared pins via opts.pins, e.g. axios's responseType:"blob"). A request is pinned
// when its args close over values whose identity or effects belong to THIS tier:
// functions (their effect lives in this heap), host objects (FormData/Blob wrap this
// tier's memory). Plain data — INCLUDING prototyped model instances, which axios itself
// would JSON-serialize — crosses structurally, exactly as it would have gone on the
// wire anyway. NOT a serializability test: that is a codec capability, changes with the
// codec, and can't see semantic pins at all. Depth-limited: pathological values pin
// (fail closed), never hang.
// `stubsOk`: a compiled sync closure (graph.mts isCompiledFn) is a VALUE the codec ships
// with its caps, so inside a migrating stack it owns nothing; a resource REQUEST's args
// still pin on it — a foreign exec can't run it.
function ownsValues(v: unknown, depth = 0, stubsOk = false): boolean {
  if (depth > 6) return true;
  if (v === null || v === undefined) return false;
  const t = typeof v;
  if (t === "function") return !(stubsOk && isCompiledFn(v));
  if (t === "symbol") return true;
  if (t !== "object") return false;
  if (typeof FormData !== "undefined" && v instanceof FormData) return true;
  if (typeof Blob !== "undefined" && v instanceof Blob) return true;
  if (v instanceof Date || v instanceof Uint8Array) return false;
  if (Array.isArray(v)) return v.some((x) => ownsValues(x, depth + 1, stubsOk));
  // the graph codec descends Maps and Sets, so owned values hide in them too
  // (Object.values sees neither); Map KEYS cross as well
  if (v instanceof Map) return [...v.entries()].some(([k, x]) => ownsValues(k, depth + 1, stubsOk) || ownsValues(x, depth + 1, stubsOk));
  if (v instanceof Set) return [...v].some((x) => ownsValues(x, depth + 1, stubsOk));
  return Object.values(v as object).some((x) => ownsValues(x, depth + 1, stubsOk));   // own enumerable props — what crosses; prototypes stay home like axios's JSON pass
}

// The migrate arm's §5 excision predicate (docs/migrate-arm.md): consulted per VALUE while
// the codec walks a shipping stack. Containers return false — the walk descends and each
// element decides for itself — so one owned element doesn't park a whole args array.
// Prototyped instances excise as units even when their data would serialize: crossing
// structurally would hand back a prototype-stripped copy, and a later segment that touches
// the slot must see the SAME object (the stop rule guarantees that touch happens at home).
export function ownedUnit(v: unknown): boolean {
  if (typeof v === "function") return !isCompiledFn(v);
  if (v === null || typeof v !== "object") return false;
  if (Array.isArray(v) || v instanceof Map || v instanceof Set) return false;
  if (v instanceof Date || v instanceof Uint8Array) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return true;
  return ownsValues(v, 0, true);
}

let nextSid = 1;

const TE = new TextEncoder();
const TD = new TextDecoder();

export function makeHost({ bundle, tier, exec, owns, meta = {}, trace, coherence: coherenceIn, twins, placement, threshold, content, onPark }: MakeHostOpts): Host {
  const placeProfile = placement?.profile ?? null;
  const placeMode = placement?.mode ?? "trajectory";
  const placeStability = placement?.stability ?? 0.9;
  const pump = makePump(bundle, { twins });
  // a shipped closure invoked natively off its tier runs its program through the pump's
  // synchronous runner (runtime.mts runSync)
  const programs = (name: string): ((caps: unknown, args: unknown[]) => unknown) | undefined => (bundle.PROGRAMS[name] ? (caps, args) => pump.runSync(name, [caps, ...args]) : undefined);
  const dopts = { programs, ...(content ? { content } : {}) };
  const coherence = coherenceIn && usesHeap(bundle) ? coherenceIn : undefined;   // per-bundle gate (see MakeHostOpts.coherence)
  const ownsBase: (tier: string) => boolean = owns || ((t) => t === tier);
  // The host also owns the heap pseudo-tiers ("@deref"/"@writeback"): a handle read or a
  // mutation's propagation is serviced HERE (this tier), never migrated.
  const ownsHere: (tier: string) => boolean = coherence ? ((t) => ownsBase(t) || coherence.owns(t)) : ownsBase;
  const encOpts = (sid: string): EncodeOptions => ({ ...(coherence ? coherence.encodeOpts(sid) : {}), ...(content ? { content } : {}) });
  // pricing a migrate (drive, below) encodes a frame that may never ship: it reads what the
  // peer holds by content and records nothing — the frame that ships does
  const priceOpts = (sid: string): EncodeOptions => ({ ...encOpts(sid), ...(content ? { content: { store: content.store, peer: { has: (h: string) => content.peer.has(h), add: () => {} } } } : {}) });
  const rec: Recorder | null = trace ? (isRecorder(trace) ? trace : makeRecorder(trace)) : null;
  // programs the peer refused to run (runLocal): a stack through any of them is not offered
  // again (a machine that did not load there lacks all of its module's programs; each is
  // learned from at most one refused crossing)
  const refusedFns = new Set<string>();
  const refusedStack = (st: Frame[]): boolean => refusedFns.size > 0 && st.some((f) => refusedFns.has(f.fn));

  // The exec the pump runs, bound to the peer the current message rides: an "@deref" is a
  // coherent fetch back over `peer` on a cache miss; an "@writeback" proposes the mutated
  // snapshot to its owner over `peer` under an optimistic CAS. Every other owned resource
  // goes to the app exec. With no coherence this is just the app exec.
  const execOn: (peer: Peer | undefined) => Exec = coherence
    ? (peer) => (req) => (coherence.owns(req.tier)
        ? (req.tier === DEREF_TIER ? coherence.deref(peer as Peer, req.args[0]) : coherence.writeBack(peer as Peer, req.args[0]))
        : exec(req))
    : () => exec;

  // A traced run measures every resource touch (site + argument features + result size —
  // the ordered sequence the trajectory profile is built from). Only when a recorder is
  // configured does the exec get wrapped; the wrapper itself no-ops on untraced stacks.
  const execFor = (peer: Peer | undefined, stack: Frame[]): Exec => {
    const base = execOn(peer);
    return !rec ? base : async (req) => { const v = await base(req); rec.res(stack, req, v); return v; };
  };
  // A traced stack's flag is captured BEFORE pumping: a finished pump has popped every
  // frame, so the end marker needs the flag held aside. Untraced stacks pump exactly as before.
  // `carry`, when given, is a fetched value (or error) to inject AT the resume park: the
  // pump's first exec call returns it instead of servicing — the drive-path fetch arm's
  // re-pump, the mirror of runLocal's onceExec (host.mts fetch arm below).
  const runPump = async (peer: Peer | undefined, stack: Frame[], incoming: ResourceRequest | null = null, sink?: { twinDelta(d: import("./types.mjs").TwinDelta): void }, carry?: { value: unknown } | { error: unknown }): Promise<PumpResult> => {
    const flag = rec ? rec.flagOf(stack) : null;
    const base = execFor(peer, stack);
    let c = carry;
    const ex: Exec = c ? (r) => { if (c) { const cc = c; c = undefined; if ("error" in cc) throw cc.error; return cc.value; } return base(r); } : base;
    const res = await pump(stack, ownsHere, ex, incoming, sink);
    if (res.done) rec?.end(flag, "done");
    return res;
  };
  // The continuation is about to cross: the recorder bumps the stack-carried counters,
  // encodes, and records the site with the REAL shipped bytes. The shipped host always
  // migrates today; a §6 driver records its actual choice itself.
  const ship = (sid: string, res: Extract<PumpResult, { done: false }>, deltas: TwinDelta[]): Uint8Array =>
    rec ? rec.ship(res.stack, res.request, () => encodeWireBinary(res.stack, res.request, { ...encOpts(sid), deltas }), "migrate")
        : encodeWireBinary(res.stack, res.request, { ...encOpts(sid), deltas });
  // the writes a step made to views of the peer's objects (runtime.mts viewDelta): they
  // ride the reply's graph and land on the live objects as the peer decodes it
  const viewDeltas = (views: TrackedView[]): TwinDelta[] => views.map(viewDelta).filter((d): d is TwinDelta => d !== null);

  // Interpret a peer reply: done -> final value; suspend -> pump the migrated stack here
  // (which may end done, or park at another foreign resource for the caller to bounce).
  async function settle(peer: Peer, { obj: reply, bin }: { obj: HostReply; bin: Uint8Array | null }): Promise<PumpResult> {
    if (reply.type === "error" || reply.type === "refused") throw new Error(reply.message);   // the drive path has no fetch arm to fall back on
    if (reply.type === "done") return { done: true, value: reply.value };
    const { stack, request } = decodeWireBinary(bin!, dopts);
    return runPump(peer, stack as Frame[], request as ResourceRequest | null);   // a "suspend" reply's bin always decodes to what the sender's PumpResult shipped — a real continuation stack + ResourceRequest
  }

  // Bounce a local result with the peer until the session completes: every time the
  // continuation parks at a foreign resource, ship it; every time it comes back, pump it.
  // `sid` names this continuation on both sides: every §5 local it excises (here and on
  // the answering side, which reads sid from the payload) is tagged with it, and released
  // when the drive settles — the owner heap stays flat across sequential sessions instead
  // of accumulating every session's excisions until disconnect.
  async function drive(peer: Peer, sid: string, res: PumpResult): Promise<unknown> {
    while (!res.done) {
      const cur = res;                    // narrowed & const — survives the awaits below
      const req = cur.request;
      // §6 decide (docs/migrate-arm.md): a data-resource park may FETCH just the value
      // instead of shipping the whole continuation, when the profile prices it cheaper. A
      // §5 home park and a cold/unpriced site both keep the floor — migrate. Price on the
      // REAL shipped bytes (encode once; the migrate branch reuses them).
      let wire: Uint8Array | null = null;
      let fetchIt = false;
      if (placeProfile && req.op === "resource") {
        const top = cur.stack[cur.stack.length - 1];
        wire = encodeWireBinary(cur.stack, req, priceOpts(sid));
        fetchIt = decide(wire.length, siteKey(top.fn, top.pc, req.name), placeProfile, { mode: placeMode, stability: placeStability, argFeatures: argFeatures(req.args) }).choice === "fetch";
        if (content) wire = null;   // priced read-only: the migrate branch encodes the frame it ships
      }
      if (fetchIt) {
        // the fetch arm: pull only (name, args) over the peer, resume the stack HERE with
        // the value — errors re-enter the machine's service() path exactly as a migrate would.
        let carry: { value: unknown } | { error: unknown };
        try { carry = { value: await execOver(peer, req as ResourceRequest, meta) }; }
        catch (e) { carry = { error: e }; }
        res = await runPump(peer, cur.stack, req as ResourceRequest, undefined, carry);
      } else {
        const shipped = rec ? rec.ship(cur.stack, req, () => wire ?? encodeWireBinary(cur.stack, req, encOpts(sid)), "migrate")
                            : (wire ?? encodeWireBinary(cur.stack, req, encOpts(sid)));
        res = await settle(peer, await peer.request({ type: "resume", sid, ...meta }, shipped));
      }
    }
    return res.value;
  }

  // A continuation settled (value or error): free the §5 masters it excised, on both sides.
  const finish = (peer: Peer, sid: string): void => {
    if (coherence) { coherence.release(sid); coherence.releaseRemote(peer, sid); }
  };

  // Serve one migrated-in step: pump from where the peer left off, reply done/suspend.
  // `peer` is the socket the step arrived on — §5 derefs/write-backs go back over it; the
  // payload's sid tags any locals this step excises, released by the starter's completion.
  async function step(peer: Peer | undefined, sid: string, stack: Frame[], incoming: ResourceRequest | null): Promise<{ obj: HostReply; bin?: Uint8Array }> {
    const flag = rec ? rec.flagOf(stack) : null;
    // twin calls' state changes ride the reply home (docs/migrate-arm.md "twins and
    // correctness"): the home tier applies them to the live instances before the
    // awaiting code resumes — read-your-writes without an extra crossing
    const twinDeltas: TwinDelta[] = [];
    const sink = { twinDelta: (d: TwinDelta) => twinDeltas.push(d) };
    // borrowed members with a twin here become the twin (hydrateViews); their changes
    // are diffed once, at the reply, since plain code may have called them anywhere.
    // Value twins (a shipped closure's instance) are tracked the same way, twins registry or not.
    const { twins: wet, views } = hydrateViews(stack, twins ?? (() => undefined));
    const carry = (): { twinDeltas?: TwinDelta[] } => {
      for (const { twin, where, pre } of wet.splice(0)) { const d = twinDelta(pre, twin, where); if (d) twinDeltas.push(d); }
      return twinDeltas.length ? { twinDeltas } : {};
    };
    // a done or error reply has no stack to ship: the views' writes ride a graph of their own
    const binOf = (deltas: TwinDelta[]): { bin?: Uint8Array } => (deltas.length ? { bin: encodeWireBinary([], null, { ...encOpts(sid), deltas }) } : {});
    try {
      const res = await runPump(peer, stack, incoming, sink);
      const deltas = viewDeltas(views);
      if (res.done) return { obj: { type: "done", value: res.value, ...carry() }, ...binOf(deltas) };
      if (onPark && res.request.op === "home") { const t = res.stack[res.stack.length - 1]; onPark({ fn: t.fn, pc: t.pc, name: res.request.name, tier: res.request.tier, stack: res.stack.map((f) => f.fn + "@" + f.pc) }); }
      return { obj: { type: "suspend", ...carry() }, bin: ship(sid, res, deltas) };
    } catch (e: any) {
      rec?.end(flag, "error");
      // error replies carry twin deltas too: mutations made before an uncaught throw
      // are real (plain JS keeps them) and the home instances must converge
      return { obj: { type: "error", message: String((e && e.message) || e), ...carry() }, ...binOf(viewDeltas(views)) };
    }
  }

  const newSid = (): string => tier + "#" + nextSid++;   // starter-side unique; tiers differ, so two starters on one socket can't collide

  const host: Host = {
    pump,
    // Start entry(...args) on THIS tier and drive it to completion with the peer.
    run: async (peer, entry, args = [], opts = {}) => {
      const sid = newSid();
      const stack = initialStack(entry, args);
      const id = rec?.spawn(entry, opts.trace);
      if (id) rec!.stamp(stack, id);
      try { return await drive(peer, sid, await runPump(peer, stack)); }
      finally { finish(peer, sid); }
    },
    // Ask the PEER to start entry(...args) over there; service any bounces back here. The
    // trace decision is made HERE at spawn; no stack exists yet, so the flag rides the
    // start payload for exactly this one message — handleStart stamps it into the root
    // frame it builds, and it is stack-carried thereafter.
    call: async (peer, entry, args = [], opts = {}) => {
      const sid = newSid();
      const id = rec?.spawn(entry, opts.trace);
      try { return await drive(peer, sid, await settle(peer, await peer.request({ type: "start", entry, sid, ...(id ? { __trace: id } : {}), ...meta }, encodeArgs(args)))); }
      finally { finish(peer, sid); }
    },
    // The FETCH arm: the stack stays HERE for the whole run; a park at a foreign resource
    // sends only (name, args) and resumes with the value. Errors re-enter through the
    // pump's service() path, so the compiled code's own try/catch/finally see them. The
    // frame never serializes — compiled class methods (whose arg 0 is a live instance,
    // often a reactive proxy) run on this path, mutating the real object in place.
    // A request whose ARGS can't serialize (FormData, a progress callback in the config)
    // is intrinsically local: it executes here through opts.exec — the runtime mirror of
    // the axios adapter's pinned() test, with serializability itself as the signal.
    // opts.migrate flips a park to the MIGRATE arm (docs/migrate-arm.md): ship the whole
    // continuation to the resource's tier, run the chain there, come home by the stop rule.
    // (No trace recording yet: the recorder prices shipped stacks; fetch-hop records land
    // with the §6 decide-loop integration.)
    runLocal: async (peer, entry, args = [], opts = {}) => {
      // map/exec receive the PARKED TOP FRAME too: with nested machines (a store method
      // calling service methods), the instance that owns a park is that frame's args[0],
      // not the run's own arg 0 — interceptor chains and pinned fallbacks must follow it.
      const { exec: overrideExec, pins, map, migrate } = opts as { exec?: (req: ResourceRequest, frame?: Frame) => unknown; pins?: (req: ResourceRequest) => boolean; map?: (req: ResourceRequest, frame?: Frame) => ResourceRequest | null | Promise<ResourceRequest | null>; migrate?: (req: ResourceRequest, site: { fn: string; pc: number; entry?: string }) => boolean | Promise<boolean> };
      const baseExec = execOn(peer);
      const localExec: Exec = overrideExec ? (r) => overrideExec(r, stack[stack.length - 1]) : baseExec;
      const sid = newSid();
      let stack = initialStack(entry, args);
      // trace the fetch arm too: every serviced park is a resource touch at its (fn, pc)
      // site — the records a PROFILING run turns into the method-boundary migrate profile
      // (trace.mts methodMigrate). Head-sampled like everything else; zero cost untraced.
      const tid = rec?.spawn(entry, (opts as { trace?: boolean }).trace);
      if (tid) rec!.stamp(stack, tid, entry);   // entry conditions the method-boundary trajectory stats
      const flag = rec ? rec.flagOf(stack) : null;
      let request: PumpRequest | null = null;
      let carry: { value: unknown } | { error: unknown } | null = null;
      // §5 mini-heap for the MIGRATE arm: excised locals park here while the stack is away
      // and resolve back by identity when it returns. Scoped to this run — nothing leaks.
      let heapTier: { id: string; heapPut(v: unknown): string; heapGet(hid: string): unknown } | null = null;
      let views: TrackedView[] = [];   // views of the peer's objects the stack brought back (hydrateViews)
      let refused = false;             // the peer could not run this stack (reply "refused"): the rest of the run stays here
      for (;;) {
        const c = carry; carry = null;
        // one-shot exec: the first service() call consumes the fetched result (or throws
        // the fetch error INTO the machine); anything else this tier owns runs normally.
        // The recorder wraps it so every serviced touch lands at its park site.
        const onceBase: Exec = (r) => { if (c) return "error" in c ? (() => { throw c.error; })() : c.value; return localExec(r); };
        const s = stack;
        const onceExec: Exec = !rec ? onceBase : async (r) => { const v = await onceBase(r); rec.res(s, r, v); return v; };
        // a borrowed service's call (caps.adminClient.x.m()) is a migrate point too: the
        // same per-site decision as a resource park, asked by the pump at the dyn park.
        // It is also a TOUCH a profiling run must record (unsized: it hasn't settled), or
        // a profile could never learn that such calls chain — profiling runs have no
        // migrate callback, so the hook is live whenever either is.
        const offer = migrate || rec ? (r: { name: string; args: unknown[] }, migratable = true): boolean | Promise<boolean> => {
          const t = stack[stack.length - 1];
          const req = { op: "resource", tier: "peer", name: r.name, args: r.args } as ResourceRequest;
          rec?.res(stack, req, undefined, -1);
          return migratable && migrate && !refused && !refusedStack(stack) ? migrate(req, { fn: t.fn, pc: t.pc, entry }) : false;
        } : undefined;
        const res: Awaited<ReturnType<Pump>> = await pump(stack, ownsHere, onceExec, request, undefined, offer);
        if (res.done) { rec?.end(flag, "done"); return res.value; }
        request = res.request;
        // a HOME park (§5 stop rule) is not a resource: the stack can only continue
        // where the handle lives, so it takes the resume path below unconditionally
        const parked = request.op === "home" ? null : request;
        // pinned = the family's declared semantics (opts.pins) OR args closing over
        // tier-owned values — executes here on the ORIGINAL request (the local exec is
        // the app's own instance; it applies its own request-time config exactly once)
        const localFallback = async (): Promise<void> => {
          try { carry = { value: await localExec(parked!) }; } catch (e) { carry = { error: e }; }
        };
        if (parked && ((pins && pins(parked)) || ownsValues(parked.args))) { await localFallback(); continue; }
        // opts.map prepares the CROSSING form — request-time config the compiled path
        // bypassed (interceptor chains, baseURL); async when the chain has an async
        // interceptor (awaited here, run exactly once); null = can't cross, pin.
        // A chain that THROWS routes into the machine like the request itself failing —
        // a compiled try/catch sees it exactly as axios's rejected request promise.
        let req: PumpRequest | null;
        try { req = !parked ? request : map ? await map(parked, stack[stack.length - 1]) : parked; }
        catch (e) { carry = { error: e }; continue; }
        if (!req) { await localFallback(); continue; }
        // THE MIGRATE ARM (docs/migrate-arm.md): ship the whole continuation to the
        // resource's tier instead of fetching the value back. Tier-owned locals excise
        // into the run's mini-heap and cross as handles; the peer pumps the chain with
        // its own exec and returns done, or the stack itself — parked home by the stop
        // rule (op:"home", value already in the frame) or at a resource only this tier
        // can serve. Errors the compiled code catches unwind over there; only uncaught
        // ones surface here, exactly as they would have escaped the local pump.
        const top = stack[stack.length - 1];
        if (!parked || (migrate && !refused && !refusedStack(stack) && await migrate(parked, { fn: top.fn, pc: top.pc, entry }))) {
          if (!heapTier) { const objs = new Map<string, unknown>(); let n = 0; heapTier = { id: tier, heapPut: (v) => { const k = "l" + n++; objs.set(k, v); return k; }, heapGet: (hid) => objs.get(hid) }; }
          // the stack may hold views of the PEER's objects from an earlier round: their
          // writes here ride along (viewDeltas)
          const enc = (): Uint8Array => encodeWireBinary(stack, req, { tier: heapTier!, excise: ownedUnit, ...(threshold ? { threshold } : {}), ...(content ? { content } : {}), deltas: viewDeltas(views) });
          const reply = await peer.request({ type: "resume", sid, ...meta }, rec ? rec.ship(stack, req, enc, "migrate") : enc());
          // write-back (docs/migrate-arm.md "twins and correctness", "writable views"):
          // the fields the session twins and the views mutated land on OUR live objects
          // BEFORE the awaiting code resumes — it reads its writes exactly as if the code
          // ran at home. On ERROR replies too: mutations made before an uncaught throw
          // are real, exactly as they would be had the code run here. Twin deltas ride
          // the JSON header; view deltas the graph (decoding applies them).
          // REFUSED: the peer holds no program for a frame (its machine did not load there).
          // Nothing ran. The stack is still ours — this run continues on the fetch arm, and
          // later runs don't offer stacks through these programs again.
          if (reply.obj.type === "refused") {
            for (const f of stack) refusedFns.add(f.fn);
            if (!parked && request.tier !== "peer") throw new Error(reply.obj.message);   // a §5 home park can only continue where the handle lives
            if (!refused) console.warn(reply.obj.message + " — continuing here");
            refused = true;
            // an offered call (tier "peer"): the pump re-dispatches it on the live local
            // object (its incoming park); a resource park: fetch the value instead
            if (parked) { try { carry = { value: await execOver(peer, req as ResourceRequest, meta) }; } catch (e) { carry = { error: e }; } }
            continue;
          }
          applyDeltas(heapTier, (reply.obj.twinDeltas as TwinDelta[] | undefined) ?? []);
          if (reply.obj.type !== "suspend") { if (reply.bin) decodeWireBinary(reply.bin, { ...dopts, tier: heapTier }); }
          if (reply.obj.type === "error") throw new Error(reply.obj.message);
          if (reply.obj.type === "done") return reply.obj.value;
          const back = decodeWireBinary(reply.bin!, { ...dopts, tier: heapTier });
          stack = back.stack as Frame[];
          request = back.request as PumpRequest | null;   // op:"home" -> pump steps on from ret; a browser-owned resource -> pump services it here
          views = hydrateViews(stack, twins ?? (() => undefined)).views;
          continue;
        }
        try { carry = { value: await execOver(peer, req as ResourceRequest, meta) }; } catch (e) { carry = { error: e }; }
      }
    },
    // The answering half, exposed as plain handlers so a dispatcher can route by meta.
    // A missing payload sid (an older peer) falls back to the connection-lifetime scope "".
    handleStart: (payload, bin, peer) => {
      const stack = initialStack(payload.entry, decodeArgs(bin!, dopts));
      if (rec && typeof payload.__trace === "string") rec.stamp(stack, payload.__trace);
      return step(peer, (payload && payload.sid) || "", stack, null);
    },
    handleResume: async (payload, bin, peer) => {
      const { stack, request } = decodeWireBinary(bin!, dopts);
      // a frame whose program this tier does not hold (its machine did not load here):
      // refuse before running anything — the sender still has the stack and goes on at home
      const missing = (stack as Frame[]).find((f) => !bundle.PROGRAMS[f.fn]);
      if (missing) return { obj: { type: "refused", message: "tierless: no program " + missing.fn + " on tier " + tier } };
      return step(peer, (payload && payload.sid) || "", stack as Frame[], request as ResourceRequest | null);
    },
    // Serve a BURST of fetched resources in one crossing (the browser's microtask
    // batcher, docs/migrate-arm.md "burst coalescing"): bin is a vector of the same
    // per-exec payloads, results return per-element — value or shaped error — so each
    // caller's catch sees exactly what its own single exec would have produced.
    handleExecBatch: async (payload, bin) => {
      const items = decodeArgs(bin!, dopts) as [string, unknown[]][];
      const results = await Promise.all(items.map(async ([name, rargs]) => {
        try {
          return { ok: true, value: await exec({ op: "resource", tier: payload.tier || tier, name, args: rargs, page: payload.page, prompted: payload.prompted }) };
        } catch (e: any) {
          const r = e?.response;
          return { ok: false, message: String((e && e.message) || e),
            ...(r ? { response: { status: r.status, statusText: r.statusText ?? "", headers: r.headers ?? {}, data: r.data } } : {}) };
        }
      }));
      return { obj: { type: "done", value: results } };
    },
    // Serve one fetched resource for a peer's runLocal: no stack arrives and none returns.
    // An HTTP-semantics failure keeps its response (status, headers, body) — app code
    // reads error.response.data for its own error handling, on either tier.
    handleExec: async (payload, bin) => {
      try {
        const [name, rargs] = decodeArgs(bin!, dopts) as [string, unknown[]];
        // raw: THIS reply goes straight out, so an unparsed JSON body can ride the
        // frame's binary slot — the exec skips a parse and the encoder skips a
        // stringify of the whole body (transport.mts RawJsonBody). Only here: the
        // pump's own execHere makes continuation state and must get real values.
        return execReply(await exec({ op: "resource", tier: payload.tier || tier, name, args: rargs, raw: true, page: payload.page, prompted: payload.prompted }));
      } catch (e: any) {
        const r = e?.response;
        return { obj: { type: "error", message: String((e && e.message) || e),
          ...(r ? { response: { status: r.status, statusText: r.statusText ?? "", headers: r.headers ?? {}, data: r.data } } : {}) } };
      }
    },
    // Convenience: answer starts/resumes on a peer when this host is the only one on it —
    // and serve this connection's §5 heap so the other tier can fetch its handles back.
    answer(peer) {
      peer.on("start", (p, bin) => host.handleStart(p, bin, peer));
      peer.on("resume", (p, bin) => host.handleResume(p, bin, peer));
      peer.on("exec", (p, bin) => host.handleExec(p, bin));
      peer.on("execBatch", (p, bin) => host.handleExecBatch(p, bin));
      if (coherence) coherence.serve(peer);
      return host;
    },
  };
  return host;
}

/** The reply that carries one fetched resource's value; execOver opens it. */
export function execReply(value: unknown): { obj: { type: "done"; value: unknown; rawBody?: boolean }; bin?: Uint8Array } {
  const raw = (value as { body?: unknown } | null)?.body;
  if (!(raw instanceof RawJsonBody)) return { obj: { type: "done", value } };
  const { body: _raw, ...rest } = value as { body?: unknown };           // drop the key outright, not to undefined
  return { obj: { type: "done", value: rest, rawBody: true }, bin: TE.encode(raw.text) };
}

// ONE fetched crossing on a peer, as a first-class op: send (name, args), return the
// value or throw the SHAPED error (error.response/isAxiosError intact — app code reads
// them either way). This is exactly the exchange runLocal's fetch arm performs at a
// park; exposed so an I/O-bottom adapter can cross the session without a machine.
export async function execOver(peer: Peer, req: ResourceRequest, meta: Record<string, unknown> = {}): Promise<unknown> {
  const { obj, bin } = await peer.request({ type: "exec", tier: req.tier, ...meta }, encodeArgs([req.name, req.args]), req);
  // a body that rode the binary slot: parse it back in — ONE parse at this edge, the
  // same one the caller's data always cost when the body travelled inside the header
  if (obj.type === "done" && obj.rawBody && bin) {
    const text = TD.decode(bin);
    try { obj.value = { ...(obj.value as object), body: JSON.parse(text) }; }
    catch { throw new Error("tierless: malformed JSON body from " + String((req.args ?? [])[0] ?? req.name)); }
    (obj.value as Record<symbol, unknown>)[RAW_TEXT] = text;   // free: a cache can store bytes instead of re-serializing
  }
  if (obj.type === "error") {
    const err = new Error(obj.message) as Error & { response?: unknown; isAxiosError?: boolean; code?: string; status?: number };
    if (obj.response) {                                      // HTTP-semantics failure: app code reads error.response.data (and .status since axios 1.8)
      err.response = obj.response; err.isAxiosError = true; err.status = (obj.response as { status: number }).status;
      err.code = (obj.response as { status: number }).status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST";
    }
    throw err;
  }
  return obj.value;
}

// Route peer messages to one of several hosts by a payload field (default "module") —
// used when several compiled modules share one socket (the Vite integration): each
// mix-module's host stamps its id into `meta`, and the other side dispatches on it.
export function answerWith(peer: Peer, hostFor: (id: string) => Host | Promise<Host>, field: string = "module"): void {
  const pick = async (payload: any): Promise<Host> => hostFor((payload && payload[field]) || "");
  peer.on("start", async (p, bin) => (await pick(p)).handleStart(p, bin, peer));   // thread the peer so a §5 deref can fetch back over it
  peer.on("resume", async (p, bin) => (await pick(p)).handleResume(p, bin, peer));
  peer.on("exec", async (p, bin) => (await pick(p)).handleExec(p, bin));
  peer.on("execBatch", async (p, bin) => (await pick(p)).handleExecBatch(p, bin));
}

// Burst coalescing at the exec boundary: reactive apps fire CONCURRENT resource touches
// (N components mount, each runLocal parks at its own http.* in the same tick) — the
// fetch arm sends N ws frames where one would do. This wrapper holds exec requests for
// one timer turn (setTimeout 0 — a microtask flush fires before sibling pumps reach
// their parks; the ~1 ms window is noise against a 20 ms RTT) and merges same-(tier,
// module) requests into one execBatch. Per-element results unwrap to exactly the reply
// shape a single exec would have produced, so runLocal is untouched. Safe by
// construction: only requests that were ALREADY in flight together merge — ordering
// between concurrent execs was never defined. A lone request passes through unchanged.
export function batchExec(peer: Peer): Peer {
  type Waiter = { bin: Uint8Array; res: (r: { obj: any; bin: Uint8Array | null }) => void; rej: (e: unknown) => void };
  const queues = new Map<string, { payload: any; waiters: Waiter[] }>();
  let scheduled = false;
  const flush = (): void => {
    scheduled = false;
    const batches = [...queues.values()];
    queues.clear();
    for (const b of batches) {
      if (b.waiters.length === 1) { const w = b.waiters[0]; peer.request(b.payload, w.bin).then(w.res, w.rej); continue; }
      // decode the queued frames back to (name, args) pairs and re-encode as ONE vector:
      // the batch shares one interned string table (urls, header names) — smaller than
      // the sum of the frames it replaces. (Uint8Array is not a codec leaf, so the bins
      // themselves can't nest.)
      peer.request({ ...b.payload, type: "execBatch" }, encodeArgs(b.waiters.map((w) => decodeArgs(w.bin))))
        .then(({ obj }) => b.waiters.forEach((w, i) => {
          const r = (obj.value as ({ ok: true; value: unknown } | { ok: false; message: string; response?: unknown })[] | undefined)?.[i];
          if (!r) w.res({ obj: { type: "error", message: obj.message || "tierless: execBatch reply missing element " + i }, bin: null });
          else if (r.ok) w.res({ obj: { type: "done", value: r.value }, bin: null });
          else w.res({ obj: { type: "error", message: r.message, ...(r.response ? { response: r.response } : {}) }, bin: null });
        }), (e) => b.waiters.forEach((w) => w.rej(e)));
    }
  };
  return {
    request(payload: any, bin?: Uint8Array) {
      if (!payload || payload.type !== "exec" || !bin) return peer.request(payload, bin);
      return new Promise((res, rej) => {
        // the WHOLE payload is the batch identity (sorted keys): execOver carries
        // arbitrary routing metadata, and merging requests that differ in any of it
        // would replay every element under the first request's routing context
        const key = JSON.stringify(Object.keys(payload).sort().map((k) => [k, payload[k]]));
        let q = queues.get(key);
        if (!q) queues.set(key, (q = { payload, waiters: [] }));
        q.waiters.push({ bin, res, rej });
        if (!scheduled) { scheduled = true; setTimeout(flush, 0); }
      });
    },
    on: (type, handler) => peer.on(type, handler),
    close: () => peer.close(),
    closed: () => peer.closed(),
  };
}

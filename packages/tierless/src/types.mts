// Shared vocabulary for the session host: what a compiled bundle looks like, what a
// continuation frame carries, what the pump yields, and the peer/host RPC shapes that tie
// a session together across the wire. Pure types, no runtime code — every module that
// needs them imports `type {...}` from here, so this file compiles to nothing and adds no
// runtime coupling. Not in the package's exports map; consumers get these re-exported from
// the modules that actually use them (tierless, tierless/runtime, tierless/browser, ...).

/** One serializable continuation frame. */
export interface Frame {
  fn: string;
  pc: number;
  args: unknown[];
  ret?: unknown;
  [local: string]: unknown;
}

export type MachineResult =
  | { op: "return"; value: unknown }
  | { op: "call"; fn: string; args: unknown[] }
  | { op: "throw"; value: unknown }
  // a checkpoint branch decided its side: the pump re-checks the stop rule, then steps on
  | { op: "check" }
  | { op: "resource"; tier: string; name: string; args: unknown[] }
  // the DYNAMIC call park (docs/migrate-arm.md slice 3): an awaited member call whose
  // meaning the PUMP resolves — a session twin's method (class-stamped handle), a
  // nested machine (stamped stub), or a plain promise settled in place. Never crosses
  // a wire as-is; only its consequences do.
  | { op: "dyn"; recv: unknown; path?: string[]; member: string; args: unknown[]; sync?: 1; opt?: 1; fn?: 1 }
  /** a SYNC call of a value the segment holds (compiler rewriteSyncCalls): recv[path…] is the callee */
  | { op: "callv"; recv: unknown; path?: string[]; args: unknown[] };

/** A compiled bundle (transform.cjs output): named state machines + the frame unwinder. */
export interface Bundle {
  PROGRAMS: Record<string, (frame: Frame) => MachineResult>;
  __unwind: (stack: Frame[], err: unknown) => boolean;
  [key: string]: unknown;
}

/** A tier-pinned resource request handed to `exec`. */
export interface ResourceRequest {
  op: "resource";
  tier: string;
  name: string;
  args: unknown[];
  /** The caller can take an UNPARSED JSON body (transport.mts RawJsonBody) — set only
   *  by handleExec, whose reply ships the text in the frame's binary slot instead of
   *  re-serializing it. Every other path (the pump's own execHere, whose result becomes
   *  continuation state; the hello preboot, which rides a JSON message) leaves it unset
   *  and gets a parsed body. An exec that does not understand the hint may ignore it. */
  raw?: boolean;
  /** Set on a request the page itself made, if the gateway records or reads ahead
   *  (read-ahead.mts): the page's address when it asked, and how much news (news.mts) it had
   *  had by then. */
  page?: string;
  news?: number;
  /** Not to share an answer with another request (coalesceGets): it is read ahead, and may be
   *  dropped when something changes. */
  alone?: true;
}

/** The §5 stop rule's park marker (docs/migrate-arm.md): the stack must go to `tier` —
 *  where the handle in slot `name` lives — before its next segment can run. Pump-internal;
 *  never handed to an `Exec`. */
export interface HomePark {
  op: "home";
  tier: string;
  name: string;
  args: unknown[];
}

/** What a pump can park on: a real resource crossing, or the stop rule's home park. */
export type PumpRequest = ResourceRequest | HomePark;

export type Exec = (req: ResourceRequest) => unknown | Promise<unknown>;

/** A twin call's observable effect on instance state (docs/migrate-arm.md): the fields
 *  the twin mutated, addressed by the receiver HANDLE so the home tier can apply them to
 *  the live instance before the awaiting code resumes — read-your-writes at method
 *  return, carried on the crossing that was already coming home. Field values ride the
 *  reply's JSON payload, so they must be JSON-safe (true of instance counters/flags;
 *  a Date-valued field would come home as its ISO string). */
export interface TwinDelta {
  owner: string;
  id: string;
  /** Set when the twin stood in for a MEMBER of the handle's object (caps.adminClient):
   *  the home tier applies the fields to heapGet(id)[path[0]]... instead. */
  path?: string[];
  fields: Record<string, unknown>;
  /** Own data fields the twin DELETED during the call — Object.assign can't express
   *  removal, so the home tier deletes these keys explicitly. */
  gone?: string[];
}

/** Runs a continuation on the local tier until it finishes or parks at a foreign resource. */
export type Pump = (
  stack: Frame[],
  ownsHere: (tier: string) => boolean,
  execHere: Exec,
  incoming?: PumpRequest | null,
  sink?: { twinDelta(d: TwinDelta): void },
  /** Consulted at a dynamic park whose receiver is reached through a stamped member of a
   *  plain object (a borrowed service in a closure's caps): true ships the stack to the
   *  peer, where a session twin of that member can serve this call and the ones after it.
   *  Also told (migratable false, answer ignored) about every other dynamic park settled
   *  here — `await Promise.all(xs.map(async …))` — so a profiling run sees the work that
   *  follows a borrowed call and can learn the chain. */
  offer?: (req: { name: string; args: unknown[] }, migratable?: boolean) => boolean | Promise<boolean>,
) => Promise<{ done: true; value: unknown } | { done: false; request: PumpRequest; stack: Frame[] }>;

/** The RPC peer from tierless/transport (structural — anything with request/on works). */
export interface Peer {
  /** `req`: the resource request an exec frame carries, for a peer that may already have
   *  its answer (browser.mts). */
  request(payload: object, bin?: Uint8Array, req?: ResourceRequest): Promise<{ obj: any; bin: Uint8Array | null }>;
  on(type: string, handler: (payload: any, bin: Uint8Array | null) => any): void;
  close(): void;
  /** The connection is gone. */
  closed(): boolean;
}

/** A host's answer to handleStart/handleResume — mirrors the wire protocol host.mts documents. */
export type HostReply =
  /** rawBody: the envelope's `body` was omitted from this JSON header and rides the
   *  frame's binary slot as raw JSON text (transport.mts RawJsonBody) — execOver parses
   *  it back in at the receiving edge. */
  | { type: "done"; value: unknown; twinDeltas?: TwinDelta[]; rawBody?: boolean }
  | { type: "suspend"; twinDeltas?: TwinDelta[] }
  /** This tier cannot run the stack it was sent — a frame names a program it does not
   *  hold (its machine failed to load here). Nothing ran; the sender continues at home. */
  | { type: "refused"; message: string }
  // errors carry deltas too: twin mutations made before an uncaught throw are real
  | { type: "error"; message: string; twinDeltas?: TwinDelta[] };

export interface Host {
  pump: Pump;
  /** Start entry(...args) on THIS tier and drive it to completion with the peer.
   *  opts.trace forces (true) or suppresses (false) trace recording for this one run;
   *  absent = the host's sampling rate decides. */
  run(peer: Peer, entry: string, args?: unknown[], opts?: { trace?: boolean }): Promise<unknown>;
  /** Ask the PEER to start entry(...args) over there; service any bounces back here. */
  call(peer: Peer, entry: string, args?: unknown[], opts?: { trace?: boolean }): Promise<unknown>;
  /** Run entry(...args) entirely on THIS tier; foreign resources are FETCHED (only the
   *  request and result cross — the stack never ships). The frame may therefore hold
   *  unserializable values (live class instances, reactive proxies): the §6 fetch arm,
   *  and the path compiled class methods run on. A PINNED request — the family's
   *  declared semantics (opts.pins) or args closing over tier-owned values (callbacks,
   *  host objects) — executes here through opts.exec instead of crossing. opts.migrate
   *  flips a park to the migrate arm (docs/migrate-arm.md): the continuation ships to
   *  the resource's tier and comes home by the stop rule. */
  runLocal(peer: Peer, entry: string, args?: unknown[], opts?: { exec?: (req: ResourceRequest, frame?: Frame) => unknown | Promise<unknown>; pins?: (req: ResourceRequest) => boolean; map?: (req: ResourceRequest, frame?: Frame) => ResourceRequest | null | Promise<ResourceRequest | null>; migrate?: (req: ResourceRequest, site: { fn: string; pc: number; entry?: string }) => boolean | Promise<boolean>; trace?: boolean }): Promise<unknown>;
  // `peer` is the socket the message arrived on; the host services any §5 deref back over
  // it (needed only when heap coherence is configured — omit it and derefs aren't served).
  handleStart(payload: any, bin: Uint8Array | null, peer?: Peer): Promise<{ obj: HostReply; bin?: Uint8Array }>;
  handleResume(payload: any, bin: Uint8Array | null, peer?: Peer): Promise<{ obj: HostReply; bin?: Uint8Array }>;
  /** Serve one fetched resource for a peer's runLocal. */
  handleExec(payload: any, bin: Uint8Array | null): Promise<{ obj: HostReply; bin?: Uint8Array }>;
  /** Serve a coalesced BURST of fetched resources in one crossing (per-element results). */
  handleExecBatch(payload: any, bin: Uint8Array | null): Promise<{ obj: HostReply; bin?: Uint8Array }>;
  answer(peer: Peer): Host;
}

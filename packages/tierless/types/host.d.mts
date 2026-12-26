import { type ContentStoreView, type ContentPeerView } from "./graph.mjs";
import { type RecorderOpts, type Recorder, type Profile } from "./trace.mjs";
import { type Coherence } from "./coherence.mjs";
import type { Bundle, Exec, ResourceRequest, Peer, Host } from "./types.mjs";
export type { Bundle, Frame, MachineResult, ResourceRequest, HomePark, PumpRequest, Exec, Peer, Host } from "./types.mjs";
export type { Coherence } from "./coherence.mjs";
export interface MakeHostOpts {
    bundle: Bundle;
    tier: string;
    exec: Exec;
    owns?: (tier: string) => boolean;
    meta?: Record<string, unknown>;
    /** Observes every §5 HOME PARK a migrated-in step ends at — the stack's top frame and
     *  the slot (or sync call) that sent it home — to see where runs still return. */
    onPark?: (park: {
        fn: string;
        pc: number;
        name: string;
        tier: string;
        stack: string[];
    }) => void;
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
    twins?: (cls: string, handle?: {
        id: string;
        owner: string;
        path?: string[];
        state?: Record<string, unknown>;
    }) => object | undefined;
    /** The migrate arm's per-value size limit (bytes, approximate): a value over it crosses
     *  as a §5 handle instead of by copy — the engine's move-the-data-or-the-stack choice.
     *  Default 8192 (wire-binary). */
    threshold?: number;
    /** Views by content for this connection (docs/migrate-arm.md "views by content"): what
     *  the peer holds of ours (`peer`) and what we hold of the peer's (`store`), one pair per
     *  socket shared by every module-host on it — each side's pair mirrors the other's. */
    content?: {
        store: ContentStoreView;
        peer: ContentPeerView;
    };
    /** §6 placement for the full-tierless drive path (docs/migrate-arm.md "§6 decide"):
     *  at each park the driver prices fetch-vs-migrate from the LOCKED profile — migrate
     *  ships the whole continuation (type:"resume"), fetch pulls just the value
     *  (type:"exec", the fetch arm) and pumps on at home. Absent, or a cold/unpriced site,
     *  keeps the pre-§6 floor: always migrate. Loaded per the run protocol (docs/corpus.md);
     *  comparison runs pass a locked profile, profiling runs pass none (they trace migrates). */
    placement?: {
        profile: Profile | null;
        mode?: "greedy" | "trajectory";
        stability?: number;
    };
}
export declare function ownedUnit(v: unknown): boolean;
export declare function makeHost({ bundle, tier, exec, owns, meta, trace, coherence: coherenceIn, twins, placement, threshold, content, onPark }: MakeHostOpts): Host;
/** The reply that carries one fetched resource's value; execOver opens it. */
export declare function execReply(value: unknown): {
    obj: {
        type: "done";
        value: unknown;
        rawBody?: boolean;
    };
    bin?: Uint8Array;
};
export declare function execOver(peer: Peer, req: ResourceRequest, meta?: Record<string, unknown>): Promise<unknown>;
export declare function answerWith(peer: Peer, hostFor: (id: string) => Host | Promise<Host>, field?: string): void;
export declare function batchExec(peer: Peer): Peer;

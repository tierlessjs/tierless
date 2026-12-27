import type { Exec, Peer, ResourceRequest } from "./types.mjs";
/** How long an early answer waits for the page to ask, in ms. A read that a page makes this
 *  long after an answer doesn't follow it: it waits for a timer, or an index. */
export declare const EARLY_MS = 1000;
/** One request of a page, as the gateway saw it. */
export interface RequestRecord {
    /** The page load, and the request's place in it. */
    s: string;
    n: number;
    /** When it came and how long the backend took, in ms. */
    at: number;
    ms: number;
    name: string;
    path: string;
    page: string;
    /** The page had news (news.mts) since the request before: the user acted, or a message came. */
    prompted?: true;
    hdr: number;
    ok: boolean;
    /** Its answer is too large to be read ahead (isLarge). */
    large?: true;
    /** Parts of its address that earlier answers held: part -> [request n, place][]. */
    from?: Record<string, [number, string][]>;
    /** The places in its answer that hold a value. */
    has?: string[];
}
/** Pass one page load's requests through and report each to `sink`. */
export declare function recordRequests(exec: Exec, sink: (r: RequestRecord) => void): Exec;
export interface ReadRules {
    /** The beginnings of addresses after which data comes, and the words that are no data there. */
    data: Record<string, string[]>;
    /** What to read after each kind of request on each kind of page. Without the page: on all others. */
    after: Record<string, string[]>;
    /** For each kind of read, the kinds of requests it does not wait for. On LOADS page loads or
     *  more they had no answer yet when the page made it, and it did not make it just after their
     *  answer SHARE of the times; or they only ever came after it, within EARLY_MS. Any other
     *  request, also one the tests never saw near it, may change its answer. Another look at
     *  something the page has had is a kind of its own: "again get /me". */
    beside: Record<string, string[]>;
}
/** Learn which reads follow which. A rule is kept if the page made exactly that read after
 *  SHARE of the requests of that kind, seen on LOADS page loads or more. The search ends
 *  where the user acts or news comes in: a read after that has a reason of its own. It goes on
 *  past a write unless the read is one that waits for it. After a save the page may pause on
 *  purpose, for an index to catch up: no rule if it did each time. */
export declare function learnReads(records: RequestRecord[]): ReadRules;
/** One page load: its requests go through `exec`. `changed` tells about a write that `exec`
 *  did not see. `done` hears how each early answer ended: how long the page waited for it, or
 *  undefined if it was of no use. */
export type ReadAhead = (exec: Exec, peer: Peer, done?: (path: string, waited: number | undefined) => void) => {
    exec: Exec;
    changed(): void;
};
/** Serve pages by the rules. Once a request of a page has its answer, the reads that follow
 *  it are made here, and once those have theirs, the reads that follow them. Each is held
 *  while a request is under way that it waits for, for EARLY_MS at most.
 *
 *  An answer can put reads out of date that began before it: all of them if it is to a write
 *  or to something the page had asked before, since then it looks for a change; else those
 *  that wait for it. The page drops them when it gets that answer.
 *
 *  The page is sent three messages. "ahead": this read is being made; it goes out before the
 *  answer that would make the page ask for it, and says how much of the page's news the
 *  gateway knew of. "early": its answer, or null if there is none, and the reads this answer
 *  puts out of date. "late": these reads are out of date. */
export declare function readAhead(rules: ReadRules): ReadAhead;
type Reply = {
    obj: any;
    bin: Uint8Array | null;
};
/** The page's side of one session, once the gateway's hello says it records or reads ahead.
 *  `ask` is called for each request: `from` is what the gateway wants to know about it,
 *  `answer` the early answer, if there is one; null means the page asks. */
export declare function earlyAnswers(peer: Peer, socket: {
    addEventListener(type: "close", cb: () => void): void;
}): {
    ask(req: ResourceRequest): {
        from: {
            page: string;
            news: number;
        };
        answer?: Promise<Reply | null>;
    };
};
export {};

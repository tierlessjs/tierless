import type { Exec, Peer, ResourceRequest } from "./types.mjs";
/** How long an early answer waits for the page to ask, in ms. */
export declare const EARLY_MS = 2000;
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
    /** The user acted, or news came from the server or another tab, since the request before. */
    prompted?: true;
    hdr: number;
    ok: boolean;
    /** The answer's size in characters, if it carried an ETag. */
    etag?: number;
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
    /** What to read after each kind of request on each kind of page. Without the page: on
     *  pages the test run saw too little of. */
    after: Record<string, string[]>;
    /** For each kind of read, the kinds of requests that were always answered before a page
     *  asked for it. */
    waits: Record<string, string[]>;
}
/** Learn which reads follow which. A rule is kept if the page made exactly that read after
 *  at least `share` of the requests of that kind, seen on `loads` page loads or more. The
 *  search ends where the user acts or news comes in: a read after that has a reason of its
 *  own. It goes on past a write unless the read is one that waits for it. */
export declare function learnReads(records: RequestRecord[], { share, loads }?: {
    share?: number;
    loads?: number;
}): ReadRules;
/** Serve one page load by the rules. Once a request of the page has its answer, the reads
 *  that follow it are made here, and once those have theirs, the reads that follow them. The
 *  backend sees the reads in the order it would have seen them from the page: each is held
 *  until the answers are in that the page always had when it asked for it.
 *
 *  The page gets three messages. "ahead": these reads are being made; it goes out before the
 *  answers that would make the page ask for them. "early": the answer to one, or null if it
 *  failed. "late": something was written, so nothing announced before may answer a new
 *  request.
 *
 *  `changed` tells about a write that `exec` did not see. `done` hears how each early answer
 *  ended: how long the page waited for it, or undefined if it never asked. */
export declare function readAhead(exec: Exec, rules: ReadRules, peer: Peer, done?: (path: string, waited: number | undefined) => void): {
    exec: Exec;
    changed(): void;
};
type Reply = {
    obj: any;
    bin: Uint8Array | null;
};
/** The page wrote something without its session (adapt-auto's direct fetch). */
export declare const wroteElsewhere: () => void;
/** The page's side of one session, once the gateway's hello says it records or reads ahead.
 *  `ask` is called for each request: `from` is what the gateway wants to know about it,
 *  `answer` the early answer, if there is one; null means it failed and the page asks. */
export declare function earlyAnswers(peer: Peer, socket: {
    addEventListener(type: "close", cb: () => void): void;
}): {
    ask(req: ResourceRequest): {
        from: {
            page: string;
            prompted?: true;
        };
        answer?: Promise<Reply | null>;
    };
};
export {};

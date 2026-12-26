/** Called at each of them; by session socket. */
export declare const onNews: Map<unknown, () => void>;
/** A request the page makes without its session. If it writes, that is news. */
export declare function pastSession<T>(method: string | undefined, answer: Promise<T>): Promise<T>;
/** Notice the user and the messages, from now on. */
export declare function watch(): void;

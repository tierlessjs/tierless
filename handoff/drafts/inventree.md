## Read-ahead

[Learned read-ahead](../../docs/read-ahead.md) on this app, with nothing written for it. The
rules (`results/read-ahead/rules.json`, @@READS@@ reads after @@KINDS@@ kinds of request)
were learned from one run of 15 of the 22 spec files. The other 7 (`held-out.txt`, 49 of
152 tests) were then measured at 80 ms round trip without a bandwidth limit, @@ROUNDS@@
rounds, one arm at a time (@@DATE@@).

| | |
|---|---|
| I/O wait, with read-ahead against without | **@@**% (@@ s, @@ tests) |
| each round alone | @@ |
| I/O wait, with read-ahead against stock | @@% |
| the page's own first request leaves | @@ ms sooner (of @@ ms) |

- @@% of the early answers are used in a page's first 2 seconds. The backend gets @@% more
  requests, for reads that no page asks for.
- I/O wait also counts requests that hold nothing up. The last row doesn't: it is the time
  from opening the session until the page asks for data of its own, after the reads that
  every page of the app starts with.
- Part of the gain is a second login check that the app skips when its data is there in time.
- No wall clock here: many tests wait for the network to be idle, and Playwright counts only
  HTTP requests for that, not the session's. A ported page is "idle" sooner.


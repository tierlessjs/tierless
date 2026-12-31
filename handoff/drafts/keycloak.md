## Read-ahead

[Learned read-ahead](../../docs/read-ahead.md) on this console, with nothing written for it.
The rules (`results/read-ahead/rules.json`, @@READS@@ reads after @@KINDS@@ kinds of request)
were learned from one run of 51 of the 68 spec files. The other 17 (`held-out.txt`, 113 of
434 tests) were then measured at 80 ms + 20 Mbit/s over HTTP/2 with compression, @@ROUNDS@@
rounds, one arm at a time (@@DATE@@).

| | nothing migrating | migrating |
|---|---|---|
| I/O wait, with read-ahead against without | **@@**% (@@ s, @@ tests) | **@@**% (@@ s, @@) |
| each round alone | @@ | @@ |
| I/O wait, with read-ahead against stock | @@% | @@% |
| the page's own first request leaves | @@ ms sooner (of @@ ms) | @@ ms sooner (of @@ ms) |
| wall clock, with against without | @@% | @@% |

- @@% of the early answers are used in a page's first 2 seconds. The backend gets @@% more
  requests, for reads that no page asks for.
- I/O wait also counts requests that hold nothing up. The row below it doesn't: it is the
  time from opening the session until the page asks for data of its own, after the reads
  that every page of the console starts with.
- The migration profile was learned from the whole suite, these 17 files included. The
  read-ahead rules were not.
- Against stock the wall clock doesn't differ (@@%, @@%).


# Learned read-ahead

Apps ask for data in chains: the settings, then the workspace named in the address, then
the user's rights in it. Each read waits for the answer before it, and each costs a round
trip. The chains are the same on every visit, so Tierless learns them from your app's own
test run. The gateway sits next to the backend. When a page asks for something, the gateway
makes the reads that follow and sends their answers along, so they are there when the page
asks.

There is nothing to configure per app. The app's API client has to run on a Tierless
session already ([corpus.md](./corpus.md), rung 2). Beyond that its code doesn't change.

## Use it

```
tierless gateway --backend http://127.0.0.1:8000 --record requests.jsonl      # run your browser tests against this one
tierless learn requests.jsonl rules.json
tierless gateway --backend http://127.0.0.1:8000 --read-ahead rules.json      # serve with this one
```

Give both gateways the options you serve with (`--port`, `--cookie-authority`, ...). A page
looks for its gateway at its own port plus 100 unless `autoSession({ gatewayPort })` says
otherwise.

- **Record** with browser and gateway on one machine: the learner needs to see which answers
  a page had before it asked, and distance blurs that. Each start with `--record` empties the
  file. If your tests run in parts, give each gateway its own file and join them with `cat`.
  A suite with few page loads can run three times. Use test data with other ids than 1: if
  every id is 1, the learner can't tell which one an address holds.
- **Learn** again when the app's requests change, and restart the gateway.
- **Check** that it works: with `TIERLESS_WIRE_LOG=wire.jsonl` the gateway writes a line for
  each early answer, `"ph":"early"`, with `"used":true` or `false`.

`requests.jsonl` holds full addresses, the page's too, and the names of the fields in
answers. Record with test data only. `rules.json` is plain JSON: `after` lists what the
gateway reads after each kind of request. `*` stands for data, `{page 2}`, `{request 3}` and
`{answer id}` for a part of the page's address, of the request's, or a value in its answer.
To stop a read, delete it from every list that has it.

## What it learns

- **What follows what.** After this kind of request, on this kind of page, the page makes
  these reads within a second of the answer. A rule needs 3 page loads and has to hold 8
  times out of 10.
- **Where the ids come from**: the page's address, the request before, or its answer. Of a
  list only the first item counts. An id that can't be traced is your test data's own and
  makes no rule.
- **What a read doesn't wait for**: requests that came after it in the tests, or were still
  under way when the page made it, on 3 page loads or more. For any other request the gateway
  holds the read back until it has its answer, or for a second. That includes requests the
  tests never saw near it, such as a sign-in by GET that no test covers.

Nothing is learned across a user's action or a message: what comes after has a reason of its
own. A read that always came 100 ms or more after something the user saved may wait on
purpose, for an index to catch up, and makes no rule. Answers over 1 MB, or over 50 kB with
an `ETag`, are left to the browser once the tests or the gateway have seen one.

## When the page asks for itself

An early answer is used once, for exactly the same address and headers and the same login,
within a second of its arrival. It is dropped as soon as something could have made a
difference:

- the page gets the answer to a write, or to something it had asked for before. So a page
  that asks until a job is done gets what the job made
- the page gets the answer to a request that the read waits for. Rows of a list that each
  read an address of their own don't wait for one another
- the user clicks, types, changes a field or comes back to the tab
- a message arrives from the server, the service worker or another tab, or another tab writes
  to `localStorage`
- code that ran at the gateway may have written

The page then asks as if there were no read-ahead.

## Know before you use it

- An answer can be older than the one the page would have got: by a second, and the time it
  took to arrive.
- Some things don't drop it:
  - requests that go past the session: reads by your own `fetch` or `XMLHttpRequest`, on a
    `forceBrowser` route or over 1 MB, and writes by `sendBeacon`, your own `fetch` or
    `XMLHttpRequest`
  - a write that hasn't been answered yet
  - news that comes through a streaming fetch, a worker, a frame or a popup, and a message
    whose handler was there before the session and doesn't look at it
  - the first answer to a request that the read doesn't wait for (see above)
- The backend gets more reads. Those that were dropped are made again by the page. A list that
  asks for its rows again and again, each in two steps, costs up to half as many reads again
  and gains nothing. A page has 50 early reads at once at most, and after 10 of a kind that it
  had no use for it gets no more of them until it asks for one. A rule that 10 pages in a row
  had no use for makes only one read in ten, until a page uses it.
- A GET that changes something must not be one that your tests' pages make on three or more
  page loads (a suite that runs three times counts three times), or the gateway may make it,
  too.
- Rules repeat what your tests' user did. For other users some of these reads end in a 403 or
  404 in your backend's log. The page asks again itself, so a failing read costs it no
  data, but time.
- The gateway gets the page's address with each request, without what is behind a `#` unless
  that is a route (`#/`).
- The first read of a page and the first one after a user's action still cost their round
  trip.
- Only GETs are read ahead. An app that reads with POST, as most GraphQL clients do, gains
  nothing. Nor does a read whose headers or query have a new value each time (`?_=<time>`).
  CSRF tokens and the usual trace and request ids are fine, but the gateway's reads repeat
  the ids of the page's last one.
- Answers may come in another order than before. A page that depends on it by accident can
  behave differently.
- Ids are recognised by their looks: digits, a UUID, or 10 or more letters and digits. A
  name in an address (`/repos/acme/site`) counts as a fixed word, so its chains are only
  learned for the names your tests use. A short number in a query that can't be traced
  (`?group=7`) stays in the rule as it is.

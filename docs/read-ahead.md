# Learned read-ahead

Apps ask for data in chains: the settings, then the workspace named in the address, then
the user's rights in it. Each read waits for the answer before it, and each costs a round
trip. The chains are the same on every visit, so Tierless learns them from your app's own
test run. The gateway sits next to the backend. When a page asks for something, the gateway
makes the reads that follow and sends their answers along, so they are there when the page
asks.

There is nothing to configure per app, and the app's code doesn't change.

## Use it

```
tierless gateway --backend http://127.0.0.1:8000 --record requests.jsonl      # run your browser tests against this one
tierless learn requests.jsonl rules.json
tierless gateway --backend http://127.0.0.1:8000 --read-ahead rules.json      # serve with this one
```

Run the tests on the gateway's machine: the learner needs to see which answers a page had
before it asked. Learn again when the app's requests change. An outdated rule costs an
unused read, not a wrong answer.

`requests.jsonl` holds full addresses and values from answers, so record with test data
only. `rules.json` is plain JSON. Look at it to see what the gateway will ask for.

## What it learns

- **What follows what.** After this kind of request, on this kind of page, the page makes
  these reads. A rule needs 3 page loads and has to hold 8 times out of 10.
- **Where the ids come from**: the page's address, the request before, or its answer. An id
  that can't be traced to one of these is your test data's own and makes no rule.
- **What waits for what.** While a read is under way that the page always waited for, the
  gateway holds back the ones that came after it.

Nothing is learned across a user's action or a message from the server: what comes after
has a reason of its own. Large answers (over 1 MB, or over 50 kB with an `ETag`) are left to
the browser.

## When the page asks for itself

An early answer is used once, for exactly the same address and headers and the same login,
within 2 seconds. It is dropped as soon as something could have made a difference:

- a write has been answered, or code that ran at the gateway may have written
- the user clicks, types or changes a field
- a message arrives on a WebSocket, an EventSource or a BroadcastChannel

The page then asks as if there were no read-ahead. It also asks for itself if it is faster:
a read that hasn't started yet holds nobody up. If a page didn't ask for a read that was
made for it, the gateway doesn't make that one again until the page does.

## Know before you use it

- An answer can be up to 2 seconds older than the one the page would have got, plus the time
  it spends in line on a slow connection.
- Some things don't drop it: a write that the page doesn't wait for, one sent by code that
  Tierless doesn't adapt (`sendBeacon`, an `XMLHttpRequest` of your own), and news that
  arrives through a worker or a streaming fetch.
- The gateway makes some reads that no page asks for in the end. A GET that changes
  something must not be one your tests make.
- The gateway gets the page's address with each request, without what is behind a `#` unless
  that is a route (`#/`).
- The first read of a page and the first one after a user's action still cost their round
  trip.
- Only GETs are read ahead. An app that reads with POST, as most GraphQL clients do, gains
  nothing.
- An app that sends a header of its own with a new value on every request gains nothing.
  CSRF tokens and the usual trace and request ids are fine.
- Ids are recognised by their looks: digits, a UUID, or 10 or more letters and digits. A
  name in an address (`/repos/acme/site`) counts as a fixed word, so its chains are only
  learned for the names your tests use. A short number in a query that can't be traced
  (`?group=7`) stays in the rule as it is.

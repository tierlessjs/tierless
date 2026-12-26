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

## What it learns

- **What follows what.** After this kind of request, on this kind of page, the page makes
  these reads. A rule needs 3 page loads and has to hold 8 times out of 10.
- **Where the ids come from**: the page's address, the request before, or its answer. An id
  that can't be traced to one of these is your test data's own and makes no rule.
- **What waits for what.** The backend sees the reads in the order the page would have made
  them. A read is not made before the answers the page always had when it asked for it.

Nothing is learned across a user's action or a message from the server: what comes after
has a reason of its own.

`rules.json` is plain JSON. Look at it to see what the gateway will ask for.

## When the page asks for itself

An early answer is used once, for exactly the same address and headers, within 2 seconds.
It is dropped as soon as something could have made a difference:

- the page writes something, or code that ran at the gateway may have
- the user clicks, types or changes a field
- the app reads a message from a WebSocket, an EventSource or a BroadcastChannel

The page then asks as if there were no read-ahead. It also asks for itself if it is faster:
a read that hasn't started yet holds nobody up.

## Know before you use it

- An answer can be up to 2 seconds older than the one the page would have got. News that
  reaches the page another way, through a worker or a streaming fetch, doesn't drop it.
- The gateway makes some reads that no page asks for in the end. A GET that changes
  something must not be one your tests make.
- The first read of a page and the first one after a user's action still cost their round
  trip.
- Ids are recognised by their looks: digits, a UUID, or 10 or more letters and digits. A
  name in an address (`/repos/acme/site`) counts as a fixed word, so its chains are only
  learned for the names your tests use.

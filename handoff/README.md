# Handoff: learned read-ahead

State on 2026-12-31. Remove this folder before the branch is merged.

## What was asked

Speed up the start-up chains of the ported apps, tested on Keycloak and InvenTree. In the
user's words: "fully generic, not configured per project, but learned from test data". The
proposal they accepted: keep it only if both apps improve.

## Where it stands

- Code: branch `claude/learned-read-ahead`, last code commit `59b2478`. It contains pull
  request 14's branch (`3832e39`). The user has not asked for a pull request for it.
- [docs/read-ahead.md](../docs/read-ahead.md) describes the code as it is now. It has no
  figures yet, and nobody but its author has checked this version.
- **The gain is not shown on the current code.** One InvenTree round is done, Keycloak has
  not been measured on it.

| InvenTree, held-out tests, 80 ms round trip | rounds | I/O wait, read-ahead against without | early answers used / not |
|---|---|---|---|
| `15b3d9e` (2026-12-26) | 1 (2 without) | −18.7% (193.3 → 157.1 s) | 1,213 / 118 |
| `ed865d1` (2026-12-27) | 1 | −4.7% (188.8 → 179.8 s) | 564 / 303 |
| **`59b2478`** (2026-12-27) | 1 | **−0.8%** (202.0 → 200.4 s) | 1,017 / 249 |

On `59b2478` against stock: −5.4%. The page's own first request leaves 185 ms sooner of
2,971 (`15b3d9e`: 321 of 2,883). Keycloak on `15b3d9e`: −13.3%, one round.

## The open question

Replays of the recordings predict −14% for `59b2478` (536 → 459 s). The browser run gave
−0.8%. What the rows show:

- The backend was slower in the read-ahead arm: 658 s in all against 537 s without, 44 calls
  over 1 s against 5. With one or two calls at a time the median was 48 ms against 33 ms.
- Stock was slower than before, too: 218, 241 and 263 s of I/O wait in the three rounds.
- Replays give the backend a fixed speed, so they can't show either.

Not known: whether the machine was slow in that hour or read-ahead makes the backend slow. I
had put the −4.7% down to one unlucky recording. Learning is now steady (747 to 753 early
answers from three recordings, before 438 to 770), but the gain did not come back, so that
was at most part of it.

A way to tell: run `fetch` and `fetch-ahead` alternately several times on `59b2478`, and the
same on `15b3d9e` in the same hours (its rows and rules are in `old-rows/`). Later commits
fixed cases of stale data, so `15b3d9e` is for comparison only. `backend-time.mjs` (below)
shows the backend's part.

## Next steps

1. Answer the open question.
2. Measure both apps: `ROUNDS=2 bash ports/drive-read-ahead.sh inventree`, then `keycloak`.
   About an hour per round, plus 15 to 25 min to record. Finished runs are skipped. If the
   code changes, first move the old rows and `rules.json` out of `results/read-ahead/`.
3. If both improve: fill in the `@@` in [drafts/](./drafts) and move them: `saves.md` into
   docs/read-ahead.md before "Use it", `keycloak.md` and `inventree.md` into the ports'
   READMEs, `events33.md` into Keycloak's "Known failures" in place of its mention of
   `events.spec.ts:33`. Have every figure and claim checked by someone else.
4. If not, tell the user so.

Say with the figures: I/O wait also counts requests the page isn't waiting for. Nearly all of
the gain is at page load. Part of InvenTree's comes from a login check it then skips. The rules
were learned from other tests than the measured ones, but the learner was tuned on these two
apps.

## Setting up a new machine

`ports/work/` is not in git. For each app run `ports/<app>/setup.sh` and
`ports/<app>/setup.sh --baseline`. The arms `profile` and `profile-ahead` need `profile-full.json`
from the archive in `ports/work/keycloak/`. Leave the machine alone while a round runs.

## tools.tgz

Scripts, recordings, older rows and the logs of the last round.

```
npm ci
mkdir ~/ra && tar xzf handoff/tools.tgz -C ~/ra && bash ~/ra/setup.sh .
```

| | |
|---|---|
| `verify.sh [seeds]` | random apps and the reviewers' scenarios; `{}` or no line after a fuzzer means no finding. `OLD` for a plain fetch in `past-poll` is a known limit |
| `recheck/try.sh` | replays, 10 s: early answers, backend reads, waiting |
| `mutate.mjs <checkout>` | 288 deliberate breaks, about 6 min; each must be noticed |
| `e2e-mut.mjs <copy of the repo>` | the same for the browser's half; it edits files, so give it a copy |
| `prun.mjs <checkout> 3` | the whole test suite, 2 min |
| `drive-test.sh <checkout>` | the measuring script against a stand-in suite |
| `numbers.mjs <app> <results dir>` | every figure the drafts quote |
| `backend-time.mjs`, `wait-by-kind.mjs <results dir>…` | backend time per call; waiting by kind of request |
| `locks.mjs <results dir>` | writes refused because the database was locked |
| `build-all.sh` | rebuilds both apps after a change to the framework |

`old-rows/` has the older rounds, `logs-59b2478/` the last one's logs. `numbers.mjs` and
`backend-time.mjs` need the logs next to the rows, where git ignores them.

## Tried and dropped

- Not holding reads back for repeated requests: Keycloak 275 s of waiting instead of 269.
- Letting the last look at an address decide: stale data in 46 of 6,000 random apps.
- Counting only proof that a read did not wait: stale data in 6% of random apps.
- Loose evidence for holding, strict for dropping: InvenTree 477 s instead of 459.
- One observation as evidence: 457 s, but a single stray one switched a safeguard off.

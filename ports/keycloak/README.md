# Keycloak — corpus app #8

Keycloak 26.7.0's admin console (`js/apps/admin-ui`), ported at the
`@keycloak/keycloak-admin-client` fetch seam. First JAVA backend in the corpus, first
fetch-based client (four earlier ports used axios, grafana used rxjs `fromFetch`), and
first OIDC **bearer** auth rather than cookies — so no `--cookie-authority`, which every
cookie-auth port has needed.

## Results

Read `docs/corpus.md` "Reading a byte number" first: the same bytes give three numbers
20x apart depending on the denominator.

| | baseline | ported | delta |
|---|---|---|---|
| suite total | 3086 MB | 3022 MB | **−2.1%** |
| marginal (what a warm cache still fetches) | 241 MB | 109 MB | **−54.9%** |
| the many-small slice (traffic the port moved) | 159 MB | 24 MB | **−84.9%** |
| wall clock, 421 pass-parity pairs | 19.7 min | 20.0 min | +1% |

The moved traffic is 100% small responses (0% bulk) across 1030 paths. Two truth pairs
agree: slice −84.9% / −85.5%, marginal −54.9% / −55.8%. The suite total does not
(−2.1% / −5.6%): 92% of it is the console's own bundle, re-downloaded because the harness
gives every test a cold browser.

Wall is parity. Two floor pairs agree: +8 ms and +28 ms median per test.

**Most of the slice is one uncompressed endpoint.** `/admin/serverinfo` is 138 of the
159 MB: ~323 KB, fetched on every console load, and stock Keycloak sends it uncompressed
(322,875 B on the wire against a 322,838 B plaintext frame). The session's
permessage-deflate compresses it; stock HTTP does not. So this −85% mostly measures
compression the stock server skips, not per-request overhead, and session bytes are one
counter, so serverinfo's share of the 24 MB can't be split out. The fair comparison is a
gzip-baseline arm (nocodb's `drive-apples.sh`); it has not been run for bytes. For waiting
it has: with the same compression on every arm, the port's lead over stock falls from 8.1%
to 2.3% ("The whole suite").

## Chain migration: fewer round trips, measured

The numbers above move one call per crossing. This measures the thing Tierless is for:
several calls in a row running as ONE crossing.

**The measure is I/O wait**: per test, the time the page has at least one fetch or
session crossing in flight, the union of those intervals, each ended at network
completion (`ports/report-io.mts`). HTTP is timed by the browser's network timing
(`installIoWait`, test patch 0005 on both arms); crossings by the latency relay in front
of the session socket (`wsIoTap`). Browser-side frame events can't time crossings: they
wait for the page's main thread (a 100 ms crossing during 300 ms of page CPU reads 321 ms
there, 107 ms in the relay). Wall clock also carries render, fixtures and Playwright's
100/250/500/1000 ms retry polling, so it's shown for reference only.

**The two kinds of interval are stamped in different places.** A crossing runs from its
request's first byte reaching the relay to its reply's last byte being written to the
browser. The browser's own interval for the same exchange is 1.2–1.6 ms longer
(`test/e2e/io-stamp-live.mts`, both transports). Stock has only HTTP intervals, so
`report-io.mts --cross-end=<ms>` ends every crossing that much later for a like-for-like
reading against stock. Results recorded before 2026-12-22 ended a crossing at its modeled
delivery time, 2.2–2.3 ms short of the browser's stamp, and every table in this README
except the whole suite's shows them as recorded. With `--cross-end=2.3` their "against
stock" figures move 0.6–1.5 points toward stock (client scopes at 80 ms: −17.6% reads
−16.6%; flows: −0.1% reads +0.8%) and "migration alone" moves by at most 0.3 points.

All runs: 80 ms injected RTT, three rounds per arm, arms interleaved within each round
(`drive-chains.sh`; rows and labelled intervals in `results/chains/` and
`results/flows/`), per-test medians summed over tests passing in every run of both arms.
Arms: stock; ported with nothing migrating; ported migrating on a locked profile from a
profiling run over the same specs (132 and 54 migrated crossings over the three rounds; 0
in the nothing-migrating arm).

| | migration alone (same build) | against stock | wall, migration alone |
|---|---|---|---|
| client scopes (2 specs, 21 tests) | **−18.3%** (36.2 → 29.6 s), 19 of 21 less, median −327 ms | −17.6% (35.9 → 29.6 s) | −7.6% |
| flows (1 spec, 23 tests) | **−2.6%** (27.7 → 27.0 s), 13 of 23 less, median −10 ms | −0.1% (27.0 → 27.0 s) | +0.5% |

The same arms on a **20 Mbit/s link** as well (`TIERLESS_BPS=20000000`: one modeled line
shared by every connection of both relays; `results/chains-20mbit/`,
`results/flows-20mbit/`). Every 20 Mbit/s result in this README except "The whole suite"
was measured before 2026-11-15 on the link model without TCP (no handshake, slow start or
idle restart; `docs/corpus.md`, "Bandwidth") and has not been re-run on the current model.
On the current model the port's console boot costs more than stock's over HTTP/1.1 and less
over HTTP/2, or slightly more there too if responses are compressed, which these figures do
not show (see "The whole suite"):

| | migration alone (same build) | against stock | ported, nothing migrating, against stock |
|---|---|---|---|
| client scopes (21 tests) | **−14.6%** (45.9 → 39.2 s), 18 of 21 less | **−17.7%** (47.6 → 39.2 s), 20 of 21 less | −3.6% |
| flows (24–25 tests) | **−2.7%** (39.1 → 38.0 s), 14 of 24 less | **−5.7%** (40.3 → 38.0 s), 19 of 24 less | −3.1% |

The ported build with nothing migrating waits +0.8% (client scopes) / +2.6% (flows) more
than stock. Per call a crossing costs the same as HTTP (median per-endpoint difference 0–1
ms over 25 and 35 endpoints). The measurable extra is `/admin/serverinfo`: 323 KB on
every console load, 136–137 ms per load against 122–125 ms stock. Measured against the real
server, the ~13 ms is: deflating the reply to 48 KB (4.5 ms at level 6), Node's HTTP
client reading the body (36 ms against curl's 32 ms), and encode/forward/inflate (~3 ms,
measured locally). The unlimited-bandwidth runs count the 275 KB saved for
nothing. On the 20 Mbit/s link they count, and the ported build with nothing migrating
waits 3.1–3.6% less than stock instead of 0.8–2.6% more. The gateway itself adds under 1 ms per call (request in to
reply out: 14 ms, of which Keycloak 14 ms). With unlimited bandwidth, the serverinfo cost
cancels the flows migration gain against stock; at 20 Mbit/s the flows arm waits 5.7% less
than stock.

**Client scopes: independent calls.** The client-scopes page's loader
(`ClientScopesSection.tsx`) and the client's scopes tab (`clients/scopes/ClientScopes.tsx`)
each make three `await adminClient.clientScopes…` calls in a row inside a React component.
Patch 0004 compiles them (`compile: 'auto'` + `closures`); a session twin of the admin
client serves the calls on the gateway, so each loader run is one crossing instead of
three. The scopes-tab and creation tests gain 470–680 ms of I/O wait each. These calls don't depend on
each other, so `Promise.all` in the app would save the same round trips: this shows the
mechanism on unmodified code, not a win the app couldn't get otherwise.

**Flows: dependent calls.** `Promise.all` can't collapse a call that needs the previous
one's result. The flow details page's loader (`FlowDetails.tsx`) is one: `getFlows()`,
find the flow by the route's `id`, throw `new Error(t("notFound"))` if missing, then
`getExecutions({ flow: flow.alias })`. It reads borrowed variables between the calls: `id`
is a string and travels with the run, and `t()` sits on a branch not taken, which the stop
rule skips. On a verification run over the spec, all 17 migrations finished on the gateway
(none went back to the browser mid-chain) and the browser fetched `/executions` 0 times.
The flow-details tests gain 100–200 ms of I/O wait each; the spec's other tests don't
load that page.

One test changes outcome at unlimited bandwidth: `flows.spec.ts:217 › edits flow details`
failed in 15 of 18 stock and nothing-migrating runs across three batches, and in 0 of 9
migrating runs (at 20 Mbit/s it passed in every run of every arm).
`EditFlowModal` is rendered with `flow!`, which stays undefined until this loader
finishes; at 80 ms RTT the test clicks "Edit info" first and the submit throws reading
`flow.id`. The migrating loader finishes one round trip sooner. It's a race, so this
shows the latency moved, not a fix.

**Permissions: fan-out.** Both permissions tabs list, then call per item inside
`Promise.all(items.map(async …))`: `clients/authorization/Permissions.tsx` one call per
permission, `permissions-configuration/PermissionsConfigurationTab.tsx` three in a row
(policies, scopes, resources), so stock pays 4 round trips per load. The inner async
function is plain code; on the gateway the borrowed admin client is replaced by its
session twin (hydration), so it runs there natively and a load is one crossing. Three
specs (`permissions/main.spec.ts`, `permissions/policy.spec.ts`,
`clients/authorization.spec.ts`; `results/perms/`, `results/perms-20mbit/`), 39 migrated
crossings per 3 rounds, 16 tests passing in every run:

| | migration alone | against stock | nothing migrating, against stock |
|---|---|---|---|
| 80 ms | −2.5% (23.6 → 23.0 s) | −1.2% | +1.3% |
| 80 ms + 20 Mbit/s | −2.4% (30.2 → 29.4 s) | **−6.9%** (31.6 → 29.4 s) | −4.7% |

Small totals because few measured tests open these tabs: `should create permission` (two
loads) gains 310–510 ms per run. The four evaluate/search tests that use
the tab most never run at 80 ms, on any arm including stock: the test before them
(`main.spec.ts:85`) fails with a server "policy already exists" conflict at that latency
(all 21 pass at RTT 0), and Playwright skips the rest of the describe.
The profile migrates all three fan-out loaders (`AuthorizationPermissions`,
`AuthorizationPolicies`, `PermissionsConfigurationTab`). An earlier profile missed the first:
profiling pages sent their trace once a second, and the harness closes a test's page
without a pagehide, so short tests lost their records (the authorization spec alone
delivered 1 record; 37 with the fix). Completed runs now send at once.

Of the 6 dependent chains in the console, 4 now run all their calls in one crossing: this
loader, `identity-providers/add/AdvancedSettings.tsx`'s loader, `DuplicateFlowModal`'s
submit, and `LinkIdentityProviderModal`'s submit (in link mode). The other 2 keep most of
their calls on the gateway:
- `FlowDetails`' `executeChange` reads the borrowed `flow.alias`, a nested primitive the
  caps view carries. Moving a sub-flow also fires `executeChange` once per child, a
  borrowed function, so that case goes home after `addFlowToFlow`.
- `ResetPasswordDialog` keeps `resetPassword` and `getCredentials` (which read the borrowed
  `user.id`) on the gateway, then goes home for its last call, whose argument is a
  translated string: the component's `t()` reads translations loaded in the browser,
  which the gateway doesn't have.

`LinkIdentityProviderModal` calls an imported helper, `convertFormValuesToObject`, between
admin-client calls, and `CreateClientScope` calls `changeScope` from a `.tsx` that also
exports components. Neither module loads whole on the gateway (`util.ts` imports UI code),
so the plugin slices the helper out with only the module code it reaches (docs/migrate-arm.md
"slices") and the migrated chain runs it there. The port shares no function by name and
stubs no module: patch 0004 is the plugin line (`compile: 'auto'`, `closures`, the twins
module) and a 31-line twins module — two `shareClass` calls and the gateway-side client.
The twins bundle is the admin client and its dependencies (346 KB).

Checked end to end after these compiler and runtime changes (last on 2026-11-07, with
module code by name, views by content and the compiler fix below): the ported arm
rebuilt, the four specs that exercise the chains (`autentication/flows.spec.ts`,
`identity-providers/saml.spec.ts`, `organization/idp.spec.ts`, `users/main.spec.ts`) and
the seven realm-settings spec files whose saves migrate, run on the locked profile at
80 ms + 20 Mbit/s: 78 of 81 pass. `realm-settings/oid4vci-attributes.spec.ts:365` fails
on every arm in nearly every run. The other two race the console on every arm: `:315` of the
same spec (next) and `users/main.spec.ts:285` ("Known failures").

`oid4vci-attributes.spec.ts:315` races the console twice, on every arm (a step-logging
copy of the test, 6 runs per arm, 2026-11-14). After a save the console re-fetches the
realm and `setupForm` resets every field to the server's value; the test picks its next
value 90–180 ms after the first save's alert, and when the reset lands after the pick the
pick is wiped, the field the test wants next never renders, and the test waits out its
timeout: 3 of 6 runs on stock, 4 of 6 with nothing migrating, 4 of 6 migrating. And its
second wait matches the first save's alert, still on screen (alerts live 8 s), so it reads
the server about 70 ms after clicking save: in an instrumented migrating run that read
returned the old value, and the right one once the second alert was up 190 ms later. The
save itself is correct on every arm; in the full suite the test failed in all 6 migrating
runs and in 3 of 6 others.

The first full-suite run after module code by name found a compiler bug: the gateway
bundle keeps only the imports the machine text references, and a spread's dots
(`...getAuthorizationHeaders(token)`) read as a property walk, so the import was dropped
and every migrated realm-settings save died with a `ReferenceError` the browser saw as a
silent rejection — 10 tests failing in all three profile runs and in no other arm. Fixed
in the compiler (a probe checks a helper reached only through a spread rides along); the
profile arm was re-measured.

**2026-11-14**, after sibling calls, slices, the view-budget fix and the reduced patch
(docs/migrate-arm.md): the ported arm rebuilt (74 machine bundles, all load in Node, none
reads a name it does not define), re-profiled over nine specs (the two client-scope specs,
three realm-settings specs, the four chain specs: 80 tests) and run migrating at 80 ms +
20 Mbit/s: 79 of 80 pass, 122 migrated crossings. `identity-providers/saml.spec.ts:87`
timed out waiting for a Save button that stays disabled while the form is not dirty: it
types into the form while the provider toggle's save is in flight, and that save's
`reset()` wiped the edit — the same race as `:315` above, in a handler that is not
compiled at all (one server call). The park log has 86 parks at 10 sites, every one after
the run's last server call except `AuthenticationSection.loader`'s sort: the two helper
calls that sent runs home mid-chain are gone (`EditClientScope`'s loader awaits its sibling
`determineScopeType` as a sub-frame; `CreateClientScope` calls the sliced `changeScope` on
the gateway), and all 13 realm-settings saves came home after their PUT (before, 5 of 26
came home first for a realm name the view budget had starved). On the two client-scope
specs the timing is unchanged — migration alone −14.6% (45.7 → 39.0 s, 21 of 21 tests in
every run, `results/chains-20mbit-v2/`), as before — because those specs reach the changed
sites twice a run (561 crossings over three runs against 567). Over the whole suite the
old park log counted 29 `determineScopeType` and 16 `changeScope` parks per run; the
whole-suite figures below were measured after these changes.

**Old against new framework, back to back** (2026-11-15). The framework at 401a7d0 (before
sibling calls, slices, the view budget, the reduced patch and the profile-download fix) and
the framework at HEAD each built their own console and learned their own profile over the
45 client-scope tests. Then 3 rounds of the fetch and migrating arms at 80 ms + 20 Mbit/s,
the order alternated per round, every run with the gateway's wire log (`results/ab-20mbit/`;
`node ports/report-ab.mjs results/ab-20mbit/old results/ab-20mbit/new`). Both builds compile
the same 95 programs. 44 tests pass in every run (`mappers.spec.ts:85` fails on stock too).

| | 401a7d0 | HEAD |
|---|---|---|
| Fetch arm I/O wait | 91.1 s | 91.0 s |
| Migrating arm I/O wait | 77.0 s | 75.0 s |
| Saving | 15.5 % | 17.6 % |
| Resumes per run | 136 | 109 |
| Mean resume | 107 ms | 112 ms |
| Mean resume, tests whose resume count did not change | 126.2 ms | 125.0 ms |
| Gateway time per resume | 24 ms | 28 ms |

HEAD's migrating arm is faster in every round (by 1.9, 2.3 and 1.8 s); within a build the
rounds vary by 1.0 s or less. All of the gain is in the 15 tests that open a client scope.
`EditClientScope`'s loader awaits `determineScopeType`: on the old framework that sent the
run home and back (29 times a run), on HEAD it runs as a sub-frame on the gateway. The other
29 tests change by +0.1, −0.3 and +0.2 s. A resume costs the same on both builds (126.2
against 125.0 ms over 123 resumes where the count did not change); the mean is longer on
HEAD only because the 27 resumes it no longer makes were short ones. Exec crossings on the
same API path differ by −0.1 ms on the fetch arm. On the migrating arm they are 1.6 ms
slower on HEAD, nearly all on the page's boot `GET /admin/realms/<id>`, whose gateway time did
not change. It takes about 90 or about 255 ms, and the slow case was the link model: the
console requests its 413 KB message bundle within about 2 ms of this call, and on the link
without TCP a reply that reached the line just behind the bundle waited for all of it
(165 ms). The port's reply comes one gateway hop later and lost that race more often. On
the TCP model it does not lose it over HTTP/1.1 (a median 94–95 ms on every arm), but over
HTTP/2 it does (whole suite, below).

An earlier comparison of these 44 tests against the whole-suite rows showed the same 16.2 s
saving before and after, and was not like for like: the old framework saves 16.2 s inside
the 434-test run and 14.2 s on its own 45-test runs. About 0.8 s of that gap is in the first
11 tests, where the whole suite had already warmed the gateway. The rest is in later tests on
the migrating arm only, measured on other days, on the whole-suite profile and in 4 shards;
the data cannot separate those.

Where migrated runs come home (`TIERLESS_PARK_LOG`, the gateway's park log), on the 81
tests of 2026-11-07: 59 parks at 9 sites. `RealmSettingsTabs.save` runs its PUT on the gateway
and comes home at `addAlert` in 21 of 26 saves (5 came home before the PUT, at the token
and base-URL read); `AuthenticationSection.loader` runs its REST fetch there and comes
home for `useLocaleSort`'s sort (24); the rest park on hook results and callbacks
(`addAlert`, `navigate`, `onClose`) after their last server call, which costs no extra
crossing.

## The whole suite

All 434 tests at 80 ms RTT + 20 Mbit/s on the TCP link model (`docs/corpus.md`,
"Bandwidth"), three rounds of the three arms over each transport
(`ports/keycloak/drive-full.sh`). Over HTTP/1.1 the session socket has its own connection;
over HTTP/2 it is a stream on the page's. The suite runs in 4 shards; a shard's three arms
run back to back on one machine, in rotating order (`containers.txt`). The profile is
learned from one full-suite profiling run and locked: 262–264 migrated crossings per run.
Per test the median I/O wait over rounds, crossings ended at the browser's stamp (above); a
test counts only if it passed in every run of both arms compared.

| | migration alone (fetch → profile) | against stock (baseline → profile) | nothing migrating (baseline → fetch) |
|---|---|---|---|
| **HTTP/2** | **−4.2%** (632.0 → 605.5 s, 357 tests) | **−8.1%** (668.5 → 614.7 s, 362) | **−4.1%** (658.7 → 632.0 s, 357) |
| each round alone | −4.1%, −4.5%, −3.1% | −8.0%, −8.3%, −8.0% | −4.0%, −4.0%, −5.1% |
| `client-scope` / all other directories | −21.1% / −1.3% | −22.4% / −5.7% | −1.6% / −4.4% |
| wall clock | −0.8% | −1.2% | −0.4% |
| **HTTP/2, all responses compressed** | **−4.8%** (514.4 → 489.9 s, 365) | **−2.3%** (513.8 → 501.9 s, 373) | **+2.1%** (496.8 → 507.4 s, 362) |
| each round alone | −5.7%, −4.5%, −4.5% | −2.6%, −2.4%, −1.6% | +2.8%, +1.8%, +2.6% |
| `client-scope` / all other directories | −23.3% / −1.8% | −21.7% / +0.8% | +2.1% / +2.2% |
| wall clock | −1.1% | +0.6% | +1.6% |
| **HTTP/1.1** | **−3.6%** (700.2 → 674.9 s, 353) | **−1.7%** (693.5 → 681.7 s, 356) | **+1.6%** (676.9 → 688.0 s, 349) |
| each round alone | −3.8%, −3.2%, −3.5% | −1.5%, −1.2%, −2.1% | +2.1%, +1.8%, +1.2% |
| `client-scope` / all other directories | −17.1% / −1.4% | −19.2% / +1.2% | −2.7% / +2.4% |
| wall clock | −0.6% | −1.3% | −0.9% |

HTTP/2: `node ports/report-io.mts ports/keycloak/results/full-20mbit-h2 --cross-end=1.4`,
measured 2026-12-22 to 24. Compressed: `results/full-20mbit-h2-gzip`, `--cross-end=1.4`,
2026-12-24 and 25. HTTP/1.1: `results/full-20mbit-v3`, `--cross-end=2.3`, 2026-12-18
and 19. One more HTTP/1.1 round on the HTTP/2 runs' code (`results/full-20mbit-h1-control`,
`--cross-end=1.4`, 2026-12-24) reads −2.8%, −0.6% and +2.3%, so the transport makes the
difference, not the code or the day. Wall clock counts against the migrating arm: only its
runs seed localStorage, which delays each page start by 40–50 ms (about 0.5%, calculated).

**One call makes that difference** between the transports. Every console load asks for
`/admin/serverinfo`, and on the port it is the first crossing on the socket, about 48 KB
after deflate. A socket with its own connection sends it in three slow-start flights: a
median 277–280 ms. On the page's HTTP/2 connection, whose window earlier downloads have
opened, it goes out in one: 138 ms.
(Linux TCP does the same: 279 and 135 ms.) Stock's 323 KB takes 241–242 ms on both. The call
moves the comparison with stock by 7.5–7.9 points, more than the whole difference between
the transports. The socket also opens in 85 ms instead of 165, but that saves nothing here:
the 413 KB message bundle downloads beside it and takes longer.

**Against a stock that compresses, most of the gain goes.** Keycloak sends serverinfo, the
message bundle and the scripts uncompressed even to a browser that offers gzip. With a proxy
that compresses them on every arm (`TIERLESS_GZIP=1`), stock's serverinfo takes 129 ms
instead of 242, against 137 on the port. The port then waits 2.3% less than stock, all of it
in `client-scope`: 276 of the 373 tests wait longer, the median test by 24 ms. With nothing
migrating it waits 2.1% more. Migration alone saves about as much as before.

Of the 10.6 s it waits more with nothing migrating, 6.0 s is the session socket opening
while no request is in flight. The socket starts to open a median 6 ms before the page's
first data request and is open about 65 ms before that request ends, so nothing waits for
it. Without the openings (`report-io.mts <dir> '^open socket' --cross-end=1.4`) the port
waits 0.9% more with nothing migrating and 3.5% less with migration.

Over HTTP/1.1 nothing has been measured with compression. The estimate is 4–5% more waiting
than stock, and about 8% more with nothing migrating. The same method put HTTP/2 at 2.1–2.8%
less and about 2% more, which the runs above confirmed; on other known cases it was off by up
to 1.9%.

**Migration saves where calls chain.** Over HTTP/2, 19.2 of the 26.5 s it saves are in
`client-scope`, 4.7 s in `clients` (−4.0%, 64 tests) and 1.7 s in `autentication` (−3.4%, 30
tests); the other 12 directories are each within 0.7 s of level. A resume takes a median
106 ms. The first on each gateway process takes 220–491 ms (median 290), mostly because the
gateway loads all 73 compiled modules then: with the modules loaded at gateway start it took
158–187 ms instead of 270–291 (3 boots each). `realm-settings/localization.spec.ts:38` always
holds one, so it waits a median 134 ms more when migrating. With compression migration saves
24.5 s, 16.7 of it in `client-scope` and 5.1 in `clients`.

**What the port costs over HTTP/2.** A small reply written behind a large one waits for it.
When the console boots straight into a test's realm, the read of that realm is stuck behind
the message bundle in 71% of boots with nothing migrating and 60% migrating, against 23% on
stock, probably because the port's reply comes one gateway hop later. That adds 3.5 and 2.8 s
per run, about 0.5%. Compressing the bundle removes this: 2% of those reads take over 120 ms
on every arm, against 80–85% on the port and 52% on stock without. And I/O wait does not
count scripts: the port's entry script is 945 KB against 845 KB (276 and 242 KB gzipped), and
on a cold cache, uncompressed, its first API call leaves a median 63 ms later than stock's.

**Reading single tests.** A test's window is Playwright's start time plus its duration.
For the first test of a describe whose `beforeAll` drives a page, the start time includes
the hook and the duration does not, so the window covers the hook and misses part of the
test. `events/list.spec.ts:64` reads 275 ms more when migrating over HTTP/2 for that reason;
read to the next test's start, the arms are level.

Per run 368–382 tests pass over HTTP/2, 370–387 with compression and 362–384 over HTTP/1.1;
32–51 are skipped, most because Playwright skips the rest of a serial `describe` after a
failure. The arms fail equally often (18.4, 18.9 and 18.1 tests per run for stock, fetch and
profile over the 30 runs), and 12 tests fail in every run they start in.

## Running it

```sh
bash ports/keycloak/setup.sh              # ported arm
bash ports/keycloak/setup.sh --baseline   # stock arm
bash ports/keycloak/drive-pair.sh                 # floor arms (wall clock)
MODE=truth bash ports/keycloak/drive-pair.sh      # truth+budget arms (bytes)
bash ports/keycloak/drive-full.sh                 # whole suite, three arms (I/O wait)
TIERLESS_H2=1 bash ports/keycloak/drive-full.sh   # the same over HTTP/2
TIERLESS_H2=1 TIERLESS_GZIP=1 bash ports/keycloak/drive-full.sh   # and with responses compressed
```

**Over HTTP/2** (`TIERLESS_H2=1`, any shaped run) the page and its session socket share one
TLS connection, as behind an HTTP/2 reverse proxy. The latency relay terminates TLS on
:18443; `ports/h2-front.mts` proxies requests to Keycloak over HTTP/1.1 and bridges the
socket, an Extended CONNECT stream (RFC 8441), to the gateway. With `TIERLESS_GZIP=1` it
also gzips, on every arm, the text, JSON and scripts Keycloak sends uncompressed. What the
setup does not show or adds:

- TLS handshakes and record overhead are not in the link model.
- The proxy costs a request 0.4–0.55 ms more than a crossing (two measurements on an idle
  machine), which favors the ported arms against stock by 0.13–0.2 points of I/O wait on
  the HTTP/1.1 campaign's calls.
- An upload above 64 KB pays one round trip per flow-control window. The suite's largest
  request is 13 KB.
- The relay sends bytes in arrival order, so a small reply waits for a larger one written
  before it, whichever is the socket's. A proxy that schedules by priority may differ:
  Chromium gives fetches a higher HTTP/2 priority than sockets.

`suite.mts` refuses a shaped run (exit 4) whose intervals do not fit its arm, for example a
ported build that fell back to the browser's fetch, or in which a socket did not ride the
page's HTTP/2 connection.

The distribution zip (168 MB) is shared by both arms; what differs is the one
`org.keycloak.keycloak-admin-ui-26.7.0.jar` we rewrite with this arm's console build. The
Java server is byte-identical in both arms — a stronger control than building it twice.

## Two things the server has to be told, or the suite measures nothing

**`--features`.** Their Admin UI E2E job starts the server with a feature list
(`.github/workflows/js-ci.yml`, job `admin-ui-e2e`), and 11 of the suite's 68 spec files
exercise UI that only exists when the matching feature is on: 4 oid4vci, 2 workflows, 2
permissions (`admin-fine-grained-authz:v2`), and one each for spiffe,
kubernetes-service-accounts and jwt-authorization-grant. Booting bare fails them on both
arms. `boot.mts` holds the list verbatim; `setup.sh` reads the same constant for its
snapshot boot, so the pristine database carries the schema those features create.

**`--hostname`.** Keycloak derives a realm's OIDC issuer from the request Host unless
pinned, and validates bearer tokens against it. The ported arm is the only arm reached by
TWO hosts — the browser logs in through the measurement relay (`:28080` truth, `:18080`
RTT) while admin-API crossings ride the session and arrive from the gateway on `:8080` —
so its token was minted for the relay host and rejected 401 on the backend host. The
console rendered "HTTP 401 Unauthorized" and every spec timed out. `boot.mts` takes the
browser-facing origin and pins it, which makes the issuer constant on both ports.

It hid because the two arms that work are the two that use one host: the baseline never
opens a session, and an unshaped ported arm has page and backend both on `:8080`. Only
ported+relay splits them — which is every arm that produces a byte number.

## Known failures

**Two tests race the console's own render**, on every arm and both transports.
`clients/scope.spec.ts:155` and `clients/initial-access.spec.ts:54` click, then read a
table once without retry. React removes the old table about 15 ms after the click, so the
read sees old rows, no rows or the right rows depending on the machine's speed. On one
container `scope:155` failed 9 of 11 runs over HTTP/1.1, stock included, where it passed 8
of 9 on others. Neither says anything about the transport.

**`users/main.spec.ts:285` races the console's refresh after a save**, on every arm. The
console shows the "saved" alert, then refetches the user and resets the form. The test adds
its next attribute row as soon as it notices the alert; when the reset lands after that, the
row is gone and the test waits out its 180 s. In 200 instrumented runs that order decided
every one, and with a wait before the next row it passed 52 of 52. Repeated unmodified at
80 ms over HTTP/2 (2026-12-24) it hung in 22 of 96 runs on stock, 31 of 81 with nothing
migrating and 12 of 45 migrating. How long the server has been up matters most: over all
repeats 77% of the first 4 runs after a boot hung and 23% from the 11th on. The port probably
makes it likelier: in the 30 whole-suite runs it hung in 10 of 20 on the ported arms and 0 of
10 on stock, and with the repeats above the difference is significant (p = 0.013, taking runs
as independent). The port's refresh ends about 3 ms later, which by calculation adds 5–8
points. At 90 ms round trip it hung every time (40 of 40).

**Three identity-provider tests hard-code `http://localhost:8080`**, so behind a relay, which
gives the console another origin, they failed on every arm in every run measured before
test patch 0006 (2026-12-24): `default-trust.spec.ts:33`, `oidc.spec.ts:36` and
`saml-signature-defaults.spec.ts:7`. With it all three passed in all 9 runs.

`clients/advanced.spec.ts:176` fails against the STOCK bundle too, verified in isolation.
`realm-roles/main.spec.ts:117`, `realm-settings/events.spec.ts:33` and
`identity-providers/saml.spec.ts:78` are flaky on both arms across runs; a failure
cascades, because Playwright skips the rest of a describe, which is why a 1-test failure
moves the pass count by 7. Pass-parity gating excludes them from every number above.
`autentication/flows.spec.ts:165` ends with a bind-flow save it doesn't wait for, then
`deleteRealm`; the two overlap on the server (H2 deadlock on `REALM_EVENTS_LISTENERS` in
`server.log`) and the test reads `unknown_error` — seen in 2 of 4 migrating runs and in
none of 7 others when first found; since then also on the stock and nothing-migrating
arms (`results/flows/` baseline-r1, fetch-r2; all 3 nothing-migrating runs of
2026-11-01), so it is a race on every arm, not the ported path's.
`users/main.spec.ts:90` fails on every arm: `User not found`, or an optimistic-lock
conflict on the credential row, which also occurred with nothing migrating.

**`realm-settings/events.spec.ts:33` races the console's own loading**, on every arm. Either
the realm's event settings arrive after the test's click and reset the form, or a refresh
after the save clears the search the test has typed. Repeated 40 times per arm (80 ms,
HTTP/2, 2026-12-26) it failed 25 times on stock, 20 with nothing migrating and 15 with
read-ahead.

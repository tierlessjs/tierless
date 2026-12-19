// ports/report-io.mts on synthetic rows: the per-test median over rounds is what gets
// summed, a test counts only if it passed in every run of both arms, labelled intervals
// beside the rows replace a row's ioWaitMs, and the sum is split by spec directory.
//
// Run:  node test/probes/report-io.mts
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(`${tmpdir()}/report-io-`);

const T = ["a/x.spec.ts:1 › one", "a/x.spec.ts:2 › two", "b/y.spec.ts:1 › three", "b/y.spec.ts:2 › four"];
// per arm: test -> I/O wait per round (null = failed in that round)
const arms: Record<string, (number | null)[][]> = {
  fetch: [[1000, 1200, 5000], [300, 300, 300], [400, 500, 600], [100, 100, 100]],
  profile: [[700, 800, 900], [300, 300, 300], [650, 550, 600], [100, null, 100]],
};
for (const [arm, tests] of Object.entries(arms)) for (let r = 0; r < 3; r++) {
  const rows = tests.map((v, t) => ({ id: T[t], status: v[r] === null ? "failed" : "passed", retry: 0, durationMs: 2000, ioWaitMs: v[r] ?? 0 }));
  writeFileSync(`${dir}/${arm}-r${r + 1}.jsonl`, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
}
// fetch round 1, test one: the row says 9999 ms, its intervals say 1000 ms (400 + 600 overlapping
// by 100, plus 100 of an interval that runs past the test's end; an interval with no start is ignored)
const rows = arms.fetch.map((v, t) => ({ id: T[t], status: "passed", retry: 0, durationMs: 2000, ioWaitMs: t === 0 ? 9999 : v[0], ...(t === 0 ? { startMs: 1000 } : {}) }));
writeFileSync(`${dir}/fetch-r1.jsonl`, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
writeFileSync(`${dir}/fetch-r1.io`, "1100 1500 http GET:/a\n1400 2000 cross exec:api.get(/b)\n2900 3400 cross resume\n0 2500 http GET:/no-start\n");

const r = spawnSync(process.execPath, ["ports/report-io.mts", dir], { cwd: ROOT, encoding: "utf8" });
rmSync(dir, { recursive: true });
const out = r.stdout + r.stderr;
const section = out.split("\n== ").find((s) => s.startsWith("fetch -> profile")) ?? "";

check("the report runs", r.status === 0);
check("a test that failed in one run of one arm is dropped from the comparison", section.includes("3 tests passing in all 3+3 runs (1 dropped)"));
check("per-test medians are summed (1200 + 300 + 500 -> 800 + 300 + 600), with the interval file replacing the row's 9999 ms",
  section.includes("I/O wait   2.0 s -> 1.7 s  (-15.0%)   1 tests less, median 0 ms per test"));
check("the sum is split by spec directory, largest saving first",
  /a +2 tests +1\.5 s -> +1\.1 s +\(-26\.7%\)\n +b +1 tests +0\.5 s -> +0\.6 s +\(20\.0%\)/.test(section));

const { pass, fail } = counts();
console.log(fail === 0 ? `OK — the I/O wait report sums per-test medians over tests passing in every run, by directory (${pass} checks)` : `FAIL (${pass} passed, ${fail} failed)\n${out}`);
process.exit(fail === 0 ? 0 : 1);

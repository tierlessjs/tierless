// Per-test I/O wait across arms (the measure reporter's ioWaitMs: the union of the page's
// in-flight fetches and session crossings inside each test's window — installIoWait).
//
//   node ports/report-io.mts <dir> [<regex>] [--cross-end=<ms>]     rows: <dir>/<arm>-r<n>.jsonl (drive-chains.sh)
//
// With a regex, intervals whose label matches are left out (every run then needs its .io
// file): `/admin/serverinfo|^open socket` reports a console's waits without its boot.
//
// --cross-end=<ms> is a sensitivity reading. The two kinds of interval end in different
// places: an HTTP call when the browser reports the response complete, a crossing or a
// socket opening when the relay hands the reply to the browser, which is earlier
// (test/e2e/io-wait-h2-live.mts measures the gap). This ends every crossing and opening
// that much later, as if the browser had stamped it.
//
// Per test and arm, the median over rounds; a test counts only if it passed in EVERY run
// of both arms compared. Each round alone (round n of both arms, same tests) shows how far
// the rounds agree. When the tests span several spec directories, the I/O wait is also
// split by directory, largest saving first. When a run's labelled intervals sit beside its rows
// (<arm>-r<n>.io), ioWaitMs is recomputed from them by the reporter's rule — the union of
// valid intervals inside the test's window — so a recorder fix applies to rows already on
// disk (rows recorded before the start-time guard counted a timing-less request, start 0,
// as waiting for the whole test). Wall clock (durationMs) is printed beside it for reference only:
// it also carries render, fixtures and Playwright's 100/250/500/1000 ms retry polling.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { unionMs } from "tierless/playwright";

interface Row { id: string; status: string; retry: number; durationMs: number; ioWaitMs?: number; startMs?: number }
const flag = process.argv.slice(2).find((a) => a.startsWith("--cross-end="));
const [dir, regex] = process.argv.slice(2).filter((a) => a !== flag);
if (!dir) { console.error("usage: node ports/report-io.mts <dir> [<regex>] [--cross-end=<ms>]"); process.exit(2); }
const without = regex ? new RegExp(regex) : undefined;
const crossEnd = flag ? Number(flag.split("=")[1]) : 0;

const runs: Record<string, Row[][]> = {};
for (const f of readdirSync(dir).filter((f) => /-r\d+\.jsonl$/.test(f)).sort()) {
  const rows = readFileSync(`${dir}/${f}`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row).filter((r) => r.retry === 0);
  const ioFile = `${dir}/${f.replace(/\.jsonl$/, ".io")}`;
  if ((without || crossEnd) && !existsSync(ioFile)) { console.error(`${ioFile} is missing: leaving intervals out or moving their ends needs every run's intervals`); process.exit(2); }
  if (existsSync(ioFile)) {
    const label = (l: string): string => l.slice(l.indexOf(" ", l.indexOf(" ") + 1) + 1);
    const iv = readFileSync(ioFile, "utf8").trim().split("\n").filter((l) => !without?.test(label(l))).map((l) => { const [s, e, kind] = l.split(" ", 3); return [Number(s), Number(e) + (kind === "http" ? 0 : crossEnd)] as [number, number]; }).filter(([s, e]) => s > 0 && e > s);
    for (const r of rows) if (typeof r.startMs === "number") r.ioWaitMs = unionMs(iv, r.startMs, r.startMs + r.durationMs);
  }
  (runs[f.replace(/-r\d+\.jsonl$/, "")] ||= []).push(rows);
}
const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const s1 = (ms: number): string => (ms / 1000).toFixed(1) + " s";

// arm -> test -> per-run rows; a test is usable when it passed with ioWaitMs in every run
const usable = (arm: string): Map<string, Row[]> => {
  const out = new Map<string, Row[]>();
  const all = runs[arm];
  for (const r of all[0]) {
    const rows = all.map((run) => run.find((x) => x.id === r.id));
    if (rows.every((x) => x?.status === "passed" && typeof x.ioWaitMs === "number")) out.set(r.id, rows as Row[]);
  }
  return out;
};

const compare = (a: string, b: string): void => {
  if (!runs[a] || !runs[b]) return;
  const A = usable(a), B = usable(b);
  const ids = [...A.keys()].filter((id) => B.has(id));
  const dropped = new Set([...runs[a][0], ...runs[b][0]].map((r) => r.id)).size - ids.length;
  const io = (m: Map<string, Row[]>, id: string): number => median(m.get(id)!.map((r) => r.ioWaitMs!));
  const wall = (m: Map<string, Row[]>, id: string): number => median(m.get(id)!.map((r) => r.durationMs));
  const ioA = ids.map((id) => io(A, id)), ioB = ids.map((id) => io(B, id));
  const sum = (xs: number[]): number => xs.reduce((x, y) => x + y, 0);
  const d = ids.map((_, i) => ioB[i] - ioA[i]);
  const wA = sum(ids.map((id) => wall(A, id))), wB = sum(ids.map((id) => wall(B, id)));
  console.log(`\n== ${a} -> ${b}: ${ids.length} tests passing in all ${runs[a].length}+${runs[b].length} runs (${dropped} dropped) ==`);
  console.log(`  I/O wait   ${s1(sum(ioA))} -> ${s1(sum(ioB))}  (${(100 * (sum(ioB) - sum(ioA)) / sum(ioA)).toFixed(1)}%)   ${d.filter((x) => x < 0).length} tests less, median ${median(d).toFixed(0)} ms per test`);
  if (runs[a].length > 1 && runs[a].length === runs[b].length) console.log(`  each round alone  ${runs[a].map((_, r) => { const x = sum(ids.map((id) => A.get(id)![r].ioWaitMs!)), y = sum(ids.map((id) => B.get(id)![r].ioWaitMs!)); return `${(100 * (y - x) / x).toFixed(1)}%`; }).join(", ")}`);
  console.log(`  wall       ${s1(wA)} -> ${s1(wB)}  (${(100 * (wB - wA) / wA).toFixed(1)}%)   reference only`);
  const dirs = new Map<string, { n: number; a: number; b: number }>();
  ids.forEach((id, i) => { const k = id.split("/")[0]; const e = dirs.get(k) ?? { n: 0, a: 0, b: 0 }; e.n++; e.a += ioA[i]; e.b += ioB[i]; dirs.set(k, e); });
  if (dirs.size > 1) for (const [k, e] of [...dirs].sort((x, y) => (x[1].b - x[1].a) - (y[1].b - y[1].a))) console.log(`    ${k.padEnd(22)} ${String(e.n).padStart(3)} tests  ${s1(e.a).padStart(8)} -> ${s1(e.b).padStart(8)}  (${(100 * (e.b - e.a) / e.a).toFixed(1)}%)`);
  const ranked = ids.map((id, i) => ({ id, a: ioA[i], b: ioB[i] })).sort((x, y) => (x.b - x.a) - (y.b - y.a));
  for (const r of ranked.length <= 8 ? ranked : [...ranked.slice(0, 5), ...ranked.slice(-3)]) console.log(`  ${String(Math.round(r.a)).padStart(6)} -> ${String(Math.round(r.b)).padStart(6)} ms  ${r.id.slice(0, 90)}`);
};

for (const f of Object.keys(runs)) console.log(`${f}: ${runs[f].length} run(s)`);
if (without) console.log(`leaving out intervals matching ${without}`);
if (crossEnd) console.log(`crossings and socket openings end ${crossEnd} ms later`);
compare("fetch", "profile");     // migration alone: same build, one variable
compare("baseline", "profile");  // against stock
compare("baseline", "fetch");    // the compiled build's own cost when nothing migrates
for (const arm of ["fetch", "profile"]) {                 // learned read-ahead (docs/read-ahead.md), with and without migration
  compare(arm, arm + "-ahead");
  compare("baseline", arm + "-ahead");
}

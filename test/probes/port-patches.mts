// Every port's recipe names patches that exist and parse. A patch edited by hand can carry
// a hunk header that no longer counts its lines; it then fails only when someone rebuilds
// the port from the recipe. `git apply --numstat` reads a patch without the app's source.
//
// Run:  node test/probes/port-patches.mts
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeCounter } from "../lib/check.mts";

const { check, counts } = makeCounter();
const PORTS = fileURLToPath(new URL("../../ports/", import.meta.url));
const parses = (file: string): string => spawnSync("git", ["apply", "--numstat", file], { encoding: "utf8" }).stderr.trim();

for (const name of readdirSync(PORTS).filter((n) => existsSync(path.join(PORTS, n, "recipe.json")))) {
  const dir = path.join(PORTS, name);
  const recipe = JSON.parse(readFileSync(path.join(dir, "recipe.json"), "utf8")) as { patches?: string[]; commonPatches?: string[]; testPatches?: string[] };
  const named = [...(recipe.commonPatches ?? []), ...(recipe.patches ?? []), ...(recipe.testPatches ?? [])];
  const bad = named.map((p) => (existsSync(path.join(dir, p)) ? parses(path.join(dir, p)) : `no such file: ${p}`)).filter(Boolean);
  check(`${name}: ${named.length} patches exist and parse`, named.length > 0 && !bad.length, bad);
}

// the check itself: one line more than the header counts is caught
const tmp = mkdtempSync(`${tmpdir()}/port-patches-`);
const good = "--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n a\n+b\n c\n";
writeFileSync(path.join(tmp, "good.patch"), good);
writeFileSync(path.join(tmp, "bad.patch"), good.replace("+1,3", "+1,4"));
check("a hunk header that miscounts its lines is caught", parses(path.join(tmp, "good.patch")) === "" && /corrupt patch/.test(parses(path.join(tmp, "bad.patch"))));
rmSync(tmp, { recursive: true, force: true });

const { pass, fail } = counts();
console.log(fail ? `\n${fail} failed` : `\nOK — every port recipe's patches exist and parse (${pass} checks)`);
process.exit(fail ? 1 : 0);

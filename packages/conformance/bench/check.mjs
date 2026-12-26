/*
 * The benchmark as a regression check (CI): every p50 of a run (bench/run.ts --json) must stay
 * under baseline p50 × factor + slackMs. The bounds are loose on purpose: CI machines differ from
 * the baseline's and are noisy; this catches a change that makes an operation several times slower.
 *
 *   node packages/conformance/bench/check.mjs <run.json> [baseline.json]
 */
import { readFile } from "node:fs/promises";

const [runFile, baselineFile = new URL("./baseline.json", import.meta.url)] = process.argv.slice(2);
if (!runFile) {
  console.error("usage: check.mjs <run.json> [baseline.json]");
  process.exit(2);
}
const run = JSON.parse(await readFile(runFile, "utf8"));
const baseline = JSON.parse(await readFile(baselineFile, "utf8"));
let failed = 0;
const rows = [];
for (const r of run.results) {
  const base = baseline.p50Ms[r.name];
  if (base === undefined) {
    rows.push(`  ${r.name}: p50 ${r.p50Ms} ms (no baseline)`);
    continue;
  }
  const bound = Math.round((base * baseline.factor + baseline.slackMs) * 100) / 100;
  const ok = r.p50Ms <= bound;
  if (!ok) failed++;
  rows.push(`${ok ? "  " : "! "}${r.name}: p50 ${r.p50Ms} ms, baseline ${base} ms, bound ${bound} ms`);
}
for (const name of Object.keys(baseline.p50Ms)) if (!run.results.some((r) => r.name === name)) rows.push(`  ${name}: not measured`);
console.log(rows.join("\n"));
if (failed) {
  console.error(`${failed} operation(s) over their bound`);
  process.exit(1);
}

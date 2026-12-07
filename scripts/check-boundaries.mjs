#!/usr/bin/env node
/**
 * Import boundaries between packages and entries.
 *
 * Each rule is `rules/<id>.yml`, an ast-grep-compatible rule with no
 * `files` / `ignores` (astscan rejects them), so a rule's scope is the paths
 * listed for it in BOUNDARIES below and nowhere else. astscan
 * (mizchi/astscan, installed by scripts/install-astscan.sh) runs them in CI;
 * ast-grep runs the same files locally.
 *
 * A rule that cannot fail is indistinguishable from a rule that passes, so
 * every rule also has seeded violations in rules/fixtures/<id>/invalid (one
 * violation form per file) and near misses in rules/fixtures/<id>/valid.
 * `--self-test` requires every invalid file to be flagged and no valid file.
 *
 * Usage (repo root):
 *   node scripts/check-boundaries.mjs              scan the real tree
 *   node scripts/check-boundaries.mjs --self-test  scan the fixtures
 *   BOUNDARY_SCANNER=ast-grep node scripts/check-boundaries.mjs
 *
 * Exit: 0 clean, 1 violation or self-test failure, 2 setup error.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const rulesDir = join(root, "rules");

/** Each rule and the paths it scans (relative to the repo root). */
const BOUNDARIES = [
  // The core stays importable in a Worker: no Node built-ins, no drivers.
  { id: "roadrunner-core-no-driver-import", paths: ["packages/roadrunner/src/index.ts", "packages/roadrunner/src/core"] },
  // Dependency direction is roadrunner <- lightbringer <- chaosbringer.
  { id: "roadrunner-no-consumer-import", paths: ["packages/roadrunner"] },
];

const scanner = process.env.BOUNDARY_SCANNER || "astscan";
const isAstGrep = ["ast-grep", "sg"].includes(basename(scanner));
const selfTest = process.argv.includes("--self-test");

function setupError(message) {
  console.error(`check-boundaries: ${message}`);
  process.exit(2);
}

// The table, the rule files and the fixtures must agree, or a rule silently
// runs on nothing.
const listed = new Set(BOUNDARIES.map((b) => b.id));
if (!existsSync(rulesDir)) setupError("rules/ does not exist");
for (const file of readdirSync(rulesDir).filter((f) => f.endsWith(".yml"))) {
  if (!listed.has(basename(file, ".yml"))) setupError(`rules/${file} is not listed in BOUNDARIES, so nothing runs it`);
}
for (const { id, paths } of BOUNDARIES) {
  const file = join(rulesDir, `${id}.yml`);
  if (!existsSync(file)) setupError(`rules/${id}.yml does not exist`);
  const declared = /^id:\s*(\S+)\s*$/m.exec(readFileSync(file, "utf8"))?.[1];
  if (declared !== id) setupError(`rules/${id}.yml declares id ${JSON.stringify(declared)}`);
  // ast-grep exits 0 for a path that does not exist, so a renamed directory
  // would make the rule pass on nothing.
  for (const p of paths) if (!existsSync(join(root, p))) setupError(`${id}: scan path ${p} does not exist`);
}

/** Matches of rule `id` under `paths`, as ast-grep stream JSON objects. */
function scan(id, paths) {
  const args = ["scan", "--rule", join(rulesDir, `${id}.yml`), "--json=stream"];
  if (!isAstGrep) args.push("--fail-on-skipped");
  args.push("--", ...paths);
  const r = spawnSync(scanner, args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) {
    setupError(`could not run ${scanner} (${r.error.message}). Install astscan with scripts/install-astscan.sh <dir>, or set BOUNDARY_SCANNER=ast-grep`);
  }
  if (r.status !== 0 && r.status !== 1) setupError(`${scanner} exited ${r.status} for ${id}:\n${r.stderr}`);
  const matches = r.stdout.split("\n").filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return setupError(`${scanner} printed a non-JSON line for ${id}: ${line.slice(0, 200)}`);
    }
  });
  // Exit status and output must agree; otherwise the rule is not
  // error-severity or the scanner's contract changed.
  if ((r.status === 1) !== matches.length > 0) {
    setupError(`${scanner} exited ${r.status} with ${matches.length} match(es) for ${id}`);
  }
  return matches;
}

const where = (m) => `${m.file}:${m.range.start.line + 1}:${m.range.start.column + 1}`;

if (selfTest) {
  let problems = 0;
  for (const { id } of BOUNDARIES) {
    const dir = (kind) => `rules/fixtures/${id}/${kind}`;
    for (const kind of ["invalid", "valid"]) {
      if (!existsSync(join(root, dir(kind)))) setupError(`${dir(kind)} does not exist: every rule needs seeded violations and near misses`);
    }
    for (const kind of ["invalid", "valid"]) {
      if (!readdirSync(join(root, dir(kind))).some((f) => f.endsWith(".ts"))) setupError(`${dir(kind)} has no .ts files`);
    }
    const seeded = readdirSync(join(root, dir("invalid"))).filter((f) => f.endsWith(".ts"));
    const flagged = new Set(scan(id, [dir("invalid")]).map((m) => basename(m.file)));
    for (const f of seeded) {
      if (!flagged.has(f)) {
        problems++;
        console.log(`  FAIL ${id}: seeded violation ${dir("invalid")}/${f} was not flagged`);
      }
    }
    for (const m of scan(id, [dir("valid")])) {
      problems++;
      console.log(`  FAIL ${id}: near miss ${where(m)} was flagged`);
    }
  }
  if (problems > 0) {
    console.log(`check-boundaries --self-test: ${problems} problem(s) (${scanner})`);
    process.exit(1);
  }
  console.log(`check-boundaries --self-test: ${BOUNDARIES.length} rule(s) flag every seeded violation and no near miss (${scanner})`);
  process.exit(0);
}

let violations = 0;
for (const { id, paths } of BOUNDARIES) {
  for (const m of scan(id, paths)) {
    violations++;
    console.log(`  FAIL ${where(m)} ${id}: ${m.message}`);
  }
}
if (violations > 0) {
  console.log(`check-boundaries: ${violations} violation(s) (${scanner})`);
  process.exit(1);
}
console.log(`check-boundaries: ${BOUNDARIES.length} rule(s) clean (${scanner})`);

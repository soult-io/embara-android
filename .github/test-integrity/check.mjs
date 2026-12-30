#!/usr/bin/env node
// Test-integrity check (Plane AGENTIC-61): finds TypeScript/JavaScript, Kotlin and Python tests
// that cannot fail.
// Runs on node or bun, no install; Python tests also need python3 (3.10 or later). Rules, limits and rollout: SPEC.md in the agents repo.
//   check.mjs --all [dir]        every test file under dir (the audit report)
//   check.mjs --base <ref>       the test files changed since <ref> (a pull request)
//   --report-only                print the findings, exit 0
// Exit 0 = clean, 1 = findings, 2 = the check could not run (treat as a failure).
import { resolve } from "node:path";
import { checkAll, checkDiff } from "./rules.mjs";

function main(argv) {
  const reportOnly = argv.includes("--report-only"), args = argv.filter((a) => a !== "--report-only");
  let result;
  if (args[0] === "--all" && args.length <= 2) result = checkAll(resolve(args[1] ?? "."));
  else if (args[0] === "--base" && args[1] && args.length === 2) result = checkDiff(process.cwd(), args[1], process.env.PR_BODY ?? "");
  else throw new Error("usage: check.mjs (--all [dir] | --base <ref>) [--report-only]");
  for (const f of result.findings) console.log(`${f.file}:${f.line}: ${f.rule}: ${f.message}`);
  console.log(`test-integrity: ${result.findings.length} finding(s) in ${result.files} test file(s), ${result.tests} test(s)`);
  for (const n of result.notes) console.log(`  ${n}`);
  return result.findings.length && !reportOnly ? 1 : 0;
}

// Always runs: an "is this the main module" test would turn into a silent pass when it is wrong.
try { process.exitCode = main(process.argv.slice(2)); }
catch (e) { console.error(`test-integrity: could not run: ${e.message}`); process.exitCode = 2; }

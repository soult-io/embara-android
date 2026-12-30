// The languages of the test-integrity check besides TypeScript/JavaScript (rules.mjs). See SPEC.md.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkKotlin, isKotlinTestFile, sharedAsserters } from "./kotlin.mjs";

const PYTHON_TEST = /(^|\/)(test[-_][^/]*|[^/]*_test|tests?)\.py$/, IN_TEST_FOLDER = /(^|\/)tests?\//;
const PYTHON_RULES = join(dirname(fileURLToPath(import.meta.url)), "python_rules.py");
const OTHER_TESTS = /(^|\/)(test[-_][^/]*\.(sh|bash|bats)|[^/]*[-_.]test\.(sh|bash|bats)|[^/]*\.bats|[^/]*Tests?\.(java|groovy|swift)|[^/]*_test\.(go|rb|exs))$/;

const MAYBE_PYTHON_TEST = /(^|\/)(test[^/]*|[^/]*_tests)\.py$/; // unittest collects testfoo.py; testutils.py is a helper

const isPythonTest = (file, text) => PYTHON_TEST.test(file) || ((IN_TEST_FOLDER.test(file) || MAYBE_PYTHON_TEST.test(file)) &&
  !/(^|\/)conftest\.py$/.test(file) && /^\s*(async\s+)?def test/m.test(text));

/** Reads the files with Python's own parser. A missing or broken python3 stops the check (exit 2). */
function checkPython(files, root) {
  // Through a file, not stdin: node's synchronous pipe sometimes never ends with an input just under 64 KiB.
  const folder = mkdtempSync(join(tmpdir(), "test-integrity-")), job = join(folder, "job.json");
  let results;
  try {
    writeFileSync(job, JSON.stringify({ root, files }));
    results = JSON.parse(execFileSync("python3", ["-I", "-B", PYTHON_RULES, job], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 120_000, stdio: ["ignore", "pipe", "inherit"] }));
  } finally { rmSync(folder, { recursive: true, force: true }); }
  if (results.length !== files.length) throw new Error("python_rules.py did not answer for every file");
  return results;
}

/** check(files, root, sources): one {tests, findings, comments} per file, with `script` for a plain script and
 *  `empty` for a file in which no test was found; sources() reads every file of the language.
 *  ownRules: rules only this language has. */
export const LANGUAGES = [
  { name: "kotlin", extension: /\.kt$/, isTest: isKotlinTestFile, ownRules: [],
    check: (files, root, sources) => { const shared = sharedAsserters(sources()); return files.map((f) => checkKotlin(f.text, f.file, shared)); } },
  { name: "python", extension: /\.py$/, isTest: isPythonTest, ownRules: ["never-runs"], check: checkPython },
];

/** Files that look like tests and that no rule reads, so that the log shows the gap. */
export const notRead = (files, read) => files.filter((f) => OTHER_TESTS.test(f) ||
  (/\.py$/.test(f) && IN_TEST_FOLDER.test(f) && !/(^|\/)(__init__|conftest)\.py$/.test(f) && !isPythonTest(f, read(f))));

// Rules of the test-integrity check (Plane AGENTIC-61): tests that cannot fail. Command line: check.mjs.
// Limits and rollout: _system/test-integrity/SPEC.md in the agents repo.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { LANGUAGES, notRead } from "./languages.mjs";

const { parse } = createRequire(import.meta.url)("./vendor/babel-parser.cjs");

const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;
const WAIVABLE = ["no-assertion", "tautology", "swallowed-failure", "clock-time-bomb", "skip-or-focus", "unrecognised-test"];
const TEST_MODULES = /^(bun:test|node:test|vitest|@jest\/globals|@playwright\/test)$/;
const NEVER_RUNS = ["skip", "todo", "fixme"];
const IN_TEST = new Set(["skip", "fixme", "fail"]); // Playwright: test.skip(condition, "why") in a test body
const NOT_TESTS = new Set(["describe", "step", "extend", "use", "slow", "setTimeout", "info", "configure",
  "beforeEach", "afterEach", "beforeAll", "afterAll", "before", "after", "mock"]);
const MODIFIERS = new Set(["skip", "only", "todo", "fails", "failing", "fail", "fixme", "concurrent", "sequential",
  "serial", "each", "for", "if", "skipIf", "runIf", "todoIf", "failingIf"]);
const ASSERT_MODULES = /^(node:)?assert(\/strict)?$/;
const ASSERT_NAME = /^(assert|expect)(?![a-z])/; // expectRow(), not expectedRow()
const FAKE_CLOCK = /\b(useFakeTimers|setSystemTime|mockdate|clock\.(install|setFixedTime|setSystemTime))\b/i;
const YEAR = /(?<![\w.-])20\d\d(?!\d|\w)/;
const WAIVER = /^\s*test-integrity-ignore:\s*([\w-]+)\s*(.*)$/;

// --- syntax tree helpers --------------------------------------------------------------------------
function parseSource(text, file) {
  const jsx = /\.[cm]?ts$/.test(file) ? [] : ["jsx"]; // `<T>x` casts and JSX cannot both be read
  const read = (decorators) => parse(text, { sourceType: "unambiguous", allowReturnOutsideFunction: true,
    plugins: ["typescript", decorators, "explicitResourceManagement", ...jsx] });
  try { return read("decorators"); }
  catch (e) { try { return read("decorators-legacy"); } catch { throw e; } } // parameter decorators
}
function* children(node) {
  for (const key in node) {
    if (key === "loc" || key.endsWith("omments") || key === "tokens") continue;
    const v = node[key];
    if (Array.isArray(v)) { for (const x of v) if (x && typeof x.type === "string") yield x; }
    else if (v && typeof v.type === "string") yield v;
  }
}
function some(node, pred) {
  if (pred(node)) return true;
  for (const c of children(node)) if (some(c, pred)) return true;
  return false;
}
function visit(node, fn) { fn(node); for (const c of children(node)) visit(c, fn); }
const isFn = (n) => n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression" || n?.type === "FunctionDeclaration";
const isCall = (n) => n?.type === "CallExpression" || n?.type === "OptionalCallExpression";
const isMember = (n) => n?.type === "MemberExpression" || n?.type === "OptionalMemberExpression";
/** `a.b(x).c` -> {root: "a", names: ["b", "c"], calls: [the a.b(x) call]} */
function chain(node) {
  const names = [], calls = [];
  let n = node;
  for (;;) {
    if (isCall(n)) { calls.unshift(n); n = n.callee; }
    else if (isMember(n)) { names.unshift(!n.computed ? n.property.name : n.property.type === "StringLiteral" ? n.property.value : "[]"); n = n.object; }
    else if (n?.type === "TaggedTemplateExpression") n = n.tag; // test.each`...`
    else if (n?.type === "AwaitExpression" || n?.type === "ParenthesizedExpression") n = n.argument ?? n.expression;
    else if (n?.type === "TSNonNullExpression" || n?.type === "TSAsExpression") n = n.expression;
    else return { root: n?.type === "Identifier" ? n.name : null, names, calls };
  }
}

// --- which calls are tests, which are assertions --------------------------------------------------
/** Names that start a test -> the modifiers they carry: test, it, imports under another name, and local
 *  aliases (`const itDb = db ? it : it.skip` carries none, `const off = it.skip` carries skip). */
const testRoots = (ast) => aliases(ast, new Map([["test", []], ["it", []], ["xit", ["skip"]], ["xtest", ["skip"]], ["fit", ["only"]]]), ["test", "it"]);
const groupRoots = (ast) => aliases(ast, new Map([["describe", []], ["suite", []], ["xdescribe", ["skip"]], ["fdescribe", ["only"]]]), ["describe", "suite"]);
function aliases(ast, roots, imported) {
  visit(ast, (n) => {
    if (n.type === "ImportDeclaration" && TEST_MODULES.test(n.source.value))
      for (const x of n.specifiers) if ((x.type === "ImportDefaultSpecifier" && imported[0] === "test") || imported.includes(x.imported?.name)) roots.set(x.local.name, []);
    if (n.type !== "VariableDeclarator" || n.id.type !== "Identifier" || !n.init || isFn(n.init)) return;
    const options = n.init.type === "ConditionalExpression" ? [n.init.consequent, n.init.alternate] : [n.init];
    const c = options.map(chain).find((x) => roots.has(x.root) && x.names.every((m) => MODIFIERS.has(m) || m === "extend"));
    if (c) roots.set(n.id.name, options.length > 1 ? [] : [...roots.get(c.root), ...c.names.filter((m) => m !== "extend")]);
  });
  return roots;
}
/** {node, fn, mods} when `n` declares a test, else null; fn is null when the body cannot be found.
 *  `test.step`, `test.describe` and the in-test `test.skip(condition, "why")` are not declarations. */
function asTest(n, roots, functions) {
  if (!isCall(n)) return null;
  const c = chain(n), [title, second] = n.arguments;
  if (!roots.has(c.root) || !title || NOT_TESTS.has(c.names[0])) return null;
  if (!c.names.every((m) => MODIFIERS.has(m))) return n.arguments.some(isFn) ? { node: n, fn: null, mods: [] } : null; // it.effect(...)
  if (isFn(title)) return c.names.length ? null : { node: n, fn: title, mods: [] }; // node:test without a title
  const isText = (x) => x?.type === "StringLiteral" || x?.type === "TemplateLiteral";
  const mods = [...roots.get(c.root), ...c.names];
  mods.push(...optionModifiers(n));
  if (!second) return isText(title) && mods.some((m) => NEVER_RUNS.includes(m)) ? { node: n, fn: null, mods } : null;
  if (isText(second) && !isFn(n.arguments[2])) return null;
  let fn = n.arguments.find(isFn);
  for (const a of fn ? [] : n.arguments.slice(1)) { // runCase, or withDb(async (db) => { ... })
    if (a.type === "Identifier") fn ??= functions.get(a.name);
    else if (isCall(a)) fn ??= a.arguments.findLast(isFn); // the body is the last one, after any set-up
  }
  if (!fn && !isText(title) && IN_TEST.has(c.names.at(-1)) && !isCall(n.callee)) return null; // test.skip(LIVE, WHY) inside a test
  return { node: n, fn: fn ?? null, mods };
}
/** skip, todo or only set in an option object: `test("x", { skip: true }, fn)`. */
function optionModifiers(call) {
  const set = (q) => ["skip", "todo", "only"].includes(q.key?.name) && literal(q.value) !== UNKNOWN && literal(q.value);
  return call.arguments.flatMap((o) => (o.type === "ObjectExpression" ? o.properties.filter(set).map((q) => q.key.name) : []));
}
/** Functions of the file by name. */
function localFunctions(ast) {
  const out = new Map();
  visit(ast, (n) => {
    if (n.type === "FunctionDeclaration" && n.id) out.set(n.id.name, n);
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && isFn(n.init)) out.set(n.id.name, n.init);
  });
  return out;
}
/** Names in this file that assert when called: from node:assert, and functions containing an assertion
 *  (methods are kept as ".name"). Code under test is not one, though it may throw or call its own
 *  `assertValid()`: outside test files only `expect` and node:assert count. */
function asserters(ast, file, seen = new Map()) {
  if (seen.has(file)) return seen.get(file);
  const names = new Set();
  seen.set(file, names);
  for (const n of ast.program.body) {
    if (n.type !== "ImportDeclaration") continue;
    const from = n.source.value;
    const helper = from.startsWith(".") ? loadHelper(file, from, seen) : null;
    for (const s of n.specifiers) {
      const imported = s.type === "ImportSpecifier" ? (s.imported.name ?? s.imported.value) : "default";
      if (ASSERT_MODULES.test(from) || helper?.has(imported)) names.add(s.local.name);
      if (s.type === "ImportNamespaceSpecifier" && helper?.size) names.add(s.local.name);
    }
  }
  const fns = [...localFunctions(ast)], strict = !TEST_FILE.test(file);
  visit(ast, (n) => {
    if ((n.type === "ObjectMethod" || n.type === "ClassMethod") && n.key.type === "Identifier") fns.push([`.${n.key.name}`, n]);
    if (n.type === "ObjectProperty" && n.key.type === "Identifier" && isFn(n.value)) fns.push([`.${n.key.name}`, n.value]);
    if (n.type === "ExportDefaultDeclaration" && isFn(n.declaration)) fns.push(["default", n.declaration]);
  });
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, fn] of fns) if (!names.has(name) && some(fn.body, (n) => isAssertionCall(n, names, strict))) { names.add(name); grew = true; }
  }
  return names;
}
function loadHelper(file, from, seen) {
  const base = resolve(dirname(file), from);
  const stem = base.replace(/\.[cm]?js$/, "");
  for (const p of [base, ...["ts", "tsx", "mts", "js", "mjs", "jsx"].flatMap((e) => [`${stem}.${e}`, join(base, `index.${e}`)])]) {
    if (!existsSync(p) || !statSync(p).isFile() || !/\.[cm]?[jt]sx?$/.test(p)) continue;
    try { return asserters(parseSource(readFileSync(p, "utf8"), p), p, seen); } catch { return null; }
  }
  return null;
}
/** `expect(x).toBe(y)`, `assert(x)`, `fc.assert(...)` or a call to an asserter. A bare `expect(x)` has
 *  no matcher and checks nothing. */
function isAssertionCall(n, names, strict = false) {
  if (!isCall(n)) return false;
  const c = chain(n);
  if (c.root === "expect") { // expect.any() and friends only build a value
    if (c.calls[0].callee.type === "Identifier") return c.names.length > 0;
    return ["soft", "poll"].includes(c.names[0]) ? c.names.length > 1 : ["assertions", "hasAssertions", "unreachable", "fail"].includes(c.names[0]);
  }
  if (c.root === "console") return false; // console.assert only logs
  if (c.root && names.has(c.root)) return true;
  if (strict) return false;
  if (c.root && ASSERT_NAME.test(c.root)) return true;
  const last = c.names.at(-1);
  return last !== undefined && isMember(n.callee) && (ASSERT_NAME.test(last) || (last === "should" || names.has(`.${last}`)));
}
/** Whether a piece of a test body asserts. A throw counts (`if (!row) throw new Error("no row")`), but
 *  not inside a nested function: that is a stub (`() => { throw ... }`). `skip` prunes a node type. */
function asserts(node, names, skip, nested = false) {
  if (node.type === skip) return false;
  if (isAssertionCall(node, names) || (node.type === "ThrowStatement" && !nested)) return true;
  const inner = nested || isFn(node) || node.type === "ObjectMethod" || node.type === "ClassMethod";
  for (const c of children(node)) if (asserts(c, names, skip, inner)) return true;
  return false;
}

// --- tautologies ----------------------------------------------------------------------------------
const UNKNOWN = Symbol("unknown");
function literal(n) {
  switch (n?.type) {
    case "StringLiteral": case "NumericLiteral": case "BooleanLiteral": return n.value;
    case "NullLiteral": return null;
    case "Identifier": return n.name === "undefined" ? undefined : UNKNOWN;
    case "TemplateLiteral": return n.expressions.length ? UNKNOWN : n.quasis[0].value.cooked;
    case "UnaryExpression": { const v = literal(n.argument);
      return v === UNKNOWN ? v : n.operator === "!" ? !v : n.operator === "-" ? -v : UNKNOWN; }
    default: return UNKNOWN;
  }
}
const EQUAL = new Set(["toBe", "toEqual", "toStrictEqual"]);
const NULLARY = { toBeTruthy: (v) => !!v, toBeFalsy: (v) => !v, toBeDefined: (v) => v !== undefined,
  toBeUndefined: (v) => v === undefined, toBeNull: (v) => v === null };
const pure = (n) => !some(n, (x) => isCall(x) || x.type === "NewExpression" || x.type === "UpdateExpression" || x.type === "AwaitExpression");
function sameValue(a, b, src) {
  const [x, y] = [literal(a), literal(b)];
  if (x !== UNKNOWN && y !== UNKNOWN) return Object.is(x, y);
  return pure(a) && pure(b) && src(a) === src(b) ? true : UNKNOWN;
}
/** Why this assertion can never fail, or null. `expect(true).toBe(false)` always fails: not one. */
function tautology(n, src) {
  if (n.type === "ExpressionStatement") {
    const e = n.expression.type === "AwaitExpression" ? n.expression.argument : n.expression;
    if (isCall(e) && e.callee.type === "Identifier" && e.callee.name === "expect") return "expect(...) without a matcher checks nothing";
    if (isMember(e) && chain(e).root === "expect") return "the matcher is never called";
    return null;
  }
  if (!isCall(n)) return null;
  const c = chain(n), [a, b] = n.arguments;
  if (c.root === "expect" && c.calls.length === 2 && c.calls[0].callee.type === "Identifier") {
    const matcher = c.names.at(-1), subject = c.calls[0].arguments[0], negated = c.names.includes("not");
    let holds = UNKNOWN;
    if (EQUAL.has(matcher) && subject && b === undefined && a) holds = sameValue(subject, a, src);
    else if (NULLARY[matcher]) { const v = literal(subject); if (v !== UNKNOWN) holds = NULLARY[matcher](v); }
    return holds !== UNKNOWN && holds !== negated ? "the assertion compares a value with itself or a constant" : null;
  }
  if (c.root !== "assert" || c.calls.length !== 1) return null;
  const how = c.names.at(-1) ?? "ok";
  if (how === "ok" && a && literal(a) !== UNKNOWN && literal(a)) return "assert on a constant";
  if (/^(strict|deep|deepStrict)?equal$/i.test(how) && a && b && sameValue(a, b, src) === true) return "assert compares a value with itself or a constant";
  return null;
}

// --- one file -------------------------------------------------------------------------------------
const readsClock = (n) =>
  (isCall(n) && isMember(n.callee) && n.callee.object.name === "Date" && n.callee.property.name === "now") ||
  (n.type === "NewExpression" && n.callee.name === "Date" && n.arguments.length === 0);
const hasYear = (n) =>
  (n.type === "StringLiteral" && YEAR.test(n.value)) || (n.type === "TemplateElement" && YEAR.test(n.value.raw)) ||
  (n.type === "NumericLiteral" && Number.isInteger(n.value) && n.value >= 2000 && n.value <= 2099);

const LOWER_BOUND = /^toBe(GreaterThan|GreaterThanOrEqual)$/; // "at least 2026" stays true
/** Assertions that hold a value read from the real clock (directly, or through variables of the test)
 *  next to a fixed year. A clock read elsewhere in the test is normal (`updatedAt: new Date()`). */
function clockBombs(body, names) {
  const clocked = new Set(), out = [];
  const fromClock = (n) => some(n, (x) => readsClock(x) || (x.type === "Identifier" && clocked.has(x.name)));
  for (let grew = true; grew;) {
    grew = false;
    visit(body, (n) => {
      if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init && !isFn(n.init) && !clocked.has(n.id.name) && computedFromClock(n.init, fromClock)) {
        clocked.add(n.id.name); grew = true;
      }
    });
  }
  visit(body, (n) => {
    if (isAssertionCall(n, names) && !LOWER_BOUND.test(chain(n).names.at(-1) ?? "") && n.arguments.some((a) => some(a, hasYear) || fromClock(a)) &&
        fromClock(n) && some(n, hasYear)) out.push(n);
  });
  return out;
}
/** True for a value computed from the clock (`now.getFullYear()`), not for a call that merely gets one
 *  (`await insert({ updatedAt: new Date() })`). */
function computedFromClock(init, fromClock) {
  let n = init;
  while (isCall(n) || isMember(n)) { if (readsClock(n)) return true; n = isCall(n) ? n.callee : n.object; }
  return n.type === "Identifier" || n.type === "NewExpression" || n.type.endsWith("Literal") || n.type === "BinaryExpression" ? fromClock(n) : false;
}

/** {findings: [{file, line, rule, message}], tests: number of declared tests} */
export function checkFile(text, file, path = file) {
  let ast;
  try { ast = parseSource(text, file); }
  catch (e) { return { tests: 0, findings: [{ file, line: e.loc?.line ?? 1, rule: "unparseable", message: `cannot be read: ${e.message}` }] }; }
  const src = (n) => text.slice(n.start, n.end).replace(/\s+/g, " ");
  const roots = testRoots(ast), groups = groupRoots(ast), functions = localFunctions(ast), names = asserters(ast, resolve(path)), findings = [];
  const add = (n, rule, message, testNode = n) => findings.push({ file, line: n.loc.start.line, rule, message, testLine: testNode.loc.start.line });
  const faked = FAKE_CLOCK.test(text);
  let tests = 0;
  visit(ast, (n) => {
    const group = describeModifier(n, roots, groups);
    if (group) add(n, "skip-or-focus", group === "only" ? "a focused group hides every other test" : `a ${group} group never runs`);
    const t = asTest(n, roots, functions);
    if (!t) return;
    tests++;
    const off = t.mods.find((m) => NEVER_RUNS.includes(m) || m === "only") ?? (t.fn && skipsItself(t.fn, roots));
    if (off) add(n, "skip-or-focus", off === "only" ? "a focused test hides every other test" : `a ${off} test never runs`);
    if (off && off !== "only") return;
    if (!t.fn) { add(n, "unrecognised-test", "the test body was not found, so it was not checked: write the function inline"); return; }
    const body = t.fn.body;
    if (!asserts(body, names)) add(n, "no-assertion", "the test asserts nothing");
    else if (!asserts(body, names, "CatchClause"))
      add(n, "no-assertion", "every assertion is in a catch block: the test passes when nothing throws");
    visit(body, (x) => {
      if (x.type === "TryStatement" && x.handler && asserts(x.block, names) && !asserts(x.handler.body, names))
        add(x, "swallowed-failure", "the catch hides a failed assertion in the try block", n);
      if (x.type === "ExpressionStatement" && isCall(x.expression) && chain(x.expression).root === "expect" &&
          chain(x.expression).names.some((m) => m === "resolves" || m === "rejects"))
        add(x, "swallowed-failure", "expect(...).resolves/.rejects without await: the test ends before it can fail", n);
    });
    if (!faked) for (const x of clockBombs(body, names)) add(x, "clock-time-bomb", "compares the real clock with a fixed year: fake the clock or derive the year", n);
  });
  visit(ast, (n) => { const why = tautology(n, src); if (why) add(n, "tautology", why); });
  return { tests, findings: applyWaivers(findings, ast.comments ?? [], file) };
}
/** "only", "skip" or "todo" when `n` is a group of tests with that modifier. */
function describeModifier(n, roots, groups) {
  if (!isCall(n) || !n.arguments.some(isFn)) return null;
  const c = chain(n);
  if (!groups.has(c.root) && !(roots.has(c.root) && c.names[0] === "describe")) return null;
  return [...(groups.get(c.root) ?? []), ...c.names, ...optionModifiers(n)].find((m) => m === "only" || NEVER_RUNS.includes(m)) ?? null;
}
/** "skip" when the body starts by skipping itself, with no condition: `test.skip()`, `t.skip("why")`. */
function skipsItself(fn, roots) {
  const own = new Set(fn.params.map((x) => x.name));
  return fn.body.type === "BlockStatement" && fn.body.body.some((x) => {
    if (x.type !== "ExpressionStatement" || !isCall(x.expression)) return false;
    const c = chain(x.expression), [a] = x.expression.arguments;
    return c.names.length === 1 && NEVER_RUNS.includes(c.names[0]) && (roots.has(c.root) || own.has(c.root)) && (!a || !!literal(a) && literal(a) !== UNKNOWN);
  }) ? "skip" : undefined;
}
/** Drops findings waived by `// test-integrity-ignore: <rule> <reason>` on the line above the finding
 *  (or above its test). A waiver without a known rule and a reason is itself a finding. */
export function applyWaivers(findings, comments, file, waivable = WAIVABLE) {
  const waived = new Set(), bad = [];
  for (const c of comments) {
    const m = WAIVER.exec(c.value);
    if (!m) continue;
    if (!waivable.includes(m[1]) || m[2].trim().length < 10)
      bad.push({ file, line: c.loc.start.line, rule: "bad-waiver", message: "a waiver needs a rule name and a reason" });
    else waived.add(`${c.loc.end.line + 1}:${m[1]}`);
  }
  return [...findings.filter((f) => !waived.has(`${f.line}:${f.rule}`) && !(f.wholeFile && [...waived].some((w) => w.endsWith(`:${f.rule}`))) && !waived.has(`${f.testLine}:${f.rule}`)), ...bad]
    .map(({ testLine, wholeFile, ...f }) => f).sort((a, b) => a.line - b.line);
}

// --- git ------------------------------------------------------------------------------------------
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const lines = (s) => s.split("\0").filter(Boolean);

const unique = (files) => [...new Set(files)]; // `git rm --cached` lists a kept file twice
const UNTRACKED = ["ls-files", "-z", "--others", "--exclude-standard"];
const checkPath = (dir, f) => checkFile(readFileSync(join(dir, f), "utf8"), f, join(dir, f));

const readFile = (dir, f) => readFileSync(join(dir, f), "utf8");
const listPresent = (dir) => unique([...lines(git(dir, "ls-files", "-z")), ...lines(git(dir, ...UNTRACKED))]).filter((f) => existsSync(join(dir, f)));
/** [{file, text}] of a language; `text` reads one file, from the working tree or from the base. */
const load = (language, files, text) => files.filter((f) => language.extension.test(f)).map((file) => ({ file, text: text(file) }));
const loadTests = (language, files, text) => load(language, files, text).filter((f) => language.isTest(f.file, f.text));

export function checkAll(dir) {
  const present = listPresent(dir);
  const files = present.filter((f) => TEST_FILE.test(f));
  const result = merge(files.map((f) => checkPath(dir, f)), files.length);
  const others = LANGUAGES.map((l) => ({ name: l.name, ...checkLanguage(l, dir, loadTests(l, present, (f) => readFile(dir, f))) }));
  return withLanguages(result, others, present, dir);
}
/** The test files that differ between the merge base and the working tree, uncommitted ones included. */
export function checkDiff(cwd, base, prBody = "") {
  const dir = git(cwd, "rev-parse", "--show-toplevel").trim(); // git diff prints paths from the root
  const from = git(dir, "merge-base", base, "HEAD").trim();
  const touched = unique([...lines(git(dir, "diff", "--name-only", "--no-renames", "-z", from)), ...lines(git(dir, ...UNTRACKED))]);
  const present = touched.filter((f) => existsSync(join(dir, f)));
  const inBase = new Set(lines(git(dir, "ls-tree", "-r", "-z", "--name-only", from)));
  const atBase = (f) => git(dir, "show", `${from}:${f}`);
  const changed = touched.filter((f) => TEST_FILE.test(f)), now = changed.filter((f) => existsSync(join(dir, f)));
  const result = merge(now.map((f) => checkPath(dir, f)), now.length);
  const before = changed.filter((f) => inBase.has(f)).reduce((sum, f) => sum + checkFile(atBase(f), f, join(dir, f)).tests, 0);
  const removed = (count, was, file) => count < was && !/^[ \t]*tests-removed:[ \t]*\S.{9,}$/m.test(prBody) ? [{ file, line: 1, rule: "tests-removed",
    message: `${was - count} fewer tests than the base (${was} -> ${count}): restore them, or add "tests-removed: <reason>" to the PR description (a reason of 10 or more characters)` }] : [];
  result.findings.push(...removed(result.tests, before, changed[0]));
  const others = LANGUAGES.map((l) => { // counted per language: new tests in one do not replace those of another
    const old = loadTests(l, touched.filter((f) => inBase.has(f)), atBase);
    const head = loadTests(l, present, (f) => readFile(dir, f)), checked = checkLanguage(l, dir, head), was = old.length ? checkLanguage(l, dir, old) : merge([], 0);
    // A test file that lost all its tests must not count as one plain script.
    const count = checked.tests - checked.scripts.filter((f) => old.some((o) => o.file === f) && !was.scripts.includes(f)).length;
    return { name: l.name, ...checked, findings: [...checked.findings, ...removed(count, was.tests, (old[0] ?? head[0])?.file)] };
  });
  return withLanguages(result, others, present, dir);
}
const merge = (results, files) => ({ files, tests: results.reduce((n, r) => n + r.tests, 0), findings: results.flatMap((r) => r.findings) });

function checkLanguage(language, dir, files) {
  if (!files.length) return { ...merge([], 0), scripts: [], empty: [] };
  const sources = () => load(language, listPresent(dir), (f) => readFile(dir, f));
  const results = language.check(files, dir, sources), named = (key) => files.filter((_, i) => results[i][key]).map((f) => f.file);
  return { ...merge(results.map((r, i) => ({ tests: r.tests, findings: applyWaivers(r.findings, r.comments, files[i].file, [...WAIVABLE, ...language.ownRules]) })), files.length),
    scripts: named("script"), empty: named("empty") };
}
/** Adds the other languages to the TypeScript result, with a line for each one that was read. */
function withLanguages(result, others, present, dir) {
  const read = others.filter((o) => o.files || o.findings.length);
  const total = { files: result.files, tests: result.tests, findings: [...result.findings], notes: [] };
  for (const o of read) {
    total.files += o.files; total.tests += o.tests; total.findings.push(...o.findings);
    total.notes.push(`${o.name}: ${o.files} test file(s), ${o.tests} test(s)`);
    if (o.empty.length) total.notes.push(`no test found in: ${o.empty.join(", ")}`);
  }
  const skipped = notRead(present, (f) => readFile(dir, f));
  if (skipped.length) total.notes.push(`not read, no rules for them: ${skipped.join(", ")}`);
  return total;
}

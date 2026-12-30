// Kotlin rules of the test-integrity check (Plane AGENTIC-61). A token scan, not a parser: strings, comments
// and brackets are read exactly, and a file that does not add up is reported, never skipped. See SPEC.md.

const TEST_ANNOTATIONS = new Set(["Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate"]);
const TEST_ANNOTATION = new RegExp(`@(\\w+\\.)*(${[...TEST_ANNOTATIONS].join("|")})\\b`);
const SKIP_ANNOTATIONS = new Set(["Ignore", "Disabled"]);
const MODIFIERS = new Set(["public", "private", "internal", "protected", "override", "suspend", "inline", "open",
  "final", "abstract", "sealed", "data", "enum", "inner", "value", "annotation", "companion", "infix", "operator",
  "tailrec", "external", "expect", "actual", "lateinit", "const"]);
const DECLARATION = new Set([...MODIFIERS, "fun", "val", "var", "class", "object", "interface", "typealias", "init", "constructor", "import"]);
const ASSERT_NAME = /^(assert|expect|verify|coVerify|confirmVerified|waitUntil|fail)(?![a-z])/; // assertEquals, assertIsDisplayed, fail
const THROWING = new Set(["check", "checkNotNull", "require", "requireNotNull", "intended", "captureRoboImage"]);
const STUBS = new Set(["answers", "coAnswers", "thenAnswer", "doAnswer"]); // a throw in their block is a stub
const CATCHES_ASSERTION = new Set(["Throwable", "Error", "AssertionError", "AssertionFailedError", "ComparisonFailure"]);
const CLOCK_TYPES = new Set(["LocalDate", "LocalDateTime", "LocalTime", "ZonedDateTime", "OffsetDateTime", "Instant", "Year", "YearMonth", "System"]);
const FAKE_CLOCK = /\b(mockkStatic|setCurrentTimeMillis|ShadowSystemClock|Clock\.fixed)\b/;
const KOTEST = /^\s*import\s+io\.kotest\b/m;
const YEAR = /(?<![\w.-])20\d\d(?!\d|\w)/;

/** The name says that not throwing is what the test checks: recreate_doesNotCrash, launchesWithoutCrash. */
const NAMES_NO_CRASH = /(not|n't|no|without|never|rather_?than|instead_?of)_?\W?(crash|throw|rais|exception)/i;

/** Test sources by folder (`src/test/`, `src/androidTest/`), or any Kotlin file that holds a test. */
export const isKotlinTestFile = (file, text) => /\.kt$/.test(file) && (inTestSources(file) || TEST_ANNOTATION.test(text));
const inTestSources = (file) => /(^|\/)src\/(test|\w+Test)\w*\//.test(file);

class Unreadable extends Error {
  constructor(line, message) { super(message); this.line = line; }
}

// --- tokens ---------------------------------------------------------------------------------------
/** {tokens: [{k: "id"|"num"|"str"|"op", v, line, start, end, close?}], comments}. `close` is the index of the
 *  matching bracket. */
export function tokenize(text) {
  const tokens = [], comments = [], open = [];
  let i = 0, line = 1;
  const push = (k, start, startLine) => tokens.push({ k, v: text.slice(start, i), line: startLine, start, end: i });
  const skipTo = (end) => { for (; i < end; i++) if (text[i] === "\n") line++; };
  const blockComment = () => { // nested in Kotlin
    const from = line;
    let depth = 0;
    do {
      if (i >= text.length) throw new Unreadable(from, "a comment is not closed");
      const two = text.slice(i, i + 2);
      if (two === "/*") depth++;
      if (two === "*/") depth--;
      skipTo(i + (two === "/*" || two === "*/" ? 2 : 1));
    } while (depth);
  };
  const comment = () => {
    const start = i, from = line;
    if (text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; }
    else blockComment();
    comments.push({ value: text.slice(start + 2, i), loc: { start: { line: from }, end: { line } } });
  };
  const string = () => {
    const from = line, raw = text.startsWith('"""', i), quote = raw ? '"""' : '"';
    i += quote.length;
    for (;;) {
      if (i >= text.length || (!raw && text[i] === "\n")) throw new Unreadable(from, "a string is not closed");
      if (text.startsWith(quote, i)) {
        i += quote.length;
        while (raw && text[i] === '"') i++; // """a"""" ends with a quote of its own
        return;
      }
      if (!raw && text[i] === "\\") i += 2;
      else if (text.startsWith("${", i)) template(from);
      else skipTo(i + 1);
    }
  };
  const template = (from) => { // code inside a string: skipped, with its own strings and brackets
    let depth = 0;
    i++; // the $
    do {
      if (i >= text.length) throw new Unreadable(from, "a string template is not closed");
      if (text[i] === '"') { string(); continue; }
      if (text[i] === "'") { char(); continue; }
      if (text.startsWith("//", i) || text.startsWith("/*", i)) { comment(); continue; }
      if (text[i] === "{") depth++;
      if (text[i] === "}") depth--;
      skipTo(i + 1);
    } while (depth);
  };
  const char = () => {
    const m = /^'(\\u[0-9a-fA-F]{4}|\\.|[^\\'\n]+)'/.exec(text.slice(i, i + 12));
    if (!m) throw new Unreadable(line, "a character is not closed");
    i += m[0].length;
  };
  while (i < text.length) {
    const c = text[i], start = i, from = line;
    if (/\s|\uFEFF/.test(c)) skipTo(i + 1);
    else if (text.startsWith("//", i) || text.startsWith("/*", i) || (i === 0 && text.startsWith("#!"))) comment();
    else if (c === '"') { string(); push("str", start, from); }
    else if (c === "'") { char(); push("str", start, from); }
    else if (c === "`") {
      while (++i < text.length && text[i] !== "`" && text[i] !== "\n");
      if (text[i] !== "`") throw new Unreadable(line, "a `name` is not closed");
      i++;
      push("id", start, from);
      tokens.at(-1).v = text.slice(start + 1, i - 1);
      tokens.at(-1).quoted = true;
    }
    else if (/[\p{L}_]/u.test(c)) { while (i < text.length && /[\p{L}\p{N}_]/u.test(text[i])) i++; push("id", start, from); }
    else if (/\d/.test(c)) { i += /^(0[xXbB][\da-fA-F_]+|[\d_]+(\.\d[\d_]*)?([eE][+-]?\d+)?)[uUlLfF]*/.exec(text.slice(i, i + 80))[0].length; push("num", start, from); }
    else {
      i += ["===", "!==", "==", "!=", "?.", "?:", "::", "->", "!!", "&&", "||", "<=", ">="].find((o) => text.startsWith(o, i))?.length ?? 1;
      push("op", start, from);
      const t = tokens.at(-1);
      if ("([{".includes(c)) open.push(tokens.length - 1);
      else if (")]}".includes(c)) {
        const o = open.pop();
        if (o === undefined || "([{".indexOf(tokens[o].v) !== ")]}".indexOf(c)) throw new Unreadable(line, `unexpected ${c}`);
        tokens[o].close = tokens.length - 1;
      }
      if (t.v === "\\") throw new Unreadable(line, "unexpected \\");
    }
  }
  if (open.length) throw new Unreadable(tokens[open.at(-1)].line, `${tokens[open.at(-1)].v} is not closed`);
  return { tokens, comments };
}

// --- structure ------------------------------------------------------------------------------------
const is = (t, v) => t !== undefined && t.v === v && t.k !== "str" && !t.quoted;

/** The annotations and modifiers that start at `i`, and the index of what they belong to. */
function readAnnotations(tokens, i) {
  const names = [];
  for (;;) {
    if (is(tokens[i], "@")) {
      i++;
      const list = is(tokens[i], "["); // @[Test Ignore]
      if (tokens[i]?.k === "id" && is(tokens[i + 1], ":")) i += 2; // @get:Rule
      const end = list ? tokens[i].close : undefined;
      if (list) i++;
      do {
        while (tokens[i]?.k === "id" && is(tokens[i + 1], ".")) i += 2; // @org.junit.Test
        const a = { name: tokens[i]?.v, args: null };
        i++;
        if (is(tokens[i], "(") && tokens[i].start === tokens[i - 1].end) { a.args = [i + 1, tokens[i].close]; i = tokens[i].close + 1; }
        names.push(a);
      } while (list && i < end);
      if (list) i = end + 1;
    } else if (tokens[i]?.k === "id" && !tokens[i].quoted && MODIFIERS.has(tokens[i].v)) i++;
    else return { names, next: i };
  }
}
/** `this@Outer`, `return@forEach` and `loop@ for` are labels, not annotations. */
const isAnnotation = (tokens, i) => is(tokens[i], "@") && !(tokens[i - 1]?.k === "id" && tokens[i - 1].end === tokens[i].start);

/** {name, body: [from, to]} of the function whose `fun` is at `i`; body is null when there is none. */
function readFunction(tokens, i) {
  let at = i + 1;
  while (at < tokens.length && !is(tokens[at], "(")) {
    if (is(tokens[at], "{") || is(tokens[at], "=")) return { name: null, body: null };
    at++;
  }
  if (at >= tokens.length) return { name: null, body: null };
  const name = at - 1 > i && tokens[at - 1].k === "id" ? tokens[at - 1].v : null; // null: an anonymous fun
  for (at = tokens[at].close + 1; at < tokens.length; at++) { // the return type
    if (is(tokens[at], "{")) return { name, body: [at + 1, tokens[at].close] };
    if (is(tokens[at], "=")) return { name, body: [at + 1, expressionEnd(tokens, at + 1)] };
    if (startsDeclaration(tokens, at) || tokens[at].v === "}") break;
    if (tokens[at].close) at = tokens[at].close;
  }
  return { name, body: null };
}
const startsDeclaration = (tokens, i) => tokens[i].line > tokens[i - 1].line && (isAnnotation(tokens, i) || (tokens[i].k === "id" && !tokens[i].quoted && DECLARATION.has(tokens[i].v)));
function expressionEnd(tokens, i) {
  for (let at = i; at < tokens.length; at++) {
    if (at > i && (startsDeclaration(tokens, at) || is(tokens[at], ";"))) return at;
    if (")]}".includes(tokens[at].v) && tokens[at].k === "op") return at;
    if (tokens[at].close) at = tokens[at].close;
  }
  return tokens.length;
}
/** The functions of a file: [{name, body}]. */
function functionsOf(tokens) {
  const out = [];
  tokens.forEach((t, i) => {
    if (!is(t, "fun")) return;
    const f = readFunction(tokens, i);
    if (f.name && f.body) out.push(f);
  });
  return out;
}

// --- assertions -----------------------------------------------------------------------------------
/** Index of the bracket that opens the call's arguments or lambda, or -1: `f(`, `f {`, `f<T>(`. */
function callBracket(tokens, i) {
  if (tokens[i]?.k !== "id" || is(tokens[i - 1], "fun")) return -1;
  let at = i + 1;
  if (is(tokens[at], "<")) { // type arguments; anything else than names between < and > is a comparison
    for (let depth = 0; ; at++) {
      if (at >= tokens.length || (tokens[at].k !== "id" && !["<", ">", ",", ".", "?", "*", "->", "("].includes(tokens[at].v))) return -1;
      if (is(tokens[at], "(")) at = tokens[at].close; // a function type
      if (is(tokens[at], "<")) depth++;
      if (is(tokens[at], ">") && --depth === 0) break;
    }
    at++;
  }
  return is(tokens[at], "(") || (is(tokens[at], "{") && tokens[at].line === tokens[at - 1].line) ? at : -1;
}
function isAssertion(tokens, i, names) {
  const t = tokens[i];
  if (t.k !== "id") return false;
  if (is(t, "throw")) return is(tokens[i + 1], "AssertionError");
  if (is(tokens[i - 1], "::")) return names.local.get(t.v) ?? (names.shared.has(t.v) || ASSERT_NAME.test(t.v)); // forEach(::assertShown)
  if (names.kotest && /^should[A-Z]/.test(t.v) && !is(tokens[i - 1], "fun")) return true; // `x shouldBe y`, not policy.shouldRefresh()
  if (callBracket(tokens, i) < 0) return false;
  return names.local.has(t.v) ? names.local.get(t.v) : names.shared.has(t.v) || THROWING.has(t.v) || ASSERT_NAME.test(t.v);
}
/** Whether tokens [from, to) assert; `skip` leaves out ranges, `throws` counts any throw or error(..) but a stub's. */
function asserts(tokens, [from, to], names, { skip = [], throws = true } = {}) {
  let stubEnd = from; // plain throws before this index belong to a nested function or an answer block
  for (let i = from; i < to; i++) {
    if (is(tokens[i], "fun")) stubEnd = Math.max(stubEnd, readFunction(tokens, i).body?.[1] ?? i);
    if (STUBS.has(tokens[i].v) && is(tokens[i + 1], "{")) stubEnd = Math.max(stubEnd, tokens[i + 1].close);
    const hole = skip.find((r) => r[0] === i);
    if (hole) { i = hole[1]; continue; }
    if (isAssertion(tokens, i, names) || (throws && i >= stubEnd && (is(tokens[i], "throw") || (is(tokens[i], "error") && callBracket(tokens, i) >= 0 && !names.local.has("error"))))) return true;
  }
  return false;
}
/** name -> whether a function of that name in this file asserts. */
function localAsserters(fns, tokens, shared, kotest) {
  const local = new Map(fns.map((f) => [f.name, false]));
  for (let grew = true; grew;) {
    grew = false;
    for (const f of fns) if (!local.get(f.name) && asserts(tokens, f.body, { local, shared, kotest }, { throws: false })) { local.set(f.name, true); grew = true; }
  }
  return local;
}
/** Names of asserting functions in the test sources: a helper of another file is called without a trace of
 *  where it lives. `sources` is [{file, text}]; an unreadable one is reported where it is checked. */
export function sharedAsserters(sources) {
  const shared = new Set(), read = [];
  for (const { file, text } of sources) {
    if (!inTestSources(file)) continue; // code under test has its own guards
    try { const { tokens } = tokenize(text); read.push({ tokens, fns: functionsOf(tokens), kotest: KOTEST.test(text) }); } catch (e) { if (!(e instanceof Unreadable)) throw e; }
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const r of read) for (const [name, yes] of localAsserters(r.fns, r.tokens, shared, r.kotest)) if (yes && !shared.has(name)) { shared.add(name); grew = true; }
  }
  return shared;
}

/** Functions this file shows to throw: called straight in the block of an assertThrows or assertFailsWith. A test
 *  that only calls one of them has an assertion: that this input is accepted. */
function knownToThrow(tokens) {
  const out = new Set();
  tokens.forEach((t, i) => {
    if (!/^(assertThrows|assertFailsWith|assertFails|shouldThrow)/.test(t.v) || t.k !== "id") return;
    let at = callBracket(tokens, i);
    if (at >= 0 && is(tokens[at], "(") && is(tokens[tokens[at].close + 1], "{")) at = tokens[at].close + 1;
    if (at < 0 || !is(tokens[at], "{")) return;
    for (let j = at + 1; j < tokens[at].close; j++) {
      if (!is(tokens[j], "(")) continue;
      if (tokens[j - 1].k === "id") out.add(tokens[j - 1].v);
      j = tokens[j].close; // not what it is called with
    }
  });
  return out;
}
const callsOneOf = (tokens, [from, to], names) => { for (let i = from; i < to; i++) if (names.has(tokens[i].v) && callBracket(tokens, i) >= 0) return true; return false; };

// --- tautologies ----------------------------------------------------------------------------------
/** The arguments of the call whose `(` is at `open`: [[from, to]]. */
function argumentsOf(tokens, open) {
  const out = [], end = tokens[open].close;
  let from = open + 1;
  for (let i = open + 1; i <= end; i++) {
    if (i === end || is(tokens[i], ",")) { if (i > from) out.push([from, i]); from = i + 1; }
    else if (tokens[i].close) i = tokens[i].close;
  }
  return out;
}
const textOf = (tokens, [a, b]) => tokens.slice(a, b).map((t) => t.v).join(" ");
/** true, false, null, a string or a number when the argument is one plain literal, else undefined. */
function literal(tokens, [a, b]) {
  if (b - a !== 1) return undefined;
  const t = tokens[a];
  if (t.k === "str") return t.v.includes("$") ? undefined : t.v;
  if (t.k === "num") return t.v;
  return is(t, "true") ? true : is(t, "false") ? false : is(t, "null") ? null : undefined;
}
/** No call, no ++/--: the same text twice is the same value. */
const pure = (tokens, [a, b]) => !tokens.slice(a, b).some((t, i, all) => ["(", "{", "[", "!!"].includes(t.v) && t.k === "op" || (["+", "-"].includes(t.v) && all[i + 1]?.v === t.v) || (t.k === "str" && t.v.includes("${")));
const HOLDS = new Map([["assertTrue", (v) => v === true], ["assert", (v) => v === true], ["check", (v) => v === true], ["require", (v) => v === true],
  ["assertFalse", (v) => v === false], ["assertNull", (v) => v === null], ["assertNotNull", (v) => v !== undefined && v !== null]]);
/** Why the assertion at `i` can never fail, or null. */
function tautology(tokens, i, isJunit4) {
  const t = tokens[i], open = callBracket(tokens, i);
  if (open < 0 || !is(tokens[open], "(")) return null;
  const args = argumentsOf(tokens, open), constant = "the assertion compares a value with itself or a constant";
  if (t.v === "assertThat" && args.length === 1 && ![".", "?."].includes(tokens[tokens[open].close + 1]?.v)) return "assertThat(...) without a matcher checks nothing";
  if (args.some(([a, b]) => b - a > 2 && is(tokens[a + 1], "="))) return null; // named arguments
  const [first, last] = [args[0], args.at(-1)];
  const junit4 = isJunit4(t.v);
  // The message comes first in JUnit 4 and last in kotlin.test and JUnit 5.
  const subject = junit4 && args.length > 1 ? last : first;
  const method = [".", "?."].includes(tokens[i - 1]?.v) && !["Assert", "Assertions"].includes(tokens[i - 2]?.v); // checkBox.check(true)
  const holds = method ? undefined : HOLDS.get(t.v);
  if (holds) return args.length && holds(literal(tokens, subject)) ? constant : null;
  if (!["assertEquals", "assertSame", "assertContentEquals", "assertArrayEquals"].includes(t.v) || args.length < 2) return null;
  const [x, y] = junit4 && args.length > 2 && tokens[args[0][0]].k === "str" ? [args[1], args[2]] : [args[0], args[1]];
  return textOf(tokens, x) === textOf(tokens, y) && pure(tokens, x) ? constant : null;
}

// --- clock ----------------------------------------------------------------------------------------
/** `LocalDate.now()`, `now(zone)`, `System.currentTimeMillis()`; `now(clock)` may be a fixed one. */
function readsClock(tokens, i) {
  if (tokens[i].k !== "id" || !is(tokens[i + 1], "(")) return false;
  const args = textOf(tokens, [i + 2, tokens[i + 1].close]);
  if (tokens[i].v === "Date") return args === "" && !is(tokens[i - 1], ".");
  if (!is(tokens[i - 1], ".")) return false;
  return (["now", "currentTimeMillis"].includes(tokens[i].v) && CLOCK_TYPES.has(tokens[i - 2]?.v) && (args === "" || /zone/i.test(args))) ||
    (tokens[i].v === "getInstance" && is(tokens[i - 2], "Calendar"));
}
const hasYear = (t) => (t.k === "num" && /^20\d\d$/.test(t.v)) || (t.k === "str" && YEAR.test(t.v));
/** Assertions with a value computed from the real clock next to a fixed year. */
function clockBombs(tokens, body, names) {
  const clocked = new Set();
  const fromClock = ([a, b]) => { for (let i = a; i < b; i++) if (readsClock(tokens, i) || (tokens[i].k === "id" && clocked.has(tokens[i].v) && !is(tokens[i - 1], "."))) return true; return false; };
  for (let i = body[0]; i < body[1]; i++) {
    if (!is(tokens[i], "val") && !is(tokens[i], "var")) continue;
    let eq = i + 2;
    while (eq < body[1] && tokens[eq].line === tokens[i].line && !is(tokens[eq], "=")) eq++;
    if (!is(tokens[eq], "=")) continue;
    let end = eq + 1; // the first chain only: `insert(LocalDate.now())` merely gets a clock value
    while (end < body[1] && (["id", "num"].includes(tokens[end].k) || [".", "?."].includes(tokens[end].v) || (is(tokens[end], "(") && fromClock([eq + 1, end + 2])))) {
      if (end > eq + 1 && tokens[end].line > tokens[end - 1].line && ![".", "?."].includes(tokens[end].v)) break;
      end = tokens[end].close ? tokens[end].close + 1 : end + 1;
    }
    if (fromClock([eq + 1, end])) clocked.add(tokens[i + 1].v);
  }
  const out = [];
  for (let i = body[0]; i < body[1]; i++) {
    const open = callBracket(tokens, i);
    if (open < 0 || !is(tokens[open], "(") || !/^assert/.test(tokens[i].v) || !isAssertion(tokens, i, names)) continue;
    const range = [open + 1, tokens[open].close];
    const bound = tokens.slice(...range).some((t, n, all) => (is(t, ">") || is(t, ">=")) && all[n + 1]?.k === "num") || tokens.slice(...range).some((t) => is(t, "isAfter")); // "at least 2026" stays true
    if (!bound && fromClock(range) && tokens.slice(...range).some(hasYear)) out.push(tokens[i]);
  }
  return out;
}

// --- one file -------------------------------------------------------------------------------------
/** try blocks of a range: [{at, body, catches: [{type, name, body}], end}] */
function tryBlocks(tokens, [from, to]) {
  const out = [];
  for (let i = from; i < to; i++) {
    if (!is(tokens[i], "try") || !is(tokens[i + 1], "{")) continue;
    const t = { at: i, body: [i + 2, tokens[i + 1].close], catches: [], end: tokens[i + 1].close };
    while (is(tokens[t.end + 1], "catch") && is(tokens[t.end + 2], "(")) {
      const close = tokens[t.end + 2].close, open = close + 1;
      t.catches.push({ name: tokens[t.end + 3].v, type: tokens[close - 1].v, body: [open + 1, tokens[open].close] });
      t.end = tokens[open].close;
    }
    out.push(t);
  }
  return out;
}
/** {tests, findings, comments} of one test file. Findings carry testLine for the waivers. */
export function checkKotlin(text, file, shared = new Set()) {
  let tokens, comments;
  try { ({ tokens, comments } = tokenize(text)); }
  catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    return { tests: 0, comments: [], findings: [{ file, line: e.line, rule: "unparseable", message: `cannot be read: ${e.message}` }] };
  }
  const kotest = KOTEST.test(text), names = { local: localAsserters(functionsOf(tokens), tokens, shared, kotest), shared, kotest }, throwing = knownToThrow(tokens), findings = [];
  const add = (t, rule, message, testLine = t.line) => findings.push({ file, line: t.line, rule, message, testLine });
  const imported = new Set([...text.matchAll(/^\s*import\s+([\w.*]+)/gm)].map((m) => m[1]));
  const junit4 = (name) => !imported.has(`kotlin.test.${name}`) && [...imported].some((m) => /^junit\.framework\./.test(m) || ["org.junit.Assert", "org.junit.Assert.*", `org.junit.Assert.${name}`].includes(m));
  const faked = FAKE_CLOCK.test(text);
  let tests = 0;
  for (let i = 0; i < tokens.length; i++) {
    const why = tautology(tokens, i, junit4);
    if (why) add(tokens[i], "tautology", why);
    if (!isAnnotation(tokens, i)) continue;
    const start = tokens[i], { names: annotations, next } = readAnnotations(tokens, i);
    const test = annotations.find((a) => TEST_ANNOTATIONS.has(a.name)), off = annotations.find((a) => SKIP_ANNOTATIONS.has(a.name));
    i = Math.max(i, next - 1);
    if (off && !test) add(start, "skip-or-focus", `an @${off.name} class never runs`);
    if (!test) continue;
    tests++;
    if (off) { add(start, "skip-or-focus", `an @${off.name} test never runs`); continue; }
    const fn = is(tokens[next], "fun") ? readFunction(tokens, next) : { body: null };
    if (!fn.body || !fn.name) { add(start, "unrecognised-test", "the test body was not found, so it was not checked"); continue; }
    checkBody(fn, start, test);
  }
  if (!tests && /(Test|Tests|Spec)\.kt$/.test(file) && !/\babstract\s+class\b/.test(text))
    findings.push({ file, line: 1, wholeFile: true, rule: "unrecognised-test", message: "no @Test function was found in this test file, so nothing was checked" });
  return { tests, findings, comments };

  function checkBody({ name, body }, start, test) {
    const byThrowing = (test.args && tokens.slice(...test.args).some((t) => t.v === "expected")) || NAMES_NO_CRASH.test(name.replace(/\s+/g, "_")) || callsOneOf(tokens, body, throwing);
    const tries = tryBlocks(tokens, body), handlers = tries.flatMap((t) => t.catches.map((c) => c.body));
    if (is(tokens[body[0]], "assumeTrue") && literal(tokens, [body[0] + 2, tokens[body[0] + 1].close]) === false)
      add(tokens[body[0]], "skip-or-focus", "the test skips itself", start.line);
    if (byThrowing) { /* the exception is the assertion */ }
    else if (!asserts(tokens, body, names)) add(start, "no-assertion", "the test asserts nothing");
    else if (!asserts(tokens, body, names, { skip: handlers }))
      add(start, "no-assertion", "every assertion is in a catch block: the test passes when nothing throws");
    for (const t of tries) {
      const swallows = t.catches.find((c) => CATCHES_ASSERTION.has(c.type) && !asserts(tokens, c.body, names));
      if (!swallows || !asserts(tokens, t.body, names, { throws: false })) continue;
      const kept = tokens.slice(...swallows.body).some((x) => x.v === swallows.name); // stored, reported further down
      if (!kept || !asserts(tokens, [t.end + 1, body[1]], names)) add(tokens[t.at], "swallowed-failure", "the catch hides a failed assertion in the try block", start.line);
    }
    for (let i = body[0]; i < body[1]; i++) { // a bare `runCatching { assert.. }` drops the failure
      if (!is(tokens[i], "runCatching") || !is(tokens[i + 1], "{") || [".", "?.", "=", "(", ",", "return"].includes(tokens[i - 1]?.v)) continue;
      const end = tokens[i + 1].close;
      if (![".", "?."].includes(tokens[end + 1]?.v) && asserts(tokens, [i + 2, end], names, { throws: false }))
        add(tokens[i], "swallowed-failure", "runCatching hides a failed assertion", start.line);
    }
    if (!faked) for (const t of clockBombs(tokens, body, names)) add(t, "clock-time-bomb", "compares the real clock with a fixed year: fake the clock or derive the year", start.line);
  }
}

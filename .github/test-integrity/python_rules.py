"""Python rules of the test-integrity check (Plane AGENTIC-61). Reads the code with Python's own parser.

argument: a file with {"files": [{"file", "text"}], "root": folder that holds them, for helpers they import}
stdout:   [{"tests", "findings", "comments", "script"?, "empty"?}], one per file. Called by languages.mjs. See SPEC.md.
"""
import ast
import builtins
import io
import json
import os
import re
import sys
import tokenize
import warnings

ASSERT_NAME = re.compile(r"(assert|expect)(?![a-z])")
PYTEST_ASSERTS = {"raises", "warns", "deprecated_call", "fail"}
CATCHES_ASSERTION = {"AssertionError", "Exception", "BaseException"}
FAKE_CLOCK = re.compile(r"\b(freeze_time|freezegun|time_machine|(patch\w*(\.object)?|setattr)\([^)\n]*(datetime|time|date|now)\b)")
YEAR = re.compile(r"(?<![\w.-])20\d\d(?!\d|\w)")
# The name says that not raising is what the test checks. As in kotlin.mjs, without what only a
# backtick name can hold (n't, punctuation).
NAMES_NO_CRASH = re.compile(r"(not|no|without|never|rather_?than|instead_?of)_?(crash|throw|rais|exception)", re.I)
PARSERS = {"safe_load", "safe_load_all", "load", "loads", "strptime", "fromisoformat", "parse", "compile", "raise_for_status"}
TEST_NAME = re.compile(r"(^|/)(test[-_][^/]*|[^/]*_test|tests?)\.py$")  # as PYTHON_TEST in languages.mjs
GUARDS = re.compile(r"(validate|verify|check|require|ensure)(_|$)")
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
SCOPES = (*FUNCTIONS, ast.Lambda)
STANDARD = set(sys.stdlib_module_names)
UNKNOWN = object()


def dotted(node):
    """`a.b(x).c` -> ["a", "b", "c"]; the first is None when it does not start with a name."""
    names = []
    while True:
        if isinstance(node, ast.Call):
            node = node.func
        elif isinstance(node, ast.Attribute):
            names.insert(0, node.attr)
            node = node.value
        else:
            return [node.id if isinstance(node, ast.Name) else None, *names]


def constant(node):
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not) and constant(node.operand) is not UNKNOWN:
        return not constant(node.operand)
    return UNKNOWN


# --- which calls assert ---------------------------------------------------------------------------
class Asserters:
    """Names of functions and methods that assert, in a file and in the repo files it imports."""

    def __init__(self, root):
        self.root = root
        self.seen = {}

    def of(self, tree, file, strict=False):
        names = set()
        for node in ast.walk(tree):
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                names |= self.imported(node, file)
        functions = [n for n in ast.walk(tree) if isinstance(n, FUNCTIONS)]
        grew = True
        while grew:
            grew = False
            for f in functions:
                if f.name not in names and any(is_assertion(n, names, strict) for s in f.body for n in ast.walk(s)):
                    names.add(f.name)
                    grew = True
        return names

    def imported(self, node, file):
        modules = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module or a.name for a in node.names]
        if isinstance(node, ast.ImportFrom) and node.module:  # from tests import helpers
            modules += [f"{node.module}.{a.name}" for a in node.names]
        out = set()
        for module in set(modules):
            out |= self.load(module.replace(".", "/") + ".py", file)
        for a in node.names if isinstance(node, ast.ImportFrom) else []:
            if a.asname and a.name in out:
                out.add(a.asname)
        return out

    def load(self, module, file):
        folder = os.path.dirname(file)
        while True:  # beside the test, or in a folder above it that the test put on sys.path
            path = os.path.join(folder, module)
            full = os.path.join(self.root, path)
            if path != file and os.path.isfile(full):
                break
            if not folder:
                return set()
            folder = os.path.dirname(folder)
        if path not in self.seen:
            self.seen[path] = set()
            try:
                with open(full, "rb") as f:
                    tree = ast.parse(f.read())
            except (SyntaxError, ValueError):
                return set()
            helper = re.search(r"(^|/)tests?/|(^|/)(test[-_][^/]*|[^/]*_test|conftest)\.py$", path)
            self.seen[path] = self.of(tree, path, strict=not helper)  # code under test has its own guards
        return self.seen[path]


def is_assertion(node, names, strict=False):
    if isinstance(node, ast.Raise):
        return node.exc is not None and dotted(node.exc)[-1] == "AssertionError" and not strict
    if isinstance(node, ast.Assert):
        return not strict
    if not isinstance(node, ast.Call):
        return False
    chain = dotted(node.func)
    if not strict and any(refers_to_asserter(a, names) for a in node.args):
        return True
    if chain[0] == "pytest" or (len(chain) == 1 and chain[0] in PYTEST_ASSERTS - {"fail"}):
        return chain[-1] in PYTEST_ASSERTS
    if strict:
        return chain[0] == "self" and bool(ASSERT_NAME.match(chain[-1]))
    return bool(ASSERT_NAME.match(chain[-1] or "")) or chain == ["self", "fail"] or (chain[-1] in names and not (len(chain) > 1 and chain[0] in STANDARD))  # subprocess.run() is not the file's own run()


def refers_to_asserter(node, names):
    """`map(self.assert_shown, rows)`"""
    if isinstance(node, ast.Name):
        return node.id in names and bool(ASSERT_NAME.match(node.id))
    return isinstance(node, ast.Attribute) and dotted(node)[0] == "self" and (node.attr in names or bool(ASSERT_NAME.match(node.attr)))


def known_to_raise(tree):
    """Functions this file shows to raise: called straight under an assertRaises or pytest.raises. A test that
    only calls one of them has an assertion: that this input is accepted."""
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.With, ast.AsyncWith)) and any(is_raises(i.context_expr) for i in node.items):
            for s in node.body:
                value = getattr(s, "value", None)
                while isinstance(value, (ast.Call, ast.Attribute, ast.Await)):
                    if isinstance(value, ast.Call):
                        out.add(dotted(value.func)[-1])
                    value = value.func if isinstance(value, ast.Call) else value.value
        if is_raises(node) and len(node.args) > 1:
            out.add(dotted(node.args[1])[-1])
    return out - set(dir(builtins)) - {None}


def is_raises(node):
    return isinstance(node, ast.Call) and dotted(node.func)[-1] in ("raises", "assertRaises", "assertRaisesRegex")


def runs_checked(call):
    """`subprocess.run(command, check=True)`: a failing command raises."""
    return any(k.arg == "check" and constant(k.value) is True for k in call.keywords)


def checks_by_raising(fn, raising, defined):
    """Whether not raising is what this test checks."""
    if NAMES_NO_CRASH.search(fn.name):
        return True
    for node in ast.walk(fn):
        if isinstance(node, ast.Call) and dotted(node.func)[-1] in raising:
            return True
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):  # called for nothing but its errors
            name = dotted(node.value.func)[-1] or ""
            if node is fn.body[-1] and runs_checked(node.value):
                return True
            if name in PARSERS or (GUARDS.match(name) and name not in defined):  # yaml.safe_load(text), lib.validate_config(cfg)
                return True
    return False


def asserts(nodes, names, *, skip=(), raises=True):
    """Whether these statements assert. A raise counts, but not in a nested function: that is a stub."""
    todo = [(n, False) for n in nodes]
    while todo:
        node, nested = todo.pop()
        if isinstance(node, skip):
            continue
        if is_assertion(node, names) or (raises and isinstance(node, ast.Raise) and not nested):
            return True
        nested = nested or isinstance(node, SCOPES)
        todo += [(c, nested) for c in ast.iter_child_nodes(node)]
    return False


# --- which functions are tests --------------------------------------------------------------------
def is_test(node):
    return isinstance(node, FUNCTIONS) and node.name.startswith("test") and not any(dotted(d)[-1] == "fixture" for d in node.decorator_list)


def declared_tests(tree):
    """[(function, class or None)]: module level, in classes, also under a top-level `if` or `try`."""
    out = []

    def scan(body, owner):
        for node in body:
            if is_test(node):
                out.append((node, owner))
            elif isinstance(node, ast.ClassDef):
                scan(node.body, node)
            elif not isinstance(node, FUNCTIONS):
                scan([c for c in ast.iter_child_nodes(node) if isinstance(c, (ast.stmt, ast.ExceptHandler))], owner)

    scan(tree.body, None)
    return out


def skip_mark(decorators):
    """Why a decorated test or class can never go red, or None. A condition is fine unless it is a constant."""
    for d in decorators:
        name = (dotted(d)[-1] or "").lower()
        args = d.args if isinstance(d, ast.Call) else []
        keywords = {k.arg: constant(k.value) for k in d.keywords} if isinstance(d, ast.Call) else {}
        value = constant(args[0]) if args else UNKNOWN
        if isinstance(value, str):
            value = UNKNOWN  # pytest evaluates skipif("sys.platform == 'win32'")
        if name == "skip" or (name == "skipif" and value is not UNKNOWN and value) or (name == "skipunless" and value is not UNKNOWN and not value):
            return "a skipped test never runs"
        if name == "xfail" and keywords.get("strict") is not True and not args and "condition" not in keywords:
            return "an xfail test passes whether it fails or not: use strict=True"
    return None


def skips_itself(body):
    for s in body:
        call = s.value if isinstance(s, ast.Expr) else s.exc if isinstance(s, ast.Raise) else None
        if call is not None and tuple(dotted(call)) in {("self", "skipTest"), ("pytest", "skip"), ("unittest", "SkipTest"), ("SkipTest",)}:
            return True
    return False


# --- tautologies ----------------------------------------------------------------------------------
def pure(node):
    return not any(isinstance(n, (ast.Call, ast.Await, ast.NamedExpr, ast.Yield)) for n in ast.walk(node))


def same(a, b):
    return pure(a) and ast.dump(a) == ast.dump(b)


def always_true(node):
    value = constant(node)
    if value is not UNKNOWN:
        return bool(value)
    if isinstance(node, ast.Tuple):
        return bool(node.elts)  # assert (x, "why") tests the tuple, not x
    if isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], (ast.Eq, ast.Is)):
        a, b = node.left, node.comparators[0]
        return same(a, b)
    return False


def tautology(node):
    message = "the assertion compares a value with itself or a constant"
    if isinstance(node, ast.Assert):
        return message if always_true(node.test) else None
    if isinstance(node, ast.Expr) and isinstance(node.value, ast.Attribute):
        return "the assertion is never called" if dotted(node.value)[0] == "self" and ASSERT_NAME.match(node.value.attr) else None
    if not isinstance(node, ast.Call) or dotted(node.func)[0] != "self" or not node.args:
        return None
    name, first, value = dotted(node.func)[-1], node.args[0], constant(node.args[0])
    known = value is not UNKNOWN
    holds = {"assertTrue": always_true(first), "assertFalse": known and not value, "assertIsNone": known and value is None,
             "assertIsNotNone": known and value is not None}.get(name, False)
    if name in ("assertEqual", "assertIs", "assertAlmostEqual") and len(node.args) > 1:
        holds = same(first, node.args[1])
    return message if holds else None


# --- clock ----------------------------------------------------------------------------------------
def reads_clock(node):
    if not isinstance(node, ast.Call):
        return False
    chain = dotted(node.func)
    return chain == ["time", "time"] or (len(chain) > 1 and chain[-1] in ("now", "utcnow", "today") and chain[-2] in ("datetime", "date"))


def has_year(node):
    if not isinstance(node, ast.Constant) or isinstance(node.value, bool):
        return False
    return (isinstance(node.value, int) and 2000 <= node.value <= 2099) or (isinstance(node.value, str) and bool(YEAR.search(node.value)))


def clock_bombs(fn, names):
    """Assertions with a value computed from the real clock next to a fixed year."""
    clocked = set()

    def from_clock(node):
        return any(reads_clock(n) or (isinstance(n, ast.Name) and n.id in clocked) for n in ast.walk(node))

    def computed(node):  # now.year, not insert(now)
        while isinstance(node, (ast.Call, ast.Attribute)):
            if reads_clock(node):
                return True
            node = node.func if isinstance(node, ast.Call) else node.value
        return isinstance(node, (ast.Name, ast.BinOp, ast.JoinedStr)) and from_clock(node)

    assigns = [n for n in ast.walk(fn) if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name)]
    for _ in assigns:
        clocked |= {n.targets[0].id for n in assigns if computed(n.value)}
    for n in ast.walk(fn):
        if isinstance(n, ast.Assert):
            bound = isinstance(n.test, ast.Compare) and isinstance(n.test.ops[0], (ast.Lt, ast.LtE) if has_year(n.test.left) else (ast.Gt, ast.GtE))  # "at least 2026" stays true
            parts = [n.test]
        elif isinstance(n, ast.Call) and is_assertion(n, names):
            bound, parts = dotted(n.func)[-1] in ("assertGreater", "assertGreaterEqual"), n.args
        else:
            continue
        if not bound and any(from_clock(p) for p in parts) and any(has_year(x) for p in parts for x in ast.walk(p)):
            yield n


# --- one file -------------------------------------------------------------------------------------
def handled(handler):
    """Exception names a handler catches; a bare except catches all."""
    if handler.type is None:
        return {"BaseException"}
    types = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
    return {dotted(t)[-1] for t in types}


def swallows(fn, names):
    """try blocks and suppress() blocks that hide a failed assertion."""
    for node in ast.walk(fn):
        if isinstance(node, ast.With):
            for item in node.items:
                call = item.context_expr
                if isinstance(call, ast.Call) and dotted(call)[-1] == "suppress" and CATCHES_ASSERTION & {dotted(a)[-1] for a in call.args} and asserts(node.body, names, raises=False):
                    yield node, "suppress() hides a failed assertion"
        if not isinstance(node, ast.Try) or not asserts(node.body, names, raises=False):
            continue
        for h in node.handlers:
            if CATCHES_ASSERTION & handled(h):
                if not asserts(h.body, names):
                    kept = h.name and any(isinstance(n, ast.Name) and n.id == h.name for s in h.body for n in ast.walk(s))
                    later = [n for n in ast.walk(fn) if isinstance(n, ast.stmt) and n.lineno > node.end_lineno]
                    if not (kept and asserts(later, names)):  # stored, reported further down
                        yield node, "the except hides a failed assertion in the try block"
                break  # the first handler that matches takes the exception


def shadowed(tree):
    """Tests and test classes replaced by a later one of the same name in the same block."""
    for owner in ast.walk(tree):
        if not isinstance(owner, (ast.Module, ast.ClassDef)):
            continue
        last = {}
        for node in owner.body:
            if is_test(node) or (isinstance(node, ast.ClassDef) and any(is_test(n) for n in node.body)):
                if node.name in last:
                    yield last[node.name], node
                last[node.name] = node


def recorders(tree):
    """Functions of a script that note a failure for its exit: `failures.append(name)` on a list of the module."""
    lists = {t.id for n in tree.body if isinstance(n, ast.Assign) for t in n.targets if isinstance(t, ast.Name)}
    return {f.name for f in tree.body if isinstance(f, FUNCTIONS) for n in ast.walk(f)
            if isinstance(n, ast.Call) and len(dotted(n.func)) == 2 and dotted(n.func)[0] in lists and dotted(n.func)[1] == "append"}


def is_generator(fn):
    todo = list(fn.body)
    while todo:
        node = todo.pop()
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            return True
        if not isinstance(node, SCOPES):
            todo += ast.iter_child_nodes(node)
    return False


def can_fail(tree):
    """Whether a plain script can end red: an assert, a raise, a checked command, or an exit with something else
    than a constant 0. A class is left out: a raise there is mostly a stub's."""
    todo, nodes = [tree], []
    while todo:
        nodes.append(todo.pop())
        todo += [n for n in ast.iter_child_nodes(nodes[-1]) if not isinstance(n, ast.ClassDef)]
    if any((isinstance(n, ast.Raise) and dotted(n.exc or n)[-1] != "SystemExit") or (isinstance(n, ast.Call) and runs_checked(n)) for n in nodes):
        return True
    for node in ast.walk(tree):
        if is_assertion(node, set()):
            return True
        if isinstance(node, ast.Call):
            chain = dotted(node.func)
            if chain in (["sys", "exit"], ["exit"], ["SystemExit"], ["os", "_exit"]) and node.args and (constant(node.args[0]) is UNKNOWN or constant(node.args[0])):
                return True
    return False


def comments_of(text):
    out = []
    for t in tokenize.generate_tokens(io.StringIO(text).readline):
        if t.type == tokenize.COMMENT:
            out.append({"value": t.string[1:], "loc": {"start": {"line": t.start[0]}, "end": {"line": t.start[0]}}})
    return out


def uses_a_test_runner(tree):
    """"main" when the file starts one, "import" when it only imports it, else None."""
    if any(isinstance(n, ast.Call) and dotted(n.func) in (["unittest", "main"], ["pytest", "main"]) for n in ast.walk(tree)):
        return "main"
    names = [a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names]
    names += [n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and [a.name for a in n.names] != ["mock"]]
    return "import" if {"unittest", "pytest"} & set(names) else None


def check(text, file, asserters):
    findings = []

    def add(node, rule, message, test=None):
        line = lambda n: min([n.lineno, *(d.lineno for d in getattr(n, "decorator_list", []))])
        findings.append({"file": file, "line": line(node), "rule": rule, "message": message, "testLine": line(test or node), "wholeFile": isinstance(node, ast.Pass)})

    try:
        tree, comments = ast.parse(text), comments_of(text)
    except (SyntaxError, ValueError, tokenize.TokenError) as e:
        python = ".".join(map(str, sys.version_info[:2]))
        findings.append({"file": file, "line": getattr(e, "lineno", None) or 1, "rule": "unparseable", "testLine": 0,
                         "message": f"cannot be read by Python {python}: {getattr(e, 'msg', e)}"})
        return {"tests": 0, "findings": findings, "comments": []}
    for node in ast.walk(tree):
        why = tautology(node)
        if why:
            add(node, "tautology", why)
    tests = declared_tests(tree)
    if not tests:
        runner = uses_a_test_runner(tree)
        if runner == "main":
            add(ast.Pass(lineno=1), "unrecognised-test", "the file starts a test runner and no test function was found in it")
        if runner or not TEST_NAME.search(file):  # a base class or fixtures: named in the log
            return {"tests": 0, "empty": True, "findings": findings, "comments": comments}
        if not can_fail(tree):
            add(ast.Pass(lineno=1), "no-assertion", "a script with no assert and no failing exit: it cannot go red")
        return {"tests": 1, "script": True, "findings": findings, "comments": comments}
    names, raising, faked = asserters.of(tree, file), known_to_raise(tree), FAKE_CLOCK.search(text)
    if not uses_a_test_runner(tree) and can_fail(tree):
        names = names | recorders(tree)
    defined = {n.name for n in ast.walk(tree) if isinstance(n, FUNCTIONS)}
    for old, new in shadowed(tree):
        add(old, "never-runs", f"{old.name} is defined again on line {new.lineno}: only the last one runs")
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef) and skip_mark(node.decorator_list):
            add(node, "skip-or-focus", skip_mark(node.decorator_list))
        if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and node.targets[0].id == "pytestmark":
            marks = node.value.elts if isinstance(node.value, (ast.List, ast.Tuple)) else [node.value]
            if skip_mark(marks):
                add(node, "skip-or-focus", skip_mark(marks))
    if skips_itself(tree.body):
        add(tree.body[0], "skip-or-focus", "the file skips itself")
    for fn, owner in tests:
        off = skip_mark(fn.decorator_list) or (skips_itself(fn.body) and "the test skips itself")
        if off:
            add(fn, "skip-or-focus", off)
            continue
        plain = owner and any(dotted(b)[-1] == "TestCase" for b in owner.bases)
        if plain and (isinstance(fn, ast.AsyncFunctionDef) or is_generator(fn)):
            add(fn, "never-runs", "unittest.TestCase does not run an async or generator test: use IsolatedAsyncioTestCase")
        if checks_by_raising(fn, raising, defined):
            pass
        elif not asserts(fn.body, names):
            add(fn, "no-assertion", "the test asserts nothing")
        elif not asserts(fn.body, names, skip=ast.ExceptHandler):
            add(fn, "no-assertion", "every assertion is in an except block: the test passes when nothing is raised")
        for node, why in swallows(fn, names):
            add(node, "swallowed-failure", why, fn)
        if not faked:
            for node in clock_bombs(fn, names):
                add(node, "clock-time-bomb", "compares the real clock with a fixed year: fake the clock or derive the year", fn)
    return {"tests": len(tests), "findings": findings, "comments": comments}


def check_safely(text, file, asserters):
    try:
        return check(text, file, asserters)
    except Exception as e:  # an error in the rules: red, with the name of the file
        return {"tests": 0, "comments": [], "findings": [{"file": file, "line": 1, "testLine": 1, "rule": "unparseable", "message": f"the rules failed on this file: {e!r}"}]}


def main():
    warnings.simplefilter("ignore")  # SyntaxWarnings of the code that is read
    with open(sys.argv[1], "rb") as f:
        job = json.load(f)
    asserters = Asserters(job["root"])
    json.dump([check_safely(f["text"], f["file"], asserters) for f in job["files"]], sys.stdout)


if __name__ == "__main__":
    main()

"""PreToolUse hook: protect what tests CHECK, not how they set things up.

Blocked in test files:
  - removing or changing any line with `assert`, `pytest.raises` or `parametrize`
  - deleting or renaming a test function (`def test_...`)
  - adding skip / xfail
Allowed: adding new tests, and changing setup lines (fixtures, fakes, helpers).
Limit: only the line containing `assert` is protected, not continuation lines
of a multi-line assert.
"""
import json, os, re, sys
from collections import Counter

data = json.load(sys.stdin)
tool = data.get("tool_name", "")
inp = data.get("tool_input", {})
path = inp.get("file_path", "")
name = os.path.basename(path)

if not (name.startswith("test_") and name.endswith(".py")):
    sys.exit(0)  # not a test file

def block(msg):
    print(f"BLOCKED by protect_tests hook: {msg} "
          "You may change test setup, but not what a test checks. "
          "If you think a check is wrong, stop and explain why.", file=sys.stderr)
    sys.exit(2)

PROTECTED = re.compile(r"\bassert\b|pytest\.raises|parametrize|^\s*def test_")
SKIP = re.compile(r"pytest\.mark\.(skip|xfail)|pytest\.skip\(|unittest\.skip")

def lines(text):
    return Counter(l.strip() for l in text.splitlines() if l.strip())

# Pairs of (old, new) text this edit makes
if tool == "Edit":
    pairs = [(inp.get("old_string", ""), inp.get("new_string", ""))]
elif tool == "MultiEdit":
    pairs = [(e.get("old_string", ""), e.get("new_string", "")) for e in inp.get("edits", [])]
elif tool == "Write":
    old = ""
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = f.read()
    pairs = [(old, inp.get("content", ""))]
else:
    sys.exit(0)

for old, new in pairs:
    removed = lines(old) - lines(new)
    added = lines(new) - lines(old)
    for line in removed:
        if PROTECTED.search(line):
            block(f"this edit removes or changes a check in {name}: `{line[:80]}`.")
    for line in added:
        if SKIP.search(line):
            block(f"adding skip/xfail to {name} is not allowed.")
sys.exit(0)
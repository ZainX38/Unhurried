"""PreToolUse hook: tests are append-only.
Claude may add new tests, but may not change, delete or skip existing ones."""
import json, os, re, subprocess, sys

data = json.load(sys.stdin)
tool = data.get("tool_name", "")
inp = data.get("tool_input", {})
path = inp.get("file_path", "")
name = os.path.basename(path)

if not (name.startswith("test_") and name.endswith(".py")):
    sys.exit(0)  # not a test file

def block(msg):
    print(f"BLOCKED by protect_tests hook: {msg} "
          "Tests are append-only. Change the code, not the test. "
          "If you think a test is wrong, stop and explain why.", file=sys.stderr)
    sys.exit(2)

SKIP = re.compile(r"pytest\.mark\.(skip|xfail)|pytest\.skip\(|@unittest\.skip")

# Pairs of (old, new) text this edit makes
if tool == "Edit":
    pairs = [(inp.get("old_string", ""), inp.get("new_string", ""))]
elif tool == "MultiEdit":
    pairs = [(e.get("old_string", ""), e.get("new_string", "")) for e in inp.get("edits", [])]
elif tool == "Write":
    tracked = subprocess.run(["git", "ls-files", "--error-unmatch", path],
                             capture_output=True).returncode == 0
    if tracked:
        block(f"rewriting the whole of {name} is not allowed; use Edit to add tests.")
    pairs = [("", inp.get("content", ""))]
else:
    sys.exit(0)

for old, new in pairs:
    if old and old not in new:
        block(f"this edit changes or deletes existing lines in {name}.")
    added = new.replace(old, "", 1) if old else new
    if SKIP.search(added):
        block(f"adding skip/xfail to {name} is not allowed.")
sys.exit(0)

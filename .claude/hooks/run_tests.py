"""PostToolUse hook: after Claude edits a file, run the matching check
and show Claude any failure straight away.
  .py       -> uv run pytest -q -x
  .ts/.tsx  -> npm run typecheck (in frontend/)
"""
import json, os, shutil, subprocess, sys

data = json.load(sys.stdin)
path = data.get("tool_input", {}).get("file_path", "")
root = os.environ.get("CLAUDE_PROJECT_DIR", os.getcwd())

if path.endswith(".py"):
    label, cmd, cwd = "Tests", ["uv", "run", "pytest", "-q", "-x", "--no-header"], root
elif path.endswith((".ts", ".tsx")):
    npm = shutil.which("npm")  # finds npm.cmd on Windows
    if not npm:
        sys.exit(0)
    label, cmd, cwd = "Typecheck", [npm, "run", "typecheck"], os.path.join(root, "frontend")
else:
    sys.exit(0)

try:
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=110)
except subprocess.TimeoutExpired:
    print(f"{label} timed out after 110 s (editing {path}).", file=sys.stderr)
    sys.exit(2)
tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-25:])
if r.returncode != 0:
    print(f"{label} after editing {path}:\n{tail}", file=sys.stderr)
    sys.exit(2)  # exit 2 = Claude sees this output
sys.exit(0)
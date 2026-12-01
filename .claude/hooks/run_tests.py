"""PostToolUse hook: after Claude edits a .py file, run the tests
and show Claude the result straight away."""
import json, subprocess, sys

data = json.load(sys.stdin)
path = data.get("tool_input", {}).get("file_path", "")
if not path.endswith(".py"):
    sys.exit(0)

r = subprocess.run(["uv", "run", "pytest", "-q", "-x", "--no-header"],
                   capture_output=True, text=True, timeout=120)
tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-25:])
if r.returncode != 0:
    print(f"Tests after editing {path}:\n{tail}", file=sys.stderr)
    sys.exit(2)  # exit 2 = Claude sees this output
sys.exit(0)

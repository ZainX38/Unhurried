"""PreToolUse hook on Bash and Read: keep the API key off screen
and keep main untouched."""
import json, re, subprocess, sys

data = json.load(sys.stdin)
tool = data.get("tool_name", "")
inp = data.get("tool_input", {})

def block(msg):
    print(f"BLOCKED by guard hook: {msg}", file=sys.stderr)
    sys.exit(2)

if tool == "Read":
    if re.search(r"(^|[\\/])\.env(\.[\w.-]+)?$", inp.get("file_path", "")):
        block("don't read .env. The key is in JEV_API_KEY; use os.environ in code.")
    sys.exit(0)

cmd = inp.get("command", "")

# 1. Secrets: never print the key or dump the environment
if re.search(r"\.env\b|JEV_API_KEY|\bprintenv\b|^\s*env\s*$|\bset\s*$"
             r"|\benv:|print\(.*\benviron\b(?!\[)", cmd, re.I):
    block("this command could print the API key. Read it in code with os.environ instead.")

# 2. Git: no pushing, no touching main
if re.search(r"\bgit\s+push\b", cmd):
    block("no git push during this session.")
if re.search(r"\bgit\s+(checkout|switch|merge|rebase|reset)\b.*\bmain\b", cmd):
    block("don't touch main. Stay on the feature branch.")
if re.search(r"\bgit\s+commit\b", cmd):
    branch = subprocess.run(["git", "branch", "--show-current"],
                            capture_output=True, text=True).stdout.strip()
    if branch == "main":
        block("you're on main. Create a feature branch first.")
sys.exit(0)
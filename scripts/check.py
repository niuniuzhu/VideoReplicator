"""Run only the checks that cover what changed (git diff against HEAD plus untracked files).

    python scripts/check.py            # pick and run checks for the working tree's changes
    python scripts/check.py --plan     # print the chosen checks without running them
    python scripts/check.py --all      # everything: full Python suite and all browser tests
    python scripts/check.py FILE ...   # pick checks for these paths instead of the git changes

How checks are chosen:
- src/videoreplicator/<module>.py: the tests that import <module>, else tests/test_<module>.py.
  A change to a core module (CORE below), or one no test covers, runs the full Python suite.
- Any Python source change also checks the generated fixtures (scripts/update_fixtures.py --check).
- Prompt files: the two copies must match (defaults/prompts is the source), then test_mv2.
- static/: tests/frontend.cjs; app.js adds library-race.cjs, mv-tasks.js adds mv-task-subscriptions.mjs.
- A changed test file runs itself.
"""
import argparse
import filecmp
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
TESTS = ROOT / "tests"
PACKAGE = "src/videoreplicator/"
PROMPTS, PROMPT_COPY = ROOT / PACKAGE / "defaults/prompts", ROOT / "prompts"
# Storage, the worker and remote video jobs are exercised across most suites.
CORE = {"storage", "service", "video_generation", "media", "mv_batch", "config", "models"}
NODE = {"app.js": "tests/library-race.cjs", "mv-tasks.js": "tests/mv-task-subscriptions.mjs"}


def changed_files():
    def git(*args):
        return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split("\n")
    names = git("diff", "--name-only", "HEAD") + git("ls-files", "--others", "--exclude-standard")
    return sorted({name.strip() for name in names if name.strip()})


def tests_importing(module):
    pattern = re.compile(rf"videoreplicator\.{module}\b|from videoreplicator import .*\b{module}\b")
    found = [path.stem for path in TESTS.glob("test_*.py") if pattern.search(path.read_text(encoding="utf-8"))]
    if not found and (TESTS / f"test_{module}.py").exists():
        found = [f"test_{module}"]
    return found


def plan(files, everything):
    python, node, notes = set(), set(), []
    full = fixtures = prompts = False
    for name in files:
        path = name.replace("\\", "/")
        if path.startswith(PACKAGE) and path.endswith(".py"):
            module = path[len(PACKAGE):-3].replace("/", ".")
            fixtures = True
            covering = tests_importing(module)
            if module in CORE or not covering:
                full = True
                notes.append(f"{path}: " + ("core module" if module in CORE else "no test imports it") + " -> full suite")
            python.update(covering)
        elif path.startswith(PACKAGE + "defaults/prompts/") or path.startswith("prompts/"):
            prompts = True
            python.add("test_mv2")
        elif path.startswith(PACKAGE + "static/"):
            node.add("tests/frontend.cjs")
            if Path(path).name in NODE:
                node.add(NODE[Path(path).name])
        elif re.fullmatch(r"tests/test_\w+\.py", path):
            python.add(Path(path).stem)
        elif path.startswith("tests/") and Path(path).suffix in (".cjs", ".mjs"):
            node.add(path)
        elif path.startswith("tests/") and path.endswith(".py"):
            full = True  # shared fixtures such as mv2_fixture.py
    if everything:
        full, fixtures, prompts = True, True, True
        node = {"tests/frontend.cjs", *NODE.values()}
    python.discard("test_mv2_prompt_live")  # real model calls; run by hand with MV_LIVE_PROMPT_TEST=1
    return {"full": full, "python": sorted(python), "node": sorted(node), "fixtures": fixtures,
            "prompts": prompts, "notes": notes}


def prompt_mismatches():
    names = {path.name for path in PROMPTS.glob("*.txt")} | {path.name for path in PROMPT_COPY.glob("*.txt")}
    return sorted(name for name in names
                  if not (PROMPTS / name).exists() or not (PROMPT_COPY / name).exists()
                  or not filecmp.cmp(PROMPTS / name, PROMPT_COPY / name, shallow=False))


def run(label, command, env=None):
    print(f"\n== {label}: {' '.join(command)}", flush=True)
    return subprocess.run(command, cwd=ROOT, env=env).returncode == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("files", nargs="*", help="paths to check instead of the git changes")
    parser.add_argument("--all", action="store_true", help="run every check")
    parser.add_argument("--plan", action="store_true", help="only print the chosen checks")
    args = parser.parse_args()
    files = args.files or changed_files()
    chosen = plan(files, args.all)
    for note in chosen["notes"]:
        print(note)
    python = "full suite" if chosen["full"] else ", ".join(chosen["python"]) or "none"
    print(f"Python: {python}\nNode: {', '.join(chosen['node']) or 'none'}\n"
          f"Fixtures: {'yes' if chosen['fixtures'] else 'no'}  Prompt copies: {'yes' if chosen['prompts'] else 'no'}")
    if args.plan:
        return 0

    failed = []
    if chosen["prompts"]:
        stale = prompt_mismatches()
        print("\n== Prompt copies: " + ("differ: " + ", ".join(stale) if stale else "in sync"))
        if stale:
            print("   Edit src/videoreplicator/defaults/prompts/, then copy the file to prompts/.")
            failed.append("prompt copies")
    if chosen["fixtures"] and not run("Fixtures", [sys.executable, "scripts/update_fixtures.py", "--check"]):
        failed.append("fixtures (run scripts/update_fixtures.py if the change is intended)")
    if chosen["full"]:
        if not run("Python", [sys.executable, "-m", "unittest", "discover", "-s", "tests"]):
            failed.append("Python suite")
    elif chosen["python"]:
        env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [str(TESTS), os.environ.get("PYTHONPATH")]))}
        if not run("Python", [sys.executable, "-m", "unittest", *chosen["python"]], env):
            failed.append("Python tests")
    for script in chosen["node"]:
        if not run("Node", ["node", script]):
            failed.append(script)
    print("\nFAILED: " + "; ".join(failed) if failed else "\nAll chosen checks passed.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

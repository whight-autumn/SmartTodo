"""Verify task edits using the model and real Electron window fixtures."""

from pathlib import Path
from subprocess import run


def main():
    repo = next(path for path in Path(__file__).resolve().parents
                if (path / "renderer" / "app.js").is_file())
    checks = (
        ("task and recurrence model", ["node", "--test", "tests/task-edit.test.js",
                                      "tests/task-recurrence.test.js", "tests/recurrence-model.test.js"]),
        ("Electron main and widget", ["node", "node_modules/electron/cli.js", "tests/ui-widget.cjs"]),
    )
    for name, command in checks:
        try:
            status = run(command, cwd=repo, check=False).returncode
        except OSError as error:
            print(f"FAIL task edit smoke: {name}, {error}", flush=True)
            return 1
        if status:
            print(f"FAIL task edit smoke: {name}, exit {status}", flush=True)
            return status
    print(f"PASS task edit smoke: {len(checks)} groups", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

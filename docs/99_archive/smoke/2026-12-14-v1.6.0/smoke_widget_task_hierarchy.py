"""Verify effective priorities and hierarchy in the real Electron task widget."""

from pathlib import Path
from subprocess import run


def main():
    root = next(path for path in Path(__file__).resolve().parents
                if (path / "renderer" / "app.js").is_file())
    commands = {
        "task and widget models": [
            "node", "--test", "tests/task-model.test.js", "tests/task-filter.test.js",
            "tests/widget-model.test.js", "tests/widget-ipc.test.js",
        ],
        "Electron main window and desktop widget": [
            "node", "node_modules/electron/cli.js", "tests/ui-widget.cjs",
        ],
    }
    for name, command in commands.items():
        try:
            status = run(command, cwd=root, check=False).returncode
        except OSError as error:
            print(f"FAIL widget hierarchy smoke: {name}, {error}", flush=True)
            return 1
        if status:
            print(f"FAIL widget hierarchy smoke: {name}, exit {status}", flush=True)
            return status
    print(f"PASS widget hierarchy smoke: {len(commands)} groups", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

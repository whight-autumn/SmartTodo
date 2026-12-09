"""Verify task retention and background media with isolated fixtures.

Requires the existing Node/Electron dependencies, plus Python 3.
Run from the project root or use the archived script by its path.
PASS requires the model, storage, protocol, IPC and Electron scenarios.
"""

from pathlib import Path
from subprocess import run


def main():
    root = next(path for path in Path(__file__).resolve().parents
                if (path / "renderer" / "app.js").is_file())
    commands = [
        ["node", "--test", "tests/task-retention.test.js", "tests/background-store.test.js",
         "tests/background-protocol.test.js", "tests/background-ipc.test.js"],
        ["node", "node_modules/electron/cli.js", "tests/ui-customization.cjs"],
    ]
    for index, command in enumerate(commands, start=1):
        status = run(command, cwd=root, check=False).returncode
        if status:
            print(f"FAIL task and appearance smoke: group {index}, exit {status}", flush=True)
            return status
    print(f"PASS task and appearance smoke: {len(commands)} groups", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

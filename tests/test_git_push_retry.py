"""Regression tests for scripts/git_push_retry.sh."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = REPO_ROOT / "scripts" / "git_push_retry.sh"


def _find_bash() -> str:
    if os.name == "nt":
        git_bash = Path(r"C:\Program Files\Git\bin\bash.exe")
        if git_bash.exists():
            return str(git_bash)
    bash = shutil.which("bash")
    assert bash, "bash executable not found"
    return bash


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        check=True,
        text=True,
        capture_output=True,
    )


def _init_repo_pair(tmp: Path) -> tuple[Path, Path, Path]:
    remote = tmp / "remote.git"
    clone_a = tmp / "clone_a"
    clone_b = tmp / "clone_b"

    _git(tmp, "init", "--bare", "--initial-branch=master", str(remote))
    _git(tmp, "clone", str(remote), str(clone_a))
    _git(clone_a, "config", "user.name", "Test Bot")
    _git(clone_a, "config", "user.email", "test@example.com")
    _git(clone_a, "checkout", "-b", "master")

    (clone_a / "catalog.json").write_text('{"clips": 1}\n', encoding="utf-8")
    (clone_a / "status.json").write_text('{"state": "initial"}\n', encoding="utf-8")
    (clone_a / "app.ts").write_text("export const v = 1;\n", encoding="utf-8")
    _git(clone_a, "add", ".")
    _git(clone_a, "commit", "-m", "initial commit")
    _git(clone_a, "push", "-u", "origin", "master")

    _git(tmp, "clone", str(remote), str(clone_b))
    _git(clone_b, "config", "user.name", "Other Bot")
    _git(clone_b, "config", "user.email", "other@example.com")
    return remote, clone_a, clone_b


def test_push_retry_rebases_with_unstaged_tracked_changes() -> None:
    bash = _find_bash()
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        remote, clone_a, clone_b = _init_repo_pair(tmp)

        # Remote advances on an unrelated file while clone_a is working.
        (clone_b / "app.ts").write_text("export const v = 2;\n", encoding="utf-8")
        _git(clone_b, "add", "app.ts")
        _git(clone_b, "commit", "-m", "upstream change")
        _git(clone_b, "push", "origin", "master")

        # clone_a commits only catalog.json and leaves status.json modified (unstaged).
        (clone_a / "catalog.json").write_text('{"clips": 2}\n', encoding="utf-8")
        (clone_a / "status.json").write_text('{"state": "dirty-local"}\n', encoding="utf-8")
        _git(clone_a, "add", "catalog.json")
        _git(clone_a, "commit", "-m", "clips update")

        res = subprocess.run(
            [bash, str(SCRIPT_PATH), "master"],
            cwd=clone_a,
            text=True,
            capture_output=True,
            timeout=60,
        )
        assert res.returncode == 0, f"stdout={res.stdout}\nstderr={res.stderr}"

        # Unstaged edit must still be present and uncommitted.
        assert (clone_a / "status.json").read_text(encoding="utf-8") == '{"state": "dirty-local"}\n'

        # Remote must contain both commits.
        verify = tmp / "verify"
        _git(tmp, "clone", str(remote), str(verify))
        assert (verify / "app.ts").read_text(encoding="utf-8") == "export const v = 2;\n"
        assert (verify / "catalog.json").read_text(encoding="utf-8") == '{"clips": 2}\n'
        assert (verify / "status.json").read_text(encoding="utf-8") == '{"state": "initial"}\n'


def test_push_retry_succeeds_even_when_autostash_conflicts() -> None:
    bash = _find_bash()
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        remote, clone_a, clone_b = _init_repo_pair(tmp)

        # Upstream edits status.json, which clone_a also left dirty (unstaged).
        (clone_b / "status.json").write_text('{"state": "upstream"}\n', encoding="utf-8")
        _git(clone_b, "add", "status.json")
        _git(clone_b, "commit", "-m", "upstream status edit")
        _git(clone_b, "push", "origin", "master")

        (clone_a / "catalog.json").write_text('{"clips": 3}\n', encoding="utf-8")
        (clone_a / "status.json").write_text('{"state": "local-unstaged"}\n', encoding="utf-8")
        _git(clone_a, "add", "catalog.json")
        _git(clone_a, "commit", "-m", "clips update 3")

        res = subprocess.run(
            [bash, str(SCRIPT_PATH), "master"],
            cwd=clone_a,
            text=True,
            capture_output=True,
            timeout=60,
        )
        assert res.returncode == 0, f"stdout={res.stdout}\nstderr={res.stderr}"

        verify = tmp / "verify"
        _git(tmp, "clone", str(remote), str(verify))
        assert (verify / "catalog.json").read_text(encoding="utf-8") == '{"clips": 3}\n'
        assert (verify / "status.json").read_text(encoding="utf-8") == '{"state": "upstream"}\n'

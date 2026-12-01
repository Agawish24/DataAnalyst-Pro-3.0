#!/usr/bin/env python3
"""
scripts/sync-python-service.py

Compares DataAnalyst-Pro-3.0/python-service/ against Agawish24/Python
(Python-ML-Service) for drift in shared files: app.py, checker.py, requirements.txt.

Usage:
    python scripts/sync-python-service.py [--check-only] [--fix]

Exit codes:
    0 — In sync (or --fix applied successfully)
    1 — Drift detected (--check-only) or fix failed
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parents[1]
MAIN_PYTHON_SERVICE = REPO_ROOT / "python-service"
STANDALONE_PYTHON_SERVICE = REPO_ROOT.parent / "Agawish24" / "Python"

SHARED_FILES = ["app.py", "checker.py", "requirements.txt"]


def sha256(path: Path) -> str:
    """Return SHA-256 hex digest of a file."""
    h = hashlib.sha256()
    h.update(path.read_bytes())
    return h.hexdigest()


def file_status(local: Path, remote: Path) -> dict[str, str | None]:
    """Compare a single file between local and remote repos."""
    result: dict[str, str | None] = {
        "file": str(local.relative_to(REPO_ROOT)),
        "local_hash": None,
        "remote_hash": None,
        "status": "synced",
    }
    if not local.exists():
        result["status"] = "missing_local"
        return result
    if not remote.exists():
        result["status"] = "missing_remote"
        return result
    result["local_hash"] = sha256(local)
    result["remote_hash"] = sha256(remote)
    if result["local_hash"] != result["remote_hash"]:
        result["status"] = "drifted"
    return result


def check_drift() -> list[dict[str, str | None]]:
    """Compare all shared files. Returns list of drift reports."""
    results: list[dict[str, str | None]] = []
    for fname in SHARED_FILES:
        local = MAIN_PYTHON_SERVICE / fname
        remote = STANDALONE_PYTHON_SERVICE / fname
        results.append(file_status(local, remote))
    return results


def fix_drift(results: list[dict[str, str | None]]) -> int:
    """Copy local versions over remote for any drifted/missing files.
    Returns the number of files fixed."""
    fixed = 0
    for r in results:
        if r["status"] in ("drifted", "missing_remote"):
            local = MAIN_PYTHON_SERVICE / Path(r["file"]).name
            remote = STANDALONE_PYTHON_SERVICE / Path(r["file"]).name
            remote.parent.mkdir(parents=True, exist_ok=True)
            remote.write_bytes(local.read_bytes())
            fixed += 1
    return fixed


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Sync python-service between DataAnalyst-Pro-3.0 and Agawish24/Python"
    )
    parser.add_argument(
        "--check-only",
        action="store_true",
        help="Only report drift; do not modify files",
    )
    parser.add_argument(
        "--fix",
        action="store_true",
        help="Copy local files over remote to fix drift",
    )
    args = parser.parse_args()

    if not MAIN_PYTHON_SERVICE.exists():
        print(f"ERROR: Main python-service not found at {MAIN_PYTHON_SERVICE}", file=sys.stderr)
        return 1
    if not STANDALONE_PYTHON_SERVICE.exists():
        print(
            f"WARNING: Standalone Python service not found at {STANDALONE_PYTHON_SERVICE}. "
            "Cannot compare. Create it first or clone Agawish24/Python.",
            file=sys.stderr,
        )
        return 1

    results = check_drift()
    drifted = [r for r in results if r["status"] != "synced"]

    if not drifted:
        print("✓ All shared files are in sync:")
        for r in results:
            print(f"  {r['file']}: synced")
        return 0

    print(f"✗ Drift detected in {len(drifted)} file(s):")
    for r in drifted:
        local_hash = r["local_hash"] or ""
        remote_hash = r["remote_hash"] or ""
        print(f"  {r['file']}: {r['status']} "
              f"(local={local_hash[:8]}, remote={remote_hash[:8]})")

    if args.fix:
        fixed = fix_drift(drifted)
        print(f"\n✓ Fixed {fixed} file(s) by copying local → remote")
        return 0

    print("\nRun with --fix to copy local files over remote and resolve drift.")
    return 1


if __name__ == "__main__":
    sys.exit(main())

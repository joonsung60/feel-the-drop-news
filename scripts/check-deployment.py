#!/usr/bin/env python3
"""Read-only FTD deployment inventory. No systemd mutations or env-file loading."""

from datetime import datetime, timezone
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import subprocess

UNKNOWN = "UNKNOWN"


def run(*args):
    try:
        return subprocess.check_output(
            args, stderr=subprocess.DEVNULL, timeout=15, text=True,
            env={**os.environ, "GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0",
                 "GIT_SSH_COMMAND": "ssh -o BatchMode=yes -o UpdateHostKeys=no"},
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return None


def unit(name):
    fields = "ActiveState,MainPID,WorkingDirectory,ExecMainStartTimestamp,ExecMainStartTimestampMonotonic"
    lines = run("systemctl", "show", "feel-the-drop-" + name, "-p", fields)
    return dict(line.split("=", 1) for line in (lines or "").splitlines() if "=" in line)


def runtime(name, info, root, sha, clean):
    try:
        proc = Path("/proc") / info["MainPID"]
        cwd = root if name == "api" else root / name
        marker = f"FTD_RELEASE_SHA={sha}".encode()
        if (not clean or not re.fullmatch("[0-9a-f]{40}", sha)
                or root.name != sha or info["ActiveState"] != "active"
                or info["WorkingDirectory"] != str(cwd)
                or (proc / "cwd").resolve(strict=True) != cwd
                or marker not in (proc / "environ").read_bytes().split(b"\0")):
            return UNKNOWN
        if name == "api":
            build = root / ".next/BUILD_ID"
            record = root.parent / (sha + ".build-id")
            started = int(info["ExecMainStartTimestampMonotonic"]) / 1e6
            uptime = float(Path("/proc/uptime").read_text().split()[0])
            timestamp = datetime.now(timezone.utc).timestamp() - uptime + started
            if (not build.read_text().strip() or build.read_text().strip() != record.read_text().strip()
                    or max(build.stat().st_mtime, record.stat().st_mtime) >= timestamp):
                return UNKNOWN
        return sha if unit(name) == info else UNKNOWN
    except (OSError, KeyError, ValueError):
        return UNKNOWN


def get(host, path, token):
    conn = HTTPSConnection(host, timeout=12)
    try:
        conn.request("GET", path, headers={"Authorization": "Bearer " + token})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError()
        return json.load(response)
    finally:
        conn.close()


def cloudflare():
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    project = get("api.cloudflare.com", f"/client/v4/accounts/{account}/pages/projects/edm-star-news",
                  os.environ["CLOUDFLARE_API_TOKEN"])
    deployment = project["result"]["canonical_deployment"]
    if deployment["environment"] != "production" or deployment["latest_stage"]["status"] != "success":
        raise ValueError()
    sha = deployment["deployment_trigger"]["metadata"]["commit_hash"]
    return f"{deployment['id']} SHA={sha or UNKNOWN}"


def migrations(root):
    ref = os.environ["SUPABASE_PROJECT_REF"]
    history = get("api.supabase.com", f"/v1/projects/{ref}/database/migrations",
                  os.environ["SUPABASE_ACCESS_TOKEN"])
    local = [f.stem for f in (root / "supabase/migrations").glob("*.sql")]
    remote = [item["version"] + "_" + item["name"] for item in history]
    if not local or not remote:
        raise ValueError()
    def versions(items):
        return sorted(name.split("_", 1)[0] for name in items)
    return (f"checkout={len(local)} db={len(remote)} equal={sorted(local) == sorted(remote)} "
            f"checkout_only={versions(set(local)-set(remote))} db_only={versions(set(remote)-set(local))}")


def main():
    print(datetime.now().astimezone().isoformat())
    api = unit("api")
    root = Path(api.get("WorkingDirectory") or "/nonexistent")
    remote = run("git", "-C", root, "ls-remote", "origin", "refs/heads/main")
    print("origin/main", remote.split()[0] if remote else UNKNOWN)
    sha = run("git", "-C", root, "rev-parse", "HEAD") or UNKNOWN
    status = run("git", "-C", root, "status", "--porcelain", "-uall")
    print("checkout", root, sha, "dirty", UNKNOWN if status is None else bool(status))
    try:
        print("disk BUILD_ID", (root / ".next/BUILD_ID").read_text().strip() or UNKNOWN)
    except OSError:
        print("disk BUILD_ID", UNKNOWN)
    for name in ("api", "worker", "bot"):
        info = api if name == "api" else unit(name)
        print(name, info.get("ActiveState", UNKNOWN), info.get("MainPID", UNKNOWN),
              info.get("ExecMainStartTimestamp", UNKNOWN), runtime(name, info, root, sha, status == ""))
    for scope in ([], ["--user"]):
        for cmd in ("list-units", "list-timers"):
            print(run("systemctl", *scope, cmd, "--all", "--no-pager", "feel-the-drop-*") or UNKNOWN)
    for label, check in (("Pages", cloudflare), ("migrations", lambda: migrations(root))):
        try:
            print(label, check())
        except (KeyError, ValueError, OSError, TypeError):
            print(label, UNKNOWN)


if __name__ == "__main__":
    main()

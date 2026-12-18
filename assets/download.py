#!/usr/bin/env python3
"""Download the resources of a dsh-offline-transfer request bundle.

Only Python's standard library is required for direct URLs. Python package
items use the local `python -m pip download` command with explicit target
wheel tags. The result is written to <script dir>/downloaded (or --output) as
a result bundle the offline DSH plugin can import.
"""

import argparse
import datetime
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid


RESULT_SCHEMA = "dsh-offline-transfer/result/v1"
USER_AGENT = "dsh-offline-transfer/0.1.0"
DOWNLOAD_TIMEOUT_SECONDS = 1800
PIP_TIMEOUT_SECONDS = 1800
INVALID_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
RESERVED_NAMES = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)", re.IGNORECASE)


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def safe_filename(value, fallback):
    name = INVALID_NAME.sub("_", str(value or "")).strip()
    name = re.sub(r"\s+", " ", name).strip(". ")
    if name in ("", ".", ".."):
        name = fallback
    if RESERVED_NAMES.match(name):
        name = "_" + name
    return name[:150].rstrip(". ") or fallback


def sha256_file(file_path):
    digest = hashlib.sha256()
    with open(file_path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_json(file_path, value):
    with open(file_path, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=2)
        handle.write("\n")


def make_result_id():
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d%H%M%S")
    return "res-" + stamp + "-" + uuid.uuid4().hex[:6]


def tail(text, max_lines=12):
    lines = str(text or "").strip().splitlines()
    return "\n".join(lines[-max_lines:])[-1600:]


def download_url(url, destination, expected_sha256):
    destination = pathlib.Path(destination)
    temp = destination.with_name(destination.name + ".part")
    last_error = None
    for attempt in range(3):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
                with open(temp, "wb") as handle:
                    shutil.copyfileobj(response, handle, length=1024 * 1024)
            actual = sha256_file(temp)
            if expected_sha256 and actual != expected_sha256.lower():
                raise ValueError("SHA-256 mismatch: expected %s, got %s" % (expected_sha256, actual))
            os.replace(str(temp), str(destination))
            return
        except Exception as exc:  # noqa: BLE001 - report the last network/validation error
            last_error = exc
            try:
                temp.unlink()
            except FileNotFoundError:
                pass
            if attempt < 2:
                time.sleep(2 * (attempt + 1))
    raise RuntimeError("download failed after 3 attempts: %s" % last_error)


def find_pip_command():
    candidates = []
    override = os.environ.get("DSH_OFFLINE_TRANSFER_PYTHON", "").strip()
    if override:
        candidates.append([override])
    candidates.extend([["python3"], ["python"], ["py", "-3"]])
    for candidate in candidates:
        try:
            probe = subprocess.run(
                candidate + ["-m", "pip", "--version"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=15,
            )
            if probe.returncode == 0:
                return candidate
        except (OSError, subprocess.SubprocessError):
            continue
    return None


def pip_download(pip_command, item, target, destination):
    args = list(pip_command) + [
        "-m",
        "pip",
        "download",
        "--dest",
        str(destination),
        "--disable-pip-version-check",
        "--no-input",
        "--progress-bar",
        "off",
    ]
    if target and all(target.get(key) for key in ("python", "platform", "implementation", "abi")):
        args.extend(
            [
                "--only-binary=:all:",
                "--platform",
                str(target["platform"]),
                "--python-version",
                str(target["python"]),
                "--implementation",
                str(target["implementation"]),
                "--abi",
                str(target["abi"]),
            ]
        )
    if item.get("indexUrl"):
        args.extend(["--index-url", str(item["indexUrl"])])
    for requirement in item.get("requirements") or []:
        args.append(str(requirement))
    completed = subprocess.run(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=PIP_TIMEOUT_SECONDS,
    )
    if completed.returncode != 0:
        raise RuntimeError("pip download failed (exit %s): %s" % (completed.returncode, tail(completed.stdout)))


def collect_files(root, relative_dir):
    files = []
    for file_path in sorted(pathlib.Path(root).rglob("*")):
        if not file_path.is_file():
            continue
        relative = pathlib.Path(relative_dir) / file_path.relative_to(root)
        files.append(
            {
                "path": relative.as_posix(),
                "filename": file_path.name,
                "bytes": file_path.stat().st_size,
                "sha256": sha256_file(file_path),
            }
        )
    return files


def process_item(item, manifest, output_dir, pip_command):
    item_id = str(item.get("id"))
    item_dir = pathlib.Path(output_dir) / "payload" / safe_filename(item_id, "item")
    entry = {
        "id": item_id,
        "kind": item.get("kind"),
        "name": item.get("name") or item_id,
        "status": "failed",
        "error": None,
        "files": [],
    }
    try:
        if item.get("kind") == "python":
            requirements = [str(value) for value in (item.get("requirements") or [])]
            target = item.get("target") or manifest.get("target") or {}
            entry["requirements"] = requirements
            entry["target"] = target
            python_dir = item_dir / "python"
            if python_dir.exists():
                shutil.rmtree(python_dir)
            python_dir.mkdir(parents=True, exist_ok=True)
            if pip_command is None:
                raise RuntimeError("Python 3 with pip was not found on this computer. Install Python or process the request on an online DSH.")
            if not requirements:
                raise RuntimeError("The request item has no Python requirements.")
            pip_download(pip_command, item, target, python_dir)
            files = collect_files(python_dir, "payload/%s/python" % item_id)
            if not files:
                raise RuntimeError("pip reported success but no package files were downloaded.")
            entry["files"] = files
            entry["install"] = {
                "type": "python-offline",
                "requirements": requirements,
                "findLinks": "payload/%s/python" % item_id,
            }
        elif item.get("kind") == "url":
            url = str(item.get("url") or "")
            filename = safe_filename(item.get("filename"), "resource.bin")
            item_dir.mkdir(parents=True, exist_ok=True)
            destination = item_dir / filename
            download_url(url, destination, item.get("sha256"))
            entry["files"] = [
                {
                    "path": "payload/%s/%s" % (item_id, filename),
                    "filename": filename,
                    "bytes": destination.stat().st_size,
                    "sha256": sha256_file(destination),
                }
            ]
        else:
            raise RuntimeError("Unsupported request item kind: %s" % item.get("kind"))
        entry["status"] = "downloaded"
        entry["error"] = None
    except Exception as exc:  # noqa: BLE001 - one failed item must not stop the others
        entry["status"] = "failed"
        entry["error"] = str(exc)[-1600:]
        entry["files"] = []
        try:
            if item_dir.exists():
                shutil.rmtree(item_dir)
        except OSError:
            pass
    return entry


def main():
    parser = argparse.ArgumentParser(description="Download resources for a dsh-offline-transfer request bundle.")
    parser.add_argument("--output", default=None, help="Output directory (default: <bundle>/downloaded)")
    parser.add_argument("--force", action="store_true", help="Replace an existing output directory")
    args = parser.parse_args()

    bundle_dir = pathlib.Path(__file__).resolve().parent
    manifest_path = bundle_dir / "manifest.json"
    with open(manifest_path, "r", encoding="utf-8-sig") as handle:
        manifest = json.load(handle)
    if manifest.get("schema") != "dsh-offline-transfer/request/v1":
        raise SystemExit("This bundle does not contain a dsh-offline-transfer request manifest.")

    output_dir = pathlib.Path(args.output).resolve() if args.output else bundle_dir / "downloaded"
    if output_dir.exists():
        if not args.force:
            raise SystemExit("Output directory already exists: %s (use --force to replace it)" % output_dir)
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True)

    items = manifest.get("items") or []
    needs_pip = any(item.get("kind") == "python" for item in items)
    pip_command = find_pip_command() if needs_pip else None
    result_items = []
    for item in items:
        print("[dsh-offline-transfer] processing %s: %s" % (item.get("id"), item.get("name")), flush=True)
        entry = process_item(item, manifest, output_dir, pip_command)
        result_items.append(entry)
        print("  -> %s" % entry["status"], flush=True)

    downloaded = sum(1 for item in result_items if item["status"] == "downloaded")
    failed = len(result_items) - downloaded
    if failed == 0:
        status = "complete"
    elif downloaded > 0:
        status = "partial"
    else:
        status = "failed"
    generator = manifest.get("generator") or {}
    plugin_version = str(generator.get("version") or "0.1.0")
    result = {
        "schema": RESULT_SCHEMA,
        "id": make_result_id(),
        "requestId": manifest.get("id"),
        "requestTitle": manifest.get("title"),
        "createdAt": utc_now(),
        "status": status,
        "producer": {
            "kind": "download-script",
            "name": "dsh-offline-transfer",
            "version": plugin_version,
            "platform": sys.platform,
        },
        "items": result_items,
        "summary": {"total": len(result_items), "downloaded": downloaded, "failed": failed},
        "errors": [],
    }
    write_json(output_dir / "manifest.json", result)
    print("[dsh-offline-transfer] result: %s (%s/%s downloaded)" % (status, downloaded, len(result_items)))
    print("[dsh-offline-transfer] output: %s" % output_dir)
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

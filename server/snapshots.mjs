import { RemoteError } from "./errors.mjs";

export const REMOTE_SNAPSHOT_LIMITS = Object.freeze({
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
  maxFiles: 30000,
  retention: 24,
});

export const REMOTE_SNAPSHOT_PY = String.raw`import base64
import difflib
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

if sys.platform == "win32":
    raise SystemExit(json.dumps({"error": "POSIX_REQUIRED"}))

HOME = Path(os.path.expanduser("~"))
STATE = HOME / ".remote-ssh-workbench" / "snapshots"
BLOBS = STATE / "blobs"
META = STATE / "meta"
MAX_FILE = 1024 * 1024
MAX_TOTAL = 128 * 1024 * 1024
MAX_FILES = 30000
KEEP = 24
SKIP_DIRS = {".git", "node_modules", ".cache", ".next", "dist", "build", "target"}

def fail(message, code="SNAPSHOT_ERROR"):
    raise RuntimeError(json.dumps({"error": code, "message": str(message)[:500]}))

def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".snapshot-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        try:
            if os.path.exists(temporary):
                os.unlink(temporary)
        except OSError:
            pass

def sha256_file(path, limit=64 * 1024 * 1024):
    digest = hashlib.sha256()
    total = 0
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                return "oversize:" + str(os.path.getsize(path))
            digest.update(chunk)
    return digest.hexdigest()

def valid_relative(value):
    if not isinstance(value, str) or not value or "\x00" in value or "\\" in value:
        return False
    return not value.startswith("/") and ".." not in value.split("/")

def safe_path(root, relative):
    if not valid_relative(relative):
        fail("Snapshot path is outside the workspace")
    candidate = (root / relative).resolve(strict=False)
    try:
        candidate.relative_to(root)
    except ValueError:
        fail("Snapshot path resolves outside the workspace")
    return candidate

def snapshot_dir():
    META.mkdir(parents=True, exist_ok=True)
    BLOBS.mkdir(parents=True, exist_ok=True)

def load_meta(snapshot_id):
    if not isinstance(snapshot_id, str) or not snapshot_id.startswith("snap_") or len(snapshot_id) > 96:
        fail("Invalid snapshot id")
    path = META / (snapshot_id + ".json")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        fail("Snapshot not found", "SNAPSHOT_NOT_FOUND")

def list_files(root):
    result = []
    try:
        git = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=20,
            check=True,
        )
        files = [item for item in git.stdout.decode("utf-8", "surrogateescape").split("\x00") if item]
        result = files
    except Exception:
        for base, directories, names in os.walk(root, followlinks=False):
            directories[:] = [name for name in directories if name not in SKIP_DIRS]
            for name in names:
                local = Path(base) / name
                try:
                    relative = local.relative_to(root).as_posix()
                except ValueError:
                    continue
                result.append(relative)
    return sorted(set(result))

def cleanup_refs():
    referenced = set()
    for path in META.glob("*.json"):
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
            for entry in meta.get("files", {}).values():
                referenced.add(entry.get("revision"))
        except Exception:
            continue
    for blob in BLOBS.iterdir():
        if blob.is_file() and blob.name not in referenced:
            try:
                blob.unlink()
            except OSError:
                pass

def prune_old(root):
    snapshots = []
    for path in META.glob("*.json"):
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
            if meta.get("root") == str(root):
                snapshots.append(meta)
        except Exception:
            continue
    snapshots.sort(key=lambda item: item.get("createdAt", 0), reverse=True)
    removed = []
    for meta in snapshots[KEEP:]:
        removed.append(meta.get("id"))
        try:
            (META / (meta["id"] + ".json")).unlink()
        except OSError:
            pass
    if removed:
        cleanup_refs()
    return removed

def create(root, request):
    snapshot_dir()
    started = time.time()
    snapshot_id = "snap_" + format(int(started * 1000), "x") + "_" + os.urandom(5).hex()
    files = {}
    skipped = []
    reasons = []
    total = 0
    for relative in list_files(root):
        if len(files) >= MAX_FILES:
            reasons.append("file-count-limit")
            break
        if not valid_relative(relative):
            skipped.append({"path": str(relative)[:300], "reason": "unsafe-path"})
            continue
        local = root / relative
        try:
            info = local.lstat()
        except OSError:
            continue
        if not stat.S_ISREG(info.st_mode):
            skipped.append({"path": relative[:300], "reason": "not-regular-file"})
            continue
        if info.st_size > MAX_FILE:
            skipped.append({"path": relative[:300], "reason": "file-too-large", "size": info.st_size})
            reasons.append("file-size-limit")
            continue
        if total + info.st_size > MAX_TOTAL:
            skipped.append({"path": relative[:300], "reason": "snapshot-size-limit", "size": info.st_size})
            reasons.append("snapshot-size-limit")
            continue
        try:
            data = local.read_bytes()
        except OSError as error:
            skipped.append({"path": relative[:300], "reason": "unreadable: " + str(error)[:80]})
            continue
        revision = hashlib.sha256(data).hexdigest()
        blob = BLOBS / revision
        if not blob.exists():
            atomic_write(blob, data)
        files[relative] = {"revision": revision, "size": len(data), "mode": stat.S_IMODE(info.st_mode)}
        total += len(data)
    meta = {
        "id": snapshot_id,
        "root": str(root),
        "label": str(request.get("label") or "").strip()[:200] or None,
        "createdAt": started,
        "files": files,
        "totalBytes": total,
        "skipped": skipped[:100],
        "truncatedReasons": sorted(set(reasons)),
        "limits": {"maxFileBytes": MAX_FILE, "maxTotalBytes": MAX_TOTAL, "maxFiles": MAX_FILES, "retention": KEEP},
    }
    atomic_write(META / (snapshot_id + ".json"), json.dumps(meta, ensure_ascii=False).encode("utf-8"))
    removed = prune_old(root)
    return {"snapshot": meta, "removedSnapshots": removed}

def list_snapshots(root):
    snapshot_dir()
    items = []
    for path in META.glob("*.json"):
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if meta.get("root") != str(root):
            continue
        items.append({
            "id": meta.get("id"),
            "label": meta.get("label"),
            "createdAt": meta.get("createdAt"),
            "fileCount": len(meta.get("files", {})),
            "totalBytes": meta.get("totalBytes", 0),
            "truncatedReasons": meta.get("truncatedReasons", []),
        })
    items.sort(key=lambda item: item.get("createdAt", 0), reverse=True)
    return {"snapshots": items, "count": len(items)}

def current_revision(root, relative):
    local = safe_path(root, relative)
    try:
        info = local.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return "non-regular:" + str(info.st_size)
    if info.st_size > 64 * 1024 * 1024:
        return "oversize:" + str(info.st_size)
    try:
        return sha256_file(local)
    except OSError:
        return "unreadable"

def tree_revision(root, files):
    rows = []
    current = {}
    for relative, entry in sorted(files.items()):
        revision = current_revision(root, relative)
        current[relative] = revision
        rows.append([relative, revision])
    encoded = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest(), current

def inspect(root, request):
    meta = load_meta(request.get("snapshotId"))
    if meta.get("root") != str(root):
        fail("Snapshot belongs to a different remote workspace", "SNAPSHOT_ROOT_MISMATCH")
    revision, current = tree_revision(root, meta.get("files", {}))
    files = []
    for relative, entry in sorted(meta.get("files", {}).items()):
        current_revision_value = current.get(relative)
        files.append({
            "path": relative,
            "revision": entry.get("revision"),
            "size": entry.get("size"),
            "currentRevision": current_revision_value,
            "exists": current_revision_value is not None,
            "changed": current_revision_value != entry.get("revision"),
        })
    return {"snapshot": meta, "currentTreeRevision": revision, "files": files}

def read_blob(revision):
    blob = BLOBS / str(revision)
    try:
        data = blob.read_bytes()
    except OSError:
        fail("Snapshot content object is missing", "SNAPSHOT_CORRUPT")
    if hashlib.sha256(data).hexdigest() != revision:
        fail("Snapshot content object failed verification", "SNAPSHOT_CORRUPT")
    return data

def write_target(root, relative, data, mode):
    target = safe_path(root, relative)
    current = root
    for part in Path(relative).parts[:-1]:
        current = current / part
        if current.exists() and current.is_symlink():
            fail("Refusing to write through a symlink in the snapshot path")
    if target.exists() and target.is_symlink():
        fail("Refusing to replace a symlink during snapshot restore")
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".restore-", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, int(mode) & 0o777 if mode is not None else 0o644)
        os.replace(temporary, target)
    finally:
        try:
            if os.path.exists(temporary):
                os.unlink(temporary)
        except OSError:
            pass
    return hashlib.sha256(data).hexdigest()

def grouped_hunks(base_lines, current_lines, context=3):
    matching = difflib.SequenceMatcher(None, base_lines, current_lines, autojunk=False)
    changes = [item for item in matching.get_opcodes() if item[0] != "equal"]
    groups = []
    for tag, base_start, base_end, current_start, current_end in changes:
        if groups and base_start - groups[-1]["baseEnd"] <= context * 2 and current_start - groups[-1]["currentEnd"] <= context * 2:
            group = groups[-1]
            group["baseEnd"] = base_end
            group["currentEnd"] = current_end
        else:
            groups.append({"baseStart": base_start, "baseEnd": base_end, "currentStart": current_start, "currentEnd": current_end})
    result = []
    for group in groups:
        result.append({
            "baseStart": max(0, group["baseStart"] - context),
            "baseEnd": min(len(base_lines), group["baseEnd"] + context),
            "currentStart": max(0, group["currentStart"] - context),
            "currentEnd": min(len(current_lines), group["currentEnd"] + context),
        })
    return result

def restore(root, request):
    meta = load_meta(request.get("snapshotId"))
    if meta.get("root") != str(root):
        fail("Snapshot belongs to a different remote workspace", "SNAPSHOT_ROOT_MISMATCH")
    files = meta.get("files", {})
    expected_tree = request.get("expectedCurrentTreeRevision")
    actual_tree, _ = tree_revision(root, files)
    if not expected_tree or expected_tree != actual_tree:
        fail(
            "Remote files changed since inspection; inspect the snapshot and confirm the current state before restoring",
            "SNAPSHOT_CONFLICT",
        )
    mode = request.get("mode") or "all"
    paths = request.get("paths") or []
    if paths and (not isinstance(paths, list) or len(paths) > 500):
        fail("Snapshot restore paths must be a bounded list")
    for relative in paths:
        if relative not in files:
            fail("Requested path is not present in the snapshot", "SNAPSHOT_PATH_NOT_FOUND")
    if mode == "hunks":
        if len(paths) != 1:
            fail("Hunk restore requires exactly one snapshot path")
        relative = paths[0]
        entry = files[relative]
        baseline = read_blob(entry.get("revision"))
        target = safe_path(root, relative)
        try:
            current = target.read_bytes()
        except OSError:
            fail("Current file is unavailable for hunk restore", "SNAPSHOT_CONFLICT")
        try:
            base_lines = baseline.decode("utf-8").splitlines(keepends=True)
            current_lines = current.decode("utf-8").splitlines(keepends=True)
        except UnicodeDecodeError:
            fail("Hunk restore is only available for UTF-8 text files", "SNAPSHOT_NOT_TEXT")
        hunks = grouped_hunks(base_lines, current_lines)
        requested = request.get("hunks")
        if not isinstance(requested, list) or not requested or len(requested) > 100:
            fail("Select one or more hunk indexes")
        indexes = sorted({int(item) for item in requested}, reverse=True)
        if any(item < 0 or item >= len(hunks) for item in indexes):
            fail("Snapshot hunk index is out of range", "SNAPSHOT_HUNK_NOT_FOUND")
        for item in indexes:
            hunk = hunks[item]
            current_lines[hunk["currentStart"]:hunk["currentEnd"]] = base_lines[hunk["baseStart"]:hunk["baseEnd"]]
        data = "".join(current_lines).encode("utf-8")
        revision = write_target(root, relative, data, entry.get("mode"))
        return {
            "snapshotId": meta["id"],
            "restoredPaths": [relative],
            "restoredHunks": sorted(int(item) for item in requested),
            "availableHunks": len(hunks),
            "revision": revision,
        }
    targets = sorted(files.keys()) if mode == "all" else paths
    if not targets:
        fail("No snapshot paths were selected")
    restored = []
    for relative in targets:
        entry = files[relative]
        data = read_blob(entry.get("revision"))
        revision = write_target(root, relative, data, entry.get("mode"))
        restored.append({"path": relative, "revision": revision})
    return {
        "snapshotId": meta["id"],
        "mode": mode,
        "restored": restored,
        "count": len(restored),
        "conflicts": [],
    }

def forget(root, request):
    meta = load_meta(request.get("snapshotId"))
    if meta.get("root") != str(root):
        fail("Snapshot belongs to a different remote workspace", "SNAPSHOT_ROOT_MISMATCH")
    path = META / (meta["id"] + ".json")
    path.unlink()
    cleanup_refs()
    return {"snapshotId": meta["id"], "removed": True}

def main():
    try:
        request = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
        root = Path(os.path.realpath(os.getcwd()))
        operation = request.get("operation")
        if operation == "create":
            result = {"value": create(root, request)}
        elif operation == "list":
            result = {"value": list_snapshots(root)}
        elif operation == "inspect":
            result = {"value": inspect(root, request)}
        elif operation == "restore":
            result = {"value": restore(root, request)}
        elif operation == "forget":
            result = {"value": forget(root, request)}
        else:
            fail("Unknown snapshot operation")
        print(json.dumps({"ok": True, **result}, ensure_ascii=False))
    except Exception as error:
        try:
            payload = json.loads(str(error))
            print(json.dumps({"ok": False, **payload}, ensure_ascii=False))
        except Exception:
            print(json.dumps({"ok": False, "error": "SNAPSHOT_FAILED", "message": str(error)[:500]}, ensure_ascii=False))
        sys.exit(1)

if __name__ == "__main__":
    main()
`;

const PROGRAM_B64 = Buffer.from(REMOTE_SNAPSHOT_PY, "utf8").toString("base64");

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function snapshotId(value) {
  const id = String(value || "");
  if (!/^snap_[a-z0-9_]{1,80}$/u.test(id)) {
    throw new RemoteError("INVALID_ARGUMENT", "Snapshot id is invalid", { snapshotId: id });
  }
  return id;
}

export class SnapshotService {
  constructor({ manager }) {
    this.manager = manager;
  }

  async _run(targetId, request, { signal, timeoutMs = 120000 } = {}) {
    const platform = await this.manager.getPlatformInfo(targetId);
    if (platform.platform === "windows") {
      throw new RemoteError(
        "UNSUPPORTED_REMOTE_SNAPSHOT",
        "Remote snapshots require a POSIX host with python3; Windows snapshots are not supported",
        { platform: platform.platform },
      );
    }
    const requestB64 = Buffer.from(JSON.stringify(request), "utf8").toString("base64");
    const state = `"$HOME/.remote-ssh-workbench/snapshots"`;
    const program = `${state}/snapshots.py`;
    const command = [
      "umask 077",
      `mkdir -p ${state}/blobs ${state}/meta`,
      `chmod 700 ${state}`,
      `printf '%s' ${shellQuote(PROGRAM_B64)} | base64 -d > ${program}`,
      `chmod 600 ${program}`,
      `python3 -I ${program} ${shellQuote(requestB64)}`,
    ].join(" && ");
    const result = await this.manager.exec(targetId, command, {
      mode: "shell",
      cwd: ".",
      timeoutMs,
      maxOutputBytes: 4 * 1024 * 1024,
      signal,
    });
    if (result.cancelled) {
      throw new RemoteError("CANCELLED", "Remote snapshot operation was cancelled");
    }
    if (result.timedOut) {
      throw new RemoteError("REMOTE_SNAPSHOT_TIMEOUT", "Remote snapshot operation timed out", { timeoutMs });
    }
    if (result.connectionLost) {
      throw new RemoteError("SSH_CONNECTION_LOST", result.failureReason || "SSH connection was lost");
    }
    if (/python3.*(not found|not recognized)|No such file or directory/iu.test(result.stderr || "")) {
      throw new RemoteError(
        "UNSUPPORTED_REMOTE_SNAPSHOT",
        "Remote snapshots require python3 on the POSIX remote host",
        { stderr: String(result.stderr || "").slice(0, 400) },
      );
    }
    const text = String(result.stdout || "").trim();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new RemoteError(
        "REMOTE_SNAPSHOT_PROTOCOL",
        "Remote snapshot helper returned invalid JSON",
        {
          exitCode: result.exitCode,
          stderr: String(result.stderr || result.failureReason || "").slice(0, 500),
        },
      );
    }
    if (!parsed?.ok) {
      throw new RemoteError(
        parsed?.error || "REMOTE_SNAPSHOT_FAILED",
        parsed?.message || "Remote snapshot operation failed",
        { snapshotId: request.snapshotId || null },
      );
    }
    return parsed.value;
  }

  async create(targetId, { label = null } = {}, options = {}) {
    return this._run(targetId, { operation: "create", label }, options);
  }

  async list(targetId, options = {}) {
    return this._run(targetId, { operation: "list" }, options);
  }

  async inspect(targetId, id, options = {}) {
    return this._run(targetId, {
      operation: "inspect",
      snapshotId: snapshotId(id),
    }, options);
  }

  async restore(
    targetId,
    id,
    {
      mode = "all",
      paths = [],
      hunks = [],
      expectedCurrentTreeRevision,
      confirm = false,
    } = {},
    options = {},
  ) {
    if (confirm !== true) {
      throw new RemoteError("CONFIRMATION_REQUIRED", "Restoring a remote snapshot requires confirm=true");
    }
    if (!["all", "files", "hunks"].includes(mode)) {
      throw new RemoteError("INVALID_ARGUMENT", "Snapshot restore mode must be all, files, or hunks");
    }
    if (typeof expectedCurrentTreeRevision !== "string" || !expectedCurrentTreeRevision) {
      throw new RemoteError(
        "SNAPSHOT_INSPECTION_REQUIRED",
        "Inspect the snapshot and pass expectedCurrentTreeRevision before restoring",
      );
    }
    return this._run(targetId, {
      operation: "restore",
      snapshotId: snapshotId(id),
      mode,
      paths,
      hunks,
      expectedCurrentTreeRevision,
    }, options);
  }

  async forget(targetId, id, { confirm = false } = {}, options = {}) {
    if (confirm !== true) {
      throw new RemoteError("CONFIRMATION_REQUIRED", "Forgetting a remote snapshot requires confirm=true");
    }
    return this._run(targetId, {
      operation: "forget",
      snapshotId: snapshotId(id),
    }, options);
  }
}

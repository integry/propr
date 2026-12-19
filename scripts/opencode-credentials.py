"""Transfer OpenCode credentials between the mounted host store and a disposable database.

The host store is a mounted directory that may belong to any UID, for example
a private 0700 directory of UID 1001 that node (UID 1000) cannot traverse. So
the steps are split by who runs them:

  baseline [IMPORTED_DIR]
                   root, before the task. Reads the host store through the
                   directory the entrypoint pinned as fd 9 and prints it as
                   one JSON record. The entrypoint keeps that record in its
                   own shell, out of the task's reach: it is the
                   compare-and-swap baseline. For a 1.x host the entries come
                   from IMPORTED_DIR/auth.json, the copy the run imports, so
                   the baseline is what the run actually started from even
                   when a host login replaces auth.json meanwhile.
  seed RUNTIME_DB  node, before the task. Reads the baseline record on stdin
                   and imports an OpenCode 2 host's credential rows into the
                   disposable database. Prints the identities (row ID and
                   integration) of the rows the run starts with as one JSON
                   record, which the entrypoint keeps with the baseline: for
                   a 1.x host they are the rows OpenCode imported from
                   auth.json, and only they can carry a refresh of it.
  discard RUNTIME_DB
                   node, before the task, instead of seed when the baseline
                   or seed failed. The host store is then unclassified, and an
                   OpenCode 2 host's authoritative (possibly empty) credential
                   table did not replace what OpenCode imported from a
                   leftover legacy auth.json. Deletes every disposable
                   credential row and the disposable auth.json copy, so the
                   run keeps only authentication supplied independently
                   (environment, config).
  export RUNTIME_DB
                   node, after the task. Prints the disposable credential
                   rows as one JSON record; exits nonzero, printing nothing,
                   when the database cannot be read.
  compact LOGIN_DB node, after a remote login (never on a user's own store).
                   Replaces an OpenCode 2 login database with a minimal one:
                   the credential table and its rows, and the marker tables
                   (empty), so it fits a returned login file and baseline
                   still classifies it as an OpenCode 2 store.
  sync-from-stdin  root, after the task. Reads the baseline, the imported
                   identities and the exported record on stdin and writes OAuth refreshes back into the
                   pinned host store. A missing or invalid record (a failed
                   export) is refused with a nonzero exit, never taken for an
                   export without refreshes.

The host store is classified by schema, not by row count. An OpenCode 2
database (a `credential` table plus 2.x-only tables) is authoritative even
when empty. Anything else (only auth.json, no credential table, or a 1.x
schema) is a 1.x host whose store is auth.json; its database is never written
and never created.

Only OAuth token fields are written back (OAUTH_REFRESH_FIELDS, plus
accountId where the host entry has one), merged into what the host holds now,
only for a change that looks like a genuine OAuth refresh (the shared
oauth_refresh_policy.py; any other change is refused with one warning naming
the integration and the failed rule), and only for an entry the host still
holds exactly as in the baseline, so a
host login, logout or its own refresh during the run wins. Task-written data
is validated and size-limited. The host database is updated in place in one
immediate transaction (SQLite keeps its owner and mode, and gives journal
files the database's owner when it runs as root). auth.json is replaced, under
an exclusive lock on the pinned directory, through an owner-only temporary
file in the same directory that carries the original owner, group and mode.
A symlinked host database or auth.json is neither read nor written.
"""

import errno
import fcntl
import importlib.util
import json
import math
import os
import sqlite3
import stat
import sys
import time

COLUMNS = ("id", "integration_id", "label", "value", "connector_id", "method_id", "active", "time_created", "time_updated")
# The OAuth fields an OpenCode token refresh changes.
OAUTH_REFRESH_FIELDS = {
    "refresh": lambda value: isinstance(value, str),
    "access": lambda value: isinstance(value, str),
    "expires": lambda value: isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value),
}
# Re-derived on refresh by some providers (ChatGPT sign-in); written back only
# into a host entry that already has it.
FORMAT_REFRESH_FIELDS = {"accountId": lambda value: isinstance(value, str)}

PINNED_SOURCE_DIR = "/proc/self/fd/9"
HOST_DATABASE = "opencode.db"
HOST_AUTH_JSON = "auth.json"
# auth.json and each credential value hold a handful of tokens.
MAX_AUTH_BYTES = 1024 * 1024
MAX_VALUE_BYTES = 1024 * 1024
# One record line: every credential row, ASCII-escaped.
MAX_RECORD_BYTES = 64 * 1024 * 1024
# The whole write-back is capped at a few seconds by the entrypoint.
LOCK_WAIT_SECONDS = 3

STORE_DATABASE = "database"
STORE_AUTH_JSON = "auth.json"

# Tables that only OpenCode 2 creates; a 1.x database (e.g. from 1.19.6) has
# `data_migration` and none of these (2.4.2 also adds kv, job, automation,
# blob, instruction_* and worktree). Update this list if OpenCode 2 renames
# them. Checked by schema, not row count, because a 2.x host whose last
# credential was logged out has an empty table but a stale auth.json.
OPENCODE2_MARKER_TABLES = ("session_v2", "machine")


class WriteBackRefused(Exception):
    pass


def warn(message):
    print(f"Warning: {message}", file=sys.stderr)


def has_table(db, name):
    return db is not None and bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def is_opencode2_store(source):
    """Whether the host database is an OpenCode 2 credential store.

    Its credential table is then authoritative, even when empty. Otherwise (no
    database, no credential table, or a 1.x schema) auth.json is the host store.
    """
    return has_table(source, "credential") and any(has_table(source, name) for name in OPENCODE2_MARKER_TABLES)


def pinned(name):
    return os.path.join(PINNED_SOURCE_DIR, name)


def host_entry_kind(name):
    """"missing", "file" or "refused" for a plain name in the pinned host dir, without following it."""
    try:
        metadata = os.stat(name, dir_fd=9, follow_symlinks=False)
    except FileNotFoundError:
        return "missing"
    return "file" if stat.S_ISREG(metadata.st_mode) else "refused"


def connect_host_database(mode):
    """The pinned host opencode.db, or None when there is none. A symlink or
    other non-regular entry is refused rather than followed."""
    kind = host_entry_kind(HOST_DATABASE)
    if kind == "missing":
        return None
    if kind == "refused":
        raise WriteBackRefused(f"the host {HOST_DATABASE} is not a regular file (or is a symlink)")
    db = sqlite3.connect(f"file:{pinned(HOST_DATABASE)}?mode={mode}", uri=True, timeout=LOCK_WAIT_SECONDS)
    # Root opens a database the host user owns: no schema-defined functions
    # with side effects, and (where Python exposes the switches) no triggers,
    # no views and defensive mode.
    db.execute("PRAGMA trusted_schema=OFF")
    if hasattr(db, "setconfig"):
        for name, enabled in (("SQLITE_DBCONFIG_DEFENSIVE", True), ("SQLITE_DBCONFIG_ENABLE_TRIGGER", False), ("SQLITE_DBCONFIG_ENABLE_VIEW", False)):
            if hasattr(sqlite3, name):
                db.setconfig(getattr(sqlite3, name), enabled)
    return db


def read_host_auth_json(dir_fd=9):
    """(auth, metadata) of auth.json in dir_fd (the pinned host store by
    default): a JSON object read without following a symlink, else (None, None)."""
    try:
        fd = os.open(HOST_AUTH_JSON, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)
    except FileNotFoundError:
        return None, None
    except OSError as error:
        if error.errno == errno.ELOOP:
            warn(f"the host OpenCode {HOST_AUTH_JSON} is a symlink; it is not used for write-back")
        return None, None
    try:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode):
            return None, None
        chunks, remaining = [], MAX_AUTH_BYTES + 1
        while remaining > 0:
            chunk = os.read(fd, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
    finally:
        os.close(fd)
    raw = b"".join(chunks)
    if len(raw) > MAX_AUTH_BYTES:
        return None, None
    try:
        auth = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None, None
    return (auth, metadata) if isinstance(auth, dict) else (None, None)


def record(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"))


def parse_record(line):
    """One JSON object record from stdin, or None."""
    if len(line) > MAX_RECORD_BYTES:
        return None
    try:
        value = json.loads(line.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def read_record(stream):
    return parse_record(stream.readline(MAX_RECORD_BYTES + 2).rstrip(b"\n"))


# ---- baseline (root, before the task) ------------------------------------

def baseline(imported_dir=None):
    source = connect_host_database("ro")
    try:
        if is_opencode2_store(source):
            # seed imports exactly these rows, so they are the run's start.
            rows = source.execute(f"SELECT {', '.join(COLUMNS)} FROM credential").fetchall()
            return {"store": STORE_DATABASE, "rows": [list(row) for row in rows]}
    finally:
        if source is not None:
            source.close()
    if imported_dir is None:
        auth, _ = read_host_auth_json()
    else:
        # The run's copy of auth.json, which OpenCode imports: re-reading the
        # host file could see a newer host login and later take the imported
        # entries for a refresh of it.
        dir_fd = os.open(imported_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            auth, _ = read_host_auth_json(dir_fd)
        finally:
            os.close(dir_fd)
    return {"store": STORE_AUTH_JSON, "auth": auth}


# ---- seed (node, before the task) ----------------------------------------

def valid_rows(rows):
    return isinstance(rows, list) and all(isinstance(row, list) and len(row) == len(COLUMNS) for row in rows)


def seed(runtime_path, base):
    """Prepare the runtime credentials; returns the identities record of the rows the run starts with."""
    if base is None:
        raise WriteBackRefused("no baseline record")
    with connect_runtime(runtime_path) as runtime:
        if base.get("store") == STORE_DATABASE:
            rows = base.get("rows")
            if not valid_rows(rows):
                raise WriteBackRefused("invalid baseline rows")
            # An OpenCode 2 host: its credential table is the host store and is
            # authoritative even if empty. OpenCode 2 logout never touches the
            # legacy auth.json, so drop anything the runtime imported from it.
            runtime.execute("DELETE FROM credential")
            runtime.executemany(f"INSERT INTO credential ({', '.join(COLUMNS)}) VALUES ({','.join('?' * len(COLUMNS))})", rows)
        # Otherwise the host is still on OpenCode 1.x: 1.x ignores the database
        # credential table, so auth.json is the only host store. OpenCode
        # already imported it into the runtime database; keep those rows.
        # No task has run yet, so these are exactly the imported rows: a row
        # created later (another login in the task) is not a refresh of the
        # host entry even for the same integration.
        rows = runtime.execute("SELECT id, integration_id FROM credential").fetchall()
    return {"imported": [list(row) for row in rows]}


def discard(runtime_path):
    """Fail closed without a baseline: drop every credential the run imported.

    OpenCode 2 logout leaves the legacy auth.json behind, and OpenCode imports
    the disposable copy of it into the disposable database. Without a baseline
    the host cannot be classified, so those rows may be credentials an
    OpenCode 2 host logged out. Removing the copy too keeps a later OpenCode
    start from importing it again.
    """
    try:
        os.unlink(os.path.join(os.path.dirname(os.path.abspath(runtime_path)), HOST_AUTH_JSON))
    except FileNotFoundError:
        pass
    if not os.path.lexists(runtime_path):
        return
    runtime = connect_runtime(runtime_path)
    try:
        with runtime:
            # No credential table: OpenCode imported nothing yet, and the
            # auth.json it would import from is gone.
            if has_table(runtime, "credential"):
                runtime.execute("DELETE FROM credential")
    finally:
        runtime.close()


def connect_runtime(path):
    return sqlite3.connect(f"file:{os.path.abspath(path)}?mode=rw", uri=True)


# ---- export (node, after the task) ---------------------------------------

def export(runtime_path):
    # An unreadable database (say a surviving task child holds an exclusive
    # lock) raises: main exits nonzero, and the entrypoint warns that the
    # refreshes were not written back. Only a successful query yields rows,
    # possibly none.
    with connect_runtime(runtime_path) as runtime:
        rows = runtime.execute("SELECT id, integration_id, value, time_updated FROM credential").fetchall()
    return {"rows": [list(row) for row in rows]}


# ---- compact (node, after a remote login) ---------------------------------

def compact(database_path):
    """Replace an OpenCode 2 login database with a minimal credential store.

    A fresh OpenCode 2 database holds the whole schema (over 1 MiB), more than
    a returned login file may be. The run side reads only the credential rows
    and recognises an OpenCode 2 store by its marker tables, so the login keeps
    the `credential` table with its rows and the marker tables, empty. Only for
    a disposable login home (a remote login): never a user's own store.
    Returns how many credential rows were kept, or None when there was nothing
    to compact (no database, or a 1.x one, whose store is auth.json).
    """
    path = os.path.abspath(database_path)
    if not os.path.lexists(path):
        return None
    if not stat.S_ISREG(os.lstat(path).st_mode):
        raise WriteBackRefused(f"{path} is not a regular file (or is a symlink)")
    source = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        if not is_opencode2_store(source):
            return None
        tables = ("credential",) + tuple(name for name in OPENCODE2_MARKER_TABLES if has_table(source, name))
        schemas = []
        for name in tables:
            schemas.append(source.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()[0])
            schemas.extend(row[0] for row in source.execute(
                "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL", (name,)))
        rows = source.execute(f"SELECT {', '.join(COLUMNS)} FROM credential").fetchall()
    finally:
        source.close()
    temporary = f"{path}.compact-{os.getpid()}"
    for leftover in (temporary, f"{temporary}-journal"):
        try:
            os.unlink(leftover)
        except FileNotFoundError:
            pass
    target = sqlite3.connect(temporary, isolation_level=None)
    try:
        target.execute("PRAGMA journal_mode=DELETE")
        target.execute("BEGIN")
        for sql in schemas:
            target.execute(sql)
        target.executemany(f"INSERT INTO credential ({', '.join(COLUMNS)}) VALUES ({','.join('?' * len(COLUMNS))})", rows)
        target.execute("COMMIT")
        target.execute("VACUUM")
    finally:
        target.close()
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)
    # The login's write-ahead log is already in the copy; a stale one must not be replayed over it.
    for suffix in ("-wal", "-shm", "-journal"):
        try:
            os.unlink(path + suffix)
        except FileNotFoundError:
            pass
    return len(rows)


# ---- sync-from-stdin (root, after the task) ------------------------------

def parse_oauth(value):
    if not isinstance(value, str) or len(value.encode("utf-8")) > MAX_VALUE_BYTES:
        return None
    try:
        entry = json.loads(value)
    except (ValueError, RecursionError):
        return None
    return entry if isinstance(entry, dict) and entry.get("type") == "oauth" else None


def load_refresh_policy():
    """The shared refresh check (oauth_refresh_policy.py), loaded by path from
    this script's root-owned directory: never through sys.path, no bytecode."""
    sys.dont_write_bytecode = True
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "oauth_refresh_policy.py")
    spec = importlib.util.spec_from_file_location("propr_oauth_refresh_policy", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


MISSING = object()


def refresh_update(seeded, refreshed, integration_id="?"):
    """The OAuth token fields a run changed in one entry, or None when nothing
    changed or the change is no genuine refresh (then with one warning)."""
    fields = dict(OAUTH_REFRESH_FIELDS)
    fields.update({name: check for name, check in FORMAT_REFRESH_FIELDS.items() if name in seeded})
    # A format field the refresh did not return is no change: the host keeps its own.
    changed = any(refreshed.get(name, MISSING) != seeded.get(name, MISSING) for name in OAUTH_REFRESH_FIELDS) or any(
        name in refreshed and refreshed[name] != seeded.get(name) for name in fields if name not in OAUTH_REFRESH_FIELDS
    )
    if not changed:
        return None
    policy = load_refresh_policy()
    reason = policy.refusal("opencode", seeded, refreshed)
    if reason is None:
        for name, check in fields.items():
            if name in refreshed and not check(refreshed[name]):
                reason = f"{name} has the wrong type"
                break
    if reason is not None:
        policy.warn_refused("OpenCode", integration_id, reason)
        return None
    return {name: refreshed[name] for name in fields if name in refreshed and refreshed[name] != seeded.get(name)}


def runtime_rows(runtime):
    """The exported rows; refuses a record that is no successful export, so a failed export is never taken for "no refreshes"."""
    rows = runtime.get("rows")
    if not isinstance(rows, list) or not all(isinstance(row, list) and len(row) == 4 for row in rows):
        raise WriteBackRefused("invalid exported credential rows")
    # Task-written values: a row whose ID or integration is not text is no refresh.
    return [row for row in rows if isinstance(row[0], str) and isinstance(row[1], str)]


def sync_database(base, exported):
    """Write refreshes into the host credential table; returns the integrations written."""
    seeded = {row[0]: row for row in base.get("rows") or [] if isinstance(row, list) and len(row) == len(COLUMNS)}
    changes = []
    for row_id, _integration, value, time_updated in exported:
        original = seeded.get(row_id)
        if original is None or value == original[3]:
            continue
        seeded_entry, refreshed = parse_oauth(original[3]), parse_oauth(value)
        if seeded_entry is None or refreshed is None:
            continue
        update = refresh_update(seeded_entry, refreshed, original[1])
        if update:
            stamp = time_updated if isinstance(time_updated, int) and not isinstance(time_updated, bool) else original[8]
            changes.append((row_id, original, update, stamp))
    if not changes:
        return []
    source = connect_host_database("rw")
    if source is None:
        return []
    written = []
    try:
        if not is_opencode2_store(source):
            return []
        # One immediate transaction: SQLite's own lock serializes this with a
        # host OpenCode writing the same database.
        source.isolation_level = None
        source.execute("BEGIN IMMEDIATE")
        try:
            for row_id, original, update, stamp in changes:
                current = source.execute("SELECT value FROM credential WHERE id=?", (row_id,)).fetchone()
                # Compare-and-swap: a host login, logout or its own refresh
                # since the baseline leaves the value different, and the host wins.
                if current is None or current[0] != original[3]:
                    continue
                merged = json.dumps({**json.loads(current[0]), **update}, ensure_ascii=False, separators=(",", ":"))
                if len(merged.encode("utf-8")) > MAX_VALUE_BYTES:
                    warn(f"not writing the refreshed OpenCode credential for {original[1]} back: it would exceed {MAX_VALUE_BYTES} bytes")
                    continue
                source.execute("UPDATE credential SET value=?, time_updated=? WHERE id=? AND value=?", (merged, stamp, row_id, original[3]))
                written.append(original[1])
            source.execute("COMMIT")
        except BaseException:
            source.execute("ROLLBACK")
            raise
    finally:
        source.close()
    return written


def lock_pinned_directory():
    deadline = time.monotonic() + LOCK_WAIT_SECONDS
    while True:
        try:
            fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise WriteBackRefused(f"the host OpenCode data directory stayed locked for {LOCK_WAIT_SECONDS}s") from None
            time.sleep(0.05)


def write_host_auth_json(content, original):
    """Atomically replace the pinned auth.json, keeping its owner, group and mode."""
    temporary = f"{HOST_AUTH_JSON}.propr-tmp-{os.getpid()}"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=9)
    created = True
    try:
        try:
            view = memoryview(content.encode("utf-8"))
            while view:
                view = view[os.write(fd, view):]
            created_metadata = os.fstat(fd)
            if (created_metadata.st_uid, created_metadata.st_gid) != (original.st_uid, original.st_gid):
                os.fchown(fd, original.st_uid, original.st_gid)
            os.fchmod(fd, stat.S_IMODE(original.st_mode) & 0o777)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, HOST_AUTH_JSON, src_dir_fd=9, dst_dir_fd=9)
        created = False
        os.fsync(9)
    finally:
        if created:
            try:
                os.unlink(temporary, dir_fd=9)
            except FileNotFoundError:
                pass


def imported_identities(imported):
    """Row ID -> integration of the rows OpenCode imported before the task."""
    rows = imported.get("imported") if isinstance(imported, dict) else None
    if not isinstance(rows, list):
        return {}
    return {row[0]: row[1] for row in rows if isinstance(row, list) and len(row) == 2 and isinstance(row[0], str) and isinstance(row[1], str)}


def sync_auth_json(base, imported, exported):
    """Write refreshes back to a 1.x host's auth.json; returns the integrations written."""
    seeded = base.get("auth")
    if not isinstance(seeded, dict):
        return []
    identities = imported_identities(imported)
    updates = {}
    ambiguous = set()
    for row_id, integration_id, value, _time_updated in exported:
        # Only a row imported from the host entry, still for its integration.
        if identities.get(row_id) != integration_id:
            continue
        seeded_entry, refreshed = seeded.get(integration_id), parse_oauth(value)
        if not isinstance(seeded_entry, dict) or seeded_entry.get("type") != "oauth" or refreshed is None:
            continue
        update = refresh_update(seeded_entry, refreshed, integration_id)
        if not update:
            continue
        if integration_id in updates and updates[integration_id] != update:
            ambiguous.add(integration_id)
        updates[integration_id] = update
    for integration_id in ambiguous:
        del updates[integration_id]
    if not updates:
        return []
    if host_entry_kind(HOST_AUTH_JSON) != "file":
        return []
    lock_pinned_directory()
    current, metadata = read_host_auth_json()
    if not isinstance(current, dict):
        return []
    # Per entry: a host login or logout during the run wins.
    written = [integration_id for integration_id in updates if current.get(integration_id) == seeded[integration_id]]
    if not written:
        return []
    for integration_id in written:
        current[integration_id] = {**current[integration_id], **updates[integration_id]}
    content = json.dumps(current, indent=2)
    if len(content.encode("utf-8")) > MAX_AUTH_BYTES:
        warn(f"not writing refreshed OpenCode credentials back: auth.json would exceed {MAX_AUTH_BYTES} bytes")
        return []
    write_host_auth_json(content, metadata)
    return written


def sync_from_stdin(stream):
    base = read_record(stream)
    imported = read_record(stream)
    runtime = read_record(stream)
    # The entrypoint only syncs after a successful baseline and seed, so a
    # missing record means a step failed: refuse (nonzero, with a warning)
    # rather than report a sync that wrote nothing.
    if base is None or imported is None or runtime is None:
        raise WriteBackRefused("missing baseline, imported or exported credential record")
    exported = runtime_rows(runtime)
    if base.get("store") == STORE_DATABASE:
        return sync_database(base, exported)
    if base.get("store") == STORE_AUTH_JSON:
        return sync_auth_json(base, imported, exported)
    raise WriteBackRefused("unknown host credential store")


def main(argv):
    try:
        if argv[:1] == ["baseline"] and len(argv) <= 2:
            print(record(baseline(*argv[1:])))
            return 0
        if len(argv) == 2 and argv[0] == "seed":
            print(record(seed(argv[1], read_record(sys.stdin.buffer))))
            return 0
        if len(argv) == 2 and argv[0] == "discard":
            discard(argv[1])
            return 0
        if len(argv) == 2 and argv[0] == "export":
            print(record(export(argv[1])))
            return 0
        if len(argv) == 2 and argv[0] == "compact":
            kept = compact(argv[1])
            if kept is not None:
                print(f"Kept {kept} OpenCode credential(s) in a compact credential store", file=sys.stderr)
            return 0
        if argv == ["sync-from-stdin"]:
            written = sync_from_stdin(sys.stdin.buffer)
            if written:
                print(f"Wrote refreshed OpenCode OAuth credentials back for: {', '.join(sorted(set(written)))}", file=sys.stderr)
            return 0
    except WriteBackRefused as error:
        warn(f"OpenCode credential transfer refused: {error}")
        return 3
    except (OSError, sqlite3.Error) as error:
        warn(f"OpenCode credential transfer failed: {error}")
        return 2
    print(__doc__[:__doc__.index("\n\n")], file=sys.stderr)
    print("Usage: opencode-credentials.py baseline [IMPORTED_DIR] | seed RUNTIME_DB | discard RUNTIME_DB | export RUNTIME_DB | compact LOGIN_DB | sync-from-stdin", file=sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

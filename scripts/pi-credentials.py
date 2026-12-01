"""Seed and sync Pi credentials between the host auth.json and a disposable copy.

The Pi entrypoint copies the host auth.json into a disposable agent dir before
the run. `seed` records what was copied. `sync`, after the run, writes OAuth
refreshes Pi made in the disposable copy back to the host file, per provider
entry and only while the host entry still equals what was seeded, so a host
login or logout during the run wins. Only the refresh fields of an existing
OAuth entry are written back (REFRESH_FIELDS), merged into the current host
entry: any other change the task made to auth.json stays in the disposable
copy. API-key entries are never rewritten, and nothing is written when no
refresh field changed. A changed entry is written only when it looks like a
genuine OAuth refresh (the shared oauth_refresh_policy.py); otherwise the host
entry is kept and one warning names the provider and the failed rule. When the disposable copy cannot be read back after the
run (oversized, not a JSON object, not a regular file) while the seed held
OAuth logins, the host file is kept and the possibly lost refresh is reported.

Files are data only: every read is size-limited, opens with O_NOFOLLOW and
accepts nothing but a JSON object. The write-back target must be a regular
file (never a symlink); it is replaced through a temporary file in the same
directory carrying the original owner, group and mode.

`import` copies one allowlisted file from the pinned host Pi dir (fd 9) into
the disposable agent dir: the source name is a plain file name opened with
O_NOFOLLOW under the pinned directory, must be a regular file of bounded size,
and the copy is created new (O_EXCL, O_NOFOLLOW) and owner-only. auth.json is
imported only when it is a JSON object within MAX_AUTH_BYTES, the bound `seed`
and `sync` read it with, so Pi never runs on a credential whose refresh could
not be written back.

Usage:
    pi-credentials.py import <file name> <runtime destination>
    pi-credentials.py seed <runtime auth.json> <snapshot>
    pi-credentials.py sync <host auth.json> <runtime auth.json> <snapshot>
    pi-credentials.py sync-from-stdin <host auth.json> <pinned target filename>
"""

import errno
import importlib.util
import json
import math
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

# Pi serializes auth.json writes with proper-lockfile: a `<auth.json>.lock`
# directory whose mtime it refreshes while held, and which it treats as stale
# after 30 seconds. Take the same lock so a host Pi refresh never interleaves
# with the write-back.
LOCK_STALE_SECONDS = 30
LOCK_WAIT_SECONDS = 30
LOCK_RETRY_SECONDS = 0.1
# auth.json holds a handful of provider entries; anything larger is not one.
MAX_AUTH_BYTES = 1024 * 1024


# Imported settings and context files (AGENTS.md, SYSTEM.md, ...).
MAX_IMPORT_BYTES = 8 * 1024 * 1024
PINNED_SOURCE_DIR = "/proc/self/fd/9"
IMPORTABLE_FILES = {"auth.json", "settings.json", "models.json", "AGENTS.md", "SYSTEM.md", "APPEND_SYSTEM.md"}
IMPORT_OK, IMPORT_MISSING, IMPORT_REFUSED = 0, 2, 3


# A stdin record is one line of ASCII-escaped JSON: up to 6 bytes per byte.
MAX_RECORD_BYTES = MAX_AUTH_BYTES * 6


def parse_auth(raw, limit=MAX_AUTH_BYTES):
    """A JSON object from at most `limit` bytes of UTF-8, else None."""
    if len(raw) > limit:
        return None
    try:
        # Pi strips a UTF-8 BOM before parsing; do the same.
        value = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


# Why a present auth.json yields no data. A missing file is not a refusal.
REFUSED_OVERSIZED, REFUSED_INVALID, REFUSED_NOT_REGULAR, REFUSED_UNREADABLE = "oversized", "invalid", "not_regular", "unreadable"
REFUSAL_REASONS = {
    REFUSED_OVERSIZED: f"it is larger than {MAX_AUTH_BYTES} bytes",
    REFUSED_INVALID: "it is not a JSON object",
    REFUSED_NOT_REGULAR: "it is not a regular file (or is a symlink)",
    REFUSED_UNREADABLE: "it could not be read",
}
# The stderr line a refused auth.json import ends with, so a credential check
# can tell a damaged store from a missing one (packages/shared agentLogin.ts).
AUTH_STORE_REFUSED_MARKER = "PROPR_PI_AUTH_STORE_REFUSED="


def read_auth_file(path):
    """(auth, metadata, refusal): a JSON object read without following a final
    symlink, or None with a REFUSED_* code (None when the file is missing)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return None, None, None
    except OSError as error:
        # A symlink (ELOOP) or otherwise unopenable.
        return None, None, REFUSED_NOT_REGULAR if error.errno == errno.ELOOP else REFUSED_UNREADABLE
    try:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode):
            return None, None, REFUSED_NOT_REGULAR
        chunks, remaining = [], MAX_AUTH_BYTES + 1
        while remaining > 0:
            chunk = os.read(fd, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
    except OSError:
        return None, None, REFUSED_UNREADABLE
    finally:
        os.close(fd)
    raw = b"".join(chunks)
    if len(raw) > MAX_AUTH_BYTES:
        return None, None, REFUSED_OVERSIZED
    auth = parse_auth(raw)
    return (auth, metadata, None) if auth is not None else (None, None, REFUSED_INVALID)


def read_json_with_metadata(path):
    """Read a regular file as JSON data, never following a final symlink."""
    auth, metadata, _ = read_auth_file(path)
    return auth, metadata


def read_json(path):
    return read_json_with_metadata(path)[0]


def is_oauth(entry):
    return isinstance(entry, dict) and entry.get("type") == "oauth"


def is_string(value):
    return isinstance(value, str)


def is_finite_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def is_string_list(value):
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


# What a Pi 1.6.1 OAuth refresh rewrites (pi-ai auth/oauth/*: each provider's
# refresh returns a new credential that Pi stores in place of the old one).
# Every OAuth format carries the token fields; Pi itself rejects an auth.json
# entry without them, typed like this.
TOKEN_FIELDS = {"access": is_string, "refresh": is_string, "expires": is_finite_number}
# Fields some formats also re-derive on every refresh: accountId (OpenAI
# Codex, read from the new access token), scopes (ChatGPT sign-in, the scopes
# granted) and scope (Radius). One is a refresh field only for an entry whose
# seeded host format already has it, so a task cannot add it to another one.
FORMAT_REFRESH_FIELDS = {"accountId": is_string, "scopes": is_string_list, "scope": is_string}


def refresh_fields(seeded_entry):
    """The refresh fields of the seeded entry's OAuth format, with their type checks."""
    fields = dict(TOKEN_FIELDS)
    fields.update({name: check for name, check in FORMAT_REFRESH_FIELDS.items() if name in seeded_entry})
    return fields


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


def refresh_update(seeded_entry, runtime_entry, provider="?", policy=None):
    """The refresh fields Pi changed in one entry, or None when nothing changed
    or the change is no genuine refresh (then with one warning)."""
    fields = refresh_fields(seeded_entry)
    # A format field the refresh did not return is no change: the host keeps its own.
    changed = any(runtime_entry.get(name, MISSING) != seeded_entry.get(name, MISSING) for name in TOKEN_FIELDS) or any(
        name in runtime_entry and runtime_entry[name] != seeded_entry.get(name) for name in fields if name not in TOKEN_FIELDS
    )
    if not changed:
        return None
    policy = policy or load_refresh_policy()
    reason = policy.refusal("pi", seeded_entry, runtime_entry)
    if reason is None:
        for name, check in fields.items():
            if name in runtime_entry and not check(runtime_entry[name]):
                reason = f"{name} has the wrong type"
                break
    if reason is not None:
        policy.warn_refused("Pi", provider, reason)
        return None
    return {name: runtime_entry[name] for name in fields if name in runtime_entry and runtime_entry[name] != seeded_entry.get(name)}


def write_private(path, content, original=None):
    """Atomically replace a file via an owner-only temporary file."""
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix=f"{path.name}.propr-tmp-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            if original is not None:
                created = os.fstat(fd)
                if (created.st_uid, created.st_gid) != (original.st_uid, original.st_gid):
                    os.fchown(fd, original.st_uid, original.st_gid)
            os.fchmod(fd, stat.S_IMODE(original.st_mode) if original is not None else 0o600)
            os.fsync(fd)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def lock_wait_seconds():
    """The lock wait bound. The root entrypoint runs this helper with an empty
    environment, so only unprivileged test runs can shorten it."""
    try:
        value = float(os.environ.get("PROPR_PI_LOCK_WAIT_SECONDS", ""))
    except ValueError:
        return LOCK_WAIT_SECONDS
    return value if 0 < value <= LOCK_WAIT_SECONDS else LOCK_WAIT_SECONDS


class LockTimeout(Exception):
    pass


class AuthLock:
    """proper-lockfile compatible lock on a Pi auth.json."""

    def __init__(self, auth_path):
        # The caller supplies the resolved target. Keep a pinned parent intact.
        self.path = auth_path.with_name(auth_path.name + ".lock")

    def __enter__(self):
        # Every unsuccessful attempt, including a stale lock that cannot be
        # removed (a nonempty or non-directory `.lock`, a dangling link),
        # passes the deadline check: the wait is bounded whatever the lock is.
        wait = lock_wait_seconds()
        deadline = time.monotonic() + wait
        while True:
            try:
                os.mkdir(self.path, 0o700)
                return self
            except FileExistsError:
                pass
            if self._remove_if_stale():
                # Retry at once, but never past the deadline.
                if time.monotonic() < deadline:
                    continue
            if time.monotonic() >= deadline:
                raise LockTimeout(f"{self.path} is held by another process or could not be removed after {wait:g}s")
            time.sleep(LOCK_RETRY_SECONDS)

    def _remove_if_stale(self):
        """True when a stale lock was removed; an unremovable one is left intact."""
        try:
            stale = time.time() - os.lstat(self.path).st_mtime > LOCK_STALE_SECONDS
        except OSError:
            # Gone since mkdir (retry), or not inspectable: wait like contention.
            return False
        if not stale:
            return False
        try:
            os.rmdir(self.path)
        except OSError:
            return False
        return True

    def __exit__(self, *exc):
        try:
            os.rmdir(self.path)
        except FileNotFoundError:
            pass


def serialize(auth):
    # The layout Pi itself writes: JSON.stringify(data, null, 2).
    return json.dumps(auth, indent=2, ensure_ascii=False)


def serialize_importable(auth):
    """The merged store as the next run can import it, else None.

    Pi's own layout when it fits MAX_AUTH_BYTES, compact JSON when only that
    fits (the indentation alone can push a near-limit store over), and None
    when neither does.
    """
    for content in (serialize(auth), json.dumps(auth, ensure_ascii=False, separators=(",", ":"))):
        if len(content.encode("utf-8")) <= MAX_AUTH_BYTES:
            return content
    return None


def seed(runtime_auth, snapshot):
    """Record the auth.json copied into the runtime before Pi touches it.

    A present file that cannot be read (oversized, not a JSON object, not a
    regular file) is recorded as its REFUSED_* code, a JSON string, so the
    post-run sync can tell it from a missing file or an unchanged store.
    """
    auth, _, refusal = read_auth_file(runtime_auth)
    content = json.dumps(auth if refusal is None else refusal, ensure_ascii=True, separators=(",", ":"))
    if snapshot == "-":
        print(content)
        return
    snapshot = Path(snapshot)
    snapshot.unlink(missing_ok=True)
    write_private(snapshot, content)


def parse_runtime_record(raw, limit=MAX_RECORD_BYTES):
    """(runtime auth, refusal) from one `seed -` record."""
    try:
        value = json.loads(raw.decode("utf-8")) if len(raw) <= limit else None
    except (UnicodeDecodeError, ValueError, RecursionError):
        value = None
    if isinstance(value, str):
        return None, value if value in REFUSAL_REASONS else REFUSED_INVALID
    return (value, None) if isinstance(value, dict) else (None, None)


def warn_unreadable_runtime(seeded, refusal):
    """Warn when the run's auth.json could not be read back while it held OAuth
    logins: a refresh Pi made may be lost, and the host keeps its previous login."""
    providers = sorted(provider for provider, entry in seeded.items() if is_oauth(entry)) if isinstance(seeded, dict) else []
    if not providers:
        return False
    print(
        f"Warning: could not write refreshed Pi OAuth credentials back for {', '.join(providers)}: "
        f"after the run the disposable auth.json could not be read ({REFUSAL_REASONS[refusal]}). "
        f"The host auth.json keeps its previous login, whose refresh token Pi may already have spent. "
        f"If a provider then fails to authenticate, sign in to it again, and remove unused provider entries so "
        f"auth.json stays well under {MAX_AUTH_BYTES} bytes.",
        file=sys.stderr,
    )
    return True


def refreshed_entries(seeded, runtime):
    """Per provider, the refresh fields Pi changed in a seeded OAuth entry.

    Only these fields are ever written back. Every other change to the runtime
    copy (other fields of the entry, new or removed entries, API keys) stays
    disposable, and an entry whose change does not look like a genuine OAuth
    refresh (oauth_refresh_policy.py: new access token, later expiry, refresh
    token kept or rotated, seeded formats) is not written at all.
    """
    if not isinstance(seeded, dict) or not isinstance(runtime, dict):
        return {}
    changes = {}
    policy = None
    for provider, entry in sorted(runtime.items()):
        if not (is_oauth(entry) and is_oauth(seeded.get(provider))):
            continue
        policy = policy or load_refresh_policy()
        update = refresh_update(seeded[provider], entry, provider, policy)
        if update:
            changes[provider] = update
    return changes


class WriteBackRefused(Exception):
    pass


def sync(host_auth, runtime_auth, snapshot):
    """Write OAuth refreshes back to the host; returns the providers written."""
    seeded = read_json(snapshot)
    runtime, _, refusal = read_auth_file(runtime_auth)
    if refusal is not None and warn_unreadable_runtime(seeded, refusal):
        raise WriteBackRefused(refusal)
    return write_refreshes(Path(host_auth), seeded, runtime)


def is_regular_file(path):
    """True for a regular file that is not a symlink."""
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        return False


def write_refreshes(host_auth, seeded, runtime, source=None):
    changes = refreshed_entries(seeded, runtime)
    # Refuse a symlinked (or otherwise non-regular) target outright.
    if not changes or not is_regular_file(host_auth):
        return []
    with AuthLock(host_auth):
        # The source may have been replaced while Pi ran or while we waited.
        if source is not None and (not is_regular_file(source) or Path(os.path.realpath(source)) != host_auth.parent.resolve() / host_auth.name):
            return []
        current, metadata = read_json_with_metadata(host_auth)
        if not isinstance(current, dict):
            return []
        # Compare-and-swap per entry: a host login, logout or its own refresh
        # since the seed leaves the host entry different, and the host wins.
        written = [provider for provider, entry in changes.items() if current.get(provider) == seeded[provider]]
        if not written:
            return []
        for provider in written:
            # Merge only the refresh fields into what the host has now.
            current[provider] = {**current[provider], **changes[provider]}
        content = serialize_importable(current)
        if content is None:
            # A store the next import refuses would lose every stored login, so
            # the host file keeps its previous (still importable) contents.
            print(
                f"Warning: not writing refreshed Pi OAuth credentials back for {', '.join(sorted(written))}: "
                f"the updated auth.json would exceed {MAX_AUTH_BYTES} bytes, which the next run could not import. "
                f"The host auth.json keeps its previous login; remove unused provider entries from it, then sign in again.",
                file=sys.stderr,
            )
            return []
        write_private(host_auth, content, metadata)
    return written


def refuse_auth_import(name, refusal):
    """Mark a refused auth.json import on stderr; returns IMPORT_REFUSED."""
    if name == "auth.json":
        print(f"{AUTH_STORE_REFUSED_MARKER}{refusal}", file=sys.stderr)
    return IMPORT_REFUSED


def import_file(name, destination):
    """Copy an allowlisted regular file from the pinned source dir; returns an IMPORT_* code."""
    if name not in IMPORTABLE_FILES:
        print(f"Warning: refusing to import Pi {name!r}: not an importable file", file=sys.stderr)
        return IMPORT_REFUSED
    try:
        fd = os.open(os.path.join(PINNED_SOURCE_DIR, name), os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NOCTTY)
    except FileNotFoundError:
        return IMPORT_MISSING
    except OSError as error:
        reason = "it is a symlink; replace it with the file itself" if error.errno == errno.ELOOP else error.strerror
        print(f"Warning: not importing Pi {name}: {reason}", file=sys.stderr)
        return refuse_auth_import(name, REFUSED_NOT_REGULAR if error.errno == errno.ELOOP else REFUSED_UNREADABLE)
    try:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode):
            print(f"Warning: not importing Pi {name}: not a regular file", file=sys.stderr)
            return refuse_auth_import(name, REFUSED_NOT_REGULAR)
        limit = MAX_AUTH_BYTES if name == "auth.json" else MAX_IMPORT_BYTES
        chunks, remaining = [], limit + 1
        while remaining > 0:
            chunk = os.read(fd, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
    finally:
        os.close(fd)
    content = b"".join(chunks)
    if name == "auth.json" and (len(content) > limit or parse_auth(content) is None):
        # Without a baseline the run's OAuth refreshes could never be written
        # back, and a rotated refresh token would leave the host login spent.
        refusal = REFUSED_OVERSIZED if len(content) > limit else REFUSED_INVALID
        print(
            f"Warning: not importing Pi auth.json: {REFUSAL_REASONS[refusal]}, so refreshed logins could not be saved back to it. "
            f"Pi runs without its stored logins (provider API key environment variables still apply). "
            f"Remove unused provider entries from the host auth.json or sign in again so it is valid JSON under {MAX_AUTH_BYTES} bytes.",
            file=sys.stderr,
        )
        return refuse_auth_import(name, refusal)
    if len(content) > limit:
        print(f"Warning: not importing Pi {name}: larger than {limit} bytes", file=sys.stderr)
        return IMPORT_REFUSED
    out = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        view = memoryview(content)
        while view:
            view = view[os.write(out, view):]
    finally:
        os.close(out)
    return IMPORT_OK


def main(argv):
    if len(argv) == 3 and argv[0] == "import":
        return import_file(argv[1], argv[2])
    if len(argv) == 3 and argv[0] == "seed":
        seed(argv[1], argv[2])
        return 0
    if argv and (argv[0], len(argv)) in {("sync", 4), ("sync-from-stdin", 3)}:
        try:
            if argv[0] == "sync":
                written = sync(argv[1], argv[2], argv[3])
            else:
                # The two JSON records are the trusted pre-run baseline and
                # the disposable auth read by the unprivileged runtime user.
                # Both are size-limited and must be JSON objects; anything
                # else is treated as "nothing to write back".
                # A refused post-run read is not "nothing changed": the host
                # file is kept and the lost refresh is reported.
                seeded = parse_auth(sys.stdin.buffer.readline(MAX_RECORD_BYTES + 2).rstrip(b"\n"), MAX_RECORD_BYTES)
                runtime, refusal = parse_runtime_record(sys.stdin.buffer.readline(MAX_RECORD_BYTES + 2).rstrip(b"\n"))
                if refusal is not None and warn_unreadable_runtime(seeded, refusal):
                    raise WriteBackRefused(refusal)
                host_auth = Path("/proc/self/fd/9") / Path(argv[2]).name
                written = write_refreshes(host_auth, seeded, runtime, source=argv[1])
        except LockTimeout as error:
            print(f"Warning: skipping the Pi credential write-back, the host auth.json keeps its previous login: {error}", file=sys.stderr)
            return 3
        except WriteBackRefused:
            return 3
        if written:
            print(f"Wrote refreshed Pi OAuth credentials back for: {', '.join(sorted(written))}", file=sys.stderr)
        return 0
    print(__doc__[__doc__.index("Usage:"):].rstrip(), file=sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

"""Copy one file the agent task wrote to a host mount, treating it as data only.

Agent entrypoints start as root, run the task as node, and afterwards copy a
few files the task could write (refreshed OAuth tokens, the transcript) back
to mounts the host reads. Neither half trusts the paths it is given:

  read ROOT RELPATH MAX_BYTES         run as node; prints one framed file
  read-match ROOT SUFFIX MAX_BYTES    the same for the first file under ROOT
                                      whose path ends in /SUFFIX
  digest ROOT RELPATH MAX_BYTES       run with the entrypoint's privileges
                                      before the task; prints the SHA-256 of
                                      a host file
  snapshot ROOT RELPATH MAX_BYTES DEST_ROOT
                                      run with the entrypoint's privileges
                                      before the task; reads the host file
                                      ROOT/RELPATH once, installs exactly
                                      those bytes at DEST_ROOT/RELPATH (the
                                      task's copy) and prints their SHA-256,
                                      the write-back baseline
  write ROOT RELPATH MAX_BYTES MODE [--parents] [--force-mode] [--if-unchanged=DIGEST [--oauth-refresh=FORMAT]]
                                      run with the entrypoint's privileges;
                                      reads one frame from stdin and replaces
                                      ROOT/RELPATH with it atomically

Every path is opened one component at a time from / with O_NOFOLLOW, so a
symlink anywhere in it is refused rather than followed. The source must be a
regular file with a single link and at most MAX_BYTES. The frame carries the
size the reader saw, and the writer commits only once it has received exactly
that many bytes followed by end of input, so a reader that fails part-way
never replaces the destination. A destination that already exists keeps its
owner and mode (without set-id bits) unless --force-mode is given; a new one,
or one that replaces a symlink (never written through), gets MODE and the
owner of its directory.

--if-unchanged=DIGEST (a `snapshot` or `digest` result, or "absent" for no file) makes the
write a compare-and-swap for credential files: under an exclusive lock on the
destination directory, the destination is replaced only while it still has
that digest, so a login or refresh made on the host during the run wins
(status 4). An incoming file equal to the baseline is not written at all.

--oauth-refresh=FORMAT (with --if-unchanged; FORMAT "antigravity") treats the
file as a JSON OAuth token: it is written only when the change looks like a
genuine refresh of the host token (oauth_refresh_policy.py, next to this
script), and then only its token fields are merged into the host token, which
keeps every other field. Otherwise the host file is kept, one warning names
the failed rule, and the status is 5.

Exit status: 0 copied (or nothing changed), 3 nothing to copy (the source does
not exist), 4 kept the destination because it changed since the baseline, 5
kept the destination because the change is no genuine OAuth refresh, 2
refused or failed.
"""

import errno
import fcntl
import hashlib
import importlib.util
import json
import os
import stat
import sys
import time

ABSENT = 3
REFUSED = 2
HOST_CHANGED = 4
NOT_A_REFRESH = 5
# The agent each --oauth-refresh format belongs to, for its warning.
OAUTH_REFRESH_AGENTS = {"antigravity": "Antigravity"}
ABSENT_DIGEST = "absent"
# Bounded so a stopped container still exits before Docker's stop timeout.
LOCK_WAIT_SECONDS = 3
FRAME_MAGIC = b"propr-task-file-v1 "
CHUNK = 1 << 16
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


class Refused(Exception):
    pass


class Absent(Exception):
    pass


class HostChanged(Exception):
    pass


class NotARefresh(Exception):
    pass


def load_refresh_policy():
    """The shared refresh check (oauth_refresh_policy.py), loaded by path from
    this script's root-owned directory: never through sys.path, no bytecode."""
    sys.dont_write_bytecode = True
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "oauth_refresh_policy.py")
    spec = importlib.util.spec_from_file_location("propr_oauth_refresh_policy", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_token(data):
    try:
        value = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def refreshed_token(store_format, seeded, incoming, max_bytes):
    """The host token with the incoming token fields merged in, or NotARefresh."""
    policy = load_refresh_policy()
    agent = OAUTH_REFRESH_AGENTS[store_format]
    seeded_token, incoming_token = parse_token(seeded), parse_token(incoming)
    if seeded_token is None or incoming_token is None:
        reason = f"the {'host' if seeded_token is None else 'refreshed'} token is not a JSON object"
    else:
        reason = policy.refusal(store_format, seeded_token, incoming_token)
    if reason is not None:
        policy.warn_refused(agent, "Google", reason)
        raise NotARefresh(reason)
    merged = dict(seeded_token)
    for name in policy.FORMATS[store_format][:3]:
        merged[name] = incoming_token[name]
    content = json.dumps(merged, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(content) > max_bytes:
        raise Refused(f"the refreshed token would exceed {max_bytes} bytes")
    return content


def components(path, absolute):
    if absolute and not path.startswith("/"):
        raise Refused(f"{path!r} is not an absolute path")
    if not absolute and (not path or path.startswith("/")):
        raise Refused(f"{path!r} is not a relative path")
    parts = [part for part in path.split("/") if part]
    if any(part in (".", "..") for part in parts):
        raise Refused(f"{path!r} contains . or ..")
    return parts


def open_child_directory(parent_fd, name, create):
    try:
        return os.open(name, DIRECTORY_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        if not create:
            raise Absent(name) from None
    except OSError as error:
        if error.errno in (errno.ENOTDIR, errno.ELOOP):
            raise Refused(f"{name!r} is a symbolic link or not a directory") from None
        raise
    os.mkdir(name, 0o700, dir_fd=parent_fd)
    fd = os.open(name, DIRECTORY_FLAGS, dir_fd=parent_fd)
    if os.geteuid() == 0:
        parent = os.fstat(parent_fd)
        os.fchown(fd, parent.st_uid, parent.st_gid)
    return fd


def open_directory(parts, create=False):
    """Open /parts[0]/parts[1]/... refusing symlinks; the caller closes the fd."""
    fd = os.open("/", DIRECTORY_FLAGS)
    try:
        for part in parts:
            child = open_child_directory(fd, part, create)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_source(dir_fd, name, max_bytes, require_single_link=True):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd)
    except FileNotFoundError:
        raise Absent(name) from None
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise Refused(f"{name!r} is a symbolic link") from None
        raise
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        os.close(fd)
        raise Refused(f"{name!r} is not a regular file")
    if require_single_link and info.st_nlink != 1:
        os.close(fd)
        raise Refused(f"{name!r} has {info.st_nlink} hard links")
    if info.st_size > max_bytes:
        os.close(fd)
        raise Refused(f"{name!r} is larger than {max_bytes} bytes")
    return fd, info.st_size


def emit(fd, size):
    out = sys.stdout.buffer
    out.write(FRAME_MAGIC + str(size).encode() + b"\n")
    remaining = size
    while remaining:
        chunk = os.read(fd, min(CHUNK, remaining))
        if not chunk:
            raise Refused("the file shrank while it was read")
        out.write(chunk)
        remaining -= len(chunk)
    if os.read(fd, 1):
        # Poison the frame so the writer refuses it instead of committing a prefix.
        out.write(b"!")
        raise Refused("the file grew while it was read")
    out.flush()


def read(root, relpath, max_bytes):
    parts = components(relpath, absolute=False)
    dir_fd = open_directory(components(root, absolute=True) + parts[:-1])
    try:
        fd, size = open_source(dir_fd, parts[-1], max_bytes)
    finally:
        os.close(dir_fd)
    try:
        emit(fd, size)
    finally:
        os.close(fd)


def read_match(root, suffix, max_bytes):
    """Frame the first regular file under root whose path ends in /suffix."""
    wanted = components(suffix, absolute=False)
    root_fd = open_directory(components(root, absolute=True))
    try:
        # fwalk never follows symlinks to directories; the file itself is
        # opened relative to its directory fd with O_NOFOLLOW.
        for dirpath, dirnames, filenames, dir_fd in os.fwalk(".", dir_fd=root_fd, follow_symlinks=False):
            dirnames.sort()
            if wanted[-1] not in filenames:
                continue
            path = [part for part in dirpath.split("/") if part not in ("", ".")]
            parents = wanted[:-1]
            if len(path) < len(parents) or path[len(path) - len(parents):] != parents:
                continue
            fd, size = open_source(dir_fd, wanted[-1], max_bytes)
            try:
                emit(fd, size)
            finally:
                os.close(fd)
            return
    finally:
        os.close(root_fd)
    raise Absent(suffix)


def file_digest(fd):
    digest = hashlib.sha256()
    while True:
        chunk = os.read(fd, CHUNK)
        if not chunk:
            return digest.hexdigest()
        digest.update(chunk)


def digest(root, relpath, max_bytes):
    """Print the SHA-256 of ROOT/RELPATH, or "absent" when it does not exist."""
    parts = components(relpath, absolute=False)
    try:
        dir_fd = open_directory(components(root, absolute=True) + parts[:-1])
    except Absent:
        print(ABSENT_DIGEST)
        return
    try:
        try:
            fd, _ = open_source(dir_fd, parts[-1], max_bytes, require_single_link=False)
        except Absent:
            print(ABSENT_DIGEST)
            return
    finally:
        os.close(dir_fd)
    try:
        print(file_digest(fd))
    finally:
        os.close(fd)


def read_all(fd, max_bytes):
    chunks, remaining = [], max_bytes + 1
    while remaining > 0:
        chunk = os.read(fd, min(CHUNK, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    data = b"".join(chunks)
    if len(data) > max_bytes:
        raise Refused(f"the file grew past {max_bytes} bytes while it was read")
    return data


def snapshot(root, relpath, max_bytes, dest_root):
    """Copy ROOT/RELPATH into DEST_ROOT/RELPATH and print the digest of the copied bytes.

    The host file is read once, so the baseline is the digest of exactly what
    the task is given: a host login between taking a baseline and copying can
    no longer leave the two apart. Prints "absent" (and copies nothing) when
    the host file does not exist. The destination directory must exist; the
    copy keeps the source's mode and times, like cp -p.
    """
    parts = components(relpath, absolute=False)
    try:
        dir_fd = open_directory(components(root, absolute=True) + parts[:-1])
    except Absent:
        print(ABSENT_DIGEST)
        return
    try:
        try:
            fd, _ = open_source(dir_fd, parts[-1], max_bytes, require_single_link=False)
        except Absent:
            print(ABSENT_DIGEST)
            return
    finally:
        os.close(dir_fd)
    try:
        info = os.fstat(fd)
        data = read_all(fd, max_bytes)
    finally:
        os.close(fd)
    try:
        dest_fd = open_directory(components(dest_root, absolute=True) + parts[:-1])
    except Absent as missing:
        raise Refused(f"destination directory {missing} does not exist") from None
    name = parts[-1]
    temporary = f"{name}.propr-tmp-{os.getpid()}"
    created = False
    try:
        out = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dest_fd)
        created = True
        try:
            write_all(out, data)
            os.fchmod(out, stat.S_IMODE(info.st_mode) & 0o777)
            os.utime(out, ns=(info.st_atime_ns, info.st_mtime_ns))
        finally:
            os.close(out)
        os.replace(temporary, name, src_dir_fd=dest_fd, dst_dir_fd=dest_fd)
        created = False
    finally:
        if created:
            try:
                os.unlink(temporary, dir_fd=dest_fd)
            except FileNotFoundError:
                pass
        os.close(dest_fd)
    print(hashlib.sha256(data).hexdigest())


def lock_directory(dir_fd):
    """Exclusive flock on the destination directory, bounded like the write-back."""
    deadline = time.monotonic() + LOCK_WAIT_SECONDS
    while True:
        try:
            fcntl.flock(dir_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise Refused(f"the destination directory stayed locked for {LOCK_WAIT_SECONDS}s") from None
            time.sleep(0.05)


def current_contents(dir_fd, name, max_bytes):
    """(digest, bytes) of the destination, never following a symlink; ("absent", None) when missing."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd)
    except FileNotFoundError:
        return ABSENT_DIGEST, None
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise Refused(f"destination {name!r} is a symbolic link") from None
        raise
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise Refused(f"destination {name!r} is not a regular file")
        digest, chunks, size = hashlib.sha256(), [], 0
        while True:
            chunk = os.read(fd, CHUNK)
            if not chunk:
                break
            digest.update(chunk)
            size += len(chunk)
            # Only a file within the bound can be the baseline; keep no more.
            if size <= max_bytes:
                chunks.append(chunk)
    finally:
        os.close(fd)
    return digest.hexdigest(), b"".join(chunks) if size <= max_bytes else None


def read_frame_header(stream, max_bytes):
    header = stream.readline(64)
    if not header:
        raise Absent("no file on stdin")
    if not header.startswith(FRAME_MAGIC) or not header.endswith(b"\n"):
        raise Refused("malformed input frame")
    digits = header[len(FRAME_MAGIC):-1]
    if not digits.isdigit():
        raise Refused("malformed input frame")
    size = int(digits)
    if size > max_bytes:
        raise Refused(f"input is larger than {max_bytes} bytes")
    return size


def copy_frame(stream, fd, size, keep=None):
    """Copy one frame body to fd; returns its SHA-256. Appends the chunks to `keep` when given."""
    digest = hashlib.sha256()
    remaining = size
    while remaining:
        chunk = stream.read(min(CHUNK, remaining))
        if not chunk:
            raise Refused("input ended early")
        write_all(fd, chunk)
        digest.update(chunk)
        if keep is not None:
            keep.append(chunk)
        remaining -= len(chunk)
    if stream.read(1):
        raise Refused("input has trailing data")
    return digest.hexdigest()


def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def write(root, relpath, max_bytes, mode, parents, force_mode, baseline=None, oauth_refresh=None):
    stream = sys.stdin.buffer
    size = read_frame_header(stream, max_bytes)
    parts = components(relpath, absolute=False)
    name = parts[-1]
    try:
        parent_fd = open_directory(components(root, absolute=True) + parts[:-1], create=parents)
    except Absent as missing:
        # Only a missing source means "nothing to copy"; this is a failed write.
        raise Refused(f"destination directory {missing} does not exist") from None
    temporary = f"{name}.propr-tmp-{os.getpid()}"
    created = False
    try:
        if baseline is not None:
            # Held until the directory fd closes, past the replace below.
            lock_directory(parent_fd)
        try:
            existing = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError:
            existing = None
        if existing is not None and stat.S_ISLNK(existing.st_mode):
            # The rename replaces the link itself; nothing is written through it.
            existing = None
        elif existing is not None and not stat.S_ISREG(existing.st_mode):
            raise Refused(f"destination {name!r} is not a regular file")
        owner = os.fstat(parent_fd) if existing is None else existing
        target_mode = mode if existing is None or force_mode else existing.st_mode & 0o777
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=parent_fd)
        created = True
        try:
            chunks = [] if oauth_refresh is not None else None
            incoming = copy_frame(stream, fd, size, chunks)
            if baseline is not None:
                if incoming == baseline:
                    # Nothing was refreshed: leave the host file as it is.
                    return
                current, seeded = current_contents(parent_fd, name, max_bytes)
                if current != baseline:
                    raise HostChanged(name)
                if oauth_refresh is not None:
                    # The host file still is the baseline: compare against it.
                    content = refreshed_token(oauth_refresh, seeded if seeded is not None else b"", b"".join(chunks), max_bytes)
                    os.ftruncate(fd, 0)
                    os.lseek(fd, 0, os.SEEK_SET)
                    write_all(fd, content)
            if os.geteuid() == 0:
                os.fchown(fd, owner.st_uid, owner.st_gid)
            os.fchmod(fd, target_mode)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
        created = False
        os.fsync(parent_fd)
    finally:
        if created:
            try:
                os.unlink(temporary, dir_fd=parent_fd)
            except FileNotFoundError:
                pass
        os.close(parent_fd)


def main(argv):
    try:
        action, root, path, max_bytes = argv[1:5]
        max_bytes = int(max_bytes)
        if action == "read" and len(argv) == 5:
            read(root, path, max_bytes)
        elif action == "read-match" and len(argv) == 5:
            read_match(root, path, max_bytes)
        elif action == "digest" and len(argv) == 5:
            digest(root, path, max_bytes)
        elif action == "snapshot" and len(argv) == 6:
            snapshot(root, path, max_bytes, argv[5])
        elif action == "write" and len(argv) >= 6:
            valued = ("--if-unchanged=", "--oauth-refresh=")
            flags = [flag for flag in argv[6:] if not flag.startswith(valued)]
            baselines = [flag.split("=", 1)[1] for flag in argv[6:] if flag.startswith("--if-unchanged=")]
            formats = [flag.split("=", 1)[1] for flag in argv[6:] if flag.startswith("--oauth-refresh=")]
            if not set(flags) <= {"--parents", "--force-mode"} or len(baselines) > 1 or len(formats) > 1:
                raise ValueError
            baseline = baselines[0] if baselines else None
            if baseline is not None and baseline != ABSENT_DIGEST and not (len(baseline) == 64 and all(c in "0123456789abcdef" for c in baseline)):
                raise ValueError
            oauth_refresh = formats[0] if formats else None
            if oauth_refresh is not None and (oauth_refresh not in OAUTH_REFRESH_AGENTS or baseline is None):
                raise ValueError
            write(root, path, max_bytes, int(argv[5], 8) & 0o777, "--parents" in flags, "--force-mode" in flags, baseline, oauth_refresh)
        else:
            raise ValueError
    except (ValueError, IndexError):
        sys.stderr.write(__doc__)
        return REFUSED
    except Absent:
        return ABSENT
    except HostChanged:
        return HOST_CHANGED
    except NotARefresh:
        return NOT_A_REFRESH
    except Refused as error:
        sys.stderr.write(f"task-file-transfer: refused: {error}\n")
        return REFUSED
    except OSError as error:
        sys.stderr.write(f"task-file-transfer: {error.strerror or error}\n")
        return REFUSED
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

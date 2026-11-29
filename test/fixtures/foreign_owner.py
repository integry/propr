"""Unprivileged stand-in for a root credential writer facing a foreign-owned host store.

The tests cannot create files owned by another UID, so after install() every
stat of a file under HOST_DIR (other than ProPR's own temporary files) reports
FOREIGN as its owner and group, the process reports itself as root, and every
ownership change is recorded in LOG instead of being made. Renames are
recorded with whether they stay in one directory and the mode being installed.
The Docker image smoke test exercises the same case for real as root.
"""

import json
import os
import stat


def install(foreign, host_dir, log):
    host_dir = os.path.realpath(host_dir)
    real_stat, real_fstat, real_replace = os.stat, os.fstat, os.replace

    def append(entry):
        with open(log, "a") as handle:
            handle.write(json.dumps(entry) + "\n")

    def resolve(path, dir_fd=None):
        if isinstance(path, int):
            return os.readlink(f"/proc/self/fd/{path}")
        path = os.fsdecode(path)
        if dir_fd is not None and not os.path.isabs(path):
            return os.path.join(os.readlink(f"/proc/self/fd/{dir_fd}"), path)
        return os.path.realpath(path) if os.path.exists(path) else path

    def foreign_view(result, path):
        if not stat.S_ISREG(result.st_mode) or ".propr-tmp-" in path:
            return result
        if os.path.dirname(path) != host_dir and not path.startswith(host_dir + os.sep):
            return result
        fields = list(result)
        fields[stat.ST_UID], fields[stat.ST_GID] = foreign, foreign
        return os.stat_result(fields)

    def fake_stat(path, *args, dir_fd=None, follow_symlinks=True):
        result = real_stat(path, *args, dir_fd=dir_fd, follow_symlinks=follow_symlinks)
        return foreign_view(result, resolve(path, dir_fd))

    def fake_fstat(fd):
        return foreign_view(real_fstat(fd), resolve(fd))

    def fake_replace(src, dst, *, src_dir_fd=None, dst_dir_fd=None):
        source, target = resolve(src, src_dir_fd), resolve(dst, dst_dir_fd)
        append(["replace", os.path.basename(target), os.path.dirname(source) == os.path.dirname(target),
                stat.S_IMODE(real_stat(src, dir_fd=src_dir_fd, follow_symlinks=False).st_mode)])
        return real_replace(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

    os.stat, os.fstat, os.replace = fake_stat, fake_fstat, fake_replace
    os.geteuid = lambda: 0
    os.fchown = lambda fd, uid, gid: append(["fchown", os.path.basename(resolve(fd)), uid, gid])
    os.chown = lambda path, *a, **k: append(["chown", os.fsdecode(path)])
    os.lchown = lambda path, *a, **k: append(["lchown", os.fsdecode(path)])


def deny_access(host_dir):
    """What node (UID 1000) gets for a private 0700 store of another UID: any
    open, SQLite connection or listing under HOST_DIR fails with EACCES."""
    import errno
    import sys

    host_dir = os.path.realpath(host_dir)

    def inside(path):
        if isinstance(path, int) or path is None:
            return False
        path = os.fsdecode(path)
        if path.startswith("file:"):
            path = path[len("file:"):].split("?", 1)[0]
        path = os.path.realpath(path)
        return path == host_dir or path.startswith(host_dir + os.sep)

    def hook(event, args):
        if event in ("open", "sqlite3.connect", "os.listdir", "os.scandir") and args and inside(args[0]):
            raise PermissionError(errno.EACCES, f"node cannot traverse the private host store", os.fsdecode(args[0]))

    sys.addaudithook(hook)

"""Non-root OpenSSH fixture supervisor (Linux; no namespaces or privileges).

OpenSSH connection handlers can call setsid(), escaping a process group.
Become a child subreaper before spawning the fixture; on normal exit, timeout,
abort or parent EOF, kill and reap only our own direct/adopted children. Never
scan or signal other users, process groups, or unrelated runner processes.
"""
import ctypes
import os
import select
import signal
import subprocess
import sys
import time


def reap_owned_children():
    # A direct child cannot have its PID reused while it remains unreaped.
    # Killing its parent re-parents descendants (even setsid/double-fork)
    # to this subreaper, so repeat until waitpid proves no children remain.
    children_file = "/proc/{0}/task/{0}/children".format(os.getpid())
    while True:
        with open(children_file, encoding="ascii") as stream:
            children = [int(value) for value in stream.read().split()]
        for pid in children:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        time.sleep(0.01)


def main():
    if os.geteuid() == 0:
        raise RuntimeError("local fixture supervisor must be unprivileged")
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "could not become fixture subreaper")

    cancelled = [False]

    def cancel(_signum, _frame):
        cancelled[0] = True

    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    env = dict(os.environ, PROPR_TEST_SSHD_SUPERVISOR=str(os.getpid()))
    status = 124
    try:
        # Parent may have closed stdin before Python starts. Do not launch
        # fixture code after cancellation/EOF.
        ready, _, _ = select.select([0], [], [], 0)
        if cancelled[0] or ready:
            return status
        child = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, env=env)
        while not cancelled[0]:
            result = child.poll()
            if result is not None:
                status = result if result >= 0 else 128 - result
                break
            # The parent exclusively owns this pipe, and all cancellation and
            # parent-death paths close it. Nothing is sent to fixture stdin.
            ready, _, _ = select.select([0], [], [], 0.05)
            if ready:
                break
    finally:
        reap_owned_children()
    return status


if __name__ == "__main__":
    sys.exit(main())

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const suExec = '#!/bin/bash\n[ "$1" = node ] || exit 1\nshift; exec "$@"\n';

// The task and the entrypoint run as the test user. Simulate the image's
// launch commands without depending on a host node account or changing owners.
export function installLaunchStubs(bin: string): void {
    writeFileSync(join(bin, 'id'), '#!/bin/bash\nif [ "$1" = "-u" ]; then echo 0; else exec /usr/bin/id "$@"; fi\n', { mode: 0o755 });
    writeFileSync(join(bin, 'su-exec'), suExec, { mode: 0o755 });
    writeFileSync(join(bin, 'chown'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
}

// Unlike the launcher, the post-task helper branches on Bash's real EUID.
// On root runners it uses a pinned binary, intentionally ignoring PATH. Keep
// that binary separate from the task's bin, which stop tests overwrite.
export function installPostTaskHelper(sandbox: string, transferWrapper?: string): string {
    const lib = join(sandbox, 'post-task-lib');
    mkdirSync(lib);
    const helper = join(lib, 'privileged-post-task.sh');
    const pinned = join(lib, 'su-exec');
    writeFileSync(pinned, suExec, { mode: 0o755 });
    writeFileSync(helper, readFileSync(resolve('scripts/privileged-post-task.sh'), 'utf8')
        .replaceAll('/usr/local/bin/su-exec', JSON.stringify(pinned)));
    if (transferWrapper === undefined) {
        // The transfer script loads its refresh policy relative to __file__.
        for (const file of ['task-file-transfer.py', 'oauth_refresh_policy.py']) {
            copyFileSync(resolve('scripts', file), join(lib, file));
        }
    } else {
        writeFileSync(join(lib, 'task-file-transfer.py'), transferWrapper);
    }
    return helper;
}

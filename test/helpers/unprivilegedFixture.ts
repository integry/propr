import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Some Linux runners run the suite as root, with the checkout under /root.
// Drop supplementary groups as well, and exec in place for signal tests.
export const rootRunner = process.geteuid?.() === 0;
function fixtureId(flag: '-u' | '-g'): number {
    const id = Number(execFileSync('/usr/bin/id', [flag, 'nobody'], { encoding: 'utf8' }).trim());
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Expected an unprivileged nobody account');
    return id;
}
export const fixtureUid = rootRunner ? fixtureId('-u') : 0;
export const fixtureGid = rootRunner ? fixtureId('-g') : 0;

export function unprivileged(command: string, ...args: string[]): [string, string[]] {
    return rootRunner
        ? ['/usr/bin/setpriv', [`--reuid=${fixtureUid}`, `--regid=${fixtureGid}`, '--clear-groups', '--no-new-privs', '--', command, ...args]]
        : [command, args];
}

/** Run the real Pi scripts with fixture-only paths; privileged Pi deliberately refuses overrides. */
export function piFixture(dir: string) {
    const scripts = path.join(process.cwd(), 'scripts');
    if (rootRunner) {
        for (const file of ['pi-entrypoint.sh', 'pi-credentials.py', 'oauth_refresh_policy.py']) {
            fs.copyFileSync(path.join(scripts, file), path.join(dir, file));
        }
    }
    const base = rootRunner ? dir : scripts;
    let prepared = false;
    return {
        credentials: path.join(base, 'pi-credentials.py'),
        command(...args: string[]): [string, string[]] {
            // Hand off only the fresh test tree, after the test has created its
            // inputs. Never follow links or revisit the tree after a child ran.
            if (rootRunner && !prepared) {
                execFileSync('/usr/bin/chown', ['-hR', `${fixtureUid}:${fixtureGid}`, '--', dir]);
                prepared = true;
            }
            if (!rootRunner) return ['bash', [path.join(base, 'pi-entrypoint.sh'), ...args]];
            return unprivileged('/usr/bin/env', '-C', dir, '/bin/bash', path.join(base, 'pi-entrypoint.sh'), ...args);
        },
    };
}

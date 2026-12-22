import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

export type MediaType = 'image' | 'video';
export interface CaptureRequest {
    sha: string; types: MediaType[]; instructions: string; context: string;
}
const MiB = 1024 * 1024;
const LIMIT = { image: 10 * MiB, video: 32 * MiB };
const socket = 'unix:///var/run/docker.sock';
const socketArgs = ['--host', socket];
// Never forward the worker's environment (including DOCKER_CONFIG, registry
// auth, credential-helper or context overrides) into the CLI or container.
const cliEnv = { PATH: '/usr/bin:/bin:/usr/local/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent' };

export function configuredPreviewImage(environment: NodeJS.ProcessEnv = process.env): string {
    if ((environment.DOCKER_HOST && environment.DOCKER_HOST !== socket) ||
        (environment.DOCKER_CONTEXT && environment.DOCKER_CONTEXT !== 'default')) {
        throw new Error('Standalone preview capture requires a local Docker worker.');
    }
    const image = environment.PROPR_PREVIEW_CAPTURE_IMAGE ?? '';
    // A local, operator-selected image ID, not a mutable or pullable tag.
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Set PROPR_PREVIEW_CAPTURE_IMAGE to the ID (sha256:…) of a locally provisioned offline capture image.');
    return image;
}

export const fileName = (type: MediaType) => type === 'image' ? 'preview.png' : 'preview.mp4';
const pack = `
const fs = require('node:fs');
for (const type of process.env.PROPR_PREVIEW_TYPES.split(',')) {
    const name = type === 'image' ? 'preview.png' : 'preview.mp4';
    const file = '/tmp/output/' + name;
    if (!fs.existsSync(file)) process.exit(type === 'image' ? 43 : 44);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > (type === 'image' ? ${LIMIT.image} : ${LIMIT.video})) process.exit(45);
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== stat.size) process.exit(45);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length);
    fs.writeFileSync(1, header);
    fs.writeFileSync(1, bytes);
}
`;
// Decompress only inside the container. A tiny gzip can expand enormously;
// enforce a stream budget in addition to the writable tmpfs and runtime caps.
const extract = `
const { Transform, pipeline } = require('node:stream');
let size = 0;
const budget = new Transform({ transform(chunk, _, cb) {
    size += chunk.length;
    cb(size > 256 * 1024 * 1024 ? new Error('size') : null, chunk);
} });
pipeline(process.stdin, require('node:zlib').createGunzip(), budget,
    require('node:fs').createWriteStream('/tmp/source.tar', {flags:'wx', mode:0o600}),
    err => { if (err) process.exitCode = 47; });
`;
const extractCommand = "node -e '" + extract.replaceAll("'", "'\\''") + "'";
// Neither repository settings nor user guidance ever become shell source.
const script = `set -eu
mkdir -p /tmp/project /tmp/output /tmp/home
cd /tmp/project
${extractCommand}
tar --no-same-owner --no-same-permissions -xf /tmp/source.tar --strip-components=1 || exit 47
rm /tmp/source.tar
[ -f .propr/preview.sh ] || exit 41
case ",$PROPR_PREVIEW_TYPES," in *,video,*) ffmpeg -hide_banner -encoders 2>/dev/null | grep -qw libx264 || exit 42;; esac
/bin/sh .propr/preview.sh </dev/null >/dev/null 2>&1 || exit 46
exec node - <<'PROPR_PACK_OUTPUT'
${pack}
PROPR_PACK_OUTPUT`;

export function captureArgs(name: string, image: string, request: CaptureRequest): string[] {
    return [...socketArgs, 'run', '--name', name, '--rm', '--pull=never', '-i', '--network=none', '--read-only',
        '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
        '--cpus=1', '--memory=768m', '--memory-swap=768m', '--ulimit=nofile=512:512',
        '--log-driver=none', '--tmpfs=/tmp:rw,nosuid,nodev,size=512m,mode=1777', '--workdir=/tmp',
        '--env=HOME=/tmp/home', '--env=PROPR_PREVIEW_OUTPUT_DIR=/tmp/output',
        '--env=PROPR_PREVIEW_TYPES=' + request.types.join(','), '--env=PROPR_PREVIEW_HEAD_SHA=' + request.sha,
        '--env=PROPR_PREVIEW_INSTRUCTIONS=' + request.instructions, '--env=PROPR_PREVIEW_CONTEXT=' + request.context,
        '--entrypoint=/bin/sh', image, '-c', script];
}

export function unpackMedia(bytes: Buffer, types: MediaType[]): Map<MediaType, Buffer> {
    const result = new Map<MediaType, Buffer>();
    let pos = 0;
    for (const type of types) {
        const len = pos + 4 <= bytes.length ? bytes.readUInt32BE(pos) : 0;
        pos += 4;
        const asset = bytes.subarray(pos, pos + len);
        const valid = type === 'image'
            ? asset.length >= 45 && asset.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && asset.toString('ascii', 12, 16) === 'IHDR' && asset.subarray(-8, -4).toString('ascii') === 'IEND'
            : asset.length >= 16 && asset.toString('ascii', 4, 8) === 'ftyp';
        if (!len || len > LIMIT[type] || asset.length !== len || !valid) throw new Error('Capture returned missing or invalid ' + type + ' evidence.');
        result.set(type, asset);
        pos += len;
    }
    if (pos !== bytes.length) throw new Error('Capture returned unexpected output.');
    return result;
}

const failures: Record<number,string> = {
    41: 'The selected PR head has no .propr/preview.sh capture recipe.',
    42: 'Video capture requires ffmpeg with libx264 in the offline capture image.',
    43: 'The capture recipe did not produce the requested image (preview.png).',
    44: 'The capture recipe did not produce the requested video (preview.mp4).',
    45: 'The captured media is not a regular file within the capture size limit.',
    46: 'The offline repository capture recipe failed.',
    47: 'The PR archive was invalid or exceeded the 256 MiB expanded capture limit.',
};

export async function captureInLocalDocker(image: string, archive: Buffer, request: CaptureRequest): Promise<Map<MediaType,Buffer>> {
    // Docker VOLUME declarations acquire writable, uncapped host-backed space
    // even on --read-only containers. Only permit images without any.
    const { stdout } = await promisify(execFile)('docker', [...socketArgs, 'image', 'inspect', '--format', '{{json .Config.Volumes}}', image],
        { env: cliEnv, timeout: 10_000, maxBuffer: 4096 }).catch(() => { throw new Error('The configured local preview image is unavailable.'); });
    if (!['null', '{}'].includes(stdout.trim())) throw new Error('Use a preview image without Docker VOLUME declarations.');
    const name = 'propr-preview-' + randomUUID();
    const max = request.types.reduce((n, t) => n + LIMIT[t] + 4, 0);
    const chunks: Buffer[] = [];
    let size = 0;
    const run = spawn('docker', captureArgs(name, image, request), { env: cliEnv, stdio: ['pipe', 'pipe', 'ignore'] });
    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { run.kill('SIGKILL'); reject(new Error('Preview capture timed out.')); }, 120_000);
            run.once('error', () => { clearTimeout(timer); reject(new Error('Local Docker could not start preview capture.')); });
            run.stdout.on('data', (data: Buffer) => {
                size += data.length;
                if (size > max) { run.kill('SIGKILL'); reject(new Error('Preview output exceeded its size limit.')); }
                else chunks.push(data);
            });
            run.once('close', code => {
                clearTimeout(timer);
                if (code === 0) resolve();
                else reject(new Error(failures[code ?? -1] ?? 'Local preview capture failed; check the provisioned image and Docker availability.'));
            });
            run.stdin.on('error', () => { /* An early container exit closes stdin; use its status. */ });
            run.stdin.end(archive);
        });
        return unpackMedia(Buffer.concat(chunks), request.types);
    } finally {
        // --rm takes care of normal exits. Killing the CLI alone does not
        // stop a timed-out container; also remove this job's unique name.
        if (run.exitCode !== 0) await removeContainer(name);
    }
}


async function removeContainer(name: string): Promise<void> {
    try { await promisify(execFile)('docker', [...socketArgs, 'rm', '-f', name], { env: cliEnv, timeout: 15_000, maxBuffer: 4096 }); }
    catch (err) {
        if (!String((err as {stderr?:string}).stderr).includes('No such container')) throw new Error('Could not confirm cleanup of the local preview container.');
    }
}

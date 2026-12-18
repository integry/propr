import { generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePrOriginRegistry, readPrOriginRegistry } from '../src/intake/prOriginRegistry.js';

const local = 'production';
const peer = 'staging';
const repo = { id: 377, html_url: 'https://github.com/demo/project' };
const localKey = generateKeyPairSync('ed25519');
const peerKey = generateKeyPairSync('ed25519');
const unknownKey = generateKeyPairSync('ed25519');

function issuer(id: string, key: typeof peerKey, repositories = ['377']) {
    return { id, publicKey: key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), repositories };
}

function origin(id: string, key: typeof peerKey, repositoryId = '377', pullRequestNumber = 42, host = 'github.com') {
    const message = Buffer.from(JSON.stringify(['propr-pr-origin-v1', host, repositoryId, pullRequestNumber, id]));
    return { host, repositoryId, pullRequestNumber, issuer: id, signature: sign(null, message, key.privateKey).toString('base64url') };
}

function registry(origins = [origin(peer, peerKey)]) {
    return { version: 1, issuers: [issuer(local, localKey), issuer(peer, peerKey)], origins };
}

test('two instances and a restored owner resolve the same exact proof differently', () => {
    const document = registry([origin(peer, peerKey), origin(peer, peerKey)]);
    const restored = parsePrOriginRegistry(JSON.parse(JSON.stringify(document)), peer);
    assert.equal(parsePrOriginRegistry(document, local)?.(repo, 42), 'foreign');
    assert.equal(restored?.(repo, 42), 'self');
    assert.equal(restored?.({ ...repo, html_url: 'https://github.com/demo/renamed' }, 42), 'self');
    assert.equal(restored?.(repo, 43), 'unknown');
    assert.equal(restored?.({ ...repo, id: 378 }, 42), 'unknown');
    assert.equal(restored?.({ ...repo, id: Number.MAX_SAFE_INTEGER + 2 }, 42), 'unknown');
    assert.equal(restored?.({ ...repo, html_url: 'https://enterprise.example.test/demo/project' }, 42), 'unknown');
    assert.equal(restored?.({ ...repo, html_url: 'https://github.com.example.test/demo/project' }, 42), 'unknown');
    assert.equal(restored?.({ ...repo, id: undefined }, 42), 'unknown');
});

test('rejects forged, out-of-scope, moved, unknown and conflicting receipts without asserting local ownership', () => {
    const authentic = origin(peer, peerKey);
    for (const candidate of [
        { ...authentic, pullRequestNumber: 40 },
        { ...authentic, repositoryId: '378' },
        { ...authentic, issuer: local },
        { ...authentic, signature: authentic.signature + '=' },
        origin(peer, unknownKey),
        origin('unknown', unknownKey),
        origin(peer, peerKey, '378'),
        origin(peer, peerKey, '377', 42, 'example.test'),
    ]) {
        const lookup = parsePrOriginRegistry(registry([candidate]), local);
        assert.equal(lookup?.(repo, candidate.pullRequestNumber), 'unknown');
        assert.equal(lookup?.({ ...repo, id: 378 }, candidate.pullRequestNumber), 'unknown');
    }
    const proof = [authentic, origin(local, localKey), authentic];
    assert.equal(parsePrOriginRegistry(registry(proof), local)?.(repo, 42), 'unknown');
    assert.equal(parsePrOriginRegistry(registry(proof.reverse()), peer)?.(repo, 42), 'unknown');
});

test('duplicate issuer identities or public keys, missing configuration, and unknown schema versions disable the registry', () => {
    const document = registry();
    assert.equal(parsePrOriginRegistry(document, undefined), undefined);
    assert.equal(parsePrOriginRegistry({ ...document, version: 2 }, local), undefined);
    assert.equal(parsePrOriginRegistry({ ...document, issuers: [issuer(local, localKey), issuer(local, peerKey)] }, local), undefined);
    assert.equal(parsePrOriginRegistry({ ...document, issuers: [issuer(local, localKey), issuer(peer, localKey)] }, local), undefined);
    assert.equal(parsePrOriginRegistry({ ...document, issuers: [issuer(peer, peerKey, ['00'])] }, local), undefined);
});

test('only canonical packaged instance identities can supply foreign ownership evidence', () => {
    const mixedCase = 'Production';
    const mixedSnapshot = {
        version: 1,
        issuers: [issuer(mixedCase, localKey), issuer(peer, peerKey)],
        origins: [origin(mixedCase, localKey)],
    };
    // Packaged API/all-in-one lowercases the ID; a split daemon can see it raw.
    assert.equal(parsePrOriginRegistry(mixedSnapshot, local), undefined);
    assert.equal(parsePrOriginRegistry(mixedSnapshot, mixedCase), undefined);
    assert.equal(parsePrOriginRegistry(mixedSnapshot, peer), undefined);

    const collision = { ...mixedSnapshot, issuers: [...mixedSnapshot.issuers, issuer(local, unknownKey)] };
    assert.equal(parsePrOriginRegistry(collision, local), undefined);
    assert.equal(parsePrOriginRegistry(registry(), mixedCase), undefined);

    const invalid = ['peer.name', 'peer_name', 'peer:name', '-peer', 'peer-', 'a'.repeat(62)];
    for (const id of invalid) {
        assert.equal(parsePrOriginRegistry(registry(), id), undefined);
        assert.equal(parsePrOriginRegistry({ ...registry(), issuers: [issuer(id, peerKey)] }, local), undefined);
    }

    for (const id of ['a', 'a-b', 'a'.repeat(61)]) {
        const document = { version: 1, issuers: [issuer(id, peerKey)], origins: [origin(id, peerKey)] };
        assert.equal(parsePrOriginRegistry(document, id)?.(repo, 42), 'self');
        assert.equal(parsePrOriginRegistry(document, local)?.(repo, 42), 'foreign');
    }

    // Changing only the spelling on a signed receipt cannot create proof.
    const renamed = { ...origin(mixedCase, localKey), issuer: local };
    assert.equal(parsePrOriginRegistry(registry([renamed]), peer)?.(repo, 42), 'unknown');
});

test('only an explicitly configured small regular file is used; atomic replacements and removal are noticed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'propr-origin-registry-'));
    const path = join(directory, 'registry.json');
    const pathReplacement = join(directory, 'registry-next.json');
    const pathSymlink = join(directory, 'registry-link.json');
    const env = { PROPR_INSTANCE_ID: local, PROPR_PR_ORIGIN_REGISTRY_FILE: path };
    try {
        assert.equal(await readPrOriginRegistry(env), undefined);
        assert.equal(await readPrOriginRegistry({ PROPR_INSTANCE_ID: local }), undefined);
        assert.equal(await readPrOriginRegistry({ ...env, PROPR_PR_ORIGIN_REGISTRY_FILE: 'relative.json' }), undefined);
        await writeFile(path, JSON.stringify(registry()), { mode: 0o644 });
        assert.equal((await readPrOriginRegistry(env))?.(repo, 42), 'foreign');
        assert.equal(await readPrOriginRegistry({ ...env, PROPR_INSTANCE_ID: 'Production' }), undefined);
        await writeFile(path, JSON.stringify({ ...registry(), issuers: [issuer('Production', localKey)] }));
        assert.equal(await readPrOriginRegistry(env), undefined);
        await writeFile(path, JSON.stringify(registry()));
        await symlink(path, pathSymlink);
        assert.equal(await readPrOriginRegistry({ ...env, PROPR_PR_ORIGIN_REGISTRY_FILE: pathSymlink }), undefined);
        await chmod(path, 0o666);
        assert.equal(await readPrOriginRegistry(env), undefined);
        await chmod(path, 0o644);
        await writeFile(pathReplacement, JSON.stringify(registry([])), { mode: 0o644 });
        await rename(pathReplacement, path);
        assert.equal((await readPrOriginRegistry(env))?.(repo, 42), 'unknown');
        await writeFile(path, Buffer.alloc(260 * 1024));
        assert.equal(await readPrOriginRegistry(env), undefined);
        await writeFile(path, '{invalid');
        assert.equal(await readPrOriginRegistry(env), undefined);
        await rm(path);
        assert.equal(await readPrOriginRegistry(env), undefined);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

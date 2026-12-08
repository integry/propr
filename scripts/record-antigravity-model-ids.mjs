#!/usr/bin/env node
/**
 * Prints the model IDs built into an Antigravity CLI (`agy`) binary, to
 * record test/fixtures/antigravity/agy-<version>-model-ids.txt offline.
 *
 * `agy models` needs a signed-in account, so it cannot run in CI or in an
 * agent container. The binary also ships its own model catalog: tables of
 * effort-qualified IDs (`gemini-3.8-flash-medium`, `claude-opus-5-5-high`)
 * from which `--model <base> --effort <level>` resolves a variant. agy is a
 * position-independent ELF, so each table entry is a 16-byte string header
 * (pointer, length) whose pointer the dynamic loader fills in from an
 * R_X86_64_RELATIVE relocation. This script reads those relocations and
 * prints every model-shaped string that sits in a run of at least
 * MIN_TABLE_RUN adjacent string headers (a catalog table, not a stray
 * literal elsewhere in the binary).
 *
 * Usage: node scripts/record-antigravity-model-ids.mjs [path-to-agy]
 * (default: the `agy` on PATH). Record the fixture with the pinned version.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const MODEL_ID = /^(?:gemini|claude|gpt-oss)-[a-z0-9.-]+$/;
const MIN_TABLE_RUN = 8;
const R_X86_64_RELATIVE = 8n;

const binary = process.argv[2] ?? execFileSync('sh', ['-c', 'command -v agy'], { encoding: 'utf8' }).trim();
const data = readFileSync(binary);
if (data.readUInt32BE(0) !== 0x7f454c46 || data[4] !== 2 || data[5] !== 1) {
    throw new Error(`${binary} is not a 64-bit little-endian ELF binary`);
}

const segments = [];
const phoff = Number(data.readBigUInt64LE(0x20));
const phentsize = data.readUInt16LE(0x36);
for (let i = 0; i < data.readUInt16LE(0x38); i++) {
    const at = phoff + i * phentsize;
    if (data.readUInt32LE(at) !== 1) continue; // PT_LOAD
    segments.push({ offset: Number(data.readBigUInt64LE(at + 8)), vaddr: Number(data.readBigUInt64LE(at + 16)), size: Number(data.readBigUInt64LE(at + 32)) });
}
function fileOffset(vaddr) {
    const segment = segments.find(s => vaddr >= s.vaddr && vaddr < s.vaddr + s.size);
    return segment ? segment.offset + vaddr - segment.vaddr : undefined;
}

const shoff = Number(data.readBigUInt64LE(0x28));
const shentsize = data.readUInt16LE(0x3a);
const shnum = data.readUInt16LE(0x3c);
const sections = Array.from({ length: shnum }, (_, i) => {
    const at = shoff + i * shentsize;
    return { name: data.readUInt32LE(at), offset: Number(data.readBigUInt64LE(at + 24)), size: Number(data.readBigUInt64LE(at + 32)) };
});
const names = sections[data.readUInt16LE(0x3e)];
const sectionName = section => {
    const start = names.offset + section.name;
    return data.toString('latin1', start, data.indexOf(0, start));
};
const relaDyn = sections.find(section => sectionName(section) === '.rela.dyn');
if (!relaDyn) throw new Error(`${binary} has no .rela.dyn section`);

// Relocated string headers: slot address -> string.
const strings = new Map();
for (let at = relaDyn.offset; at < relaDyn.offset + relaDyn.size; at += 24) {
    if ((data.readBigUInt64LE(at + 8) & 0xffffffffn) !== R_X86_64_RELATIVE) continue;
    const slot = Number(data.readBigUInt64LE(at));
    const start = fileOffset(Number(data.readBigInt64LE(at + 16)));
    const lengthAt = fileOffset(slot + 8);
    if (start === undefined || lengthAt === undefined || lengthAt + 8 > data.length) continue;
    const length = Number(data.readBigUInt64LE(lengthAt));
    if (length < 1 || length > 80 || start + length > data.length) continue;
    const value = data.toString('latin1', start, start + length);
    if (/^[\x20-\x7e]+$/.test(value)) strings.set(slot, value);
}

const ids = new Set();
for (const slot of [...strings.keys()].sort((a, b) => a - b)) {
    if (!MODEL_ID.test(strings.get(slot)) || MODEL_ID.test(strings.get(slot - 16) ?? '')) continue;
    const run = [];
    for (let next = slot; MODEL_ID.test(strings.get(next) ?? ''); next += 16) run.push(strings.get(next));
    if (run.length >= MIN_TABLE_RUN) run.forEach(id => ids.add(id));
}
if (ids.size === 0) throw new Error(`No model ID table found in ${binary}`);

const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
console.log(`# Model IDs built into Antigravity CLI ${version} (agy), read offline from the binary's`);
console.log('# catalog tables by scripts/record-antigravity-model-ids.mjs. `agy models` needs sign-in.');
console.log('# `--model <base> --effort <level>` selects the variant `<base>-<level>` listed here.');
for (const id of [...ids].sort()) console.log(id);

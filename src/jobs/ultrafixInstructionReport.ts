import { createHash } from 'node:crypto';
import type { CommentJobData } from '@propr/core';
import { ultrafixInstructionCount, ultrafixInstructionText } from '@propr/shared';

/** Do not promote prose from a replacement command, a hidden marker or plain /fix. */
export function fixInstructions(data: Pick<CommentJobData, 'commandMode' | 'ultrafixMeta' | 'commandInstructions'>): string {
    if (data.commandMode !== 'fix' || !data.ultrafixMeta) return '';
    const original = ultrafixInstructionText(data.ultrafixMeta.instructions);
    return original === ultrafixInstructionText(data.commandInstructions) ? original : '';
}

export function instructionReportPrompt(instructions: string): string {
    const count = ultrafixInstructionCount(instructions);
    if (!count) return '';
    return `- Report the ${count} maintainer instruction item(s) in source order (top-level list, or one prose request), separately from F# records. In your final summary include one plain line per item: "UF-I1: done - reason" through UF-I${count}. Use done, skipped or declined with a concise reason; never repeat the instructions or secrets. Reporting is not authorization for additional work.\n`;
}

const REPORT = /^\s*(?:[-*]\s*)?UF-I([1-9]\d*):\s*(done|skipped|declined)\s+[-–—]\s+(.+)$/i;

export function stripInstructionReports(text: string): string {
    return text.split('\n').filter(line => !REPORT.test(line)).join('\n').trim();
}

/** A missing or ambiguous report is not evidence that an item was addressed. */
export function instructionReportSection(instructions: string, report: string, unconfirmed = false): string {
    const count = ultrafixInstructionCount(instructions);
    if (!count) return '';
    const items = new Map<number, string>();
    const originals = instructions.split('\n').map(line => line.replace(/^\s*(?:\d+[.)]|[-+*])\s+/, '').trim()).filter(Boolean);
    for (const line of report.split('\n')) {
        const match = REPORT.exec(line);
        if (!match) continue;
        const id = Number(match[1]);
        const reported = match[3].trim();
        const reason = originals.some(text => reported.includes(text)) ? 'see original instruction' : reported.replace(/[<>`@]/g, '').slice(0, 240);
        items.set(id, items.has(id) || !reason ? 'unconfirmed (ambiguous report)' : `${match[2].toLowerCase()} — ${reason}`);
    }
    const digest = createHash('sha256').update(instructions).digest('hex').slice(0, 12);
    const lines = ['## Maintainer instructions addressed', '', `Agent report${unconfirmed ? ' (unconfirmed)' : ''} · SHA-256 \`${digest}\``, ''];
    // Keep an oversized list from displacing the completion footer or exceeding GitHub's limit.
    for (let id = 1; id <= Math.min(count, 100); id++) {
        lines.push(`- I${id}: ${items.get(id) ?? 'not reported by the agent'}`);
    }
    if (count > 100) lines.push(`- ${count - 100} further items not shown; see the task report.`);
    return lines.join('\n') + '\n\n';
}

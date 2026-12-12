import { estimateTokens } from '../../utils/tokenCalculation.js';
import { AttachmentService, type Attachment } from '../attachmentService.js';
import { isPartialTextUpload } from '../attachmentText.js';
import { parseDraftAttachments } from './previewUtils.js';
import { PlannerTextSourceError } from './planningErrors.js';
import { getEffectiveTokenLimit, DEFAULT_CONTEXT_LEVEL } from '../../config/modelLimits.js';
import { buildFullContext } from './contextBuilders.js';
import { getRawInputCharLimit } from './planningUtils.js';

/** Read the stored upload, never a path taken from the generation request. */
export async function loadPlannerTextSources(attachments: Attachment[], tokenLimit: number, model?: string, prompt = '') {
  const sources: string[] = [];
  let tokens = 0;
  let chars = buildFullContext({ userRequest: prompt, repomixContext: '', granularity: 'single' }).length;
  const charLimit = getRawInputCharLimit(model);
  for (const attachment of attachments.filter(a => a.type === 'text')) {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await AttachmentService.getAttachmentContent(attachment.storedPath));
    } catch {
      throw new PlannerTextSourceError('unreadable');
    }
    if (isPartialTextUpload(text)) throw new PlannerTextSourceError('partial');
    const name = attachment.originalName.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const entry = `    <text name="${name}"><![CDATA[${text.replaceAll(']]>', ']]]]><![CDATA[>')}]]></text>`;
    tokens += estimateTokens(entry);
    chars += entry.length;
    // Keep room for the repository context, instructions and output. Never silently omit a source.
    if (tokens > Math.floor(tokenLimit * 0.85 * 0.25) || (charLimit !== null && chars >= charLimit)) {
      throw new PlannerTextSourceError('size');
    }
    sources.push(entry);
  }
  return { section: sources.join('\n'), tokens };
}

export async function checkPlannerTextSources(rawAttachments: string | Attachment[] | undefined, options: { modelForDraft: () => Promise<string | undefined>; contextLevel?: number; prompt: string }) {
  const attachments = parseDraftAttachments(rawAttachments);
  if (!attachments.some(a => a.type === 'text')) return;
  const model = await options.modelForDraft();
  await loadPlannerTextSources(attachments, getEffectiveTokenLimit(model, options.contextLevel ?? DEFAULT_CONTEXT_LEVEL), model, options.prompt);
}

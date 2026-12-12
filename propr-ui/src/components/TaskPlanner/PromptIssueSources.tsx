import { useState } from 'react';

import { promptIssueReferences, type IssueReference } from './promptIssueReferences';

const sourceFilename = (ref: IssueReference) => `github-${ref.repository.replace('/', '@').toLowerCase()}-issue-${ref.number}.md`;

function IssueSourceRow({ reference, attached, disabled, addFile }: {
  reference: IssueReference; attached: boolean; disabled: boolean; addFile: (file: File) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState('');
  const id = `${reference.repository}#${reference.number}`;
  return <li className="space-y-1">
    <a className="underline" target="_blank" rel="noopener noreferrer" href={`https://github.com/${reference.repository}/issues/${reference.number}`}>{id}</a>
    {attached ? <span> · Issue source attached</span> : <>
      <span> · Reference only; issue body is not imported.</span>{' '}
      <button type="button" className="underline" disabled={disabled} onClick={() => setEditing(!editing)}>{editing ? 'Cancel' : 'Add issue text'}</button>
      {editing && <div>
        <label className="block">Paste the issue body for {id}
          <textarea disabled={disabled} value={body} onChange={event => setBody(event.target.value)} className="block w-full rounded border p-2" />
        </label>
        <button type="button" className="underline" disabled={disabled || !body.trim()} onClick={async () => {
          await addFile(new File([body], sourceFilename(reference), { type: 'text/markdown' }));
        }}>Attach issue text</button>
      </div>}
    </>}
  </li>;
}

/** Explicit, user-provided snapshots; typing a reference never fetches a private repository. */
export function PromptIssueSources({ prompt, repository, attachmentNames, disabled, addFile }: {
  prompt: string; repository: string; attachmentNames: string[]; disabled: boolean; addFile: (file: File) => Promise<void>;
}) {
  const references = promptIssueReferences(prompt, repository);
  if (!references.length) return null;
  return <section aria-label="GitHub issues mentioned in the prompt" className="px-4 pb-3 text-sm text-slate-700">
    <p className="font-medium">GitHub issue sources</p>
    <ul className="space-y-1">{references.map(ref => <IssueSourceRow key={sourceFilename(ref)}
      reference={ref} attached={attachmentNames.includes(sourceFilename(ref))} disabled={disabled} addFile={addFile} />)}</ul>
  </section>;
}

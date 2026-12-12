import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { promptIssueReferences } from './promptIssueReferences';
import { PromptIssueSources } from './PromptIssueSources';

describe('issues referenced in normal planner prompts', () => {
  it('resolves scoped and unqualified references without confusing their repositories', () => {
    expect(promptIssueReferences('Read issue #1 in Example/Road. Also use example/road#1 plus #12 and https://github.com/acme/foo/issues/33.', 'caller/repo'))
      .toEqual([{ repository: 'example/road', number: '1' }, { repository: 'caller/repo', number: '12' }, { repository: 'acme/foo', number: '33' }]);
    expect(promptIssueReferences('See #1 and release notes.', '')).toEqual([]);
  });

  it('does not imply a reference was fetched; attaches the provided body and reflects removal or failed upload', async () => {
    const addFile = vi.fn<(file: File) => Promise<void>>().mockResolvedValue(undefined);
    const props = { prompt: 'Read #42.', repository: 'acme/cars', attachmentNames: [] as string[], disabled: false, addFile };
    const { rerender } = render(<PromptIssueSources {...props} />);
    expect(screen.getByRole('link', { name: 'acme/cars#42' })).toHaveAttribute('href', 'https://github.com/acme/cars/issues/42');
    expect(screen.getByText(/issue body is not imported/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add issue text' }));
    expect(screen.getByRole('button', { name: 'Attach issue text' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Include the sentinel requirement.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Attach issue text' }));
    const file = addFile.mock.calls[0][0];
    expect(file.type).toBe('text/markdown');
    expect(await new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(file); })).toBe('Include the sentinel requirement.');
    expect(screen.getByText(/issue body is not imported/)).toBeInTheDocument();
    rerender(<PromptIssueSources {...props} attachmentNames={[file.name]} />);
    expect(screen.getByText(/Issue source attached/)).toBeInTheDocument();
    rerender(<PromptIssueSources {...props} />);
    expect(screen.getByText(/issue body is not imported/)).toBeInTheDocument();
  });
});

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { getIssueSummaryTokens, getRepositoryShortName, renderStatusStrip, getStatusLabel, hasMultipleRepositoryOwners, toSingleLinePlainText } from './PlansPageUtils';

describe('toSingleLinePlainText', () => {
  it('strips markdown headings and line breaks from prompt-derived titles', () => {
    const prompt = 'Expose the repository retrieval as MCP tools.\n\n## Background / what already exists\nThe planner uses **retrieval** in `planner.ts`.';
    expect(toSingleLinePlainText(prompt)).toBe(
      'Expose the repository retrieval as MCP tools. Background / what already exists The planner uses retrieval in planner.ts.'
    );
  });

  it('removes inline heading markers that survived sentence truncation', () => {
    expect(toSingleLinePlainText('Add tools locally. ## Background The planner')).toBe('Add tools locally. Background The planner');
  });
});

describe('plan list status', () => {
  it.each([
    ['review', 'In Review', 'text-amber-800'],
    ['draft', 'Draft', 'text-slate-600'],
    ['generating', 'Generating', 'text-blue-700'],
    ['merged', 'Merged', 'text-teal-700'],
    ['failed', 'Failed', 'text-red-700'],
  ])('renders %s with its workflow label and lifecycle tone', (status, label, tone) => {
    render(renderStatusStrip(null, status));
    expect(screen.getByTitle(label)).toHaveClass(tone, 'text-xs', 'font-medium');
  });

  it('labels the review stage plainly', () => {
    expect(getStatusLabel('review')).toBe('In Review');
    expect(getStatusLabel('merged')).toBe('Merged');
    expect(getStatusLabel('failed')).toBe('Failed');
  });
});

describe('getIssueSummaryTokens', () => {
  it('spells out each count instead of using glyphs', () => {
    expect(getIssueSummaryTokens({ total: 3, pending: 2, processing: 1, merged: 0, closed: 0 })).toEqual(['3 issues', '1 running', '2 pending']);
    expect(getIssueSummaryTokens({ total: 1, pending: 0, processing: 0, merged: 1, closed: 0 })).toEqual(['1 issue', '1 merged']);
    expect(getIssueSummaryTokens(null)).toEqual([]);
  });

  it('shows a PR awaiting review as in review, not as a running agent', () => {
    expect(getIssueSummaryTokens({ total: 1, pending: 0, processing: 0, in_review: 1, merged: 0, closed: 0 })).toEqual(['1 issue', '1 in review']);
    expect(getIssueSummaryTokens({ total: 3, pending: 1, processing: 1, in_review: 1, merged: 0, closed: 0 }))
      .toEqual(['3 issues', '1 running', '1 in review', '1 pending']);
  });
});

describe('getRepositoryShortName', () => {
  it('drops the organization prefix', () => {
    expect(getRepositoryShortName('integry/propr')).toBe('propr');
    expect(getRepositoryShortName('digvin')).toBe('digvin');
  });

  it('keeps the organization when the list spans owners', () => {
    expect(hasMultipleRepositoryOwners(['integry/propr', 'integry/digvin'])).toBe(false);
    expect(hasMultipleRepositoryOwners(['integry/propr', 'fork-owner/propr'])).toBe(true);
    expect(getRepositoryShortName('fork-owner/propr', true)).toBe('fork-owner/propr');
  });
});

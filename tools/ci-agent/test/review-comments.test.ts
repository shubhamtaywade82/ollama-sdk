import { describe, expect, it } from 'vitest';
import {
  REVIEW_MARKER,
  buildInlineComment,
  buildReviewBody,
  renderFindingList,
} from '../src/review-comments.js';
import type { DiffChunk } from '../src/diff-parser.js';
import { ReviewFindingSchema, type ReviewFinding } from '../src/schemas.js';

function chunk(lines: number[]): DiffChunk {
  return { file: 'src/client.ts', diff: 'diff', validLines: new Set(lines) };
}

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    file: 'src/client.ts',
    line: 10,
    severity: 'warning',
    confidence: 'high',
    message: 'Potential null dereference',
    ...overrides,
  };
}

describe('buildInlineComment', () => {
  it('anchors a single-line finding to its line on the new side', () => {
    const comment = buildInlineComment(finding({ line: 10 }), chunk([10]));
    expect(comment).toMatchObject({ path: 'src/client.ts', line: 10, side: 'RIGHT' });
    expect(comment).not.toHaveProperty('start_line');
  });

  it('uses a multi-line range when every line in it is an added line', () => {
    const comment = buildInlineComment(finding({ line: 10, endLine: 12 }), chunk([10, 11, 12]));
    expect(comment).toMatchObject({
      path: 'src/client.ts',
      start_line: 10,
      start_side: 'RIGHT',
      line: 12,
      side: 'RIGHT',
    });
  });

  it('falls back to a single line when the range has a gap of unchanged lines', () => {
    const comment = buildInlineComment(finding({ line: 10, endLine: 12 }), chunk([10, 12]));
    expect(comment).toMatchObject({ line: 10, side: 'RIGHT' });
    expect(comment).not.toHaveProperty('start_line');
  });

  it('falls back to a single line when endLine is not after line', () => {
    expect(buildInlineComment(finding({ line: 10, endLine: 10 }), chunk([10]))).not.toHaveProperty(
      'start_line',
    );
    expect(
      buildInlineComment(finding({ line: 10, endLine: 9 }), chunk([9, 10])),
    ).not.toHaveProperty('start_line');
  });

  it('puts severity, confidence, message, suggestion and the marker in the body', () => {
    const comment = buildInlineComment(
      finding({ severity: 'error', confidence: 'medium', suggestion: 'Guard the value.' }),
      chunk([10]),
    );
    expect(comment.body).toContain('**ERROR · medium confidence**');
    expect(comment.body).toContain('Potential null dereference');
    expect(comment.body).toContain('Suggested change: Guard the value.');
    expect(comment.body).toContain(REVIEW_MARKER);
  });
});

describe('ReviewFindingSchema endLine', () => {
  it('accepts an optional positive endLine and rejects zero', () => {
    const base = {
      file: 'src/client.ts',
      line: 10,
      severity: 'warning',
      confidence: 'high',
      message: 'Potential null dereference',
    };
    expect(ReviewFindingSchema.parse({ ...base, endLine: 12 }).endLine).toBe(12);
    expect(ReviewFindingSchema.parse(base).endLine).toBeUndefined();
    expect(() => ReviewFindingSchema.parse({ ...base, endLine: 0 })).toThrow();
  });
});

describe('buildReviewBody', () => {
  it('summarises the review with the marker and the advisory note', () => {
    const body = buildReviewBody({
      reviewedFiles: 8,
      totalFiles: 12,
      models: 'deepseek-v4.1-flash:cloud (8 files)',
      estimatedInputTokens: 8005,
      findingCount: 5,
      inlineCount: 5,
    });
    expect(body.startsWith(REVIEW_MARKER)).toBe(true);
    expect(body).toContain('Reviewed **8/12** changed-file diffs.');
    expect(body).toContain('Inline comments are on the changed lines they refer to (5).');
    expect(body).toContain('Advisory only.');
    expect(body).not.toContain('could not be anchored');
  });

  it('lists findings that could not be anchored inline', () => {
    const body = buildReviewBody({
      reviewedFiles: 1,
      totalFiles: 1,
      models: 'm (1 files)',
      estimatedInputTokens: 10,
      findingCount: 1,
      inlineCount: 0,
      unanchoredList: '- **[WARNING / HIGH]** src/client.ts:10 - Potential null dereference',
    });
    expect(body).toContain('could not be anchored to a changed line');
    expect(body).toContain('src/client.ts:10 - Potential null dereference');
    expect(body).not.toContain('Inline comments are on');
  });
});

describe('renderFindingList', () => {
  it('reports the empty case in words', () => {
    expect(renderFindingList([])).toContain('No high- or medium-confidence');
  });

  it('renders a range as first-last lines', () => {
    const text = renderFindingList([finding({ line: 10, endLine: 12 })]);
    expect(text).toContain('src/client.ts:10-12');
  });
});

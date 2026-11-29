import type { DiffChunk } from './diff-parser.js';
import type { ReviewFinding } from './schemas.js';

/** Hidden marker that identifies comments and reviews created by this agent. */
export const REVIEW_MARKER = '<!-- ollama-ci-agent-review -->';

/**
 * A pull request review comment, in the shape the GitHub REST API expects.
 * Single-line comments set `line` and `side`. Multi-line comments also set
 * `start_line` and `start_side`, and `line` is then the last line of the range.
 */
export interface InlineReviewComment {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

function isContiguousAddedRange(
  validLines: ReadonlySet<number>,
  start: number,
  end: number,
): boolean {
  for (let line = start; line <= end; line++) {
    if (!validLines.has(line)) return false;
  }
  return true;
}

function findingBody(finding: ReviewFinding): string {
  const severity = finding.severity.toUpperCase();
  const suggestion = finding.suggestion ? `\n\nSuggested change: ${finding.suggestion}` : '';
  return `**${severity} · ${finding.confidence} confidence**\n\n${finding.message}${suggestion}\n\n${REVIEW_MARKER}`;
}

/**
 * Anchors a finding to the diff. A range is used only when every line in it is an
 * added line of this file. Otherwise the comment falls back to the first line. A
 * range that GitHub cannot anchor would reject the whole review.
 */
export function buildInlineComment(finding: ReviewFinding, chunk: DiffChunk): InlineReviewComment {
  const body = findingBody(finding);
  const end = finding.endLine;
  if (
    end !== undefined &&
    end > finding.line &&
    isContiguousAddedRange(chunk.validLines, finding.line, end)
  ) {
    return {
      path: finding.file,
      start_line: finding.line,
      start_side: 'RIGHT',
      line: end,
      side: 'RIGHT',
      body,
    };
  }
  return { path: finding.file, line: finding.line, side: 'RIGHT', body };
}

/** A plain list of findings, used when findings cannot be anchored inline. */
export function renderFindingList(findings: readonly ReviewFinding[]): string {
  if (findings.length === 0) {
    return 'No high- or medium-confidence actionable findings were identified in the reviewed diff.';
  }
  return findings
    .map((finding) => {
      const location = `${finding.file}:${finding.line}${finding.endLine ? `-${finding.endLine}` : ''}`;
      const suggestion = finding.suggestion ? `\n  - Suggested change: ${finding.suggestion}` : '';
      return `- **[${finding.severity.toUpperCase()} / ${finding.confidence.toUpperCase()}]** ${location} - ${finding.message}${suggestion}`;
    })
    .join('\n');
}

export interface ReviewBodyInput {
  reviewedFiles: number;
  totalFiles: number;
  models: string;
  estimatedInputTokens: number;
  findingCount: number;
  inlineCount: number;
  /** Set only when the findings could not be posted inline. */
  unanchoredList?: string;
}

/** The review body: a short summary, plus any findings that could not be anchored inline. */
export function buildReviewBody(input: ReviewBodyInput): string {
  const lines = [
    REVIEW_MARKER,
    '## Ollama Cloud PR Review',
    '',
    `Reviewed **${input.reviewedFiles}/${input.totalFiles}** changed-file diffs.`,
    `Models: ${input.models || 'none'}`,
    `Estimated input: **${input.estimatedInputTokens.toLocaleString()} tokens** (character-based estimate; not provider billing usage).`,
    `Findings: **${input.findingCount}** actionable observations; informational and low-confidence findings are suppressed.`,
  ];
  if (input.inlineCount > 0) {
    lines.push(`Inline comments are on the changed lines they refer to (${input.inlineCount}).`);
  }
  if (input.unanchoredList) {
    lines.push(
      '',
      'These findings could not be anchored to a changed line, so they are listed here:',
      '',
      input.unanchoredList,
    );
  }
  lines.push(
    '',
    '_Advisory only. Validate findings against the code and deterministic CI checks._',
  );
  return lines.join('\n');
}

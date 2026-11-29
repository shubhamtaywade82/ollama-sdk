import { Buffer } from 'node:buffer';
import { REVIEW_MARKER, type InlineReviewComment } from './review-comments.js';

const GITHUB_API = 'https://api.github.com';

interface RequestOpts {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function requestGitHub<T>(
  path: string,
  token: string,
  opts: RequestOpts = {},
): Promise<T> {
  const url = path.startsWith('http') ? path : `${GITHUB_API}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'ci-agent',
    ...opts.headers,
  };

  const init: RequestInit = {
    method: opts.method ?? 'GET',
    headers,
  };

  if (opts.body !== undefined) {
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, init);
  if (!res.ok) {
    const errorText = await res.text().catch(() => '');
    throw new Error(`GitHub API error ${res.status} on ${path}: ${errorText}`);
  }

  if (headers.Accept?.includes('vnd.github.diff')) {
    return (await res.text()) as unknown as T;
  }
  // 204 No Content (for example, a deleted comment) has no body to parse.
  if (res.status === 204) {
    return undefined as T;
  }
  return res.json() as Promise<T>;
}

export async function fetchPrDiff(repo: string, prNumber: number, token: string): Promise<string> {
  return requestGitHub<string>(`/repos/${repo}/pulls/${prNumber}`, token, {
    headers: { Accept: 'application/vnd.github.diff' },
  });
}

export type ReviewCommentPayload = InlineReviewComment;

export async function fetchPrHeadSha(
  repo: string,
  prNumber: number,
  token: string,
): Promise<string> {
  const pr = await requestGitHub<{ head?: { sha?: string } }>(
    `/repos/${repo}/pulls/${prNumber}`,
    token,
  );
  const sha = pr.head?.sha;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('Pull request head SHA is missing or malformed.');
  }
  return sha;
}

/**
 * Posts one pull request review with line-anchored comments. `commitId` pins the
 * review to the commit that was reviewed, so comments cannot land on a newer push.
 */
export async function postReview(
  repo: string,
  prNumber: number,
  body: string,
  comments: ReviewCommentPayload[],
  token: string,
  commitId?: string,
): Promise<{ id: number }> {
  const payload: Record<string, unknown> = {
    body,
    event: 'COMMENT', // Advisory only — never approve or request changes
    comments,
  };
  if (commitId !== undefined) {
    payload.commit_id = commitId;
  }
  return requestGitHub<{ id: number }>(`/repos/${repo}/pulls/${prNumber}/reviews`, token, {
    method: 'POST',
    body: payload,
  });
}

/**
 * Deletes inline comments this agent posted in earlier runs, so reruns do not stack
 * duplicates. Comments that belong to `keepReviewId` (the review just posted) stay.
 */
export async function deleteSupersededBotComments(
  repo: string,
  prNumber: number,
  keepReviewId: number,
  token: string,
): Promise<number> {
  const comments = await requestGitHub<
    Array<{
      id: number;
      body?: string;
      user?: { type?: string };
      pull_request_review_id?: number | null;
    }>
  >(`/repos/${repo}/pulls/${prNumber}/comments?per_page=100`, token);

  let deleted = 0;
  for (const comment of comments) {
    const isAgentComment =
      comment.user?.type === 'Bot' && comment.body?.includes(REVIEW_MARKER) === true;
    if (!isAgentComment || comment.pull_request_review_id === keepReviewId) continue;
    await requestGitHub(`/repos/${repo}/pulls/comments/${comment.id}`, token, {
      method: 'DELETE',
    });
    deleted += 1;
  }
  return deleted;
}

export async function createBranch(
  repo: string,
  branch: string,
  sha: string,
  token: string,
): Promise<void> {
  await requestGitHub(`/repos/${repo}/git/refs`, token, {
    method: 'POST',
    body: { ref: `refs/heads/${branch}`, sha },
  });
}

export async function updateBranchFile(
  repo: string,
  branch: string,
  filePath: string,
  content: string,
  message: string,
  token: string,
): Promise<void> {
  let fileSha: string | undefined;
  try {
    const existing = await requestGitHub<{ sha: string }>(
      `/repos/${repo}/contents/${filePath}?ref=${branch}`,
      token,
    );
    fileSha = existing.sha;
  } catch {
    // New file creation does not have an existing sha
  }

  await requestGitHub(`/repos/${repo}/contents/${filePath}`, token, {
    method: 'PUT',
    body: {
      message,
      content: Buffer.from(content).toString('base64'),
      branch,
      sha: fileSha,
    },
  });
}

export async function createDraftPr(
  repo: string,
  title: string,
  head: string,
  base: string,
  body: string,
  token: string,
): Promise<number> {
  const result = await requestGitHub<{ number: number }>(`/repos/${repo}/pulls`, token, {
    method: 'POST',
    body: { title, head, base, body, draft: true },
  });
  return result.number;
}

export async function upsertReviewSummary(
  repo: string,
  prNumber: number,
  body: string,
  token: string,
): Promise<void> {
  const marker = '<!-- ollama-ci-agent-review -->';
  const comments = await requestGitHub<
    Array<{ id: number; body?: string; user?: { type?: string } }>
  >(`/repos/${repo}/issues/${prNumber}/comments?per_page=100`, token);
  const existing = comments.find(
    (comment) => comment.body?.includes(marker) && comment.user?.type === 'Bot',
  );

  if (existing) {
    await requestGitHub(`/repos/${repo}/issues/comments/${existing.id}`, token, {
      method: 'PATCH',
      body: { body },
    });
    return;
  }

  await requestGitHub(`/repos/${repo}/issues/${prNumber}/comments`, token, {
    method: 'POST',
    body: { body },
  });
}

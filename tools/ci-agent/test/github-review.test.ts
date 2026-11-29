import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteSupersededBotComments, fetchPrHeadSha, postReview } from '../src/github.js';
import { REVIEW_MARKER } from '../src/review-comments.js';

afterEach(() => vi.unstubAllGlobals());

const SHA = 'a'.repeat(40);

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status });
}

function bodyOf(call: unknown[] | undefined): Record<string, unknown> {
  return JSON.parse(String((call?.[1] as RequestInit | undefined)?.body));
}

describe('postReview', () => {
  it('posts a COMMENT review pinned to the reviewed commit, with inline comments', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 99 }, 200));
    vi.stubGlobal('fetch', fetchMock);

    const comments = [{ path: 'a.ts', line: 3, side: 'RIGHT' as const, body: 'x' }];
    const review = await postReview('owner/repo', 7, 'summary', comments, 'token', SHA);

    expect(review).toEqual({ id: 99 });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.github.com/repos/owner/repo/pulls/7/reviews',
    );
    expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
      body: 'summary',
      event: 'COMMENT',
      comments,
      commit_id: SHA,
    });
  });

  it('omits commit_id when no commit is given', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 1 }, 200));
    vi.stubGlobal('fetch', fetchMock);

    await postReview('owner/repo', 7, 'summary', [], 'token');

    expect(bodyOf(fetchMock.mock.calls[0])).not.toHaveProperty('commit_id');
  });

  it('surfaces a 422 so the caller can fall back to a body-only review', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(new Response('line must be part of the diff', { status: 422 })),
    );

    await expect(postReview('owner/repo', 7, 's', [], 'token', SHA)).rejects.toThrow(
      'GitHub API error 422',
    );
  });
});

describe('fetchPrHeadSha', () => {
  it('returns the head commit of the pull request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ head: { sha: SHA } })));
    await expect(fetchPrHeadSha('owner/repo', 7, 'token')).resolves.toBe(SHA);
  });

  it('refuses a missing or malformed head sha', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ head: { sha: 'short' } })));
    await expect(fetchPrHeadSha('owner/repo', 7, 'token')).rejects.toThrow('malformed');
  });
});

describe('deleteSupersededBotComments', () => {
  it('deletes this agent’s comments from earlier reviews and keeps the current review', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json([
          // Earlier agent comment: deleted.
          {
            id: 1,
            body: `old ${REVIEW_MARKER}`,
            user: { type: 'Bot' },
            pull_request_review_id: 50,
          },
          // Comment of the review just posted: kept.
          {
            id: 2,
            body: `new ${REVIEW_MARKER}`,
            user: { type: 'Bot' },
            pull_request_review_id: 99,
          },
          // Human comment, even with the marker text: kept.
          {
            id: 3,
            body: `quoted ${REVIEW_MARKER}`,
            user: { type: 'User' },
            pull_request_review_id: 50,
          },
          // Bot comment without the marker, such as dependabot: kept.
          { id: 4, body: 'unrelated', user: { type: 'Bot' }, pull_request_review_id: 50 },
        ]),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const deleted = await deleteSupersededBotComments('owner/repo', 7, 99, 'token');

    expect(deleted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://api.github.com/repos/owner/repo/pulls/comments/1',
    );
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('DELETE');
  });
});

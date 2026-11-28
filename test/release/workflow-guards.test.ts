import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

/**
 * Structural guards on the release workflows. These parse the YAML rather than
 * grepping it, so a reformatted expression still gets checked. They protect
 * the publish-path invariants from ADR 0042: publish only from main, OIDC only,
 * and the publish job is the single holder of `id-token: write`.
 */

const WORKFLOW_DIR = resolve(import.meta.dirname, '../../.github/workflows');

interface Job {
  readonly if?: string;
  readonly uses?: string;
  readonly needs?: string | readonly string[];
  readonly permissions?: Readonly<Record<string, string>>;
  readonly steps?: readonly { readonly run?: string; readonly name?: string }[];
}

interface Workflow {
  readonly permissions?: Readonly<Record<string, string>>;
  readonly jobs: Readonly<Record<string, Job>>;
}

function readWorkflow(file: string): Workflow {
  return load(readFileSync(resolve(WORKFLOW_DIR, file), 'utf8')) as Workflow;
}

function publishJob(): Job {
  const job = readWorkflow('release-please.yml').jobs['publish'];
  if (!job) {
    throw new Error('release-please.yml has no publish job');
  }
  return job;
}

describe('release-please.yml publish job', () => {
  it('is gated on the main branch before any other condition (P2.1 ref guard)', () => {
    // Folded `>-` scalars join lines with single spaces, so the expression is one line.
    expect(publishJob().if).toMatch(
      /^always\(\) && !cancelled\(\) && github\.ref == 'refs\/heads\/main' &&/,
    );
  });

  it('still requires either a manual dispatch or a successful release creation', () => {
    const condition = publishJob().if ?? '';
    expect(condition).toContain("github.event_name == 'workflow_dispatch'");
    expect(condition).toContain("needs.release-please.result == 'success'");
    expect(condition).toContain("needs.release-please.outputs.release_created == 'true'");
  });

  it('delegates to the reusable publish workflow', () => {
    expect(publishJob().uses).toBe('./.github/workflows/publish.yml');
  });

  it('is the only job that requests an OIDC token', () => {
    const workflow = readWorkflow('release-please.yml');
    expect(workflow.permissions?.['id-token']).toBeUndefined();
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name !== 'publish') {
        expect(job.permissions?.['id-token'], `job ${name}`).toBeUndefined();
      }
    }
    expect(publishJob().permissions?.['id-token']).toBe('write');
  });
});

describe('publish invariants across workflows', () => {
  const files = readdirSync(WORKFLOW_DIR).filter((file) => file.endsWith('.yml'));

  it('never references a long-lived npm token', () => {
    for (const file of files) {
      const text = readFileSync(resolve(WORKFLOW_DIR, file), 'utf8');
      expect(text, file).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN/);
    }
  });

  it('ci.yml package job runs the shared tarball verification', () => {
    const job = readWorkflow('ci.yml').jobs['package'];
    const runs = (job?.steps ?? []).map((step) => step.run ?? '');
    expect(runs).toContain('npm run verify:tarball');
  });
});

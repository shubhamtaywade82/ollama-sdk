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
  it('is gated on main, and the main check governs the whole condition (P2.1 ref guard)', () => {
    // An exact match, not a substring or prefix check. Folded `>-` scalars join lines
    // with single spaces, so the expression is one line. A top-level `||` or a regrouped
    // condition changes the string and fails this test.
    expect(publishJob().if).toBe(
      "always() && !cancelled() && github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || (needs.release-please.result == 'success' && needs.release-please.outputs.release_created == 'true'))",
    );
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

describe('CodeQL action pins', () => {
  // A split bump (init on one version, analyze on another) fails analysis with
  // "Loaded a configuration file for version X, but running version Y".
  it('uses one commit for every codeql-action step', () => {
    const refs: string[] = [];
    for (const file of readdirSync(WORKFLOW_DIR).filter((name) => name.endsWith('.yml'))) {
      const text = readFileSync(resolve(WORKFLOW_DIR, file), 'utf8');
      for (const match of text.matchAll(/uses:\s*github\/codeql-action\/[\w-]+@(\S+)/g)) {
        refs.push(match[1] ?? '');
      }
    }
    expect(refs.length).toBeGreaterThan(0);
    expect(new Set(refs).size).toBe(1);
  });

  it('groups codeql-action bumps in Dependabot', () => {
    const config = load(readFileSync(resolve(WORKFLOW_DIR, '../dependabot.yml'), 'utf8')) as {
      updates: { 'package-ecosystem': string; groups?: Record<string, { patterns: string[] }> }[];
    };
    const actions = config.updates.find(
      (update) => update['package-ecosystem'] === 'github-actions',
    );
    expect(actions?.groups?.['codeql-action']?.patterns).toContain('github/codeql-action/*');
  });
});

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');
const WORKFLOW_DIR = resolve(PROJECT_ROOT, '.github/workflows');

interface WorkflowStep {
  readonly uses?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly run?: string;
}

interface WorkflowJob {
  readonly permissions?: Readonly<Record<string, string>>;
  readonly steps?: readonly WorkflowStep[];
}

interface WorkflowDoc {
  readonly name?: string;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly jobs?: Readonly<Record<string, WorkflowJob>>;
}

interface PackageManifest {
  readonly scripts?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

const RETIRED_PATTERNS = [
  'tools/ci-agent',
  'test:ci-agent',
  'typecheck:ci-agent',
  'release-readiness.ts',
  '@nemesis-oss/nexum',
  'nexum ci-healer',
] as const;

function readText(relativePath: string): string {
  return readFileSync(resolve(PROJECT_ROOT, relativePath), 'utf8');
}

function readPackageManifest(): PackageManifest {
  return JSON.parse(readText('package.json')) as PackageManifest;
}

function workflowFiles(): readonly string[] {
  return readdirSync(WORKFLOW_DIR).filter((file) => file.endsWith('.yml'));
}

describe('CI-032: single CI authority (standalone ci-agent)', () => {
  it('removes the legacy tools/ci-agent implementation and retired healer/readiness entrypoints', () => {
    expect(existsSync(resolve(PROJECT_ROOT, 'tools/ci-agent'))).toBe(false);
    expect(existsSync(resolve(WORKFLOW_DIR, 'ai-release-readiness.yml'))).toBe(false);
    expect(existsSync(resolve(PROJECT_ROOT, 'AGENTS.md'))).toBe(false);
  });

  it('drops retired CI-agent scripts and Nexum healer dependencies from package.json', () => {
    const pkg = readPackageManifest();
    expect(pkg.scripts?.['test:ci-agent']).toBeUndefined();
    expect(pkg.scripts?.['typecheck:ci-agent']).toBeUndefined();

    for (const group of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]) {
      expect(group?.['@nemesis-oss/nexum']).toBeUndefined();
    }
  });

  it('contains no references to retired internal CI tools or Nexum CI Healer across workflows', () => {
    for (const file of workflowFiles()) {
      const content = readFileSync(resolve(WORKFLOW_DIR, file), 'utf8').toLowerCase();
      for (const pattern of RETIRED_PATTERNS) {
        expect(content, `${file} must not reference ${pattern}`).not.toContain(pattern);
      }
    }
  });

  it('routes ai-autofix.yml through standalone shubhamtaywade82/ci-agent/action mode: fix with read-only permissions', () => {
    const workflow = load(readText('.github/workflows/ai-autofix.yml')) as WorkflowDoc;
    expect(workflow.permissions?.['contents']).toBe('read');
    for (const [scope, level] of Object.entries(workflow.permissions ?? {})) {
      expect(level, `top-level permission ${scope}`).toBe('read');
    }

    const jobs = Object.values(workflow.jobs ?? {});
    for (const job of jobs) {
      for (const [scope, level] of Object.entries(job.permissions ?? {})) {
        expect(level, `job permission ${scope}`).toBe('read');
      }
    }

    const fixStep = jobs
      .flatMap((job) => job.steps ?? [])
      .find((step) => step.uses?.startsWith('shubhamtaywade82/ci-agent/action@'));

    expect(fixStep).toBeDefined();
    expect(fixStep?.with?.['mode']).toBe('fix');
    expect(fixStep?.with?.['config']).toBe('.nemesis/ci-agent.yml');
  });
});

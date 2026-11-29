import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SIZE_BUDGET,
  checkCleanTree,
  checkDistTag,
  checkEntryTargets,
  checkExpectedTag,
  checkManifestVersion,
  checkNotPublished,
  checkSecretLikePaths,
  checkSizeBudget,
  checkTarballLayout,
  collectEntryTargets,
  compareVersions,
  evaluateReleaseChecks,
  formatReport,
  parseCliArgs,
  parsePackOutput,
  parseVersion,
  queryRegistry,
  runReleaseCheck,
  type CheckResult,
  type CommandResult,
  type CommandRunner,
  type PackSummary,
  type RegistryState,
  type ReleaseInputs,
} from '../../scripts/release-check.js';

const ROOT = resolve(import.meta.dirname, '../..');
const realPackageJson = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as Record<
  string,
  unknown
>;
const realVersion = realPackageJson['version'] as string;

/** Every file the real manifest points at, plus the four root metadata files. */
function realTarballFiles(): string[] {
  const targets = collectEntryTargets(realPackageJson).map((target) => target.replace(/^\.\//, ''));
  return [...new Set([...targets, 'package.json', 'README.md', 'CHANGELOG.md', 'LICENSE'])];
}

function pack(files: readonly string[], overrides: Partial<PackSummary> = {}): PackSummary {
  return { packedBytes: 1_179_218, unpackedBytes: 5_115_980, files, ...overrides };
}

/**
 * A fixed fixture version. Deriving it from the repository made "every check passes"
 * depend on the repository being on a stable release, so it failed on a prerelease branch.
 */
const fixtureVersion = '1.0.0';
const okRegistry: RegistryState = { kind: 'ok', versionPublished: false, latestVersion: '0.0.1' };

function inputs(overrides: Partial<ReleaseInputs> = {}): ReleaseInputs {
  return {
    version: fixtureVersion,
    packageJson: realPackageJson,
    manifestVersion: fixtureVersion,
    pack: pack(realTarballFiles()),
    tag: 'latest',
    expectTag: undefined,
    registry: okRegistry,
    statusPorcelain: '',
    ...overrides,
  };
}

function statusOf(results: readonly CheckResult[], id: string): string | undefined {
  return results.find((check) => check.id === id)?.status;
}

describe('parseVersion and compareVersions', () => {
  it('orders prereleases by semver precedence', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let index = 0; index < ordered.length - 1; index++) {
      const lower = ordered[index] as string;
      const higher = ordered[index + 1] as string;
      expect(compareVersions(lower, higher)).toBe(-1);
      expect(compareVersions(higher, lower)).toBe(1);
    }
  });

  it('compares numeric components numerically, not as strings', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
    expect(compareVersions('1.27.1', '1.26.1')).toBe(1);
    expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
  });

  it('returns 0 for equal versions', () => {
    expect(compareVersions('1.27.1', '1.27.1')).toBe(0);
  });

  it('rejects anything that is not a semantic version', () => {
    expect(() => parseVersion('v1.2.3')).toThrow(/not a semantic version/);
    expect(() => parseVersion('1.2')).toThrow(/not a semantic version/);
    expect(() => parseVersion('01.2.3')).toThrow(/not a semantic version/);
  });

  it('rejects prerelease identifiers that SemVer forbids', () => {
    expect(() => parseVersion('1.0.0-01')).toThrow(/not a semantic version/);
    expect(() => parseVersion('1.0.0-alpha.01')).toThrow(/not a semantic version/);
    expect(() => parseVersion('1.0.0-a..b')).toThrow(/not a semantic version/);
    expect(() => parseVersion('1.0.0-a.')).toThrow(/not a semantic version/);
    expect(() => parseVersion('1.0.0-')).toThrow(/not a semantic version/);
  });

  it('accepts valid prerelease identifiers and build metadata', () => {
    expect(parseVersion('1.0.0-0').prerelease).toEqual(['0']);
    expect(parseVersion('1.0.0-0A.x-y').prerelease).toEqual(['0A', 'x-y']);
    expect(parseVersion('1.0.0-alpha.1+build.5').prerelease).toEqual(['alpha', '1']);
    expect(parseVersion('1.0.0+build.01').prerelease).toEqual([]);
    // A hyphen-only identifier is valid under the SemVer grammar.
    expect(parseVersion('1.0.0--').prerelease).toEqual(['-']);
  });
});

describe('C1 manifest version', () => {
  it('passes when package.json and the manifest agree', () => {
    expect(checkManifestVersion('1.27.2', '1.27.2').status).toBe('PASS');
  });

  it('fails when they disagree', () => {
    expect(checkManifestVersion('1.27.2', '1.27.1').status).toBe('FAIL');
  });

  it('fails when the manifest has no root entry', () => {
    expect(checkManifestVersion('1.27.2', undefined).status).toBe('FAIL');
  });
});

describe('C2 expected tag', () => {
  it('skips when no tag is expected (manual run)', () => {
    expect(checkExpectedTag('1.27.1', undefined).status).toBe('SKIP');
  });

  it('passes for the matching v-prefixed tag', () => {
    expect(checkExpectedTag('1.27.1', 'v1.27.1').status).toBe('PASS');
  });

  it('fails for a different version and for a bare version', () => {
    expect(checkExpectedTag('1.27.1', 'v9.9.9').status).toBe('FAIL');
    expect(checkExpectedTag('1.27.1', '1.27.1').status).toBe('FAIL');
  });
});

describe('C3 not already published', () => {
  it('skips when the registry was not queried', () => {
    expect(checkNotPublished('1.27.1', { kind: 'offline' }).status).toBe('SKIP');
  });

  it('fails when the lookup itself failed (fail closed)', () => {
    const result = checkNotPublished('1.27.1', { kind: 'error', message: 'ENETUNREACH' });
    expect(result.status).toBe('FAIL');
    expect(result.message).toContain('ENETUNREACH');
  });

  it('fails when the exact version already exists', () => {
    const registry: RegistryState = { kind: 'ok', versionPublished: true, latestVersion: '1.27.1' };
    expect(checkNotPublished('1.27.1', registry).status).toBe('FAIL');
  });

  it('passes when the version is free', () => {
    expect(checkNotPublished('1.27.2', okRegistry).status).toBe('PASS');
  });
});

describe('C4 dist-tag safety', () => {
  const current: RegistryState = { kind: 'ok', versionPublished: false, latestVersion: '1.27.1' };

  it('refuses a prerelease on latest', () => {
    expect(checkDistTag('1.28.0-beta.0', 'latest', current).status).toBe('FAIL');
  });

  it('allows a prerelease on a non-latest tag', () => {
    expect(checkDistTag('1.28.0-beta.0', 'next', current).status).toBe('PASS');
    expect(checkDistTag('1.28.0-beta.0', 'beta', current).status).toBe('PASS');
  });

  it('refuses a latest publish that would demote the current latest', () => {
    expect(checkDistTag('1.26.1', 'latest', current).status).toBe('FAIL');
  });

  it('refuses a latest publish equal to the current latest', () => {
    expect(checkDistTag('1.27.1', 'latest', current).status).toBe('FAIL');
  });

  it('passes a forward latest publish', () => {
    expect(checkDistTag('1.27.2', 'latest', current).status).toBe('PASS');
  });

  it('passes a first publish when no latest exists', () => {
    const first: RegistryState = { kind: 'ok', versionPublished: false, latestVersion: null };
    expect(checkDistTag('0.1.0', 'latest', first).status).toBe('PASS');
  });

  it('skips the demotion comparison offline, but still refuses prerelease-to-latest', () => {
    expect(checkDistTag('1.27.2', 'latest', { kind: 'offline' }).status).toBe('SKIP');
    expect(checkDistTag('1.28.0-beta.0', 'latest', { kind: 'offline' }).status).toBe('FAIL');
  });

  it('fails when the registry lookup errored', () => {
    const errored: RegistryState = { kind: 'error', message: 'timeout' };
    expect(checkDistTag('1.27.2', 'latest', errored).status).toBe('FAIL');
  });
});

describe('C5 tarball layout', () => {
  it('accepts dist/ files and the four root metadata files', () => {
    expect(checkTarballLayout(realTarballFiles()).status).toBe('PASS');
  });

  it('rejects source files that leak into the tarball', () => {
    const result = checkTarballLayout([...realTarballFiles(), 'src/index.ts']);
    expect(result.status).toBe('FAIL');
    expect(result.message).toContain('src/index.ts');
  });

  it('rejects an empty dist/ entry name and unknown root files', () => {
    expect(checkTarballLayout(['dist/', 'notes.txt']).status).toBe('FAIL');
  });
});

describe('C6 entry targets', () => {
  it('collects main, module, types, exports and typesVersions targets', () => {
    const targets = collectEntryTargets(realPackageJson);
    expect(targets).toContain('./dist/index.cjs');
    expect(targets).toContain('./dist/index.js');
    expect(targets).toContain('./dist/index.d.ts');
    expect(targets).toContain('dist/mcp-stdio.d.ts');
  });

  it('passes when every declared target is in the tarball', () => {
    expect(checkEntryTargets(realPackageJson, realTarballFiles()).status).toBe('PASS');
  });

  it('fails and names the missing file when the CJS entry is removed', () => {
    const files = realTarballFiles().filter((file) => file !== 'dist/index.cjs');
    const result = checkEntryTargets(realPackageJson, files);
    expect(result.status).toBe('FAIL');
    expect(result.message).toContain('dist/index.cjs');
  });

  it('fails closed on wildcard targets it cannot verify', () => {
    const withWildcard = { exports: { './*': './dist/*.js' } };
    expect(checkEntryTargets(withWildcard, realTarballFiles()).status).toBe('FAIL');
  });
});

describe('C7 size budget', () => {
  it('passes the measured 1.27.1 tarball', () => {
    expect(checkSizeBudget(pack(realTarballFiles())).status).toBe('PASS');
  });

  it('fails when the packed size exceeds the budget', () => {
    const result = checkSizeBudget(
      pack(realTarballFiles(), { packedBytes: SIZE_BUDGET.packedBytes + 1 }),
    );
    expect(result.status).toBe('FAIL');
    expect(result.message).toContain('packed');
  });

  it('fails when the unpacked size exceeds the budget', () => {
    const result = checkSizeBudget(
      pack(realTarballFiles(), { unpackedBytes: SIZE_BUDGET.unpackedBytes + 1 }),
    );
    expect(result.status).toBe('FAIL');
    expect(result.message).toContain('unpacked');
  });

  it('treats exactly-at-budget as a pass', () => {
    const result = checkSizeBudget(
      pack(realTarballFiles(), {
        packedBytes: SIZE_BUDGET.packedBytes,
        unpackedBytes: SIZE_BUDGET.unpackedBytes,
      }),
    );
    expect(result.status).toBe('PASS');
  });
});

describe('C8 secret-like paths', () => {
  it('passes ordinary dist files', () => {
    expect(checkSecretLikePaths(realTarballFiles()).status).toBe('PASS');
  });

  it.each([
    'dist/.env',
    'dist/.env.production',
    'dist/credentials.json',
    'dist/server.key',
    'dist/cert.pem',
    '.npmrc',
  ])('fails for %s', (file) => {
    expect(checkSecretLikePaths([...realTarballFiles(), file]).status).toBe('FAIL');
  });
});

describe('C9 clean working tree', () => {
  it('skips in CI mode (undefined status)', () => {
    expect(checkCleanTree(undefined).status).toBe('SKIP');
  });

  it('passes for an empty status', () => {
    expect(checkCleanTree('').status).toBe('PASS');
  });

  it('fails and lists uncommitted changes', () => {
    const result = checkCleanTree(' M src/index.ts\n?? scratch.txt\n');
    expect(result.status).toBe('FAIL');
    expect(result.message).toContain('2 uncommitted');
  });
});

describe('evaluateReleaseChecks', () => {
  it('passes every check for a clean, unpublished, forward release', () => {
    const results = evaluateReleaseChecks(inputs({ expectTag: `v${fixtureVersion}` }));
    expect(results.map((check) => check.id)).toEqual([
      'C1',
      'C2',
      'C3',
      'C4',
      'C5',
      'C6',
      'C7',
      'C8',
      'C9',
    ]);
    expect(results.filter((check) => check.status === 'FAIL')).toEqual([]);
  });

  it('reports only C1 when the manifest disagrees (A2)', () => {
    const failed = evaluateReleaseChecks(inputs({ manifestVersion: '0.0.1' }))
      .filter((check) => check.status === 'FAIL')
      .map((check) => check.id);
    expect(failed).toEqual(['C1']);
  });

  it('reports C3 when the version already exists (A4)', () => {
    const results = evaluateReleaseChecks(
      inputs({ registry: { kind: 'ok', versionPublished: true, latestVersion: fixtureVersion } }),
    );
    expect(statusOf(results, 'C3')).toBe('FAIL');
  });

  it('reports C4 for a prerelease sent to latest (A5)', () => {
    const results = evaluateReleaseChecks(
      inputs({
        version: '1.28.0-beta.0',
        manifestVersion: '1.28.0-beta.0',
        packageJson: { ...realPackageJson, version: '1.28.0-beta.0' },
      }),
    );
    expect(statusOf(results, 'C4')).toBe('FAIL');
  });
});

describe('parseCliArgs', () => {
  it('defaults to the latest tag with every registry and tree check enabled', () => {
    expect(parseCliArgs([])).toEqual({
      tag: 'latest',
      expectTag: undefined,
      offline: false,
      ci: false,
    });
  });

  it('parses --expect-tag, --tag, --offline and --ci', () => {
    expect(
      parseCliArgs(['--tag', 'next', '--expect-tag', 'v1.28.0-beta.0', '--offline', '--ci']),
    ).toEqual({ tag: 'next', expectTag: 'v1.28.0-beta.0', offline: true, ci: true });
  });

  it('treats an empty --expect-tag (unset CI variable) as no expectation', () => {
    expect(parseCliArgs(['--expect-tag', '']).expectTag).toBeUndefined();
  });

  it('rejects unknown flags', () => {
    expect(() => parseCliArgs(['--publish'])).toThrow(/unknown argument/);
  });

  it('rejects a flag missing its value', () => {
    expect(() => parseCliArgs(['--tag'])).toThrow(/requires a value/);
    expect(() => parseCliArgs(['--expect-tag', '--ci'])).toThrow(/requires a value/);
  });

  it('rejects dist-tags outside the publish.yml grammar', () => {
    expect(() => parseCliArgs(['--tag', 'latest;rm -rf /'])).toThrow(/invalid dist-tag/);
  });
});

describe('parsePackOutput', () => {
  const sample = JSON.stringify([
    {
      name: '@nemesis-oss/ollama-sdk',
      version: '1.27.1',
      size: 1179218,
      unpackedSize: 5115980,
      files: [
        { path: 'dist/index.js', size: 10, mode: 420 },
        { path: 'package.json', size: 5, mode: 420 },
      ],
    },
  ]);

  it('extracts sizes and file paths', () => {
    expect(parsePackOutput(sample)).toEqual({
      packedBytes: 1179218,
      unpackedBytes: 5115980,
      files: ['dist/index.js', 'package.json'],
    });
  });

  it('rejects an empty array, a malformed entry and non-JSON output', () => {
    expect(() => parsePackOutput('[]')).toThrow();
    expect(() => parsePackOutput('[{"size":1}]')).toThrow();
    expect(() => parsePackOutput('CLI Building entry: ...')).toThrow();
  });
});

describe('queryRegistry', () => {
  function fakeRegistry(responses: Record<string, CommandResult>): CommandRunner {
    return (_file, args) => {
      const key = args.join(' ');
      const response = responses[key];
      if (!response) {
        throw new Error(`unexpected command: ${key}`);
      }
      return response;
    };
  }

  const notFound: CommandResult = { status: 1, stdout: '', stderr: 'npm error code E404' };

  it('reports a free version and the current latest', () => {
    const run = fakeRegistry({
      'view @nemesis-oss/ollama-sdk@1.27.2 version --json': notFound,
      'view @nemesis-oss/ollama-sdk dist-tags --json': {
        status: 0,
        stdout: '{ "latest": "1.27.1" }',
        stderr: '',
      },
    });
    expect(queryRegistry('@nemesis-oss/ollama-sdk', '1.27.2', run)).toEqual({
      kind: 'ok',
      versionPublished: false,
      latestVersion: '1.27.1',
    });
  });

  it('reports an existing version', () => {
    const run = fakeRegistry({
      'view @nemesis-oss/ollama-sdk@1.27.1 version --json': {
        status: 0,
        stdout: '"1.27.1"\n',
        stderr: '',
      },
      'view @nemesis-oss/ollama-sdk dist-tags --json': {
        status: 0,
        stdout: '{ "latest": "1.27.1" }',
        stderr: '',
      },
    });
    expect(queryRegistry('@nemesis-oss/ollama-sdk', '1.27.1', run)).toMatchObject({
      versionPublished: true,
    });
  });

  it('treats a wholly unknown package as unpublished with no latest', () => {
    const run = fakeRegistry({
      'view new-pkg@0.1.0 version --json': notFound,
      'view new-pkg dist-tags --json': notFound,
    });
    expect(queryRegistry('new-pkg', '0.1.0', run)).toEqual({
      kind: 'ok',
      versionPublished: false,
      latestVersion: null,
    });
  });

  it('returns an error (fail closed) on network failure', () => {
    const run = fakeRegistry({
      'view @nemesis-oss/ollama-sdk@1.27.2 version --json': {
        status: 1,
        stdout: '',
        stderr: 'npm error code ENETUNREACH',
      },
    });
    expect(queryRegistry('@nemesis-oss/ollama-sdk', '1.27.2', run).kind).toBe('error');
  });

  it('returns an error (fail closed) when dist-tags output is malformed', () => {
    const run = fakeRegistry({
      'view @nemesis-oss/ollama-sdk@1.27.2 version --json': notFound,
      'view @nemesis-oss/ollama-sdk dist-tags --json': {
        status: 0,
        stdout: '"1.27.1"',
        stderr: '',
      },
    });
    expect(queryRegistry('@nemesis-oss/ollama-sdk', '1.27.2', run).kind).toBe('error');
  });
});

describe('runReleaseCheck with the real repository layout', () => {
  /** Fake runner: real package.json and manifest on disk, canned npm pack and git output. */
  function fakeToolchain(options: {
    packFiles?: readonly string[];
    status?: string;
    view?: CommandResult;
  }): CommandRunner {
    return (file, args) => {
      if (file === 'npm' && args[0] === 'pack') {
        const files = options.packFiles ?? realTarballFiles();
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              name: '@nemesis-oss/ollama-sdk',
              version: realVersion,
              size: 1179218,
              unpackedSize: 5115980,
              files: files.map((path) => ({ path, size: 1, mode: 420 })),
            },
          ]),
          stderr: '',
        };
      }
      if (file === 'npm' && args[0] === 'view') {
        if (args.includes('dist-tags')) {
          return { status: 1, stdout: '', stderr: 'npm error code E404' };
        }
        return options.view ?? { status: 1, stdout: '', stderr: 'npm error code E404' };
      }
      if (file === 'git' && args[0] === 'status') {
        return { status: 0, stdout: options.status ?? '', stderr: '' };
      }
      throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
    };
  }

  it('passes offline on a non-latest tag with C3 skipped and no failures', () => {
    // Tag next, so the result does not depend on whether the repository version is a
    // prerelease. A prerelease on latest is covered by the C4 unit tests.
    const results = runReleaseCheck(
      { tag: 'next', expectTag: undefined, offline: true, ci: false },
      ROOT,
      fakeToolchain({}),
    );
    expect(results.filter((check) => check.status === 'FAIL')).toEqual([]);
    expect(statusOf(results, 'C3')).toBe('SKIP');
    expect(statusOf(results, 'C4')).toBe('PASS');
  });

  it('fails C9 when the tree is dirty and CI mode is off', () => {
    const results = runReleaseCheck(
      { tag: 'latest', expectTag: undefined, offline: true, ci: false },
      ROOT,
      fakeToolchain({ status: ' M package.json\n' }),
    );
    expect(statusOf(results, 'C9')).toBe('FAIL');
  });

  it('packs with flags that keep npm build logs off stdout (regression)', () => {
    const seen: string[][] = [];
    const recording: CommandRunner = (file, args) => {
      if (file === 'npm' && args[0] === 'pack') {
        seen.push([...args]);
      }
      return fakeToolchain({})(file, args);
    };
    runReleaseCheck(
      { tag: 'latest', expectTag: undefined, offline: true, ci: true },
      ROOT,
      recording,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(
      expect.arrayContaining(['--json', '--dry-run', '--foreground-scripts=false']),
    );
  });

  it('does not query git in CI mode', () => {
    const results = runReleaseCheck(
      { tag: 'latest', expectTag: undefined, offline: true, ci: true },
      ROOT,
      fakeToolchain({ status: ' M package.json\n' }),
    );
    expect(statusOf(results, 'C9')).toBe('SKIP');
  });

  it('fails when a stray file reaches the tarball', () => {
    const results = runReleaseCheck(
      { tag: 'latest', expectTag: undefined, offline: true, ci: true },
      ROOT,
      fakeToolchain({ packFiles: [...realTarballFiles(), 'src/secret-config.ts'] }),
    );
    expect(statusOf(results, 'C5')).toBe('FAIL');
  });

  it('fails C3 against a registry that already has the version', () => {
    const results = runReleaseCheck(
      { tag: 'latest', expectTag: undefined, offline: false, ci: true },
      ROOT,
      fakeToolchain({
        view: { status: 0, stdout: `"${realVersion}"`, stderr: '' },
      }),
    );
    expect(statusOf(results, 'C3')).toBe('FAIL');
  });
});

describe('formatReport', () => {
  it('summarises a passing run', () => {
    const text = formatReport([
      { id: 'C1', name: 'x', status: 'PASS', message: 'ok' },
      { id: 'C2', name: 'y', status: 'SKIP', message: 'n/a' },
    ]);
    expect(text).toContain('[PASS] C1 x: ok');
    expect(text.endsWith('release check passed')).toBe(true);
  });

  it('counts failures in the summary line', () => {
    const text = formatReport([
      { id: 'C1', name: 'x', status: 'FAIL', message: 'bad' },
      { id: 'C3', name: 'y', status: 'FAIL', message: 'bad' },
    ]);
    expect(text.endsWith('release check FAILED (2 checks)')).toBe(true);
  });
});

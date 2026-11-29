/**
 * Read-only release preflight for the npm package.
 *
 * Runs the release-safety checks that the publish workflow depends on, so the
 * same decision can be reproduced locally before a release and in CI before
 * publishing. It never publishes and never bumps a version. It does not edit
 * tracked files.
 *
 * Side effect to know about: `npm pack` runs the `prepare` script (a build) even
 * with `--ignore-scripts` (npm 10.9.9, verified by the dist/ mtime). The check
 * therefore rebuilds the gitignored dist/ so the layout it inspects is the one
 * built from the current source.
 *
 *   npm run release:check
 *   npm run release:check -- --offline
 *   npm run release:check -- --ci --expect-tag v1.27.2 --tag latest
 *
 * Exit code 0 when no check fails (PASS or SKIP only), 1 otherwise.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

/**
 * Budgets are deliberately set with headroom over the measured 1.27.1 tarball
 * (1,179,218 packed / 5,115,980 unpacked bytes). Raise them on purpose, never
 * silently: a jump here is the signal that the shipped surface grew.
 */
export const SIZE_BUDGET = {
  packedBytes: 1_500_000,
  unpackedBytes: 6_500_000,
} as const;

/** Files allowed at the tarball root. Everything else must live under dist/. */
const ROOT_ALLOWLIST: ReadonlySet<string> = new Set([
  'package.json',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
]);

/** Same grammar publish.yml enforces before it calls `npm publish`. */
const DIST_TAG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const SECRET_PATH_PATTERN =
  /(^|\/)(\.env(\..*)?|\.npmrc|credentials[^/]*|[^/]*\.(pem|key|p12|pfx))$/i;

/**
 * Semantic Version 2.0.0. A prerelease is one or more dot-separated identifiers.
 * A numeric identifier has no leading zero, and no identifier is empty. Build
 * metadata is dot-separated, non-empty identifiers. A hyphen-only identifier
 * such as `1.0.0--` is valid under the spec, so it is accepted.
 */
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** npm reports a missing package or version as E404 / "No match found". */
const NOT_FOUND_PATTERN = /E404|No match found|404 Not Found/i;

export type CheckStatus = 'PASS' | 'FAIL' | 'SKIP';

export interface CheckResult {
  readonly id: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly message: string;
}

export interface PackSummary {
  readonly packedBytes: number;
  readonly unpackedBytes: number;
  readonly files: readonly string[];
}

export type RegistryState =
  | { readonly kind: 'offline' }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'ok';
      readonly versionPublished: boolean;
      /** `null` when the package has no `latest` tag (first publish). */
      readonly latestVersion: string | null;
    };

export interface CommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (file: string, args: readonly string[]) => CommandResult;

export interface CliOptions {
  readonly tag: string;
  /** Tag the release is expected to carry, e.g. `v1.27.2`. Undefined skips C2. */
  readonly expectTag: string | undefined;
  readonly offline: boolean;
  /** CI mode skips C9, because the tree is expected to hold build output. */
  readonly ci: boolean;
}

export interface ReleaseInputs {
  readonly version: string;
  readonly packageJson: Readonly<Record<string, unknown>>;
  readonly manifestVersion: string | undefined;
  readonly pack: PackSummary;
  readonly tag: string;
  readonly expectTag: string | undefined;
  readonly registry: RegistryState;
  /** `git status --porcelain` output, or undefined when C9 is skipped. */
  readonly statusPorcelain: string | undefined;
}

const PackOutputSchema = z
  .array(
    z.looseObject({
      size: z.number().nonnegative(),
      unpackedSize: z.number().nonnegative(),
      files: z.array(z.looseObject({ path: z.string() })),
    }),
  )
  .length(1);

const NameVersionSchema = z.looseObject({ name: z.string(), version: z.string() });
const StringRecordSchema = z.record(z.string(), z.string());

function result(id: string, name: string, status: CheckStatus, message: string): CheckResult {
  return { id, name, status, message };
}

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export function parseVersion(raw: string): ParsedVersion {
  const match = SEMVER_PATTERN.exec(raw);
  if (!match) {
    throw new Error(`not a semantic version: "${raw}"`);
  }
  const [, major, minor, patch, prerelease] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease ? prerelease.split('.') : [],
  };
}

export function isPrerelease(raw: string): boolean {
  return parseVersion(raw).prerelease.length > 0;
}

/** Semver precedence (spec section 11). Returns -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (const key of ['major', 'minor', 'patch'] as const) {
    const delta = x[key] - y[key];
    if (delta !== 0) {
      return delta < 0 ? -1 : 1;
    }
  }
  if (x.prerelease.length === 0 && y.prerelease.length === 0) {
    return 0;
  }
  // A release outranks any prerelease of the same core version.
  if (x.prerelease.length === 0) {
    return 1;
  }
  if (y.prerelease.length === 0) {
    return -1;
  }
  const length = Math.max(x.prerelease.length, y.prerelease.length);
  for (let index = 0; index < length; index++) {
    const left = x.prerelease[index];
    const right = y.prerelease[index];
    if (left === undefined) {
      return -1;
    }
    if (right === undefined) {
      return 1;
    }
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const delta = Number(left) - Number(right);
      if (delta !== 0) {
        return delta < 0 ? -1 : 1;
      }
    } else if (leftNumeric) {
      return -1; // numeric identifiers sort before alphanumeric ones
    } else if (rightNumeric) {
      return 1;
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

/** C1: the version being published is the version release-please recorded. */
export function checkManifestVersion(
  version: string,
  manifestVersion: string | undefined,
): CheckResult {
  const name = 'version matches release manifest';
  if (manifestVersion === undefined) {
    return result('C1', name, 'FAIL', 'no "." entry in .release-please-manifest.json');
  }
  if (manifestVersion !== version) {
    return result(
      'C1',
      name,
      'FAIL',
      `package.json is ${version} but the release manifest is ${manifestVersion}`,
    );
  }
  return result('C1', name, 'PASS', `package.json and manifest agree on ${version}`);
}

/** C2: a release tag, when supplied, names exactly this version. */
export function checkExpectedTag(version: string, expectTag: string | undefined): CheckResult {
  const name = 'release tag matches package version';
  if (expectTag === undefined) {
    return result('C2', name, 'SKIP', 'no --expect-tag given (manual run)');
  }
  const expected = `v${version}`;
  if (expectTag !== expected) {
    return result('C2', name, 'FAIL', `tag ${expectTag} does not match ${expected}`);
  }
  return result('C2', name, 'PASS', `tag ${expectTag} matches the package version`);
}

/** C3: npm rejects re-publishing an existing version, so catch it before the build. */
export function checkNotPublished(version: string, registry: RegistryState): CheckResult {
  const name = 'version not already on the registry';
  if (registry.kind === 'offline') {
    return result('C3', name, 'SKIP', 'registry not queried (--offline)');
  }
  if (registry.kind === 'error') {
    return result('C3', name, 'FAIL', `registry lookup failed: ${registry.message}`);
  }
  if (registry.versionPublished) {
    return result('C3', name, 'FAIL', `${version} is already published`);
  }
  return result('C3', name, 'PASS', `${version} is not on the registry`);
}

/**
 * C4: dist-tag safety. A prerelease never takes `latest`, and a `latest`
 * publish must move forward, so a stale branch cannot demote the current release.
 */
export function checkDistTag(version: string, tag: string, registry: RegistryState): CheckResult {
  const name = 'dist-tag safe for this version';
  if (tag === 'latest' && isPrerelease(version)) {
    return result('C4', name, 'FAIL', `prerelease ${version} cannot be published to latest`);
  }
  if (tag !== 'latest') {
    return result('C4', name, 'PASS', `tag "${tag}" does not move latest`);
  }
  if (registry.kind === 'offline') {
    return result('C4', name, 'SKIP', 'latest comparison needs the registry (--offline)');
  }
  if (registry.kind === 'error') {
    return result('C4', name, 'FAIL', `registry lookup failed: ${registry.message}`);
  }
  if (registry.latestVersion === null) {
    return result('C4', name, 'PASS', 'no current latest (first publish)');
  }
  if (compareVersions(version, registry.latestVersion) <= 0) {
    return result(
      'C4',
      name,
      'FAIL',
      `${version} is not greater than the current latest ${registry.latestVersion}; publishing it would demote latest`,
    );
  }
  return result('C4', name, 'PASS', `${version} is greater than the current latest`);
}

/** C5: the tarball contains only dist/ plus the four root metadata files. */
export function checkTarballLayout(files: readonly string[]): CheckResult {
  const name = 'tarball contains only the allowed files';
  const offenders = files.filter(
    (file) =>
      !(file.startsWith('dist/') && file.length > 'dist/'.length) && !ROOT_ALLOWLIST.has(file),
  );
  if (offenders.length > 0) {
    return result(
      'C5',
      name,
      'FAIL',
      `unexpected files: ${offenders.slice(0, 10).join(', ')}${offenders.length > 10 ? ', ...' : ''}`,
    );
  }
  return result('C5', name, 'PASS', `${files.length} files, all allowed`);
}

function collectStrings(node: unknown, into: string[]): void {
  if (typeof node === 'string') {
    into.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) {
      collectStrings(item, into);
    }
  } else if (node !== null && typeof node === 'object') {
    for (const value of Object.values(node)) {
      collectStrings(value, into);
    }
  }
}

/** Every path the manifest asks consumers to load or type-check. */
export function collectEntryTargets(packageJson: Readonly<Record<string, unknown>>): string[] {
  const targets: string[] = [];
  for (const key of ['main', 'module', 'types']) {
    const value = packageJson[key];
    if (typeof value === 'string') {
      targets.push(value);
    }
  }
  collectStrings(packageJson['exports'], targets);
  collectStrings(packageJson['typesVersions'], targets);
  return targets;
}

/** C6: every entry point the manifest declares exists in the tarball. */
export function checkEntryTargets(
  packageJson: Readonly<Record<string, unknown>>,
  files: readonly string[],
): CheckResult {
  const name = 'every declared entry point is in the tarball';
  const targets = [
    ...new Set(collectEntryTargets(packageJson).map((target) => target.replace(/^\.\//, ''))),
  ];
  const wildcards = targets.filter((target) => target.includes('*'));
  if (wildcards.length > 0) {
    return result(
      'C6',
      name,
      'FAIL',
      `wildcard targets are not verified by this check: ${wildcards.join(', ')}`,
    );
  }
  const present = new Set(files);
  const missing = targets.filter((target) => !present.has(target));
  if (missing.length > 0) {
    return result('C6', name, 'FAIL', `missing from tarball: ${missing.join(', ')}`);
  }
  return result('C6', name, 'PASS', `${targets.length} entry targets present`);
}

/** C7: the tarball stays inside the size budget. */
export function checkSizeBudget(
  pack: PackSummary,
  budget: typeof SIZE_BUDGET = SIZE_BUDGET,
): CheckResult {
  const name = 'tarball within size budget';
  const problems: string[] = [];
  if (pack.packedBytes > budget.packedBytes) {
    problems.push(`packed ${pack.packedBytes} B exceeds ${budget.packedBytes} B`);
  }
  if (pack.unpackedBytes > budget.unpackedBytes) {
    problems.push(`unpacked ${pack.unpackedBytes} B exceeds ${budget.unpackedBytes} B`);
  }
  if (problems.length > 0) {
    return result('C7', name, 'FAIL', problems.join('; '));
  }
  return result(
    'C7',
    name,
    'PASS',
    `packed ${pack.packedBytes} B (budget ${budget.packedBytes}), unpacked ${pack.unpackedBytes} B (budget ${budget.unpackedBytes})`,
  );
}

/** C8: no credential-shaped file is in the tarball. */
export function checkSecretLikePaths(files: readonly string[]): CheckResult {
  const name = 'no secret-like files in the tarball';
  const hits = files.filter((file) => SECRET_PATH_PATTERN.test(file));
  if (hits.length > 0) {
    return result('C8', name, 'FAIL', `secret-like paths: ${hits.join(', ')}`);
  }
  return result('C8', name, 'PASS', 'none found');
}

/** C9: the release is built from committed source. */
export function checkCleanTree(statusPorcelain: string | undefined): CheckResult {
  const name = 'working tree is clean';
  if (statusPorcelain === undefined) {
    return result('C9', name, 'SKIP', 'skipped in --ci mode');
  }
  const lines = statusPorcelain.split('\n').filter((line) => line.trim() !== '');
  if (lines.length > 0) {
    const preview = lines.slice(0, 5).join('; ');
    return result('C9', name, 'FAIL', `${lines.length} uncommitted change(s): ${preview}`);
  }
  return result('C9', name, 'PASS', 'no uncommitted changes');
}

export function evaluateReleaseChecks(inputs: ReleaseInputs): CheckResult[] {
  return [
    checkManifestVersion(inputs.version, inputs.manifestVersion),
    checkExpectedTag(inputs.version, inputs.expectTag),
    checkNotPublished(inputs.version, inputs.registry),
    checkDistTag(inputs.version, inputs.tag, inputs.registry),
    checkTarballLayout(inputs.pack.files),
    checkEntryTargets(inputs.packageJson, inputs.pack.files),
    checkSizeBudget(inputs.pack),
    checkSecretLikePaths(inputs.pack.files),
    checkCleanTree(inputs.statusPorcelain),
  ];
}

export function parsePackOutput(stdout: string): PackSummary {
  const [entry] = PackOutputSchema.parse(JSON.parse(stdout));
  if (!entry) {
    throw new Error('npm pack returned no entry');
  }
  return {
    packedBytes: entry.size,
    unpackedBytes: entry.unpackedSize,
    files: entry.files.map((file) => file.path),
  };
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let tag = 'latest';
  let expectTag: string | undefined;
  let offline = false;
  let ci = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--offline') {
      offline = true;
    } else if (arg === '--ci') {
      ci = true;
    } else if (arg === '--tag' || arg === '--expect-tag') {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} requires a value`);
      }
      if (arg === '--tag') {
        tag = value;
      } else {
        expectTag = value.trim() === '' ? undefined : value.trim();
      }
    } else {
      throw new Error(`unknown argument: ${String(arg)}`);
    }
  }
  if (!DIST_TAG_PATTERN.test(tag)) {
    throw new Error(`invalid dist-tag "${tag}"`);
  }
  return { tag, expectTag, offline, ci };
}

/**
 * Reads `dist-tags` and the exact version in two `npm view` calls. Anything
 * other than "not found" or success is reported as an error, which fails
 * closed.
 */
export function queryRegistry(name: string, version: string, run: CommandRunner): RegistryState {
  const versionCall = run('npm', ['view', `${name}@${version}`, 'version', '--json']);
  let versionPublished: boolean;
  if (versionCall.status === 0) {
    versionPublished = versionCall.stdout.trim() !== '';
  } else if (NOT_FOUND_PATTERN.test(versionCall.stderr)) {
    versionPublished = false;
  } else {
    return {
      kind: 'error',
      message: versionCall.stderr.trim() || `npm view exited ${versionCall.status}`,
    };
  }

  const tagsCall = run('npm', ['view', name, 'dist-tags', '--json']);
  let latestVersion: string | null = null;
  if (tagsCall.status === 0) {
    try {
      const raw: unknown = tagsCall.stdout.trim() === '' ? {} : JSON.parse(tagsCall.stdout);
      latestVersion = StringRecordSchema.parse(raw).latest ?? null;
    } catch {
      return { kind: 'error', message: 'npm view dist-tags returned unparseable output' };
    }
  } else if (!NOT_FOUND_PATTERN.test(tagsCall.stderr)) {
    return {
      kind: 'error',
      message: tagsCall.stderr.trim() || `npm view exited ${tagsCall.status}`,
    };
  }

  return { kind: 'ok', versionPublished, latestVersion };
}

export function formatReport(results: readonly CheckResult[]): string {
  const lines = results.map(
    (check) => `[${check.status}] ${check.id} ${check.name}: ${check.message}`,
  );
  const failed = results.filter((check) => check.status === 'FAIL').length;
  lines.push(
    '',
    failed === 0
      ? 'release check passed'
      : `release check FAILED (${failed} check${failed === 1 ? '' : 's'})`,
  );
  return lines.join('\n');
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * `--foreground-scripts=false` keeps the build output of `prepare` off stdout.
 * Without it the JSON is preceded by tsup log lines and cannot be parsed.
 */
function runNpmPack(run: CommandRunner): PackSummary {
  const packed = run('npm', [
    'pack',
    '--dry-run',
    '--json',
    '--ignore-scripts',
    '--foreground-scripts=false',
  ]);
  if (packed.status !== 0) {
    throw new Error(`npm pack --dry-run failed: ${packed.stderr.trim()}`);
  }
  return parsePackOutput(packed.stdout);
}

function runGitStatus(run: CommandRunner): string {
  const status = run('git', ['status', '--porcelain']);
  if (status.status !== 0) {
    throw new Error(`git status failed: ${status.stderr.trim()}`);
  }
  return status.stdout;
}

/** Gathers the facts for every check, then evaluates them. Throws on any I/O failure. */
export function runReleaseCheck(
  options: CliOptions,
  root: string,
  run: CommandRunner,
): CheckResult[] {
  const packageJson = z
    .record(z.string(), z.unknown())
    .parse(readJsonFile(resolve(root, 'package.json')));
  const { name, version } = NameVersionSchema.parse(packageJson);
  parseVersion(version);
  const manifest = StringRecordSchema.parse(
    readJsonFile(resolve(root, '.release-please-manifest.json')),
  );
  const registry: RegistryState = options.offline
    ? { kind: 'offline' }
    : queryRegistry(name, version, run);

  return evaluateReleaseChecks({
    version,
    packageJson,
    manifestVersion: manifest['.'],
    pack: runNpmPack(run),
    tag: options.tag,
    expectTag: options.expectTag,
    registry,
    statusPorcelain: options.ci ? undefined : runGitStatus(run),
  });
}

export function createCommandRunner(cwd: string): CommandRunner {
  return (file, args) => {
    try {
      const stdout = execFileSync(file, [...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      const failure = error as { status?: number | null; stdout?: unknown; stderr?: unknown };
      const stderr =
        failure.stderr !== undefined && failure.stderr !== null
          ? String(failure.stderr)
          : error instanceof Error
            ? error.message
            : '';
      return {
        status: typeof failure.status === 'number' ? failure.status : 1,
        stdout:
          failure.stdout === undefined || failure.stdout === null ? '' : String(failure.stdout),
        stderr,
      };
    }
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  try {
    const root = resolve(import.meta.dirname, '..');
    const results = runReleaseCheck(
      parseCliArgs(process.argv.slice(2)),
      root,
      createCommandRunner(root),
    );
    console.log(formatReport(results));
    process.exitCode = results.some((check) => check.status === 'FAIL') ? 1 : 0;
  } catch (error) {
    console.error(`release check error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

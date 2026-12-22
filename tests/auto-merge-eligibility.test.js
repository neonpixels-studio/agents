import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { readConfig, repoPath } from './support/repo-files.js';
import { autoMergeDecision } from '../scripts/auto-merge-eligibility.mjs';

const REPO = 'basin';
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const AGENT = readConfig().identities.agent;

const configWith = (autoMerge = {}) => ({
  ...readConfig(),
  autoMerge: { dependabot: true, ciFix: true, repos: [REPO], ...autoMerge },
});

const passingRun = (name) => ({
  __typename: 'CheckRun',
  name,
  status: 'COMPLETED',
  conclusion: 'SUCCESS',
});

const dependabotCommit = { authors: [{ login: 'dependabot[bot]' }] };

const dependabotPullRequest = (overrides = {}) => ({
  author: { login: 'app/dependabot' },
  title: 'Bump vitest from 5.1.0 to 5.2.3',
  body: 'Bumps [vitest](https://example.com) from 5.1.0 to 5.2.3.',
  labels: [{ name: 'dependencies' }],
  isDraft: false,
  mergeStateStatus: 'CLEAN',
  headRefOid: HEAD,
  commits: [dependabotCommit],
  statusCheckRollup: [
    passingRun('ci'),
    {
      __typename: 'StatusContext',
      context: 'deploy/netlify',
      state: 'SUCCESS',
    },
  ],
  files: [{ path: 'package.json' }, { path: 'package-lock.json' }],
  ...overrides,
});

const ciFixPullRequest = (overrides = {}) => ({
  author: { login: AGENT },
  title: 'Bump cross-spawn in the lockfile to clear the audit',
  body: '',
  labels: [{ name: 'ci-fix' }],
  isDraft: false,
  mergeStateStatus: 'CLEAN',
  headRefOid: HEAD,
  commits: [{ authors: [{ login: AGENT }] }],
  statusCheckRollup: [passingRun('ci')],
  files: [{ path: 'package-lock.json' }],
  ...overrides,
});

const decide = (pullRequest, config = configWith(), repo = REPO) =>
  autoMergeDecision(pullRequest, { config, repo });

describe('autoMergeDecision for Dependabot', () => {
  it('lets a green, untouched patch or minor bump merge', () => {
    expect(decide(dependabotPullRequest())).toEqual({
      kind: 'dependabot',
      eligible: true,
      reasons: [],
      headCommit: HEAD,
    });
  });

  it('reads every update in a grouped pull request', () => {
    const grouped = dependabotPullRequest({
      title: 'Bump the minor-and-patch group with 2 updates',
      body: 'Bumps the minor-and-patch group with 2 updates:\n\nUpdates `@clerk/nuxt` from 3.1.41 to 3.1.45\nUpdates `@atproto/api` from 0.33.3 to 0.34.1\n',
    });

    expect(decide(grouped).eligible).toBe(true);
  });

  it('reads a title with a commit prefix and a directory suffix', () => {
    const prefixed = dependabotPullRequest({
      title: 'build(deps): bump vitest from 5.1.0 to 6.0.0 in /docs',
      body: '',
    });

    expect(decide(prefixed).reasons).toEqual([
      'major bump: vitest 5.1.0 → 6.0.0',
    ]);
  });

  it('holds a grouped pull request when one update is a major bump', () => {
    const grouped = dependabotPullRequest({
      title: 'Bump the everything group with 2 updates',
      body: 'Updates `@clerk/nuxt` from 3.1.41 to 3.1.45\nUpdates `pinia` from 3.4.0 to 4.0.0\n',
    });

    expect(decide(grouped).reasons).toEqual([
      'major bump: pinia 3.4.0 → 4.0.0',
    ]);
  });

  it.each([
    [
      'a major bump',
      { title: 'Bump nuxt from 4.7.1 to 5.0.0' },
      'major bump: nuxt 4.7.1 → 5.0.0',
    ],
    [
      'a bump pinned to a commit instead of a version',
      { title: 'Bump actions/checkout from 3d3c42e to 65ce74b' },
      'cannot read the versions of actions/checkout: 3d3c42e → 65ce74b',
    ],
    [
      'a title and body with no versions',
      { title: 'Bump the reusable workflows to 65ce74b', body: '' },
      'cannot read which versions this bumps',
    ],
    [
      'a commit from someone other than Dependabot',
      { commits: [dependabotCommit, { authors: [{ login: AGENT }] }] },
      `has commits from ${AGENT}`,
    ],
    [
      'a failing check',
      {
        statusCheckRollup: [
          passingRun('ci'),
          { ...passingRun('E2E Gate'), conclusion: 'FAILURE' },
        ],
      },
      'check is not green: E2E Gate',
    ],
    [
      'a check that is still running',
      {
        statusCheckRollup: [
          { ...passingRun('ci'), status: 'IN_PROGRESS', conclusion: null },
        ],
      },
      'check is not green: ci',
    ],
    [
      'a pending commit status',
      {
        statusCheckRollup: [
          {
            __typename: 'StatusContext',
            context: 'deploy/netlify',
            state: 'PENDING',
          },
        ],
      },
      'check is not green: deploy/netlify',
    ],
    ['no checks at all', { statusCheckRollup: [] }, 'no checks have reported'],
    [
      'the blocked label',
      { labels: [{ name: 'blocked' }] },
      'is labeled blocked',
    ],
    [
      'the ci-held label',
      { labels: [{ name: 'ci-held' }] },
      'is labeled ci-held',
    ],
    [
      'the needs-eyes label',
      { labels: [{ name: 'needs-eyes' }] },
      'is labeled needs-eyes',
    ],
    ['a conflict', { mergeStateStatus: 'DIRTY' }, 'merge state is DIRTY'],
    ['a draft', { isDraft: true }, 'is a draft'],
    [
      'a pull request whose head commit was not supplied',
      { headRefOid: undefined },
      'head commit is unknown',
    ],
  ])('holds %s', (_case, overrides, reason) => {
    const decision = decide(dependabotPullRequest(overrides));

    expect(decision.eligible).toBe(false);
    expect(decision.reasons).toContain(reason);
  });
});

describe('autoMergeDecision for ci-fix', () => {
  it.each([
    ['only the lockfile', ['package-lock.json']],
    [
      'the lockfile and the audit allowlist',
      ['package-lock.json', 'audit-allowlist.json'],
    ],
    ['a pnpm lockfile', ['pnpm-lock.yaml']],
  ])('lets a green fix that changes %s merge', (_case, paths) => {
    const files = paths.map((path) => ({ path }));

    expect(decide(ciFixPullRequest({ files }))).toEqual({
      kind: 'ci-fix',
      eligible: true,
      reasons: [],
      headCommit: HEAD,
    });
  });

  it.each([
    ['package.json', ['package.json', 'package-lock.json']],
    ['a JavaScript allowlist', ['scripts/audit-allowlist.js']],
    ['a workflow', ['package-lock.json', '.github/workflows/ci.yml']],
    ['a test', ['package-lock.json', 'tests/audit.test.ts']],
  ])('holds a fix that also changes %s', (_case, paths) => {
    const files = paths.map((path) => ({ path }));
    const decision = decide(ciFixPullRequest({ files }));

    expect(decision.eligible).toBe(false);
    expect(decision.reasons[0]).toMatch(
      /^changes more than lockfiles and the audit allowlist: /,
    );
  });

  it('holds a fix with no changed files', () => {
    expect(decide(ciFixPullRequest({ files: [] })).reasons).toContain(
      'changes no files',
    );
  });

  it('holds a fix on untrusted-origin work', () => {
    const labels = [{ name: 'ci-fix' }, { name: 'untrusted-origin' }];

    expect(decide(ciFixPullRequest({ labels })).reasons).toContain(
      'is labeled untrusted-origin',
    );
  });

  it('ignores the ci-fix label on a pull request the agent did not open', () => {
    const outsider = ciFixPullRequest({ author: { login: 'someone-else' } });

    expect(decide(outsider)).toEqual({
      kind: null,
      eligible: false,
      reasons: ['not a Dependabot or ci-fix pull request'],
      headCommit: HEAD,
    });
  });
});

describe('autoMergeDecision settings', () => {
  it('never lets an ordinary agent pull request merge', () => {
    const ordinary = ciFixPullRequest({ labels: [] });

    expect(decide(ordinary).eligible).toBe(false);
  });

  it.each([
    [
      'the Dependabot flag is off',
      dependabotPullRequest(),
      configWith({ dependabot: false }),
      'autoMerge.dependabot is off',
    ],
    [
      'the ci-fix flag is off',
      ciFixPullRequest(),
      configWith({ ciFix: false }),
      'autoMerge.ciFix is off',
    ],
    [
      'the repo is not listed',
      dependabotPullRequest(),
      configWith({ repos: [] }),
      'basin is not in autoMerge.repos',
    ],
  ])('holds everything when %s', (_case, pullRequest, config, reason) => {
    expect(decide(pullRequest, config).reasons).toEqual([reason]);
  });

  it('holds the shared packages repo even if it is listed', () => {
    const config = configWith({ repos: ['packages'] });

    expect(decide(dependabotPullRequest(), config, 'packages').reasons).toEqual(
      ['packages publishes the shared packages'],
    );
  });

  it('holds everything when the settings are missing entirely', () => {
    const { autoMerge: _removed, ...withoutSettings } = readConfig();

    expect(decide(dependabotPullRequest(), withoutSettings).eligible).toBe(
      false,
    );
    expect(decide(ciFixPullRequest(), withoutSettings).eligible).toBe(false);
  });
});

describe('auto-merge-eligibility.mjs command', () => {
  const run = (args, input = '') =>
    spawnSync(
      process.execPath,
      [repoPath('scripts/auto-merge-eligibility.mjs'), ...args],
      {
        input,
        encoding: 'utf8',
      },
    );

  it('prints the decision for the pull request on stdin', () => {
    const result = run(
      ['--config', repoPath('agents.config.json'), '--repo', 'not-a-repo'],
      JSON.stringify(dependabotPullRequest()),
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      kind: 'dependabot',
      eligible: false,
      headCommit: HEAD,
    });
  });

  it('exits 2 with usage when the repo is missing', () => {
    const result = run(['--config', repoPath('agents.config.json')]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage:');
  });
});

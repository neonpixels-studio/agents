import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readConfig, repoPath } from './support/repo-files.js';
import { autoMergeDecision } from '../scripts/auto-merge-eligibility.mjs';

const REPO = 'basin';
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const AGENT = readConfig().identities.agent;

const configWith = (autoMerge = {}) => ({
  ...readConfig(),
  specCheck: { repos: [] },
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

const LAST_COMMIT_AT = '2026-12-01T10:00:00Z';
const BEFORE_LAST_COMMIT = '2026-12-01T09:00:00Z';
const AFTER_LAST_COMMIT = '2026-12-01T11:00:00Z';
const HUMAN = readConfig().identities.human;

const agentPullRequest = (overrides = {}) => ({
  author: { login: AGENT },
  title: 'Show when a canceled subscription ends',
  body: 'Closes #12',
  labels: [{ name: 'has-suggestions' }],
  isDraft: false,
  mergeStateStatus: 'CLEAN',
  headRefOid: HEAD,
  commits: [{ authors: [{ login: AGENT }], committedDate: LAST_COMMIT_AT }],
  statusCheckRollup: [passingRun('ci')],
  files: [{ path: 'app/pages/settings.vue' }],
  reviewDecision: '',
  reviewRequests: [],
  reviews: [],
  comments: [],
  ...overrides,
});

const notHeld = (overrides = {}) => ({
  hold: false,
  released: false,
  labeled: false,
  skipped: null,
  reasons: [],
  headCommit: HEAD,
  ...overrides,
});

const agentConfig = (autoMerge = {}) =>
  configWith({ agentPrs: true, ...autoMerge });

const decide = (pullRequest, config = configWith(), repo = REPO) =>
  autoMergeDecision(pullRequest, { config, repo });

const decideAgent = (
  pullRequest = agentPullRequest(),
  holdDecision = notHeld(),
  config = agentConfig(),
) => autoMergeDecision(pullRequest, { config, repo: REPO, holdDecision });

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
      reasons: ['not a Dependabot or agent pull request'],
      headCommit: HEAD,
    });
  });
});

describe('autoMergeDecision for agent pull requests', () => {
  it('lets a green pull request the hold rules did not hold merge', () => {
    expect(decideAgent()).toEqual({
      kind: 'agent',
      eligible: true,
      reasons: [],
      headCommit: HEAD,
    });
  });

  it('holds everything while the flag is off', () => {
    const flagOff = configWith();

    expect(decideAgent(agentPullRequest(), notHeld(), flagOff).reasons).toEqual(
      ['autoMerge.agentPrs is off'],
    );
  });

  it('holds when the hold rules were not run', () => {
    expect(decideAgent(agentPullRequest(), null).reasons).toEqual([
      'the hold rules have not been run',
    ]);
  });

  it('holds when the hold rules skip the repo', () => {
    const skipped = notHeld({ skipped: 'basin is not in needsEyes.repos' });

    expect(decideAgent(agentPullRequest(), skipped).reasons).toEqual([
      'the hold rules do not run here: basin is not in needsEyes.repos',
    ]);
  });

  it('holds when the hold rules judged an earlier commit', () => {
    const stale = notHeld({ headCommit: 'f'.repeat(40) });

    expect(decideAgent(agentPullRequest(), stale).reasons).toEqual([
      'the hold rules judged a different commit',
    ]);
  });

  it('holds with the reasons the hold rules gave', () => {
    const held = notHeld({
      hold: true,
      reasons: [{ rule: 'new-screen', detail: 'adds app/pages/billing.vue' }],
    });

    expect(decideAgent(agentPullRequest(), held).reasons).toEqual([
      'held: adds app/pages/billing.vue',
    ]);
  });

  it('holds a decision that does not say hold is false', () => {
    const malformed = notHeld({ hold: undefined });

    expect(decideAgent(agentPullRequest(), malformed).eligible).toBe(false);
  });

  it('lets a pull request the human released merge', () => {
    const released = notHeld({
      released: true,
      reasons: [{ rule: 'new-screen', detail: 'adds app/pages/billing.vue' }],
    });

    expect(decideAgent(agentPullRequest(), released).eligible).toBe(true);
  });

  it.each([
    [
      'the needs-eyes label',
      { labels: [{ name: 'needs-eyes' }] },
      'is labeled needs-eyes',
    ],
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
      'untrusted-origin work',
      { labels: [{ name: 'untrusted-origin' }] },
      'is labeled untrusted-origin',
    ],
    [
      'a merge blocked by a rule on main',
      { mergeStateStatus: 'BLOCKED' },
      'merge state is BLOCKED',
    ],
    [
      'a red check',
      {
        statusCheckRollup: [{ ...passingRun('ci'), conclusion: 'FAILURE' }],
      },
      'check is not green: ci',
    ],
    [
      'a review already requested from the human',
      { reviewRequests: [{ login: HUMAN }] },
      `review is already requested from ${HUMAN}`,
    ],
    [
      'requested changes',
      { reviewDecision: 'CHANGES_REQUESTED' },
      'changes were requested',
    ],
    [
      'a comment from the human after the last commit',
      {
        comments: [{ author: { login: HUMAN }, createdAt: AFTER_LAST_COMMIT }],
      },
      `${HUMAN} commented after the last commit`,
    ],
    [
      'a review comment from the human after the last commit',
      {
        reviews: [
          {
            author: { login: HUMAN },
            state: 'COMMENTED',
            submittedAt: AFTER_LAST_COMMIT,
          },
        ],
      },
      `${HUMAN} commented after the last commit`,
    ],
    [
      'review fields missing from the input',
      { reviews: undefined },
      'review state is unknown',
    ],
  ])('holds %s', (_case, overrides, reason) => {
    expect(decideAgent(agentPullRequest(overrides)).reasons).toEqual([reason]);
  });

  it.each([
    [
      'a comment from the human before the last commit',
      {
        comments: [{ author: { login: HUMAN }, createdAt: BEFORE_LAST_COMMIT }],
      },
    ],
    [
      'an approval from the human',
      {
        reviews: [
          {
            author: { login: HUMAN },
            state: 'APPROVED',
            submittedAt: AFTER_LAST_COMMIT,
          },
        ],
      },
    ],
    [
      'a comment from someone else',
      {
        comments: [{ author: { login: AGENT }, createdAt: AFTER_LAST_COMMIT }],
      },
    ],
  ])('does not hold for %s', (_case, overrides) => {
    expect(decideAgent(agentPullRequest(overrides)).eligible).toBe(true);
  });

  it('never applies to the shared packages repo', () => {
    const config = agentConfig({ repos: ['packages'] });
    const decision = autoMergeDecision(agentPullRequest(), {
      config,
      repo: 'packages',
      holdDecision: notHeld(),
    });

    expect(decision.reasons).toEqual([
      'packages publishes the shared packages',
    ]);
  });

  it('never applies to a pull request someone else opened', () => {
    const outsider = agentPullRequest({ author: { login: 'someone-else' } });

    expect(decideAgent(outsider)).toMatchObject({
      kind: null,
      eligible: false,
    });
  });
});

describe('autoMergeDecision with the spec check on', () => {
  const checkedConfig = { ...agentConfig(), specCheck: { repos: [REPO] } };
  const passed = (overrides = {}) => ({
    headCommit: HEAD,
    verdict: 'pass',
    criteria: [],
    ...overrides,
  });
  const decideChecked = (specCheck, pullRequest = agentPullRequest()) =>
    autoMergeDecision(pullRequest, {
      config: checkedConfig,
      repo: REPO,
      holdDecision: notHeld(),
      specCheck,
    });

  it.each(['pass', 'no-criteria'])('lets a %s verdict merge', (verdict) => {
    expect(decideChecked(passed({ verdict })).eligible).toBe(true);
  });

  it.each([
    ['no verdict was given', null, 'the spec check has not been run'],
    [
      'the verdict is for an earlier commit',
      passed({ headCommit: 'f'.repeat(40) }),
      'the spec check judged a different commit',
    ],
    [
      'a criterion failed',
      passed({ verdict: 'fail' }),
      'the spec check did not pass: fail',
    ],
    [
      'the verifier could not run',
      passed({ verdict: 'error' }),
      'the spec check did not pass: error',
    ],
    [
      'the verdict is missing',
      passed({ verdict: undefined }),
      'the spec check did not pass: no verdict',
    ],
  ])('holds when %s', (_case, specCheck, reason) => {
    expect(decideChecked(specCheck).reasons).toEqual([reason]);
  });

  it('is not asked for in a repo that is not listed', () => {
    expect(decideAgent().eligible).toBe(true);
  });

  it('is not asked for on a Dependabot bump or a lockfile-only fix', () => {
    const context = { config: checkedConfig, repo: REPO };

    expect(autoMergeDecision(dependabotPullRequest(), context).eligible).toBe(
      true,
    );
    expect(autoMergeDecision(ciFixPullRequest(), context).eligible).toBe(true);
  });
});

describe('autoMergeDecision for a ci-fix that changes code', () => {
  const codeFix = () =>
    agentPullRequest({
      labels: [{ name: 'ci-fix' }],
      files: [{ path: 'package-lock.json' }, { path: 'tests/audit.test.ts' }],
    });

  it('merges as an agent pull request when the hold rules pass it', () => {
    expect(decideAgent(codeFix())).toMatchObject({
      kind: 'agent',
      eligible: true,
    });
  });

  it('reports the ci-fix reasons when it qualifies as neither', () => {
    const decision = decideAgent(codeFix(), null);

    expect(decision.kind).toBe('ci-fix');
    expect(decision.reasons[0]).toMatch(/^changes more than lockfiles/);
  });

  it('still merges a lockfile-only fix without the hold rules', () => {
    expect(decideAgent(ciFixPullRequest(), null)).toMatchObject({
      kind: 'ci-fix',
      eligible: true,
    });
  });
});

describe('autoMergeDecision settings', () => {
  it('never lets an ordinary agent pull request merge with the flag off', () => {
    const decision = autoMergeDecision(agentPullRequest(), {
      config: configWith(),
      repo: REPO,
      holdDecision: notHeld(),
    });

    expect(decision.eligible).toBe(false);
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

  it('reads the hold decision from the file it is given', () => {
    const directory = mkdtempSync(join(tmpdir(), 'auto-merge-'));
    const configPath = join(directory, 'config.json');
    const holdPath = join(directory, 'hold.json');
    writeFileSync(configPath, JSON.stringify(agentConfig()));
    writeFileSync(holdPath, JSON.stringify(notHeld()));
    const args = ['--config', configPath, '--repo', REPO];
    const input = JSON.stringify(agentPullRequest());

    expect(JSON.parse(run(args, input).stdout).reasons).toEqual([
      'the hold rules have not been run',
    ]);
    expect(
      JSON.parse(run([...args, '--hold-decision', holdPath], input).stdout),
    ).toMatchObject({ kind: 'agent', eligible: true });
  });

  it('reads the spec check verdict from the file it is given', () => {
    const directory = mkdtempSync(join(tmpdir(), 'auto-merge-'));
    const configPath = join(directory, 'config.json');
    const holdPath = join(directory, 'hold.json');
    const specPath = join(directory, 'spec.json');
    writeFileSync(
      configPath,
      JSON.stringify({ ...agentConfig(), specCheck: { repos: [REPO] } }),
    );
    writeFileSync(holdPath, JSON.stringify(notHeld()));
    writeFileSync(
      specPath,
      JSON.stringify({ headCommit: HEAD, verdict: 'pass' }),
    );
    const args = [
      '--config',
      configPath,
      '--repo',
      REPO,
      '--hold-decision',
      holdPath,
    ];
    const input = JSON.stringify(agentPullRequest());

    expect(JSON.parse(run(args, input).stdout).reasons).toEqual([
      'the spec check has not been run',
    ]);
    expect(
      JSON.parse(run([...args, '--spec-check', specPath], input).stdout),
    ).toMatchObject({ kind: 'agent', eligible: true });
  });

  it('exits 2 with usage when the repo is missing', () => {
    const result = run(['--config', repoPath('agents.config.json')]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage:');
  });
});

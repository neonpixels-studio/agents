import { describe, expect, it } from 'vitest';
import { readConfig } from './support/repo-files.js';
import {
  claimedFixes,
  fixState,
  main,
  monitorState,
  postDeployCheck,
  problemsIn,
} from '../scripts/post-deploy-check.mjs';

const REPO = 'acme/app';
const WORKFLOW = 'weekly-production-deploy.yml';
const DEPLOYED_AT = '2026-12-14T14:00:00Z';
const WITHIN_GRACE = '2026-12-14T14:30:00Z';
const AFTER_DEPLOY = '2026-12-15T09:00:00Z';
const BEFORE_DEPLOY = '2026-12-13T09:00:00Z';
const LATEST = 'b'.repeat(40);
const PREVIOUS = 'a'.repeat(40);
const DEPLOYED = 'c'.repeat(40);
const NOT_DEPLOYED = 'd'.repeat(40);
const config = {
  ...readConfig(),
  deployWorkflows: { app: WORKFLOW },
  sentry: { enabled: true, org: 'acme', projects: { app: 'app-web' } },
};

const merged = (number, body, oid = DEPLOYED) => ({
  number,
  body,
  mergeCommit: { oid },
});

describe('post-deploy check: fixes the deploy claimed', () => {
  it('reads every Sentry id a deployed pull request says it fixes', () => {
    const fixes = claimedFixes(
      [
        merged(5, 'Closes #2\nFixes APP-1A and Fixes APP-2'),
        merged(6, 'Fixes #3'),
      ],
      [DEPLOYED],
    );

    expect(fixes).toEqual([
      { shortId: 'APP-1A', pullRequest: 5 },
      { shortId: 'APP-2', pullRequest: 5 },
    ]);
  });

  it('ignores a pull request that was not in the deploy', () => {
    expect(
      claimedFixes([merged(5, 'Fixes APP-1', NOT_DEPLOYED)], [DEPLOYED]),
    ).toEqual([]);
  });

  it.each([
    ['quiet', BEFORE_DEPLOY],
    ['quiet', WITHIN_GRACE],
    ['seen-after-deploy', AFTER_DEPLOY],
  ])('calls a fix %s when last seen at %s', (state, lastSeen) => {
    expect(fixState({ lastSeen }, DEPLOYED_AT)).toEqual({ state, lastSeen });
  });

  it('says so when Sentry no longer has the issue', () => {
    expect(fixState(null, DEPLOYED_AT).state).toBe('not-in-sentry');
  });
});

describe('post-deploy check: scheduled jobs', () => {
  it.each([
    ['ok', { status: 'active', environments: [{ status: 'ok' }] }],
    ['disabled', { status: 'disabled', environments: [{ status: 'error' }] }],
    [
      'error',
      {
        status: 'active',
        environments: [{ status: 'ok' }, { status: 'error' }],
      },
    ],
    [
      'missed_checkin',
      { status: 'active', environments: [{ status: 'missed_checkin' }] },
    ],
    ['ok', { status: 'active', environments: [] }],
  ])('reports %s', (state, monitor) => {
    expect(monitorState(monitor)).toBe(state);
  });
});

describe('post-deploy check: what counts as a problem', () => {
  it('names fixes seen again and failing jobs, and nothing else', () => {
    const problems = problemsIn({
      fixes: [
        {
          shortId: 'APP-1',
          pullRequest: 5,
          state: 'seen-after-deploy',
          lastSeen: AFTER_DEPLOY,
        },
        {
          shortId: 'APP-2',
          pullRequest: 6,
          state: 'quiet',
          lastSeen: BEFORE_DEPLOY,
        },
        {
          shortId: 'APP-3',
          pullRequest: 7,
          state: 'not-in-sentry',
          lastSeen: null,
        },
      ],
      monitors: [
        { slug: 'sync', state: 'error' },
        { slug: 'cleanup', state: 'ok' },
        { slug: 'purge', state: 'disabled' },
      ],
    });

    expect(problems).toEqual([
      `APP-1 (fixed by #5) was seen after the deploy, last at ${AFTER_DEPLOY}`,
      'scheduled job sync is error',
    ]);
  });
});

function fakeGithub(answers) {
  return {
    run(args) {
      const key = Object.keys(answers).find((candidate) =>
        args.some((argument) => argument.includes(candidate)),
      );

      return key === undefined
        ? { ok: false, stdout: '', stderr: 'HTTP 502' }
        : { ok: true, stdout: answers[key], stderr: '' };
    },
  };
}

function fakeSentry(answers) {
  const paths = [];

  return {
    paths,
    async get(path) {
      paths.push(path);
      const key = Object.keys(answers).find((candidate) =>
        path.includes(candidate),
      );

      return key === undefined ? { status: 404, body: null } : answers[key];
    },
  };
}

const githubAnswers = (overrides = {}) => ({
  [WORKFLOW]: JSON.stringify([
    { headSha: LATEST, createdAt: DEPLOYED_AT },
    { headSha: PREVIOUS, createdAt: '2026-12-07T14:00:00Z' },
  ]),
  [`compare/${PREVIOUS}...${LATEST}`]: `${DEPLOYED}\n`,
  'merged:>=': JSON.stringify([
    merged(5, 'Fixes APP-1'),
    merged(6, 'Fixes APP-2'),
    merged(7, 'Fixes APP-9', NOT_DEPLOYED),
  ]),
  ...overrides,
});

const sentryAnswers = () => ({
  'shortids/APP-1/': {
    status: 200,
    body: { group: { lastSeen: AFTER_DEPLOY } },
  },
  'shortids/APP-2/': {
    status: 200,
    body: { group: { lastSeen: BEFORE_DEPLOY } },
  },
  '/monitors/': {
    status: 200,
    body: [
      {
        slug: 'sync',
        status: 'active',
        project: { slug: 'app-web' },
        environments: [{ status: 'ok' }],
      },
      {
        slug: 'other',
        status: 'active',
        project: { slug: 'elsewhere' },
        environments: [{ status: 'error' }],
      },
    ],
  },
});

const check = (github, sentry, repo = REPO) =>
  postDeployCheck({ github, sentry }, { config, repo });

describe('post-deploy check: reading GitHub and Sentry', () => {
  it('checks the fixes in the latest deploy and the project monitors', async () => {
    const sentry = fakeSentry(sentryAnswers());
    const result = await check(fakeGithub(githubAnswers()), sentry);

    expect(result).toEqual({
      skipped: null,
      deployedCommit: LATEST,
      deployedAt: DEPLOYED_AT,
      fixes: [
        {
          shortId: 'APP-1',
          pullRequest: 5,
          state: 'seen-after-deploy',
          lastSeen: AFTER_DEPLOY,
        },
        {
          shortId: 'APP-2',
          pullRequest: 6,
          state: 'quiet',
          lastSeen: BEFORE_DEPLOY,
        },
      ],
      monitors: [{ slug: 'sync', state: 'ok' }],
      problems: [
        `APP-1 (fixed by #5) was seen after the deploy, last at ${AFTER_DEPLOY}`,
      ],
    });
    expect(sentry.paths).not.toContain('/organizations/acme/shortids/APP-9/');
  });

  it('fails instead of reporting all clear when Sentry refuses the token', async () => {
    const sentry = fakeSentry({ '/monitors/': { status: 401, body: null } });
    const github = fakeGithub(githubAnswers({ 'merged:>=': '[]' }));

    await expect(check(github, sentry)).rejects.toThrow(/answered 401/);
  });

  it.each([['acme/other', 'other has no entry in deployWorkflows']])(
    'skips %s',
    async (repo, reason) => {
      const result = await check(fakeGithub({}), fakeSentry({}), repo);

      expect(result.skipped).toBe(reason);
    },
  );

  it('skips a repo with no Sentry project', async () => {
    const noSentry = { ...config, sentry: { ...config.sentry, projects: {} } };
    const result = await postDeployCheck(
      { github: fakeGithub({}), sentry: fakeSentry({}) },
      { config: noSentry, repo: REPO },
    );

    expect(result.skipped).toBe('app has no Sentry project');
  });

  it('skips when there is only one deploy to look at', async () => {
    const github = fakeGithub(
      githubAnswers({
        [WORKFLOW]: JSON.stringify([
          { headSha: LATEST, createdAt: DEPLOYED_AT },
        ]),
      }),
    );

    expect((await check(github, fakeSentry({}))).skipped).toBe(
      'fewer than two successful deploys to compare',
    );
  });
});

describe('post-deploy check: command line', () => {
  it('exits 2 without its options', async () => {
    expect(await main(['--repo', REPO], {})).toBe(2);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from './support/repo-files.js';
import {
  issueBody,
  listUndeployedMerges,
  main,
  undeployedMerges,
} from '../scripts/undeployed-merges.mjs';

const REPO = 'acme/app';
const WORKFLOW = 'weekly-production-deploy.yml';
const DEPLOYED_COMMIT = 'd'.repeat(40);
const DEPLOYED_AT = '2026-12-14T14:00:00Z';
const baseConfig = readConfig();
const AGENT = baseConfig.identities.agent;
const HUMAN = baseConfig.identities.human;
const config = { ...baseConfig, deployWorkflows: { app: WORKFLOW } };

const commit = (letter) => letter.repeat(40);

const merged = (number, overrides = {}) => ({
  number,
  title: `Change ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  mergedAt: `2026-12-${number}T09:00:00Z`,
  mergedBy: { login: AGENT },
  mergeCommit: { oid: commit('a') },
  ...overrides,
});

const numbersOf = (merges) => merges.map((merge) => merge.number);

describe('undeployed merges: which pull requests are listed', () => {
  const list = (pullRequests, undeployedCommits = [commit('a')]) =>
    undeployedMerges({ pullRequests, undeployedCommits, agent: AGENT }, REPO);

  it('lists a pull request the agent merged that is not deployed yet', () => {
    expect(list([merged(15)])).toEqual([
      {
        number: 15,
        title: 'Change 15',
        url: `https://github.com/${REPO}/pull/15`,
        mergedAt: '2026-12-15T09:00:00Z',
        revert: `gh pr revert 15 --repo ${REPO}`,
      },
    ]);
  });

  it('leaves out a pull request the human merged', () => {
    expect(list([merged(15, { mergedBy: { login: HUMAN } })])).toEqual([]);
  });

  it('leaves out a pull request whose commit is already deployed', () => {
    const deployed = merged(15, { mergeCommit: { oid: commit('b') } });

    expect(list([deployed])).toEqual([]);
  });

  it('lists the oldest merge first', () => {
    expect(numbersOf(list([merged(17), merged(15), merged(16)]))).toEqual([
      15, 16, 17,
    ]);
  });
});

describe('undeployed merges: the issue body', () => {
  const deploy = { deployedCommit: DEPLOYED_COMMIT, deployedAt: DEPLOYED_AT };

  it('gives each pull request one line with its revert command', () => {
    const merges = undeployedMerges(
      {
        pullRequests: [merged(15)],
        undeployedCommits: [commit('a')],
        agent: AGENT,
      },
      REPO,
    );

    expect(issueBody({ merges, ...deploy }).split('\n')).toEqual([
      'Merged without a review and on `main`, not yet in production: 1. Each revert command opens a pull request that undoes that one.',
      '',
      `- #15 Change 15 (merged 2026-12-15). Revert: \`gh pr revert 15 --repo ${REPO}\``,
      '',
      'Last production deploy: 2026-12-14, commit ddddddd.',
    ]);
  });

  it('says so when nothing is waiting', () => {
    expect(issueBody({ merges: [], ...deploy })).toBe(
      'Nothing merged without a review is waiting to deploy.\n\nLast production deploy: 2026-12-14, commit ddddddd.',
    );
  });
});

function fakeGithub(answers) {
  const calls = [];

  return {
    calls,
    run(args) {
      calls.push(args);
      const key = Object.keys(answers).find((candidate) =>
        args.some((argument) => argument.includes(candidate)),
      );

      return key === undefined
        ? { ok: false, stdout: '', stderr: 'HTTP 502' }
        : { ok: true, stdout: answers[key], stderr: '' };
    },
  };
}

const githubAnswers = (overrides = {}) => ({
  [WORKFLOW]: JSON.stringify([
    { headSha: DEPLOYED_COMMIT, createdAt: DEPLOYED_AT },
  ]),
  [`compare/${DEPLOYED_COMMIT}...main`]: `${commit('a')}\n${commit('c')}\n`,
  'merged:>=': JSON.stringify([
    merged(15),
    merged(16, {
      mergeCommit: { oid: commit('c') },
      mergedBy: { login: HUMAN },
    }),
    merged(13, { mergeCommit: { oid: commit('b') } }),
  ]),
  ...overrides,
});

describe('undeployed merges: reading GitHub', () => {
  it('lists what merged after the last successful deploy', () => {
    const github = fakeGithub(githubAnswers());
    const result = listUndeployedMerges(github, { config, repo: REPO });

    expect(result.skipped).toBeNull();
    expect(result.deployedCommit).toBe(DEPLOYED_COMMIT);
    expect(numbersOf(result.merges)).toEqual([15]);
    expect(result.body).toContain('- #15 Change 15');
  });

  it('searches from two days before the deploy and only successful runs on main', () => {
    const github = fakeGithub(githubAnswers());
    listUndeployedMerges(github, { config, repo: REPO });
    const [runList, pullRequestList] = [github.calls[0], github.calls[1]];

    expect(runList).toEqual(
      expect.arrayContaining(['--status', 'success', '--branch', 'main']),
    );
    expect(pullRequestList).toContain('merged:>=2026-12-12');
  });

  it('skips a repository with no deploy workflow configured', () => {
    const github = fakeGithub(githubAnswers());
    const result = listUndeployedMerges(github, {
      config,
      repo: 'acme/other',
    });

    expect(result).toMatchObject({
      skipped: 'other has no entry in deployWorkflows',
      body: null,
    });
    expect(github.calls).toEqual([]);
  });

  it('skips when the deploy workflow has never succeeded', () => {
    const github = fakeGithub(githubAnswers({ [WORKFLOW]: '[]' }));

    expect(listUndeployedMerges(github, { config, repo: REPO }).skipped).toBe(
      `${WORKFLOW} has no successful run on main`,
    );
  });
});

describe('undeployed merges: command line', () => {
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

  afterEach(() => {
    stdout.mockClear();
    stderr.mockClear();
  });

  it('exits 2 and prints no list when GitHub cannot be read', () => {
    const listed = Object.keys(readConfig().deployWorkflows)[0];
    const exit = main(
      ['--config', 'agents.config.json', '--repo', `acme/${listed}`],
      fakeGithub({}),
    );

    expect(exit).toBe(2);
    expect(stdout).not.toHaveBeenCalled();
  });

  it('exits 2 without its options', () => {
    expect(main(['--repo', REPO], fakeGithub({}))).toBe(2);
  });
});

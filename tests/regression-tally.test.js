import { describe, expect, it } from 'vitest';
import { readConfig } from './support/repo-files.js';
import {
  causeOf,
  groupFixes,
  main,
  regressionTally,
  tallyBody,
} from '../scripts/regression-tally.mjs';

const REPO = 'acme/app';
const baseConfig = readConfig();
const AGENT = baseConfig.identities.agent;
const HUMAN = baseConfig.identities.human;
const config = { ...baseConfig, needsEyes: { repos: ['app'] } };

describe('regression tally: reading the cause from a fix', () => {
  it.each([
    ['Regressed-by: #123', 123],
    ['Closes #9\n\nRegressed-by: #123\n', 123],
    ['- **Regressed-by:** #123.', 123],
    ['regressed-by: acme/app#123', 123],
    ['Reverts #45\n\nIt broke sign-in.', 45],
    ['Reverts acme/app#45', 45],
  ])('reads %j', (body, cause) => {
    expect(causeOf(body)).toBe(cause);
  });

  it.each([
    'Regressed-by: unknown',
    'Regressed-by:',
    'Regressed-by: never worked',
  ])('treats %j as a fix whose cause was not traced', (body) => {
    expect(causeOf(body)).toBeNull();
  });

  it.each(['Closes #9', 'This reverts to the old layout, see #45', '', null])(
    'does not count %j as a fix',
    (body) => {
      expect(causeOf(body)).toBeUndefined();
    },
  );

  it('prefers the Regressed-by line over a revert line', () => {
    expect(causeOf('Reverts #45\n\nRegressed-by: #44')).toBe(44);
  });
});

describe('regression tally: grouping', () => {
  it('groups fixes by cause and sets untraced ones aside', () => {
    const grouped = groupFixes([
      { number: 10, body: 'Regressed-by: #3' },
      { number: 11, body: 'Reverts #3' },
      { number: 12, body: 'Regressed-by: #4' },
      { number: 13, body: 'Regressed-by: unknown' },
      { number: 14, body: 'Adds a page' },
    ]);

    expect(grouped).toEqual({
      fixes: 4,
      untraced: [13],
      causes: [
        { number: 3, fixedBy: [10, 11] },
        { number: 4, fixedBy: [12] },
      ],
    });
  });
});

const cause = (number, overrides = {}) => ({
  number,
  title: `Change ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  mergedWithoutReview: true,
  rules: [],
  fixedBy: [number + 10],
  ...overrides,
});

describe('regression tally: the issue body', () => {
  it('is empty for a month with no tagged fix', () => {
    expect(
      tallyBody({ month: '2026-12', fixes: 0, untraced: [], causes: [] }),
    ).toBeNull();
  });

  it('separates what no rule would catch from the rest', () => {
    const body = tallyBody({
      month: '2026-12',
      fixes: 4,
      untraced: [40],
      causes: [
        cause(1),
        cause(2, { rules: ['new-screen', 'open-decision'] }),
        cause(3, { mergedWithoutReview: false }),
      ],
    });

    expect(body.split('\n')).toEqual([
      'Fixes merged in 2026-12 that name the pull request that caused them: 4.',
      '',
      '## Merged without a review, and no hold rule fires on it',
      '',
      '- #1 Change 1 (fixed by #11)',
      '',
      '## Merged without a review, though a hold rule fires on it now',
      '',
      '- #2 Change 2 (fixed by #12): new-screen, open-decision',
      '',
      '## Merged after a review',
      '',
      '- #3 Change 3 (fixed by #13)',
      '',
      '## Cause not traced',
      '',
      'Fixes: #40',
      '',
      'The rules are run against each cause as it stands today. A rule or a `CODEOWNERS` line added since it merged counts as firing.',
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
        ? { ok: false, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }
        : { ok: true, stdout: answers[key], stderr: '' };
    },
  };
}

const CLEAN_BODY = '- Open decisions: none\n- Review loop: clean';

const causeAnswers = (number, { file }) => ({
  [`pulls/${number}/files`]: JSON.stringify({
    path: file,
    previousPath: null,
    status: 'added',
    additions: 5,
    deletions: 0,
  }),
  [`issues/${number}/timeline`]: '',
});

describe('regression tally: reading GitHub', () => {
  const answers = {
    'merged:2026-02-01..2026-02-28': JSON.stringify([
      { number: 20, body: 'Regressed-by: #7' },
      { number: 21, body: 'Adds a page' },
    ]),
    'title,url,mergedBy': JSON.stringify({
      title: 'Add the billing page',
      url: `https://github.com/${REPO}/pull/7`,
      mergedBy: { login: AGENT },
    }),
    'number,body,labels': JSON.stringify({
      number: 7,
      body: CLEAN_BODY,
      labels: [{ name: 'needs-eyes' }],
      headRefOid: 'a'.repeat(40),
      baseRefName: 'main',
      commits: [{ committedDate: '2026-02-01T00:00:00Z' }],
      closingIssuesReferences: [],
    }),
    ...causeAnswers(7, { file: 'app/pages/billing.vue' }),
  };

  it('describes each cause with who merged it and which rules fire', () => {
    const tally = regressionTally(fakeGithub(answers), {
      config,
      repo: REPO,
      month: '2026-02',
    });

    expect(tally.fixes).toBe(1);
    expect(tally.causes).toEqual([
      {
        number: 7,
        fixedBy: [20],
        title: 'Add the billing page',
        url: `https://github.com/${REPO}/pull/7`,
        mergedWithoutReview: true,
        rules: ['new-screen'],
      },
    ]);
    expect(tally.body).toContain(
      '- #7 Add the billing page (fixed by #20): new-screen',
    );
  });

  it('counts a cause the human merged as reviewed', () => {
    const reviewed = {
      ...answers,
      'title,url,mergedBy': JSON.stringify({
        title: 'Add the billing page',
        url: `https://github.com/${REPO}/pull/7`,
        mergedBy: { login: HUMAN },
      }),
    };
    const tally = regressionTally(fakeGithub(reviewed), {
      config,
      repo: REPO,
      month: '2026-02',
    });

    expect(tally.causes[0].mergedWithoutReview).toBe(false);
  });
});

describe('regression tally: command line', () => {
  it.each([
    [['--repo', REPO]],
    [['--config', 'x', '--repo', REPO, '--month', '2026-13']],
  ])('exits 2 for %j', (args) => {
    expect(main(args, fakeGithub({}))).toBe(2);
  });
});

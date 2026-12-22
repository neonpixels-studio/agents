import { afterEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from './support/repo-files.js';
import {
  gatherFacts,
  holdDecision,
  main,
  NEEDS_EYES_LABEL,
} from '../scripts/hold-reasons.mjs';

const REPO = 'acme/app';
const REPO_NAME = 'app';
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const PUSHED_AT = '2026-12-01T10:00:00Z';
const BEFORE_PUSH = '2026-12-01T09:00:00Z';
const AFTER_PUSH = '2026-12-01T11:00:00Z';
const CLEAN_BODY = [
  'Adds a thing.',
  '',
  '## Review status',
  '- Open decisions: none',
  '- Review loop: clean',
].join('\n');

const baseConfig = readConfig();
const HUMAN = baseConfig.identities.human;
const AGENT = baseConfig.identities.agent;
const config = {
  ...baseConfig,
  sharedPackages: { repo: 'packages', scope: '@acme' },
  needsEyes: { repos: [REPO_NAME, 'packages'] },
};

const changedFile = (path, overrides = {}) => ({
  path,
  previousPath: null,
  status: 'modified',
  additions: 1,
  deletions: 1,
  baseLines: null,
  ...overrides,
});

const factsWith = ({ pullRequest = {}, ...rest } = {}) => ({
  pullRequest: {
    number: 7,
    body: CLEAN_BODY,
    labels: [],
    headCommit: HEAD,
    lastCommitAt: PUSHED_AT,
    labelEvents: [],
    ...pullRequest,
  },
  files: [changedFile('app/utils/format.ts')],
  codeowners: null,
  closingIssues: [],
  ...rest,
});

const decide = (facts, repoName = REPO_NAME) =>
  holdDecision(facts, { config, repoName });

const rulesFired = (facts, repoName) =>
  decide(facts, repoName).reasons.map((entry) => entry.rule);

const labelEvent = (event, actor, at = AFTER_PUSH) => ({ event, actor, at });

describe('hold reasons: a pull request nothing holds', () => {
  it('is not held and reports the commit it judged', () => {
    expect(decide(factsWith())).toEqual({
      hold: false,
      released: false,
      labeled: false,
      skipped: null,
      reasons: [],
      headCommit: HEAD,
    });
  });
});

describe('hold reasons: held paths', () => {
  const codeowners = '/server/db/ @maintainer\n';

  it('holds a change to a path CODEOWNERS gives an owner', () => {
    const facts = factsWith({
      codeowners,
      files: [changedFile('server/db/schema.ts')],
    });

    expect(decide(facts).reasons).toEqual([
      {
        rule: 'held-path',
        detail: 'server/db/schema.ts is owned (/server/db/)',
      },
    ]);
  });

  it('holds a file moved out of an owned path', () => {
    const facts = factsWith({
      codeowners,
      files: [
        changedFile('server/schema.ts', {
          status: 'renamed',
          previousPath: 'server/db/schema.ts',
        }),
      ],
    });

    expect(rulesFired(facts)).toEqual(['held-path']);
  });

  it('holds nothing by path when the repository has no CODEOWNERS', () => {
    const facts = factsWith({ files: [changedFile('server/db/schema.ts')] });

    expect(rulesFired(facts)).toEqual([]);
  });

  it('holds when a CODEOWNERS line cannot be read', () => {
    const facts = factsWith({ codeowners: '!/server/db/ @maintainer\n' });

    expect(rulesFired(facts)).toEqual(['held-path']);
  });
});

describe('hold reasons: new screens and routes', () => {
  it.each([
    ['app/pages/billing.vue', 'new-screen'],
    ['app/layouts/wide.vue', 'new-screen'],
    ['app/components/PlanCard.vue', 'new-screen'],
    ['components/PlanCard.vue', 'new-screen'],
    ['server/api/plans.get.ts', 'new-route'],
    ['server/routes/feed.xml.ts', 'new-route'],
  ])('holds a new file at %s', (path, rule) => {
    const facts = factsWith({
      files: [changedFile(path, { status: 'added' })],
    });

    expect(decide(facts).reasons).toEqual([{ rule, detail: `adds ${path}` }]);
  });

  it.each([
    'app/components/PlanCard.test.ts',
    'app/components/__snapshots__/PlanCard.test.ts.snap',
    'app/composables/usePlans.ts',
    'server/utils/plans.ts',
  ])('does not hold a new file at %s', (path) => {
    const facts = factsWith({
      files: [changedFile(path, { status: 'added' })],
    });

    expect(rulesFired(facts)).toEqual([]);
  });

  it('does not hold an edit to an existing screen', () => {
    const facts = factsWith({ files: [changedFile('app/pages/billing.vue')] });

    expect(rulesFired(facts)).toEqual([]);
  });
});

describe('hold reasons: rewritten screens', () => {
  const screen = (overrides) =>
    changedFile('app/pages/settings.vue', { baseLines: 100, ...overrides });

  it('holds when more than half of the file was replaced', () => {
    const facts = factsWith({ files: [screen({ deletions: 51 })] });

    expect(decide(facts).reasons).toEqual([
      {
        rule: 'rewritten-screen',
        detail: 'replaces 51 of 100 lines in app/pages/settings.vue',
      },
    ]);
  });

  it('does not hold at exactly half', () => {
    const facts = factsWith({ files: [screen({ deletions: 50 })] });

    expect(rulesFired(facts)).toEqual([]);
  });

  it('holds a removed screen', () => {
    const facts = factsWith({ files: [screen({ status: 'removed' })] });

    expect(rulesFired(facts)).toEqual(['rewritten-screen']);
  });

  it('does not apply to files that are not screens', () => {
    const facts = factsWith({
      files: [
        changedFile('server/utils/plans.ts', { baseLines: 10, deletions: 9 }),
      ],
    });

    expect(rulesFired(facts)).toEqual([]);
  });
});

describe('hold reasons: what the pull request body declares', () => {
  const withBody = (body) => factsWith({ pullRequest: { body } });

  it('holds an open decision and quotes it', () => {
    const body = CLEAN_BODY.replace(
      'Open decisions: none',
      'Open decisions: kept the old endpoint, the issue said remove it.',
    );

    expect(decide(withBody(body)).reasons).toEqual([
      {
        rule: 'open-decision',
        detail:
          'Open decisions: kept the old endpoint, the issue said remove it',
      },
    ]);
  });

  it('holds a review loop that did not end clean', () => {
    const body = CLEAN_BODY.replace(
      'Review loop: clean',
      'Review loop: 1 unresolved, 2 skipped',
    );

    expect(rulesFired(withBody(body))).toEqual(['review-loop']);
  });

  it('holds a body that declares neither', () => {
    expect(rulesFired(withBody('Adds a thing.'))).toEqual([
      'open-decision',
      'review-loop',
    ]);
  });

  it('holds an empty declaration', () => {
    const body = CLEAN_BODY.replace('Open decisions: none', 'Open decisions:');

    expect(rulesFired(withBody(body))).toEqual(['open-decision']);
  });

  it('accepts other casing, bold markers and a trailing period', () => {
    const body = '**Open decisions:** None.\n* review loop: Clean';

    expect(rulesFired(withBody(body))).toEqual([]);
  });

  it('holds a missing body', () => {
    expect(rulesFired(withBody(null))).toEqual([
      'open-decision',
      'review-loop',
    ]);
  });
});

describe('hold reasons: origin and repository', () => {
  it('holds untrusted-origin work', () => {
    const facts = factsWith({ pullRequest: { labels: ['untrusted-origin'] } });

    expect(rulesFired(facts)).toEqual(['untrusted-origin']);
  });

  it('holds every pull request in the shared packages repository', () => {
    expect(rulesFired(factsWith(), 'packages')).toEqual(['packages-repo']);
  });
});

describe('hold reasons: spot check', () => {
  // With the repository name `app`, pull request 8 falls in the held tenth
  // and 7 does not.
  const SPOT_CHECKED = 8;
  const NOT_SPOT_CHECKED = 7;
  const mergingConfig = {
    ...config,
    autoMerge: { ...config.autoMerge, agentPrs: true, repos: [REPO_NAME] },
  };
  const rulesFor = (number, decisionConfig, overrides = {}) =>
    holdDecision(factsWith({ ...overrides, pullRequest: { number } }), {
      config: decisionConfig,
      repoName: REPO_NAME,
    }).reasons.map((entry) => entry.rule);

  it('holds a pull request that would otherwise merge on its own', () => {
    expect(rulesFor(SPOT_CHECKED, mergingConfig)).toEqual(['spot-check']);
  });

  it('gives the same pull request the same answer every time', () => {
    expect(rulesFor(SPOT_CHECKED, mergingConfig)).toEqual(
      rulesFor(SPOT_CHECKED, mergingConfig),
    );
  });

  it('leaves the other nine in ten alone', () => {
    expect(rulesFor(NOT_SPOT_CHECKED, mergingConfig)).toEqual([]);
  });

  it('holds about one in ten', () => {
    const held = Array.from({ length: 1000 }, (_, index) => index + 1).filter(
      (number) => rulesFor(number, mergingConfig).length > 0,
    );

    expect(held.length).toBeGreaterThan(70);
    expect(held.length).toBeLessThan(130);
  });

  it('adds nothing to a pull request another rule already holds', () => {
    const files = [changedFile('app/pages/billing.vue', { status: 'added' })];

    expect(rulesFor(SPOT_CHECKED, mergingConfig, { files })).toEqual([
      'new-screen',
    ]);
  });

  it('does not run where agent pull requests do not merge on their own', () => {
    const flagOff = {
      ...mergingConfig,
      autoMerge: { ...mergingConfig.autoMerge, agentPrs: false },
    };
    const otherRepo = {
      ...mergingConfig,
      autoMerge: { ...mergingConfig.autoMerge, repos: ['elsewhere'] },
    };

    expect(rulesFor(SPOT_CHECKED, flagOff)).toEqual([]);
    expect(rulesFor(SPOT_CHECKED, otherRepo)).toEqual([]);
  });
});

describe('hold reasons: the label and who removed it', () => {
  const labeledIssue = {
    number: 12,
    labels: [NEEDS_EYES_LABEL],
    labelEvents: [],
  };

  it('holds a labeled pull request and says it is already labeled', () => {
    const decision = decide(
      factsWith({ pullRequest: { labels: [NEEDS_EYES_LABEL] } }),
    );

    expect(decision.labeled).toBe(true);
    expect(decision.reasons.map((entry) => entry.rule)).toEqual(['label']);
  });

  it('holds a pull request that closes a labeled issue', () => {
    const decision = decide(factsWith({ closingIssues: [labeledIssue] }));

    expect(decision.hold).toBe(true);
    expect(decision.labeled).toBe(false);
    expect(decision.reasons).toEqual([
      {
        rule: 'label',
        detail: `#12, which this closes, is labeled ${NEEDS_EYES_LABEL}`,
      },
    ]);
  });

  it('still holds when someone other than the human removed the label', () => {
    const facts = factsWith({
      pullRequest: {
        labelEvents: [
          labelEvent('labeled', HUMAN, BEFORE_PUSH),
          labelEvent('unlabeled', AGENT),
        ],
      },
    });

    expect(decide(facts).hold).toBe(true);
    expect(rulesFired(facts)).toEqual(['label-removed']);
  });

  it('still holds when someone else removed the label from the issue', () => {
    const issue = {
      number: 12,
      labels: [],
      labelEvents: [
        labelEvent('labeled', HUMAN),
        labelEvent('unlabeled', AGENT),
      ],
    };

    expect(rulesFired(factsWith({ closingIssues: [issue] }))).toEqual([
      'label-removed',
    ]);
  });

  it('does not hold once the human removed the label and nothing else fires', () => {
    const facts = factsWith({
      pullRequest: {
        labelEvents: [
          labelEvent('labeled', AGENT),
          labelEvent('unlabeled', HUMAN),
        ],
      },
    });

    expect(decide(facts)).toMatchObject({ hold: false, reasons: [] });
  });

  it('lets the human release a pull request the rules still hold', () => {
    const facts = factsWith({
      files: [changedFile('app/pages/billing.vue', { status: 'added' })],
      pullRequest: {
        labelEvents: [
          labelEvent('labeled', AGENT),
          labelEvent('unlabeled', HUMAN),
        ],
      },
    });

    expect(decide(facts)).toMatchObject({ hold: false, released: true });
    expect(rulesFired(facts)).toEqual(['new-screen']);
  });

  it('ends the release when a commit lands after it', () => {
    const facts = factsWith({
      files: [changedFile('app/pages/billing.vue', { status: 'added' })],
      pullRequest: {
        labelEvents: [
          labelEvent('labeled', AGENT, BEFORE_PUSH),
          labelEvent('unlabeled', HUMAN, BEFORE_PUSH),
        ],
      },
    });

    expect(decide(facts)).toMatchObject({ hold: true, released: false });
  });

  it('does not treat a removal by someone else as a release', () => {
    const facts = factsWith({
      files: [changedFile('app/pages/billing.vue', { status: 'added' })],
      pullRequest: {
        labelEvents: [
          labelEvent('labeled', HUMAN),
          labelEvent('unlabeled', AGENT),
        ],
      },
    });

    expect(decide(facts)).toMatchObject({ hold: true, released: false });
  });
});

// A stand-in for the `gh` command: answers by the first argument that names a
// resource, and records every call.
function fakeGithub(answers) {
  const calls = [];
  const answerFor = (args) =>
    Object.entries(answers).find(([key]) =>
      args.some((argument) => argument.includes(key)),
    )?.[1];

  return {
    calls,
    run(args) {
      calls.push(args);
      const answer = answerFor(args);

      if (answer === undefined) {
        return { ok: false, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
      }

      return typeof answer === 'string'
        ? { ok: true, stdout: answer, stderr: '' }
        : { ok: false, stdout: '', stderr: answer.error };
    },
  };
}

const lines = (...objects) =>
  objects.map((object) => JSON.stringify(object)).join('\n');

const pullRequestView = (overrides = {}) =>
  JSON.stringify({
    number: 7,
    body: CLEAN_BODY,
    labels: [{ name: 'p2' }],
    headRefOid: HEAD,
    baseRefName: 'main',
    commits: [{ committedDate: BEFORE_PUSH }, { committedDate: PUSHED_AT }],
    closingIssuesReferences: [
      { number: 12, repository: { name: 'app', owner: { login: 'acme' } } },
      { number: 3, repository: { name: 'other', owner: { login: 'acme' } } },
    ],
    ...overrides,
  });

const githubAnswers = (overrides = {}) => ({
  'number,body,labels': pullRequestView(),
  'pulls/7/files': lines(
    {
      path: 'app/pages/[id].vue',
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 3,
    },
    {
      path: 'server/db/schema.ts',
      previousPath: null,
      status: 'modified',
      additions: 9,
      deletions: 9,
    },
  ),
  'contents/app/pages/%5Bid%5D.vue?ref=main': 'one\ntwo\nthree\nfour',
  'contents/.github/CODEOWNERS?ref=main': '/server/db/ @maintainer\n',
  'issues/7/timeline': '',
  'issues/12/timeline': lines({
    event: 'labeled',
    actor: HUMAN,
    at: BEFORE_PUSH,
  }),
  'repos/acme/app/issues/12': JSON.stringify([NEEDS_EYES_LABEL]),
  ...overrides,
});

describe('hold reasons: reading GitHub', () => {
  it('collects the pull request, its files, CODEOWNERS and its issues', () => {
    const facts = gatherFacts(fakeGithub(githubAnswers()), {
      repo: REPO,
      number: '7',
    });

    expect(facts).toEqual({
      pullRequest: {
        number: 7,
        body: CLEAN_BODY,
        labels: ['p2'],
        headCommit: HEAD,
        lastCommitAt: PUSHED_AT,
        labelEvents: [],
      },
      files: [
        {
          path: 'app/pages/[id].vue',
          previousPath: null,
          status: 'modified',
          additions: 3,
          deletions: 3,
          baseLines: 4,
        },
        {
          path: 'server/db/schema.ts',
          previousPath: null,
          status: 'modified',
          additions: 9,
          deletions: 9,
          baseLines: null,
        },
      ],
      codeowners: '/server/db/ @maintainer\n',
      closingIssues: [
        {
          number: 12,
          labels: [NEEDS_EYES_LABEL],
          labelEvents: [{ event: 'labeled', actor: HUMAN, at: BEFORE_PUSH }],
        },
      ],
    });
  });

  it('reads CODEOWNERS from the base branch, never the pull request branch', () => {
    const github = fakeGithub(
      githubAnswers({
        'number,body,labels': pullRequestView({ baseRefName: 'release' }),
        'contents/.github/CODEOWNERS?ref=release': '/docs/ @maintainer\n',
      }),
    );

    expect(gatherFacts(github, { repo: REPO, number: '7' }).codeowners).toBe(
      '/docs/ @maintainer\n',
    );
  });

  it('treats a repository without CODEOWNERS as having no held paths', () => {
    const answers = githubAnswers();
    delete answers['contents/.github/CODEOWNERS?ref=main'];

    expect(
      gatherFacts(fakeGithub(answers), { repo: REPO, number: '7' }).codeowners,
    ).toBeNull();
  });

  it('fails instead of guessing when CODEOWNERS cannot be fetched', () => {
    const github = fakeGithub(
      githubAnswers({
        'contents/.github/CODEOWNERS?ref=main': { error: 'HTTP 502' },
      }),
    );

    expect(() => gatherFacts(github, { repo: REPO, number: '7' })).toThrow(
      /CODEOWNERS on main failed: HTTP 502/,
    );
  });
});

describe('hold reasons: command line', () => {
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const configPath = 'agents.config.json';
  const printed = () => JSON.parse(stdout.mock.calls.at(-1)[0]);

  afterEach(() => {
    stdout.mockClear();
    stderr.mockClear();
  });

  it('skips a repository that is not listed, without calling GitHub', () => {
    const github = fakeGithub({});
    const exit = main(
      ['--config', configPath, '--repo', 'acme/not-listed', '--pr', '7'],
      github,
    );

    expect(exit).toBe(0);
    expect(github.calls).toEqual([]);
    expect(printed()).toMatchObject({
      hold: false,
      skipped: 'not-listed is not in needsEyes.repos',
    });
  });

  it('exits 2 and prints no decision when GitHub cannot be read', () => {
    const listed = readConfig().needsEyes.repos[0];
    const exit = main(
      ['--config', configPath, '--repo', `acme/${listed}`, '--pr', '7'],
      fakeGithub({ 'number,body,labels': { error: 'HTTP 502' } }),
    );

    expect(exit).toBe(2);
    expect(stdout).not.toHaveBeenCalled();
  });

  it('exits 2 without its three options', () => {
    expect(main(['--repo', REPO], fakeGithub({}))).toBe(2);
  });
});

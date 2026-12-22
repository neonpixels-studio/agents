#!/usr/bin/env node
// Says whether a pull request should wait for the human's eyes before it
// merges, and why. It only reports: the orchestrator adds the `needs-eyes`
// label and one comment. See CLAUDE.md → Needs Eyes.
//
// Usage:
//   node scripts/hold-reasons.mjs --config agents.config.json --repo <owner>/<repo> --pr <number>
//
// Prints {"hold", "released", "labeled", "skipped", "reasons": [{"rule",
// "detail"}], "headCommit"}. `hold` is true when at least one rule fired and
// the human has not released the pull request. Exits 0 with a decision and 2
// when GitHub could not be read, which the caller must treat as a hold.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ghCommand, jsonLines, output } from './github-cli.mjs';
import { heldPaths } from './held-paths.mjs';

export const NEEDS_EYES_LABEL = 'needs-eyes';
const UNTRUSTED_LABEL = 'untrusted-origin';
// Nuxt's conventions, with and without the `app/` directory.
const SCREEN_DIRECTORIES = [
  'app/pages/',
  'app/layouts/',
  'app/components/',
  'pages/',
  'layouts/',
  'components/',
];
const ROUTE_DIRECTORIES = ['server/api/', 'server/routes/'];
const TEST_FILE = /\.(test|spec)\.[^/]+$|(^|\/)__snapshots__\//;
const REWRITE_SHARE = 0.5;
const OPEN_DECISIONS = /^[\s*-]*Open decisions:[ \t]*(?<value>.*)$/im;
const REVIEW_LOOP = /^[\s*-]*Review loop:[ \t]*(?<value>.*)$/im;
const NO_OPEN_DECISIONS = 'none';
const CLEAN_REVIEW_LOOP = 'clean';
const NOT_FOUND = /HTTP 404/;
const RAW_CONTENT = 'Accept: application/vnd.github.raw';
const SPOT_CHECK_ONE_IN = 10;
const HASH_PREFIX_LENGTH = 8;
const EXIT_DECIDED = 0;
const EXIT_UNREADABLE = 2;

const reason = (rule, detail) => ({ rule, detail });

const isUnder = (path, directories) =>
  directories.some((directory) => path.startsWith(directory));

const isScreen = (file) =>
  isUnder(file.path, SCREEN_DIRECTORIES) && !TEST_FILE.test(file.path);

const isRoute = (file) =>
  isUnder(file.path, ROUTE_DIRECTORIES) && !TEST_FILE.test(file.path);

function heldPathReasons({ files, codeowners }) {
  if (codeowners === null) {
    return [];
  }

  const paths = files.flatMap((file) => [file.path, file.previousPath]);
  const { held, errors } = heldPaths(paths.filter(Boolean), codeowners);
  const unreadable = errors.map((error) =>
    reason('held-path', `CODEOWNERS cannot be read (${error})`),
  );
  const owned = held.map((entry) =>
    reason('held-path', `${entry.path} is owned (${entry.pattern})`),
  );

  return [...unreadable, ...owned];
}

function newFileReasons({ files }) {
  const added = files.filter((file) => file.status === 'added');
  const screens = added
    .filter(isScreen)
    .map((file) => reason('new-screen', `adds ${file.path}`));
  const routes = added
    .filter(isRoute)
    .map((file) => reason('new-route', `adds ${file.path}`));

  return [...screens, ...routes];
}

function isRewrite(file) {
  if (file.status !== 'modified' || !file.baseLines) {
    return false;
  }

  return file.deletions / file.baseLines > REWRITE_SHARE;
}

function rewriteReasons({ files }) {
  const screens = files.filter(isScreen);
  const removed = screens
    .filter((file) => file.status === 'removed')
    .map((file) => reason('rewritten-screen', `removes ${file.path}`));
  const rewritten = screens
    .filter(isRewrite)
    .map((file) =>
      reason(
        'rewritten-screen',
        `replaces ${file.deletions} of ${file.baseLines} lines in ${file.path}`,
      ),
    );

  return [...removed, ...rewritten];
}

function untrustedReasons({ pullRequest }) {
  return pullRequest.labels.includes(UNTRUSTED_LABEL)
    ? [reason('untrusted-origin', `is labeled ${UNTRUSTED_LABEL}`)]
    : [];
}

const declared = (body, pattern) =>
  body
    .match(pattern)
    ?.groups.value.trim()
    .replace(/^[*\s]+|[.\s]+$/g, '');

function declarationReasons({ pullRequest }, declaration) {
  const value = declared(pullRequest.body ?? '', declaration.pattern);

  if (value === undefined || value === '') {
    return [
      reason(declaration.rule, `the body has no "${declaration.name}:" line`),
    ];
  }

  return value.toLowerCase() === declaration.expected
    ? []
    : [reason(declaration.rule, `${declaration.name}: ${value}`)];
}

const DECLARATIONS = [
  {
    rule: 'open-decision',
    name: 'Open decisions',
    pattern: OPEN_DECISIONS,
    expected: NO_OPEN_DECISIONS,
  },
  {
    rule: 'review-loop',
    name: 'Review loop',
    pattern: REVIEW_LOOP,
    expected: CLEAN_REVIEW_LOOP,
  },
];

function packagesRepoReasons(facts, { config, repoName }) {
  return config.sharedPackages?.repo === repoName
    ? [reason('packages-repo', `${repoName} publishes the shared packages`)]
    : [];
}

const lastLabelEvent = (labelEvents) => labelEvents.at(-1);

// The label only counts as gone when the human took it off. A removal by
// anyone else leaves the item held.
function removedByOther(labelEvents, human) {
  const last = lastLabelEvent(labelEvents);

  return last?.event === 'unlabeled' && last.actor !== human ? last : null;
}

function labelReasonsFor(item, name, human) {
  if (item.labels.includes(NEEDS_EYES_LABEL)) {
    return [reason('label', `${name} is labeled ${NEEDS_EYES_LABEL}`)];
  }

  const removal = removedByOther(item.labelEvents, human);

  return removal
    ? [
        reason(
          'label-removed',
          `${NEEDS_EYES_LABEL} was removed from ${name} by ${removal.actor}; only ${human} can release it`,
        ),
      ]
    : [];
}

function labelReasons({ pullRequest, closingIssues }, { config }) {
  const human = config.identities.human;
  const fromIssues = closingIssues.flatMap((issue) =>
    labelReasonsFor(issue, `#${issue.number}, which this closes,`, human),
  );

  return [
    ...labelReasonsFor(pullRequest, 'the pull request', human),
    ...fromIssues,
  ];
}

// The human releases a held pull request by removing the label. A push after
// that is a new change set, so it ends the release.
function isReleased({ pullRequest }, human) {
  const last = lastLabelEvent(pullRequest.labelEvents);
  const removedByHuman = last?.event === 'unlabeled' && last.actor === human;

  return removedByHuman && last.at > pullRequest.lastCommitAt;
}

const RULES = [
  labelReasons,
  packagesRepoReasons,
  untrustedReasons,
  heldPathReasons,
  newFileReasons,
  rewriteReasons,
  ...DECLARATIONS.map(
    (declaration) => (facts) => declarationReasons(facts, declaration),
  ),
];

export function isEnabledFor(config, repoName) {
  return (config.needsEyes?.repos ?? []).includes(repoName);
}

const mergesOnItsOwn = (config, repoName) =>
  config.autoMerge?.agentPrs === true &&
  (config.autoMerge.repos ?? []).includes(repoName);

// The same pull request always gets the same answer, so a run cannot re-roll
// until it wins, and nothing the worker writes changes it.
function isSpotChecked(repoName, number) {
  const digest = createHash('sha256')
    .update(`${repoName}#${number}`)
    .digest('hex');

  return (
    parseInt(digest.slice(0, HASH_PREFIX_LENGTH), 16) % SPOT_CHECK_ONE_IN === 0
  );
}

// One in ten of the pull requests that would merge on their own is held
// anyway, so the human keeps seeing a sample of what nothing flagged.
function spotCheckReasons(facts, { config, repoName }, otherReasons) {
  const applies =
    otherReasons.length === 0 &&
    mergesOnItsOwn(config, repoName) &&
    isSpotChecked(repoName, facts.pullRequest.number);

  return applies
    ? [
        reason(
          'spot-check',
          `spot check: 1 in ${SPOT_CHECK_ONE_IN} is held at random`,
        ),
      ]
    : [];
}

export function holdDecision(facts, { config, repoName }) {
  const ruleReasons = RULES.flatMap((rule) =>
    rule(facts, { config, repoName }),
  );
  const reasons = [
    ...ruleReasons,
    ...spotCheckReasons(facts, { config, repoName }, ruleReasons),
  ];
  const released = isReleased(facts, config.identities.human);

  return {
    hold: reasons.length > 0 && !released,
    released,
    labeled: facts.pullRequest.labels.includes(NEEDS_EYES_LABEL),
    skipped: null,
    reasons,
    headCommit: facts.pullRequest.headCommit,
  };
}

const skippedDecision = (repoName) => ({
  hold: false,
  released: false,
  labeled: false,
  skipped: `${repoName} is not in needsEyes.repos`,
  reasons: [],
  headCommit: null,
});

// Everything below talks to GitHub through `github.run(args)`, which returns
// {ok, stdout, stderr}, so the rules above and the fetching here are tested
// without the network.

const encodedPath = (path) => path.split('/').map(encodeURIComponent).join('/');

// Returns null when the file does not exist on that branch.
function fileOnBranch(github, repo, path, branch) {
  const result = github.run([
    'api',
    `repos/${repo}/contents/${encodedPath(path)}?ref=${encodeURIComponent(branch)}`,
    '-H',
    RAW_CONTENT,
  ]);

  if (result.ok) {
    return result.stdout;
  }

  if (NOT_FOUND.test(result.stderr)) {
    return null;
  }

  throw new Error(
    `reading ${path} on ${branch} failed: ${result.stderr.trim()}`,
  );
}

const FILES_FILTER =
  '.[] | {path: .filename, previousPath: .previous_filename, status, additions, deletions}';

function changedFiles(github, repo, number) {
  return jsonLines(
    output(github, [
      'api',
      '--paginate',
      `repos/${repo}/pulls/${number}/files`,
      '--jq',
      FILES_FILTER,
    ]),
  );
}

const lineCount = (text) => text.split('\n').length;

function withBaseLines(github, repo, baseBranch, file) {
  const needsBaseLines =
    file.status === 'modified' && isScreen(file) && file.deletions > 0;

  if (!needsBaseLines) {
    return { ...file, baseLines: null };
  }

  const base = fileOnBranch(github, repo, file.path, baseBranch);

  return { ...file, baseLines: base === null ? null : lineCount(base) };
}

const LABEL_EVENTS_FILTER = `.[] | select(.event == "labeled" or .event == "unlabeled") | select(.label.name == "${NEEDS_EYES_LABEL}") | {event, actor: .actor.login, at: .created_at}`;

function labelEvents(github, repo, number) {
  return jsonLines(
    output(github, [
      'api',
      '--paginate',
      `repos/${repo}/issues/${number}/timeline`,
      '--jq',
      LABEL_EVENTS_FILTER,
    ]),
  );
}

function closingIssue(github, repo, number) {
  const labels = JSON.parse(
    output(github, [
      'api',
      `repos/${repo}/issues/${number}`,
      '--jq',
      '[.labels[].name]',
    ]),
  );

  return { number, labels, labelEvents: labelEvents(github, repo, number) };
}

const PULL_REQUEST_FIELDS =
  'number,body,labels,headRefOid,baseRefName,commits,closingIssuesReferences';

const isInRepo = (reference, repo) =>
  `${reference.repository.owner.login}/${reference.repository.name}` === repo;

export function gatherFacts(github, { repo, number }) {
  const view = JSON.parse(
    output(github, [
      'pr',
      'view',
      String(number),
      '--repo',
      repo,
      '--json',
      PULL_REQUEST_FIELDS,
    ]),
  );
  const files = changedFiles(github, repo, number).map((file) =>
    withBaseLines(github, repo, view.baseRefName, file),
  );
  const closingIssues = (view.closingIssuesReferences ?? [])
    .filter((reference) => isInRepo(reference, repo))
    .map((reference) => closingIssue(github, repo, reference.number));

  return {
    pullRequest: {
      number: view.number,
      body: view.body,
      labels: view.labels.map((label) => label.name),
      headCommit: view.headRefOid,
      lastCommitAt: view.commits.at(-1)?.committedDate ?? '',
      labelEvents: labelEvents(github, repo, number),
    },
    files,
    codeowners: fileOnBranch(
      github,
      repo,
      '.github/CODEOWNERS',
      view.baseRefName,
    ),
    closingIssues,
  };
}

function optionValue(args, name) {
  const index = args.indexOf(name);

  return index === -1 ? undefined : args[index + 1];
}

function decide({ configPath, repo, number }, github) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const repoName = repo.split('/').pop();

  if (!isEnabledFor(config, repoName)) {
    return skippedDecision(repoName);
  }

  return holdDecision(gatherFacts(github, { repo, number }), {
    config,
    repoName,
  });
}

export function main(args, github = ghCommand) {
  const options = {
    configPath: optionValue(args, '--config'),
    repo: optionValue(args, '--repo'),
    number: optionValue(args, '--pr'),
  };

  if (!options.configPath || !options.repo || !options.number) {
    console.error(
      'usage: hold-reasons.mjs --config <path> --repo <owner>/<repo> --pr <number>',
    );
    return EXIT_UNREADABLE;
  }

  try {
    console.log(JSON.stringify(decide(options, github)));
    return EXIT_DECIDED;
  } catch (error) {
    console.error(`hold-reasons: ${error.message}`);
    return EXIT_UNREADABLE;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}

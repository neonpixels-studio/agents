#!/usr/bin/env node
// Decides whether a pull request may merge without the human's review. Three
// kinds can qualify: a Dependabot patch or minor bump that went green untouched,
// a `ci-fix` pull request that changes nothing but lockfiles and the audit
// allowlist, and any other agent pull request that the hold rules
// (scripts/hold-reasons.mjs) did not hold. Everything else gets a review
// request as before. See CLAUDE.md → Auto-Merge.
//
// Usage:
//   gh pr view <PR-URL> --json author,title,body,labels,isDraft,mergeStateStatus,headRefOid,commits,statusCheckRollup,files,reviewDecision,reviewRequests,reviews,comments \
//     | node scripts/auto-merge-eligibility.mjs --config agents.config.json --repo <repo-name> [--hold-decision <file>] [--spec-check <file>]
//
// `--hold-decision` is the output of hold-reasons.mjs for the same pull
// request. An agent pull request is never eligible without it. `--spec-check`
// is the verifier's verdict (see CLAUDE.md → Spec Check); in a repo listed in
// `specCheck.repos` an agent pull request is never eligible without that
// either.
//
// Prints {"kind": "dependabot" | "ci-fix" | "agent" | null, "eligible": boolean,
// "reasons": [...], "headCommit": "<sha>"}. `reasons` lists every hold; it is
// empty exactly when `eligible` is true. `headCommit` is the commit that was
// judged, for `gh pr merge --match-head-commit`, so a push that lands after
// this decision is never merged on the strength of it.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEPENDABOT_LOGINS = ['app/dependabot', 'dependabot[bot]', 'dependabot'];
const CI_FIX_LABEL = 'ci-fix';
const HOLD_LABELS = ['blocked', 'ci-held', 'untrusted-origin', 'needs-eyes'];
const MERGEABLE_STATES = ['CLEAN', 'HAS_HOOKS'];
const PASSING_CONCLUSIONS = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
// Data files only. A `package.json` override or a JavaScript allowlist can run
// code in CI, so a ci-fix that touches either still goes to the human.
const CI_FIX_PATHS = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'audit-allowlist.json',
];
const TITLE_BUMP = /\bbump (?<name>\S+) from (?<from>\S+) to (?<to>\S+)/i;
const BODY_BUMP =
  /^Updates `(?<name>[^`]+)` from (?<from>\S+) to (?<to>\S+)$/gm;
const VERSION = /^v?(?<major>\d+)\.\d+/;

const CI_FIX_KIND = 'ci-fix';
const AGENT_KIND = 'agent';
const CHANGES_REQUESTED = 'CHANGES_REQUESTED';
const APPROVED = 'APPROVED';
const PASSING_SPEC_VERDICTS = ['pass', 'no-criteria'];

const KINDS = {
  dependabot: { flag: 'dependabot', holds: dependabotHolds },
  [CI_FIX_KIND]: { flag: 'ciFix', holds: ciFixHolds },
  [AGENT_KIND]: { flag: 'agentPrs', holds: agentHolds },
};

const labelNames = (pullRequest) =>
  (pullRequest.labels ?? []).map((label) => label.name);

function kindOf(pullRequest, config) {
  const login = pullRequest.author?.login;

  if (DEPENDABOT_LOGINS.includes(login)) {
    return 'dependabot';
  }

  if (login !== config.identities.agent) {
    return null;
  }

  return labelNames(pullRequest).includes(CI_FIX_LABEL)
    ? CI_FIX_KIND
    : AGENT_KIND;
}

function configHolds(kind, config, repo) {
  const autoMerge = config.autoMerge ?? {};
  const flag = KINDS[kind].flag;
  const flagOff = autoMerge[flag] === true ? [] : [`autoMerge.${flag} is off`];
  const repoNotListed = (autoMerge.repos ?? []).includes(repo)
    ? []
    : [`${repo} is not in autoMerge.repos`];
  const isPackagesRepo =
    config.sharedPackages?.repo === repo
      ? [`${repo} publishes the shared packages`]
      : [];

  return [...flagOff, ...repoNotListed, ...isPackagesRepo];
}

function stateHolds(pullRequest) {
  const noHead = pullRequest.headRefOid ? [] : ['head commit is unknown'];
  const draft = pullRequest.isDraft ? ['is a draft'] : [];
  const heldLabels = labelNames(pullRequest)
    .filter((name) => HOLD_LABELS.includes(name))
    .map((name) => `is labeled ${name}`);
  const notMergeable = MERGEABLE_STATES.includes(pullRequest.mergeStateStatus)
    ? []
    : [`merge state is ${pullRequest.mergeStateStatus ?? 'unknown'}`];

  return [...noHead, ...draft, ...heldLabels, ...notMergeable];
}

// `gh` reports a check run (name, status, conclusion) or a commit status
// (context, state) depending on how the check was posted.
function checkPassed(check) {
  if (check.__typename === 'StatusContext') {
    return check.state === 'SUCCESS';
  }

  return (
    check.status === 'COMPLETED' &&
    PASSING_CONCLUSIONS.includes(check.conclusion)
  );
}

function checkHolds(pullRequest) {
  const checks = pullRequest.statusCheckRollup ?? [];

  if (checks.length === 0) {
    return ['no checks have reported'];
  }

  return checks
    .filter((check) => !checkPassed(check))
    .map((check) => `check is not green: ${check.name ?? check.context}`);
}

function bumpsIn(pullRequest) {
  const titleBump = TITLE_BUMP.exec(pullRequest.title ?? '')?.groups;
  const bodyBumps = [...(pullRequest.body ?? '').matchAll(BODY_BUMP)].map(
    (match) => match.groups,
  );

  return titleBump ? [titleBump, ...bodyBumps] : bodyBumps;
}

// Same major number means patch or minor, which is how Dependabot's own
// minor-and-patch group sorts updates. That includes a 0.x minor (0.33 → 0.34),
// which semver allows to be breaking: the required checks are the safeguard.
function bumpHold(bump) {
  const from = VERSION.exec(bump.from)?.groups;
  const to = VERSION.exec(bump.to)?.groups;

  if (!from || !to) {
    return [
      `cannot read the versions of ${bump.name}: ${bump.from} → ${bump.to}`,
    ];
  }

  return from.major === to.major
    ? []
    : [`major bump: ${bump.name} ${bump.from} → ${bump.to}`];
}

function commitAuthors(pullRequest) {
  return (pullRequest.commits ?? []).flatMap((commit) =>
    (commit.authors ?? []).map((author) => author.login),
  );
}

function dependabotHolds(pullRequest) {
  const bumps = bumpsIn(pullRequest);
  const unreadable =
    bumps.length === 0 ? ['cannot read which versions this bumps'] : [];
  const otherAuthors = [
    ...new Set(
      commitAuthors(pullRequest).filter(
        (login) => !DEPENDABOT_LOGINS.includes(login),
      ),
    ),
  ];
  const handFixed =
    otherAuthors.length === 0
      ? []
      : [`has commits from ${otherAuthors.join(', ')}`];

  return [...unreadable, ...bumps.flatMap(bumpHold), ...handFixed];
}

function ciFixHolds(pullRequest) {
  const paths = (pullRequest.files ?? []).map((file) => file.path);

  if (paths.length === 0) {
    return ['changes no files'];
  }

  const outside = paths.filter((path) => !CI_FIX_PATHS.includes(path));

  return outside.length === 0
    ? []
    : [
        `changes more than lockfiles and the audit allowlist: ${outside.join(', ')}`,
      ];
}

// The hold rules must have run, in this repo, on the commit being merged, and
// must not have held it.
function holdDecisionHolds(pullRequest, holdDecision) {
  if (!holdDecision) {
    return ['the hold rules have not been run'];
  }

  if (holdDecision.skipped) {
    return [`the hold rules do not run here: ${holdDecision.skipped}`];
  }

  if (holdDecision.headCommit !== pullRequest.headRefOid) {
    return ['the hold rules judged a different commit'];
  }

  if (holdDecision.hold === false) {
    return [];
  }

  const details = (holdDecision.reasons ?? []).map(
    (reason) => `held: ${reason.detail}`,
  );

  return details.length > 0 ? details : ['held by the hold rules'];
}

function humanSpokeAfterLastCommit(pullRequest, human) {
  const lastCommitAt = (pullRequest.commits ?? []).at(-1)?.committedDate ?? '';
  const comments = pullRequest.comments.map((comment) => ({
    login: comment.author?.login,
    at: comment.createdAt,
  }));
  const reviews = pullRequest.reviews
    .filter((review) => review.state !== APPROVED)
    .map((review) => ({ login: review.author?.login, at: review.submittedAt }));

  return [...comments, ...reviews].some(
    (entry) => entry.login === human && entry.at > lastCommitAt,
  );
}

// A pull request the human is already looking at is theirs to merge.
function reviewHolds(pullRequest, human) {
  const known = ['reviewRequests', 'reviews', 'comments'].every((field) =>
    Array.isArray(pullRequest[field]),
  );

  if (!known) {
    return ['review state is unknown'];
  }

  const requested = pullRequest.reviewRequests.some(
    (request) => request.login === human,
  )
    ? [`review is already requested from ${human}`]
    : [];
  const changesRequested =
    pullRequest.reviewDecision === CHANGES_REQUESTED
      ? ['changes were requested']
      : [];
  const spoke = humanSpokeAfterLastCommit(pullRequest, human)
    ? [`${human} commented after the last commit`]
    : [];

  return [...requested, ...changesRequested, ...spoke];
}

// Where the spec check is on, the verifier must have passed the commit being
// merged. Elsewhere it is not asked for.
function specCheckHolds(pullRequest, { config, repo, specCheck }) {
  if (!(config.specCheck?.repos ?? []).includes(repo)) {
    return [];
  }

  if (!specCheck) {
    return ['the spec check has not been run'];
  }

  if (specCheck.headCommit !== pullRequest.headRefOid) {
    return ['the spec check judged a different commit'];
  }

  return PASSING_SPEC_VERDICTS.includes(specCheck.verdict)
    ? []
    : [`the spec check did not pass: ${specCheck.verdict ?? 'no verdict'}`];
}

function agentHolds(pullRequest, context) {
  return [
    ...holdDecisionHolds(pullRequest, context.holdDecision),
    ...reviewHolds(pullRequest, context.config.identities.human),
    ...specCheckHolds(pullRequest, context),
  ];
}

function decisionFor(kind, pullRequest, context) {
  const reasons = [
    ...configHolds(kind, context.config, context.repo),
    ...stateHolds(pullRequest),
    ...checkHolds(pullRequest),
    ...KINDS[kind].holds(pullRequest, context),
  ];

  return {
    kind,
    eligible: reasons.length === 0,
    reasons,
    headCommit: pullRequest.headRefOid ?? null,
  };
}

export function autoMergeDecision(pullRequest, context) {
  const kind = kindOf(pullRequest, context.config);

  if (kind === null) {
    return {
      kind,
      eligible: false,
      reasons: ['not a Dependabot or agent pull request'],
      headCommit: pullRequest.headRefOid ?? null,
    };
  }

  const decision = decisionFor(kind, pullRequest, context);

  if (kind !== CI_FIX_KIND || decision.eligible) {
    return decision;
  }

  // A ci-fix that changes more than lockfiles can still merge the way any
  // other agent pull request does.
  const asAgent = decisionFor(AGENT_KIND, pullRequest, context);

  return asAgent.eligible ? asAgent : decision;
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function optionalJson(path) {
  return path ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function main(args) {
  const configPath = optionValue(args, '--config');
  const repo = optionValue(args, '--repo');

  if (!configPath || !repo) {
    console.error(
      'usage: auto-merge-eligibility.mjs --config <path> --repo <repo-name> [--hold-decision <file>] [--spec-check <file>] < pull-request.json',
    );
    return 2;
  }

  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const context = {
    config,
    repo,
    holdDecision: optionalJson(optionValue(args, '--hold-decision')),
    specCheck: optionalJson(optionValue(args, '--spec-check')),
  };
  const pullRequest = JSON.parse(readFileSync(0, 'utf8'));
  console.log(JSON.stringify(autoMergeDecision(pullRequest, context)));

  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}

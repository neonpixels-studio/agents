#!/usr/bin/env node
// After a production deploy, checks two things Sentry can answer: whether the
// errors that deploy claimed to fix have been seen since, and whether the
// repo's scheduled jobs are checking in. See CLAUDE.md → Post-Deploy Check.
//
// Usage:
//   node scripts/post-deploy-check.mjs --config agents.config.json --repo <owner>/<repo>
//
// Needs SENTRY_AUTH_TOKEN. Prints {"skipped", "deployedCommit", "deployedAt",
// "fixes": [{"shortId", "pullRequest", "state", "lastSeen"}], "monitors":
// [{"slug", "state"}], "problems": [...]}. `problems` is what to report; it is
// empty when everything checked is fine. Exits 0 with a result and 2 when
// GitHub or Sentry could not be read.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ghCommand } from './github-cli.mjs';
import { sentryApi } from './sentry-api.mjs';
import {
  commitsBetween,
  mergedSince,
  successfulDeploys,
} from './undeployed-merges.mjs';

// `Fixes BASIN-13`, never `Fixes #13`.
const SENTRY_FIX = /\bFixes\s+(?<shortId>[A-Z][A-Z0-9]*-[A-Z0-9]+)\b/g;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const MONITOR_OK = 'ok';
const MONITOR_DISABLED = 'disabled';
// The deploy time is when its workflow run started. The old build keeps
// serving, and can keep failing, until the new one is live.
const DEPLOY_GRACE_MILLISECONDS = 60 * 60 * 1000;
const DEPLOYS_TO_COMPARE = 2;
const EXIT_CHECKED = 0;
const EXIT_UNREADABLE = 2;

export function claimedFixes(pullRequests, deployedCommits) {
  const deployed = new Set(deployedCommits);

  return pullRequests
    .filter((pullRequest) => deployed.has(pullRequest.mergeCommit?.oid))
    .flatMap((pullRequest) =>
      [...(pullRequest.body ?? '').matchAll(SENTRY_FIX)].map((match) => ({
        shortId: match.groups.shortId,
        pullRequest: pullRequest.number,
      })),
    );
}

// Sentry reopens an issue as a regression only when it fires in a newer
// release, so an event after the deploy counts here whatever its status.
export function fixState(group, deployedAt) {
  if (group === null) {
    return { state: 'not-in-sentry', lastSeen: null };
  }

  const live = Date.parse(deployedAt) + DEPLOY_GRACE_MILLISECONDS;
  const seenAgain = Date.parse(group.lastSeen) > live;

  return {
    state: seenAgain ? 'seen-after-deploy' : 'quiet',
    lastSeen: group.lastSeen,
  };
}

function environmentStates(monitor) {
  return (monitor.environments ?? []).map((environment) => environment.status);
}

export function monitorState(monitor) {
  if (monitor.status === MONITOR_DISABLED) {
    return MONITOR_DISABLED;
  }

  const failing = environmentStates(monitor).find(
    (status) => status !== MONITOR_OK,
  );

  return failing ?? MONITOR_OK;
}

export function problemsIn({ fixes, monitors }) {
  const seenAgain = fixes
    .filter((fix) => fix.state === 'seen-after-deploy')
    .map(
      (fix) =>
        `${fix.shortId} (fixed by #${fix.pullRequest}) was seen after the deploy, last at ${fix.lastSeen}`,
    );
  const failing = monitors
    .filter(
      (monitor) => ![MONITOR_OK, MONITOR_DISABLED].includes(monitor.state),
    )
    .map((monitor) => `scheduled job ${monitor.slug} is ${monitor.state}`);

  return [...seenAgain, ...failing];
}

async function read(sentry, path) {
  const response = await sentry.get(path);

  if (response.status === HTTP_NOT_FOUND) {
    return null;
  }

  if (response.status !== HTTP_OK) {
    throw new Error(`Sentry ${path} answered ${response.status}`);
  }

  return response.body;
}

async function checkedFix(sentry, org, fix, deployedAt) {
  const found = await read(
    sentry,
    `/organizations/${org}/shortids/${fix.shortId}/`,
  );

  return { ...fix, ...fixState(found?.group ?? null, deployedAt) };
}

async function projectMonitors(sentry, org, project) {
  const monitors =
    (await read(sentry, `/organizations/${org}/monitors/?per_page=100`)) ?? [];

  return monitors
    .filter((monitor) => monitor.project?.slug === project)
    .map((monitor) => ({ slug: monitor.slug, state: monitorState(monitor) }));
}

const skipped = (why) => ({
  skipped: why,
  deployedCommit: null,
  deployedAt: null,
  fixes: [],
  monitors: [],
  problems: [],
});

function skipReason(config, repoName) {
  if (!config.deployWorkflows?.[repoName]) {
    return `${repoName} has no entry in deployWorkflows`;
  }

  if (!config.sentry?.enabled || !config.sentry.projects?.[repoName]) {
    return `${repoName} has no Sentry project`;
  }

  return null;
}

function deployedPullRequests(github, repo, [latest, previous]) {
  return {
    pullRequests: mergedSince(github, repo, previous.createdAt),
    commits: commitsBetween(github, repo, previous.headSha, latest.headSha),
  };
}

export async function postDeployCheck({ github, sentry }, { config, repo }) {
  const repoName = repo.split('/').pop();
  const reason = skipReason(config, repoName);

  if (reason) {
    return skipped(reason);
  }

  const deploys = successfulDeploys(
    github,
    repo,
    config.deployWorkflows[repoName],
    DEPLOYS_TO_COMPARE,
  );

  if (deploys.length < DEPLOYS_TO_COMPARE) {
    return skipped('fewer than two successful deploys to compare');
  }

  const [latest] = deploys;
  const { pullRequests, commits } = deployedPullRequests(github, repo, deploys);
  const org = config.sentry.org;
  const fixes = await Promise.all(
    claimedFixes(pullRequests, commits).map((fix) =>
      checkedFix(sentry, org, fix, latest.createdAt),
    ),
  );
  const monitors = await projectMonitors(
    sentry,
    org,
    config.sentry.projects[repoName],
  );

  return {
    skipped: null,
    deployedCommit: latest.headSha,
    deployedAt: latest.createdAt,
    fixes,
    monitors,
    problems: problemsIn({ fixes, monitors }),
  };
}

function optionValue(args, name) {
  const index = args.indexOf(name);

  return index === -1 ? undefined : args[index + 1];
}

export async function main(args, services) {
  const configPath = optionValue(args, '--config');
  const repo = optionValue(args, '--repo');

  if (!configPath || !repo) {
    console.error(
      'usage: post-deploy-check.mjs --config <path> --repo <owner>/<repo>',
    );
    return EXIT_UNREADABLE;
  }

  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    console.log(
      JSON.stringify(await postDeployCheck(services, { config, repo })),
    );
    return EXIT_CHECKED;
  } catch (error) {
    console.error(`post-deploy-check: ${error.message}`);
    return EXIT_UNREADABLE;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2), {
    github: ghCommand,
    sentry: sentryApi(process.env.SENTRY_AUTH_TOKEN ?? ''),
  });
}

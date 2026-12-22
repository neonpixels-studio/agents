#!/usr/bin/env node
// Lists the pull requests the agent merged without a review that have not
// reached production yet: everything on `main` after the commit of the last
// successful run of the repo's deploy workflow. See CLAUDE.md → Merged Without
// Review.
//
// Usage:
//   node scripts/undeployed-merges.mjs --config agents.config.json --repo <owner>/<repo>
//
// Prints {"skipped", "deployedCommit", "deployedAt", "merges": [{"number",
// "title", "url", "mergedAt", "revert"}], "body"}. `body` is the markdown for
// the tracking issue. Exits 0 with a list and 2 when GitHub could not be read.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ghCommand, output } from './github-cli.mjs';

const DEPLOY_BRANCH = 'main';
// The search goes back further than the deploy so a pull request merged just
// before the deploy run started, but not included in it, is still found.
const SEARCH_MARGIN_DAYS = 2;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const MERGED_LIMIT = '500';
const EXIT_LISTED = 0;
const EXIT_UNREADABLE = 2;

const revertCommand = (repo, number) => `gh pr revert ${number} --repo ${repo}`;

export function undeployedMerges(
  { pullRequests, undeployedCommits, agent },
  repo,
) {
  const undeployed = new Set(undeployedCommits);

  return pullRequests
    .filter((pullRequest) => pullRequest.mergedBy?.login === agent)
    .filter((pullRequest) => undeployed.has(pullRequest.mergeCommit?.oid))
    .sort((first, second) => first.mergedAt.localeCompare(second.mergedAt))
    .map((pullRequest) => ({
      number: pullRequest.number,
      title: pullRequest.title,
      url: pullRequest.url,
      mergedAt: pullRequest.mergedAt,
      revert: revertCommand(repo, pullRequest.number),
    }));
}

const day = (timestamp) => timestamp.slice(0, 10);

const mergeLine = (merge) =>
  `- #${merge.number} ${merge.title} (merged ${day(merge.mergedAt)}). Revert: \`${merge.revert}\``;

export function issueBody({ merges, deployedCommit, deployedAt }) {
  const deployed = `Last production deploy: ${day(deployedAt)}, commit ${deployedCommit.slice(0, 7)}.`;

  if (merges.length === 0) {
    return `Nothing merged without a review is waiting to deploy.\n\n${deployed}`;
  }

  return [
    `Merged without a review and on \`main\`, not yet in production: ${merges.length}. Each revert command opens a pull request that undoes that one.`,
    '',
    ...merges.map(mergeLine),
    '',
    deployed,
  ].join('\n');
}

// Newest first.
export function successfulDeploys(github, repo, workflow, limit) {
  return JSON.parse(
    output(github, [
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      workflow,
      '--branch',
      DEPLOY_BRANCH,
      '--status',
      'success',
      '--limit',
      String(limit),
      '--json',
      'headSha,createdAt',
    ]),
  );
}

export function commitsBetween(github, repo, from, to) {
  return output(github, [
    'api',
    '--paginate',
    `repos/${repo}/compare/${from}...${to}`,
    '--jq',
    '.commits[].sha',
  ])
    .split('\n')
    .filter(Boolean);
}

function searchStart(deployedAt) {
  const start = new Date(
    Date.parse(deployedAt) - SEARCH_MARGIN_DAYS * MILLISECONDS_PER_DAY,
  );

  return day(start.toISOString());
}

export function mergedSince(github, repo, deployedAt) {
  return JSON.parse(
    output(github, [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'merged',
      '--base',
      DEPLOY_BRANCH,
      '--search',
      `merged:>=${searchStart(deployedAt)}`,
      '--limit',
      MERGED_LIMIT,
      '--json',
      'number,title,url,body,mergedAt,mergedBy,mergeCommit',
    ]),
  );
}

const skipped = (why) => ({
  skipped: why,
  deployedCommit: null,
  deployedAt: null,
  merges: [],
  body: null,
});

export function listUndeployedMerges(github, { config, repo }) {
  const repoName = repo.split('/').pop();
  const workflow = config.deployWorkflows?.[repoName];

  if (!workflow) {
    return skipped(`${repoName} has no entry in deployWorkflows`);
  }

  const [deploy] = successfulDeploys(github, repo, workflow, 1);

  if (deploy === undefined) {
    return skipped(`${workflow} has no successful run on ${DEPLOY_BRANCH}`);
  }

  const merges = undeployedMerges(
    {
      pullRequests: mergedSince(github, repo, deploy.createdAt),
      undeployedCommits: commitsBetween(
        github,
        repo,
        deploy.headSha,
        DEPLOY_BRANCH,
      ),
      agent: config.identities.agent,
    },
    repo,
  );
  const result = {
    deployedCommit: deploy.headSha,
    deployedAt: deploy.createdAt,
    merges,
  };

  return { skipped: null, ...result, body: issueBody(result) };
}

function optionValue(args, name) {
  const index = args.indexOf(name);

  return index === -1 ? undefined : args[index + 1];
}

export function main(args, github = ghCommand) {
  const configPath = optionValue(args, '--config');
  const repo = optionValue(args, '--repo');

  if (!configPath || !repo) {
    console.error(
      'usage: undeployed-merges.mjs --config <path> --repo <owner>/<repo>',
    );
    return EXIT_UNREADABLE;
  }

  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    console.log(JSON.stringify(listUndeployedMerges(github, { config, repo })));
    return EXIT_LISTED;
  } catch (error) {
    console.error(`undeployed-merges: ${error.message}`);
    return EXIT_UNREADABLE;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}

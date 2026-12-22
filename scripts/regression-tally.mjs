#!/usr/bin/env node
// Counts one month's regressions against the hold rules. A fix names the pull
// request that caused it with `Regressed-by: #N` (a revert with `Reverts #N`).
// For each cause this says whether it merged without a review and which hold
// rules fire on it, so a regression no rule would have caught turns into a
// specific new rule. See CLAUDE.md → Regression Tally.
//
// Usage:
//   node scripts/regression-tally.mjs --config agents.config.json --repo <owner>/<repo> --month <YYYY-MM>
//
// Prints {"month", "fixes", "untraced", "causes": [{"number", "title", "url",
// "mergedWithoutReview", "rules", "fixedBy"}], "body"}. `body` is the markdown
// for the tally issue, or null when the month has no tagged fix. Exits 0 with
// a tally and 2 when GitHub could not be read.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ghCommand, output } from './github-cli.mjs';
import { gatherFacts, holdDecision } from './hold-reasons.mjs';

const REGRESSED_BY = /^[\s*-]*Regressed-by:[ \t]*(?<value>.*)$/im;
const REVERTS = /^Reverts\s+(?:[\w.-]+\/[\w.-]+)?#(?<number>\d+)/im;
const PULL_REQUEST_NUMBER = /#(?<number>\d+)/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// Rules that say nothing about the change itself.
const IGNORED_RULES = ['spot-check', 'label', 'label-removed'];
const MERGED_LIMIT = '1000';
const EXIT_TALLIED = 0;
const EXIT_UNREADABLE = 2;

// Returns the cause's number, null for a fix that says the cause is unknown,
// and undefined for a pull request that is not a tagged fix at all.
export function causeOf(body) {
  const text = body ?? '';
  const tagged = text.match(REGRESSED_BY)?.groups.value;

  if (tagged !== undefined) {
    const number = tagged.match(PULL_REQUEST_NUMBER)?.groups.number;

    return number ? Number(number) : null;
  }

  const reverted = text.match(REVERTS)?.groups.number;

  return reverted ? Number(reverted) : undefined;
}

export function groupFixes(pullRequests) {
  const fixes = pullRequests
    .map((pullRequest) => ({
      number: pullRequest.number,
      cause: causeOf(pullRequest.body),
    }))
    .filter((fix) => fix.cause !== undefined);
  const traced = fixes.filter((fix) => fix.cause !== null);
  const causes = [...new Set(traced.map((fix) => fix.cause))].map((cause) => ({
    number: cause,
    fixedBy: traced
      .filter((fix) => fix.cause === cause)
      .map((fix) => fix.number),
  }));

  return {
    fixes: fixes.length,
    untraced: fixes
      .filter((fix) => fix.cause === null)
      .map((fix) => fix.number),
    causes,
  };
}

const references = (numbers) =>
  numbers.map((number) => `#${number}`).join(', ');

const causeLine = (cause) =>
  `- #${cause.number} ${cause.title} (fixed by ${references(cause.fixedBy)})`;

function section(title, causes, describe = causeLine) {
  return causes.length === 0
    ? []
    : [`## ${title}`, '', ...causes.map(describe), ''];
}

const heldLine = (cause) => `${causeLine(cause)}: ${cause.rules.join(', ')}`;

export function tallyBody({ month, fixes, untraced, causes }) {
  if (fixes === 0) {
    return null;
  }

  const unreviewed = causes.filter((cause) => cause.mergedWithoutReview);
  const reviewed = causes.filter((cause) => !cause.mergedWithoutReview);
  const untracedSection =
    untraced.length === 0
      ? []
      : ['## Cause not traced', '', `Fixes: ${references(untraced)}`, ''];

  return [
    `Fixes merged in ${month} that name the pull request that caused them: ${fixes}.`,
    '',
    ...section(
      'Merged without a review, and no hold rule fires on it',
      unreviewed.filter((cause) => cause.rules.length === 0),
    ),
    ...section(
      'Merged without a review, though a hold rule fires on it now',
      unreviewed.filter((cause) => cause.rules.length > 0),
      heldLine,
    ),
    ...section('Merged after a review', reviewed),
    ...untracedSection,
    'The rules are run against each cause as it stands today. A rule or a `CODEOWNERS` line added since it merged counts as firing.',
  ].join('\n');
}

function lastDayOf(month) {
  const [year, monthNumber] = month.split('-').map(Number);

  return new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
}

function mergedIn(github, repo, month) {
  return JSON.parse(
    output(github, [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'merged',
      '--search',
      `merged:${month}-01..${lastDayOf(month)}`,
      '--limit',
      MERGED_LIMIT,
      '--json',
      'number,body',
    ]),
  );
}

function describedCause(github, cause, { config, repo }) {
  const repoName = repo.split('/').pop();
  const view = JSON.parse(
    output(github, [
      'pr',
      'view',
      String(cause.number),
      '--repo',
      repo,
      '--json',
      'title,url,mergedBy',
    ]),
  );
  const facts = gatherFacts(github, { repo, number: cause.number });
  const rules = holdDecision(facts, { config, repoName })
    .reasons.map((reason) => reason.rule)
    .filter((rule) => !IGNORED_RULES.includes(rule));

  return {
    ...cause,
    title: view.title,
    url: view.url,
    mergedWithoutReview: view.mergedBy?.login === config.identities.agent,
    rules: [...new Set(rules)],
  };
}

export function regressionTally(github, { config, repo, month }) {
  const grouped = groupFixes(mergedIn(github, repo, month));
  const causes = grouped.causes.map((cause) =>
    describedCause(github, cause, { config, repo }),
  );
  const tally = { month, ...grouped, causes };

  return { ...tally, body: tallyBody(tally) };
}

function optionValue(args, name) {
  const index = args.indexOf(name);

  return index === -1 ? undefined : args[index + 1];
}

export function main(args, github = ghCommand) {
  const configPath = optionValue(args, '--config');
  const repo = optionValue(args, '--repo');
  const month = optionValue(args, '--month');

  if (!configPath || !repo || !MONTH.test(month ?? '')) {
    console.error(
      'usage: regression-tally.mjs --config <path> --repo <owner>/<repo> --month <YYYY-MM>',
    );
    return EXIT_UNREADABLE;
  }

  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    console.log(
      JSON.stringify(regressionTally(github, { config, repo, month })),
    );
    return EXIT_TALLIED;
  } catch (error) {
    console.error(`regression-tally: ${error.message}`);
    return EXIT_UNREADABLE;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}

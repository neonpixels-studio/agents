#!/usr/bin/env node
// Lists the changed files a repository's CODEOWNERS file gives an owner. An
// owned path is a held path: a pull request that touches one waits for the
// human's review. The target repository's own CODEOWNERS is the only list, so
// this script and GitHub's code-owner rule cannot drift apart. See
// docs/held-paths.md.
//
// Usage:
//   gh pr diff <PR-URL> --name-only | node scripts/held-paths.mjs --codeowners <file>
//
// Read CODEOWNERS from the base branch, never from the pull request's branch:
//   gh api repos/<owner>/<repo>/contents/.github/CODEOWNERS?ref=main --jq .content | base64 -d
//
// Prints {"held": [{"path", "pattern", "owners"}], "errors": [...]}. Exits 0
// when nothing is held, 1 when something is, and 2 when a line of CODEOWNERS
// or the file itself could not be read. An unreadable line holds nothing here,
// but GitHub may still read it, so exit 2 means "treat every file as held".
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const COMMENT = /(^|\s)#.*$/;
// GitHub's CODEOWNERS does not support these gitignore features.
const UNSUPPORTED = /^!|[[\]\\]/;
const REGEX_SPECIAL = /[.+^${}()|]/g;
const GLOB_TOKEN = /\*\*\/|\*\*|\*|\?/g;
const GLOB_TOKENS = {
  '**/': '(?:.*/)?',
  '**': '.*',
  '*': '[^/]*',
  '?': '[^/]',
};
const EXIT_CLEAN = 0;
const EXIT_HELD = 1;
const EXIT_UNREADABLE = 2;

const escapeLiteral = (text) => text.replace(REGEX_SPECIAL, '\\$&');

const globToRegexSource = (glob) =>
  escapeLiteral(glob).replace(GLOB_TOKEN, (token) => GLOB_TOKENS[token]);

// A pattern with a slash before its last character is anchored to the root. One
// without (`*.sql`, `migrations/`) matches at any depth.
function isAnchored(pattern) {
  return pattern.slice(0, -1).includes('/');
}

function patternRegex(pattern) {
  const prefix = isAnchored(pattern) ? '^' : '^(?:.*/)?';
  const body = globToRegexSource(pattern.replace(/^\//, '').replace(/\/$/, ''));
  // `/docs/*` owns the files directly in docs and nothing deeper. Every other
  // pattern that names a directory owns everything inside it.
  const suffix = pattern.endsWith('/*') ? '$' : '(?:/.*)?$';

  return new RegExp(prefix + body + suffix);
}

function parseLine(line, index) {
  const [pattern, ...owners] = line.replace(COMMENT, '').trim().split(/\s+/);

  if (!pattern) {
    return null;
  }

  if (UNSUPPORTED.test(pattern)) {
    return { error: `line ${index + 1}: unsupported pattern ${pattern}` };
  }

  return { pattern, owners, regex: patternRegex(pattern) };
}

export function parseCodeowners(text) {
  const parsed = text.split('\n').map(parseLine).filter(Boolean);

  return {
    rules: parsed.filter((entry) => !entry.error),
    errors: parsed.filter((entry) => entry.error).map((entry) => entry.error),
  };
}

// The last matching line wins, as on GitHub. A line with no owner releases a
// path that an earlier line owned.
function ownerRule(path, rules) {
  const rule = rules.findLast((candidate) => candidate.regex.test(path));

  return rule?.owners.length ? rule : null;
}

export function heldPaths(paths, codeownersText) {
  const { rules, errors } = parseCodeowners(codeownersText);
  const held = paths
    .map((path) => ({ path, rule: ownerRule(path, rules) }))
    .filter((entry) => entry.rule)
    .map(({ path, rule }) => ({
      path,
      pattern: rule.pattern,
      owners: rule.owners,
    }));

  return { held, errors };
}

function exitCode({ held, errors }) {
  if (errors.length > 0) {
    return EXIT_UNREADABLE;
  }

  return held.length > 0 ? EXIT_HELD : EXIT_CLEAN;
}

function argumentValue(name) {
  const index = process.argv.indexOf(name);

  return index === -1 ? undefined : process.argv[index + 1];
}

function main() {
  const codeownersPath = argumentValue('--codeowners');

  if (!codeownersPath) {
    console.error('usage: held-paths.mjs --codeowners <file> < changed-files');
    process.exit(EXIT_UNREADABLE);
  }

  const paths = readFileSync(0, 'utf8').split('\n').filter(Boolean);
  const result = heldPaths(paths, readFileSync(codeownersPath, 'utf8'));

  console.log(JSON.stringify(result));
  process.exit(exitCode(result));
}

function mainOrUnreadable() {
  try {
    main();
  } catch (error) {
    console.error(`held-paths: ${error.message}`);
    process.exit(EXIT_UNREADABLE);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  mainOrUnreadable();
}

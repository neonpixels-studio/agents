#!/usr/bin/env node
// Validates agents.config.json. run.sh calls this before every run, and the
// test suite imports validateConfig, so a typo like `sentry.enable` fails the
// same way locally, in CI, and on the unattended box.
//
// Usage: node scripts/validate-config.mjs <path-to-config>
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const GITHUB_REPO_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;
const BOT_LOGIN = /^[\w-]+\[bot\]$/;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const WORKFLOW_FILE = /^[\w.-]+\.ya?ml$/;
const NPM_SCOPE = /^@[a-z0-9][a-z0-9._-]*$/;

const isNonEmptyString = (value) =>
  typeof value === 'string' && value.trim() !== '';
const isDomain = (value) => isNonEmptyString(value) && DOMAIN.test(value);
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function repoNameFromUrl(url) {
  return url.split('/').pop();
}

export function validateConfig(config) {
  const knownRepos = knownRepoNames(config.repos);

  return [
    ...validateIdentities(config.identities),
    ...validateTrustedBots(config.trustedBots),
    ...validateRepos(config.repos),
    ...validateErrorLog(config.errorLog),
    ...validateCrossRepoDependencies(config.crossRepoDependencies, knownRepos),
    ...validateSharedPackages(config.sharedPackages, knownRepos),
    ...validateImprovementDigests(config.improvementDigests),
    ...validatePackageReleases(config.packageReleases, config.sharedPackages),
    ...validateAutoMerge(config, knownRepos),
    ...validateNeedsEyes(config.needsEyes, knownRepos),
    ...validateSpecCheck(config.specCheck, knownRepos),
    ...validateDeployWorkflows(config.deployWorkflows, knownRepos),
    ...validateSentry(config.sentry, knownRepos),
    ...validateSiteScans(config.siteScans, knownRepos),
  ];
}

function validateIdentities(identities) {
  if (!isObject(identities)) {
    return ['identities is required'];
  }

  const missing = ['human', 'agent']
    .filter((key) => !isNonEmptyString(identities[key]))
    .map((key) => `identities.${key} must be a non-empty string`);
  const sameAccount =
    identities.human === identities.agent
      ? ['identities.human and identities.agent must be different accounts']
      : [];

  return [...missing, ...sameAccount];
}

function validateTrustedBots(trustedBots) {
  if (!Array.isArray(trustedBots)) {
    return ['trustedBots must be an array'];
  }

  return trustedBots
    .filter((login) => !BOT_LOGIN.test(login))
    .map((login) => `trustedBots entry is not a bot login: ${login}`);
}

function hasRepoLists(repos) {
  return (
    isObject(repos) &&
    Array.isArray(repos.active) &&
    Array.isArray(repos.disabled)
  );
}

function findDuplicates(values) {
  return values.filter((value, index) => values.indexOf(value) !== index);
}

function validateRepos(repos) {
  if (!hasRepoLists(repos)) {
    return ['repos.active and repos.disabled must be arrays'];
  }

  const allUrls = [...repos.active, ...repos.disabled];
  const empty =
    repos.active.length === 0
      ? ['repos.active must list at least one repo']
      : [];
  const malformed = allUrls
    .filter((url) => !GITHUB_REPO_URL.test(url))
    .map((url) => `not a GitHub repo URL: ${url}`);
  const duplicated = findDuplicates(allUrls).map(
    (url) => `repo listed more than once across active and disabled: ${url}`,
  );

  return [...empty, ...malformed, ...duplicated];
}

function knownRepoNames(repos) {
  if (!hasRepoLists(repos)) {
    return new Set();
  }

  return new Set([...repos.active, ...repos.disabled].map(repoNameFromUrl));
}

function validateErrorLog(errorLog) {
  if (errorLog === null || isNonEmptyString(errorLog)) {
    return [];
  }

  return ['errorLog must be a path or null'];
}

function unknownRepoErrors(names, knownRepos, key) {
  return names
    .filter((name) => !knownRepos.has(name))
    .map((name) => `${key} references unknown repo: ${name}`);
}

function validateDependency(dependency, knownRepos) {
  const unknown = unknownRepoErrors(
    [dependency.dependent, dependency.dependsOn],
    knownRepos,
    'crossRepoDependencies',
  );
  const missingContract = isNonEmptyString(dependency.contractSurface)
    ? []
    : [
        `crossRepoDependencies entry for ${dependency.dependent} needs a contractSurface`,
      ];

  return [...unknown, ...missingContract];
}

function validateCrossRepoDependencies(dependencies, knownRepos) {
  if (!Array.isArray(dependencies)) {
    return ['crossRepoDependencies must be an array'];
  }

  return dependencies.flatMap((dependency) =>
    validateDependency(dependency, knownRepos),
  );
}

function validateSharedPackages(sharedPackages, knownRepos) {
  if (sharedPackages === null) {
    return [];
  }

  if (!isObject(sharedPackages)) {
    return ['sharedPackages must be an object or null'];
  }

  const invalidScope =
    isNonEmptyString(sharedPackages.scope) &&
    NPM_SCOPE.test(sharedPackages.scope)
      ? []
      : ['sharedPackages.scope must be an npm scope such as @acme'];

  return [
    ...unknownRepoErrors([sharedPackages.repo], knownRepos, 'sharedPackages'),
    ...invalidScope,
  ];
}

function validateRepoMap(map, knownRepos, key, isValidValue) {
  if (!isObject(map)) {
    return [`${key} must be an object`];
  }

  const invalidValues = Object.entries(map)
    .filter(([, value]) => !isValidValue(value))
    .map(([repo, value]) => `${key}.${repo} has an invalid value: ${value}`);

  return [
    ...unknownRepoErrors(Object.keys(map), knownRepos, key),
    ...invalidValues,
  ];
}

function validateImprovementDigests(improvementDigests) {
  if (
    !isObject(improvementDigests) ||
    typeof improvementDigests.enabled !== 'boolean'
  ) {
    return ['improvementDigests.enabled must be a boolean'];
  }

  return [];
}

function validatePackageReleases(packageReleases, sharedPackages) {
  if (
    !isObject(packageReleases) ||
    typeof packageReleases.enabled !== 'boolean'
  ) {
    return ['packageReleases.enabled must be a boolean'];
  }

  if (packageReleases.enabled && sharedPackages === null) {
    return ['packageReleases.enabled requires sharedPackages to be set'];
  }

  return [];
}

function validateDeployWorkflows(deployWorkflows, knownRepos) {
  return validateRepoMap(
    deployWorkflows,
    knownRepos,
    'deployWorkflows',
    (value) => isNonEmptyString(value) && WORKFLOW_FILE.test(value),
  );
}

function validateSpecCheck(specCheck, knownRepos) {
  if (!isObject(specCheck) || !Array.isArray(specCheck.repos)) {
    return ['specCheck.repos must be an array'];
  }

  return unknownRepoErrors(specCheck.repos, knownRepos, 'specCheck.repos');
}

function validateNeedsEyes(needsEyes, knownRepos) {
  if (!isObject(needsEyes) || !Array.isArray(needsEyes.repos)) {
    return ['needsEyes.repos must be an array'];
  }

  return unknownRepoErrors(needsEyes.repos, knownRepos, 'needsEyes.repos');
}

// Agent pull requests merge only when the hold rules ran and held nothing, so
// turning that on for a repo the rules skip would never merge anything.
function agentPrsWithoutHoldRules(autoMerge, needsEyes) {
  if (autoMerge.agentPrs !== true) {
    return [];
  }

  const holdRuleRepos = needsEyes?.repos ?? [];

  return autoMerge.repos
    .filter((repo) => !holdRuleRepos.includes(repo))
    .map(
      (repo) =>
        `autoMerge.agentPrs needs ${repo} in needsEyes.repos as well as autoMerge.repos`,
    );
}

function validateAutoMerge(
  { autoMerge, sharedPackages, needsEyes },
  knownRepos,
) {
  if (!isObject(autoMerge)) {
    return ['autoMerge must be an object'];
  }

  const notBoolean = ['dependabot', 'ciFix', 'agentPrs']
    .filter((key) => typeof autoMerge[key] !== 'boolean')
    .map((key) => `autoMerge.${key} must be a boolean`);

  if (!Array.isArray(autoMerge.repos)) {
    return [...notBoolean, 'autoMerge.repos must be an array'];
  }

  const packagesRepo = autoMerge.repos.includes(sharedPackages?.repo)
    ? ['autoMerge.repos must not include the shared packages repo']
    : [];

  return [
    ...notBoolean,
    ...unknownRepoErrors(autoMerge.repos, knownRepos, 'autoMerge.repos'),
    ...packagesRepo,
    ...agentPrsWithoutHoldRules(autoMerge, needsEyes),
  ];
}

function validateSentry(sentry, knownRepos) {
  if (!isObject(sentry) || typeof sentry.enabled !== 'boolean') {
    return ['sentry.enabled must be a boolean'];
  }

  if (!sentry.enabled) {
    return [];
  }

  const missingOrg = isNonEmptyString(sentry.org)
    ? []
    : ['sentry.org is required when Sentry is enabled'];

  return [
    ...missingOrg,
    ...validateRepoMap(
      sentry.projects,
      knownRepos,
      'sentry.projects',
      isNonEmptyString,
    ),
  ];
}

function validateSiteScans(siteScans, knownRepos) {
  if (!isObject(siteScans) || typeof siteScans.enabled !== 'boolean') {
    return ['siteScans.enabled must be a boolean'];
  }

  if (!siteScans.enabled) {
    return [];
  }

  const missingVault = isNonEmptyString(siteScans.vaultDir)
    ? []
    : ['siteScans.vaultDir is required when site scans are enabled'];

  return [
    ...missingVault,
    ...validateRepoMap(
      siteScans.sites,
      knownRepos,
      'siteScans.sites',
      isDomain,
    ),
  ];
}

function readConfigFile(configPath) {
  try {
    return { config: JSON.parse(readFileSync(configPath, 'utf8')) };
  } catch (error) {
    return { errors: [`cannot read ${configPath}: ${error.message}`] };
  }
}

function main(configPath) {
  if (!configPath) {
    console.error('usage: validate-config.mjs <path-to-config>');
    return 2;
  }

  const { config, errors: readErrors } = readConfigFile(configPath);
  const errors = readErrors ?? validateConfig(config);
  errors.forEach((error) => console.error(error));

  return errors.length === 0 ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = main(process.argv[2]);
}

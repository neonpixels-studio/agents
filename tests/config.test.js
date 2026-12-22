import { describe, expect, it } from 'vitest';
import { readConfig } from './support/repo-files.js';
import { validateConfig } from '../scripts/validate-config.mjs';

function withChange(change) {
  const config = structuredClone(readConfig());
  change(config);
  return config;
}

describe('agents.config.json', () => {
  it('is valid', () => {
    expect(validateConfig(readConfig())).toEqual([]);
  });
});

describe('validateConfig', () => {
  it.each([
    [
      'missing human identity',
      (config) => delete config.identities.human,
      'identities.human must be a non-empty string',
    ],
    [
      'human and agent are the same account',
      (config) => (config.identities.agent = config.identities.human),
      'must be different accounts',
    ],
    [
      'trusted bot that is not a bot login',
      (config) => config.trustedBots.push('some-stranger'),
      'not a bot login: some-stranger',
    ],
    [
      'no active repos',
      (config) => (config.repos.active = []),
      'repos.active must list at least one repo',
    ],
    [
      'repo URL that is not a GitHub repo',
      (config) => config.repos.active.push('https://gitlab.com/someone/thing'),
      'not a GitHub repo URL',
    ],
    [
      'repo both active and disabled',
      (config) => config.repos.disabled.push(config.repos.active[0]),
      'listed more than once',
    ],
    [
      'error log that is neither a path nor null',
      (config) => (config.errorLog = 42),
      'errorLog must be a path or null',
    ],
    [
      'cross-repo dependency on an unknown repo',
      (config) => (config.crossRepoDependencies[0].dependsOn = 'nowhere'),
      'crossRepoDependencies references unknown repo: nowhere',
    ],
    [
      'cross-repo dependency without a contract surface',
      (config) => (config.crossRepoDependencies[0].contractSurface = ''),
      'needs a contractSurface',
    ],
    [
      'shared packages that is neither an object nor null',
      (config) => (config.sharedPackages = 'packages'),
      'sharedPackages must be an object or null',
    ],
    [
      'shared packages in an unknown repo',
      (config) => (config.sharedPackages.repo = 'nowhere'),
      'sharedPackages references unknown repo: nowhere',
    ],
    [
      'shared packages scope that is not an npm scope',
      (config) => (config.sharedPackages.scope = 'neon-pixels'),
      'sharedPackages.scope must be an npm scope',
    ],
    [
      'improvement digests without an enabled flag',
      (config) => delete config.improvementDigests.enabled,
      'improvementDigests.enabled must be a boolean',
    ],
    [
      'package releases without an enabled flag',
      (config) => delete config.packageReleases.enabled,
      'packageReleases.enabled must be a boolean',
    ],
    [
      'package releases enabled with shared packages turned off',
      (config) => {
        config.packageReleases.enabled = true;
        config.sharedPackages = null;
      },
      'packageReleases.enabled requires sharedPackages to be set',
    ],
    [
      'auto-merge settings missing',
      (config) => delete config.autoMerge,
      'autoMerge must be an object',
    ],
    [
      'auto-merge flag that is not a boolean',
      (config) => (config.autoMerge.dependabot = 'yes'),
      'autoMerge.dependabot must be a boolean',
    ],
    [
      'auto-merge without a ci-fix flag',
      (config) => delete config.autoMerge.ciFix,
      'autoMerge.ciFix must be a boolean',
    ],
    [
      'auto-merge without an agent pull request flag',
      (config) => delete config.autoMerge.agentPrs,
      'autoMerge.agentPrs must be a boolean',
    ],
    [
      'agent pull requests merging in a repo the hold rules skip',
      (config) => {
        config.autoMerge.agentPrs = true;
        config.autoMerge.repos = ['basin', 'markpost'];
        config.needsEyes.repos = ['basin'];
      },
      'autoMerge.agentPrs needs markpost in needsEyes.repos as well as autoMerge.repos',
    ],
    [
      'auto-merge repos that is not a list',
      (config) => (config.autoMerge.repos = 'basin'),
      'autoMerge.repos must be an array',
    ],
    [
      'auto-merge for an unknown repo',
      (config) => (config.autoMerge.repos = ['nowhere']),
      'autoMerge.repos references unknown repo: nowhere',
    ],
    [
      'auto-merge for the shared packages repo',
      (config) => (config.autoMerge.repos = [config.sharedPackages.repo]),
      'autoMerge.repos must not include the shared packages repo',
    ],
    [
      'deploy workflows missing',
      (config) => delete config.deployWorkflows,
      'deployWorkflows must be an object',
    ],
    [
      'a deploy workflow for an unknown repo',
      (config) => (config.deployWorkflows.nowhere = 'deploy.yml'),
      'deployWorkflows references unknown repo: nowhere',
    ],
    [
      'a deploy workflow that is not a workflow file name',
      (config) => (config.deployWorkflows.basin = '.github/workflows/deploy'),
      'deployWorkflows.basin has an invalid value: .github/workflows/deploy',
    ],
    [
      'spec check settings missing',
      (config) => delete config.specCheck,
      'specCheck.repos must be an array',
    ],
    [
      'spec check for an unknown repo',
      (config) => (config.specCheck.repos = ['nowhere']),
      'specCheck.repos references unknown repo: nowhere',
    ],
    [
      'needs-eyes settings missing',
      (config) => delete config.needsEyes,
      'needsEyes.repos must be an array',
    ],
    [
      'needs-eyes repos that is not a list',
      (config) => (config.needsEyes.repos = 'basin'),
      'needsEyes.repos must be an array',
    ],
    [
      'needs-eyes for an unknown repo',
      (config) => (config.needsEyes.repos = ['nowhere']),
      'needsEyes.repos references unknown repo: nowhere',
    ],
    [
      'Sentry enabled without an org',
      (config) => (config.sentry.org = ''),
      'sentry.org is required',
    ],
    [
      'Sentry project for an unknown repo',
      (config) => (config.sentry.projects.typo = 'typo'),
      'sentry.projects references unknown repo: typo',
    ],
    [
      'site scans enabled without a vault directory',
      (config) => delete config.siteScans.vaultDir,
      'siteScans.vaultDir is required',
    ],
    [
      'site mapped to something that is not a domain',
      (config) =>
        (config.siteScans.sites[Object.keys(config.siteScans.sites)[0]] =
          'not a domain'),
      'has an invalid value: not a domain',
    ],
  ])('rejects %s', (_description, change, expectedError) => {
    const errors = validateConfig(withChange(change));

    expect(errors.join('\n')).toContain(expectedError);
  });

  it('accepts a config with shared packages turned off', () => {
    const config = withChange((draft) => {
      draft.sharedPackages = null;
      draft.packageReleases.enabled = false;
    });

    expect(validateConfig(config)).toEqual([]);
  });

  it('accepts package releases enabled alongside shared packages', () => {
    const config = withChange(
      (draft) => (draft.packageReleases.enabled = true),
    );

    expect(validateConfig(config)).toEqual([]);
  });

  it('skips Sentry and site-scan details when those integrations are disabled', () => {
    const config = withChange((draft) => {
      draft.sentry = { enabled: false };
      draft.siteScans = { enabled: false };
    });

    expect(validateConfig(config)).toEqual([]);
  });
});

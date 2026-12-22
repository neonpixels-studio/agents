import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoPath } from './support/repo-files.js';
import { heldPaths, parseCodeowners } from '../scripts/held-paths.mjs';

const OWNER = '@maintainer';

const heldBy = (codeowners, paths) =>
  heldPaths(paths, codeowners).held.map((entry) => entry.path);

const writeCodeowners = (text) => {
  const file = join(mkdtempSync(join(tmpdir(), 'held-paths-')), 'CODEOWNERS');
  writeFileSync(file, text);

  return file;
};

const runScript = (codeownersFile, changedFiles) =>
  spawnSync(
    'node',
    [repoPath('scripts/held-paths.mjs'), '--codeowners', codeownersFile],
    { input: changedFiles.join('\n'), encoding: 'utf8' },
  );

describe('held paths: pattern matching', () => {
  it('holds everything under an owned directory and nothing beside it', () => {
    const held = heldBy(`/server/db/ ${OWNER}`, [
      'server/db/schema.ts',
      'server/db/migrations/0001_init.sql',
      'server/database.ts',
      'app/server/db/schema.ts',
    ]);

    expect(held).toEqual([
      'server/db/schema.ts',
      'server/db/migrations/0001_init.sql',
    ]);
  });

  it('treats a directory named without a trailing slash the same way', () => {
    const held = heldBy(`/netlify ${OWNER}`, [
      'netlify/functions/sync-feed.ts',
      'netlify.toml',
    ]);

    expect(held).toEqual(['netlify/functions/sync-feed.ts']);
  });

  it('holds exactly the named file', () => {
    const held = heldBy(`/server/utils/stripe.ts ${OWNER}`, [
      'server/utils/stripe.ts',
      'server/utils/stripe.test.ts',
      'server/utils/stripeEvents.ts',
    ]);

    expect(held).toEqual(['server/utils/stripe.ts']);
  });

  it('keeps a star inside one path segment', () => {
    const held = heldBy(`/server/utils/auth*.ts ${OWNER}`, [
      'server/utils/auth.ts',
      'server/utils/authUsers.ts',
      'server/utils/auth/session.ts',
      'server/utils/oauth.ts',
    ]);

    expect(held).toEqual(['server/utils/auth.ts', 'server/utils/authUsers.ts']);
  });

  it('holds dotfiles named with a star', () => {
    const held = heldBy(`/.env* ${OWNER}`, [
      '.env',
      '.env.production',
      '.envrc',
      'docs/.env',
      'environment.ts',
    ]);

    expect(held).toEqual(['.env', '.env.production', '.envrc']);
  });

  it('matches a pattern with no slash at any depth', () => {
    const held = heldBy(`*.sql ${OWNER}\nmigrations/ ${OWNER}`, [
      'seed.sql',
      'server/db/dump.sql',
      'server/db/migrations/meta/_journal.json',
      'server/db/migrations.ts',
    ]);

    expect(held).toEqual([
      'seed.sql',
      'server/db/dump.sql',
      'server/db/migrations/meta/_journal.json',
    ]);
  });

  it('holds only the direct children of a directory ending in /*', () => {
    const held = heldBy(`/docs/* ${OWNER}`, [
      'docs/setup.md',
      'docs/guides/setup.md',
    ]);

    expect(held).toEqual(['docs/setup.md']);
  });

  it('lets a double star cross directories', () => {
    const held = heldBy(`/server/**/webhook*.ts ${OWNER}`, [
      'server/webhook.ts',
      'server/api/hooks/webhookPaths.ts',
      'app/webhook.ts',
    ]);

    expect(held).toEqual([
      'server/webhook.ts',
      'server/api/hooks/webhookPaths.ts',
    ]);
  });

  it('treats a dot as a dot, not as any character', () => {
    expect(heldBy(`/netlify.toml ${OWNER}`, ['netlifyXtoml'])).toEqual([]);
  });
});

describe('held paths: which line decides', () => {
  it('lets the last matching line win', () => {
    const { held } = heldPaths(
      ['server/db/schema.ts'],
      `/server/ @first\n/server/db/ @second`,
    );

    expect(held).toEqual([
      {
        path: 'server/db/schema.ts',
        pattern: '/server/db/',
        owners: ['@second'],
      },
    ]);
  });

  it('releases a path when a later line names no owner', () => {
    const held = heldBy(`/server/ ${OWNER}\n/server/utils/xml.ts`, [
      'server/utils/xml.ts',
      'server/utils/crypto.ts',
    ]);

    expect(held).toEqual(['server/utils/crypto.ts']);
  });

  it('ignores comments, blank lines and trailing comments', () => {
    const codeowners = [
      '# migrations',
      '',
      `/server/db/ ${OWNER} # schema and migrations`,
    ].join('\n');

    expect(heldBy(codeowners, ['server/db/index.ts', '# migrations'])).toEqual([
      'server/db/index.ts',
    ]);
  });

  it('holds nothing when the file is empty', () => {
    expect(heldBy('', ['server/db/index.ts'])).toEqual([]);
  });
});

describe('held paths: lines GitHub does not support', () => {
  it.each(['!/server/db/seed.ts', '/server/[ab].ts', '/server/a\\b.ts'])(
    'reports %s instead of guessing',
    (pattern) => {
      const { rules, errors } = parseCodeowners(`${pattern} ${OWNER}`);

      expect(rules).toEqual([]);
      expect(errors).toEqual([`line 1: unsupported pattern ${pattern}`]);
    },
  );
});

describe('held paths: command line', () => {
  const codeownersFile = writeCodeowners(`/server/db/ ${OWNER}\n`);

  it('exits 0 and prints no held path for an unowned change', () => {
    const result = runScript(codeownersFile, ['app/pages/index.vue']);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ held: [], errors: [] });
  });

  it('exits 1 and names the held path and its pattern', () => {
    const result = runScript(codeownersFile, [
      'app/pages/index.vue',
      'server/db/schema.ts',
    ]);

    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).held).toEqual([
      { path: 'server/db/schema.ts', pattern: '/server/db/', owners: [OWNER] },
    ]);
  });

  it('exits 2 when a line cannot be read', () => {
    const unreadable = writeCodeowners(`!/server/db/seed.ts ${OWNER}\n`);
    const result = runScript(unreadable, ['app/pages/index.vue']);

    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).errors).toHaveLength(1);
  });

  it('exits 2 when the CODEOWNERS file is missing', () => {
    const result = runScript('/nonexistent/CODEOWNERS', ['server/db/x.ts']);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('exits 2 without --codeowners', () => {
    const result = spawnSync('node', [repoPath('scripts/held-paths.mjs')], {
      input: 'server/db/schema.ts',
      encoding: 'utf8',
    });

    expect(result.status).toBe(2);
  });
});

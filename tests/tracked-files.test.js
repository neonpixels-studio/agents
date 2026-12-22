import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './support/repo-files.js';

const SYMLINK_MODE = '120000';

const trackedEntries = () =>
  spawnSync('git', ['ls-files', '--stage'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .stdout.split('\n')
    .filter(Boolean);

describe('tracked files', () => {
  it('lists the files git tracks', () => {
    expect(trackedEntries().length).toBeGreaterThan(0);
  });

  // A symlink to a path on one machine breaks every other checkout, and
  // `node_modules/` in .gitignore does not ignore a symlink of that name.
  it('tracks no symlinks', () => {
    const symlinks = trackedEntries().filter((entry) =>
      entry.startsWith(SYMLINK_MODE),
    );

    expect(symlinks).toEqual([]);
  });

  it('ignores node_modules whether it is a directory or a symlink', () => {
    const result = spawnSync('git', ['check-ignore', '-q', 'node_modules'], {
      cwd: REPO_ROOT,
    });

    expect(result.status).toBe(0);
  });
});

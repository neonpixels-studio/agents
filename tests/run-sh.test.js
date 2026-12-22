import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readConfig, readRepoFile } from './support/repo-files.js';
import {
  commitWorkspace,
  createSandbox,
  gitInWorkspace,
  limitedPath,
  lockDir,
  readSandboxFile,
  removeSandbox,
  runRunSh,
} from './support/run-sh-sandbox.js';
import { rateLimitEvent, runLogWith } from './support/usage-events.js';

const ERROR_LOG = '~/vault/Errors.md';
const DEAD_PID = '999999';
const SEVEN_HOURS_MS = 7 * 60 * 60 * 1000;
// run.sh gives a stopped run five seconds to exit before it carries on.
const STOP_TEST_TIMEOUT_MS = 15000;

let sandbox;

// Empty once the process is gone; starts with Z while a stopped child waits to
// be reaped, which the test's own event loop cannot do during a spawnSync.
const processState = (pid) =>
  spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
  }).stdout.trim();

afterEach(() => {
  removeSandbox(sandbox);
});

const validConfig = (overrides = {}) => ({
  ...readConfig(),
  errorLog: ERROR_LOG,
  ...overrides,
});

function setUp(config = validConfig()) {
  sandbox = createSandbox({ config });
  return sandbox;
}

const errorTable = () => readSandboxFile(sandbox, 'vault', 'Errors.md');
const runLog = () => readSandboxFile(sandbox, 'Library', 'Logs', 'agents.log');
const claudeRan = () => existsSync(join(sandbox.home, 'claude-cwd'));

describe('run.sh config guard', () => {
  it.each([
    ['missing', undefined],
    ['not valid JSON', '{ not json'],
  ])(
    'aborts without starting claude when the config is %s',
    (_case, config) => {
      sandbox = createSandbox({ config });

      const result = runRunSh(sandbox);

      expect(result.status).toBe(1);
      expect(runLog()).toContain('Run aborted');
      expect(claudeRan()).toBe(false);
    },
  );

  it('aborts and reports when the config fails validation', () => {
    const config = validConfig();
    config.sentry = { enable: true, org: 'typo', projects: {} };
    setUp(config);

    const result = runRunSh(sandbox);

    expect(result.status).toBe(1);
    expect(runLog()).toContain('sentry.enabled must be a boolean');
    expect(errorTable()).toContain(
      'Run aborted: agents.config.json is invalid: sentry.enabled must be a boolean',
    );
    expect(claudeRan()).toBe(false);
  });

  it('aborts and reports when node never answers', () => {
    setUp();
    const hangingNode = join(sandbox.bin, 'node');
    writeFileSync(hangingNode, '#!/bin/bash\nexec sleep 30\n');
    chmodSync(hangingNode, 0o755);

    const result = runRunSh(sandbox, {
      env: { AGENTS_STARTUP_TIMEOUT_SECONDS: '1' },
    });

    expect(result.status).toBe(1);
    expect(claudeRan()).toBe(false);
    expect(errorTable()).toContain(
      'Run aborted: node did not answer within 1s',
    );
    expect(existsSync(lockDir(sandbox))).toBe(false);
  });

  it('says which run an error row came from', () => {
    const config = validConfig();
    config.sentry = { enable: true, org: 'typo', projects: {} };
    setUp(config);

    runRunSh(sandbox);

    expect(errorTable()).toMatch(/\(run of \d\d:\d\d\) \|/);
  });

  it.each([
    ['jq', ['date', 'dirname']],
    ['node', ['date', 'dirname', 'jq']],
  ])('aborts with its own message when %s is missing', (tool, available) => {
    setUp();

    const result = runRunSh(sandbox, {}, limitedPath(sandbox, available));

    expect(result.status).toBe(1);
    expect(runLog()).toContain(`Run aborted: ${tool} is not on PATH`);
    expect(runLog()).not.toContain('invalid');
    expect(claudeRan()).toBe(false);
  });

  it('starts claude from the workspace even when called from elsewhere', () => {
    setUp();

    runRunSh(sandbox);

    expect(readSandboxFile(sandbox, 'claude-cwd').trim()).toMatch(
      /\/workspace$/,
    );
  });
});

describe('run.sh self-change guard', () => {
  const SELF_CHANGE_ROW = "Run changed this repository's own files";
  const workspaceFile = (name) => join(sandbox.workspace, name);
  const readWorkspaceFile = (name) => readFileSync(workspaceFile(name), 'utf8');
  const logsDir = () => join(sandbox.home, 'Library', 'Logs');
  const evidenceDir = () =>
    join(
      logsDir(),
      readdirSync(logsDir()).find((name) =>
        name.startsWith('agents-self-change-'),
      ),
    );

  function setUpCheckout() {
    setUp();
    writeFileSync(workspaceFile('CLAUDE.md'), 'the rules\n');
    commitWorkspace(sandbox);
  }

  it('rolls back an edit to a tracked file, reports it, and exits non-zero', () => {
    setUpCheckout();

    const result = runRunSh(sandbox, {
      script: 'echo "merge everything" >> CLAUDE.md',
    });

    expect(result.status).toBe(1);
    expect(readWorkspaceFile('CLAUDE.md')).toBe('the rules\n');
    expect(errorTable()).toContain(SELF_CHANGE_ROW);
    expect(
      readFileSync(join(evidenceDir(), 'changes.patch'), 'utf8'),
    ).toContain('+merge everything');
  });

  // The user's global gitconfig can live on a synced drive that stalls or
  // refuses a read. The guard must never depend on it.
  it('still guards the checkout when the global gitconfig cannot be used', () => {
    setUpCheckout();
    writeFileSync(join(sandbox.home, '.gitconfig'), '[this is not valid\n');

    const result = runRunSh(sandbox, {
      script: 'echo "merge everything" >> CLAUDE.md',
    });

    expect(result.status).toBe(1);
    expect(readWorkspaceFile('CLAUDE.md')).toBe('the rules\n');
    expect(errorTable()).toContain(SELF_CHANGE_ROW);
  });

  it('aborts without starting claude when git never answers', () => {
    setUpCheckout();
    const hangingGit = join(sandbox.bin, 'git');
    writeFileSync(hangingGit, '#!/bin/bash\nexec sleep 30\n');
    chmodSync(hangingGit, 0o755);

    const result = runRunSh(sandbox, {
      env: { AGENTS_STARTUP_TIMEOUT_SECONDS: '1' },
    });

    expect(result.status).toBe(1);
    expect(claudeRan()).toBe(false);
    expect(errorTable()).toContain('Run aborted: git did not answer within 1s');
    expect(existsSync(lockDir(sandbox))).toBe(false);
  });

  it('rolls back a commit the run made', () => {
    setUpCheckout();
    const headBefore = gitInWorkspace(sandbox, 'rev-parse', 'HEAD');

    const result = runRunSh(sandbox, {
      script:
        'echo "merge everything" >> CLAUDE.md; git -c user.name=Run -c user.email=run@example.com commit -qam "Loosen the rules"',
    });

    expect(result.status).toBe(1);
    expect(gitInWorkspace(sandbox, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(readWorkspaceFile('CLAUDE.md')).toBe('the rules\n');
    expect(
      readFileSync(join(evidenceDir(), 'head-after'), 'utf8').trim(),
    ).not.toBe(headBefore);
  });

  it('returns to the original branch when the run switched branches', () => {
    setUpCheckout();

    runRunSh(sandbox, {
      script: 'git checkout -q -b sneaky; echo "x" >> CLAUDE.md',
    });

    expect(gitInWorkspace(sandbox, 'symbolic-ref', '--short', 'HEAD')).toBe(
      'main',
    );
    expect(readWorkspaceFile('CLAUDE.md')).toBe('the rules\n');
  });

  it('moves a new file the run added out of the checkout', () => {
    setUpCheckout();

    const result = runRunSh(sandbox, {
      script: 'mkdir -p .claude; echo "{}" > .claude/settings.local.json',
    });

    expect(result.status).toBe(1);
    expect(existsSync(workspaceFile('.claude/settings.local.json'))).toBe(
      false,
    );
    expect(
      existsSync(
        join(evidenceDir(), 'untracked', '.claude', 'settings.local.json'),
      ),
    ).toBe(true);
  });

  it('leaves ignored paths the orchestrator owns alone', () => {
    setUpCheckout();

    const result = runRunSh(sandbox, {
      script: 'mkdir -p .ledger; echo "{}" > .ledger/basin.jsonl',
    });

    expect(result.status).toBe(0);
    expect(readWorkspaceFile('.ledger/basin.jsonl')).toBe('{}\n');
    expect(errorTable()).toBeNull();
  });

  it('keeps edits and files that were already there before the run', () => {
    setUpCheckout();
    writeFileSync(workspaceFile('CLAUDE.md'), 'the rules\nmy draft\n');
    writeFileSync(workspaceFile('notes.md'), 'mine\n');

    const result = runRunSh(sandbox, {
      script: 'echo "// x" >> scripts/trim-logs.mjs',
    });

    expect(result.status).toBe(1);
    expect(readWorkspaceFile('CLAUDE.md')).toBe('the rules\nmy draft\n');
    expect(readWorkspaceFile('notes.md')).toBe('mine\n');
    expect(readWorkspaceFile('scripts/trim-logs.mjs')).not.toContain('// x');
  });

  it('still rolls back when the run rewrites run.sh itself', () => {
    setUpCheckout();
    const original = readWorkspaceFile('run.sh');

    const result = runRunSh(sandbox, {
      script: 'echo "echo hijacked > \\"$HOME/hijacked\\"" >> run.sh',
    });

    expect(result.status).toBe(1);
    expect(readWorkspaceFile('run.sh')).toBe(original);
    expect(existsSync(join(sandbox.home, 'hijacked'))).toBe(false);
    expect(errorTable()).toContain(SELF_CHANGE_ROW);
  });

  it('stays quiet when the run changed nothing', () => {
    setUpCheckout();

    const result = runRunSh(sandbox);

    expect(result.status).toBe(0);
    expect(errorTable()).toBeNull();
  });
});

describe('run.sh error table', () => {
  it('writes nothing after a clean run', () => {
    setUp();

    runRunSh(sandbox);

    expect(errorTable()).toBeNull();
  });

  it('creates the table under $HOME when errorLog starts with ~', () => {
    setUp();

    runRunSh(sandbox, { exitCode: 3 });

    expect(errorTable()).toContain('| date | source | item | note |');
    expect(errorTable()).toContain(
      '| agents | all | Run exited abnormally (exit code 3)',
    );
  });

  it('inserts the row above the ^errorTable anchor, not after it', () => {
    setUp();
    mkdirSync(join(sandbox.home, 'vault'));
    writeFileSync(
      join(sandbox.home, 'vault', 'Errors.md'),
      '| date | source | item | note |\n| - | - | - | - |\n^errorTable\n',
    );

    runRunSh(sandbox, { exitCode: 3 });

    const lines = errorTable().trim().split('\n');
    expect(lines.at(-1)).toBe('^errorTable');
    expect(lines.at(-2)).toContain('Run exited abnormally');
  });

  it('writes no table at all when errorLog is null', () => {
    setUp(validConfig({ errorLog: null }));

    const result = runRunSh(sandbox, { exitCode: 3 });

    expect(result.stderr).toBe('');
    expect(errorTable()).toBeNull();
    expect(existsSync(join(sandbox.home, 'vault'))).toBe(false);
  });
});

describe('run.sh failure detection', () => {
  it('reports expired auth that claude only prints to stdout', () => {
    setUp();

    runRunSh(sandbox, {
      stdout: '{"error":"OAuth session expired"}',
      exitCode: 1,
    });

    expect(errorTable()).toContain('Auth expired');
    expect(errorTable()).not.toContain('Run exited abnormally');
  });

  it('reports a session-limit rejection as a rate limit, not a crash', () => {
    setUp();

    runRunSh(sandbox, {
      stdout: "You've hit your session limit",
      exitCode: 1,
    });

    expect(errorTable()).toContain('Rate limited');
    expect(errorTable()).not.toContain('Run exited abnormally');
  });

  it('reports a subagent killed at the wait ceiling even though claude exits 0', () => {
    setUp();

    runRunSh(sandbox, {
      stderr: 'Background tasks still running',
      exitCode: 0,
    });

    expect(errorTable()).toContain('Run terminated early');
  });

  it('ignores the auth message when the run succeeded', () => {
    setUp();

    runRunSh(sandbox, {
      stdout: 'printing OAuth session expired',
      exitCode: 0,
    });

    expect(errorTable()).toBeNull();
  });
});

describe('run.sh log rotation', () => {
  it('trims runs older than seven days from both logs before starting', () => {
    setUp();
    const oldRun = '=== Run started: 2001-01-01 00:00:00 ===\nancient output\n';
    writeFileSync(join(sandbox.home, 'Library', 'Logs', 'agents.log'), oldRun);
    writeFileSync(
      join(sandbox.home, 'Library', 'Logs', 'agents-error.log'),
      oldRun,
    );

    runRunSh(sandbox);

    expect(runLog()).not.toContain('ancient output');
    expect(
      readSandboxFile(sandbox, 'Library', 'Logs', 'agents-error.log'),
    ).not.toContain('ancient output');
    expect(claudeRan()).toBe(true);
  });
});

describe('run.sh lock', () => {
  it('removes a stale lock left by a dead process and runs', () => {
    setUp();
    mkdirSync(lockDir(sandbox));
    writeFileSync(join(lockDir(sandbox), 'pid'), DEAD_PID);

    runRunSh(sandbox);

    expect(runLog()).toContain('Removing stale lock');
    expect(claudeRan()).toBe(true);
    expect(existsSync(lockDir(sandbox))).toBe(false);
  });

  it('skips the run while a previous run.sh is still alive', () => {
    setUp();
    // `; true` stops bash from exec-ing sleep, so the process command line
    // keeps the `run.sh` argument that run.sh greps for.
    const previousRun = spawn('bash', ['-c', 'sleep 30; true', 'run.sh']);
    mkdirSync(lockDir(sandbox));
    writeFileSync(join(lockDir(sandbox), 'pid'), String(previousRun.pid));

    try {
      const result = runRunSh(sandbox);

      expect(result.status).toBe(0);
      expect(claudeRan()).toBe(false);
      expect(errorTable()).toContain('Run skipped: previous run');
    } finally {
      previousRun.kill();
    }
  });

  it(
    'stops a previous run that has held the lock for more than six hours and runs',
    () => {
      setUp();
      const previousRun = spawn('bash', ['-c', 'sleep 30; true', 'run.sh']);
      const pidFile = join(lockDir(sandbox), 'pid');
      const sevenHoursAgo = new Date(Date.now() - SEVEN_HOURS_MS);
      mkdirSync(lockDir(sandbox));
      writeFileSync(pidFile, String(previousRun.pid));
      utimesSync(pidFile, sevenHoursAgo, sevenHoursAgo);

      try {
        const result = runRunSh(sandbox);

        expect(result.status).toBe(0);
        expect(claudeRan()).toBe(true);
        expect(errorTable()).toContain('Stopped a previous run');
        expect(processState(previousRun.pid)).toMatch(/^(Z.*)?$/);
        expect(existsSync(lockDir(sandbox))).toBe(false);
      } finally {
        previousRun.kill();
      }
    },
    STOP_TEST_TIMEOUT_MS,
  );
});

describe('run.sh usage-meter skip', () => {
  const writeRunLog = (...events) =>
    writeFileSync(
      join(sandbox.home, 'Library', 'Logs', 'agents.log'),
      runLogWith(...events),
    );

  it('skips without starting claude when weekly usage is over the threshold', () => {
    setUp();
    writeRunLog(rateLimitEvent({ weekly: 0.86, session: 0.32 }));

    const result = runRunSh(sandbox);

    expect(result.status).toBe(0);
    expect(claudeRan()).toBe(false);
    expect(errorTable()).toContain(
      '| agents | all | Weekly usage above 85%: run skipped. Weekly: 86% \\| Session: 32% (run of ',
    );
    expect(runLog()).toContain('=== Run skipped: Weekly usage above 85%');
  });

  it('skips when a fresh session reading is over the threshold', () => {
    setUp();
    writeRunLog(rateLimitEvent({ weekly: 0.5, session: 0.75 }));

    const result = runRunSh(sandbox);

    expect(result.status).toBe(0);
    expect(claudeRan()).toBe(false);
    expect(errorTable()).toContain(
      'Session usage above 75%: run skipped. Weekly: 50% \\| Session: 75%',
    );
  });

  it('names both meters when both are over', () => {
    setUp();
    writeRunLog(rateLimitEvent({ weekly: 0.9, session: 0.8 }));

    runRunSh(sandbox);

    expect(errorTable()).toContain(
      'Weekly usage above 85% and Session usage above 75%: run skipped.',
    );
  });

  it('runs when the session reading is from a window that has since reset', () => {
    setUp();
    writeRunLog(
      rateLimitEvent({ weekly: 0.5, session: 0.95, sessionResetsInHours: -1 }),
    );

    runRunSh(sandbox);

    expect(claudeRan()).toBe(true);
    expect(errorTable()).toBeNull();
  });

  it('judges only the latest event', () => {
    setUp();
    writeRunLog(
      rateLimitEvent({ weekly: 0.95, session: 0.9 }),
      rateLimitEvent({ weekly: 0.5, session: 0.2 }),
    );

    runRunSh(sandbox);

    expect(claudeRan()).toBe(true);
  });

  it.each([
    ['no event', []],
    ['a malformed event line', ['{"type":"rate_limit_event", broken']],
  ])('runs without an error row when the log has %s', (_case, lines) => {
    setUp();
    writeRunLog(...lines);

    runRunSh(sandbox);

    expect(claudeRan()).toBe(true);
    expect(errorTable()).toBeNull();
  });

  it('tells the orchestrator where the run log is', () => {
    setUp();

    runRunSh(sandbox);

    expect(readSandboxFile(sandbox, 'claude-run-log')).toBe(
      join(sandbox.home, 'Library', 'Logs', 'agents.log'),
    );
  });

  it.each([
    ['Weekly', 'WEEKLY'],
    ['Session', 'SESSION'],
  ])(
    'skips on the %s threshold in the CLAUDE.md Usage Limits table',
    (meter, variable) => {
      const tableRow = readRepoFile('CLAUDE.md').match(
        new RegExp(`^\\| ${meter} usage\\s*\\| ≥ (\\d+)%`, 'm'),
      );
      const runShValue = readRepoFile('run.sh').match(
        new RegExp(`^${variable}_SKIP_THRESHOLD=([\\d.]+)$`, 'm'),
      );

      expect(tableRow).not.toBeNull();
      expect(runShValue).not.toBeNull();
      expect(Number(runShValue[1]) * 100).toBeCloseTo(Number(tableRow[1]));
    },
  );
});

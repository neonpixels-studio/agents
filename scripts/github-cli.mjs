// The one place scripts reach GitHub: `github.run(args)` runs the `gh` command
// and returns {ok, stdout, stderr}. Scripts take a `github` argument so tests
// can pass a stand-in.
import { spawnSync } from 'node:child_process';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export const ghCommand = {
  run(args) {
    const result = spawnSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
    });

    return {
      ok: result.status === 0,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? String(result.error ?? ''),
    };
  },
};

export function output(github, args) {
  const result = github.run(args);

  if (!result.ok) {
    throw new Error(`gh ${args.join(' ')} failed: ${result.stderr.trim()}`);
  }

  return result.stdout;
}

export const jsonLines = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

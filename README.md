# agents

An unattended Claude Code orchestrator that maintains a fleet of GitHub repositories for one developer. Every three hours it reads each repo's issues and pull requests, delegates the work to subagents that each clone, fix, test, review, and open a PR, and requests a human review only once CI is green. The human merges; the agent does everything up to that point.

This repo is published as a working reference, not a product. It runs my real projects, it is opinionated about the stack it targets, and it assumes macOS. If you want to run your own, everything installation-specific is in one config file (see [Running your own](#running-your-own)).

## How it works

```mermaid
flowchart TD
    launchd[launchd, 8x daily] --> run[run.sh]
    run --> orch[Orchestrator<br/>Claude Code, Opus<br/>reads CLAUDE.md]
    orch --> scan[Scan pass, every repo]
    scan --> intake[Suggestion intake]
    scan --> digest[Improvement digests<br/>Wed and Sun]
    scan --> triage[Feedback triage]
    scan --> sentry[Sentry intake]
    scan --> sites[WCAG/SEO site scans]
    orch --> task[Task pass, every repo]
    task --> worker[Worker subagent, Sonnet<br/>clone, fix, test]
    worker --> review[Independent reviewer, Opus<br/>up to 3 rounds]
    review --> pr[Push + open PR]
    pr --> gate{CI green?}
    gate -- yes --> human[Review requested<br/>human merges]
    gate -- red on main too --> held[ci-held<br/>one ci-fix PR]
    gate -- red on PR only --> task
```

Each run has two passes:

1. **Scan pass** (cheap, always runs first). Turns signals into tracked work: follow-up suggestions left on PRs, a twice-weekly improvement digest per repo that the human triages by ticking boxes, end-user feedback, production errors from Sentry, and weekly accessibility and SEO scan findings.
2. **Task pass.** Works the queue in priority order: a red `main`, bugs, PRs that are behind or conflicting, failing CI, review feedback, Dependabot bumps, then P1 to P4 issues. One subagent per task.

Every worker runs the same checks CI runs before it pushes, then gets an independent review from a fresh Opus instance that did not write the code. Sonnet writes; Opus plans and checks.

### Where the human stays in the loop

- **Merging** is the human's job. The exception is opt-in, per repo, behind three flags in `autoMerge`. Two are narrow: a green Dependabot patch or minor bump that nobody had to fix, and a `ci-fix` that changes only lockfiles and `audit-allowlist.json`. The third, `agentPrs`, turns the default around for that repo: a green agent PR merges unless a hold rule marks it `needs-eyes` ([`scripts/hold-reasons.mjs`](scripts/hold-reasons.mjs)), and held paths are also enforced by GitHub through `CODEOWNERS` ([`docs/held-paths.md`](docs/held-paths.md)). Scripts decide ([`scripts/auto-merge-eligibility.mjs`](scripts/auto-merge-eligibility.mjs)), not the model, and every flag ships off.
- **A usability note is one line.** Open an issue labeled `usability`, or comment `/usability <note>` on a pull request, and it goes straight to the task queue as a small fix with no digest round trip (see Usability Notes in `CLAUDE.md`).
- **Review is requested only on green CI**, so a review request means "ready to merge pending your eyes", never "go fix this".
- **`blocked`** stops the agent cold on an item. The human clears it.
- **Assignment is a handoff.** An item assigned to the human is skipped, except a Dependabot PR with failing CI, which the agent unassigns and fixes. Reassigning a `blocked` item to the agent account with a question gets it researched and answered, never worked.
- **Digests are a gate.** The agent proposes improvements; only the boxes the human ticks become issues. To change a suggestion, tick its box and comment on the digest with its ID and what you want instead, before closing it.
- **Session limits.** `run.sh` skips a run when the last recorded usage reading is over the CLAUDE.md thresholds. When a run hits the plan's session limit anyway, `run.sh` records it as a rate limit rather than a crash, and the next scheduled run picks up where it left off.

## Safety model

The orchestrator and its workers run unattended with `--dangerously-skip-permissions` and a GitHub token that can push workflow files. That is a deliberate tradeoff for an unattended box, and it makes untrusted text the main risk. The controls (see `## Untrusted Input` in [CLAUDE.md](CLAUDE.md)):

- **Untrusted text is filtered before it reaches a worker.** Inline comments, review bodies, and conversation comments all go through one committed filter ([`filters/trusted-comments.jq`](filters/trusted-comments.jq)) that keeps only repo owners, members, and collaborators. No bots are trusted by default: a bot that answers mentions repeats whatever a stranger asked it to say. Workers are told never to fetch comments themselves.
- **Untrusted-origin work is pushed by the orchestrator, not the worker.** For issues from end-user feedback, Sentry, or an outside author, the worker commits but never pushes. The orchestrator checks the change set with [`scripts/check-protected-paths.sh`](scripts/check-protected-paths.sh) and only pushes if it leaves `.github/`, env files, deploy config, `package.json`, and lockfiles alone; otherwise a human decides.
- **The feedback classifier has nothing to act with.** Raw end-user text is classified in a `claude -p` session limited to read-only tools inside a throwaway clone: no shell, no network, no files outside the clone.
- **Workers never see production credentials.** This box only holds local and e2e decryption keys; it never deploys.
- **Every e2e run gets a throwaway Neon database branch**, deleted unconditionally afterwards.
- **Workers write only inside their own `/tmp` clone.** Only the orchestrator and `run.sh` write logs and ledgers.
- **A run cannot rewrite its own rules.** `run.sh` snapshots this checkout before each run. If the run edits a tracked file, commits, or adds a file outside the ignored paths, `run.sh` rolls it back, keeps the diff under `~/Library/Logs/agents-self-change-<timestamp>/`, logs an Errors row, and exits non-zero. Rules and scripts change only through a pull request a human merges.

What this does not cover: workers run as the same OS user as everything else on the box, so the prompt rules and gates above stop a worker that has been *misled*, not one that has been *hijacked* into actively attacking. Anything that user can read, a hijacked worker can read. Keep credentials on the box down to the agent account's own; in particular, don't stay logged in to `gh` as the human reviewer, or a hijacked worker could approve and merge its own PRs.

## Reading this repo

| File | What it is |
| ---- | ---------- |
| [`CLAUDE.md`](CLAUDE.md) | The program. The orchestrator's full operating spec: task queue, prompt templates, retry limits, review gate, e2e procedure. |
| [`docs/improvement-scan.md`](docs/improvement-scan.md) | Sub-spec for the scan pass phases, read on demand to keep CLAUDE.md small. |
| [`docs/held-paths.md`](docs/held-paths.md) | Which paths wait for the human's review, where that list lives (each repo's `CODEOWNERS`), and how it is enforced. |
| [`agents.config.json`](agents.config.json) | Everything installation-specific. |
| [`run.sh`](run.sh) | The shell around the orchestrator: locking, log rotation, the pre-run usage skip, the background-wait ceiling, and detection of failure modes that exit quietly. |
| [`launchd/`](launchd/) | The schedule. |
| [`html-issue.md`](html-issue.md) | Issue template for features specced with a reference HTML design. |
| [`.claude/agents/`](.claude/agents/) | Project subagent definitions. |
| [`tests/`](tests/) | Guards for the spec, the config, and the shell around it (see [Development](#development)). |

Most of the interesting decisions are in comments and rationale lines in `CLAUDE.md` and `run.sh`. Each one exists because something broke.

## Running your own

### What it expects from target repos

- Node projects with npm scripts: `lint`, `lint:ci`, `test:ci`, and optionally `typecheck` and `e2e` (Playwright).
- A `ci` job in `.github/workflows/ci.yml` that the workers mirror locally.
- Secrets in [dotenvx](https://dotenvx.com/)-encrypted `.env` and `.env.e2e` files, and e2e databases on [Neon](https://neon.com/).
- Issues labeled `Bug` and `P1` to `P4`.

### Prerequisites

- macOS (launchd, `~/Library/Logs`)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) on a plan with enough usage for unattended runs
- `gh`, `git`, `jq`, `direnv`, `perl`, Node and `npx` (`run.sh` checks for `jq`, `node`, `git`, and `perl` before every run; macOS ships `perl`)
- A separate GitHub account for the agent, with write access to every target repo (collaborator or org member) and a token scoped `repo` and `workflow`

### Setup

1. Clone this repo and edit [`agents.config.json`](agents.config.json):

   | Key | Purpose |
   | --- | ------- |
   | `identities.human` | Your GitHub login. Reviews, merges, owns `blocked` items. |
   | `identities.agent` | The agent's GitHub login. |
   | `trustedBots` | Bot logins whose PR comments count as review feedback. |
   | `repos.active` / `repos.disabled` | Target repo URLs, processed in order. Move a URL to `disabled` to pause it. A repo with a `pnpm-workspace.yaml` is handled as a pnpm workspace (see Workspace Repositories in `CLAUDE.md`); no config is needed. |
   | `crossRepoDependencies` | Repos that build against another repo's API, with the read-only contract surface. |
   | `sharedPackages` | `repo` (one of the configured repos) and npm `scope` of the packages the other repos share, or `null`. Workers on the other repos report package problems in their PR, and intake records them against the packages repo (see Package Suggestions in `CLAUDE.md`). |
   | `errorLog` | Path to a markdown error table, or `null` to disable it. A leading `~` is expanded. |
   | `improvementDigests` | `enabled`. Set to `false` to stop generating new improvement digests; intake, promotion of an already-open digest, and feedback triage keep running. |
   | `packageReleases` | `enabled`. When `true` (and `sharedPackages` is set), a new published version of a shared package is checked against each consuming repo, and anything the repo could adopt is recorded as a held suggestion for the next digest. Version bumps stay with Dependabot. |
   | `autoMerge` | `dependabot`, `ciFix`, and `agentPrs` flags, and the `repos` they apply to. All off by default. `agentPrs` also needs each of those repos in `needsEyes.repos`. When on, an eligible PR in a listed repo is merged without review (see Auto-Merge in `CLAUDE.md`). The shared packages repo cannot be listed. |
   | `needsEyes` | `repos`: where the orchestrator marks agent PRs `needs-eyes` when a hold rule fires (see Needs Eyes in `CLAUDE.md`). It only labels and comments. An empty list turns the rules off; a label you add by hand or through a digest still counts. |
   | `deployWorkflows` | Repo name to the file name of its production deploy workflow, for example `weekly-production-deploy.yml`. For a listed repo that also has auto-merge on, the orchestrator keeps one issue listing what merged without review since that workflow last succeeded, each with a revert command (see Merged Without Review in `CLAUDE.md`). `{}` turns it off. |
   | `specCheck` | `repos`: where an agent PR that would merge on its own is first checked by a separate verifier, which gets the issue's acceptance criteria and a running app but never the diff (see Spec Check in `CLAUDE.md`). Only has an effect where `autoMerge.agentPrs` applies. `[]` turns it off. |
   | `sentry` | `enabled`, the org slug, and a repo-to-project map. |
   | `siteScans` | `enabled`, the directory holding `<domain> - WCAG.md` / `<domain> - SEO.md` scan files, and a repo-to-domain map. |

2. Run `npm install`. It installs the test tooling and the pre-commit hook, and from then on every commit in this directory runs lint and tests. That needs `jq` and `node` on the PATH; `shellcheck` and `gitleaks` are optional locally (skipped with a notice, enforced in CI). After a pull that changes `package.json` or the lockfile, the post-merge hook only reminds you to run `npm ci`; it never installs on its own.
3. Copy `.envrc.sample` to `.envrc`, fill it in (`claude setup-token` for the OAuth token), and run `direnv allow`.
4. For each repo with e2e tests, put its dotenvx decryption keys in `envs/<repo-name>.keys` (gitignored). If the spec check should reach deploy previews that sit behind a team login, also save a Playwright `storageState` file for a preview-only account as `envs/netlify-preview.session.json`. Use an account that can only view previews, never one that can deploy; the session expires and has to be renewed by signing in again.
5. If `~/.gitconfig` lives on a synced drive (iCloud, Dropbox, or a symlink into one), give the runs a git config on this machine's own disk. A read of a synced file can stall under launchd, and a stalled read hangs the git command that made it. Check with `ls -l ~/.gitconfig`. Create the file with the identity and the credential helper the workers should use:

   ```bash
   mkdir -p ~/.config/agents
   git config --file ~/.config/agents/gitconfig user.name "Your Name"
   git config --file ~/.config/agents/gitconfig user.email "you@example.com"
   git config --file ~/.config/agents/gitconfig "credential.https://github.com.helper" ""
   git config --file ~/.config/agents/gitconfig --add "credential.https://github.com.helper" '!gh auth git-credential'
   ```

   Then uncomment `GIT_CONFIG_GLOBAL` in `.envrc` and run `direnv allow` again. The orchestrator and every worker then read that file and never open `~/.gitconfig`. Anything else your own config sets (aliases, a global ignore file) is not carried over; add what the workers need. If `gh` is not on the launchd `PATH`, write its full path in the helper line.
6. If you use the post-deploy check (`deployWorkflows` plus `sentry.projects`), turn on a Sentry cron monitor for each scheduled job in those projects. The check reports a disabled monitor as "scheduled jobs not watched", because it says nothing about whether the job ran.
7. Install the schedule:

   ```bash
   sed -e "s#__WORKSPACE__#$PWD#g" -e "s#__HOME__#$HOME#g" -e "s#__PATH__#$PATH#g" \
     launchd/com.grimicorn.agents.plist > ~/Library/LaunchAgents/com.grimicorn.agents.plist
   launchctl bootout "gui/$(id -u)/com.grimicorn.agents" 2>/dev/null || true   # re-installs: unload the old job first
   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.grimicorn.agents.plist
   ```

   To use your own label, change it in three places together or `npm run launch` stops working: the plist's `Label`, the installed file name (`~/Library/LaunchAgents/<label>.plist`), and the `launch` script in `package.json`.

8. `npm run launch` starts a run immediately; `npm run logs` tails it.

### Known limitations

- **Usage meters lag by one event.** Headless runs emit stream-json, and each `rate_limit_event` carries the five-hour (session) and seven-day (weekly) utilization. `run.sh` skips a run when the latest reading is over the CLAUDE.md thresholds, and the orchestrator re-checks after each subagent with `scripts/read-usage-meters.sh`. A reading is only as fresh as the last API call, and interactive sessions spend the same meters without writing to this log, so a reading is ignored once its window has reset (a session reading is therefore never more than five hours old). `run.sh` still catches a session-limit rejection after the fact and logs it as a rate limit, not a crash.
- **The self-change guard cannot tell a run's changes from yours.** If you commit, pull, or edit tracked files in the live checkout while a run is active, the guard rolls that back too and reports it. Nothing is lost: the Errors row names the folder holding the diff and the commit to fast-forward to. Work in a separate clone or a `git worktree` while runs are scheduled.
- **A hung run is stopped by a later one, not at once.** A run that still holds the lock after six hours is stopped by the next scheduled run, which logs an Errors row and takes its place. Until then every slot is skipped with a "previous run still active" row. The commands `run.sh` itself runs before a run starts have a 60-second limit and abort the run with an Errors row; git commands run by the orchestrator and the workers have no limit.
- **An unanswered macOS privacy prompt stops every run.** When the workspace or a file a run reads sits in a place macOS protects (an external drive, iCloud Drive, Desktop, Documents), macOS can ask whether a program may open it. While that prompt waits on the screen, every program a scheduled run starts blocks as soon as it opens such a file, and the same commands still work when you run them by hand. `run.sh` gives `node` and `git` 60 seconds, then aborts with an Errors row naming the program. Answer the prompt on the machine's screen. If none is visible, `pkill UserNotificationCenter` dismisses a stuck one. Keeping the workspace on the internal disk, outside the protected folders, avoids the prompts.
- **macOS only.** The log paths and the scheduler assume it.
- **CI proves Linux, not macOS.** The `run.sh` tests run on `ubuntu-latest`, so they can't catch BSD-vs-GNU differences in `date`, `ps`, or `sed`. The pre-commit hook runs the same suite on the Mac before every commit, which is the only macOS coverage; there is no macOS CI job, to save billed minutes.
- **The stack is opinionated.** Swapping out GitHub, dotenvx, or Neon means editing the spec, not the config.

## Development

The program is markdown, so the tests guard what a markdown linter can't:

- **The trust boundary.** `filters/trusted-comments.jq` is tested directly, and the exact pipelines CLAUDE.md and the scan spec tell the orchestrator to run are pulled out of the docs and executed against fixture comments, so weakening one in prose fails CI. `scripts/check-protected-paths.sh` is tested against the paths it must block and lookalikes it must allow.
- **Spec hygiene.** No GitHub logins, Sentry org, or machine paths hardcoded outside `agents.config.json`; every `(see Section)` names a heading that exists; README links resolve.
- **Config.** `scripts/validate-config.mjs` checks `agents.config.json`: real GitHub URLs, no repo both active and disabled, booleans where switches belong, Sentry and site-scan maps only reference known repos. `run.sh` runs the same validator before every run.
- **`run.sh`.** Runs in a sandbox with stubbed `claude` and `direnv` to check the tool and config guards, the error table (including the `^errorTable` anchor), lock handling, the usage-meter skip (fresh, stale, missing, and malformed readings), and detection of failures that exit quietly.
- **Held paths.** `scripts/held-paths.mjs` is tested against the `CODEOWNERS` pattern rules GitHub documents: anchoring, directories, `*` and `**`, last match wins, and a line with no owner. Patterns GitHub does not support are reported, not guessed at.
- **Hold rules.** `scripts/hold-reasons.mjs` has a test per rule (held path, new screen or route, rewritten screen, untrusted origin, declared open decision, review loop, packages repo, the label and who removed it), and its GitHub reads run against a stand-in for `gh`.
- **Unreviewed merges.** `scripts/undeployed-merges.mjs` is tested for which merges it lists (merged by the agent, not yet in the last deployed commit) and for the issue body it writes.
- **After a deploy.** `scripts/post-deploy-check.mjs` (did the Sentry issues a deploy claimed to fix come back, are scheduled jobs checking in) and `scripts/regression-tally.mjs` (which hold rule fires on each pull request a later fix blamed) run against stand-ins for `gh` and the Sentry API.
- **`scripts/trim-logs.mjs` and the launchd template.**

```bash
npm run lint     # prettier (code and JSON only) + shellcheck run.sh scripts/*.sh
npm test         # vitest
```

Prettier skips markdown on purpose: it re-fences the nested code blocks in the CLAUDE.md prompt templates, which changes what workers receive. The pre-commit hook runs lint, tests, and a staged gitleaks scan; CI runs the same plus a full gitleaks scan.

## License

[MIT](LICENSE)

#!/usr/bin/env bash

LOG_DIR="$HOME/Library/Logs"
LOG_FILE="$LOG_DIR/agents.log"
ERR_FILE="$LOG_DIR/agents-error.log"
TIMESTAMP=$(date '+%Y-%m-%d %H:%M:%S')
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
LOCK_DIR="$LOG_DIR/.agents-run.lock"
CONFIG_FILE="$SCRIPT_DIR/agents.config.json"
ERROR_LOG_FILE=""

# The Skip column of CLAUDE.md → Usage Limits, as 0-1 fractions.
# tests/run-sh.test.js fails if these drift from that table.
WEEKLY_SKIP_THRESHOLD=0.85
SESSION_SKIP_THRESHOLD=0.75

# A run normally ends well inside two schedule slots. One still holding the
# lock after this long is treated as hung and stopped by the next run.
MAX_RUN_SECONDS=21600
STOP_GRACE_SECONDS=5

# The commands a run needs before it starts take milliseconds. The override
# exists for the tests.
STARTUP_TIMEOUT_SECONDS="${AGENTS_STARTUP_TIMEOUT_SECONDS:-60}"
# What the shell reports for a command ended by SIGALRM (128 + 14).
TIMED_OUT_STATUS=142

ordinal_date() {
    local day month year suffix
    day=$(date +%-d)
    month=$(date +%B)
    year=$(date +%Y)
    case "$day" in
        1|21|31) suffix="st" ;;
        2|22) suffix="nd" ;;
        3|23) suffix="rd" ;;
        *) suffix="th" ;;
    esac
    printf '%s %s%s, %s' "$month" "$day" "$suffix" "$year"
}

log_error_row() {
    local note="$1"
    local repo="${2:-all}"
    local datestr row tmp
    [ -z "$ERROR_LOG_FILE" ] && return 0
    datestr=$(ordinal_date)
    row="| ${datestr} | agents | ${repo} | ${note} (run of ${TIMESTAMP:11:5}) |"

    if [ ! -f "$ERROR_LOG_FILE" ]; then
        mkdir -p "$(dirname "$ERROR_LOG_FILE")"
        printf -- '\n| date | source | item | note |\n| ---- | ------ | ---- | ---- |\n' > "$ERROR_LOG_FILE"
    fi

    # The file may end with an Obsidian block-reference anchor (`^errorTable`)
    # directly after the table. Appending at EOF would drop the row below the
    # anchor and orphan it into a second table, so insert immediately BEFORE the
    # anchor line when it exists. The row is passed via the environment (ROW) so
    # awk doesn't reinterpret backslash escapes like `\|` inside the note.
    if grep -qxF '^errorTable' "$ERROR_LOG_FILE"; then
        tmp=$(mktemp)
        ROW="$row" awk '$0 == "^errorTable" { print ENVIRON["ROW"] } { print }' \
            "$ERROR_LOG_FILE" > "$tmp" && mv "$tmp" "$ERROR_LOG_FILE"
        return
    fi

    # No anchor: append at the end of the table. Ensure a trailing newline first
    # so the new row never joins the last existing line.
    [ -n "$(tail -c1 "$ERROR_LOG_FILE")" ] && printf '\n' >> "$ERROR_LOG_FILE"
    printf '%s\n' "$row" >> "$ERROR_LOG_FILE"
}

abort_run() {
    echo "=== Run aborted: $1 ($TIMESTAMP) ===" >> "$LOG_FILE"
    exit 1
}

require_command() {
    command -v "$1" >/dev/null 2>&1 && return 0
    abort_run "$1 is not on PATH ($PATH); install it or add its directory to the launchd plist's PATH"
}

# `errorLog: null` disables the markdown error table; a leading ~ means $HOME.
# Best effort: this also runs before validation so an invalid config can still
# report itself in the table the human actually watches.
load_error_log_path() {
    ERROR_LOG_FILE=$(jq -r '.errorLog | strings' "$CONFIG_FILE" 2>/dev/null)
    ERROR_LOG_FILE="${ERROR_LOG_FILE/#\~/$HOME}"
}

# Every per-installation value lives in agents.config.json, checked by the same
# validator CI runs. A typo such as `sentry.enable` aborts the run instead of
# silently disabling a phase.
# macOS ships no `timeout`, so perl sets an alarm and becomes the command,
# which the alarm then ends.
with_time_limit() {
    perl -e 'alarm shift; exec @ARGV' "$STARTUP_TIMEOUT_SECONDS" "$@"
}

# On macOS a program started by launchd blocks forever when it opens a file in
# a protected place (an external or synced drive) while a privacy prompt is
# waiting unanswered on the screen. Nothing errors and nothing is logged, so a
# run that meets this says so and stops.
abort_blocked() {
    local program="$1"
    log_error_row "Run aborted: $program did not answer within ${STARTUP_TIMEOUT_SECONDS}s in this checkout, so the run never started. On macOS this is usually a privacy prompt waiting unanswered on this machine's screen: answer it, or see README > Known limitations." "all"
    abort_run "$program did not answer within ${STARTUP_TIMEOUT_SECONDS}s"
}

validate_config_or_abort() {
    local config_errors status
    config_errors=$(with_time_limit node "$SCRIPT_DIR/scripts/validate-config.mjs" "$CONFIG_FILE" 2>&1)
    status=$?
    [ "$status" -eq 0 ] && return 0
    [ "$status" -eq "$TIMED_OUT_STATUS" ] && abort_blocked node
    echo "$config_errors" >> "$LOG_FILE"
    log_error_row "Run aborted: agents.config.json is invalid: $(head -1 <<< "$config_errors") (see agents.log for all errors)" "all"
    abort_run "$CONFIG_FILE is invalid"
}

# Only the run that wrote the lock removes it, so a run stopped for hanging
# cannot take the lock of the run that replaced it down with it.
# shellcheck disable=SC2329  # invoked by the EXIT trap in take_lock
release_lock() {
    [ "$(cat "$LOCK_DIR/pid" 2>/dev/null)" = "$$" ] || return 0
    rm -rf "$LOCK_DIR"
}

take_lock() {
    mkdir "$LOCK_DIR" 2>/dev/null || return 1
    echo $$ > "$LOCK_DIR/pid"
    trap release_lock EXIT
}

previous_run_alive() {
    local lock_pid="$1"
    [ -n "$lock_pid" ] || return 1
    kill -0 "$lock_pid" 2>/dev/null || return 1
    ps -p "$lock_pid" -o command= 2>/dev/null | grep -q "run.sh"
}

lock_age_seconds() {
    perl -e 'my @file = stat shift; print @file ? time - $file[9] : 0' "$LOCK_DIR/pid"
}

process_tree() {
    local pid="$1"
    local child
    echo "$pid"
    for child in $(pgrep -P "$pid"); do
        process_tree "$child"
    done
}

# A hung run never reaches its own cleanup, so it would hold the lock and block
# the schedule until someone noticed. Its children go with it: the stuck
# process is usually one of them.
stop_hung_run() {
    local lock_pid="$1"
    local pids
    pids=$(process_tree "$lock_pid")
    xargs kill <<< "$pids" 2>/dev/null
    sleep "$STOP_GRACE_SECONDS"
    xargs kill -9 <<< "$pids" 2>/dev/null
    echo "=== Stopped previous run (PID $lock_pid): still holding the lock after $((MAX_RUN_SECONDS / 3600)) hours ($TIMESTAMP) ===" >> "$LOG_FILE"
    log_error_row "Stopped a previous run (PID $lock_pid) that still held the lock after $((MAX_RUN_SECONDS / 3600)) hours, and started this one in its place. It was hung or far over its normal length; the end of its output in agents.log shows where it stopped." "all"
}

acquire_lock_or_exit() {
    take_lock && return

    local lock_pid
    lock_pid=$(cat "$LOCK_DIR/pid" 2>/dev/null)
    if previous_run_alive "$lock_pid" && [ "$(lock_age_seconds)" -lt "$MAX_RUN_SECONDS" ]; then
        echo "=== Run skipped: previous run (PID $lock_pid) still active ($TIMESTAMP) ===" >> "$LOG_FILE"
        log_error_row "Run skipped: previous run (PID $lock_pid) still active" "all"
        exit 0
    fi

    if previous_run_alive "$lock_pid"; then
        stop_hung_run "$lock_pid"
    fi

    echo "=== Removing stale lock from PID ${lock_pid:-unknown} ($TIMESTAMP) ===" >> "$LOG_FILE"
    rm -rf "$LOCK_DIR"
    take_lock && return

    echo "=== Run skipped: could not acquire lock ($TIMESTAMP) ===" >> "$LOG_FILE"
    log_error_row "Run skipped: could not acquire lock" "all"
    exit 0
}

# Prints why the run should be skipped ("Weekly usage above 85%: run skipped.
# Weekly: 86% \| Session: 32%"), or nothing when it should go ahead. A meter the
# reader returns as null (no reading, or a stale one) never causes a skip.
usage_skip_reason() {
    /bin/bash "$SCRIPT_DIR/scripts/read-usage-meters.sh" "$LOG_FILE" | jq -r \
        --argjson weekly_skip "$WEEKLY_SKIP_THRESHOLD" \
        --argjson session_skip "$SESSION_SKIP_THRESHOLD" '
        def percent: if . == null then "unknown" else "\(. * 100 | round)%" end;
        . as $reading
        | [
            (select((.weekly // 0) >= $weekly_skip) | "Weekly usage above \($weekly_skip | percent)"),
            (select((.session // 0) >= $session_skip) | "Session usage above \($session_skip | percent)")
          ]
        | select(length > 0)
        | "\(join(" and ")): run skipped. Weekly: \($reading.weekly | percent) \\| Session: \($reading.session | percent)"
    ' 2>/dev/null
}

# A skip is expected throttling, not a failure, so it exits 0 before claude
# starts. The orchestrator re-checks against the Stop column after each subagent.
skip_if_over_usage_threshold() {
    local reason
    reason=$(usage_skip_reason)
    [ -z "$reason" ] && return 0
    echo "=== Run skipped: $reason ($TIMESTAMP) ===" >> "$LOG_FILE"
    log_error_row "$reason" "all"
    exit 0
}

# Every git call the guard makes goes through here. It reads only this
# checkout's own config: the user's global gitconfig can sit on a synced drive
# where a read stalls forever, and a run that hangs before it starts holds the
# lock and blocks every run after it. For the same reason every call has a time
# limit.
workspace_git() {
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 with_time_limit git -C "$SCRIPT_DIR" "$@"
}

# Without git the guard cannot see what the run changes, and a run that cannot
# be guarded must not start. Outside a git checkout git answers at once (with
# an error), and the guard is off as before.
abort_if_git_does_not_answer() {
    workspace_git rev-parse --git-dir >/dev/null 2>&1
    [ $? -eq "$TIMED_OUT_STATUS" ] || return 0
    abort_blocked git
}

# Unattended runs must never change this repository's own rules or code
# (CLAUDE.md → Git). The snapshot is HEAD plus every path git reports as changed
# or new. Ignored paths (.ledger/, envs/, .envrc) are the orchestrator's to
# write and never show up here. Outside a git checkout the snapshot is empty,
# which turns the guard off.
workspace_state() {
    workspace_git rev-parse HEAD 2>/dev/null || return 0
    workspace_git status --porcelain
}

untracked_paths() {
    workspace_git ls-files --others --exclude-standard 2>/dev/null
}

# `git stash create` builds a commit of the uncommitted edits without touching
# the working tree or the stash list, so edits a human left here before the run
# can be put back exactly. It prints nothing when the tree is clean.
snapshot_workspace() {
    STATE_BEFORE=$(workspace_state)
    HEAD_BEFORE=$(workspace_git rev-parse HEAD 2>/dev/null)
    BRANCH_BEFORE=$(workspace_git symbolic-ref -q --short HEAD 2>/dev/null)
    UNTRACKED_BEFORE=$(untracked_paths)
    EDITS_BEFORE=$(workspace_git -c user.name=agents -c user.email=agents@localhost stash create 2>/dev/null)
}

# Everything the run did is kept before it is undone: the diff against the
# starting commit, where HEAD ended up, and what git reported.
save_run_changes() {
    local evidence="$1"
    mkdir -p "$evidence"
    workspace_git rev-parse HEAD > "$evidence/head-after"
    workspace_git status --porcelain > "$evidence/status-after"
    workspace_git diff --binary "$HEAD_BEFORE" > "$evidence/changes.patch"
}

# BRANCH_BEFORE is empty when the checkout started on a detached HEAD; detaching
# first keeps the reset from moving whatever branch the run switched to.
restore_tracked_files() {
    workspace_git checkout -q -f "${BRANCH_BEFORE:---detach}"
    workspace_git reset -q --hard "$HEAD_BEFORE"
    [ -z "$EDITS_BEFORE" ] && return 0
    workspace_git stash apply -q --index "$EDITS_BEFORE"
}

# A new file can change behavior as surely as an edit (a settings file, a
# script), so files the run added are moved out next to the saved diff.
quarantine_new_files() {
    local evidence="$1"
    local path
    untracked_paths | while IFS= read -r path; do
        grep -qxF -- "$path" <<< "$UNTRACKED_BEFORE" && continue
        mkdir -p "$evidence/untracked/$(dirname "$path")"
        mv "$SCRIPT_DIR/$path" "$evidence/untracked/$path"
    done
}

undo_run_changes_to_workspace() {
    [ "$(workspace_state)" = "$STATE_BEFORE" ] && return 0
    local evidence
    evidence="$LOG_DIR/agents-self-change-$(date '+%Y%m%d-%H%M%S')"
    save_run_changes "$evidence"
    restore_tracked_files
    quarantine_new_files "$evidence"
    echo "=== Run changed the workspace's own files; rolled back, evidence in $evidence ===" >> "$LOG_FILE"
    log_error_row "Run changed this repository's own files, which an unattended run must never do. The changes were rolled back and saved in $evidence (changes.patch, head-after, untracked/). If you committed or pulled here yourself while the run was active, that was rolled back too: restore it with \`git merge --ff-only \$(cat $evidence/head-after)\`." "all"
    SELF_CHANGED=1
}

require_command jq
require_command node
require_command git
require_command perl
load_error_log_path
validate_config_or_abort
acquire_lock_or_exit
skip_if_over_usage_threshold

node "$SCRIPT_DIR/scripts/trim-logs.mjs" "$LOG_FILE" "$ERR_FILE"

echo "" >> "$LOG_FILE"
echo "=== Run started: $TIMESTAMP ===" >> "$LOG_FILE"
echo "" >> "$ERR_FILE"
echo "=== Run started: $TIMESTAMP ===" >> "$ERR_FILE"

# Headless `claude -p` runs subagents in the background and terminates them
# once the background-wait ceiling is hit (default 600000ms = 10 min). A clone +
# tests + e2e + 3-round review + push + PR takes far longer than 10 min, so the
# worker was being killed before it could open the PR. Raise the ceiling to 90
# min: well above the slowest task, and well inside the 3-hour gap between
# scheduled runs in the launchd template, so a run wedged on its first wave of
# workers self-terminates before the next one starts. A long run can still cross
# a slot; the lock skips that slot. Both names are set to cover Claude Code's env-var naming
# drift; an unrecognized var is harmless.
export CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=5400000
export CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS=5400000

# CLAUDE.md → Usage Limits tells the orchestrator to read the meters from this
# log after each subagent; it can't know where run.sh writes it otherwise.
export AGENTS_RUN_LOG="$LOG_FILE"

# Capture this run's stderr to a temp file so we can inspect it for run-level
# errors, while still appending it to the rolling error log as before.
RUN_ERR_FILE=$(mktemp)

# Bash reads a script as it goes, so a run that rewrote this file would have the
# rest of it executed from the altered text, before the guard could undo it. A
# brace group is parsed whole before it starts: everything from here to the end
# runs from memory, whatever happens to the file. Left unindented on purpose.
{
SELF_CHANGED=0
abort_if_git_does_not_answer
snapshot_workspace

# The orchestrator resolves agents.config.json, .ledger/, and envs/ relative to
# its working directory, so run it from the workspace regardless of the caller.
cd "$SCRIPT_DIR" || exit 1

direnv exec "$SCRIPT_DIR" claude \
    -p "Process Github issues and delegate to subagents" \
    --dangerously-skip-permissions \
    --output-format stream-json \
    --verbose \
    >> "$LOG_FILE" 2> "$RUN_ERR_FILE"

EXIT_CODE=$?
cat "$RUN_ERR_FILE" >> "$ERR_FILE"
echo "=== Run ended: $(date '+%Y-%m-%d %H:%M:%S') (exit: $EXIT_CODE) ===" >> "$LOG_FILE"

# Surface run-level failures to the consolidated error table (repo "all"
# since these are environment-wide, not tied to one repo). The background-task
# termination still exits 0, so it must be detected by message, not exit code.
if grep -q "Background tasks still running" "$RUN_ERR_FILE"; then
    log_error_row "Run terminated early: a background subagent was killed at the wait ceiling before finishing, so its PR was likely never opened. Raise CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS if this recurs." "all"
fi

# An expired/unrefreshable OAuth session makes `claude -p` exit 1 within ~1s
# before any work runs. The message lands in stdout JSON (LOG_FILE), not stderr,
# so it never reached this error path and hid as a generic exit-1 for days.
# Detect it explicitly and log an actionable row pointing at the fix.
# Both message checks are gated on a non-zero exit: a successful run can echo
# these strings into the log (e.g. by printing this script), which is not a failure.
if [ "$EXIT_CODE" -ne 0 ] && tail -50 "$LOG_FILE" | grep -qa "OAuth session expired\|authentication_failed"; then
    log_error_row "Auth expired: claude could not authenticate (OAuth session expired or token revoked). Re-run \`claude setup-token\`, update CLAUDE_CODE_OAUTH_TOKEN in .envrc, then run \`direnv allow\` in the agents dir (editing .envrc revokes direnv approval, so run.sh can't load it). No repos were processed." "all"
elif [ "$EXIT_CODE" -ne 0 ] && tail -50 "$LOG_FILE" | grep -qa "You've hit your session limit"; then
    # A 5-hour session-limit rejection makes `claude -p` exit 1, but it's an
    # expected throttle, not a crash. Log it as an informational skip so it stops
    # masquerading as a generic abnormal exit. The next scheduled run in a fresh
    # window retries automatically. Frequent rows here mean the run cadence
    # outpaces the plan's 5-hour budget — space the runs out.
    log_error_row "Rate limited: hit the 5-hour session limit; run stopped without finishing. Not a failure — the next run in a fresh window retries. Recurring rows mean the cadence exceeds the plan's 5-hour budget." "all"
elif [ "$EXIT_CODE" -ne 0 ]; then
    log_error_row "Run exited abnormally (exit code $EXIT_CODE); see agents-error.log for details." "all"
fi

rm -f "$RUN_ERR_FILE"

undo_run_changes_to_workspace
exit "$SELF_CHANGED"
}

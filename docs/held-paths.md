# Held paths

A **held path** is a file or directory where a change waits for `<human>`'s review even when everything else about the pull request is fine. This file says where the list lives, what belongs on it, and how it is enforced.

A change to a held path is one of the hold rules in `scripts/hold-reasons.mjs` (see Needs Eyes in CLAUDE.md), which calls `scripts/held-paths.mjs`.

## One list, kept in the target repository

The list for a repository is that repository's own `.github/CODEOWNERS`. A path with an owner is held. A path with no owner is not.

There is no second copy here on purpose. GitHub enforces `CODEOWNERS`, the orchestrator reads the same file, and so the two cannot disagree. A repository without a `CODEOWNERS` file has no held paths.

## What belongs on the list

Own a path when a wrong change there costs more than a broken screen:

| Kind | Examples |
| ---- | -------- |
| The lock itself | `.github/`, which contains `CODEOWNERS`, the workflows, and the Dependabot config; git hooks |
| Data shape | The schema, migrations, the migration tool's config |
| Who may do what | Sign-in routes, session and user lookup, the list of routes that skip authentication, route guards |
| Money | Checkout and portal routes, payment-provider calls, subscription state, plan limits |
| Calls from outside | Webhook routes, endpoints called by a scheduler or another service, signature checks |
| Stored credentials | Connected-account routes, token encryption and revocation |
| Browser security | Security headers, the Content-Security-Policy and its report endpoint |
| Deploy | Deploy configuration, background and scheduled functions, environment files |

`.github/` must always be owned. If `CODEOWNERS` does not own itself, one unreviewed pull request can remove every rule.

## What stays off the list

- **Page, layout, and component directories.** `CODEOWNERS` cannot tell a new file from an edit. Edits to existing screens merge without review; new screens are held by a separate rule that looks at the change set.
- **`package.json` and lockfiles.** Owning them forces a review on every Dependabot bump, which is what Auto-Merge exists to avoid.
- **Code that calls an outside service but holds no credential logic,** such as a content adapter. It changes often and a mistake shows up as a failed fetch.

## How it is enforced

1. **On GitHub.** The repository's `main` ruleset has "Require review from Code Owners" on, with required approvals at 0. A pull request touching an owned path cannot merge without the owner's approval. One touching none merges without a review. Only a repository admin can turn the rule on, and `<agent>` is never an admin.
2. **In the orchestrator.** `scripts/held-paths.mjs` reads the same file and names the held files in a change set, so a held pull request is labeled and explained instead of failing to merge silently.

GitHub reads `CODEOWNERS` from the base branch. A pull request that edits `CODEOWNERS` is judged by the version already on `main`. The orchestrator must do the same:

```bash
gh api "repos/<owner>/<repo>/contents/.github/CODEOWNERS?ref=main" --jq .content | base64 -d > "$codeowners"
gh pr diff <PR-URL> --name-only | node scripts/held-paths.mjs --codeowners "$codeowners"
```

| Exit | Meaning |
| ---- | ------- |
| 0 | No changed file is owned. |
| 1 | At least one is. The output lists each with the pattern that matched. |
| 2 | `CODEOWNERS` is missing or has a line the script cannot read. Treat every file as held. |

## Patterns the script understands

The same ones GitHub does:

- A leading `/` anchors a pattern to the repository root. So does a `/` anywhere but the end.
- A pattern with no `/` except a trailing one (`*.sql`, `migrations/`) matches at any depth.
- A directory, with or without a trailing `/`, owns everything inside it. `/docs/*` owns only the files directly in `docs`.
- `*` stays inside one path segment. `**` crosses directories.
- The last matching line wins. A later line with no owner releases a path.

GitHub's `CODEOWNERS` does not support `!` negation, `[ ]` ranges, or `\` escapes. The script reports such a line and exits 2.

## Adding a repository

1. Open a pull request in that repository adding `.github/CODEOWNERS`, with a one-line reason for each path in the pull request body.
2. Check it against recent history before merging: a list that holds most pull requests removes no reviews.
3. After it merges, `<human>` turns on the code-owner rule in the `main` ruleset and checks the file for validation errors in the repository's settings.

# From a change to a merge

The same rules apply whether you write the change yourself or use an agent. You need no personal plugins, private
instructions or paid review service. You are responsible for the diff and the evidence you submit.

## Before you start

1. Read [the project rules](../AGENTS.md) and any more specific `AGENTS.md` in the directories you change.
   Give those files to your agent if it does not read them automatically.
2. For work larger than a small fix, find or open an [issue](https://github.com/ekstremedia/turlink/issues).
   Agree on what will count as done. Report security and privacy problems [privately](../SECURITY.md).
3. Start from the latest upstream `main` in a separate worktree. Without write access, fork the repository,
   add the original repository as `upstream` and push only to your fork. For example, from your clone:

   ```sh
   git remote add upstream https://github.com/ekstremedia/turlink.git  # once
   git fetch upstream main
   git worktree add --no-track -b fix/missing-pin ../turlink-missing-pin upstream/main
   cd ../turlink-missing-pin
   make context
   npm ci
   ```

   With a direct clone, [make worktree](getting-started.md#a-site-for-a-worktree) also sets up a site.
   Keep secrets and real walks out of the workspace used for untrusted code.

## Show who has an issue

The labels on an issue tell everybody, people and agents, whether it is free. They apply to the apps' work on the
issues here too.

| When | On the issue |
| --- | --- |
| You start, before any code | Add `in-progress`, remove `needs-triage` and comment with the branch name |
| The pull request is ready for review | Replace `in-progress` with `pr-ready` and comment with the link |
| The pull request is merged | GitHub closes the issue as completed, through `Closes #123` in the description |
| You stop before it is done | Remove the label and comment with what is done and what is left |

```sh
gh issue edit 123 -R ekstremedia/turlink --add-label in-progress --remove-label needs-triage
gh issue comment 123 -R ekstremedia/turlink --body "Started on this in the branch fix/missing-pin."

gh issue edit 123 -R ekstremedia/turlink --add-label pr-ready --remove-label in-progress
```

- Read the labels first. An issue with `in-progress` or `pr-ready` is taken: ask before you start on it too.
- A draft is still `in-progress`. So is a pull request that goes back to more than small corrections.
- Never close an issue because its pull request is ready. Until the merge, the work is not in `main`.
- **Several platforms.** The `needs:` labels say which platforms remain. While another one does, write `Part of #123`
  instead of `Closes`. After the merge, remove your platform's `needs:` label and `pr-ready`, so that the rest is free
  to take. The pull request for the last platform closes the issue.
- **From an app's repository,** use the full name: `Closes ekstremedia/turlink#123`.
- Without permission to set labels, comment that you have started. A maintainer sets them.

## Before you push

- Reuse existing components. Keep the change focused and cover success, refusal and edge cases. For a bug,
  reproduce it with a failing test first. Confirm the fix with that test.
- Run [the tests of the files you changed](testing.md) together before pushing. Leave the full suites to the pipeline.
  For CI changes run `node --test tests/ci.test.mjs tests/ci_plan.test.mjs tests/pull_request.test.mjs`. Check bundle
  sizes after frontend builds. Always run `git diff --check` and `npm run test:guide`.
- For UI changes, inspect actual screens or screenshots on a phone and desktop, in light and dark themes.
  Check alignment, clipping, keyboard focus, long translations and the applicable empty, loading and error
  states. Try relevant roles, including signed-out visitors and administrators. Use synthetic data.
  Record what you saw and what you could not check. A passing browser test alone cannot verify the layout.
- Add a new bullet under **Unreleased** in [CHANGELOG.md](../CHANGELOG.md). Follow the
  [change checklist](../CONTRIBUTING.md#changes-that-need-something-extra) for user-facing notes, translations,
  documentation, licences and API compatibility. A revert or a corrected note may need no bullet. Then write
  `No changelog:` and the reason on a line of its own in the description.
- For API, map and recording changes, check the shared fixtures and name the affected clients. Say which
  Android and iOS checks you ran or skipped. You can contribute without them: the
  [Android app](https://github.com/ekstremedia/turlink-android) is public, and the iPhone app's repository is private.
- Read the complete diff against the base, including generated files. Check privacy, access control, races,
  query costs and unintended files. Never lower a budget, skip a test or change coverage exclusions to get green.

## Open a pull request

Use the [template](../.github/pull_request_template.md). Keep the headings and tick both confirmations once true.
Give concrete results, explain skipped checks and describe remaining risks. For example, a visual review can say
“N/A — this change only adds a server test.” Use `Closes #123` only if the issue is fully resolved.
Keep unfinished work in draft.

To check your saved description and changelog before pushing, run the command below. Use `origin/main` for a direct
clone. The local check compares the working tree with the common ancestor and leaves GitHub approval to the server.

```sh
node bin/check-pr.mjs /tmp/pr.md upstream/main
```

Opening a PR asks the owner to review it. TurLink has one maintainer so far, so nobody else can approve the owner's
own PRs. Read such a diff once more against the issue and the project rules, or have a separate agent do it, and say
in the PR what was reviewed. Fix material findings and recheck affected areas. An agent review cannot grant approval.

## Review and merge

- **All checks** covers builds, tests, lint, dependency checks and the required 90% line coverage for Rust and web code
  separately. Codecov's 80% target for changed lines is advisory. The suites run once for what a PR changes. An update
  from `main` that leaves those changes as they were gets [a short run](testing.md#the-full-run-and-the-short-run).
- **Contribution** checks the description, confirmations and developer changelog. For any PR other than one
  opened by the repository owner from a branch here, it also waits for the owner's GitHub approval of the latest
  commit. This includes bot PRs. Editing the description or submitting a review reruns this small job separately.
  A new push requires another approval. If an earlier run stays red after the approval, rerun it: it reads the
  reviews again. Dependabot's PRs need the approval but neither the template nor a changelog line.
- **Only administrators can merge** into `main`. A separate GitHub rule requires a current PR, resolved
  conversations and passing checks even for administrators.
- **Maintainers** inspect [untrusted diffs safely](../CONTRIBUTING.md#reviewing-a-pull-request), especially changes
  to workflows, this check and the rules themselves. Every PR, the owner's too, is judged by the checker
  and template on `main`. A PR can still propose edits to the workflow that calls the checker, so verify the approval
  and the final diff on GitHub before merging. The check cannot verify the truth of the answers.
  Allowing a CI run is separate from approving a change. Never give a fork secrets or run its code with write access.
- Keep the branch current by merging `main` rather than rebasing, resolve conversations and investigate failed jobs.
  Reproduce failures and fix the cause. Retry a transient failure only with a reason. Keep related corrections in one
  push.
- **Auto-merge waits for the owner's word.** Never turn it on when a PR is opened or because its checks are green. When
  the owner says that this PR may merge, bring it up to date, fix what fails and turn on auto-merge, so that GitHub
  merges once every required check has passed. Verify the merge commit and the full run on `main`. The word covers that
  PR as it was reviewed: turn auto-merge off and ask again before adding anything else. Never bypass protections. Report
  blockers and any outstanding follow-ups. Merging does not authorize deployment. The `auto-merge` label shows on
  [the list](https://github.com/ekstremedia/turlink/pulls) which ones have it on. GitHub sets and removes it: do not add
  it by hand, as it turns nothing on.
- Close only resolved issues. Remove only your own clean, merged worktree and branch after checking for local
  edits. Leave other work, sites and databases alone.

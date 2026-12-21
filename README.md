# bstack

A gated engineering method for [Claude Code](https://code.claude.com), built for working without reading every diff yourself. The agent routes each task to a playbook with evidence gates, proves behaviour on the running app, gets an independent verdict bound to the exact head SHA, and can only merge when the checks are green and that verdict exists; a change of UI files alone in an internal repo is judged after its merge. Hooks enforce what prose cannot hold.

Before the build, a planning layer turns ideas and bug reports into GitHub issues with acceptance criteria, so work survives between sessions and machines and an agent can take the next ticket without asking.

It is a distillation of [pstack](https://github.com/cursor/plugins/tree/main/pstack) and of the planning skills in [mattpocock/skills](https://github.com/mattpocock/skills), in its own words, rewritten for Claude Code without the Cursor-only machinery. See [NOTICE](NOTICE).

## Install

In a shell, on each machine:

```sh
claude plugin marketplace add bfcarrasco/bstack
claude plugin install bstack@bstack
```

Then, in a Claude Code session, run `/bstack:setup`, in every Claude config dir you use (`~/.claude` and any other set through `CLAUDE_CONFIG_DIR`). It turns on auto-update for this marketplace (off by default for third-party marketplaces, so an install without it stays on the commit it was installed at), turns off AI attribution, and checks node, git and gh. Updates then arrive on their own after each merge to `main`. The plugin has no `version` on purpose, so installs track commits.

Run in a repo with a web UI, setup also adds [a launcher](plugins/bstack/skills/setup/preview.mjs) and a `t3.json`, and registers its script in [T3 Code](https://t3.codes) on this machine and each linked one whose link gives full access. Every new worktree thread there then starts the app on fixture data, on a port of its own, until the thread settles; an app that needs installed packages has to install them in its start command, and one started with `cargo run` is built under the target lock and runs as a copy. The launcher reads `.claude/launch.json` and writes `.preview/server.json` (`{ url, port, pid }`) when the app answers.

To see whether a machine is current, run `node <plugin dir>/scripts/install-status.mjs <config dir>...`. It prints the installed commit against `main`, whether auto-update is on, and the command that updates a profile that is behind.

Requirements: Node 18+ on `PATH` (the hooks are Node scripts), git, and the GitHub CLI (`gh`) logged in for the repos you work on.

## What you get

| Part | What it does |
|-|-|
| Session rules (`rules/`) | Injected at every session and subagent start by a hook, so they hold without anyone loading a skill. |
| `bstack:mode` | Router: playbook, risk tier and models. Playbooks: investigate, bug-fix, feature, refactor, migration, ticket, ship, autonomous-run. |
| `bstack:plan` | Sizes the work, grills you where intent is unclear, and writes a spec with ticket sub-issues, or a map of decision tickets for foggy work. Keeps `GLOSSARY.md` and ADRs. |
| `bstack:orchestrator` | One T3 Code thread for all repos: takes a goal, starts one lane (a child thread in its own worktree) per ticket on the model `scripts/model.mjs lane` names, answers the lanes' technical questions and asks you only what is yours to decide. See [Orchestrator](#orchestrator). |
| `bstack:triage` | Sorts incoming issues: checks the claim, finds duplicates and work already done, writes acceptance criteria, labels the state. |
| `bstack:audit` | Review and clean up a whole repo: map, find, prove, present once, fix through small gated PRs. |
| `bstack:vibecoding` | Prototype an idea fast when you ask for it: no plan, tests, PR or review before it runs. Then discard it, or harden it into a ticket that ships through the full gate. |
| `bstack:verify` | Run the app safely on test data and prove behaviour on the real surface. |
| `bstack:frontend` | UI rules for web apps: container-query-first layout, tokens with Automatic.css 4 names, component boundaries, basic accessibility. Ships a starter token sheet. |
| `bstack:comments` | Comment cleanup judged by a critic agent, not the author. See [Comments](#comments). |
| `bstack:correct` | Turn repeated mistakes into checks (weekly or after a revert). |
| `bstack:judge` agent | One judge per code PR in its own worktree: breaks the change with reproductions and proves or breaks every acceptance criterion. It runs on Opus for tier 2 and risk paths, on Sonnet otherwise (the table in `scripts/lib/models.mjs`, the decision on #226): the guard refuses a judge call that names another model, or none, and its refusal names the model to call it with. It also refuses a `bstack:worker` that names no model for an expected tier 0-1 ticket in an internal repo, and names Sonnet. A judge status records the tier it judged (`PASS tier=2`), so the gate knows it broke a tier 2 change. It replaced the reviewer and adversary agents (#254); their old statuses and comments still count. |
| `bstack:batch-judge` agent | Judges in one batch the PRs labelled `fast-lane` that merged without a verdict, on the default branch, and names the PR that introduced each defect by running its reproduction before and on that PR's merge commit. |
| `scripts/judge-packet.mjs` | `<n> -R owner/repo` is the judge's first command: it checks out the PR head detached and prints the PR, the changed files, the diff, every issue the PR closes, the checks on the head, the weakened checks and the findings of earlier rounds. What does not fit in one answer goes to a file it names. When the head moves while it reads, or GitHub does not answer, it says so, prints nothing else and exits 1. |
| `scripts/judge-away.mjs` | The judge on another linked T3 machine, beside the builder's checks: `start` prints the `delegate_task` call or why the judge runs here, `wait` ends at the verdict or after 25 minutes, and `clean` removes the judge's worktrees and servers on that machine. |
| `bstack:comment-critic` agent | Classifies each comment and suppression with proof; has only Read, Grep and Glob. |
| `bstack:worker` agent | Its own context for one scoped change, and for the fix rounds on it. |
| `scripts/checks.mjs` | Runs the repo's check commands on the builder's machine and posts the result on the PR head. See [Checks](#checks). |
| `scripts/land.mjs` | From a committed branch to a merged PR, in as many calls as there are stops. First to a PR with its checks running: `--body <file> --title "<title>"` checks both, pushes, opens or updates the PR, computes the tier, starts `checks.mjs` in the background and prints one JSON object whose `next` is `judge` (with the call), `wait` (with the command), `fix`, `owner` or `done`. The fast list runs before the push, and the judge call comes while the checks run where `judgeAfterChecks` in [`land.mjs`](plugins/bstack/scripts/land.mjs) allows it; a repo without a fast list says `--fast-passed` when the builder ran those checks. `wait <pr> <head>` answers when the checks have ended. It keeps no state: a pending `bstack/checks` on the head names the machine and the run, and a second call goes on from there. On a judged, green head with other PRs handed over it lands them together in a [merge train](#merge-train); alone, it merges a moved base in and has the new head checked, then merges with squash and the head pinned, only after the merge gate let this head and session through (the same check and merge lock a hand-written `gh pr merge` meets), reads the merge back, removes the remote branch, the worktree (its preview server stopped first; the one land runs in stays on the base tip for the next branch, named under `kept` with the command that removes it) and the local branch, and reads each ticket the PR closes as closed. A branch with commits the merged head lacks, other than merges of the base as git makes them by itself, and a worktree with changes, stay and are named. A tier 2 change needs `--revert-undoes`, the builder's word that a revert undoes it, or the owner's OK line; `wait` takes it too and carries it into the land command it answers with. `clean <pr>` does the clean-up alone, from any checkout. |
| `scripts/train.mjs` | Checks several ready PRs of one base branch together, once, in a merge candidate, and records the result on each. `land.mjs` runs it and merges the members. See [Merge train](#merge-train). |
| `scripts/bounded-run.mjs` | `run <command>` runs a long command and returns within 240 s: the exit code, the time and the decisive lines (failures, errors, the summary) with the path of the full log, or, while it still runs, a handle and the `wait <handle>` command that waits the same way. The command goes on after the call returns. The guard's rules hold for the command inside, and `gh` is refused there. It exits with the command's exit code, 75 while the command runs, 2 when it refuses. `--for <seconds>` returns sooner. |
| `scripts/fast-lane-batch.mjs` | `waiting` lists the merged PRs labelled `fast-lane` and not `fast-lane-judged`, which is also what a deploy puts live unjudged; `file <report>` turns each blocking finding of the batch judge into one issue with `Introduced-by: #<pr>` and labels the PRs judged, and files nothing twice when run again; `schedule` prints the T3 Code schedule (weekdays at 11:30) that `bstack:setup` creates in a repo marked internal. The `fast-lane-batch` playbook runs it. |
| `scripts/report-defect.mjs` | `<report.json>` files a defect in bstack itself as an issue here, from any repo, or comments on the open issue of the same defect. The file holds `kind`, `command`, `answer` and `why`; the script adds the bstack version. It replaces paths, repo names and the names in `~/.config/bstack/private-names.txt`, and sends nothing without that list or with a private name left. `--dry-run` prints the title and body and sends nothing. |
| `scripts/antigravity-plugin.mjs` | `build <folder>` writes the Antigravity plugin from the same rules, skills (all but `setup`) and scripts, plus `antigravity/` (`plugin.json`, `hooks.json`, a session-start hook that injects the rules naming its own scripts folder and the conversation id the judge skill records, and a pre-tool hook that puts the command line of each `run_command` call through `guard.check`). Each build is stamped with the bstack version, a digest of its files, in `bstack-version`. `check <folder>` exits 1 and names each file or empty folder of a built or installed copy that is stale against the sources. |
| `scripts/install-antigravity.mjs` | Places the Antigravity plugin in `~/.gemini/config/plugins/bstack` and each `~/.t3/userdata/providers/antigravity/*/config/plugins/bstack`: replaces a copy stamped with another version, leaves a current one, touches nothing else in a profile, and exits 0 when there is no profile. `bstack:setup` runs it; `--home <folder>` points it at another home. |

## From idea to merge

```
idea or bug report -> bstack:triage or bstack:plan -> tickets (issues) -> ticket playbook -> PR -> checks + judge verdict -> merge -> deploy (your OK)
small UI change in an internal repo -> PR -> checks + browser check -> merge -> batch judge, on weekdays -> deploy (your OK)
```

- **One PR, clear**: no plan, straight to a playbook.
- **Several PRs, clear goal**: a grilling session, then a spec issue (`plan:spec`) with one sub-issue per PR, ordered with GitHub's native blocking.
- **Foggy**: a map issue (`plan:map`) with decision tickets (`plan:research`, `plan:prototype`, `plan:grill`, `plan:task`), one decision per session, until the way is clear and a spec can be written.
- **Build**: "take the next ticket" picks the first open, unblocked, unclaimed ticket (`scripts/tracker.mjs next`), builds it as one PR with `Closes #<n>`, and the judge judges it against the ticket's acceptance criteria. A batch from the [orchestrator](#orchestrator)'s queue is the one case of several tickets in one PR.
- Issues are kept by the agent, never by hand. Specs are temporary: once merged, the code and tests are the truth.
- `scripts/tracker.mjs labels` creates the labels a repo lacks and changes nothing else. It needs `gh` 2.94 or newer.
- `scripts/tracker.mjs board -R owner/repo [-R owner/repo ...]` rebuilds what is in flight from GitHub alone: open specs and maps with progress, claimed tickets with their PRs, open PRs with checks, latest verdict and blocking rounds, tickets waiting for a person, and `next`. When the issue, PR or ready ticket list comes back at its limit, the repo gets `truncated`, naming that list, as work may be missing. It only reads, and prints no issue bodies, comments or diffs.

## Orchestrator

Start a new thread in T3 Code, in any project, on your usual model at medium effort, and write `/bstack:orchestrator` followed by the goal, for example `/bstack:orchestrator byg #42 i owner/repo`. Leave the thread open; T3 wakes it when a lane finishes or asks.

- Each ticket becomes a lane: a child thread started with `delegate_task` in a worktree from the default branch, with a brief of Goal, Done when, Constraints and Result form (`scripts/lane.mjs brief`). The lane is a full bstack session: it builds, starts its own judge and merges.
- A lane answers with JSON that matches `skills/orchestrator/lane-result.schema.json` (`scripts/lane.mjs result` checks it). The orchestrator reads no diff, log or transcript.
- A spec runs as a queue (`/bstack:orchestrator kør #318 i owner/repo`): a research lane names the areas each ticket touches, and `scripts/queue.mjs` puts tickets that share an area in one lane in blocker order and starts the next ready ticket when a lane merges. In a repo marked internal it may offer up to four tickets of one spec with shared areas and expected tier 0 or 1 as one batch, which one lane builds in one PR that closes them all. One builder per machine where builds share a target dir (`CARGO_TARGET_DIR`), also across repos: their checks queue on one cargo lock, and each merge by another lane sends the rest back to a fresh base and a full check run. Elsewhere at most three per machine, and `--builders` raises both caps only when you know the lanes do not collide. Every round uses each linked T3 machine that answers and has the repo (`scripts/place.mjs`), also for tickets that overlap only in part, and goes on alone when the others are off. It ends when the spec is closed, or lists the tickets that wait for you.
- It answers technical questions itself and records them on the ticket. Questions on the stop list, and about goal, scope or priority, come to you together, each with a recommended answer, while the other lanes go on. Each question is also a comment on its issue, labelled `ready-for-human`.
- After each finished goal, and after a compaction, it restarts itself in the same thread with a fresh context and rebuilds its picture from `scripts/tracker.mjs board` and the T3 thread list (`scripts/lane.mjs lanes`). Running lanes are picked up, and a question already asked is not asked again.

## What the hooks enforce

The guard runs before every `Bash` and `PowerShell` command (Windows routes shell commands through PowerShell, so a Bash-only hook would never fire there), every file write and every MCP tool call. It fails closed.

- No direct push to `main` or `master`, no `--all` or `--mirror` pushes.
- No `--no-verify`. No plain force-push (only `--force-with-lease`). No rebase of a branch that is already pushed.
- `gh pr merge` only as `--squash`, never `--auto` or `--admin`, and only when the risk tier, computed by `risk-tier.mjs` from the PR diff, is 0 (docs only: no check on the head is needed), or when:
  - the checks are green on the head SHA (no checks, or only skipped checks, is not green), and
  - a judge verdict exists for that exact SHA (or carries to it, see below) and is not FAIL, and for tier 2 the result described under [risk tiers](#risk-tiers), or the PR takes the [fast lane](#fast-lane).
- No merging or moving `main` through side doors: `gh api` merge and ref endpoints, the contents API on the default branch, GraphQL merge mutations, MCP merge or push tools. One MCP merge tool passes the same gate as `gh pr merge` instead: T3 Code's `pull_request_merge`, with `number`, `repository`, `method: squash` and an `expectedHeadSha` that is the PR's head, never `auto` or `stack`.
- No commit status or check run written by an agent through `gh api`, an inline GraphQL mutation or a GitHub MCP tool: the merge gate reads them as green CI. Rerun a workflow with `gh run rerun`.
- No editing or deleting a posted comment through `gh api`, an inline GraphQL mutation or `gh pr|issue comment --edit-last`/`--delete-last`: judge reports and findings are comments. Post a new one.
- Verdicts are posted by a `SubagentStop` hook when the judge agent finishes, after it checks that the SHA is still the PR head: a commit status on the judged head, which the merge gate reads, and a comment with the report, which it does not. The user-OK line counts only as a whole comment of its own, never quoted among other text; the guard refuses a `gh` comment, review, issue or API write whose command line (heredocs and piped commands included) or readable body file holds it. A marker comment (a judge report, the owner's or the orchestrator's OK) counts only from the account `gh` is logged in as, the one the hook posts with; the gate ignores one by any other author, and refuses the merge when it cannot read that account ([ADR 1](docs/adr/0001-markers-count-only-from-the-posting-account.md)).
- No second judge on a judged head: starting `bstack:judge` with a prompt that names one PR (`PR <n> in owner/repo`) is refused when that PR's head already has a judge result status, or a blocking result of any judge. A new judge needs a new head. On any doubt (no PR named, a PR that cannot be read, any other agent type) the agent starts.

A new commit changes the head SHA, so an old verdict no longer counts, with one exception. A verdict judged on an older head carries to the current head when:

- every commit after the judged head is a merge of the base branch,
- the PR's own diff is the same on both heads (code files line for line, ignoring only index lines and hunk headers; docs files such as `CHANGELOG.md`, unless `.github/risk-paths.txt` lists them, by their added and removed lines),
- the checks are green and the risk tier is not higher on the current head, and
- at tier 2, the base branch changed none of the code files the PR changes.

The guard then posts a comment with both heads, the merge commits and the diff fingerprint they share. The owner's OK line carries by the same rule: an OK on an older head lets the current head merge when only such merges of the base branch follow it, so a merge of main at the round cap asks the owner nothing new, while a commit that changes the PR's own files needs a new OK. The cap still refuses a fourth judge round. What it cannot see is a semantic conflict: the base branch changing code the PR depends on in another file. The checks on the merged head are the only guard against that.

### Required statuses on GitHub

A repo can make GitHub itself refuse a merge without the checks and the judge, with a ruleset that requires the `bstack/judge` status. Every head the gate lets through carries a passing one:

- a judged head: the hook's status;
- a carried result: the gate writes `bstack/judge` on the current head beside `bstack/verdict`, with `carried-from=<sha>`;
- a docs-only (tier 0) head: the gate writes `docs only (tier 0), no judge needed`;
- a head merged on the owner's OK line (judge UNPROVEN, or after three blocking rounds): the gate writes `owner-ok judge=<the judge's result>` with the judge's `by=` author, linked to the judge's comment, once per head. GitHub keeps only the newest status per context, so the gate and the rounds reader read this one back as the judge result it replaced, never as a PASS. The OK does not lift a verdict the merging session posted itself, also on a retry after a merge GitHub refused: that needs a fresh judge;
- a head in the [fast lane](#fast-lane): the gate writes `fast lane (UI files only), judged after the merge`.

The gate runs from the installed plugin, never from the PR, so a PR cannot change what it posts. Carried, docs-only and fast-lane statuses do not count as a judge result when the gate reads them back.

[`.github/ruleset-main.json`](.github/ruleset-main.json) requires this repo's CI jobs and `bstack/judge` on the default branch. Create it once, from the repo root:

```sh
gh api -X POST repos/{owner}/{repo}/rulesets --input .github/ruleset-main.json
```

Create it only after every machine that merges in the repo runs a plugin version with this gate; an older gate posts no `bstack/judge` for docs-only or owner-ok heads, so GitHub refuses those merges. A head whose only PASS is a legacy `bstack/verdict` from before the judge has no `bstack/judge` either and needs a fresh `bstack:judge`.

Another repo copies the file and lists its own CI job names. The ruleset has no bypass actors: agents use the owner's account, so an admin bypass would let every agent past it. `bstack/judge` has no `integration_id`, since the gate posts it with the user's token, so any token with `statuses: write` can satisfy it on GitHub; the guard's merge gate still holds for agents.

### Checks

What gates a PR runs on the builder's machine, once per head, instead of in a workflow run per push.

- `.github/bstack-checks.txt` lists the commands, one per line (format, lint, types, tests). Blank lines and lines that start with `#` are ignored.
- `node <plugin dir>/scripts/checks.mjs [--pr <n>] [-R owner/repo] [--full]` runs every command from the repo root, also after one fails, and, when the PR's base branch or `HEAD` has `.github/comment-baseline.json`, the comment ratchet (see [Comments](#comments)) on the PR's diff from the PR's base sha. It exits 0 when all passed, 1 when one failed and 2 when there is neither a command nor a baseline. With no PR it says the comment check was not run; a base missing from the clone fails it with the fetch to run. For a PR the commands get `BSTACK_PR`, `BSTACK_PR_TITLE`, `BSTACK_HEAD_SHA` and `BSTACK_BASE_SHA`.
- It posts the commit status `bstack/checks` (`success`, or `failure` naming the first failing command) only when an open PR exists, `HEAD` is that PR's head, and the tree is clean, before and after the commands ran. Otherwise it prints `not posted: <reason>`. The merge gate reads the status like any other check.
- [`nightly.yml`](plugins/bstack/skills/mode/nightly.yml) is the workflow template a repo copies: once a night on the default branch, skipped when the branch has not moved, it runs the same commands on a clean machine, then what changes with time rather than with the diff (a release build, advisories), and opens an issue when it fails.
- `.github/bstack-checks-fast.txt` is the fast tier, in the same format: the build or typecheck plus lint. On a head whose only commits since a full run are merges of the base branch that leave the PR diff unchanged, `checks.mjs` runs this list instead, and its `bstack/checks` says `fast tier, full list on <sha>` and links that commit; `--full` runs the full list anyway. The merge gate accepts a fast run only while that holds. Without the file the full list runs.
- Fresh base: the merge gate refuses a head that lacks a commit of its base branch, however clean GitHub calls the merge, unless a [merge train](#merge-train) checked it on exactly this base, and lets one merge per repo through at a time on a machine. The lock ends when the line is refused, when the merge call is over (merged or failed; a Claude Code hook), when its PR is no longer open, or after three minutes. A merge in the background, a call the user denies and an agent without such a hook rely on the last two. Merge the base in, push, run `checks.mjs`, merge. The nightly run on the default branch stays the net for what compiles but fails a test.
- `browser-check-run.mjs --pr <n> [--base <origin>]` (the `bstack:verify` skill) posts the commit status `bstack/browser` under the same conditions: the pages checked and how many findings the base lacks. Only the [fast lane](#fast-lane) requires it, and the merge gate never counts it as a repo's checks.
- A repo without the checks file is gated by whatever its workflows post. When the base branch has a comment baseline, the merge gate also needs `bstack/checks` success on the head. bstack itself keeps its pull-request workflow: the repo is public, and the guard must be proven on Windows before it reaches every session.

### Merge train

`train.mjs` squashes the ready PRs of a base branch onto its tip, in order, and runs the fast tier once on the result (the full list without one). `land.mjs` then merges the members in order, without a merge-in and a check run for each. What that proves is in [ADR 2](docs/adr/0002-a-merge-train-proves-a-tree.md).

- `land.mjs`, on a judged, green head, marks its PR for the train when another PR carries the mark, runs the train and merges its members, also those of other lanes. Such a lane's own `land.mjs` finds its PR merged and cleans up. While another lane's train has the base branch, it waits, also when its own PR is the last one that still carries the mark. Alone, it takes the fresh-base path, and a PR whose base has moved leaves its mark for the next lane.
- The merge gate lets a member merge without the base tip when the status is from the posting account, the record is the newest one and names this head, and the base tip has the tree the record expects before this member. Its green checks and verdict are needed as always. Otherwise it refuses as without a train, and names what differs.
- After each merge the base is read back. Another tree than the record's stops the train, frees the claim and runs the full list on the base; when that fails, land files a `broken-base` issue, or names the open one for that command. A member the gate or GitHub refuses stops it too: those ahead stay merged, and the refused one loses its mark unless its head has moved.
- After a red train each member takes the fresh-base path until its diff changes.
- A repo without a check list has no trains. A PR of the fast lane, one merged on an OK line and one judged from its own session are not handed over.

- `hand-over <pr>...` marks PRs with the label `merge-train`; the time of the mark is their place in the train. `ready` prints the next train's members, and who is left out and why: a member has green checks and a passing verdict for its head, its own or one that carries over merges of the base branch. A PR the fast lane merges without a verdict is no member. A tier 2 change judged after its mark is none until it is handed over again: land asks whether a revert undoes it first.
- `run`, from a clone of the repo, builds the candidate in a worktree of its own under `~/.claude/bstack/trains`, removed afterwards. The worktree is fresh, so a check list that needs installed packages installs them itself. A member that conflicts is left out and named, also one that changes a file an earlier member renames: GitHub refuses that merge too.
- The result is the commit status `bstack/train` on each member's checked head; a head pushed later has none. It links a commit on `refs/bstack/train-record/<base>` whose message is JSON: the base tip and tree, the members in order with the tree before and after each, and for a red candidate each failed command with its decisive lines. A red train also takes the mark off its members. The merge gate does not count the status as a check.
- One train per base branch at a time, on all machines: the claim is the ref `refs/bstack/train/<base>`, which one creator wins. Another `run` exits 2 and prints who holds it. A claim older than 60 minutes is taken over, and a train that lost its claim records nothing.

### Risk tiers

- **0**: docs only. Nothing: it merges without a check on its head. Docs are a strict list: a path ending in `.md`, `.rst` or `.adoc`, or a file named exactly `LICENSE`, `NOTICE`, `CHANGELOG` or `README`, with no extension or one of those three or `.txt`. Not docs: anything under `skills/`, `agents/`, `rules/`, `commands/`, `prompts/`, `output-styles/`, `.claude/`, `.cursor/`, `.clinerules/` or `.kiro/steering/`, and agent instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and their variants such as `CLAUDE.local.md`, `copilot-instructions.md`, `*.instructions.md`, `*.prompt.md`, `*.chatmode.md`, and `CONVENTIONS.md` in capitals). A renamed or copied file is docs only when both its paths are. An entry the diff does not show as plain text is tier 1: a binary file, a file mode other than 100644 (executable, symlink, submodule), an entry without a changed line, or a diff header the parser cannot read. A PR diff that names no file blocks the merge.
- **1**: code, config, CI, agent instructions, and weakened checks: a skipped or removed test (also one left out by `it.only` or `collect_ignore`), a test that returns early on CI or as flaky, an auth function replaced in a test through `monkeypatch.setattr`, a deleted test file or one renamed to a path or name its runner does not collect, fewer assertions, a new lint or type suppression, a CI step removed, changed, turned off with `if: false` or allowed to fail, a command that a workflow's `run:` scripts no longer run (only in steps known to run in bash, sh or zsh, by `shell:` or a Linux or macOS runner; moved, laid out another way or given more words it still counts as run), a removed line in `.github/bstack-checks.txt`. Green checks and a judge verdict. `risk-tier.mjs` prints each weakened check as a reason that starts with `weakened check:`, and the judge fails it unless the PR body says why. These reasons are never cut from the list; the other reasons stop at twelve.
- **2**: the judge also breaks the change. SQL that writes or deletes data or changes schema, code that removes files (in a shell script a recursive `rm`, except when every path it removes is one variable named as a temp dir or set from `mktemp`), calls that delete (`.delete(` on an HTTP client, session or repository, `.delete()` on a Django queryset, `deleteMany(`, the `DELETE` method), outbound calls with side effects, mail and webhooks, concurrency, auth and importer code, `n8n/` code. Adds the user's OK when a revert cannot undo it. A runnable test file is never auth or importer code by its name.

Tier 2 takes one judge run per PR. The guard walks the head's first parents through the PR's commits and takes the tier 2 result on the latest commit that has one (the newest, when that commit has several); a later result on an older commit never overrides it. With blocking findings, a commit that is not a merge-in of the base branch must follow it, and the head's verdict must be newer: the fix goes through the bug-fix playbook and a fresh judge re-runs each reproduction on the new head. Two kinds of PR keep rounds until clean instead, which means a result without blocking findings for the head itself, and the user's OK line after three blocking rounds: a PR that changes a path listed in `.github/risk-paths.txt`, and a PR that changes a policy file (`risk-paths.txt` or `bstack-exposure.txt`), which always needs the user's OK line for the head.

In prose files (`.md`, `.rst`, `.txt`, `.adoc`, not `CMakeLists.txt`), a skipped test or `|| true` counts only where Claude Code may execute it: inside a ```` ```! ```` block, on a line that contains `` !` `` anywhere (also with `$ARGUMENTS` or another argument placeholder between them) and on to the next backtick after it, in a file's leading YAML frontmatter (where skill and agent `hooks:` live), or anywhere in a file under `commands/`. The guard reads such a file at the PR head to see that; when it cannot, the line counts as a weakened check.

A repo can raise paths to tier 2 with globs in `.github/risk-paths.txt`. A file renamed out of a listed path is still listed. The guard and `risk-tier.mjs --pr` read it from the PR's base branch through `gh`, never from the checkout; without `--pr`, `risk-tier.mjs` reads it from `--base` (default `origin/HEAD`). A missing file means no extra paths; any other read failure blocks the merge. A PR that changes the file is tier 2.

`risk-tier.mjs` also prints `uiOnly`, and in `notUiOnly` the first reason when it is false. The merge gate computes it for the [fast lane](#fast-lane). It is decided by path, file type and tier; no file is read to judge what a line does.
- The base branch marks the repo internal, the tier is below 2, no check is weakened, and every file is shown to be a plain file. A file moved without a change is not.
- At least one file is a UI file, and every other one is a UI file, a test or a document. A renamed file counts under both names.
- A UI file is a stylesheet, HTML or an HTML template, an image, a font, or a `.js` or `.mjs` file directly in one of these folders: `static/`, `static/js/`, `public/js/` or `wwwroot/js/`, at the top or in a web folder such as `web/` or `frontend/`, and `app/static/` or `src/static/`, also with `js/` below. Each also counts inside `apps/<name>/`, `crates/<name>/` and the like. Any other script does not count, TypeScript and components included: their path does not show which side runs them.
- A test is test code or test data in `tests/` or `test/`, at the top or inside `apps/<name>/`, `crates/<name>/` and the like. A test anywhere else does not count: its name alone does not show that only tests run it.

### Fast lane

A PR whose diff is `uiOnly` merges without a ticket and without a verdict, and is judged afterwards. Its body needs only the request and the proof. The guard computes this from the PR at each merge, through every merge command it accepts; nobody asks for it, and no label or text in the PR turns it on.

- What stays: green checks, a successful `bstack/browser` on the head itself, a head that contains the tip of its base branch, squash only, one merge at a time. The refusal names what is missing.
- What closes it: the base branch is not the default branch (the batch lists only that one), a judge result on any commit of the PR that is not a PASS, or anything the guard cannot read. Then the PR needs a verdict as any other. A PASS on the head merges the PR through the normal gate.
- The exposure file and `risk-paths.txt` come from the base branch, and a PR that changes either is tier 2, so it never qualifies.
- Before the merge the guard puts the label `fast-lane` on the PR. The batch finds it by that label, so the PR does not merge when the label cannot be set. A PR that merges through the normal gate loses the label.
- Before a deploy, `scripts/fast-lane-batch.mjs waiting -R owner/repo` names the merged PRs the batch has not judged yet.
- Known limit: the lane goes by path and file type. A server helper placed directly in a static folder under an ordinary name counts as a UI file, and a defect in a page can reach the default branch before it is judged.

### Exposure

`.github/bstack-exposure.txt` on the base branch decides what is tier 2: exactly `internal`, else `external`. External: every tier 2 reason above. Internal: only a schema or migration file, a SQL schema statement, SQL that deletes data (`DELETE FROM`, `TRUNCATE`, `DROP TABLE`, `DATABASE`, `SCHEMA` or `COLUMN`, `ALTER TABLE ... DROP`) on an added or changed line outside test files, code that removes files, calls that delete, the policy files, and paths listed in `risk-paths.txt`; the other reasons are tier 1 and keep their reason text. The guard reads the file like `risk-paths.txt`, and only for a PR that is tier 2 as external: a missing file is `external`, any other read failure blocks the merge.

## What the guard holds

The guard catches mistakes. For every agent, judges included, it holds four things:

- no merge without green checks and a verdict status for the merged head (in the [fast lane](#fast-lane) a browser check instead of the verdict),
- no push to the default branch,
- no rewrite of shared history,
- only the hook writes verdict statuses (and an agent does not post the owner's OK line).

Judges run what builders run: there is no command list for them.

It is not a security boundary. A determined agent with the same token can go around it, by design: the threat model is mistakes, not cheating.

A judge of a guard PR judges against the guard's contract, the four things above; a bypass outside it is not blocking.

## Comments

The goal is fewer comments: what a comment says becomes a better name, a check, an ADR or nothing.

- `bstack:comments` spawns the critic on a diff or paths, checks its report, and acts per class: deletes tautologies and stale comments, fixes excuses and suppressions that hide bugs, encodes constraints as checks, writes ADRs, opens issues for the rest. Only external facts with proof stay, as `external: <fact> (<proof>)`.
- `scripts/comments.mjs count` estimates comment lines and suppressions per file. The skill's first run in a repo writes `.github/comment-baseline.json` with `comments.mjs baseline` after the cleanup; later runs rewrite it when counts fell.
- Published docstrings: globs in `.github/bstack-published-docs.txt` (one per line, `#` comments, like `risk-paths.txt`) mark files whose docstrings a tool publishes as documentation (Python docstrings; JSDoc `/** */`; Rust `///`, `//!`, `/** */`, `/*! */`). A `/** */` or `///` is a docstring only before a declaration outside a function body (an entry of an item-level Rust macro is one too), a `//!` or `/*! */` only where it opens a file, module or item; elsewhere they count. Their docstrings are not counted, and the critic keeps them as `external`; plain comments and suppressions in those files still count. `count` and `baseline` read the file from the working tree, the ratchet from the PR's base sha, so a PR cannot exempt its own files. Without the file every docstring counts.
- The ratchet: in a repo with the baseline, `checks.mjs` also fails `bstack/checks` when a file in the PR diff has more comment lines than both its baseline and its version at the PR base, with the files and the fix. `bstack:audit` sends its comment findings to `bstack:comments`.

## Auditing your repos

Open one Claude Code session per repo, each in its own worktree, and ask for an audit:

```
/bstack:audit
```

The agent maps the repo, runs the existing and the stricter checks, proves each finding, presents them once ranked, then lands checks first and fixes after, as small PRs through the merge gate.

## Limits

- The gate stops forgetting, stale verdicts and side doors. It does not stop an agent determined to cheat (for example by obfuscating the user-OK line). On a free GitHub plan, a private repo cannot enforce required status checks server-side, so this is its enforcement layer; a public repo adds them with a [ruleset](#required-statuses-on-github).
- `risk-tier.mjs` is a heuristic. It errs towards higher tiers. You may treat a change as riskier, never as safer.
- Weekly quota: the judge runs Opus for tier 2 and risk paths and Sonnet otherwise, only where the tier calls for it.

## Development

```sh
node --test "tests/*.test.mjs"
node tools/check-plugin.mjs
claude plugin validate .
```

Changes go through pull requests like anything else. Changes to rules and playbooks change every session, so they need the owner's OK.

Which defects get fixed:
- A bstack defect is fixed only when it happened in real use in a work repo (not bstack's own repo or a trial repo), or when it blocks work.
- A defect that a judge, audit or review of bstack finds with a contrived input is closed `wontfix`, citing the threat model under [What the guard holds](#what-the-guard-holds).
- Budget: bstack stays under 10 % of a week's weighted tokens, its repo's share in `node plugins/bstack/scripts/usage-report.mjs --since <date 7 days ago>`. Over that, only real-use defects that block work are fixed until the share falls.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

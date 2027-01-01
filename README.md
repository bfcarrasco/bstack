# bstack

A gated engineering method for [Claude Code](https://code.claude.com), built for working without reading every diff yourself. The agent routes each task to a playbook, proves behaviour on the running app, gets a verdict from a judge that did not write the change, and merges only through one command that checks both. Ideas and bug reports become GitHub issues with acceptance criteria, so work survives between sessions and machines.

It is a distillation of [pstack](https://github.com/cursor/plugins/tree/main/pstack) and of the planning skills in [mattpocock/skills](https://github.com/mattpocock/skills), in its own words. See [NOTICE](NOTICE).

## Install

You need Node 18+ on `PATH` (the hooks are Node scripts), git, and the GitHub CLI `gh` 2.94 or newer, logged in for your repos. In a shell, on each machine:

```sh
claude plugin marketplace add bfcarrasco/bstack
claude plugin install bstack@bstack
```

Then run `/bstack:setup` in a Claude Code session, in every Claude config dir you use (`~/.claude` and any other set through `CLAUDE_CONFIG_DIR`). It turns on auto-update, which is off by default for third-party marketplaces, turns off AI attribution and checks the tools. Updates then arrive after each merge to `main`; the plugin has no `version` on purpose, so installs track commits.

On Windows bstack also needs Claude Code's Bash tool, because the guard refuses PowerShell. Install [Git for Windows](https://git-scm.com/downloads/win). If a session still has no Bash tool, set the path in `settings.json` of each config dir and start a new session:

```json
{ "env": { "CLAUDE_CODE_GIT_BASH_PATH": "C:\\Program Files\\Git\\bin\\bash.exe" } }
```

## The parts

| Part | What it does |
|-|-|
| `rules/core.md` | The rules every session and subagent starts with. |
| `bstack:mode` | Routes a code task to its playbook. |
| `bstack:plan` | Turns an idea into a spec with tickets. |
| `bstack:triage` | Turns incoming issues into work an agent can take. |
| `bstack:orchestrator` | Runs a goal or a spec through several threads in T3 Code, one per ticket. |
| `bstack:audit` | Reviews and cleans up a whole repo through small PRs. |
| `bstack:vibecoding` | Tries an idea out fast, to discard or harden afterwards. |
| `bstack:verify` | Runs the app on test data and proves behaviour there. |
| `bstack:frontend` | Rules for UI code in web apps. |
| `bstack:setup` | Sets up a machine, and a repo's app preview or batch schedule. |
| `bstack:judge` agent | Judges a PR before the merge: tries to break it and proves each acceptance criterion. |
| `bstack:batch-judge` agent | Judges the PRs that merged without a verdict. |
| Hooks | Give the rules, run the guard before each command, and post the judge's verdict. |

The commands you may want to run yourself are in `plugins/bstack/scripts/`; the comment at the top of each script says how to use it:

| Script | What it does |
|-|-|
| `land.mjs` | Takes a committed branch to a merged PR and says what comes next. |
| `checks.mjs` | Runs the repo's checks and posts the result on the PR. |
| `risk-tier.mjs` | Prints the risk tier of a change, with the reasons. |
| `changes.mjs` | Lists what changed in a period, or shows one change, from the change records in git. `specs` lists the specs closed in a period, each with its closing comment. |
| `backfill-changes.mjs` | Writes, once per repo, the change records of the changes merged before land wrote one: an agent reads each pull request. Costs about as many model tokens as those texts hold. |
| `tracker.mjs` | Lists the next ticket and what is in flight, and creates the labels. |
| `fast-lane-batch.mjs` | Lists the merged PRs no judge has seen yet, and files what the batch finds. |
| `install-status.mjs` | Says whether an install is behind `main`, and how to update it. |
| `report-defect.mjs` | Files a fault in bstack as an issue here, without private names. |

## From idea to merge

1. **Plan.** A clear change that fits one PR goes straight to a playbook. Anything bigger becomes a spec issue with one ticket per PR, after a few questions to you. Bug reports and requests go through triage.
2. **Build.** "Take the next ticket" builds the first open ticket that nothing blocks and nobody has claimed. For a whole spec, start a thread in T3 Code with `/bstack:orchestrator kør #318 i owner/repo`.
3. **Prove.** The PR links the ticket and shows the proof. The repo's checks run on the builder's machine.
4. **Judge.** `bstack:judge` judges the PR against the ticket's acceptance criteria. Findings go back to the builder.
5. **Merge.** Land merges with squash when the PR has [what it needs](#what-a-merge-needs), and cleans up.
6. **Deploy.** Always your decision.

The agent keeps the issues. Specs are temporary: once merged, the code and tests are the truth.

## What a merge needs

Land computes a risk tier from the diff:

- **Tier 0**: documents only. It needs nothing. Text that agents follow, such as skills, rules and `CLAUDE.md`, is not a document here.
- **Tier 1**: other changes. It needs green checks and a verdict for the current version of the PR.
- **Tier 2**: schema and migrations, deletion of data or files, sign-in and secrets code, the [policy files](#files-a-repo-owner-writes) and the paths `risk-paths.txt` lists, and, unless the repo is internal, SQL that writes data. It needs the same, and the judge must have judged it as tier 2.

The verdict follows the PR when only its base branch was merged in and the PR's own change stayed the same. Any other change needs a fresh judge. A FAIL stays open until the change itself changes, or a later judge rules on each finding by number. Main has to be merged in first only when it changed something that can matter for the PR, such as a file both change or a lockfile.

**The fast lane.** In an internal repo a tier 1 PR merges on green checks alone, and a scheduled batch judges it afterwards. That does not hold for a PR that changes a workflow or the list of checks, removes more tests or assertions than it adds, takes a test file out of the suite, holds anything but plain files, goes to another branch than the default one, or already has a judge result other than PASS. Those need a verdict first.

### Who approves what

| The PR | Who lets it merge |
|-|-|
| Tier 0 | Nobody: it merges as it is. |
| Tier 1 | Green checks and the judge, in the fast lane after the merge. |
| Tier 2 | Green checks and the judge, who also breaks the change. |
| Changes `risk-paths.txt` or `bstack-exposure.txt`, and every judge of it says it loosens no check | Green checks and the judge. |
| Changes one of them, and a judge says it loosens a check, or does not say | The same, and you. |
| Changes one of bstack's own files in `DECIDES_LOOSER` in [`risk-tier.mjs`](plugins/bstack/scripts/risk-tier.mjs) | The same, and you, whatever the judge says. |
| The judge could not prove it all (UNPROVEN) | You, or a judge on a machine that can. |
| Three rounds with blocking findings, and the last is still open | You, or the orchestrator when the conditions in [`cap-ok.mjs`](plugins/bstack/scripts/lib/cap-ok.mjs) hold. |

"You" is your yes in the chat, which the agent records with `land.mjs --owner-said`. It counts for that version of the PR. A deploy is always yours, and the question before it names the data changes a revert cannot undo.

## Files a repo owner writes

All are in `.github/`. Land reads the two policy files, `risk-paths.txt` and `bstack-exposure.txt`, from the PR's base branch, so a PR cannot change its own rules.

- `bstack-checks.txt`: the commands that gate a PR, one per line, such as lint, types and tests. Without it, the repo's workflows are the checks.
- `risk-paths.txt`: globs for paths that are always tier 2. Add one only for a risk the tiers above miss.
- `bstack-exposure.txt`: the one word `internal` marks the repo as internal. SQL that writes data is then not tier 2, and the fast lane is open. Without the file, or with any other text, the repo is external.
- `workflows/nightly.yml`: a copy of [this template](plugins/bstack/skills/mode/nightly.yml). It runs the checks on the default branch each night and keeps one issue open while they fail. The issue gets a comment only when a new step, command or advisory fails, and as a reminder on Mondays.

## Repo protection

GitHub itself can refuse a merge without the checks and the judge. [`.github/ruleset-main.json`](.github/ruleset-main.json) requires this repo's CI jobs and the status `bstack/judge` on the default branch. Another repo copies the file and lists its own CI jobs. Create it once, from the repo root:

```sh
gh api -X POST repos/{owner}/{repo}/rulesets --input .github/ruleset-main.json
```

**Warning:** create it only after every machine that merges in the repo runs a bstack version that posts `bstack/judge` for every PR it lets through. An older one does not, and GitHub then refuses its merges. The ruleset has no bypass, because agents use the owner's account and would get it too.

On a free GitHub plan a private repo cannot have this protection. There the guard and land are the only gate.

## What the guard holds

The guard catches mistakes, for every agent, judges included; judges run what builders run, and there is no command list for them. It is not a security boundary: a determined agent with the same token can go around it, by design.

It reads each command line once, as bash, and refuses in it:

1. `gh pr merge`, whatever its flags, also when `-R`, `--repo` or `GH_REPO` names the repo: only land merges.
2. A merge through `gh api`: method `PUT`, however it is written, on a path that ends in `/pulls/<n>/merge`.
3. `git push` that updates the default branch: `main`, `master`, `HEAD:main`, `+main`, `--all`, `--mirror`, or no branch named while on it.
4. A push that rewrites shared history: `--force`, `-f` or a `+` before the branch, and `--force-with-lease` to the default branch.
5. `gh api` writes to commit statuses, check runs, rulesets and branch protection. Only the hook writes verdict statuses.
6. `cargo` that builds without the lock script in a session with a shared target dir (`CARGO_TARGET_DIR`).

It finds them anywhere in the line: after `&&`, `||`, `;`, `|` or a line break; after `then`, `do`, `{` and the like; after `cd <dir> &&`; behind `env`, `sudo`, `command`, `time`, `nohup` or `VAR=value`; inside `$(...)`, backticks, or the string of `bash -c` or `sh -c`; and with any word in quotes. It refuses a line in which, as bash reads it, a quote or a bracket never closes: what follows could not be checked.

It does not look for them in these, so one that slips past there is no defect:

- the text of a heredoc, also when a shell runs it, and backslash-newline in it: a PR body or a helper script may name any command,
- `eval`, and a command built from variables, aliases or functions,
- encoded text and `$'...'` escapes,
- a script written to a file and run later,
- code given to another interpreter (`python -c`, `node -e`) or to Windows `cmd`.

A judge of a guard PR judges against this contract: a bypass outside it is not a blocking finding. `tests/guard-contract.mjs` holds the contract as test rows, with the lines outside it that pass.

Outside the contract the guard also refuses, as help and not as a promise:

- every PowerShell call, since it reads only bash,
- `--no-verify` and `git commit -n`, and deletion of the default branch by a push,
- `gh copilot`, whose agent runs outside the hook,
- other ways to merge or to write to the default branch: GraphQL mutations, `gh api` on merges, refs and file contents, and MCP tools,
- a commit status or check run written through GraphQL or an MCP tool,
- a judge started on another model than `model.mjs` names.

## Accepted risks

- An agent can record a yes you never gave.
- Two PRs in different files can break main until the nightly run.
- An agent can delete a judge's report.
- A wrong stop command can hit another process.
- In an internal repo a defect can reach main, and be found by the batch judge afterwards.
- A repo is external unless marked, so an unmarked internal repo gets the stricter rules.

## Development

```sh
node --test "tests/*.test.mjs"
node tools/check-plugin.mjs
node tools/hooks-smoke.mjs
claude plugin validate .
```

bstack's own lanes and its full test suite run on Linux only; its CI on Windows runs `node tools/hooks-smoke.mjs` alone. Code that runs in a work repo on Windows stays supported. Changes go through pull requests like anything else.

Which defects get fixed:
- A bstack defect is fixed only when it happened in real use in a work repo (not bstack's own repo or a trial repo), or when it blocks work.
- A defect that a judge, audit or review of bstack finds with a contrived input is closed `wontfix`, citing [What the guard holds](#what-the-guard-holds).
- The guard (`guard.mjs`, with its bash reader) and the risk tier (`risk-tier.mjs`) get no new features. A change to them fixes a defect the rules above allow, follows a removal elsewhere, or removes lines.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

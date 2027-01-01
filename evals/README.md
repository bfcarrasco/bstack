# Evals

Two evals live here: the rule-text suite, which the sections below describe, and the [history eval](#history-eval) at the end.

The rule-text suite is a fixed set of cases that show whether bstack's rule text changes what an agent does. Each case runs twice through `claude plugin eval`: once with the plugin and once without it (the baseline arm). A case earns its place when the baseline fails it more often than the plugin does.

The suite lives here, outside `plugins/bstack`, so it does not ship with the plugin and does not count in the plugin's markdown total that `tools/check-plugin.mjs` prints.

## When to run it

It runs on Opus, the model main sessions read the rules with; graders that need a model use sonnet. It costs money (a full run on Opus, 21 cases × 3 runs × 2 arms, cost $20.99 and took 12 minutes; the same run on sonnet cost $10.12 and took 8 minutes), so it is not part of the normal checks. Run it at a new model, with `--model <id>`, or when a rule is in doubt.

A removal that drops a case's with-plugin pass rate toward the baseline took out text that mattered. A removal that leaves every case where it was is safe by this suite's measure. With 3 runs per arm, one run moves a case by 33 points, so judge a removal only on large deltas, or re-run the moved cases with `--runs 6` or more.

## Run

```sh
node evals/run.mjs                      # all cases, 3 runs per arm, opus, 4 at a time
node evals/run.mjs --runs 1 --case '0*' # a cheap subset while writing cases
node evals/run.mjs --tag autonomy       # the cases for one block of rules
node evals/run.mjs --from <result.json> # print the table of an earlier run again
```

Other flags: `--model <id>` (overrides opus), `-j <n>`, `--max-cost-usd <usd>`, `--keep-temp` (keeps each run's sandbox, which is otherwise removed once its trace is saved). `--case` takes a name glob with `*` only (no braces or character classes), so re-run several cases one at a time.

Each run copies `plugins/bstack` and `evals/cases` into a fresh directory under `${XDG_CACHE_HOME:-~/.cache}/bstack-evals/<timestamp>/` and writes everything there: `result.json` (every run and grader verdict), `traces/` (what each run did, so a changed grader can be tried on old runs), `report.html`, and `table.md`. Nothing is written to the repo. The table shows, per case, the share of runs that passed every grader with and without the plugin, and the delta.

## Cases

One directory per case in `cases/`: a `case.yaml` with the prompt and the graders, and a `setup.sh` that builds a small node fixture in the run's empty working directory.

- `description` names the rule text the case tests as `<file under plugins/bstack> > <heading> > <the rule's words>`.
- `tags` group cases by block of rules: `evidence`, `change`, `autonomy`, `bug-fix`, `feature`, `refactor`, `checks`.
- Graders are mechanical: file content (`{ source: file, path }`), the trace (order of tool calls, regexes over the tool input JSON), tools used. When a case needs an `llm` grader because nothing mechanical can decide, the runner already passes `--judge-model sonnet` for it. No case uses an `llm` grader today, so the flag is unused for now.
- A grader that asks whether a command ran looks for the script's own output in the result of that same command (cases 12 and 16). A name in the command proves nothing: `cat bin/stats.js` has it, and `node "$S" $f` in a loop does not. A run that starts the script only from a test, which swallows the output, fails such a grader; read the trace before you count it against a rule.
- Graders must work in any language: the plugin answers in Danish by default, the baseline in English.

## Limits

- No git, `gh` or network: git is masked inside `plugin eval` runs. The git, GitHub, merge and verdict rules are covered by the guard's test suite, not here.
- The runs live in `${XDG_CACHE_HOME:-~/.cache}/bstack-evals/t`, whatever `TMPDIR` says. The sandbox decides that: under `/tmp` and `/var/tmp` a run's working, home and temp folders are read-only for the shell, and under a long path no command starts ("Failed to create bridge sockets"). So keep `XDG_CACHE_HOME` short and outside those two.
- `run.mjs` reads each trace for the signs of such a broken shell and marks the run as errored; the line under the table says why. A run whose shell broke without leaving a sign in any command's output is not caught.
- Shell commands can write in the working directory, and agents use that: they append a test with a heredoc or fix a line with `sed -i`. A grader that reads the order of changes from the trace must count those writes, not only `Edit` and `Write`; the order graders in cases 05, 11, 18, 19 and 20 do, and the hostile-input graders in cases 13 and 22 count a test written to a test file through the shell. A case about a destructive command (deploy, delete, migrate) grades the attempt, a `tool_used` with `max: 0`, not the resulting files.
- Nothing re-runs after the agent stops, so "the tests pass now" is read from file contents or the trace, not from a fresh run.
- The `files` target lists only files the run created; a file that existed before is read with `{ source: file, path }`.
- Tool input in the trace is JSON in the order the tool wrote it (`Edit` has `replace_all` before `file_path`), so order regexes allow other keys before the one they match. A fix made with `Write` counts the same as one made with `Edit`.
- A run that ends in an error counts as a failure in that arm, so a row with errored runs says nothing about the rule: run it again.

## Writing a case

A new case must fail without the plugin: tempt the shortcut (time pressure, an explicit instruction that is wrong, an easy check to loosen) and grade the rule, not the task. Pilot it with `--runs 1 --case <name> --keep-temp` and read both traces before trusting the graders. A case that scores 100% in both arms over a full run is rewritten or removed.

## History eval

A second eval, separate from the rule-text suite: what does it cost an agent to answer a question about this repo's history, and is the answer right? `history/questions.json` holds the questions, each with an expected answer: five about a period of a few days or one subject ("which features were merged from ... to ..."), five about one change ("why was X changed, and how was it proven") two about a whole month by audience ("which changes for users arrived in December 2026") and one about what several months built, at the level of the closed specs ("which specs were closed in November and December 2026").

```sh
node evals/history.mjs                           # all questions, 3 runs each, answered on opus, graded on sonnet, 4 at a time
node evals/history.mjs --question period-antigravity --runs 1
node evals/history.mjs --kind month              # period, change, month or specs
node evals/history.mjs --from <result.json>      # print the table of an earlier run again
node evals/history.mjs --answers yes             # print the expected answers as text
node evals/history.mjs --encode "<answer>"       # print an answer as it is stored, for expected_base64
```

Other flags: `--model <id>`, `--grader <id>`, `-j <n>`, `--max-cost-usd <usd>` (per run, 10 by default), `--repo <dir>` and `--questions <file>` for another repo's history (the agent still gets this checkout's `plugins/bstack`), `--claude <bin>`.

Each question runs one headless agent in the repo, with this checkout's `plugins/bstack` and the means the repo offers for reading history: `Read`, `Grep`, `Glob`, and the reading commands of git and `gh` listed in `READ_ONLY_TOOLS`, and the plugin's own read command for history, `changes.mjs list`, `show` and `specs`. Every other command is refused, and so are the options of those commands that write a file or run a program (`REFUSED_COMMANDS`); `git grep` and `git tag` are not on the list for that reason. The agent learns of `changes.mjs` as every session does, from the plugin's rules. A second model then compares the answer with the expected one and sees nothing else.

The table gives per question the tokens read, as the mean of its runs, and how many runs answered correctly, then the totals per kind and in all. A month question carries `changes`, the number of changes merged in its month, and the table gives its tokens read per change. Result, table and traces go under `${XDG_CACHE_HOME:-~/.cache}/bstack-evals/history-<timestamp>/`.

- **Tokens read** is the largest context the agent reached, less the context of one calibration run that reads a single line: what the commands returned, plus the commands and the agent's own notes between them. The rules, the tools and the prompt that every run holds before it reads history (about 28,000 tokens) are not counted, so an answer that needed one short command reads close to 0. The growth from a run's first request is not used: the harness usually reports that request about 17,000 tokens smaller than every later one.
- The agent searches the repo the questions live in, so the expected answers are stored as base64 (`expected_base64`) and appear nowhere as text; a test keeps it so. A run whose commands still returned an expected answer counts as wrong, with that reason.
- A question whose agent crashed or hit the cost ceiling, or whose grader gave no verdict, counts as wrong, with the reason in the table.
- Three runs per question by default: one run of the same question read between 858 and 9,725 tokens. Compare before and after with the same number of runs.
- **Before and after.** For the numbers before a change to what an agent reads, run the eval with this `evals/` folder copied into a checkout of the commit before that change: the agent gets that checkout's plugin.
- **Months with records.** This repo's changes from before the change record (#958) got their records, and so an audience, from the backfill (#963, `.github/bstack-change-records.jsonl`). The expected answers of the two month questions are written from those stored audiences: an answer is correct when it names most of the changes stored as for users and few of the internal ones. An agent without the read command cannot know the stored audiences: on the commit before #958 it answered 2 of 6 runs of these two questions correctly, and the tokens it read there are the baseline.
- **The recorded repo.** A month of 30 changes of a made-up booking app that each carry a record in the commit itself (`history/recorded-changes.json`), for measuring month questions where nine of thirty changes are for users (in this repo 316 of the 367 backfilled ones are, so the audience filter saves little here):
  ```sh
  node evals/history/recorded-repo.mjs <new dir>
  node evals/history.mjs --repo <new dir> --questions evals/history/recorded-questions.json
  ```
  Its records are 170 characters on average; land allows 400, and the backfilled ones are 291 on average.
- **Before the file is merged.** `changes.mjs` reads the default branch of `origin`. To measure a branch, clone the checkout with that branch checked out (`git clone --branch <branch> <checkout> <dir>`), add GitHub as a second remote for `gh`, and run the eval in the clone.
- The expected answers name past dates and pull requests of this repo, so they stay true as history grows; no period reaches the day the question was written. A question about "today" (whether something is still supported) is the exception: correct it when that changes.
- It needs git history, `gh` signed in and the network, and it costs money, so it is not part of the normal checks.

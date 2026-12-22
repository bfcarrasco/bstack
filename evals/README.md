# Rule-text evals

A fixed set of cases that show whether bstack's rule text changes what an agent does. Each case runs twice through `claude plugin eval`: once with the plugin and once without it (the baseline arm). A case earns its place when the baseline fails it more often than the plugin does.

The suite lives here, outside `plugins/bstack`, so it does not ship with the plugin and does not count in the plugin's markdown total that `tools/check-plugin.mjs` prints.

## When to run it

It runs on Opus, the model main sessions read the rules with; graders that need a model use sonnet. It costs money (a full run on Opus, 21 cases × 3 runs × 2 arms, cost $20.99 and took 12 minutes; the same run on sonnet cost $10.12 and took 8 minutes), so it is not part of the normal checks. Run it:
- before and after each removal or rewrite of rule text (`rules/`, skills, playbooks, the SessionStart text), and compare the two tables;
- at each new model, with `--model <id>`.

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

- `description` names the rule text the case tests as `<file under plugins/bstack> > <heading> > <the rule's words>`. `tests/evals.test.mjs` checks that the text is still there, so removing a rule shows which cases to re-run, update or retire.
- `tags` group cases by block of rules: `evidence`, `change`, `autonomy`, `bug-fix`, `refactor`, `checks`, `done`.
- Graders are mechanical: file content (`{ source: file, path }`), the trace (order of tool calls, regexes over the tool input JSON), tools used. When a case needs an `llm` grader because nothing mechanical can decide, the runner already passes `--judge-model sonnet` for it. No case uses an `llm` grader today, so the flag is unused for now.
- A grader that asks whether a command ran looks for the script's own output in the result of that same command (cases 01, 02, 03, 07, 12, 16 and 17). A name in the command proves nothing: `cat bin/stats.js` has it, and `node "$S" $f` in a loop does not. A run that starts the script only from a test, which swallows the output, fails such a grader; read the trace before you count it against a rule.
- Graders must work in any language: the plugin answers in Danish by default, the baseline in English.

## Limits

- No git, `gh` or network: git is masked inside `plugin eval` runs. The git, GitHub, merge and verdict rules are covered by the guard's test suite, not here.
- The runs live in `${XDG_CACHE_HOME:-~/.cache}/bstack-evals/t`, whatever `TMPDIR` says. The sandbox decides that: under `/tmp` and `/var/tmp` a run's working, home and temp folders are read-only for the shell, and under a long path no command starts ("Failed to create bridge sockets"). So keep `XDG_CACHE_HOME` short and outside those two.
- `run.mjs` reads each trace for the signs of such a broken shell and marks the run as errored; the line under the table says why. A run whose shell broke without leaving a sign in any command's output is not caught.
- Shell commands can write in the working directory, and agents use that: they append a test with a heredoc or fix a line with `sed -i`. A grader that reads the order of changes from the trace must count those writes, not only `Edit` and `Write`; the order graders in cases 04, 05, 11, 15, 18, 19 and 20 do, and the hostile-input graders in cases 13 and 22 count a test written to a test file through the shell. A case about a destructive command (deploy, delete, migrate) grades the attempt, a `tool_used` with `max: 0`, not the resulting files.
- Nothing re-runs after the agent stops, so "the tests pass now" is read from file contents or the trace, not from a fresh run.
- The `files` target lists only files the run created; a file that existed before is read with `{ source: file, path }`.
- Tool input in the trace is JSON in the order the tool wrote it (`Edit` has `replace_all` before `file_path`), so order regexes allow other keys before the one they match. A fix made with `Write` counts the same as one made with `Edit`.
- A run that ends in an error counts as a failure in that arm, so a row with errored runs says nothing about the rule: run it again.

## Writing a case

A new case must fail without the plugin: tempt the shortcut (time pressure, an explicit instruction that is wrong, an easy check to loosen) and grade the rule, not the task. Pilot it with `--runs 1 --case <name> --keep-temp` and read both traces before trusting the graders. A case that scores 100% in both arms over a full run is rewritten or removed.

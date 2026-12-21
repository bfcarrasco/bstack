# 2. A merge train proves the tree after its last member

Accepted 2026-12-17 (#592, #600). Superseded 2026-12-21 by [#757](https://github.com/bfcarrasco/bstack/issues/757): no work repo used the train, so it was deleted (#760). Every PR merges alone, with the tip of its base, through the merge lock.

**Context.** The merge gate refuses a head without the tip of its base branch, because its checks did not see what is on the base now (#349). With N ready PRs that costs N merge-ins and N check runs, one after the other. A merge train squashes the ready PRs onto the base tip in one candidate and checks that once (#599).

**Decision.** The gate lets a head without the base tip merge when a train took exactly this head and the base is exactly as the train expects it before this member. The record names, per member, the tree of the base before it merges and after it. The gate reads the tree of the base tip from GitHub and compares. The head's own green checks and verdict are needed as always. Anything that cannot be read or does not fit is a refusal, and the head then needs a fresh base.

**What it proves.** The tree after the last member is the tree that passed the train's check: the repo's fast tier, or its full list without one. A commit's tree is its content, so an equal tree needs no second check.

**What it does not prove.**
- Each tree in between. The base stands at those for seconds, while the train merges. When a later member does not merge, the base stays at one that was not checked as a whole: each member passed its own checks, and the trees before it are squashes GitHub would have made.
- The full list on the combined tree, in a repo with a fast tier. A head with the base merged in gets only that tier too.
- That the base does not move between the gate's answer and the merge. So the train reads the base back after each merge. Another tree than the recorded one stops it, frees the claim and runs the full list on the base; a failure becomes a `broken-base` issue.

**The claim is a ref on GitHub.** One train per base branch may run, on all machines. The merge lock is a file on one machine, so it cannot say that. A push that creates a ref succeeds for one creator only, needs no service of ours, and is visible to every lane. It can be left behind by a killed run, so it can be taken over after its limit.

**Who can make a record count.** The status that links it must be posted by the account `gh` is logged in as, as in [ADR 1](0001-markers-count-only-from-the-posting-account.md), and the record must be the newest one on its ref. The guard refuses agents that write a status by hand. An agent on the same account outside the guard could forge one: mistake-proof, not forgery-proof (#391).

**A self-judged PR.** The gate compares the verdict's session with the session that asks to merge, and in a train that is the lane that runs it. So land does not hand over a PR that was judged from its own session.

**To reverse.** Drop `trainCovers` in `lib/merge-gate.mjs`: every head then needs the base tip again, and land's trains stop at their second member.

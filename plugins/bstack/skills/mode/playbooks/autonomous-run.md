# Autonomous run

For "keep going until X", background sessions and runs nobody watches. In T3 Code, where the delegate tools are loaded, a goal runs through the `bstack:orchestrator` skill instead.

**Goal:** a stop condition written as a checkable predicate, not a duration, and stated in the first reply: "every finding in the audit list has a merged PR or a stated reason", "every ticket under the spec is closed, or handed to the user as `ready-for-human`". **Done when** it holds on main.

- One change and one check per round, measured before and after.
- On a plateau, change approach (a different hypothesis, a smaller step, a fresh subagent). Never relax the predicate to reach it.
- A queue of tickets: one at a time through [ticket](ticket.md), each in a fresh context; a session that merged a ticket does not build the next. Tickets that need the user (`ready-for-human`, `plan:grill`, `plan:prototype`) are collected for them, not done.
- The stop list in the session rules still applies: collect those questions for the user and keep working on everything else.
- No log file: when quota runs out or the session is stopped, stop as [ticket](ticket.md) says, so a new session can pick up from GitHub alone.

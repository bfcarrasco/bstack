# Feature

**Goal:** the behaviour the user asked for works on the running app, and nothing that reads the subsystem (other apps, n8n, files, exports) sees a change it did not ask for.

**Done when:**
- the data shape (model, table or enum, its states, one owner per piece of state) is written before the logic that uses it; where two shapes fit, the PR says in one line why this one (one owner per state, smaller diff);
- tests at the boundary the user will rely on (HTTP route, CLI, page), including one hostile input (empty, too large, wrong type, someone else's id), fail without the feature and pass with it;
- the running app, per `bstack:verify` on fixture data, shows the behaviour and its side effects (rows written, files created, calls made to mocks); for UI, its browser check is clean on each changed page.

UI code (HTML, CSS, templates, client JS): load the `bstack:frontend` skill before writing it.

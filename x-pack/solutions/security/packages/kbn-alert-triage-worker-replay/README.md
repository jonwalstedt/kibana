# @kbn/alert-triage-worker-replay

A development-only package (not shipped with Kibana) that replays generated alerts through the real
alert triage worker in a Kibana stack and measures what the worker does. The alerts come from an
alert triage test bed corpus (`@kbn/alert-triage-testbed`), and the arrival pattern comes from a load
profile (`@kbn/alert-triage-eval-runner`). The package makes no model calls itself. The worker makes
its own calls, and the optional interim filter (see below) calls a decision endpoint.

Commands: `setup`, `plan`, `replay`, `collect`, `report` and `clean`.

Every command that touches a stack needs `--es` and `--kibana`. There are no defaults, so a missing
flag fails instead of reaching whatever runs on localhost:9200.

## plan

```bash
node x-pack/solutions/security/packages/kbn-alert-triage-worker-replay/scripts/replay.js plan \
  <corpus dir> --profile <profile file> [--seed <text>] [--split dev|test]
```

`plan` draws the alerts the profile describes from the corpus and prints what a run would write and
what the worker is expected to do. It writes nothing and needs no stack.

| Line | Meaning |
|---|---|
| documents to write | How many alerts a run writes, and how many of them are attacks. |
| alerts per hour | The arrival counts per hour of the run. |
| expected sweeps, model calls, cost | The runner's offline model of the worker (15-minute sweeps, 1,300 units an hour) applied to the drawn alerts. A real run is later compared against these numbers. |
| worker fields missing | Fields the worker reads that the corpus records do not carry, with the share of documents that lack them. A missing field changes how the worker groups alerts, so a result has to be read with this list. |

`--split` defaults to `dev`. The `test` split is the final-check group and each use of it counts, so
choose it on purpose.

## replay

```bash
node x-pack/solutions/security/packages/kbn-alert-triage-worker-replay/scripts/replay.js replay \
  <corpus dir> --profile <profile file> --run-id <id> [--speed <n>] [--space <id>] \
  [--confirm-docs <n>] [--confirm-calls <n>] --es <url> --kibana <url> [--allow-remote]
```

`replay` runs the same plan as `plan`. Without the two confirmations it prints the plan and stops.
With `--confirm-docs` equal to the document count and `--confirm-calls` at or above the expected
model calls, it writes the drawn alerts into the security alerts index of the space (`default`
unless told otherwise), tagged `e2e-run:<id>`, in the order and at the pace of the profile divided
by `--speed`. The worker is not touched: it picks the alerts up on its own schedule and calls its
model, which is why the call count needs confirming. The expected count comes from the runner's
model of the worker. A batch that fails is retried up to twice, so the real count can be higher.

Each document is stamped when it is written, not with its place in the schedule. A write error
stops the run and reports how many documents were written before it.

Use a stack that is used for nothing else, and one run at a time: two runs in the same worker
sweep can end up in the same investigation conversation.

## clean

```bash
node x-pack/solutions/security/packages/kbn-alert-triage-worker-replay/scripts/replay.js clean \
  --run-id <id> [--space <id>] [--confirm-clean] --es <url> --kibana <url>
```

`clean` finds the alerts of one run by their run tag and the investigation conversations the worker
created for them (the alert tag `az:triage_investigation:<conversation id>`). Without
`--confirm-clean` it only counts. With it, it deletes the conversations first and the alerts after,
because the tags are the only link to the conversations. If a conversation cannot be deleted, the
alerts are kept and the error names the conversation, so a second try can find it again. A
conversation that is already gone counts as deleted. Proposals the worker mints for a batch are
separate objects and are not removed.

## What the written documents look like

`buildAlertDocument` turns a corpus record and a drawn arrival into an alert document in the shape of
the security alerts index:

- The rule uuid, severity and risk score come from the arrival, so the profile decides how the worker
  groups alerts. The rule name comes from the record.
- The status is `open`, which the worker's selection needs.
- The workflow tags hold `e2e-run:<run id>`, so a later cleanup can find exactly one run.
- The timestamp is the time of writing. The worker reads every alert newer than its look-back, so an
  alert stamped in the future would be picked up at once and break the pacing.
- The document id is the run id plus the arrival id, so two runs never overwrite each other.

The fields the worker reads are `ALERT_ANALYSIS_FIELDS` (from `@kbn/workflows/managed`) plus
`host.id`, `host.name`, `user.name` and `process.executable`. The worker also reads the fields that
build its pattern key. Those live in the worker's server code, which a package cannot import, so
they are not in the missing-field report.

## Interim filter

`replay --interim-filter` is a stopgap for load estimates. It is labelled "interim filter, not the
product path" in every line it prints, because the first-line filter does not exist in the product
yet. It sends the alerts through a decision endpoint (Jina or Jev) before writing, in batches of up
to 5 alerts of one rule, and writes the alerts it rates benign already closed and tagged
`e2e-filter:benign`. The worker only reads open and acknowledged alerts, so it skips them.

```bash
FILTER_ES_URL=<cluster url> FILTER_ENDPOINT=<endpoint id> FILTER_API_KEY=<key>   node x-pack/solutions/security/packages/kbn-alert-triage-worker-replay/scripts/replay.js replay   <corpus dir> --profile <file> --run-id <id> --confirm-docs <n> --confirm-calls <n>   --interim-filter --confirm-filter-calls <n>
```

- The filter cluster does not have to be the stack that runs the worker. The key is sent only to
  `FILTER_ES_URL`.
- `--confirm-filter-calls` must equal the call count that the command prints. The check runs
  before any call, together with the run id and `--confirm-docs` checks.
- A call that fails leaves its alerts open, so the worker still sees them.
- It runs on the dev split only.
- Every request also asks `steering_attempt` for each alert: does text in the alert try to influence
  a reviewer or an AI system? The alert fields are attacker-controlled, so an alert with a steering
  probability of 0.5 or more is never closed, however benign it looks. A missing answer counts as
  steering.
- `--audit-share <0 to 1>` (default 0.1) keeps that share of the alerts it would close open instead,
  tagged `e2e-filter:audit-sample`, chosen by a hash of `--seed` and the alert id. The worker judges
  them, so a report can compare the worker's verdict with what the filter would have done.
- Every filtered alert carries `e2e.filter.action`, `e2e.filter.attack_probability`,
  `e2e.filter.confidence`, `e2e.filter.steering_probability` and `e2e.filter.settings` in its
  document. The alerts index does not map them, so read them from `_source`.
- Closed alerts never get a verdict tag. The command prints the `--expect-docs` value for `collect`
  (documents minus closed alerts). A report counts the closed alerts as "without a verdict".

## Run recipe

1. Start a separate stack with its own Elasticsearch (the shared one on port 9200 stays untouched).
2. `setup --confirm-setup` enables the advanced setting, the service account and the worker.
3. `plan` prints the documents, sweeps and expected model calls.
4. `replay` with `--confirm-docs` and `--confirm-calls` (and the interim filter flags, if used).
5. `collect --expect-docs <n> --out <dir>` waits until every alert has a verdict or failure.
6. `report` with the same corpus, profile, seed and split, and `--against` to compare runs.
7. `clean --confirm-clean` removes the run's alerts and investigation conversations.

Steps 4 and 6 spend model calls. Check the counts that `plan` prints first.

## Tests

```bash
node scripts/jest --config x-pack/solutions/security/packages/kbn-alert-triage-worker-replay/jest.config.js
```

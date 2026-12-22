# @kbn/alert-triage-worker-replay

A development-only package (not shipped with Kibana) that replays generated alerts through the real
alert triage worker in a Kibana stack and measures what the worker does. The alerts come from an
alert triage test bed corpus (`@kbn/alert-triage-testbed`), and the arrival pattern comes from a load
profile (`@kbn/alert-triage-eval-runner`). The package makes no model calls itself.

Commands so far: `plan` and `setup`. Later parts add the commands that write the alerts, collect
the results and clean up.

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

## setup

```bash
node x-pack/solutions/security/packages/kbn-alert-triage-worker-replay/scripts/replay.js setup \
  --es <url> --kibana <url> [--allow-remote] [--confirm-setup]
```

A fresh stack cannot run the worker until three things are in place, and the errors it gives before
that (a 404 for the setting, a 400 for the missing account) do not say so. `setup` does what the
AlertZero onboarding page does:

1. Switches on the advanced setting `securitySolution:enableAlertZero`. Until it is on, every
   AlertZero route answers 404.
2. Creates the service account `alertzero_alert_triage` with the built-in role of the same name. An
   account that already exists is used, and a worker that is already bound to an account keeps it.
3. Enables the alert triage worker with that account, sending the settings revision the route
   requires.

Without `--confirm-setup` the command only reads the stack and prints what it would change. With it,
the command applies the steps, reads the state back, and fails if anything did not hold. Running it
again changes nothing. It stops before any change when the built-in role is missing, which means
that Elasticsearch has no AlertZero worker roles. The role name here is the stateful one; Serverless
uses a role with a leading underscore and is not handled.

The stack must be a separate one used for nothing else: enabling the worker starts its 15-minute
sweeps, and a second Kibana on a shared Elasticsearch touches that Elasticsearch's saved objects.
A non-local address needs `--allow-remote`.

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

## Tests

```bash
node scripts/jest --config x-pack/solutions/security/packages/kbn-alert-triage-worker-replay/jest.config.js
```

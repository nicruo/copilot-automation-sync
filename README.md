# CAaC: Copilot Automation as Code

CAaC (`caac`) synchronizes **shared GitHub Copilot cloud automations** from reviewed YAML. It does not execute automations, synchronize groups or personal automations, or implement GitHub Agentic Workflows. The REST API is in public preview and can change; CAaC targets [agent automations API version 2026-03-10](https://docs.github.com/en/rest/agent-automations/agent-automations). Repository policy must allow automations. GitHub App installation tokens must belong to the repository owner.

## Manifest

Place one `.yml` or `.yaml` file per automation directly in `.github/copilot-automations`. See [examples/triage.yml](examples/triage.yml). `apiVersion`, stable lowercase kebab-case `key`, and every `spec` field are required. Prompts are inline Markdown; YAML block scalars preserve multiline content. `enabled` must be explicit, including on creation. Tool names are API identifiers; offline validation checks shape, not whether the repository permits those tools.

The initial supported trigger subset is exactly `issue_opened` with a nonempty `query`. Names, prompt, enabled, tools, actor permission, and the trigger are managed. Every manifest must explicitly set `require_actor_write_permission: true`, `write_scope: trigger`, and `allow_copilot_triggers: false`. CAaC sends these on create and update, verifies them after writes, and treats weaker live values as drift. Actor permission applies to event-triggered runs; platform policy can impose additional restrictions.

The API documents omitted `allow_copilot_triggers` as defaulting to false, so CAaC normalizes its absence in a live response to false. An omitted `write_scope` inherits the automation's effective scope, which cannot be determined from the omitted field alone; CAaC requires it to be returned explicitly. CAaC also requires the live actor permission field, since its creation default depends on policy and can be false. Missing required managed fields fail closed. The canonical GET response uses the create response schema, where `tools` is defined but optional; the example omits it. CAaC requires `tools` to verify drift and stops if it is absent. Thus availability depends on preview response behavior.

Unsupported manifest fields are errors; live additional triggers are rejected. Other remote settings, such as model and continuous history, are **not managed or checked for drift**; review them independently. An empty tools list is not supported. Do not put credentials in manifests or prompts.

## Setup and CLI

Use Node.js 20+ and run `npm ci --ignore-scripts`, then `node bin/caac.js` (or install the package locally for the `caac` executable). Initialize a dedicated branch `caac-state` in the **target repository** containing `.caac/state.json` with exactly:

```json
{"version":1,"bindings":{}}
```

Protect that branch from ordinary edits and grant the App access. The state contains remote IDs and full last-applied prompts, so restrict repository access accordingly; it must not contain secrets. CAaC never initializes or resets it automatically.

Set `GH_TOKEN` to a short-lived GitHub App installation token and `GITHUB_REPOSITORY` to `OWNER/REPO`, or pass `--repository OWNER/REPO`. Reads (`plan`, `drift`, `import`) need repository **Agent tasks: read** and **Contents: read**; `apply` and `import` write state and need **Contents: write**, and `apply` additionally needs **Agent tasks: write**. `validate` is entirely offline and needs no token. Optional `--dir PATH` and `--state-branch BRANCH` override defaults.

```sh
caac validate
caac plan
caac drift
caac apply
caac import --key issue-triage --id REMOTE_AUTOMATION_ID
```

`plan` reads only and reports create/update/unchanged/conflict/orphan and changed managed field names without printing values or prompts. For conflicts, live drift and desired edits are listed separately. `drift` is read-only and exits nonzero on any difference from desired, including a manifest edit awaiting apply. A live difference from last-applied state is a conflict, not an update. `apply` refuses all writes when a conflict or orphan is present. Removed manifests never delete or disable anything; reconcile them manually. `import` explicitly binds an ID only if the existing shared remote's managed fields exactly match the manifest; it does not change the automation. An ID already bound elsewhere cannot be imported.

## State and recovery

Each state update uses the GitHub Contents API with the observed file blob SHA for stale-write protection. CAaC re-reads state and live resources before a write, records a pending operation before calling the automation API, and verifies the result before updating the baseline. Do not edit the state branch concurrently or use multiple writers outside this protocol. Serialize all apply/import jobs for a repository, and protect the branch from force pushes; the sample uses an Actions concurrency group. File SHA comparison cannot detect an ABA change (a file changed and later restored to identical bytes). The automation API does not document conditional updates or create idempotency, so a remote actor can still race the final read/write and a successful response can be lost. There is no cross-API transaction.

State from an earlier MVP without these three controls cannot establish a trusted baseline and is rejected. An authorized operator must inspect and reconcile each live automation and its manifest, then migrate the state explicitly using a SHA-guarded update. Alternatively, after recording the IDs and verifying no writes are in flight, remove the old bindings with a SHA-guarded state update and import each ID explicitly. Never infer that missing controls were restrictive.

**Never simply retry a pending operation.** An interrupted or uncertain write remains blocked. Inspect the resource and API audit trail manually. For a known ID, make its managed fields match the reviewed manifest and use `import` to resolve the pending binding. For a pending create without an ID, determine whether creation succeeded; if it did, obtain the ID explicitly and import it. Only after independently proving no resource was created may an authorized operator remove that pending binding from the state file, using a SHA-guarded update. A 404 may mean inaccessible, not absent. For a pending update, if the desired update did not happen, reconcile the resource and manifest explicitly before import. Import never discovers by display name.

## Consumer workflow and rollout

[examples/consumer-workflow.yml](examples/consumer-workflow.yml) is documentation, not an active workflow. Copy it into a consumer repository only after replacing all action refs with reviewed full commit SHAs, configuring two Apps and a protected `caac-trusted` environment with reviewers, and initializing the state branch. Install the read App with only Agent tasks and Contents read, and the write App with Agent tasks and Contents write; store their client IDs and private keys in the corresponding example variables and environment secrets. The token action does not currently declare an Agent tasks permission input, so separate installations enforce least privilege. Ensure this private Action is accessible to the consumer repository. The example runs credential-free validation for pull requests; privileged operations run only on a manual dispatch from `main`. Never run privileged steps on untrusted PR code. Pin CAaC and third-party actions to reviewed immutable SHAs; configure organization policies as appropriate. The composite action uses Node and runs `npm ci --ignore-scripts`; its CLI arguments are passed via environment variables.

Start with `enabled: false`, validate, review a read-only plan, then explicitly apply in the protected environment. Enabling an automation can cause future trigger events to run it; CAaC itself never runs it. To roll back a managed change, commit the prior manifest and apply after checking for drift. To stop future runs, explicitly set `enabled: false` and apply; removing a manifest does not stop or delete it. If live drift exists, inspect and reconcile it deliberately before adopting or applying. There is no automatic rollback of already executed runs.

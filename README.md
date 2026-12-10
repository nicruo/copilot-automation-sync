# CAaC: Copilot Automation as Code

<p align="center">
  <img src="assets/caac-logo.png" alt="CAaC terminal and hourglass logo" width="360">
</p>

<p align="center">
  <a href="assets/caac-logo.svg">SVG source</a>
</p>

Manage shared GitHub Copilot cloud automations from YAML. Review changes in Git, validate offline, then explicitly apply them. CAaC does not run automations.

## 1. Install the CLI

With Node.js 20+, npm, and Git installed, install CAaC from the public GitHub repository:

```sh
npm install --global --ignore-scripts git+https://github.com/nicruo/copilot-automation-sync.git
```

No GitHub sign-in or SSH key is needed to install. For reproducible installs, append `#<FULL_COMMIT_SHA>` to pin a reviewed commit. CAaC is not published to npm or the Marketplace. Alternatively, in a checkout of this repository, run `npm ci --ignore-scripts` and use `node bin/caac.js` instead of `caac`.

## 2. Add an automation

In the **consumer repository**, create `.github/copilot-automations/triage.yml`:

```yaml
apiVersion: caac.github.com/v1
key: issue-triage
spec:
  name: Issue triage
  enabled: false
  require_actor_write_permission: true
  prompt: |
    Review the new issue and suggest a concise triage summary.
  tools:
    - github/get_file_contents
    - github/issue_read
  triggers:
    issue_opened:
      query: "is:open"
      write_scope: trigger
      allow_copilot_triggers: false
```

```sh
caac validate
```

Use one file and a stable, unique `key` per automation. Start disabled; setting `enabled: true` allows future trigger events to run it. Do not put credentials in the prompt.

## 3. Set up state and access

CAaC stores bindings and last-applied settings in `.caac/state.json` on a dedicated `caac-state` branch of the **consumer repository**. Create it once; these commands use an authenticated [GitHub CLI](https://cli.github.com/) with repository Contents write access and assume the branch does not already exist:

```sh
REPO=OWNER/REPO
DEFAULT_BRANCH=$(gh api "repos/$REPO" --jq .default_branch)
BASE_SHA=$(gh api "repos/$REPO/commits/$DEFAULT_BRANCH" --jq .sha)
gh api --method POST "repos/$REPO/git/refs" -f ref=refs/heads/caac-state -f "sha=$BASE_SHA" &&
gh api --method PUT "repos/$REPO/contents/.caac/state.json" \
  -f message="Initialize CAaC state" -f branch=caac-state \
  -f content=eyJ2ZXJzaW9uIjoxLCJiaW5kaW5ncyI6e319
```

The encoded content is `{"version":1,"bindings":{}}`. If the branch or file already exists, **do not overwrite it**; inspect and reuse the existing state. Protect the branch from ordinary edits and force pushes. In a public consumer repository, both manifests and state history are public and include prompts. Keep confidential material out of both.

Install a GitHub App belonging to the repository owner. A read-only installation token needs **Agent tasks: read** and **Contents: read** for `plan` and `drift`. A write installation token needs **Agent tasks: write** and **Contents: write** for `apply`; `import` needs Agent tasks read and Contents write. The repository must allow automations. Use short-lived installation tokens and never commit or print them.

## 4. Review and apply

From the consumer repository, set `GITHUB_REPOSITORY` and provide an installation token as `GH_TOKEN`. For example, in Bash, paste the token at the silent prompt:

```sh
export GITHUB_REPOSITORY=OWNER/REPO
read -rs GH_TOKEN; export GH_TOKEN; echo
caac plan
caac drift
```

Use a **read-only** token above. `plan` shows changed field names, not values; `drift` exits nonzero when configuration differs. To apply reviewed changes, replace `GH_TOKEN` with a **write** installation token and run:

```sh
read -rs GH_TOKEN; export GH_TOKEN; echo
caac apply
```

For an existing shared automation, explicitly bind its ID after making its managed fields match the manifest:

```sh
caac import --key issue-triage --id REMOTE_AUTOMATION_ID
```

Import requires an installation token with Agent tasks read and Contents write. CAaC never adopts by name or deletes automations when a manifest is removed.

Use `--dir PATH`, `--repository OWNER/REPO`, or `--state-branch BRANCH` to override the defaults.

## Use GitHub Actions

The [starter workflow](examples/consumer-workflow.yml) validates pull requests without credentials and offers a manual apply from `main`. Copy it to `.github/workflows/` in the consumer repository, replace the action references with reviewed full commit SHAs, and:

1. Create a protected `caac-trusted` environment with required reviewers.
2. Configure `CAAC_APP_CLIENT_ID` as an environment variable and `CAAC_APP_PRIVATE_KEY` as an environment secret for an App with Agent tasks and Contents write permissions.
3. Initialize and protect `caac-state` as above. Change `main` in the workflow if your trusted default branch differs.

Run **Copilot automation configuration → Run workflow** on the trusted branch to apply. For a read-only plan or drift check, use the CLI above or call this action with `command: plan` or `command: drift` and a separate read-only App token in a trusted workflow. Never expose App credentials to untrusted pull request code.

## Scope and safety

The first version manages shared automations with an `issue_opened` trigger. It requires the restrictive actor and trigger controls shown above; unsupported manifest fields are rejected. The GitHub REST API is in public preview, and missing fields needed for safe verification cause CAaC to stop. The documented GET response schema includes optional `tools`; CAaC requires it, along with explicit actor permission and write scope.

Read [operations and recovery](docs/operations.md) before applying, including preview defaults, unmanaged settings, state concurrency, uncertain writes, and rollback.

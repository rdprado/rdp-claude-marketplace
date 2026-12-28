---
name: pipelines
description: "RDP publishing rules: each app's own deploy/deploy.sh, the server's fixed script, ci/verify.sh and server secrets. Use when touching deploy/ or ci/ scripts, publishing an app, or CI/CD YAML."
---
# Publishing

**We publish with our own scripts, never with GitHub Actions.** GitHub only keeps the code: don't add
or turn on a workflow that deploys. Publishing always needs the developer's yes.

## Publish

From Git Bash on the developer's PC, with Bitwarden open (it holds the SSH key and asks on screen):

```
deploy/deploy.sh             # an app with one environment
deploy/deploy.sh <hml|prd>   # an app with a test site and production
```

- Each app keeps this script in its own repository.
- It builds, tests and packages the **last commit** in WSL, then sends the package. Any failure stops it.
- Never ship the local-dev `appsettings.json`: the package carries the one of its environment.
- `.gitattributes` has `*.sh text eol=lf`: Windows line endings break the scripts.

## On the server

`/opt/deploy/deploy.sh` is one script for every app. Its source is `deploy/server/deploy.sh` in the
kr-identity repository; an administrator copies it to the server after a change.

- It stops the app, migrates the database, swaps the files, starts it and checks its health.
- If the new version does not answer, the old one comes back; the database stays updated.
- It makes no copy of the database.
- Secrets live in the service's `EnvironmentFile` on the server, never in the repository.

## One verify script: `ci/verify.sh`

In projects that have it (start from `${CLAUDE_PLUGIN_ROOT}/templates/ci/`):

```
ci/verify.sh                 # lint → build-sonar → integration, stops at the first failure
ci/verify.sh <gate>          # one gate: lint | build-sonar | integration
ci/verify.sh --skip-sonar    # only when the developer says so
```

- **lint**: off for .NET (`LINT_ENABLED=false`; the compiler and Sonar cover it). TypeScript: `eslint`
  + `tsc --noEmit`, only where the project already has ESLint.
- **build-sonar**: a failed quality gate doesn't stop the run, but the script exits non-zero at the
  end. Missing Sonar setup fails; it never skips on its own. Reading the result: the `sonar` skill.
- **integration**: as `rdp-mode` → "Tests" says.

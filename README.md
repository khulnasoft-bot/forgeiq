# Repository Intelligence Foundation

**Release:** `v0.2.0`  
**Purpose:** a TypeScript-first repository intelligence and code-review platform, with a local-first GitHub ingestion foundation.

This release adds a changed-line code-review engine on top of the v0.1.1 repository intelligence foundation. It combines deterministic TypeScript AST/security checks with a provider-neutral AI review interface and strict evidence validation. It still does not execute repository code.

## What works in v0.2.0

### AI code-review engine (v0.2.0)

- Reviews changed TypeScript/JavaScript lines using the shared repository index and Git diff contracts.
- Detects dynamic `eval`/`Function` execution, risky imported shell commands, interpolated SQL, possible hard-coded credentials, empty catch blocks, `@ts-ignore`, unsafe `as any`, and leftover `debugger` statements.
- Emits structured findings with stable fingerprints, severity, category, confidence, exact evidence and remediation guidance.
- Filters deterministic findings to changed lines to reduce unrelated repository noise.
- Provides a provider-neutral AI review interface with changed-file source, related test/dependency/importer context and explicit prompt-injection boundaries.
- Validates model output locally: file must be in the current diff, line must be changed, evidence must exist verbatim at the cited line range, severity/category must be allowed, and duplicates are discarded.
- Degrades safely when an AI provider fails; deterministic results are preserved with a warning.
- Produces JSON and Markdown review reports.

The default CLI runs deterministic rules only. No LLM provider, model API key or remote model call is configured by default. Integrations can implement `ReviewModelProvider` and pass it to `reviewRepository`. See [docs/REVIEW-ENGINE.md](docs/REVIEW-ENGINE.md).

### Repository and monorepo intelligence

- Scans TypeScript/JavaScript source files without running package scripts or build tools.
- Parses imports, re-exports, top-level symbols and source locations using the TypeScript Compiler API.
- Resolves relative imports, TypeScript `paths` aliases, and workspace package imports.
- Understands common `package.json#exports` forms, including conditional exports and subpath wildcards.
- Reads pnpm workspace patterns and npm/Yarn `workspaces` patterns.
- Builds workspace package dependency edges from dependencies, devDependencies and peerDependencies.
- Associates source files with their owning workspace package.
- Discovers root and nested `tsconfig*.json` files, including configurations that extend other configs.

### Persistent and incremental indexing

- Persists AST metadata snapshots under the user's OS cache directory, not inside the scanned repository.
- Uses SHA-256 content hashes to reuse unchanged AST records and re-index changed files.
- Rebuilds import and workspace dependency graphs on every scan so config changes are reflected immediately.
- Removes deleted files from the next cache snapshot.
- Supports `--cache-dir <path>` and `--no-cache`.
- Cache snapshots store paths, hashes and AST metadata, not raw source contents.

The scanner still reads and hashes indexed source files on each run to reliably detect content changes; cache hits avoid repeating AST parsing. This is incremental parsing, not a filesystem watch daemon.

### GitHub integration

- Verifies GitHub webhook HMAC-SHA256 signatures using constant-time comparison.
- Normalizes `pull_request` webhook payloads into a provider event contract.
- Generates RS256 GitHub App JWTs and exchanges them for short-lived installation tokens.
- Fetches pull-request metadata and file patches through an injectable GitHub REST client.
- Handles pagination and reports when the configured file limit truncates the result.
- Provides `repo-intel github-pr` for local pull-request ingestion using a token supplied through an environment variable.

### Existing v0.1.0 workflows

- Reads local Git status/diffs and `base...head` comparisons.
- Extracts changed-line ranges, impacted consumers and related test candidates.
- Produces JSON and Markdown repository context reports.

## Requirements

- Node.js 22 or newer.
- pnpm 12.27.0 (pinned by the root `packageManager` field).
- Git available on `PATH` for local diff analysis.
- A GitHub token with repository read access for the `github-pr` command.

Install and verify:

```bash
corepack enable
corepack prepare pnpm@12.27.0 --activate
pnpm install
pnpm verify
```

Commit the generated `pnpm-lock.yaml` after the first install, then use `pnpm install --frozen-lockfile` in CI.

## First run

```bash
# Build a repository inventory and use the persistent cache.
pnpm scan -- --repo ./examples/sample-repo --format markdown

# Disable the cache for a clean scan.
pnpm scan -- --repo ./examples/sample-repo --no-cache

# Choose a custom cache directory.
pnpm scan -- --repo . --cache-dir ~/.cache/my-repo-index

# Analyze a branch/commit range.
pnpm analyze -- --repo . --base origin/main --head HEAD --format json --out ./repo-context.json

# Review changed lines (working tree vs HEAD).
pnpm review -- --repo . --format markdown

# Review a committed PR range and emit JSON findings.
pnpm review -- --repo . --base origin/main --head HEAD --format json --out ./review.json

# Show high-severity findings only.
pnpm review -- --repo . --min-severity high
```

## GitHub pull-request ingestion

Create a token with the minimum required repository read permissions and put it in the environment. Do not pass the token as a command-line argument or commit it to a file.

```bash
export GITHUB_TOKEN="<token-from-your-secret-manager>"
pnpm --filter @repo-intel/cli start -- github-pr \
  --owner <owner> \
  --repository <repository> \
  --pull <number> \
  --token-env GITHUB_TOKEN \
  --format json \
  --out ./pull-request-snapshot.json
```

The library API is exposed by `@repo-intel/github`:

- `verifyGitHubWebhookSignature(rawBody, signatureHeader, secret)`
- `parseGitHubPullRequestWebhook(eventName, payload, deliveryId)`
- `fetchGitHubPullRequest({ owner, repository, pullNumber, token })`

The webhook utilities validate and normalize events. The package also exports `createGitHubAppJwt` and `createGitHubInstallationToken` for short-lived RS256 App authentication and installation-token exchange. A deployment must still provide the HTTPS webhook receiver, secure private-key storage, durable queueing, delivery deduplication and retry handling. The adapter accepts the resulting token from the host instead of storing credentials itself.

## CLI options

| Option | Default | Description |
|---|---|---|
| `--repo <path>` | current directory | Local repository path for `scan` and `analyze` |
| `--base <ref>` | none | Base Git ref; requires `--head` |
| `--head <ref>` | none | Head Git ref; requires `--base` |
| `--format <format>` | `markdown` | `markdown` or `json` |
| `--out <path>` | stdout | Write report to a file |
| `--max-files <n>` | `10000` | Maximum source files to index |
| `--cache-dir <path>` | OS cache directory | Override the persistent cache directory |
| `--no-cache` | false | Disable cache reads and writes |
| `--owner <owner>` | none | GitHub owner for `github-pr` |
| `--repository <repo>` | none | GitHub repository for `github-pr` |
| `--pull <number>` | none | Pull request number |
| `--token-env <name>` | `GITHUB_TOKEN` | Environment variable containing the token |
| `--min-severity <level>` | `info` | Minimum review finding severity for the `review` command |

GitHub App setup, permissions and host request flow are described in [docs/GITHUB-APP.md](docs/GITHUB-APP.md).

## Workspace packages

- `@repo-intel/contracts` — shared versioned domain contracts.
- `@repo-intel/git` — read-only local Git integration.
- `@repo-intel/repository-intel` — scanner, AST indexer, module resolver, workspace graph, cache and context report.
- `@repo-intel/github` — webhook signature/payload utilities and GitHub REST pull-request adapter.
- `@repo-intel/reviewer` — changed-line rule engine, validated AI-provider interface and review report renderer.
- `@repo-intel/cli` — local CLI and GitHub PR ingestion command.

## Safety boundaries

- The scanner does not execute repository scripts, package lifecycle hooks, tests or build commands.
- Git commands run through `execFile` without a shell and are limited to fixed read-only commands.
- GitHub tokens are supplied at runtime and are never serialized into snapshots.
- Webhook signatures are verified against the raw request body before payload processing.
- Repository content and webhook payloads are untrusted input for future AI workflows.
- This release does not publish PR comments, push branches, approve or merge pull requests.

## v0.2.0 limitations and next exit criteria

1. Add a production LLM provider adapter with managed secrets, timeout/retry policy and token/cost budgets.
2. Expand multi-language static analysis and build a labeled finding-quality benchmark.
3. Add PR comment publishing with idempotency, inline diff-position mapping and review reconciliation.
4. Add CI status checks and configurable severity gates.
5. Validate on real repositories with human-reviewed precision/recall measurements.
6. Complete hosted GitHub webhook receiver, durable queue and deployment integration.

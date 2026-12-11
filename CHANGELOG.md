# Changelog

## 0.2.0 — AI Code Reviewer Engine

- Added `@repo-intel/reviewer` on top of the shared repository-intelligence contracts.
- Added changed-line AST checks for `eval`, `Function`, imported `child_process.exec`/`execSync` with dynamic commands, interpolated SQL, hard-coded credential-like assignments, empty catch blocks, `@ts-ignore`, `as any`, and `debugger`.
- Added normalized review findings with severity, confidence, category, evidence, recommendations and stable fingerprints.
- Added provider-neutral AI review input contracts, related test/dependency/importer context, and strict local validation of model findings.
- Added JSON/Markdown code-review reports and the `repo-intel review` CLI command.
- Added review engine, AI-output validation, provider-failure and CLI tests.
- Bumped workspace package versions and shared contract version to `0.2.0`; the existing repository-index schema remains `0.1.1`.

### Verification

- TypeScript project-reference build passed.
- All 30 automated tests passed after the final TypeScript project-reference build.
- Manual CLI integration test against a temporary Git repository emitted the expected `security/no-eval` and `correctness/unsafe-any-assertion` findings on changed lines.

### Limitations

- The default CLI runs deterministic rules only; no remote or local LLM provider is configured out of the box.
- Model findings can be supplied through `ReviewModelProvider` and are treated as untrusted until validated.
- Rules are an initial TypeScript/JavaScript baseline, not a replacement for full static analysis, tests, SAST or human review.
- PR comment publishing, CI status checks and live GitHub deployment are not included.


## 0.1.1 — Repository Intelligence Enhancement

### Added

- TypeScript `paths` alias resolution across inherited and nested tsconfig files.
- Workspace package discovery from pnpm and npm/Yarn workspace declarations.
- Package ownership for indexed files and workspace dependency graph generation.
- Conditional `package.json#exports` and subpath wildcard resolution, including `.d.ts` to source fallback.
- Persistent content-hash-backed AST cache with cache metrics, cache directory override and cache bypass.
- Bounded concurrent file indexing.
- GitHub webhook HMAC verification and pull-request event normalization.
- RS256 GitHub App JWT generation and installation-token exchange.
- GitHub REST pull-request metadata and paginated patch ingestion.
- `github-pr` CLI command with environment-only token input.

### Changed

- Shared contracts and package versions bumped to `0.1.1`.
- Repository context reports now include workspace, import-resolution and cache details.
- TypeScript dependency aligned to `^5.8.3` for the verified compiler baseline.

### Verification

- TypeScript project-reference build passed.
- 22 automated tests passed.
- Local CLI scan and persistent-cache smoke tests passed.

### Known limitations

- pnpm/Turborepo install and lockfile generation remain unverified because package-registry access was unavailable in the build environment.
- GitHub REST and App-token tests use mock transports; no live GitHub API request was made.
- Hosted GitHub App receiver, secure private-key storage, durable queues, webhook deduplication/retries and PR comments are deferred to v0.1.2.

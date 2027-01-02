# v0.1.1 Architecture

## Design goals

1. Local-first: index a checkout before requiring hosted infrastructure.
2. Read-only: do not execute repository scripts, lifecycle hooks, tests or build tools.
3. Monorepo-aware: resolve local imports using tsconfig aliases, workspace package manifests and package export maps.
4. Incremental: reuse unchanged AST metadata across runs and persist snapshots outside the target repository.
5. Provider boundary: normalize GitHub webhooks and pull requests into stable contracts without leaking GitHub-specific payloads into reviewer or agent modules.
6. Explicit uncertainty: resolved imports are static relationships, and related-test candidates are not proof of test coverage.

## Data flow

```text
Local Git checkout                         GitHub
      |                                      |
      +----> Git diff reader                 +----> Webhook HMAC verification
      |           |                          |            |
      |           v                          |            v
      |     Changed files                    |     Normalized PR event
      |                                      |            |
      +----> Safe source walker              +----> REST PR adapter
                  |                                       |
                  v                                       v
           SHA-256 file hash                       PR metadata + patches
                  |
          +-------+--------+
          |                |
       Cache hit         Cache miss
          |                |
   Reuse AST record     TypeScript AST parse
          |                |
          +-------+--------+
                  |
                  v
       tsconfig / paths resolution
                  |
       workspace package exports
                  |
         source dependency graph
                  |
         workspace package graph
                  |
          test candidate mapper
                  |
         repository context report
              /       \
           JSON       Markdown
```

## Module resolution order

For every import in an indexed source file:

1. Resolve relative specifiers against known source files, including NodeNext `.js` to `.ts` source substitutions.
2. Resolve TypeScript `paths` aliases from the nearest `tsconfig*.json` and its inherited compiler options.
3. Resolve workspace package specifiers using each workspace package's `exports` map, conditional `types`/`import` targets, subpath patterns and source entry-point fallbacks.
4. Leave external packages unresolved as external dependencies; they are not counted as failed local imports.

Package export resolution intentionally accepts only targets that map to indexed source files. Compiled `dist` paths are not treated as source files; a `dist` target may map to the package's corresponding `src` target when present.

## Workspace graph

Workspace manifests are discovered from npm/Yarn `workspaces` or `pnpm-workspace.yaml` patterns. The scanner reads each matching package manifest and extracts package names plus dependency, devDependency and peerDependency names. Edges are emitted only when a dependency name matches another discovered workspace package.

## Incremental index cache

- Default cache root: `$XDG_CACHE_HOME/forgeiq`, `%LOCALAPPDATA%/forgeiq/cache`, or `~/.cache/forgeiq`.
- Per-repository directory: SHA-256 hash of the canonical repository root.
- Cache schema: versioned JSON snapshot (`index-v0.1.1.json`).
- Cache key per source file: canonical repository-relative path and SHA-256 content hash.
- Cache value: AST-derived metadata (imports, exports, symbols, file language, line count, test heuristic and workspace package name).
- Resolution is recalculated every run from current tsconfig/package manifests, so changes to paths or exports do not require re-parsing source files.
- Deleted source entries are removed from the next snapshot.
- Writes use a temporary file followed by rename; file permissions are restricted to the current user on POSIX systems.

The scanner reads and hashes every indexed source file on each run to detect modifications accurately. It avoids re-parsing unchanged ASTs; it does not yet use filesystem watchers or metadata-only hash shortcuts.

## Pre-read path policy

`scanRepository` accepts an optional `shouldIncludePath(relativePath, kind)` callback that is evaluated inside the filesystem walker, before any file is `stat`ed, read, parsed, indexed or written to the AST cache. Paths are repository-relative with forward slashes; `kind` is `"file"` or `"directory"`.

- Returning `false` for a file excludes it before content access and before it consumes the `maxFiles` quota.
- Returning `false` for a directory prunes traversal before descending; the directory's contents are never visited.
- Entries are still sorted deterministically and symlinked directories are never followed, with or without a policy.
- When no callback is provided, traversal behavior is unchanged.
- When a policy runs, `index.cache` additionally reports `discoveredFiles`, `excludedFiles` and `excludedDirectories`. Excluded files never enter the AST cache; previously cached entries for now-excluded paths are dropped from the next snapshot and counted in `removedEntries`.

`@super/forgeiq-adapter` uses this hook to apply Super's `indexing.include`/`exclude` globs and sensitive-path rules (credentials, tokens, `.env*`, secret directories) before ForgeIQ reads source contents. The adapter retains its post-scan filter as defense in depth. Directory pruning is conservative: when `include` patterns are configured they may override exclusions for matching descendants, so directories are only pruned by secret-path rules and are otherwise traversed with per-file filtering.

## GitHub integration boundary

`@forgeiq/github` provides:

- HMAC-SHA256 webhook signature verification.
- Schema-checked normalization of `pull_request` events.
- RS256 GitHub App JWT generation and installation-token exchange.
- An injectable REST fetch adapter for PR metadata and paginated PR files.
- A snapshot contract containing owner/repository, PR metadata, immutable base/head SHAs and normalized file patches.

The adapter receives an access token from the caller. HTTP server deployment, secure private-key storage, durable job queueing, delivery deduplication, retry orchestration and PR comment publication are intentionally outside v0.1.1.

## Security boundaries

- No shell execution for Git operations.
- No code execution from scanned repositories.
- No credentials saved in index cache or PR snapshots.
- Webhook signature comparison uses `timingSafeEqual` after format and length checks.
- GitHub API base URLs must use HTTPS; owner/repository identifiers are validated before request construction.
- Future LLM consumers must treat files, comments, descriptions and webhook payloads as untrusted data.

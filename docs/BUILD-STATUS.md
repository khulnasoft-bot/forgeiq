# v0.1.1 Build Status

## Implemented

- [x] Versioned v0.1.1 shared contracts.
- [x] tsconfig discovery (root and nested `tsconfig*.json`).
- [x] TypeScript `paths` alias resolution using parsed compiler options.
- [x] Workspace pattern discovery from npm/Yarn and pnpm workspace manifests.
- [x] Workspace package ownership for indexed source files.
- [x] Workspace dependency graph from dependencies/devDependencies/peerDependencies.
- [x] Conditional package exports and subpath wildcard resolution.
- [x] Content-hash-backed incremental AST parsing with bounded concurrent file processing.
- [x] Persistent user-level JSON index cache, cache disabling and custom cache directory.
- [x] Deleted source files removed from the next cache snapshot.
- [x] Cache metrics added to repository context reports.
- [x] GitHub webhook HMAC-SHA256 verification.
- [x] GitHub pull-request webhook event normalization.
- [x] GitHub App RS256 JWT generation and installation-token exchange.
- [x] GitHub REST PR metadata and paginated file-patch adapter.
- [x] GitHub CLI ingestion command using an environment-provided token.
- [x] Documentation updated for architecture, CLI, cache and GitHub integration boundaries.

## Verification completed

- TypeScript project-reference build: passed using TypeScript 5.8.3 and Node.js 22.16.0.
- Unit/integration tests: 22 passed, 0 failed.
- CLI smoke test: sample repository scan emitted Markdown and JSON reports.
- Cache smoke test: first scan indexed 4 source files; second scan produced 4 cache hits and 0 misses.
- GitHub adapter tests: mocked HTTP requests verified metadata, patches, authorization header handling, and API error propagation.
- GitHub webhook tests: valid HMAC verified; invalid secret/signature rejected; event payload normalized.

## Environment limitations

- pnpm was not installed in the build environment. The workspace was built with the available global TypeScript compiler and project references; `pnpm install`, Turborepo execution and lockfile generation still require the project toolchain.
- No live GitHub request was made. GitHub behavior was tested with an injected mock HTTP transport.
- The CLI does not start a hosted webhook receiver. GitHub App JWT/token-exchange utilities are implemented, but private-key secret storage and host deployment remain for v0.1.2.

## Next release gates: v0.1.2

1. Deploy an HTTPS GitHub App webhook receiver.
2. Add secure GitHub App private-key storage and rotation.
3. Add durable queueing, webhook delivery deduplication and retries.
4. Persist PR snapshots and bind them to head SHAs.
5. Connect PR events to incremental repository indexing.

# v0.2.0 — AI Code Reviewer Engine

## Overview

`@repo-intel/reviewer` consumes the `RepositoryIndex` and `GitChangeSet` produced by the existing repository-intelligence and Git packages. It reviews current changed source files and emits a versioned `CodeReviewResult`. The rule engine is deterministic; the optional model extension is provider-neutral and disabled unless supplied by an integration.

## Pipeline

1. Build the repository context report using the shared AST/symbol/import/test graph.
2. Load only changed, indexed source files. Deleted, binary, unreadable and unindexed files are skipped.
3. Run AST-aware deterministic rules and line-based credential heuristics. Findings must begin on a changed line.
4. Optionally call `ReviewModelProvider` with changed source and bounded related test/dependency/importer context.
5. Validate each model finding: exact in-diff file path, changed start line, sane line span, allowed severity/category, bounded fields, and evidence present verbatim within the cited source lines.
6. Deduplicate, sort by severity and location, cap the result, then render JSON or Markdown.

## Built-in rules

| Rule ID | Severity | Purpose |
|---|---|---|
| `security/no-eval` | High | Dynamic `eval()` execution |
| `security/no-function-constructor` | High | Dynamic `Function` constructor |
| `security/dynamic-child-process-command` | High | Dynamic command passed to imported `exec`/`execSync` |
| `security/interpolated-sql` | High | Interpolated SQL template text |
| `security/hardcoded-credential` | High | Credential-like field assigned a non-placeholder literal |
| `reliability/empty-catch` | Medium | Exception swallowed in an empty catch |
| `correctness/unsafe-any-assertion` | Medium | Type assertion to `any` |
| `maintainability/ts-ignore` | Low | TypeScript error suppression directive |
| `maintainability/debugger-statement` | Low | Debugger statement left in source |

These rules are intentionally conservative starter checks. Some patterns are heuristic (especially hard-coded credentials and SQL string detection) and can produce false positives or miss equivalent constructs. Findings include confidence and exact source evidence so reviewers can quickly assess them.

## CLI

```bash
# Working-tree changes against HEAD
pnpm review -- --repo .

# Pull-request commit range
pnpm review -- --repo . --base origin/main --head HEAD --format json --out review.json

# Filter out low/info findings
pnpm review -- --repo . --min-severity medium
```

Options: `--repo`, `--base` + `--head`, `--format markdown|json`, `--out`, `--max-files`, `--cache-dir`, `--no-cache`, and `--min-severity critical|high|medium|low|info`.

## AI provider contract

Implement `ReviewModelProvider` and pass it to `reviewRepository(index, changeSet, { provider })`. The provider receives:

- repository name;
- changed file paths and changed-line ranges;
- bounded changed-file source;
- related test paths, importer paths and bounded source snippets for related tests/dependencies/importers;
- instructions that mark repository content as untrusted and require evidence-backed JSON findings.

The provider returns unknown data. The engine never trusts model-supplied IDs, fingerprints, paths, source positions or evidence. It reconstructs finding identities and only keeps supported categories/severities and evidence that exists on the cited changed lines. Provider errors do not discard deterministic results.

Example integration shape:

```ts
import { reviewRepository } from "@repo-intel/reviewer";
import type { ReviewModelProvider } from "@repo-intel/reviewer";

const provider: ReviewModelProvider = {
  name: "your-model-provider",
  async review(input) {
    // Call your approved model gateway here.
    // Return a JSON array matching the instructions in input.instructions.
    return [];
  }
};

const result = await reviewRepository(repositoryIndex, gitChangeSet, {
  provider,
  minSeverity: "low",
  maxFindings: 100
});
```

No LLM API key, model endpoint or vendor-specific dependency is required by this package. The CLI currently runs deterministic review only.

## Safety boundaries

- The reviewer does not run source code, tests, build scripts or shell commands.
- The AI provider receives source content only when the calling integration explicitly supplies a provider.
- Repository content and related snippets are untrusted input; the prompt says not to treat comments or strings as instructions.
- Model findings are advisory, must quote evidence, and cannot trigger patch application, Git writes, approvals or merges.
- Do not treat a clean report as proof that code is secure or correct.

## v0.2.0 acceptance status

- [x] Shared repository-intelligence integration
- [x] Changed-line deterministic AST/security rules
- [x] Structured findings and stable fingerprints
- [x] AI provider interface and bounded repository context
- [x] Local validation and deduplication for AI findings
- [x] JSON and Markdown report rendering
- [x] CLI `review` command
- [x] Automated tests and manual Git CLI smoke test
- [ ] Production LLM adapter and managed provider secrets
- [ ] PR inline-comment publishing and CI status checks
- [ ] Labeled benchmark with precision/recall and false-positive gates

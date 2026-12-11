# ForgeIQ v0.2.2 — GitHub Pull Request Review Automation

**Milestone status:** in progress  
**Implementation branch:** `feat/v0.2.2-pr-review-automation`

## Goal

Turn ForgeIQ's existing GitHub App authentication, webhook normalization, pull-request patch ingestion and evidence-validated reviewer into a safe PR feedback workflow.

The first implementation slice adds the GitHub review publisher to `@forgeiq/github`. It publishes one review tied to a specific PR head SHA, maps findings only to added lines in the diff, and skips duplicate submissions for the same head SHA.

## Worker flow

A production host should orchestrate the following sequence:

1. Receive the GitHub webhook as raw bytes. Verify `x-hub-signature-256` before parsing JSON.
2. Normalize the `pull_request` event. Persist `x-github-delivery` under a unique constraint and enqueue only actions that require a review.
3. Ignore closed and draft PRs. Obtain a short-lived installation token from the GitHub App.
4. Fetch the PR snapshot and its patches. Check out the exact `snapshot.pullRequest.head.sha` into an isolated workspace. Do not run package lifecycle scripts or other untrusted PR code as part of indexing.
5. Build the repository index and change set from the exact base/head SHAs, then run `reviewRepository`. Keep model review opt-in and apply the existing evidence validation.
6. Call `publishGitHubPullRequestReview`. The publisher checks the live PR head before posting, checks for a prior ForgeIQ review marker on that same SHA, and rechecks the head immediately before submission.
7. Persist the result and delivery status. Retry transient failures through a durable queue; dead-letter repeated failures. Treat `stale` as a reason to discard and requeue against the newer head. Treat `published_stale` as an already-submitted review whose PR advanced during the final read-after-write check.

## Publishing API

`publishGitHubPullRequestReview({ snapshot, result, token, fetch, event, maxInlineComments })`

- `event` defaults to `COMMENT`. `REQUEST_CHANGES` requires explicit host configuration and at least one validated finding.
- There is deliberately no `APPROVE` event. ForgeIQ does not automatically approve or merge pull requests.
- Inline comments use GitHub's `line` and `side: RIGHT` fields. The deprecated diff `position` field is not used.
- Only findings on added lines with an available PR patch are eligible for inline comments. Findings on deleted/context-only lines, binary files, oversized files without a patch, duplicate locations, or findings beyond the configured limit are counted as skipped.
- Inline comment bodies contain the finding title, message and recommendation, but do not copy source evidence into GitHub comments.
- A deterministic marker `<!-- forgeiq:v0.2.2 head:<sha> -->` prevents another publisher call from posting the same ForgeIQ review for that SHA when it appears in the first page of PR reviews. Host-side durable delivery and job idempotency are still required for concurrency and reliable retries.

## GitHub App permissions

The host needs:

- Metadata: read.
- Contents: read, for fetching/checking out reviewed source.
- Pull requests: read, for webhook processing and PR snapshot retrieval.
- Pull requests: write, to submit PR reviews and inline comments.

Subscribe to `pull_request` actions `opened`, `synchronize`, `reopened`, and `ready_for_review`. Keep webhook secrets, App private keys and installation tokens out of source code, logs, review bodies and queue payloads.

## Safety and release gates

- A review must be tied to the exact commit that was analyzed.
- A stale webhook delivery must never publish findings against a newer PR head.
- Findings must pass the existing local changed-line and exact-evidence validator before they reach the publisher.
- Missing patches do not get guessed line positions; they remain in the summary and are omitted from inline comments.
- Automated `REQUEST_CHANGES` is an explicit deployment policy choice. The default is a non-blocking `COMMENT` review.
- No live GitHub App installation, hosted webhook receiver, durable queue, worker deployment, production secret store, CI status integration or live review submission is included in this library milestone slice yet.

## Verification plan

- Unit tests for diff line mapping, comment limits and deleted/context-only line rejection.
- Mocked REST tests for default COMMENT, explicit REQUEST_CHANGES, duplicate review suppression, closed/draft handling, stale-head suppression, and a head change during submission.
- TypeScript project-reference build and full workspace test suite.
- Manual installation test on a disposable repository with minimum permissions, followed by a human review of the published feedback.

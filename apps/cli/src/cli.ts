#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { OutputFormat, GitChangeSet, ReviewSeverity } from "@repo-intel/contracts";
import { readGitChanges } from "@repo-intel/git";
import { fetchGitHubPullRequest, renderGitHubPullRequestMarkdown } from "@repo-intel/github";
import { createRepositoryContextReport, renderMarkdownReport, scanRepository } from "@repo-intel/repository-intel";
import { renderCodeReviewMarkdown, reviewRepository } from "@repo-intel/reviewer";

export interface CliOptions {
  command: "scan" | "analyze" | "review" | "github-pr";
  repo: string;
  base?: string;
  head?: string;
  format: OutputFormat;
  out?: string;
  maxFiles: number;
  noCache: boolean;
  cacheDirectory?: string;
  owner?: string;
  repository?: string;
  pullNumber?: number;
  tokenEnv: string;
  minSeverity?: ReviewSeverity;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const args = argv.filter((arg) => arg !== "--");
  const commandToken = args[0] ?? "help";
  if (commandToken === "help" || commandToken === "--help" || commandToken === "-h") {
    throw new Error("HELP");
  }
  if (commandToken !== "scan" && commandToken !== "analyze" && commandToken !== "review" && commandToken !== "github-pr") {
    throw new Error(`Unknown command: ${commandToken}. Expected 'scan', 'analyze', 'review', or 'github-pr'.`);
  }

  const values = new Map<string, string>();
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index];
    if (!token?.startsWith("--")) throw new Error(`Unexpected argument: ${token ?? ""}`);
    const key = token.slice(2);
    if (["help", "h"].includes(key)) throw new Error("HELP");
    if (key === "no-cache") {
      values.set(key, "true");
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    if (!new Set(["repo", "base", "head", "format", "out", "max-files", "cache-dir", "owner", "repository", "pull", "token-env", "min-severity"]).has(key)) {
      throw new Error(`Unknown option: --${key}`);
    }
    values.set(key, value);
    index += 1;
  }

  const formatValue = values.get("format") ?? "markdown";
  if (formatValue !== "markdown" && formatValue !== "json") {
    throw new Error("--format must be 'markdown' or 'json'.");
  }
  const maxFiles = Number(values.get("max-files") ?? "10000");
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 100_000) {
    throw new Error("--max-files must be an integer between 1 and 100000.");
  }
  const base = values.get("base");
  const head = values.get("head");
  if ((base && !head) || (!base && head)) throw new Error("Provide both --base and --head, or neither.");
  if (commandToken === "scan" && (base || head)) throw new Error("The scan command does not accept --base or --head; use analyze or review.");
  if (commandToken === "github-pr" && (base || head)) throw new Error("The github-pr command does not accept --base or --head.");
  const pullNumber = values.has("pull") ? Number(values.get("pull")) : undefined;
  if (commandToken === "github-pr" && (!values.get("owner") || !values.get("repository") || !Number.isSafeInteger(pullNumber) || (pullNumber ?? 0) < 1)) {
    throw new Error("The github-pr command requires --owner, --repository, and a positive --pull number.");
  }
  const minSeverityValue = values.get("min-severity");
  const allowedSeverities = new Set<ReviewSeverity>(["critical", "high", "medium", "low", "info"]);
  if (minSeverityValue && !allowedSeverities.has(minSeverityValue as ReviewSeverity)) {
    throw new Error("--min-severity must be critical, high, medium, low, or info.");
  }
  const tokenEnv = values.get("token-env") ?? "GITHUB_TOKEN";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) throw new Error("--token-env must be a valid environment variable name.");
  const owner = values.get("owner");
  const repository = values.get("repository");

  return {
    command: commandToken,
    repo: path.resolve(values.get("repo") ?? process.cwd()),
    ...(base ? { base } : {}),
    ...(head ? { head } : {}),
    format: formatValue,
    ...(values.get("out") ? { out: path.resolve(values.get("out")!) } : {}),
    maxFiles,
    noCache: values.has("no-cache"),
    ...(values.get("cache-dir") ? { cacheDirectory: path.resolve(values.get("cache-dir")!) } : {}),
    ...(owner ? { owner } : {}),
    ...(repository ? { repository } : {}),
    ...(pullNumber ? { pullNumber } : {}),
    tokenEnv,
    ...(minSeverityValue ? { minSeverity: minSeverityValue as ReviewSeverity } : {})
  };
}

function emptyChangeSet(root: string): GitChangeSet {
  return { repositoryRoot: root, base: null, head: null, files: [] };
}

function helpText(): string {
  return [
    "Repository Intelligence Foundation v0.2.0",
    "",
    "Usage:",
    "  repo-intel scan [--repo <path>] [--format markdown|json] [--out <path>] [--max-files <n>] [--cache-dir <path>] [--no-cache]",
    "  repo-intel analyze [--repo <path>] [--base <ref> --head <ref>] [--format markdown|json] [--out <path>] [--cache-dir <path>] [--no-cache]",
    "  repo-intel review  [--repo <path>] [--base <ref> --head <ref>] [--format markdown|json] [--out <path>] [--min-severity <level>]",
    "  repo-intel github-pr --owner <owner> --repository <repo> --pull <number> [--token-env GITHUB_TOKEN] [--format markdown|json] [--out <path>]",
    "",
    "Commands:",
    "  scan      Index source files and emit a repository inventory (does not require Git).",
    "  analyze   Index source files and combine them with a Git diff (requires a Git repository).",
    "  review    Run deterministic code-review rules and optional validated AI-provider findings on changed lines.",
    "  github-pr Fetch a GitHub pull request and its file patches using a token from the environment.",
    "",
    "Examples:",
    "  repo-intel scan --repo ./examples/sample-repo --format markdown",
    "  repo-intel analyze --repo . --base origin/main --head HEAD --format json",
    "  repo-intel review --repo . --base origin/main --head HEAD --min-severity medium",
    "  repo-intel github-pr --owner openai --repository codex --pull 123 --token-env GITHUB_TOKEN",
    ""
  ].join("\n");
}

async function run(options: CliOptions): Promise<void> {
  if (options.command === "github-pr") {
    const token = process.env[options.tokenEnv];
    if (!token) throw new Error(`Environment variable ${options.tokenEnv} is not set.`);
    const snapshot = await fetchGitHubPullRequest({
      owner: options.owner!,
      repository: options.repository!,
      pullNumber: options.pullNumber!,
      token
    });
    const output = options.format === "json"
      ? `${JSON.stringify(snapshot, null, 2)}\n`
      : renderGitHubPullRequestMarkdown(snapshot);
    if (options.out) {
      await writeFile(options.out, output, "utf8");
      process.stdout.write(`Wrote ${options.format} GitHub pull-request snapshot to ${options.out}\n`);
    } else {
      process.stdout.write(output);
    }
    return;
  }

  const changes = options.command === "analyze" || options.command === "review"
    ? await readGitChanges(options.repo, { ...(options.base ? { base: options.base } : {}), ...(options.head ? { head: options.head } : {}) })
    : null;
  const scanRoot = changes?.repositoryRoot ?? options.repo;
  const index = await scanRepository(scanRoot, {
    maxFiles: options.maxFiles,
    cache: !options.noCache,
    ...(options.cacheDirectory ? { cacheDirectory: options.cacheDirectory } : {})
  });
  const effectiveChanges = changes ?? emptyChangeSet(index.root);
  const report = options.command === "review"
    ? await reviewRepository(index, effectiveChanges, { ...(options.minSeverity ? { minSeverity: options.minSeverity } : {}) })
    : await createRepositoryContextReport(index, effectiveChanges);
  const output = options.format === "json"
    ? `${JSON.stringify(report, null, 2)}\n`
    : options.command === "review"
      ? renderCodeReviewMarkdown(report as Awaited<ReturnType<typeof reviewRepository>>)
      : renderMarkdownReport(report as Awaited<ReturnType<typeof createRepositoryContextReport>>);

  if (options.out) {
    await writeFile(options.out, output, "utf8");
    process.stdout.write(`Wrote ${options.format} report to ${options.out}\n`);
  } else {
    process.stdout.write(output);
  }
}

async function main(): Promise<void> {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    await run(options);
  } catch (error) {
    if (error instanceof Error && error.message === "HELP") {
      process.stdout.write(helpText());
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`repo-intel: ${message}\n\n${helpText()}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}

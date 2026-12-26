import path from "node:path";
import { ArtifactEnvelopeSchema } from "@super/contracts";
import { initializeRepository, SuperEngine } from "@super/engine";
import { createHostRepositoryBrainAdapter } from "./create-host-repository-brain-adapter.js";

function option(args: string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
}
function flag(args: string[], name: string): boolean { return args.includes(name); }
function positional(args: string[]): string[] {
  const skip = new Set(["--repo", "--limit", "--max-tokens", "--scope", "--key", "--value"]);
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (skip.has(args[index]!)) { index += 1; continue; }
    if (!args[index]!.startsWith("--")) values.push(args[index]!);
  }
  return values;
}
function positiveInteger(args: string[], name: string, fallback: number): number {
  const value = Number(option(args, name, String(fallback)));
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
function output(value: unknown, json: boolean): void {
  console.log(json ? JSON.stringify(value, null, 2) : JSON.stringify(value, null, 2));
}

/**
 * Command-group helper for ForgeIQ's existing CLI dispatcher.
 * Call this with the tokens following the `super` command.
 */
export async function runSuperCommand(args: string[], defaultRoot = process.cwd()): Promise<void> {
  const [command, ...rest] = args;
  const json = flag(rest, "--json");
  const root = path.resolve(option(rest, "--repo", defaultRoot));

  if (!command || command === "help" || command === "--help") {
    output({
      usage: "forgeiq super <init|index|status|search|context|artifact|memory|validate|clean>",
      examples: [
        "forgeiq super init",
        "forgeiq super index",
        "forgeiq super search authentication middleware",
        "forgeiq super context add API authentication --max-tokens 6000",
        "forgeiq super artifact list",
        "forgeiq super validate"
      ]
    }, json);
    return;
  }

  if (command === "init") {
    const initialized = await initializeRepository(root);
    output({ initialized: true, created: initialized.created, root: initialized.root, repositoryId: initialized.config.repositoryId }, json);
    return;
  }

  const engine = await SuperEngine.open(root, createHostRepositoryBrainAdapter());
  try {
    if (command === "index" || command === "scan" || (command === "brain" && rest[0] === "build")) {
      output(await engine.index(), json);
      return;
    }
    if (command === "status") { output(await engine.status(), json); return; }
    if (command === "search") {
      const query = positional(rest).join(" ");
      if (!query) throw new Error("Provide a search query");
      output(await engine.search(query, positiveInteger(rest, "--limit", engine.config.retrieval.defaultLimit)), json);
      return;
    }
    if (command === "context") {
      const query = positional(rest).join(" ");
      if (!query) throw new Error("Provide a task description");
      output(await engine.context(query, positiveInteger(rest, "--max-tokens", engine.config.retrieval.maxContextTokens)), json);
      return;
    }
    if (command === "artifact") {
      const [subcommand, id] = positional(rest);
      if (subcommand === "list") { output(await engine.artifacts.list(engine.config.repositoryId, positiveInteger(rest, "--limit", 100)), json); return; }
      if (subcommand === "show") {
        if (!id) throw new Error("Provide an artifact UUID");
        const artifact = ArtifactEnvelopeSchema.parse(await engine.artifacts.read(id));
        output(artifact, json);
        return;
      }
      if (subcommand === "verify") {
        const artifacts = await engine.artifacts.verifyAll(engine.config.repositoryId);
        output({ ok: artifacts.every((item) => item.ok), artifacts }, json);
        if (artifacts.some((item) => !item.ok)) process.exitCode = 1;
        return;
      }
      throw new Error("Usage: forgeiq super artifact list | show <uuid> | verify");
    }
    if (command === "memory") {
      const [subcommand] = positional(rest);
      if (subcommand === "list") { output(engine.listMemories(), json); return; }
      if (subcommand === "add") {
        const key = option(rest, "--key", "");
        const value = option(rest, "--value", "");
        const scope = option(rest, "--scope", "repository");
        if (!key.trim() || !value.trim()) throw new Error("Use --key KEY --value VALUE");
        if (scope !== "repository" && scope !== "agent" && scope !== "task") throw new Error("--scope must be repository, agent or task");
        output(await engine.remember({ scope, key, value }), json);
        return;
      }
      throw new Error("Usage: forgeiq super memory add | list");
    }
    if (command === "validate") {
      const report = await engine.validate();
      output(report, json);
      if (!report.ok) process.exitCode = 1;
      return;
    }
    if (command === "clean") { output(await engine.clean(), json); return; }
    throw new Error(`Unknown super command: ${command}`);
  } finally {
    engine.close();
  }
}

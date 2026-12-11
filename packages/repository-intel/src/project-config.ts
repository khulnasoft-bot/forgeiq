import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import type { WorkspacePackage } from "@repo-intel/contracts";

const IGNORED_DIRECTORIES = new Set([
  ".git", ".hg", ".svn", "node_modules", "dist", "build", "coverage",
  ".next", ".turbo", ".cache", "vendor", "target", "out"
]);

interface PackageJson {
  name?: unknown;
  private?: unknown;
  packageManager?: unknown;
  workspaces?: unknown;
  exports?: unknown;
  types?: unknown;
  typings?: unknown;
  main?: unknown;
  module?: unknown;
  source?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
  peerDependencies?: unknown;
}

export interface TsConfigContext {
  path: string;
  directory: string;
  options: ts.CompilerOptions;
}

export interface ProjectConfiguration {
  rootPackage: PackageJson | null;
  workspacePatterns: string[];
  workspaces: WorkspacePackage[];
  packageEdges: Array<{ from: string; to: string }>;
  tsconfigs: TsConfigContext[];
  tsconfigFiles: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function dependencyNames(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

async function readPackageJson(filePath: string): Promise<PackageJson | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    return isRecord(parsed) ? parsed as PackageJson : null;
  } catch {
    return null;
  }
}

function normalizeWorkspacePatterns(rootPackage: PackageJson | null, pnpmYaml: string | null): string[] {
  const workspaces = rootPackage?.workspaces;
  let patterns: string[] = [];
  if (Array.isArray(workspaces)) {
    patterns = workspaces.filter((item): item is string => typeof item === "string");
  } else if (isRecord(workspaces) && Array.isArray(workspaces.packages)) {
    patterns = workspaces.packages.filter((item): item is string => typeof item === "string");
  }

  if (patterns.length === 0 && pnpmYaml) {
    const packagesBlock = pnpmYaml.match(/^packages\s*:\s*\r?\n((?:^[ \t]+-.*(?:\r?\n|$))*)/m)?.[1] ?? "";
    patterns = [...packagesBlock.matchAll(/^\s*-\s*["']?([^"'#\s]+)["']?\s*(?:#.*)?$/gm)]
      .map((match) => match[1])
      .filter((value): value is string => Boolean(value));
  }

  if (patterns.length === 0) patterns = ["packages/*", "apps/*"];
  return patterns.map((pattern) => pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, ""));
}

function globToRegExp(pattern: string): RegExp {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          expression += "(?:.*/)?";
        } else {
          expression += ".*";
        }
      } else {
        expression += "[^/]*";
      }
    } else if (char === "?") {
      expression += "[^/]";
    } else {
      expression += char?.replace(/[|\\{}()[\]^$+?.]/g, "\\$&") ?? "";
    }
  }
  return new RegExp(`${expression}$`);
}

function matchesWorkspace(directory: string, patterns: string[]): boolean {
  let included = false;
  for (const rawPattern of patterns) {
    const excluded = rawPattern.startsWith("!");
    const pattern = excluded ? rawPattern.slice(1) : rawPattern;
    if (globToRegExp(pattern).test(directory)) included = !excluded;
  }
  return included;
}

async function discoverPackageDirectories(root: string): Promise<string[]> {
  const directories: string[] = [];
  async function visit(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || IGNORED_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      directories.push(path.relative(root, absolute).split(path.sep).join("/"));
      await visit(absolute);
    }
  }
  await visit(root);
  return directories;
}

function toWorkspacePackage(
  directory: string,
  manifestPath: string,
  manifest: PackageJson,
  isRoot: boolean
): WorkspacePackage | null {
  const name = stringValue(manifest.name);
  if (!name) return null;
  return {
    name,
    root: directory,
    packageJsonPath: manifestPath,
    isPrivate: manifest.private === true,
    isRoot,
    exports: manifest.exports ?? null,
    types: stringValue(manifest.types),
    typings: stringValue(manifest.typings),
    main: stringValue(manifest.main),
    module: stringValue(manifest.module),
    source: stringValue(manifest.source),
    dependencies: dependencyNames(manifest.dependencies),
    devDependencies: dependencyNames(manifest.devDependencies),
    peerDependencies: dependencyNames(manifest.peerDependencies)
  };
}

async function discoverTsConfigs(root: string): Promise<TsConfigContext[]> {
  const configPaths: string[] = [];
  async function visit(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await visit(path.join(directory, entry.name));
      } else if (entry.isFile() && /^tsconfig(?:\.[^/]+)?\.json$/i.test(entry.name)) {
        configPaths.push(path.join(directory, entry.name));
      }
    }
  }
  await visit(root);
  configPaths.sort((a, b) => a.length - b.length || a.localeCompare(b));

  const result: TsConfigContext[] = [];
  for (const configPath of configPaths) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error || !isRecord(read.config)) continue;
    const directory = path.dirname(configPath);
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, directory, undefined, configPath);
    result.push({ path: configPath, directory, options: parsed.options });
  }
  return result;
}

export async function discoverProjectConfiguration(root: string): Promise<ProjectConfiguration> {
  const rootManifestPath = path.join(root, "package.json");
  const rootPackage = await readPackageJson(rootManifestPath);
  let pnpmYaml: string | null = null;
  try {
    pnpmYaml = await readFile(path.join(root, "pnpm-workspace.yaml"), "utf8");
  } catch {
    // pnpm workspace configuration is optional.
  }

  const workspacePatterns = normalizeWorkspacePatterns(rootPackage, pnpmYaml);
  const directories = await discoverPackageDirectories(root);
  const candidates = [root, ...directories.filter((directory) => matchesWorkspace(directory, workspacePatterns)).map((directory) => path.join(root, directory))];
  const workspaces: WorkspacePackage[] = [];

  if (rootPackage) {
    const rootRecord = toWorkspacePackage(".", "package.json", rootPackage, true);
    if (rootRecord) workspaces.push(rootRecord);
  }

  for (const absoluteDirectory of candidates.slice(1)) {
    const manifestPath = path.join(absoluteDirectory, "package.json");
    const manifest = await readPackageJson(manifestPath);
    if (!manifest) continue;
    const relativeDirectory = path.relative(root, absoluteDirectory).split(path.sep).join("/");
    const record = toWorkspacePackage(relativeDirectory, `${relativeDirectory}/package.json`, manifest, false);
    if (record) workspaces.push(record);
  }

  const workspaceNames = new Set(workspaces.filter((item) => !item.isRoot).map((item) => item.name));
  const packageEdges = workspaces
    .flatMap((item) => [...new Set([...item.dependencies, ...item.devDependencies, ...item.peerDependencies])]
      .filter((dependency) => workspaceNames.has(dependency))
      .map((dependency) => ({ from: item.name, to: dependency })))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  const tsconfigs = await discoverTsConfigs(root);
  return {
    rootPackage,
    workspacePatterns,
    workspaces: workspaces.sort((a, b) => a.root.localeCompare(b.root)),
    packageEdges,
    tsconfigs,
    tsconfigFiles: tsconfigs.map((item) => path.relative(root, item.path).split(path.sep).join("/")).sort()
  };
}

export function tsconfigForFile(filePath: string, configs: TsConfigContext[]): TsConfigContext | null {
  const absolute = path.resolve(filePath);
  return configs
    .filter((config) => absolute === config.directory || absolute.startsWith(`${config.directory}${path.sep}`))
    .sort((a, b) => b.directory.length - a.directory.length
      || Number(path.basename(b.path) === "tsconfig.json") - Number(path.basename(a.path) === "tsconfig.json")
      || a.path.length - b.path.length)[0] ?? configs[0] ?? null;
}

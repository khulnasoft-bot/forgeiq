import path from "node:path";
import ts from "typescript";
import type { WorkspacePackage } from "@repo-intel/contracts";
import type { TsConfigContext } from "./project-config.js";

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const EMITTED_TO_SOURCE: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".mts", ".cts", ".js"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"]
};

function candidatesForPath(basePath: string): string[] {
  const normalized = path.posix.normalize(basePath.replaceAll("\\", "/")).replace(/^\.\//, "");
  const extension = path.posix.extname(normalized).toLowerCase();
  const sourceAlternatives = normalized.endsWith(".d.ts")
    ? [normalized.slice(0, -5) + ".ts", normalized.slice(0, -5) + ".tsx"]
    : (EMITTED_TO_SOURCE[extension] ?? [])
      .map((candidateExtension) => `${normalized.slice(0, -extension.length)}${candidateExtension}`);
  return [
    ...sourceAlternatives,
    normalized,
    ...EXTENSIONS.map((candidateExtension) => `${normalized}${candidateExtension}`),
    ...EXTENSIONS.map((candidateExtension) => `${normalized}/index${candidateExtension}`),
    `${normalized}/index`
  ];
}

function findKnownPath(basePath: string, knownFiles: Set<string>): string | null {
  for (const candidate of candidatesForPath(basePath)) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

export function resolveRelativeImport(fromPath: string, specifier: string, knownFiles: Set<string>): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier));
  return findKnownPath(base, knownFiles);
}

function pathPatternMatches(pattern: string, specifier: string): string | null {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === specifier ? "" : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return null;
  if (specifier.length < prefix.length + suffix.length) return null;
  return specifier.slice(prefix.length, specifier.length - suffix.length);
}

function resolveTsconfigPathAlias(
  specifier: string,
  importerAbsolutePath: string,
  configs: TsConfigContext[],
  root: string,
  knownFiles: Set<string>
): string | null {
  const config = configs
    .filter((item) => importerAbsolutePath === item.directory || importerAbsolutePath.startsWith(`${item.directory}${path.sep}`))
    .sort((a, b) => b.directory.length - a.directory.length
      || Number(path.basename(b.path) === "tsconfig.json") - Number(path.basename(a.path) === "tsconfig.json")
      || a.path.length - b.path.length)[0] ?? configs[0];
  if (!config) return null;

  const options = config.options;
  const patterns = options.paths;
  if (patterns) {
    const baseUrl = options.baseUrl ?? (options as ts.CompilerOptions & { pathsBasePath?: string }).pathsBasePath ?? config.directory;
    const entries = Object.entries(patterns).sort(([a], [b]) => Number(a.includes("*")) - Number(b.includes("*")) || b.length - a.length);
    for (const [pattern, replacements] of entries) {
      const matched = pathPatternMatches(pattern, specifier);
      if (matched === null) continue;
      for (const replacement of replacements) {
        const candidate = path.resolve(baseUrl, replacement.replace("*", matched));
        const relative = path.relative(root, candidate).split(path.sep).join("/");
        const resolved = findKnownPath(relative, knownFiles);
        if (resolved) return resolved;
      }
    }
  }

  // TypeScript's resolver handles baseUrl and package exports for projects using
  // node16/nodenext/bundler resolution. Only accept results inside this repository.
  try {
    const resolved = ts.resolveModuleName(specifier, importerAbsolutePath, options, ts.sys).resolvedModule;
    if (resolved) {
      const relative = path.relative(root, path.resolve(resolved.resolvedFileName)).split(path.sep).join("/");
      const known = findKnownPath(relative, knownFiles);
      if (known) return known;
    }
  } catch {
    // Invalid/incomplete tsconfig settings should not prevent a best-effort scan.
  }
  return null;
}

function collectConditionalTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectConditionalTargets);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const priority = ["types", "source", "import", "node", "browser", "default", "require"];
  const keys = [...priority.filter((key) => key in record), ...Object.keys(record).filter((key) => !priority.includes(key))];
  return keys.flatMap((key) => collectConditionalTargets(record[key]));
}

function packageExportTargets(workspace: WorkspacePackage, subpath: string): string[] {
  const exportsValue = workspace.exports;
  if (exportsValue !== null && typeof exportsValue === "object" && !Array.isArray(exportsValue)) {
    const exportsRecord = exportsValue as Record<string, unknown>;
    const isSubpathMap = Object.keys(exportsRecord).some((key) => key.startsWith("."));
    if (isSubpathMap) {
      const exportKey = subpath === "" ? "." : `./${subpath}`;
      if (exportKey in exportsRecord) return collectConditionalTargets(exportsRecord[exportKey]);
      for (const [key, target] of Object.entries(exportsRecord)) {
        const star = key.indexOf("*");
        if (star === -1) continue;
        const prefix = key.slice(0, star);
        const suffix = key.slice(star + 1);
        const requested = exportKey;
        if (requested.startsWith(prefix) && requested.endsWith(suffix)) {
          const wildcard = requested.slice(prefix.length, requested.length - suffix.length);
          return collectConditionalTargets(target).map((value) => value.replace("*", wildcard));
        }
      }
      return [];
    }
    if (subpath === "") return collectConditionalTargets(exportsValue);
    return [];
  }
  if (typeof exportsValue === "string" && subpath === "") return [exportsValue];

  if (subpath) return [`./${subpath}`];
  return [workspace.source, workspace.types, workspace.typings, workspace.module, workspace.main, "./src/index.ts", "./index.ts", "./index.js"]
    .filter((value): value is string => Boolean(value));
}

function resolveWorkspacePackageImport(
  specifier: string,
  workspaces: WorkspacePackage[],
  root: string,
  knownFiles: Set<string>
): string | null {
  const workspaceByName = new Map(workspaces.map((item) => [item.name, item]));
  const candidates = [...workspaceByName.keys()].sort((a, b) => b.length - a.length);
  const packageName = candidates.find((name) => specifier === name || specifier.startsWith(`${name}/`));
  if (!packageName) return null;
  const workspace = workspaceByName.get(packageName);
  if (!workspace) return null;
  const subpath = specifier === packageName ? "" : specifier.slice(packageName.length + 1);
  for (const target of packageExportTargets(workspace, subpath)) {
    const absolute = path.resolve(root, workspace.root, target);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    const found = findKnownPath(relative, knownFiles);
    if (found) return found;
    // Common source-first monorepos export dist files but scan source folders.
    if (relative.includes("/dist/")) {
      const sourceFirst = relative.replace("/dist/", "/src/");
      const fromSource = findKnownPath(sourceFirst, knownFiles);
      if (fromSource) return fromSource;
    }
  }
  return null;
}

export function resolveModuleImport(
  fromPath: string,
  specifier: string,
  options: {
    root: string;
    knownFiles: Set<string>;
    tsconfigs: TsConfigContext[];
    workspaces: WorkspacePackage[];
  }
): string | null {
  const relative = resolveRelativeImport(fromPath, specifier, options.knownFiles);
  if (relative) return relative;

  const importerAbsolutePath = path.resolve(options.root, fromPath);
  const alias = resolveTsconfigPathAlias(
    specifier,
    importerAbsolutePath,
    options.tsconfigs,
    options.root,
    options.knownFiles
  );
  if (alias) return alias;

  return resolveWorkspacePackageImport(specifier, options.workspaces, options.root, options.knownFiles);
}

export function isPotentialLocalImport(
  specifier: string,
  workspaces: WorkspacePackage[],
  tsconfigs: TsConfigContext[]
): boolean {
  if (specifier.startsWith(".")) return true;
  if (workspaces.some((item) => specifier === item.name || specifier.startsWith(`${item.name}/`))) return true;
  return tsconfigs.some((config) => Object.keys(config.options.paths ?? {}).some((pattern) => pathPatternMatches(pattern, specifier) !== null));
}

export interface DependencyGraph {
  forward: Map<string, Set<string>>;
  reverse: Map<string, Set<string>>;
}

export function createDependencyGraph(
  files: Array<{ path: string; imports: string[] }>,
  options?: {
    root: string;
    tsconfigs: TsConfigContext[];
    workspaces: WorkspacePackage[];
  }
): DependencyGraph {
  const knownFiles = new Set(files.map((file) => file.path));
  const forward = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();

  for (const file of files) {
    const resolved = new Set<string>();
    for (const specifier of file.imports) {
      const target = options
        ? resolveModuleImport(file.path, specifier, { ...options, knownFiles })
        : resolveRelativeImport(file.path, specifier, knownFiles);
      if (target) {
        resolved.add(target);
        const importers = reverse.get(target) ?? new Set<string>();
        importers.add(file.path);
        reverse.set(target, importers);
      }
    }
    forward.set(file.path, resolved);
  }
  return { forward, reverse };
}

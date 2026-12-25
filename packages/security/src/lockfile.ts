import { readFile } from "node:fs/promises";
import path from "node:path";

/** Lockfile names that may be scanned for resolved dependency versions. */
export const LOCKFILE_PATHS = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "npm-shrinkwrap.json"
] as const;

export type LockfileName = (typeof LOCKFILE_PATHS)[number];

export type PackageManager = "npm" | "yarn" | "pnpm";

/**
 * The result of resolving a single lockfile: the path (relative to the
 * repository root), the package manager that produced it, and a map of
 * package name → resolved (installed) version.
 */
export interface LockfileResolution {
  readonly lockfilePath: string;
  readonly packageManager: PackageManager;
  readonly resolvedVersions: ReadonlyMap<string, string>;
}

/**
 * Scans the repository root for known lockfiles and resolves dependency
 * names to their installed (resolved) versions from each one found.
 *
 * A monorepo may have multiple lockfiles (one per workspace package), so all
 * discovered resolutions are returned. Callers can search them in order with
 * {@link findResolvedVersion}.
 *
 * Only top-level lockfiles at `root` are scanned; nested `node_modules`
 * lockfiles are intentionally skipped to avoid picking up transitive copies.
 */
export async function resolveLockfileVersions(
  root: string
): Promise<LockfileResolution[]> {
  const resolutions: LockfileResolution[] = [];
  for (const name of LOCKFILE_PATHS) {
    const lockfilePath = path.join(/* turbopackIgnore: true */ root, name);
    let raw: string;
    try {
      raw = await readFile(lockfilePath, "utf8");
    } catch {
      continue; // lockfile not present — skip
    }
    const resolution = parseLockfile(name, raw, path.relative(root, lockfilePath));
    if (resolution) resolutions.push(resolution);
  }
  return resolutions;
}

/**
 * Looks up a package's resolved version across all lockfile resolutions,
 * returning the first match found (search order follows LOCKFILE_PATHS).
 * Returns `undefined` if the package is not recorded in any lockfile.
 */
export function findResolvedVersion(
  resolutions: LockfileResolution[],
  packageName: string
): string | undefined {
  for (const resolution of resolutions) {
    const version = resolution.resolvedVersions.get(packageName);
    if (version !== undefined) return version;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

function parseLockfile(
  name: LockfileName,
  raw: string,
  relativePath: string
): LockfileResolution | null {
  switch (name) {
    case "package-lock.json":
    case "npm-shrinkwrap.json":
      return parseNpmLockfile(raw, relativePath);
    case "yarn.lock":
      return parseYarnLockfile(raw, relativePath);
    case "pnpm-lock.yaml":
      return parsePnpmLockfile(raw, relativePath);
    default:
      return null;
  }
}

function parseNpmLockfile(
  raw: string,
  relativePath: string
): LockfileResolution | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const resolvedVersions = new Map<string, string>();

  // lockfileVersion 2+: { packages: { "node_modules/<name>": { version: "..." } } }
  const packages = parsed["packages"];
  if (isRecord(packages)) {
    for (const [key, value] of Object.entries(packages)) {
      if (!isRecord(value)) continue;
      const version = typeof value["version"] === "string" ? value["version"] : undefined;
      if (!version) continue;
      const packageName = extractNameFromNpmPackageKey(key);
      if (packageName) resolvedVersions.set(packageName, version);
    }
    return { lockfilePath: relativePath, packageManager: "npm", resolvedVersions };
  }

  // lockfileVersion 1: { dependencies: { "<name>": { version: "..." } } }
  const dependencies = parsed["dependencies"];
  if (isRecord(dependencies)) {
    for (const [key, value] of Object.entries(dependencies)) {
      if (!isRecord(value)) continue;
      const version = typeof value["version"] === "string" ? value["version"] : undefined;
      if (!version) continue;
      resolvedVersions.set(key, version);
    }
    return { lockfilePath: relativePath, packageManager: "npm", resolvedVersions };
  }

  return resolvedVersions.size > 0
    ? { lockfilePath: relativePath, packageManager: "npm", resolvedVersions }
    : null;
}

/**
 * Extracts the package name from an npm `packages` map key.
 *
 * Keys are paths like `node_modules/lodash` or `node_modules/@scope/name`.
 * The package name is the final path segment(s): everything after
 * `node_modules/`, with scoped names (`@scope/name`) preserved as two
 * segments.
 */
function extractNameFromNpmPackageKey(key: string): string | null {
  const prefix = "node_modules/";
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const segments = rest.split("/");
  // Filter out empty segments but keep scoped package names intact.
  const filtered = segments.filter((s) => s.length > 0);
  if (filtered.length === 0) return null;
  // Scoped packages: @scope/name — first segment starts with "@".
  const first = filtered[0];
  if (first && first.startsWith("@") && filtered.length >= 2) {
    const second = filtered[1];
    return second ? `${first}/${second}` : null;
  }
  return first ?? null;
}

function parseYarnLockfile(
  raw: string,
  relativePath: string
): LockfileResolution | null {
  const resolvedVersions = new Map<string, string>();
  const lines = raw.split(/\r?\n/);

  // Yarn lockfile entries look like:
  //   lodash@^4.17.21:
  //     version "4.17.21"
  //     resolved "https://..."
  //   "@scope/name@1.2.3":
  //     version "1.2.3"
  let currentName: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    // An entry header is a non-indented line ending with ":".
    // It may be quoted for scoped/special names: "@scope/name@1.2.3:".
    if (!line.startsWith(" ") && !line.startsWith("\t") && trimmed.endsWith(":")) {
      const header = trimmed.slice(0, -1).trim();
      // Strip surrounding quotes if present.
      const name = header.startsWith('"') && header.endsWith('"')
        ? header.slice(1, -1)
        : header;
      currentName = extractYarnPackageName(name);
      continue;
    }

    const versionMatch = trimmed.match(/^version\s+"([^"]+)"/);
    const version = versionMatch?.[1];
    if (version && currentName) {
      resolvedVersions.set(currentName, version);
      currentName = null; // one version per entry
    }
  }

  return resolvedVersions.size > 0
    ? { lockfilePath: relativePath, packageManager: "yarn", resolvedVersions }
    : null;
}

/**
 * Extracts the package name from a yarn.lock entry header like
 * `lodash@^4.17.21` or `@scope/name@1.2.3`. The version specifier follows
 * the last `@`, so the package name is everything before it — except scoped
 * names where `@scope/name@version` should yield `@scope/name`.
 */
function extractYarnPackageName(header: string): string | null {
  if (header.length === 0) return null;
  // Scoped packages: starts with "@", contains another "/" before the last "@".
  const lastAt = header.lastIndexOf("@");
  if (lastAt <= 0) return header; // no version specifier — treat whole as name
  const beforeAt = header.slice(0, lastAt);
  if (beforeAt.startsWith("@") && beforeAt.includes("/")) {
    return beforeAt; // @scope/name
  }
  return beforeAt; // name (everything before the version specifier)
}

function parsePnpmLockfile(
  raw: string,
  relativePath: string
): LockfileResolution | null {
  const resolvedVersions = new Map<string, string>();
  const lines = raw.split(/\r?\n/);

  // pnpm-lock.yaml entries look like:
  //   packages:
  //     'lodash/4.17.21':
  //       name: lodash
  //       version: 4.17.21
  //     '@scope/name/1.2.3':
  //       name: @scope/name
  //       version: 1.2.3
  // Keys are single-quoted and may start with @ for scoped packages.
  let inPackages = false;
  let currentKey: string | null = null;
  let currentName: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed === "packages:") {
      inPackages = true;
      currentKey = null;
      currentName = null;
      continue;
    }

    // Strip surrounding quotes and trailing colon to inspect the key content.
    let keyContent = trimmed;
    if (keyContent.startsWith("'")) keyContent = keyContent.slice(1);
    if (keyContent.endsWith(":")) keyContent = keyContent.slice(0, -1);
    if (keyContent.endsWith("'")) keyContent = keyContent.slice(0, -1);
    keyContent = keyContent.trim();

    // A top-level key under packages: starts with 2 spaces, optional quote,
    // then the package name/version, e.g. "  'lodash@4.17.21':" or
    // "  '@scope/name@1.2.3':". Keys use `@` as the version separator.
    if (
      inPackages &&
      line.startsWith("  ") &&
      !line.startsWith("   ") &&
      trimmed.endsWith(":")
    ) {
      // Flush previous entry: prefer the explicit `name:`/`version:` fields,
      // otherwise derive both from the key (pnpm 9 omits `name:`/`version:`).
      if (currentKey) {
        const name = currentName ?? extractNameFromPnpmKey(currentKey);
        const version = extractVersionFromPnpmKey(currentKey);
        if (name && version) resolvedVersions.set(name, version);
      }
      currentKey = keyContent;
      currentName = null;
      continue;
    }

    // A `name:` field (4 spaces indent) overrides the key-derived name.
    if (inPackages && currentKey !== null && trimmed.startsWith("name:")) {
      currentName = trimmed.slice("name:".length).trim();
      continue;
    }

    // A `version:` field (4 spaces indent) finalizes the entry with the
    // explicit version (preferred over the key-derived version).
    if (inPackages && currentKey !== null && trimmed.startsWith("version:")) {
      const version = trimmed.slice("version:".length).trim();
      const name = currentName ?? extractNameFromPnpmKey(currentKey);
      if (name && version) resolvedVersions.set(name, version);
      currentKey = null;
      currentName = null;
      continue;
    }

    // Leaving the packages section (dedented line that isn't an entry).
    if (inPackages && trimmed.length > 0 && !line.startsWith(" ")) {
      if (currentKey) {
        const name = currentName ?? extractNameFromPnpmKey(currentKey);
        const version = extractVersionFromPnpmKey(currentKey);
        if (name && version) resolvedVersions.set(name, version);
      }
      inPackages = false;
      currentKey = null;
      currentName = null;
    }
  }

  // Flush the last entry.
  if (currentKey) {
    const name = currentName ?? extractNameFromPnpmKey(currentKey);
    const version = extractVersionFromPnpmKey(currentKey);
    if (name && version) resolvedVersions.set(name, version);
  }

  return resolvedVersions.size > 0
    ? { lockfilePath: relativePath, packageManager: "pnpm", resolvedVersions }
    : null;
}

/**
 * Extracts the package name from a pnpm `packages` key like
 * `lodash@4.17.21` or `@scope/name@1.2.3`. The version is always after the
 * last `@`; the name is everything before it (preserving `@scope/name` for
 * scoped packages).
 */
function extractNameFromPnpmKey(key: string): string | null {
  const lastAt = key.lastIndexOf("@");
  if (lastAt <= 0) return null;
  return key.slice(0, lastAt) || null;
}

/**
 * Extracts the version from a pnpm `packages` key — always the segment after
 * the last `@`.
 */
function extractVersionFromPnpmKey(key: string): string {
  const lastAt = key.lastIndexOf("@");
  return lastAt > 0 ? key.slice(lastAt + 1) : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

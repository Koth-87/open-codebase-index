import ignore, { type Ignore } from "ignore";
import { existsSync, readFileSync, realpathSync, promises as fsPromises } from "fs";
import * as path from "path";

import { isDefaultExcludePatterns } from "../config/exclusions.js";
import { matchesAnyGlob } from "./file-glob.js";
import { BUILD_DIRECTORY_PATTERNS, hasFilteredPathSegment, isBuildPathSegment, isHiddenPathSegment, isRestrictedDirectory } from "./paths.js";
import {
  isOperationInterruption,
  throwIfOperationAborted,
} from "./operation-control.js";

const PROJECT_MARKERS = [
  ".git",
  "package.json",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "setup.py",
  "requirements.txt",
  "Gemfile",
  "composer.json",
  "pom.xml",
  "build.gradle",
  "CMakeLists.txt",
  "Makefile",
];

export function hasProjectMarker(projectRoot: string): boolean {
  for (const marker of PROJECT_MARKERS) {
    if (existsSync(path.join(projectRoot, marker))) {
      return true;
    }
  }
  return false;
}

export interface SkippedFile {
  path: string;
  reason: "too_large" | "excluded" | "gitignore" | "no_match" | "unreadable";
}

export type DiscoverySourceRoot = "primary" | `kb-${number}`;

interface CollectedFile {
  path: string;
  size: number;
  sourceRoot?: DiscoverySourceRoot;
}

export interface CollectFilesResult {
  files: CollectedFile[];
  skipped: SkippedFile[];
  discovery?: DiscoveryCounters;
}

type FilterReason = "ignore" | "protected" | "configExclusion" | "defaultExclusion";

export interface DiscoveryRootCounters {
  kind: "primary" | "kb";
  /** Primary is zero; normalized KB roots are numbered in traversal order. */
  ordinal: number;
  enumeratedFiles: number;
  enumeratedDirectories: number;
  admittedFiles: number;
  overlapFiles: number;
  rejectedFiles: Record<FilterReason | "includeMismatch" | "size" | "dirCap" | "unreadable", number>;
  /** Observed directories only; no estimate of their descendants. */
  prunedDirectories: Record<FilterReason | "depth" | "unreadable", number>;
  unreadableRoots: number;
  nonDirectoryRoots: number;
}

export interface DiscoveryCounters {
  roots: DiscoveryRootCounters[];
}

function startRoot(report: DiscoveryCounters, kind: DiscoveryRootCounters["kind"]): DiscoveryRootCounters {
  const filters = { ignore: 0, protected: 0, configExclusion: 0, defaultExclusion: 0 };
  const root = {
    kind, ordinal: report.roots.length, enumeratedFiles: 0, enumeratedDirectories: 0,
    admittedFiles: 0, overlapFiles: 0, unreadableRoots: 0, nonDirectoryRoots: 0,
    rejectedFiles: { ...filters, includeMismatch: 0, size: 0, dirCap: 0, unreadable: 0 },
    prunedDirectories: { ...filters, depth: 0, unreadable: 0 },
  };
  report.roots.push(root);
  return root;
}

const DEFAULT_IGNORES = [
    "node_modules",
    ".git",
    "dist",
    ...BUILD_DIRECTORY_PATTERNS.map((pattern) => `${pattern}/`),
    ".next",
    ".nuxt",
    "coverage",
    "__pycache__",
    "target",
    "vendor",
    ".opencode",
    ".codebase-index",
    ".*",
    "**/.*",
    "**/.*/**",
];

const DEFAULT_IGNORE_FILTER = ignore().add(DEFAULT_IGNORES);

export function createGitIgnoreFilter(projectRoot: string): Ignore {
  const ig = ignore();
  const gitignorePath = path.join(projectRoot, ".gitignore");
  if (existsSync(gitignorePath)) {
    ig.add(readFileSync(gitignorePath, "utf-8"));
  }
  return ig;
}

export function createIgnoreFilter(projectRoot: string): Ignore {
  const ig = ignore().add(DEFAULT_IGNORES);
  const gitignorePath = path.join(projectRoot, ".gitignore");
  if (existsSync(gitignorePath)) {
    ig.add(readFileSync(gitignorePath, "utf-8"));
  }
  return ig;
}

function toPosixRelativePath(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

export function matchesIncludeIgnored(relativePath: string, includeIgnored: string[]): boolean {
  return matchesAnyGlob(relativePath, includeIgnored);
}

export function canContainIncludeIgnored(relativePath: string, includeIgnored: string[]): boolean {
  return canContainPattern(relativePath, includeIgnored);
}

function canContainPattern(relativePath: string, patterns: readonly string[]): boolean {
  return matchesAnyGlob(relativePath, patterns, "descendant");
}

export function isAlwaysFilteredPath(relativePath: string): boolean {
  const normalized = toPosixRelativePath(relativePath);
  return hasFilteredPathSegment(normalized, "/") || DEFAULT_IGNORE_FILTER.ignores(normalized);
}

export function isIgnoredPathIncluded(
  relativePath: string,
  includeIgnored: string[],
  ignoreFilter: Ignore,
  gitIgnoreFilter: Ignore,
): boolean {
  const normalized = toPosixRelativePath(relativePath);
  return includeIgnored.length > 0
    && !isAlwaysFilteredPath(normalized)
    && !isRestrictedDirectory(normalized, "/")
    && ignoreFilter.ignores(normalized)
    && gitIgnoreFilter.ignores(normalized)
    && matchesIncludeIgnored(normalized, includeIgnored);
}

export interface PathFilterOptions {
  includeExcluded?: string[];
  protectedPaths?: string[];
  purpose?: "index" | "watch";
}

export function isExcludedByPatterns(
  relativePath: string,
  excludePatterns: string[],
  options: PathFilterOptions = {},
): boolean {
  return patternExclusionReason(relativePath, excludePatterns, options) !== null;
}

function patternExclusionReason(relativePath: string, patterns: string[], options: PathFilterOptions,
  selected?: boolean): "configExclusion" | "defaultExclusion" | null {
  if (!matchesAnyGlob(relativePath, patterns, "file-or-ancestor")) return null;
  if (!isDefaultExcludePatterns(patterns)) return "configExclusion";
  return (selected ?? matchesAutomaticSelection(relativePath, options)) ? null : "defaultExclusion";
}

function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(canonicalPath(parent), path.basename(resolved));
  }
}

function isWithinPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function hasProtectedMetadataSegments(relativePath: string): boolean {
  const segments = toPosixRelativePath(relativePath)
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  if (segments.includes(".git")) return true;
  for (let index = 0; index < segments.length - 1; index++) {
    if (
      (segments[index] === ".codebase-index"
        || segments[index] === ".opencode"
        || segments[index] === ".claude")
      && (segments[index + 1] === "index" || segments[index + 1] === "history")
    ) {
      return true;
    }
  }
  return false;
}

function isProtectedPath(candidatePath: string, projectRoot: string, protectedPaths: readonly string[]): boolean {
  if (!path.isAbsolute(candidatePath)) return true;
  const lexicalRoot = path.resolve(projectRoot);
  const lexicalCandidate = path.resolve(candidatePath);
  if (!isWithinPath(lexicalRoot, lexicalCandidate)) return true;
  if (hasProtectedMetadataSegments(lexicalRoot)) return true;
  if (hasProtectedMetadataSegments(lexicalCandidate)) return true;
  if (hasProtectedMetadataSegments(path.relative(lexicalRoot, lexicalCandidate))) return true;

  const canonicalRoot = canonicalPath(projectRoot);
  const canonicalCandidate = canonicalPath(candidatePath);
  if (!isWithinPath(canonicalRoot, canonicalCandidate)) return true;
  if (hasProtectedMetadataSegments(canonicalRoot)) return true;
  if (hasProtectedMetadataSegments(canonicalCandidate)) return true;
  if (hasProtectedMetadataSegments(path.relative(canonicalRoot, canonicalCandidate))) return true;

  return protectedPaths.some((protectedPath) => {
    if (!path.isAbsolute(protectedPath)) return false;
    const canonicalProtected = canonicalPath(protectedPath);
    return isWithinPath(canonicalProtected, canonicalCandidate);
  });
}

function matchesAutomaticSelection(
  relativePath: string,
  options: PathFilterOptions,
): boolean {
  return matchesAnyGlob(relativePath, options.includeExcluded ?? []);
}

function canContainAutomaticSelection(
  relativePath: string,
  options: PathFilterOptions,
): boolean {
  return canContainPattern(relativePath, options.includeExcluded ?? []);
}

function isIndexFilteredFile(relativePath: string): boolean {
  const segments = relativePath.split("/").filter(Boolean);
  return segments.some((segment, index) => (
    isHiddenPathSegment(segment) || (index < segments.length - 1 && isBuildPathSegment(segment))
  ));
}

export function shouldTraverseDirectory(
  directoryPath: string,
  projectRoot: string,
  excludePatterns: string[],
  ignoreFilter: Ignore,
  includeIgnored: string[] = [],
  gitIgnoreFilter: Ignore = ignore(),
  options: PathFilterOptions = {},
): boolean {
  return directoryFilterReason(directoryPath, projectRoot, excludePatterns, ignoreFilter, includeIgnored, gitIgnoreFilter, options) === null;
}

function directoryFilterReason(
  directoryPath: string, projectRoot: string, excludePatterns: string[], ignoreFilter: Ignore,
  includeIgnored: string[], gitIgnoreFilter: Ignore, options: PathFilterOptions,
): FilterReason | null {
  if (isProtectedPath(directoryPath, projectRoot, options.protectedPaths ?? [])) return "protected";

  const relativePath = toPosixRelativePath(path.relative(projectRoot, directoryPath));
  if (!relativePath) return null;
  const purpose = options.purpose ?? "watch";
  const canContainSelected = canContainAutomaticSelection(relativePath, options);
  const defaultExcludes = isDefaultExcludePatterns(excludePatterns);
  if (matchesAnyGlob(relativePath, excludePatterns, "directory-or-ancestor")
    && !(defaultExcludes && canContainSelected)) {
    return defaultExcludes ? "defaultExclusion" : "configExclusion";
  }

  if (purpose === "watch" && isRestrictedDirectory(relativePath, "/")) return "defaultExclusion";
  const automaticallyFiltered = purpose === "index"
    ? relativePath.split("/").some((segment) => isHiddenPathSegment(segment) || isBuildPathSegment(segment))
    : isAlwaysFilteredPath(relativePath);
  if (automaticallyFiltered && !canContainSelected) return "defaultExclusion";

  const directoryKey = `${relativePath}/`;
  const gitIgnored = gitIgnoreFilter.ignores(directoryKey);
  const canContainGitSelection = canContainIncludeIgnored(relativePath, includeIgnored);
  if (gitIgnored && !canContainGitSelection) return "ignore";
  const traversableGitIgnoredDirectory = !isAlwaysFilteredPath(relativePath)
    && !isRestrictedDirectory(relativePath, "/")
    && gitIgnored
    && canContainGitSelection;
  if (ignoreFilter.ignores(directoryKey)
    && !canContainSelected
    && !traversableGitIgnoredDirectory) {
    return gitIgnored ? "ignore" : "defaultExclusion";
  }
  return null;
}

export function shouldIncludeFile(
  filePath: string,
  projectRoot: string,
  includePatterns: string[],
  excludePatterns: string[],
  ignoreFilter: Ignore,
  includeIgnored: string[] = [],
  gitIgnoreFilter: Ignore = ignore(),
  options: PathFilterOptions = {},
): boolean {
  return fileFilterReason(filePath, projectRoot, includePatterns, excludePatterns, ignoreFilter, includeIgnored, gitIgnoreFilter, options) === null;
}

function fileFilterReason(
  filePath: string, projectRoot: string, includePatterns: string[], excludePatterns: string[], ignoreFilter: Ignore,
  includeIgnored: string[], gitIgnoreFilter: Ignore, options: PathFilterOptions,
): FilterReason | "includeMismatch" | null {
  if (isProtectedPath(filePath, projectRoot, options.protectedPaths ?? [])) return "protected";
  const relativePath = toPosixRelativePath(path.relative(projectRoot, filePath));
  const selectedAutomaticPath = matchesAutomaticSelection(relativePath, options);
  const purpose = options.purpose ?? "watch";

  const excluded = patternExclusionReason(relativePath, excludePatterns, options, selectedAutomaticPath);
  if (excluded) return excluded;

  const automaticallyFiltered = purpose === "index"
    ? isIndexFilteredFile(relativePath)
    : isAlwaysFilteredPath(relativePath);
  if (automaticallyFiltered && !selectedAutomaticPath) {
    return "defaultExclusion";
  }

  const gitIgnored = gitIgnoreFilter.ignores(relativePath);
  if (gitIgnored && !matchesIncludeIgnored(relativePath, includeIgnored)) {
    return "ignore";
  }
  if (ignoreFilter.ignores(relativePath) && !selectedAutomaticPath) {
    if (!isIgnoredPathIncluded(relativePath, includeIgnored, ignoreFilter, gitIgnoreFilter)) {
      return gitIgnored ? "ignore" : "defaultExclusion";
    }
  }

  return matchesAnyGlob(relativePath, includePatterns) ? null : "includeMismatch";
}

export interface WalkOptions extends PathFilterOptions {
  collectDiscovery?: boolean;
  /** Optional stored-path identity for multi-root diagnostics; never emitted. */
  discoveryFileKey?: (filePath: string) => string;
  maxDepth: number;
  maxFilesPerDirectory: number;
  signal?: AbortSignal;
  heartbeat?: () => void | Promise<void>;
}

export async function* walkDirectory(
  dir: string,
  projectRoot: string,
  includePatterns: string[],
  excludePatterns: string[],
  ignoreFilter: Ignore,
  gitIgnoreFilter: Ignore,
  includeIgnored: string[],
  maxFileSize: number,
  skipped: SkippedFile[],
  options: WalkOptions,
  currentDepth: number = 0,
  counters?: DiscoveryRootCounters,
): AsyncGenerator<CollectedFile> {
  throwIfOperationAborted(options.signal);
  let entries;
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (counters) {
      if (currentDepth === 0) counters.unreadableRoots++;
      else counters.prunedDirectories.unreadable++;
    }
    throw error;
  }
  throwIfOperationAborted(options.signal);

  const filesInDir: Array<{ path: string; size: number }> = [];
  const subdirs: Array<{ fullPath: string; relativePath: string }> = [];

  for (const entry of entries) {
    throwIfOperationAborted(options.signal);
    await options.heartbeat?.();
    const fullPath = path.join(dir, entry.name);
    const relativePath = toPosixRelativePath(path.relative(projectRoot, fullPath));

    if (entry.isDirectory()) {
      if (counters) counters.enumeratedDirectories++;
      const reason = directoryFilterReason(
        fullPath,
        projectRoot,
        excludePatterns,
        ignoreFilter,
        includeIgnored,
        gitIgnoreFilter,
        options,
      );
      if (reason !== null) {
        if (counters) counters.prunedDirectories[reason]++;
        const canContainSelected = canContainAutomaticSelection(relativePath, options);
        const hardFilteredDirectory = relativePath.split("/").some(
          (segment) => isHiddenPathSegment(segment) || isBuildPathSegment(segment),
        );
        if (hardFilteredDirectory && !canContainSelected) {
          skipped.push({ path: relativePath, reason: "excluded" });
          continue;
        }

        const directoryKey = `${relativePath}/`;
        const gitIgnored = gitIgnoreFilter.ignores(directoryKey);
        const canContainGitSelection = canContainIncludeIgnored(relativePath, includeIgnored);
        const automaticBypass = canContainSelected && (!gitIgnored || canContainGitSelection);
        const legacyGitTraversal = !isAlwaysFilteredPath(relativePath)
          && !isRestrictedDirectory(relativePath, "/")
          && gitIgnored
          && canContainGitSelection;
        if (ignoreFilter.ignores(directoryKey) && !automaticBypass && !legacyGitTraversal) {
          continue;
        }

        skipped.push({ path: relativePath, reason: "excluded" });
        continue;
      }
      subdirs.push({ fullPath, relativePath });
    } else if (entry.isFile()) {
      if (counters) counters.enumeratedFiles++;
      const reason = fileFilterReason(
        fullPath,
        projectRoot,
        includePatterns,
        excludePatterns,
        ignoreFilter,
        includeIgnored,
        gitIgnoreFilter,
        options,
      );
      const included = reason === null;
      // Legacy skipped entries have different precedence; report the first admission filter instead.
      const selectedAutomaticPath = matchesAutomaticSelection(relativePath, options);
      if (!included && isIndexFilteredFile(relativePath) && !selectedAutomaticPath) {
        if (counters) counters.rejectedFiles[reason]++;
        continue;
      }

      const gitIgnored = gitIgnoreFilter.ignores(relativePath);
      if (!included && gitIgnored && !matchesIncludeIgnored(relativePath, includeIgnored)) {
        if (counters) counters.rejectedFiles[reason]++;
        skipped.push({ path: relativePath, reason: "gitignore" });
        continue;
      }
      if (!included
        && ignoreFilter.ignores(relativePath)
        && !selectedAutomaticPath
        && !isIgnoredPathIncluded(relativePath, includeIgnored, ignoreFilter, gitIgnoreFilter)) {
        if (counters) counters.rejectedFiles[reason]++;
        skipped.push({ path: relativePath, reason: "gitignore" });
        continue;
      }

      let stat;
      try {
        stat = await fsPromises.stat(fullPath);
      } catch (error) {
        if (counters) counters.rejectedFiles.unreadable++;
        throw error;
      }
      if (counters && reason !== null) counters.rejectedFiles[reason]++;
      if (stat.size > maxFileSize) {
        if (counters && included) counters.rejectedFiles.size++;
        skipped.push({ path: relativePath, reason: "too_large" });
        continue;
      }

      if (included) {
        filesInDir.push({ path: fullPath, size: stat.size });
      } else if (isExcludedByPatterns(relativePath, excludePatterns, options)
        || isProtectedPath(fullPath, projectRoot, options.protectedPaths ?? [])) {
        skipped.push({ path: relativePath, reason: "excluded" });
      }
    }
  }

  filesInDir.sort((a, b) => a.size - b.size);
  const limitedFiles = filesInDir.slice(0, options.maxFilesPerDirectory);
  for (const f of limitedFiles) {
    throwIfOperationAborted(options.signal);
    await options.heartbeat?.();
    yield f;
  }
  for (let i = options.maxFilesPerDirectory; i < filesInDir.length; i++) {
    if (counters) counters.rejectedFiles.dirCap++;
    skipped.push({ path: toPosixRelativePath(path.relative(projectRoot, filesInDir[i].path)), reason: "excluded" });
  }

  const canRecurse = options.maxDepth === -1 || currentDepth < options.maxDepth;
  if (canRecurse) {
    for (const sub of subdirs) {
      throwIfOperationAborted(options.signal);
      yield* walkDirectory(
        sub.fullPath,
        projectRoot,
        includePatterns,
        excludePatterns,
        ignoreFilter,
        gitIgnoreFilter,
        includeIgnored,
        maxFileSize,
        skipped,
        options,
        currentDepth + 1,
        counters,
      );
    }
  } else if (counters) counters.prunedDirectories.depth += subdirs.length;
}

export async function collectFiles(
  projectRoot: string,
  includePatterns: string[],
  excludePatterns: string[],
  maxFileSize: number,
  additionalRoots?: string[],
  walkOptions?: WalkOptions,
  includeIgnored: string[] = [],
): Promise<CollectFilesResult> {
  const opts: WalkOptions = {
    maxDepth: -1,
    maxFilesPerDirectory: 100,
    ...walkOptions,
    purpose: "index",
  };
  const ignoreFilter = createIgnoreFilter(projectRoot);
  const gitIgnoreFilter = createGitIgnoreFilter(projectRoot);
  const files: CollectedFile[] = [];
  const skipped: SkippedFile[] = [];
  const discovery: DiscoveryCounters | undefined = opts.collectDiscovery ? { roots: [] } : undefined;
  const primary = discovery && startRoot(discovery, "primary");
  // Reuse the paths already needed for collection. No overlap set for a single root or an unmeasured scan.
  const seen = discovery && additionalRoots?.length ? new Map<string, DiscoverySourceRoot>() : undefined;
  function recordAdmission(file: CollectedFile, root: DiscoveryRootCounters, source: DiscoverySourceRoot): void {
    if (seen) {
      const key = opts.discoveryFileKey?.(file.path) ?? file.path;
      const first = seen.get(key);
      if (first !== undefined) {
        root.overlapFiles++;
        file.sourceRoot = first;
        return;
      }
      seen.set(key, source);
    }
    root.admittedFiles++;
    file.sourceRoot = source;
  }

  for await (const file of walkDirectory(
    projectRoot,
    projectRoot,
    includePatterns,
    excludePatterns,
    ignoreFilter,
    gitIgnoreFilter,
    includeIgnored,
    maxFileSize,
    skipped,
    opts,
    0,
    primary,
  )) {
    throwIfOperationAborted(opts.signal);
    await opts.heartbeat?.();
    files.push(file);
    if (primary) recordAdmission(file, primary, "primary");
  }

  if (additionalRoots && additionalRoots.length > 0) {
    const normalizedRoots = new Set<string>();
    for (const kbRoot of additionalRoots) {
      throwIfOperationAborted(opts.signal);
      const resolved = path.normalize(
        path.isAbsolute(kbRoot) ? kbRoot : path.resolve(projectRoot, kbRoot)
      );
      normalizedRoots.add(resolved);
    }

    for (const resolvedKbRoot of normalizedRoots) {
      throwIfOperationAborted(opts.signal);
      const kb = discovery && startRoot(discovery, "kb");
      const source: DiscoverySourceRoot | undefined = kb && `kb-${kb.ordinal}`;
      let walking = false;
      try {
        const stat = await fsPromises.stat(resolvedKbRoot);
        if (!stat.isDirectory()) {
          if (kb) kb.nonDirectoryRoots++;
          skipped.push({ path: resolvedKbRoot, reason: "excluded" });
          continue;
        }
        const kbIgnoreFilter = createIgnoreFilter(resolvedKbRoot);
        const kbGitIgnoreFilter = createGitIgnoreFilter(resolvedKbRoot);
        walking = true;
        for await (const file of walkDirectory(
          resolvedKbRoot,
          resolvedKbRoot,
          includePatterns,
          excludePatterns,
          kbIgnoreFilter,
          kbGitIgnoreFilter,
          [],
          maxFileSize,
          skipped,
          opts,
          0,
          kb,
        )) {
          throwIfOperationAborted(opts.signal);
          await opts.heartbeat?.();
          files.push(file);
          if (kb && source) recordAdmission(file, kb, source);
        }
      } catch (error) {
        if (isOperationInterruption(error)) throw error;
        throwIfOperationAborted(opts.signal);
        if (kb && !walking) kb.unreadableRoots++;
        skipped.push({ path: resolvedKbRoot, reason: "excluded" });
      }
    }
  }

  return discovery ? { files, skipped, discovery } : { files, skipped };
}

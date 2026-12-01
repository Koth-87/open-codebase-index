import type { DiscoveryCounters, DiscoverySourceRoot } from "../utils/files.js";
import * as path from "node:path";

function emptySummary() {
  return { preparedFiles: 0, preparedUnits: 0, embeddingParts: 0, estimatedInputTokens: 0 };
}
type Summary = ReturnType<typeof emptySummary>;

function emptyPreparation() {
  return { ...emptySummary(), readFailures: 0, unsupportedEncodingFiles: 0, parseFailures: 0, zeroParserOutputFiles: 0,
    zeroPreparedFiles: 0, parserOutputChunks: 0, markupFilesWithNativeCap: 0, textFallbackFiles: 0,
    csharpDeclarationFiles: 0, csharpOutputUnits: 0, csharpSelectedUnits: 0, csharpSplitDeclarations: 0, csharpSplitUnits: 0,
    xmlMatchedBoundaries: 0, xmlSplitUnits: 0, xmlSelectedUnits: 0, xmlOmittedUnits: 0,
    fallbackInputChunks: 0, fallbackOutputChunks: 0, semanticFilteredChunks: 0, sampledOutChunks: 0, duplicateChunks: 0 };
}

function emptyRun() {
  return { unchangedFiles: 0, unchangedFileChunks: 0, unchangedPreparedChunks: 0, durableCacheChunks: 0,
    providerCompletedChunks: 0, providerReportedTokens: 0, locallyEstimatedTokens: 0, unknownOriginTokens: 0,
    requestAttempts: 0, requestRetries: 0,
    recoveryChunks: 0, failedChunks: 0 };
}

export interface CorpusDiagnostics {
  scope: "clean-corpus" | "actual-run";
  discovery: DiscoveryCounters;
  preparation: ReturnType<typeof emptyPreparation>;
  byFileType: Record<string, Summary>;
  byLanguage: Record<string, Summary>;
  bySourceRoot: Record<string, Summary>;
  run?: ReturnType<typeof emptyRun>;
}

export function createCorpusDiagnostics(scope: CorpusDiagnostics["scope"], discovery: CorpusDiagnostics["discovery"]): CorpusDiagnostics {
  return { scope, discovery, preparation: emptyPreparation(), byFileType: {}, byLanguage: {}, bySourceRoot: {},
    ...(scope === "actual-run" ? { run: emptyRun() } : {}) };
}

// Never use a user-controlled extension or parser label as an aggregate key.
const FILE_TYPES = new Set("ts mts cts tsx js mjs cjs jsx py pyi rs swift go kt kts java cs rb c h cpp cc cxx hpp hxx metal json toml yaml yml sh bash zsh md mdx html htm txt php inc zig gd m xml svg cls trigger pdf".split(" "));
const LANGUAGES = new Set("typescript tsx javascript jsx python rust swift go kotlin java csharp ruby c cpp metal json toml yaml bash markdown html text php zig gdscript matlab xml svg apex pdf".split(" "));

export function documentSummaries(diagnostics: CorpusDiagnostics, file: string, language: string | undefined, root: DiscoverySourceRoot): Summary[] {
  const extension = path.extname(file).slice(1).toLowerCase();
  return [diagnostics.preparation,
    diagnostics.byFileType[FILE_TYPES.has(extension) ? extension : "other"] ??= emptySummary(),
    diagnostics.byLanguage[language && LANGUAGES.has(language) ? language : "other"] ??= emptySummary(),
    diagnostics.bySourceRoot[root] ??= emptySummary()];
}

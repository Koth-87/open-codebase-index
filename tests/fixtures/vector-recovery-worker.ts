// Child process for vector publication recovery tests.
//
// The worker patches filesystem and native-wrapper prototypes before the
// production modules load, then runs one index. Fault actions are selected by
// TEST_ACTION and never touch production code:
//
//   none                 ordinary index (control)
//   kill-after-commit    SIGKILL immediately after the publication transaction commits
//   kill-between-renames SIGKILL after the live vector file is renamed, before its metadata
//   fail-metadata        throw on the completion metadata write before the publication commits
//   fail-commit          throw from the publication commit before it commits
//   fail-cleanup         throw from the first backup cleanup after the publication commit
//   fail-second-rename   throw between the live vector and metadata renames
//   ebusy-once           one EBUSY on the live vector rename, then allow the retry
//   ebusy-exhausted      EBUSY on every live vector rename until the retry budget is spent
//   interrupt-checkpoint throw from the metadata write of the second checkpoint
//
// TEST_MARKER receives a JSON receipt. Kill actions write it before terminating.
import { createHash } from "node:crypto";
import fs from "node:fs";
import type { PathLike, RmOptions } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";

const projectRoot = process.env.TEST_PROJECT_ROOT;
const indexPath = process.env.TEST_INDEX_PATH;
const model = process.env.TEST_MODEL;
const scope = process.env.TEST_SCOPE === "project" ? "project" : "global";
const mode = process.env.TEST_MODE === "structural" ? "structural" : "hybrid";
const action = process.env.TEST_ACTION ?? "none";
const markerPath = process.env.TEST_MARKER;
const checkpointInterval = process.env.TEST_CHECKPOINT_INTERVAL === undefined
  ? undefined
  : Number.parseInt(process.env.TEST_CHECKPOINT_INTERVAL, 10);

if (!projectRoot || !indexPath || !model || !markerPath) {
  throw new Error("vector recovery worker environment is incomplete");
}

function writeMarker(value: Record<string, unknown>): void {
  fs.writeFileSync(markerPath!, JSON.stringify(value));
}

function kill(boundary: string, extra: Record<string, unknown>): never {
  writeMarker({ action, boundary, ...extra });
  fs.writeSync(1, `vector-recovery-kill ${boundary}\n`);
  process.kill(process.pid, "SIGKILL");
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    // Wait for the signal to terminate this process.
  }
  throw new Error(`SIGKILL returned for ${boundary}`);
}

function transientError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = "EBUSY";
  return error;
}

function errorText(error: unknown): string {
  if (error instanceof AggregateError) {
    return [error.message, ...error.errors.map(errorText)].join(" | ");
  }
  return String(error);
}

globalThis.fetch = async (_url, init) => {
  const { input } = JSON.parse(String(init?.body)) as { input: string[] };
  return Response.json({
    data: input.map((text) => {
      const digest = createHash("sha256").update(text).digest();
      return { embedding: Array.from({ length: 8 }, (_, i) => (digest[i]! + 1) / 256) };
    }),
    usage: { total_tokens: input.length },
  });
};

const native = await import("../../src/native/index.js");
const { Database, VectorStore } = native;

const liveVectorPath = path.resolve(indexPath, "vectors");
const liveMetadataPath = path.resolve(indexPath, "vectors.meta.json");
const publicationTempPrefix = "vectors-publish-backup.tmp.";
const publicationBackupName = "vectors-publish-backup";

let vectorsSaved = 0;
let publicationCommitted = false;
let liveVectorRenames = 0;
let ebusyThrows = 0;
let renameFaultThrown = false;
let cleanupFaultThrown = false;

function isPublicationTemp(pathValue: string): boolean {
  return path.basename(path.dirname(pathValue)).startsWith(publicationTempPrefix);
}

function isBackupPath(pathValue: string): boolean {
  const base = path.basename(pathValue);
  return base === publicationBackupName || base.startsWith(publicationTempPrefix);
}

const originalRenameSync = fs.renameSync;
fs.renameSync = ((source: PathLike, destination: PathLike): void => {
  const sourcePath = path.resolve(String(source));
  const destinationPath = path.resolve(String(destination));
  const isLiveVectorRename = destinationPath === liveVectorPath && isPublicationTemp(sourcePath);
  const isLiveMetadataRename = destinationPath === liveMetadataPath && isPublicationTemp(sourcePath);

  if (isLiveVectorRename) {
    if (action === "ebusy-once" && ebusyThrows === 0) {
      ebusyThrows += 1;
      throw transientError("fixture-ebusy");
    }
    if (action === "ebusy-exhausted" && ebusyThrows < 5) {
      ebusyThrows += 1;
      throw transientError("fixture-ebusy");
    }
    liveVectorRenames += 1;
    if (action === "kill-between-renames") {
      originalRenameSync(source, destination);
      kill("between-vector-renames", { vectorsSaved, publicationCommitted });
    }
  }

  if (isLiveMetadataRename && action === "fail-second-rename" && !renameFaultThrown) {
    renameFaultThrown = true;
    throw new Error("fixture-second-rename-failure");
  }

  if (action === "fail-cleanup" && publicationCommitted && !cleanupFaultThrown && isBackupPath(sourcePath)) {
    cleanupFaultThrown = true;
    throw new Error("fixture-cleanup-failure");
  }

  return originalRenameSync(source, destination);
}) as typeof fs.renameSync;

const originalRmSync = fs.rmSync;
fs.rmSync = ((target: PathLike, options?: RmOptions): void => {
  const targetPath = path.resolve(String(target));
  if (action === "fail-cleanup" && publicationCommitted && !cleanupFaultThrown && isBackupPath(targetPath)) {
    cleanupFaultThrown = true;
    throw new Error("fixture-cleanup-failure");
  }
  return originalRmSync(target, options);
}) as typeof fs.rmSync;

const originalUnlinkSync = fs.unlinkSync;
fs.unlinkSync = ((target: PathLike): void => {
  const targetPath = path.resolve(String(target));
  if (action === "fail-cleanup" && publicationCommitted && !cleanupFaultThrown && isBackupPath(targetPath)) {
    cleanupFaultThrown = true;
    throw new Error("fixture-cleanup-failure");
  }
  return originalUnlinkSync(target);
}) as typeof fs.unlinkSync;

// Make the patched CJS exports visible to the production modules' named ESM
// imports before those modules load.
syncBuiltinESMExports();

const originalSaveTo = VectorStore.prototype.saveTo;
VectorStore.prototype.saveTo = function trackSaveTo(
  this: InstanceType<typeof VectorStore>,
  indexTarget: string,
  metadataTarget: string,
): void {
  originalSaveTo.call(this, indexTarget, metadataTarget);
  vectorsSaved += 1;
};

const originalCommit = Database.prototype.commitWriteTransaction;
Database.prototype.commitWriteTransaction = function trackCommit(this: InstanceType<typeof Database>): void {
  if (action === "fail-commit" && vectorsSaved > 0 && !publicationCommitted) {
    throw new Error("fixture-commit-failure");
  }
  originalCommit.call(this);
  if (vectorsSaved > 0 && !publicationCommitted) {
    publicationCommitted = true;
    if (action === "kill-after-commit") {
      kill("after-publication-commit", { vectorsSaved, publicationCommitted });
    }
  }
};

const originalSetMetadata = Database.prototype.setMetadata;
Database.prototype.setMetadata = function trackMetadata(
  this: InstanceType<typeof Database>,
  key: string,
  value: string,
): void {
  if (action === "fail-metadata" && key === "index.updatedAt") {
    throw new Error("fixture-metadata-failure");
  }
  if (action === "interrupt-checkpoint" && vectorsSaved === 2 && key === "index.hybridPublication") {
    throw new Error("fixture-checkpoint-interruption");
  }
  return originalSetMetadata.call(this, key, value);
};

const { parseConfig } = await import("../../src/config/schema.js");
const { Indexer } = await import("../../src/indexer/index.js");

const indexer = new Indexer(projectRoot, parseConfig({
  scope,
  embeddingProvider: "custom",
  customProvider: {
    baseUrl: "http://localhost:11434/v1",
    model,
    dimensions: 8,
    concurrency: 1,
    requestIntervalMs: 0,
  },
  indexing: {
    mode,
    watchFiles: false,
    requireProjectMarker: false,
    autoGc: false,
    retries: 0,
    gitBlame: { enabled: false },
  },
  include: ["**/*.ts"],
  exclude: [],
}), "jcode", {
  indexPath,
  ...(checkpointInterval === undefined ? {} : {
    checkpointIntervalChunks: checkpointInterval,
    fileBatchLimits: { maxFiles: 1, maxBytes: 8 * 1024 * 1024 },
  }),
});

let failure: unknown;
try {
  await indexer.index();
} catch (error) {
  failure = error;
}

let closeFailure: unknown;
try {
  await indexer.close();
} catch (error) {
  closeFailure = error;
}

writeMarker({
  action,
  result: failure === undefined ? "ok" : "error",
  message: failure === undefined ? undefined : errorText(failure),
  closeMessage: closeFailure === undefined ? undefined : errorText(closeFailure),
  vectorsSaved,
  publicationCommitted,
  liveVectorRenames,
  ebusyThrows,
  renameFaultThrown,
  cleanupFaultThrown,
});

process.exit(failure === undefined ? 0 : 2);

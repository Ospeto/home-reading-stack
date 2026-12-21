import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
// @ts-ignore
import zlib from "node:zlib";
import {
  searchUniversalMetadata,
  applyMetadataToCalibre,
  extractSeries as scraperExtractSeries,
  isCommentsEmpty,
  sanitizeSynopsis,
  extractEpubDescription,
  autoEnrichBookSynopsis,
  isSameBookAsync,
  extractVolumeNumber,
  isAllowedCoverUrl,
  normalizeAuthorForDedup,
  isJunkAuthor,
  listMetadataProviders,
  getMetadataProviderRegistry,
} from "./scraper";
import {
  isArchiveFile,
  unpackArchive,
  MAX_ARCHIVE_SIZE_BYTES,
} from "./archive";
import {
  ingestArticleFromUrl,
  ingestRawText,
  generateTypographicCover,
  validateArticleUrl,
} from "./article";
import { parseObsidianUri } from "./obsidian";
import { generateOpdsFeed, rewriteOpdsXml } from "./opds";
import { buildLibraryGroups } from "./library-groups";
import {
  KOPLUGIN_VERSION,
  generateKoplugin,
  kopluginDownloadHeaders,
  resolveApiKeyFromEnv,
  resolvePluginBaseUrl,
} from "./koplugin";
import {
  isWanRequest,
  authenticateRequest,
  AuthenticateRequestOptions,
  requiredScopeForRequest,
  isAllowedOrigin,
  validateOriginAndCsrf,
  validateUrlForSSRF,
  safeFetchWithSsrf,
  validateIntegerId,
  validateBookFormat,
  isCanonicalEpub,
  validateEpubContent,
  sanitizeErrorMessage,
  cleanString,
  extractEpubMetadata,
} from "./security";
import { getJobQueue, DurableJobQueue } from "./jobs";
import {
  getSource,
  listSources,
  enabledNovelSources,
  type Source,
  type SourcePage,
  type SourceBook,
} from "./source-registry";
import {
  downloadSourceEpub,
  assertTrustedSourceUrl,
  SOURCE_FEED_TIMEOUT_MS,
  SOURCE_FEED_MAX_ITEMS,
  SOURCE_FEED_CACHE_TTL_MS,
  SOURCE_QUERY_MAX_LENGTH,
  SOURCE_KEY_MAX_LENGTH,
} from "./source-import";
import { generateMetadataFilename, buildContentDisposition } from "./filename";
import {
  syncObsidian,
  extractHighlightsFromLua,
  type HighlightEntry,
} from "../scripts/sync-obsidian";
import {
  evaluateJunkGate,
  moveToQuarantine,
  extractSeriesWithJev,
  cleanAuthorWithJev,
  resolveBookLanguageAndTags,
  classifyBookSourceCategoryDeterministic,
  containsBurmese,
} from "./jev-shelf";
import {
  isLnoriUrl,
  parseLnoriUrl,
  ingestLnoriSeries,
  type LnoriProgressEvent,
} from "./lnori";
import {
  isElscioneUrl,
  parseElscioneUrl,
  ingestElscioneSeries,
  cleanAndNormalizeNovelUrl,
} from "./elscione";
import {
  getDiscoverNovels,
  getDiscoverNovelById,
  stripEmojis,
  REAL_ELSCIONE_FOLDERS,
  setCachedSourceInventory,
  invalidateDiscoverFeedCache,
  invalidateNovelAuditCache,
  type VerifiedSourceInventory,
} from "./discover";
import { alertConfig, createTracker } from "./latest";
import { isJoplinRoute, handleJoplinRequest } from "./joplin";
import {
  initHighlightsTable,
  getHighlightsForBook,
  getHighlightsByTitle,
  getHighlightCounts,
  ensureBookHighlightsIndexed,
  batchUpsertHighlights,
  deleteHighlightsForBook,
  cleanQuoteText,
  invalidateHighlightCountsCache,
  type HighlightRecord,
} from "./highlights";
import { openSqliteForStartup } from "./sqlite-open";
import { evaluateLibraryStartupGate, formatStartupGateMessage } from "./library-preflight";
import {
  annotationSummary,
  deleteAnnotation,
  getAnnotationById,
  normalizePage,
  queryAnnotations,
  resolveSource,
  upsertAnnotation,
} from "./annotation-store";
import {
  exportAnnotations,
  isAnnotationExportFormat,
} from "./annotation-export";
import {
  buildReadingStatsPayload,
  getReadingGoal,
  normalizePercentage,
  queryKosyncRecords,
  setReadingGoal,
} from "./reading-stats";

export { invalidateHighlightCountsCache };
import {
  getKindleStatus,
  getKindleProgress,
  tryAcquireKindleSyncLock,
  releaseKindleSyncLock,
  isKindleSyncCancelled,
  isKindleLocked,
  previewKindleSync,
  syncAllBooksToKindle,
  syncSingleBookToKindle,
  cancelKindleSync,
  ejectKindleVolume,
  detectKindleVolume,
  cleanKindleDeviceDuplicatesAsync,
  setActiveKindleProgress,
  resolveKindleBooksDir,
} from "./kindle";
import {
  getSsdBackupStatus,
  saveSsdBackupConfig,
  updateLaunchAgentSchedule,
  performSsdBackup,
  validateScheduleTime,
  validateTargetDirectory,
} from "./ssd-backup";

declare const Bun: any;

export interface ServerDependencies {
  ingestArticleFromUrl?: typeof ingestArticleFromUrl;
  ingestRawText?: typeof ingestRawText;
  ingestLnoriSeries?: (
    url: string,
    onProgress?: (event: LnoriProgressEvent) => Promise<void> | void,
    dependencies?: any,
  ) => Promise<any>;
  ingestElscioneSeries?: (
    url: string,
    onProgress?: (event: any) => Promise<void> | void,
    dependencies?: any,
  ) => Promise<any>;
  getCalibreBooks?: (forceFresh?: boolean) => any;
  searchUniversalMetadata?: typeof searchUniversalMetadata;
  applyMetadataToCalibre?: typeof applyMetadataToCalibre;
  detectKindleVolume?: (volumesDir?: string) => string | null;
  cleanKindleDeviceDuplicates?: (
    mountPath: string,
    options?: { useJev?: boolean; groups?: any[] },
  ) =>
    | { cleanedCount: number; bytesFreed: number; duplicates?: any[] }
    | Promise<{ cleanedCount: number; bytesFreed: number; duplicates?: any[] }>;
  cleanKindleDeviceDuplicatesAsync?: (
    mountPath: string,
    options?: { useJev?: boolean; groups?: any[] },
  ) => Promise<{ cleanedCount: number; bytesFreed: number; duplicates?: any[] }>;
  enqueueLnoriJob?: (url: string, force?: boolean) => { jobId: number; runId: string };
  enqueueElscioneJob?: (url: string, force?: boolean) => { jobId: number; runId: string };
  latestTracker?: Pick<ReturnType<typeof createTracker>, "read">;
  getDiscoverNovels?: typeof getDiscoverNovels;
  getDiscoverNovelById?: typeof getDiscoverNovelById;
  getDiscoverProgress?: (jobId: string | number) => DiscoverJobProgress | null;
  getActiveDiscoverJobs?: () => DiscoverJobProgress[];
  resolveSourceVolumes?: (
    url: string,
    source: "elscione" | "lnori",
  ) => Promise<VerifiedSourceInventory | null> | VerifiedSourceInventory | null;
  sourceImporter?: (source: Source, key: string) => Promise<any>;
  sourceFeedTimeoutMs?: number;
  sourceFeedMaxItems?: number;
}

export interface DiscoverJobProgress {
  success: boolean;
  jobId: number;
  runId?: string;
  targetUrl?: string;
  source?: "lnori" | "elscione";
  novelId?: string;
  title?: string;
  phase: "queued" | "downloading" | "processing" | "complete" | "error";
  percent: number;
  currentVolume?: string;
  volumesCompleted: number;
  totalVolumes: number;
  statusText?: string;
  summary?: string;
  importedCount?: number;
  duplicateCount?: number;
  skippedCount?: number;
  skippedErrors?: number;
  failedVolumes?: any[];
  data?: any;
  error?: string;
}

export interface RegisteredDiscoverJob {
  jobId: number;
  runId: string;
  source: "lnori" | "elscione";
  targetUrl: string;
  novelId?: string;
  title?: string;
  createdAt: number;
}

const discoverJobRegistry = new Map<number, RegisteredDiscoverJob>();
const MAX_DISCOVER_REGISTRY_SIZE = 200;

export function registerDiscoverJob(
  jobId: number,
  runId: string,
  source: "lnori" | "elscione",
  targetUrl: string,
  novelId?: string,
  title?: string,
): void {
  const normalizedUrl = cleanAndNormalizeNovelUrl(targetUrl);
  const cleanNovelId =
    novelId && typeof novelId === "string"
      ? stripEmojis(novelId.trim().slice(0, 128))
      : undefined;
  const cleanTitle =
    title && typeof title === "string"
      ? stripEmojis(title.trim().slice(0, 256))
      : undefined;

  const existing = discoverJobRegistry.get(jobId);
  discoverJobRegistry.set(jobId, {
    jobId,
    runId,
    source,
    targetUrl: normalizedUrl,
    novelId: cleanNovelId ?? existing?.novelId,
    title: cleanTitle ?? existing?.title,
    createdAt: existing?.createdAt ?? Date.now(),
  });
  if (discoverJobRegistry.size > MAX_DISCOVER_REGISTRY_SIZE) {
    const oldestKey = discoverJobRegistry.keys().next().value;
    if (oldestKey !== undefined) {
      discoverJobRegistry.delete(oldestKey);
    }
  }
}

export function getDiscoverJobProgress(
  rawJobId: string | number,
): DiscoverJobProgress | null {
  if (serverDependencies.getDiscoverProgress) {
    const custom = serverDependencies.getDiscoverProgress(rawJobId);
    if (custom) return custom;
  }

  const rawStr = String(rawJobId ?? "").trim();
  if (!rawStr) return null;

  const parsedNumeric =
    typeof rawJobId === "number" ? rawJobId : parseInt(rawStr, 10);
  let cleanJobId = Number.isFinite(parsedNumeric)
    ? parsedNumeric
    : parseInt(rawStr.replace(/\D+/g, ""), 10) || 0;

  // 1. Lookup in discoverJobRegistry
  let registered = discoverJobRegistry.get(cleanJobId);
  if (!registered && rawStr) {
    for (const reg of discoverJobRegistry.values()) {
      if (reg.runId === rawStr || (reg.novelId && reg.novelId === rawStr)) {
        registered = reg;
        if (cleanJobId === 0) {
          cleanJobId = reg.jobId;
        }
        break;
      }
    }
  }
  const runId = registered?.runId;
  const targetUrl = registered?.targetUrl;

  const decorateWithRegistered = (
    progress: DiscoverJobProgress,
  ): DiscoverJobProgress => {
    if (registered) {
      if (!progress.runId && registered.runId) progress.runId = registered.runId;
      if (!progress.targetUrl && registered.targetUrl)
        progress.targetUrl = registered.targetUrl;
      if (!progress.source && registered.source)
        progress.source = registered.source;
      if (!progress.novelId && registered.novelId)
        progress.novelId = registered.novelId;
      if (!progress.title && registered.title)
        progress.title = registered.title;
    }
    return progress;
  };

  const matchesId = (
    idToCheck?: string | null,
    urlToCheck?: string | null,
  ): boolean => {
    if (!idToCheck && !urlToCheck) return false;
    if (idToCheck) {
      if (runId && idToCheck === runId) return true;
      if (idToCheck === rawStr) return true;
      if (cleanJobId > 0) {
        if (
          idToCheck === String(cleanJobId) ||
          idToCheck.startsWith(`lnori-${cleanJobId}-`) ||
          idToCheck.startsWith(`elscione-${cleanJobId}-`) ||
          idToCheck.startsWith(`job-${cleanJobId}-`) ||
          idToCheck === `lnori-${cleanJobId}` ||
          idToCheck === `elscione-${cleanJobId}`
        ) {
          return true;
        }
      }
    }
    if (targetUrl && urlToCheck && areMatchingNovelUrls(targetUrl, urlToCheck)) {
      return true;
    }
    return false;
  };

  // 2. Check any in-flight task, not just the run occupying the display slot: a second ingest
  // must not hide the first one's progress from its own poller.
  let runningState: ActiveLnoriState | null = null;
  if (
    activeLnoriState.active &&
    matchesId(activeLnoriState.runId, activeLnoriState.targetUrl)
  ) {
    runningState = activeLnoriState;
  } else {
    for (const state of lnoriRunStates.values()) {
      if (state.active && matchesId(state.runId, state.targetUrl)) {
        runningState = state;
        break;
      }
    }
  }
  if (runningState) {
    const running = runningState;
    let phase: "queued" | "downloading" | "processing" | "complete" | "error" =
      "processing";
    const rawPhase = running.phase as string;
    const action = running.data?.action;
    if (
      rawPhase === "downloading" ||
      rawPhase === "volume" ||
      action === "downloading"
    ) {
      phase = "downloading";
    } else if (rawPhase === "complete") {
      phase = "complete";
    } else if (rawPhase === "error") {
      phase = "error";
    } else if (rawPhase === "idle") {
      phase = "queued";
    } else {
      phase = "processing";
    }

    const volumesCompleted = running.index || 0;
    const totalVolumes = running.total || 0;
    let percent = 0;
    if (phase === "complete") {
      percent = 100;
    } else if (phase === "error") {
      percent = 0;
    } else if (totalVolumes > 0) {
      percent = Math.min(
        99,
        Math.round((volumesCompleted / totalVolumes) * 100),
      );
    } else {
      percent = 10;
    }

    const res: DiscoverJobProgress = {
      success: true,
      jobId: cleanJobId,
      runId: running.runId || undefined,
      targetUrl: running.targetUrl || undefined,
      source: running.targetUrl
        ? isElscioneUrl(running.targetUrl)
          ? "elscione"
          : "lnori"
        : undefined,
      phase,
      percent,
      volumesCompleted,
      totalVolumes,
      statusText: running.status || undefined,
      summary: running.status || undefined,
    };
    if (running.volumeTitle) {
      res.currentVolume = stripEmojis(running.volumeTitle);
    }
    if (phase === "error") {
      res.error = stripEmojis(
        running.error || running.status || "Ingestion error",
      );
    }
    return decorateWithRegistered(res);
  }

  // 3. Check queued items in lnoriQueue
  const queued = lnoriQueue.find((item) => matchesId(item.id, item.targetUrl));
  if (queued) {
    const res: DiscoverJobProgress = {
      success: true,
      jobId: cleanJobId,
      runId: queued.id || undefined,
      targetUrl: queued.targetUrl || undefined,
      source: queued.targetUrl
        ? isElscioneUrl(queued.targetUrl)
          ? "elscione"
          : "lnori"
        : undefined,
      phase: "queued",
      percent: 0,
      volumesCompleted: 0,
      totalVolumes: 0,
    };
    return decorateWithRegistered(res);
  }

  // 4. Check completedLnoriJobs history buffer
  let completedState: ActiveLnoriState | undefined;
  if (runId && completedLnoriJobs.has(runId)) {
    completedState = completedLnoriJobs.get(runId);
  } else {
    for (const [key, state] of completedLnoriJobs.entries()) {
      if (
        matchesId(key, state.targetUrl) ||
        matchesId(state.runId, state.targetUrl)
      ) {
        completedState = state;
        break;
      }
    }
  }

  if (completedState) {
    const rawPhase = completedState.phase as string;
    const action = completedState.data?.action;
    const phase: "queued" | "downloading" | "processing" | "complete" | "error" =
      rawPhase === "error"
        ? "error"
        : rawPhase === "downloading" ||
          rawPhase === "volume" ||
          action === "downloading"
        ? "downloading"
        : "complete";

    const volumesCompleted =
      completedState.index ||
      completedState.total ||
      (phase === "complete" ? 1 : 0);
    const totalVolumes =
      completedState.total ||
      completedState.index ||
      (phase === "complete" ? 1 : 0);
    const percent = phase === "complete" ? 100 : phase === "error" ? 0 : 50;

    const completedData = completedState.completedData || completedState.data;
    const res: DiscoverJobProgress = {
      success: true,
      jobId: cleanJobId,
      runId: completedState.runId || undefined,
      targetUrl: completedState.targetUrl || undefined,
      source: completedState.targetUrl
        ? isElscioneUrl(completedState.targetUrl)
          ? "elscione"
          : "lnori"
        : undefined,
      phase,
      percent,
      volumesCompleted,
      totalVolumes,
      statusText: completedState.status || undefined,
      summary: completedState.status || undefined,
      importedCount: completedData?.importedCount,
      duplicateCount: completedData?.duplicateCount ?? completedData?.skippedCount,
      skippedCount: completedData?.skippedCount,
      skippedErrors: completedData?.skippedErrors,
      failedVolumes: completedData?.failedVolumes,
      data: completedData,
    };
    if (completedState.volumeTitle) {
      res.currentVolume = stripEmojis(completedState.volumeTitle);
    }
    if (phase === "error") {
      res.error = stripEmojis(
        completedState.error || completedState.status || "Ingestion failed",
      );
    }
    return decorateWithRegistered(res);
  }

  // 5. Check durable SQLite jobQueue (jobs.ts)
  try {
    const job =
      jobQueue.getJob(rawStr) ||
      (runId ? jobQueue.getJob(runId) : null) ||
      (cleanJobId > 0 ? jobQueue.getJob(`job_${cleanJobId}`) : null);

    if (job) {
      let phase: "queued" | "downloading" | "processing" | "complete" | "error" =
        "processing";
      let percent = 0;
      let volumesCompleted = 0;
      const totalVolumes = 1;

      if (job.status === "pending") {
        phase = "queued";
        percent = 0;
      } else if (job.status === "processing") {
        phase = "processing";
        percent = 50;
      } else if (job.status === "completed") {
        phase = "complete";
        percent = 100;
        volumesCompleted = 1;
      } else if (job.status === "failed") {
        phase = "error";
        percent = 0;
      }

      const res: DiscoverJobProgress = {
        success: true,
        jobId: cleanJobId,
        phase,
        percent,
        volumesCompleted,
        totalVolumes,
      };
      if (job.payload?.title || job.payload?.volumeTitle) {
        res.currentVolume = stripEmojis(
          job.payload.title || job.payload.volumeTitle,
        );
      }
      if (phase === "error") {
        res.error = stripEmojis(job.error || "Job failed");
      }
      return decorateWithRegistered(res);
    }
  } catch (err) {
    console.debug("[Discover] jobQueue lookup failed:", err);
  }

  // If a registered job still has live state anywhere - a run state, a durable queue row, or
  // nothing at all - report it as queued rather than 404ing a download that is genuinely waiting.
  // The 60s grace window only exists because the registry cannot otherwise tell a job that never
  // started from one that was pruned, so a live job of any age is now recognised explicitly.
  if (registered) {
    const liveRunState = runId ? lnoriRunStates.get(runId) : undefined;
    let liveDurable = false;
    if (!liveRunState) {
      try {
        const durable =
          (runId ? jobQueue.getJob(durableNovelJobId(runId)) : null) ||
          (runId ? jobQueue.getJob(runId) : null);
        liveDurable = Boolean(
          durable && (durable.status === "pending" || durable.status === "processing"),
        );
      } catch (err) {
        console.debug("[Discover] durable queue lookup failed:", err);
      }
    }
    if (liveRunState || liveDurable || Date.now() - registered.createdAt < 60_000) {
      return decorateWithRegistered({
        success: true,
        jobId: cleanJobId,
        phase: "queued",
        percent: 0,
        volumesCompleted: 0,
        totalVolumes: 0,
      });
    }
    // Nothing live knows this id, so the registration is genuinely orphaned: prune it.
    discoverJobRegistry.delete(cleanJobId);
  }

  return null;
}

export function getActiveDiscoverJobs(): DiscoverJobProgress[] {
  if (serverDependencies.getActiveDiscoverJobs) {
    return serverDependencies.getActiveDiscoverJobs();
  }

  const activeJobs: DiscoverJobProgress[] = [];
  const seenJobIds = new Set<number>();
  const toDelete: number[] = [];
  const registeredEntries = Array.from(discoverJobRegistry.entries());

  for (const [jobId, reg] of registeredEntries) {
    const progress = getDiscoverJobProgress(jobId);
    if (!progress) {
      if (Date.now() - reg.createdAt > 2 * 3600 * 1000) {
        toDelete.push(jobId);
      }
      continue;
    }

    if (progress.phase === "complete" || progress.phase === "error") {
      // Exclude terminal jobs from active listing without deleting their mapping
      continue;
    }

    seenJobIds.add(jobId);
    activeJobs.push(progress);
  }

  // Also check activeLnoriState if active and not already captured
  if (
    activeLnoriState.active &&
    activeLnoriState.runId &&
    activeLnoriState.targetUrl
  ) {
    const runId = activeLnoriState.runId;
    const targetUrl = activeLnoriState.targetUrl;
    let existingJobId = 0;
    for (const [jid, reg] of discoverJobRegistry.entries()) {
      if (reg.runId === runId || areMatchingNovelUrls(reg.targetUrl, targetUrl)) {
        existingJobId = jid;
        break;
      }
    }
    const resolvedJobId =
      existingJobId ||
      parseInt(runId.replace(/\D+/g, ""), 10) ||
      ++nextNumericJobCounter;
    const sourceName: "lnori" | "elscione" = isElscioneUrl(targetUrl)
      ? "elscione"
      : "lnori";
    registerDiscoverJob(resolvedJobId, runId, sourceName, targetUrl);

    const activeProgress = getDiscoverJobProgress(resolvedJobId);
    if (
      activeProgress &&
      activeProgress.phase !== "complete" &&
      activeProgress.phase !== "error" &&
      !seenJobIds.has(activeProgress.jobId)
    ) {
      seenJobIds.add(activeProgress.jobId);
      activeJobs.push(activeProgress);
    }
  }

  // Also check queued items in lnoriQueue
  for (const item of lnoriQueue) {
    if (item.id && item.targetUrl) {
      const runId = item.id;
      const targetUrl = item.targetUrl;
      let existingJobId = 0;
      for (const [jid, reg] of discoverJobRegistry.entries()) {
        if (reg.runId === runId || areMatchingNovelUrls(reg.targetUrl, targetUrl)) {
          existingJobId = jid;
          break;
        }
      }
      const resolvedJobId =
        existingJobId ||
        parseInt(runId.replace(/\D+/g, ""), 10) ||
        ++nextNumericJobCounter;
      const sourceName: "lnori" | "elscione" = isElscioneUrl(targetUrl)
        ? "elscione"
        : "lnori";
      registerDiscoverJob(resolvedJobId, runId, sourceName, targetUrl);

      const qProgress = getDiscoverJobProgress(resolvedJobId);
      if (
        qProgress &&
        qProgress.phase !== "complete" &&
        qProgress.phase !== "error" &&
        !seenJobIds.has(qProgress.jobId)
      ) {
        seenJobIds.add(qProgress.jobId);
        activeJobs.push(qProgress);
      }
    }
  }

  for (const id of toDelete) {
    discoverJobRegistry.delete(id);
  }

  return activeJobs;
}

let serverDependencies: ServerDependencies = {};

export function setServerDependenciesForTest(deps: ServerDependencies) {
  serverDependencies = deps;
}

export function resetServerDependenciesForTest() {
  serverDependencies = {};
}

export interface LnoriQueueItem {
  id: string; // runId
  targetUrl: string;
  seriesId?: string;
  createdAt: string;
  force?: boolean;
  /** Numeric job id the client polls; also the durable `jobs` row id when persisted. */
  jobId?: number;
  /** Source the queue item was enqueued for, so a restart can restore it faithfully. */
  source?: "lnori" | "elscione";
  /** Durable row id (`job_<n>`) so a cancellation can delete the persisted request. */
  durableJobId?: string;
}

export interface ActiveLnoriState {
  runId: string;
  active: boolean;
  targetUrl: string | null;
  phase: "idle" | "manifest" | "volume" | "complete" | "error";
  status: string | null;
  index: number;
  total: number;
  volumeTitle: string | null;
  data: any;
  completedData: any;
  error: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  queued?: boolean;
  queuePosition?: number;
  queueLength?: number;
  queuedItems?: Array<{ id: string; targetUrl: string; createdAt: string }>;
}

let activeLnoriState: ActiveLnoriState = {
  runId: "",
  active: false,
  targetUrl: null,
  phase: "idle",
  status: null,
  index: 0,
  total: 0,
  volumeTitle: null,
  data: null,
  completedData: null,
  error: null,
  startedAt: null,
  updatedAt: null,
};

let activeLnoriAbortController: AbortController | null = null;
const activeLnoriListeners: Array<(event: LnoriProgressEvent & { runId?: string }) => void> = [];
const lnoriQueue: LnoriQueueItem[] = [];

/**
 * The single execution lane.
 *
 * `activeLnoriState` is only what the UI is shown; it is not a lock. The lane flag is cleared in
 * `executeLnoriIngestTask`'s `finally`, never when a state object happens to flip `active: false`
 * mid-run, so a request that arrives in that window queues instead of starting a second
 * concurrent Calibre writer.
 */
let lnoriActiveRunId: string | null = null;

/** Per-run abort controllers, so cancelling is per-run rather than newest-only. */
const activeLnoriControllers = new Map<string, AbortController>();

/**
 * Per-run state, so an older run's progress and result are never rejected as "superseded" just
 * because a newer run took over the display slot.
 */
const lnoriRunStates = new Map<string, ActiveLnoriState>();
const MAX_LNORI_RUN_STATES = 50;

function publishRunState(runState: ActiveLnoriState): void {
  if (!runState.runId) return;
  lnoriRunStates.set(runState.runId, runState);
  if (lnoriRunStates.size > MAX_LNORI_RUN_STATES) {
    const oldestKey = lnoriRunStates.keys().next().value;
    if (oldestKey && oldestKey !== runState.runId) lnoriRunStates.delete(oldestKey);
  }
  // Mirror into the display slot only while this run owns (or has just released) the lane, so a
  // late event from an older run never overwrites the run the user is actually watching.
  if (lnoriActiveRunId !== null && lnoriActiveRunId !== runState.runId) return;
  activeLnoriState = runState;
  if (runState.active && runState.runId) {
    activeLnoriAbortController = activeLnoriControllers.get(runState.runId) ?? null;
  }
}

// Ring buffer of recent completed/errored jobs to preserve terminal state for polling clients
const completedLnoriJobs = new Map<string, ActiveLnoriState>();
const MAX_COMPLETED_JOBS_HISTORY = 50;

function recordCompletedLnoriJob(state: ActiveLnoriState): void {
  if (!state.runId) return;
  completedLnoriJobs.set(state.runId, {
    ...state,
    active: false,
    data: state.data ? JSON.parse(JSON.stringify(state.data)) : null,
    completedData: state.completedData ? JSON.parse(JSON.stringify(state.completedData)) : null,
  });
  if (completedLnoriJobs.size > MAX_COMPLETED_JOBS_HISTORY) {
    const oldestKey = completedLnoriJobs.keys().next().value;
    if (oldestKey) completedLnoriJobs.delete(oldestKey);
  }
}

export function getLnoriQueue(): LnoriQueueItem[] {
  return lnoriQueue.map((item) => ({ ...item }));
}

let nextNumericJobCounter = Date.now();

/**
 * Durable id of the `jobs` row that records a queued novel ingest.
 */
function durableNovelJobId(runId: string): string {
  return `novel_${runId}`;
}

/**
 * Records a queued ingest in the durable `jobs` table.
 *
 * The in-memory queue stays the source of ordering and cancellation, but a restart (launchd
 * kickstart, deploy, crash) used to drop every queued volume silently. The row is written with
 * type `novel_ingest`, which has no registered handler, so `processNextJob` never picks it up:
 * it exists purely so `recoverPersistedNovelQueue` can rebuild the queue on the next boot.
 */
function persistQueuedNovelJob(item: LnoriQueueItem): string | null {
  try {
    const id = durableNovelJobId(item.id);
    jobQueue.enqueue(
      "novel_ingest",
      {
        runId: item.id,
        jobId: item.jobId ?? null,
        targetUrl: item.targetUrl,
        source: item.source ?? (isElscioneUrl(item.targetUrl) ? "elscione" : "lnori"),
        force: Boolean(item.force),
        queuedAt: item.createdAt,
      },
      { id, maxRetries: 1 },
    );
    return id;
  } catch (err) {
    console.debug("[Lnori] could not persist queued ingest:", err);
    return null;
  }
}

/**
 * Updates the durable row of a queued/executed ingest. Never throws: durability is a
 * safety net, not a precondition for the download itself.
 */
function updateDurableNovelJob(
  runId: string,
  status: "pending" | "processing" | "completed" | "failed",
  options: { error?: string | null; result?: any } = {},
): void {
  try {
    const instance = getJobQueueInstance();
    instance.updateJobStatus(durableNovelJobId(runId), status, options);
  } catch (err) {
    console.debug("[Lnori] could not update durable ingest row:", err);
  }
}

/**
 * Rebuilds the in-memory ingest queue from the durable `jobs` table after a restart, so a
 * queued volume survives a kickstart instead of being dropped.
 *
 * Returns the number of jobs restored.
 */
export function recoverPersistedNovelQueue(options: { schedule?: boolean } = {}): number {
  let restored = 0;
  try {
    const instance = getJobQueueInstance();
    const rows = instance.getJobsByType("novel_ingest", 500);
    for (const row of rows) {
      if (row.status !== "pending" && row.status !== "processing") continue;
      const payload = (row.payload || {}) as any;
      const targetUrl = typeof payload.targetUrl === "string" ? payload.targetUrl : "";
      const runId = typeof payload.runId === "string" ? payload.runId : row.id;
      if (!targetUrl) continue;
      const source = payload.source;
      if (source !== "lnori" && source !== "elscione") continue;
      if (!enabledNovelSources().includes(source)) continue;
      if (lnoriQueue.some((item) => item.id === runId)) continue;
      if (lnoriActiveRunId === runId) continue;
      if (completedLnoriJobs.has(runId)) continue;
      lnoriQueue.push({
        id: runId,
        targetUrl,
        createdAt: typeof payload.queuedAt === "string" ? payload.queuedAt : new Date().toISOString(),
        force: Boolean(payload.force),
        jobId: typeof payload.jobId === "number" ? payload.jobId : undefined,
        source,
        durableJobId: row.id,
      });
      restored++;
    }
  } catch (err) {
    console.debug("[Lnori] could not recover persisted ingest queue:", err);
  }
  if (restored > 0 && options.schedule !== false) {
    console.log(`[Lnori] Restored ${restored} queued ingest job(s) from the durable queue.`);
    scheduleLnoriDrain(50);
  }
  return restored;
}

function enqueueNovelIngestJob(
  source: "lnori" | "elscione",
  targetUrl: string,
  force?: boolean,
): { jobId: number; runId: string } {
  const cleanUrl = cleanAndNormalizeNovelUrl(targetUrl);
  const parsed = source === "lnori" ? parseLnoriUrl(cleanUrl) : null;
  const jobId = ++nextNumericJobCounter;
  const runId = `${source}-${jobId}-${Math.random().toString(36).slice(2, 6)}`;
  registerDiscoverJob(jobId, runId, source, cleanUrl);

  if (lnoriActiveRunId !== null) {
    const item: LnoriQueueItem = {
      id: runId,
      targetUrl: cleanUrl,
      seriesId: parsed?.id,
      createdAt: new Date().toISOString(),
      force,
      jobId,
      source,
    };
    item.durableJobId = persistQueuedNovelJob(item) ?? undefined;
    lnoriQueue.push(item);
  } else {
    executeLnoriIngestTask(runId, cleanUrl, force);
  }
  return { jobId, runId };
}

export function enqueueLnoriJob(targetUrl: string, force?: boolean): { jobId: number; runId: string } {
  if (serverDependencies.enqueueLnoriJob) {
    const res = serverDependencies.enqueueLnoriJob(targetUrl, force);
    registerDiscoverJob(
      res.jobId,
      res.runId,
      "lnori",
      cleanAndNormalizeNovelUrl(targetUrl),
    );
    return res;
  }
  return enqueueNovelIngestJob("lnori", targetUrl, force);
}

export function enqueueElscioneJob(targetUrl: string, force?: boolean): { jobId: number; runId: string } {
  if (serverDependencies.enqueueElscioneJob) {
    const res = serverDependencies.enqueueElscioneJob(targetUrl, force);
    registerDiscoverJob(
      res.jobId,
      res.runId,
      "elscione",
      cleanAndNormalizeNovelUrl(targetUrl),
    );
    return res;
  }
  return enqueueNovelIngestJob("elscione", targetUrl, force);
}

export function getActiveLnoriState(): ActiveLnoriState {
  return {
    ...activeLnoriState,
    data: activeLnoriState.data ? JSON.parse(JSON.stringify(activeLnoriState.data)) : null,
    completedData: activeLnoriState.completedData ? JSON.parse(JSON.stringify(activeLnoriState.completedData)) : null,
    queueLength: lnoriQueue.length,
    queuedItems: lnoriQueue.map((q) => ({ id: q.id, targetUrl: q.targetUrl, createdAt: q.createdAt })),
  };
}

/**
 * Progress for one specific run, whether or not it is the run currently on display.
 *
 * This is what makes a second ingest stop superseding the first: the older run keeps its own
 * state object, so its poller still sees its own phase and result instead of "superseded".
 */
export function getLnoriRunState(runId: string): ActiveLnoriState | null {
  if (!runId) return null;
  const state = lnoriRunStates.get(runId);
  if (state) {
    return {
      ...state,
      data: state.data ? JSON.parse(JSON.stringify(state.data)) : null,
      completedData: state.completedData ? JSON.parse(JSON.stringify(state.completedData)) : null,
    };
  }
  const completed = completedLnoriJobs.get(runId);
  return completed ? { ...completed } : null;
}
export function resetActiveLnoriStateForTest(): void {
  if (lnoriDrainTimer !== null) {
    clearTimeout(lnoriDrainTimer);
    lnoriDrainTimer = null;
  }
  for (const controller of activeLnoriControllers.values()) {
    try {
      controller.abort();
    } catch {
      // ignore
    }
  }
  activeLnoriControllers.clear();
  if (activeLnoriAbortController) {
    activeLnoriAbortController.abort();
    activeLnoriAbortController = null;
  }
  activeLnoriListeners.length = 0;
  lnoriQueue.length = 0;
  completedLnoriJobs.clear();
  lnoriRunStates.clear();
  lnoriActiveRunId = null;
  discoverJobRegistry.clear();
  activeLnoriState = {
    runId: "",
    active: false,
    targetUrl: null,
    phase: "idle",
    status: null,
    index: 0,
    total: 0,
    volumeTitle: null,
    data: null,
    completedData: null,
    error: null,
    startedAt: null,
    updatedAt: null,
  };
}

/**
 * Marks a run cancelled and tells every attached progress stream immediately.
 */
function markRunCancelled(runState: ActiveLnoriState, message: string): void {
  runState.active = false;
  runState.phase = "error";
  runState.status = message;
  runState.error = message;
  runState.updatedAt = new Date().toISOString();

  const cancelEvent: LnoriProgressEvent & { runId?: string } = {
    phase: "error",
    status: message,
    runId: runState.runId || undefined,
    data: { error: message, aborted: true },
  };
  for (let i = activeLnoriListeners.length - 1; i >= 0; i--) {
    try {
      activeLnoriListeners[i](cancelEvent);
    } catch {
      activeLnoriListeners.splice(i, 1);
    }
  }
  recordCompletedLnoriJob(runState);
  updateDurableNovelJob(runState.runId, "failed", { error: message });
}

/**
 * Cancels one specific run, or the run occupying the single execution lane when no id is given.
 *
 * Cancellation used to be newest-only: only whatever `activeLnoriState` happened to point at
 * could be aborted. Every run now has its own controller and state, so any run can be cancelled
 * by its own id, including one that is still queued.
 */
export function cancelActiveLnoriIngest(targetRunId?: string): boolean {
  // 1. A queued item can always be cancelled by its own id.
  if (targetRunId) {
    const queueIdx = lnoriQueue.findIndex((item) => item.id === targetRunId);
    if (queueIdx !== -1) {
      const removed = lnoriQueue.splice(queueIdx, 1)[0];
      const sourceName = isElscioneUrl(removed.targetUrl) ? "Elscione" : "Lnori";
      try {
        getJobQueueInstance().deleteJob(removed.durableJobId || durableNovelJobId(removed.id));
      } catch (err) {
        console.debug("[Lnori] could not delete cancelled durable ingest row:", err);
      }
      recordCompletedLnoriJob({
        runId: removed.id,
        active: false,
        targetUrl: removed.targetUrl,
        phase: "error",
        status: `${sourceName} ingestion cancelled by user`,
        error: `${sourceName} ingestion cancelled by user`,
        index: 0,
        total: 0,
        volumeTitle: null,
        data: { error: `${sourceName} ingestion cancelled by user`, aborted: true },
        completedData: null,
        startedAt: removed.createdAt,
        updatedAt: new Date().toISOString(),
      });
      return true;
    }
  }

  const runId = targetRunId || lnoriActiveRunId || activeLnoriState.runId;
  if (!runId) return false;

  const controller = activeLnoriControllers.get(runId);
  const runState = lnoriRunStates.get(runId) || (activeLnoriState.runId === runId ? activeLnoriState : null);
  if (!controller || !runState) return false;

  const sourceName = isElscioneUrl(runState.targetUrl || "") ? "Elscione" : "Lnori";
  controller.abort();
  markRunCancelled(runState, `${sourceName} ingestion cancelled by user`);
  return true;
}

export function areMatchingElscioneUrls(url1: string, url2: string): boolean {
  if (url1 === url2) return true;
  const p1 = parseElscioneUrl(url1);
  const p2 = parseElscioneUrl(url2);
  if (!p1 || !p2) return false;
  // If one is EPUB and the other is a series folder, they are distinct targets!
  if (p1.isEpub !== p2.isEpub) {
    return false;
  }
  const safeDecode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  if (p1.isEpub && p2.isEpub) {
    return (
      p1.pathname === p2.pathname ||
      safeDecode(p1.pathname) === safeDecode(p2.pathname)
    );
  }
  return (
    p1.folderPath === p2.folderPath ||
    safeDecode(p1.folderPath) === safeDecode(p2.folderPath)
  );
}

export function areMatchingNovelUrls(url1: string, url2: string): boolean {
  if (url1 === url2) return true;
  if (isElscioneUrl(url1) && isElscioneUrl(url2)) {
    return areMatchingElscioneUrls(url1, url2);
  }
  if (isLnoriUrl(url1) && isLnoriUrl(url2)) {
    return areMatchingLnoriUrls(url1, url2);
  }
  return false;
}

export function areMatchingLnoriUrls(url1: string, url2: string): boolean {
  if (url1 === url2) return true;
  if (isElscioneUrl(url1) && isElscioneUrl(url2)) {
    return areMatchingElscioneUrls(url1, url2);
  }
  const p1 = parseLnoriUrl(url1);
  const p2 = parseLnoriUrl(url2);
  if (!p1 || !p2) return false;
  // If both have parsed series/book identifiers
  if (p1.type === p2.type && p1.id === p2.id) {
    return true;
  }
  return false;
}

let lnoriDrainTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleLnoriDrain(delayMs = 20): void {
  if (lnoriDrainTimer !== null) {
    clearTimeout(lnoriDrainTimer);
  }
  lnoriDrainTimer = setTimeout(() => {
    lnoriDrainTimer = null;
    processNextLnoriQueueItem();
  }, delayMs);
}

export function processNextLnoriQueueItem(): void {
  // The lane flag, not the display state, decides concurrency: a finished run flips its own
  // `active` flag before it drains, which used to let a second download start alongside it.
  if (lnoriActiveRunId !== null) {
    return;
  }
  const nextItem = lnoriQueue.shift();
  if (!nextItem) {
    return;
  }
  executeLnoriIngestTask(nextItem.id, nextItem.targetUrl, nextItem.force);
}

export function executeLnoriIngestTask(
  runId: string,
  targetUrl: string,
  force?: boolean,
): Promise<any> {
  const isElscione = isElscioneUrl(targetUrl);
  const sourceName = isElscione ? "Elscione" : "Lnori";
  const sourceId = isElscione ? "elscione" : "lnori";
  if (!enabledNovelSources().includes(sourceId)) {
    return Promise.resolve({ success: false, error: sourceName + " source is disabled" });
  }
  const runIngest = isElscione
    ? (serverDependencies.ingestElscioneSeries ?? ingestElscioneSeries)
    : (serverDependencies.ingestLnoriSeries ?? ingestLnoriSeries);
  const refreshBooks = serverDependencies.getCalibreBooks ?? getCalibreBooks;

  const backgroundAbortController = new AbortController();
  activeLnoriControllers.set(runId, backgroundAbortController);
  activeLnoriAbortController = backgroundAbortController;
  lnoriActiveRunId = runId;
  const nowIso = new Date().toISOString();

  const runState: ActiveLnoriState = {
    runId,
    active: true,
    targetUrl,
    phase: "manifest",
    status: `Initializing ${sourceName} background ingestion...`,
    index: 0,
    total: 0,
    volumeTitle: null,
    data: null,
    completedData: null,
    error: null,
    startedAt: nowIso,
    updatedAt: nowIso,
  };
  publishRunState(runState);
  updateDurableNovelJob(runId, "processing");

  const updateStateFromEvent = (event: LnoriProgressEvent) => {
    runState.updatedAt = new Date().toISOString();
    if (event.phase) {
      runState.phase = event.phase;
    }
    if (typeof event.index === "number") {
      runState.index = event.index;
    }
    if (typeof event.total === "number") {
      runState.total = event.total;
    }
    if (event.volumeTitle) {
      runState.volumeTitle = event.volumeTitle;
    }
    if (event.status) {
      runState.status =
        event.phase === "error"
          ? sanitizeErrorMessage(event.status)
          : event.status;
    }
    if (event.data) {
      runState.data = event.data;
    }
    publishRunState(runState);
  };

  const broadcastEvent = (event: LnoriProgressEvent) => {
    updateStateFromEvent(event);
    const eventWithRunId: LnoriProgressEvent & { runId?: string } = {
      ...event,
      runId,
    };
    for (let i = activeLnoriListeners.length - 1; i >= 0; i--) {
      try {
        activeLnoriListeners[i](eventWithRunId);
      } catch {
        activeLnoriListeners.splice(i, 1);
      }
    }
  };

  const taskPromise = (async () => {
    let hasCompleted = false;
    let hasErrored = false;
    try {
      const result = await runIngest(
        targetUrl,
        async (event: LnoriProgressEvent) => {
          if (event.phase === "complete") {
            hasCompleted = true;
          }
          if (event.phase === "error") {
            hasErrored = true;
          }
          broadcastEvent(event);
        },
        { signal: backgroundAbortController.signal, force },
      );

      if (!result || !result.success) {
        const errMsg =
          sanitizeErrorMessage(result?.error) ||
          `Failed to ingest light novel from ${sourceName}`;
        const errorDetails = result?.errorDetails;
        const failedVolumes = result?.failedVolumes;
        runState.active = false;
        runState.phase = "error";
        runState.error = errMsg;
        runState.status = errMsg;
        runState.data = {
          error: errMsg,
          ...(errorDetails ? { errorDetails } : {}),
          ...(failedVolumes ? { failedVolumes } : {}),
        };
        runState.updatedAt = new Date().toISOString();
        if (!hasErrored) {
          broadcastEvent({
            phase: "error",
            status: errMsg,
            data: runState.data,
          });
        }
        publishRunState(runState);
        recordCompletedLnoriJob(runState);
        updateDurableNovelJob(runId, "failed", { error: errMsg });
        return {
          success: false,
          error: errMsg,
          ...(errorDetails ? { errorDetails } : {}),
          ...(failedVolumes ? { failedVolumes } : {}),
        };
      } else {
        try {
          refreshBooks(true);
        } catch (rfErr) {
          console.debug("[Lnori] refreshBooks failed:", rfErr);
        }

        const finalCompletedData = {
          success: true,
          seriesTitle: result.seriesTitle,
          author: result.author,
          importedCount: result.importedCount,
          skippedCount: result.skippedCount,
          duplicateCount: result.duplicateCount ?? result.skippedCount,
          totalCount: result.totalCount,
          tags: result.tags,
          calibreBookIds: result.calibreBookIds,
          ...(result.volumes ? { volumes: result.volumes } : {}),
          ...(result.skippedErrors ? { skippedErrors: result.skippedErrors } : {}),
          ...(result.errorDetails ? { errorDetails: result.errorDetails } : {}),
          ...(result.failedVolumes ? { failedVolumes: result.failedVolumes } : {}),
        };

        if (Array.isArray(result.volumes) && result.volumes.length > 0) {
          try {
            const invSource = isElscione ? "elscione" : "lnori";
            setCachedSourceInventory(
              cleanAndNormalizeNovelUrl(targetUrl),
              {
                source: invSource,
                url: cleanAndNormalizeNovelUrl(targetUrl),
                status: "verified",
                volumeCount: result.volumes.length,
                volumes: result.volumes,
                verifiedAt: Date.now(),
              },
              { cacheDb: getCacheDb() },
            );
          } catch (cErr) {
            console.debug("[Discover] setCachedSourceInventory after ingest failed:", cErr);
          }
        }

        // B8: the library just changed, so the cached feeds and the per-novel Calibre audit
        // would otherwise keep serving the pre-ingest ownership for up to an hour.
        try {
          invalidateDiscoverFeedCache(
            { cacheDb: getCacheDb() },
            result.volumes?.length ? undefined : cleanAndNormalizeNovelUrl(targetUrl),
          );
          invalidateNovelAuditCache();
        } catch (invErr) {
          console.debug("[Discover] cache invalidation after ingest failed:", invErr);
        }

        runState.active = false;
        runState.phase = "complete";
        runState.completedData = finalCompletedData;
        runState.index = result.totalCount;
        runState.total = result.totalCount;
        runState.volumeTitle = result.seriesTitle;
        runState.status =
          result.skippedErrors
            ? `Finished: ${result.importedCount} new volumes added, ${result.duplicateCount ?? result.skippedCount} existing volumes preserved (${result.skippedErrors} volumes failed).`
            : `Finished: ${result.importedCount} new volumes added, ${result.duplicateCount ?? result.skippedCount} existing volumes preserved.`;
        runState.updatedAt = new Date().toISOString();

        if (!hasCompleted) {
          broadcastEvent({
            phase: "complete",
            index: result.totalCount,
            total: result.totalCount,
            volumeTitle: result.seriesTitle,
            status: runState.status,
            data: finalCompletedData,
          });
        }
        publishRunState(runState);
        recordCompletedLnoriJob(runState);
        updateDurableNovelJob(runId, "completed", { result: finalCompletedData });
        return finalCompletedData;
      }
    } catch (err: any) {
      const isAborted =
        backgroundAbortController.signal.aborted ||
        err?.name === "AbortError" ||
        String(err?.message || "").includes("aborted");
      const errMsg = isAborted
        ? `${sourceName} ingestion cancelled by user`
        : sanitizeErrorMessage(err) || `Failed to ingest light novel from ${sourceName}`;

      runState.active = false;
      runState.phase = "error";
      runState.error = errMsg;
      runState.status = errMsg;
      runState.updatedAt = new Date().toISOString();

      if (!hasErrored) {
        broadcastEvent({
          phase: "error",
          status: errMsg,
          data: { error: errMsg, aborted: isAborted },
        });
      }
      publishRunState(runState);
      recordCompletedLnoriJob(runState);
      updateDurableNovelJob(runId, "failed", { error: errMsg });
      return { success: false, error: errMsg };
    } finally {
      activeLnoriControllers.delete(runId);
      if (activeLnoriAbortController === backgroundAbortController) {
        activeLnoriAbortController = null;
      }
      if (lnoriActiveRunId === runId) {
        lnoriActiveRunId = null;
      }
      // Process next queued ingestion item sequentially via coalesced drain
      scheduleLnoriDrain(20);
    }
  })();
  return taskPromise;
}

export function getDropDir(): string {
  if (process.env.BOOKS_DROP_DIR) return process.env.BOOKS_DROP_DIR;
  const home = process.env.HOME || os.homedir();
  const dir = path.join(home, "Books_Drop");
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  } catch {
    const fallback = path.join(os.tmpdir(), "Books_Drop");
    if (!fs.existsSync(fallback)) {
      fs.mkdirSync(fallback, { recursive: true });
    }
    return fallback;
  }
}

export function getCoverCacheDir(): string {
  const defaultDir =
    process.env.COVER_CACHE_DIR ||
    path.resolve((import.meta as { dir?: string }).dir || process.cwd(), "cache", "covers");
  try {
    if (!fs.existsSync(defaultDir)) {
      fs.mkdirSync(defaultDir, { recursive: true });
    }
    return defaultDir;
  } catch {
    const fallback = path.join(os.tmpdir(), "uploader_cache", "covers");
    if (!fs.existsSync(fallback)) {
      fs.mkdirSync(fallback, { recursive: true });
    }
    return fallback;
  }
}

/**
 * Purge cached downscaled and master cover files for a specific book.
 * Cleans up ${bookId}_*.* and master_${bookId}.* from cover cache directory.
 */
export function purgeCoverCache(bookId: number): number {
  if (!bookId || isNaN(bookId) || bookId <= 0) return 0;
  const cacheDir = getCoverCacheDir();
  if (!fs.existsSync(cacheDir)) return 0;

  let purgedCount = 0;
  try {
    const files = fs.readdirSync(cacheDir);
    for (const file of files) {
      if (
        file.startsWith(`${bookId}_`) ||
        file.startsWith(`master_${bookId}.`) ||
        file.startsWith(`${bookId}.`)
      ) {
        try {
          fs.unlinkSync(path.join(cacheDir, file));
          purgedCount++;
        } catch (_unErr) {
          void _unErr;
        }
      }
    }
  } catch (_readErr) {
    void _readErr;
  }
  return purgedCount;
}

export const LIGHTHOUSE_ROOT =
  process.env.LIGHTHOUSE_ROOT ||
  path.resolve((import.meta as { dir?: string }).dir || process.cwd(), "..");

const SERVER_URL = process.env.CALIBRE_SERVER_URL || "http://127.0.0.1:8088";

export function getCalibreDbPath(): string {
  if (process.env.CALIBRE_DB_PATH) {
    return path.isAbsolute(process.env.CALIBRE_DB_PATH)
      ? process.env.CALIBRE_DB_PATH
      : path.resolve(LIGHTHOUSE_ROOT, process.env.CALIBRE_DB_PATH);
  }
  if (process.env.CALIBRE_LIBRARY_DIR) {
    const libDir = path.isAbsolute(process.env.CALIBRE_LIBRARY_DIR)
      ? process.env.CALIBRE_LIBRARY_DIR
      : path.resolve(LIGHTHOUSE_ROOT, process.env.CALIBRE_LIBRARY_DIR);
    return path.join(libDir, "metadata.db");
  }
  const home = process.env.HOME || os.homedir();
  return path.join(
    home,
    "Calibre Libraries",
    "Agent Library",
    "metadata.db",
  );
}

export function getCalibreLibraryDir(): string {
  if (process.env.CALIBRE_LIBRARY_DIR) {
    return path.isAbsolute(process.env.CALIBRE_LIBRARY_DIR)
      ? process.env.CALIBRE_LIBRARY_DIR
      : path.resolve(LIGHTHOUSE_ROOT, process.env.CALIBRE_LIBRARY_DIR);
  }
  if (process.env.CALIBRE_DB_PATH) return path.dirname(getCalibreDbPath());
  const home = process.env.HOME || os.homedir();
  return path.join(home, "Calibre Libraries", "Agent Library");
}

export function getCalibreDbETag(): string {
  try {
    const dbPath = getCalibreDbPath();
    if (fs.existsSync(dbPath)) {
      const stat = fs.statSync(dbPath);
      let mtime = Math.floor(stat.mtimeMs);
      const walPath = `${dbPath}-wal`;
      if (fs.existsSync(walPath)) {
        try {
          const walStat = fs.statSync(walPath);
          mtime = Math.max(mtime, Math.floor(walStat.mtimeMs));
        } catch (_walErr) {
          void _walErr;
        }
      }
      return `"${mtime.toString(16)}-${stat.size.toString(16)}"`;
    }
  } catch (_err) {
    void _err;
  }
  return `"${Date.now().toString(16)}"`;
}

export function getKosyncDbPath(): string {
  if (process.env.KOSYNC_DB_PATH) {
    return path.isAbsolute(process.env.KOSYNC_DB_PATH)
      ? process.env.KOSYNC_DB_PATH
      : path.resolve(LIGHTHOUSE_ROOT, process.env.KOSYNC_DB_PATH);
  }
  const home = process.env.HOME || os.homedir();
  return path.join(home, "kosync-server", "data", "koreader-sync.db");
}
// @deprecated Use getKosyncDbPath() for dynamic path resolution
export const KOSYNC_DB_PATH = getKosyncDbPath();

export function withKosyncDb<T>(
  action: (db: Database) => T,
  options?: { readonly?: boolean },
): T | null {
  const dbPath = getKosyncDbPath();
  if (!fs.existsSync(dbPath)) return null;
  let db: Database | null = null;
  try {
    db = options?.readonly
      ? new Database(dbPath, { readonly: true })
      : openSqliteForStartup(dbPath);
    if (options?.readonly) {
      // A read-only handle cannot switch journal modes, but it still needs a
      // busy handler so concurrent writers cannot fail it instantly.
      db.run("PRAGMA busy_timeout = 5000;");
    }
    return action(db);
  } catch (err) {
    console.error("[KOSync DB] Database operation error:", err);
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

export async function parseJsonBody<T = any>(
  req: Request,
): Promise<{ data: T; error: null } | { data: null; error: string }> {
  try {
    const text = await req.text();
    if (!text || !text.trim()) {
      return { data: {} as T, error: null };
    }
    return { data: JSON.parse(text) as T, error: null };
  } catch {
    return { data: null, error: "Malformed or invalid JSON payload" };
  }
}
const MAX_UPLOAD_SIZE = MAX_ARCHIVE_SIZE_BYTES; // 100MB

const FILE_EXT_PATH_REGEX =
  /\.(?:epub|pdf|mobi|azw\d*|cbz|cbr|zip|rar|7z|tar|gz|bz2|html|jpg|jpeg|png|svg|db)$/i;
const SENSITIVE_KEY_REGEX = /(?:token|secret|password|key|auth(?!or))/i;
const PATH_KEY_REGEX = /(?:path|file|dir)$/i;
const ERROR_KEY_REGEX = /(?:error|message|stderr|stdout|reason|note)$/i;

export function sanitizeUrlString(val: string): string {
  try {
    const u = new URL(val);
    if (u.username) u.username = "[REDACTED]";
    if (u.password) u.password = "[REDACTED]";
    for (const k of Array.from(u.searchParams.keys())) {
      if (
        /(token|key|secret|auth|password|pwd|api_?key|credential|session|sig(?:nature)?|mac|nonce|x-amz-|x-goog-|x-ms-)/i.test(
          k,
        )
      ) {
        u.searchParams.set(k, "[REDACTED]");
      }
    }
    return u.toString();
  } catch {
    return val;
  }
}

export function recursivelySanitize(val: any, keyName = ""): any {
  if (val === null || val === undefined) return val;

  if (typeof val === "string") {
    if (
      keyName !== "author" &&
      keyName !== "authors" &&
      SENSITIVE_KEY_REGEX.test(keyName)
    ) {
      return "[REDACTED]";
    }
    if (keyName === "url" || /^https?:\/\//i.test(val)) {
      return sanitizeUrlString(val);
    }
    if (
      PATH_KEY_REGEX.test(keyName) ||
      ((val.includes("/") || val.includes("\\")) &&
        FILE_EXT_PATH_REGEX.test(val))
    ) {
      return path.basename(val);
    }
    if (ERROR_KEY_REGEX.test(keyName)) {
      return sanitizeErrorMessage(val);
    }
    if (
      val.includes("/Users/") ||
      val.includes("/tmp/") ||
      /^[a-zA-Z]:\\/.test(val)
    ) {
      return sanitizeErrorMessage(val);
    }
    return val;
  }

  if (typeof val !== "object") {
    return val;
  }

  if (Array.isArray(val)) {
    return val.map((item) => recursivelySanitize(item, keyName));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = recursivelySanitize(v, k);
  }
  return out;
}

export function sanitizeJobForResponse(job: any): any {
  if (!job) return null;
  const sanitized = recursivelySanitize(job);
  if (sanitized && typeof sanitized === "object" && "status" in sanitized) {
    if (sanitized.status === "processing") {
      sanitized.status = "running";
    }
  }
  return sanitized;
}

function resolveHtmlPath(): string {
  if (
    process.env.INDEX_HTML_PATH &&
    fs.existsSync(process.env.INDEX_HTML_PATH)
  ) {
    return process.env.INDEX_HTML_PATH;
  }
  try {
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const localPath = path.join(dir, "index.html");
    if (fs.existsSync(localPath)) return localPath;
  } catch {
    // Fall back to default location
  }
  const rootIndex = path.resolve(process.cwd(), "uploader", "index.html");
  if (fs.existsSync(rootIndex)) return rootIndex;
  return path.resolve(process.cwd(), "index.html");
}

const HTML_PATH = resolveHtmlPath();

export function getIndexHtmlETag(): string {
  try {
    if (fs.existsSync(HTML_PATH)) {
      const stat = fs.statSync(HTML_PATH);
      return `"${Math.floor(stat.mtimeMs).toString(16)}-${stat.size.toString(16)}"`;
    }
  } catch (_e) {
    void _e;
  }
  return `"${Date.now().toString(16)}"`;
}

let _cachedHtml: string | null = null;
let _cachedHtmlMtime = 0;
let _cachedHtmlSize = 0;
let _cachedHtmlEtag = "";

export function getFileETag(filePath: string): string | null {
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      return `"${Math.floor(stat.mtimeMs).toString(16)}-${stat.size.toString(16)}"`;
    }
  } catch (_e) {
    void _e;
  }
  return null;
}

export function getCacheDbPath(): string {
  if (process.env.CACHE_DB_PATH || process.env.JOBS_DB_PATH) {
    const raw = (process.env.CACHE_DB_PATH || process.env.JOBS_DB_PATH)!;
    return path.isAbsolute(raw) ? raw : path.resolve(LIGHTHOUSE_ROOT, raw);
  }
  const defaultPath = path.resolve(
    LIGHTHOUSE_ROOT,
    "uploader",
    "cache.db",
  );
  const p = defaultPath;
  try {
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return p;
  } catch {
    const fallbackDir = path.join(os.tmpdir(), "uploader_cache");
    if (!fs.existsSync(fallbackDir)) {
      fs.mkdirSync(fallbackDir, { recursive: true });
    }
    return path.join(fallbackDir, "cache.db");
  }
}

let _serverCacheDbInstance: Database | null = null;
let _cachedDbPath: string | null = null;

export function getCacheDb(): Database {
  const dbPath = getCacheDbPath();
  if (!_serverCacheDbInstance || _cachedDbPath !== dbPath) {
    // busy_timeout is installed before the WAL switch, and both the open and
    // the switch retry through transient SQLITE_BUSY / SQLITE_BUSY_RECOVERY so
    // that the Telegram bot and this server can start in any order.
    _serverCacheDbInstance = openSqliteForStartup(dbPath);
    _cachedDbPath = dbPath;
    _serverCacheDbInstance.run(`
      CREATE TABLE IF NOT EXISTS file_hashes (
        filepath TEXT PRIMARY KEY,
        mtime INTEGER NOT NULL,
        hash TEXT NOT NULL,
        book_id INTEGER,
        title TEXT,
        authors TEXT,
        cover INTEGER
      );
    `);
    _serverCacheDbInstance.run(
      "CREATE INDEX IF NOT EXISTS idx_file_hashes_hash ON file_hashes(hash);",
    );
    initHighlightsTable(_serverCacheDbInstance);
  }
  return _serverCacheDbInstance;
}

// Lazy singleton cacheDb proxy for backward-compatible call-sites
// SAFETY: Proxy delegates Database operations to dynamically initialized Database instance
export const cacheDb = {
  run(...args: any[]) {
    return (getCacheDb().run as any)(...args);
  },
  query(...args: any[]) {
    return (getCacheDb().query as any)(...args);
  },
  prepare(...args: any[]) {
    return (getCacheDb().prepare as any)(...args);
  },
  close() {
    if (_serverCacheDbInstance) _serverCacheDbInstance.close();
  },
} as unknown as Database;

let _serverJobQueue: DurableJobQueue | null = null;
export function registerJobHandlers(q: DurableJobQueue) {
  q.registerHandler(
    "metadata_enrich",
    async (payload: {
      bookId: number;
      title: string;
      author?: string;
      filename?: string;
      tags?: string[];
      isManga?: boolean;
    }) => {
      const searchFn = serverDependencies.searchUniversalMetadata ?? searchUniversalMetadata;
      const applyFn = serverDependencies.applyMetadataToCalibre ?? applyMetadataToCalibre;
      const getBooks = serverDependencies.getCalibreBooks ?? getCalibreBooks;

      console.log(
        `[JobQueue:MetadataEnrich] Background enrichment for book ID ${payload.bookId} ("${payload.title}")...`,
      );

      // Detect if target book has a volume number
      let targetVol =
        extractVolumeNumber(payload.title) ??
        (payload.filename ? extractVolumeNumber(payload.filename) : null);
      const calibreBooks = getBooks(true);
      const targetBook = Array.isArray(calibreBooks) ? calibreBooks.find((b: any) => b.id === payload.bookId) : null;
      if (targetVol === null && targetBook) {
        if (
          targetBook.series &&
          targetBook.series_index !== undefined &&
          targetBook.series_index !== null &&
          !isNaN(Number(targetBook.series_index)) &&
          Number(targetBook.series_index) > 0
        ) {
          targetVol = Number(targetBook.series_index);
        } else if (targetBook.title) {
          targetVol = extractVolumeNumber(targetBook.title);
        }
      }
      const hasVolume = targetVol !== null;

      const matches = await searchFn(payload.title, {
        isManga: payload.isManga,
        author: payload.author,
        filename: payload.filename,
        tags: payload.tags,
        preserveVolume: hasVolume,
      });
      if (matches.length > 0) {
        const top = matches[0];
        console.log(
          `[JobQueue:MetadataEnrich] Top match: "${top.title}" by "${top.authors}" (Confidence: ${top.confidence}, Source: ${top.source})`,
        );

        // Volume conflict check:
        // If target book has a volume, verify candidate does not have a conflicting volume
        const candidateVol = top.title ? extractVolumeNumber(top.title) : null;
        const isVolumeConflict =
          targetVol !== null &&
          ((candidateVol !== null && candidateVol !== targetVol) ||
            (targetVol > 1 && candidateVol === null));

        if (isVolumeConflict) {
          console.warn(
            `[JobQueue:MetadataEnrich] Volume conflict for book ID ${payload.bookId}: target is Vol ${targetVol} but top match is "${top.title}" (Vol ${candidateVol ?? "none"}). Rejecting match to preserve original title and cover.`,
          );
        }

        if (top.confidence >= 0.85 && !isVolumeConflict) {
          const applied = await applyFn(payload.bookId, top);
          getBooks(true);
          // Check if comments is still empty; if so, auto-populate synopsis
          const freshList = getBooks(true);
          const fresh = Array.isArray(freshList) ? freshList.find((b: any) => b.id === payload.bookId) : null;
          if (!fresh || isCommentsEmpty(fresh.comments)) {
            await autoEnrichBookSynopsis(payload.bookId, {
              title: payload.title,
              author: payload.author,
              filename: payload.filename,
              tags: payload.tags,
            });
            getBooks(true);
          }
          return {
            success: applied,
            topMatch: top.title,
            confidence: top.confidence,
            source: top.source,
          };
        } else {
          // If match confidence < 0.85 or volume conflict, still auto-populate synopsis if comments is empty
          await autoEnrichBookSynopsis(payload.bookId, {
            title: payload.title,
            author: payload.author,
            filename: payload.filename,
            tags: payload.tags,
          });
          getBooks(true);
          return {
            success: true,
            message: isVolumeConflict
              ? `Volume conflict: target is Vol ${targetVol}, top match is "${top.title}". Preserved original title and cover.`
              : `Match confidence ${top.confidence} < 0.85. Preserved original title.`,
            topMatch: top.title,
            source: top.source,
          };
        }
      }

      // If no matches found, attempt synopsis auto-enrichment before Burmese check
      await autoEnrichBookSynopsis(payload.bookId, {
        title: payload.title,
        author: payload.author,
        filename: payload.filename,
        tags: payload.tags,
      });
      getCalibreBooks(true);

      // Check if this book is Burmese: if so, generate local typographic cover if missing
      const detCat = classifyBookSourceCategoryDeterministic(
        payload.title,
        payload.author || "",
        payload.filename || "",
        payload.tags || [],
      );
      if (detCat === "burmese" || containsBurmese(payload.title)) {
        const freshBooks = getCalibreBooks(true);
        const book = freshBooks.find((b: any) => b.id === payload.bookId);
        const hasExistingCover = book && book.cover && book.cover !== 0 && book.cover !== false;

        if (!hasExistingCover) {
          try {
            const coverPath = generateTypographicCover(
              payload.title,
              payload.author || "Unknown",
              "Burmese Literature",
            );
            if (fs.existsSync(coverPath)) {
              const calRes = runCalibredb([
                "set_metadata",
                String(payload.bookId),
                "--with-library",
                SERVER_URL,
                "--field",
                `cover:${coverPath}`,
              ]);
              try {
                fs.unlinkSync(coverPath);
              } catch (_unlinkErr) {
                void _unlinkErr;
              }
              if (calRes.status === 0) {
                getCalibreBooks(true);
                return {
                  success: true,
                  message: "Generated local typographic cover for Burmese literature.",
                  source: "Local Typography",
                };
              }
            }
          } catch (coverErr: any) {
            console.error(`Failed to generate Burmese typographic cover:`, coverErr);
          }
        }
      }

      return { success: true, message: "No external metadata matches found." };
    },
  );

  q.registerHandler(
    "file_ingest",
    async (payload: {
      filePath: string;
      originalFileName: string;
      deleteAfterIngest?: boolean;
    }) => {
      const result = await ingestBookFile(payload.filePath, payload.originalFileName);
      if (payload.deleteAfterIngest && fs.existsSync(payload.filePath)) {
        try {
          fs.unlinkSync(payload.filePath);
        } catch {}
      }
      if (!result.success) {
        throw new Error(result.error || "File ingestion failed");
      }
      return result;
    },
  );

  q.registerHandler(
    "archive_extract",
    async (payload: {
      archivePath: string;
      archiveName: string;
      deleteAfterExtract?: boolean;
    }) => {
      const unp = unpackArchive(payload.archivePath);
      if (payload.deleteAfterExtract && fs.existsSync(payload.archivePath)) {
        try {
          fs.unlinkSync(payload.archivePath);
        } catch {}
      }
      if (!unp.success) {
        throw new Error(unp.error || "Archive extraction failed");
      }

      const results: any[] = [];
      try {
        for (const book of unp.books) {
          const r = await ingestBookFile(book.tempPath, book.originalName);
          results.push({ name: book.originalName, ...r });
        }
      } finally {
        unp.cleanup();
      }

      const importedCount = results.filter(
        (r: any) => r.success && !r.duplicate,
      ).length;
      return {
        total: unp.books.length,
        imported: importedCount,
        quarantined: unp.quarantined || [],
        results,
      };
    },
  );

  q.registerHandler("url_article_ingest", async (payload: { url: string }) => {
    const ingestFn =
      serverDependencies.ingestArticleFromUrl ?? ingestArticleFromUrl;
    const result = await ingestFn(payload.url);
    const structuredResult = {
      bookId: result.bookId ?? null,
      title: result.title || "Web Article",
      authors: result.authors || "Unknown",
      readTimeMinutes: result.readTimeMinutes || 0,
      error: result.error || null,
      siteName: result.siteName,
      wordCount: result.wordCount,
      format: result.format || "EPUB",
      duplicate: result.duplicate,
      epubPath: result.epubPath,
      message: result.message,
    };
    if (!result.success) {
      const err: any = new Error(result.error || "Article ingestion failed");
      err.result = structuredResult;
      throw err;
    }
    const getBooks = serverDependencies.getCalibreBooks ?? getCalibreBooks;
    getBooks(true);
    return structuredResult;
  });

  q.registerHandler(
    "text_article_ingest",
    async (payload: {
      title: string;
      author?: string;
      authors?: string;
      content: string;
      siteName?: string;
    }) => {
      const ingestFn = serverDependencies.ingestRawText ?? ingestRawText;
      const result = await ingestFn(payload);
      const structuredResult = {
        bookId: result.bookId ?? null,
        title: result.title || "Raw Text",
        authors: result.authors || "Unknown",
        readTimeMinutes: result.readTimeMinutes || 0,
        error: result.error || null,
        siteName: result.siteName,
        wordCount: result.wordCount,
        format: result.format || "EPUB",
        duplicate: result.duplicate,
        epubPath: result.epubPath,
        message: result.message,
      };
      if (!result.success) {
        const err: any = new Error(result.error || "Text ingestion failed");
        err.result = structuredResult;
        throw err;
      }
      const getBooks = serverDependencies.getCalibreBooks ?? getCalibreBooks;
      getBooks(true);
      return structuredResult;
    },
  );

  q.registerHandler(
    "cover_backfill",
    async (payload: { candidateBookIds?: number[] }) => {
      const books = getCalibreBooks(true);
      const candidates = books.filter((b: any) => {
        if (
          payload.candidateBookIds &&
          !payload.candidateBookIds.includes(b.id)
        )
          return false;
        const tags = Array.isArray(b.tags) ? b.tags : b.tags ? [b.tags] : [];
        const isWeb = tags.some(
          (t: string) => t === "Web Article" || t === "Read Later",
        );
        const hasCover = b.cover && b.cover !== 0 && b.cover !== false;
        return isWeb && !hasCover;
      });

      const updated: Array<{ id: number; title: string }> = [];
      for (const book of candidates) {
        try {
          const tags: string[] = Array.isArray(book.tags)
            ? book.tags
            : book.tags
              ? [book.tags]
              : [];
          const siteTag = tags.find(
            (t: string) => t !== "Web Article" && t !== "Read Later",
          );
          const siteName = siteTag || book.publisher || "Web Article";
          const coverPath = generateTypographicCover(
            book.title,
            book.authors || "Unknown",
            siteName,
          );

          const setRes = runCalibredb([
            "set_metadata",
            String(book.id),
            "--with-library",
            SERVER_URL,
            "--field",
            `cover:${coverPath}`,
          ]);

          if (fs.existsSync(coverPath)) {
            try {
              fs.unlinkSync(coverPath);
            } catch (_unlinkErr) {
              void _unlinkErr;
            }
          }

          if (setRes.status === 0) {
            updated.push({ id: book.id, title: book.title });
            purgeCoverCache(book.id);
            try {
              getCacheDb().run(
                "UPDATE file_hashes SET cover = 1 WHERE book_id = ?",
                [book.id],
              );
            } catch (_dbErr) {
              void _dbErr;
            }
          }
        } catch (itemErr) {
          console.error(`[CoverBackfill] Failed for book ${book.id}:`, itemErr);
        }
      }

      getCalibreBooks(true);
      return { updatedCount: updated.length, updated };
    },
  );
}

export function getJobQueueInstance(): DurableJobQueue {
  if (!_serverJobQueue) {
    _serverJobQueue = getJobQueue(getCacheDb());
    registerJobHandlers(_serverJobQueue);
  }
  return _serverJobQueue;
}

export function setServerJobQueueForTest(queue: DurableJobQueue | null) {
  _serverJobQueue = queue;
  if (_serverJobQueue) {
    registerJobHandlers(_serverJobQueue);
  }
}

// Lazy singleton jobQueue proxy
// SAFETY: Proxy delegates JobQueue operations to dynamically initialized DurableJobQueue instance
export const jobQueue = {
  enqueue(...args: any[]) {
    return (getJobQueueInstance().enqueue as any)(...args);
  },
  getJob(...args: any[]) {
    return (getJobQueueInstance().getJob as any)(...args);
  },
  getRecentJobs(...args: any[]) {
    return (getJobQueueInstance().getRecentJobs as any)(...args);
  },
  retryJob(...args: any[]) {
    return (getJobQueueInstance().retryJob as any)(...args);
  },
  registerHandler(...args: any[]) {
    return (getJobQueueInstance().registerHandler as any)(...args);
  },
  startWorker(...args: any[]) {
    return (getJobQueueInstance().startWorker as any)(...args);
  },
  stopWorker(...args: any[]) {
    return (getJobQueueInstance().stopWorker as any)(...args);
  },
  processNextJob(...args: any[]) {
    return (getJobQueueInstance().processNextJob as any)(...args);
  },
  recoverInterruptedJobs(...args: any[]) {
    return (getJobQueueInstance().recoverInterruptedJobs as any)(...args);
  },
  close(...args: any[]) {
    return (getJobQueueInstance().close as any)(...args);
  },
} as unknown as DurableJobQueue;

export const JobQueue = jobQueue;

const KOREADER_HASH_ALGO = "md5";

function getKOReaderBinary256(filePath: string): string | null {
  try {
    const stats = fs.statSync(filePath);
    const fd = fs.openSync(filePath, "r");
    try {
      const md5 = crypto.createHash(KOREADER_HASH_ALGO);
      const size = 1024;
      if (stats.size <= 256) {
        const buf = Buffer.alloc(Math.max(1, stats.size));
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        if (bytesRead > 0) md5.update(buf.subarray(0, bytesRead));
      } else {
        for (let i = -1; i <= 10; i++) {
          const offset = i === -1 ? 256 : 1024 * 4 ** i;
          if (offset >= stats.size) break;
          const buf = Buffer.alloc(size);
          const bytesRead = fs.readSync(fd, buf, 0, size, offset);
          if (bytesRead > 0) md5.update(buf.subarray(0, bytesRead));
        }
      }
      return md5.digest("hex");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function getKOReaderPartial512(filePath: string): string | null {
  try {
    const stats = fs.statSync(filePath);
    const fd = fs.openSync(filePath, "r");
    try {
      const md5 = crypto.createHash(KOREADER_HASH_ALGO);
      if (stats.size <= 512) {
        const buf = Buffer.alloc(Math.max(1, stats.size));
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        if (bytesRead > 0) md5.update(buf.subarray(0, bytesRead));
      } else {
        let offset = 512;
        const buf = Buffer.alloc(1024);
        while (offset < stats.size) {
          const bytesRead = fs.readSync(fd, buf, 0, 1024, offset);
          if (bytesRead > 0) md5.update(buf.subarray(0, bytesRead));
          offset *= 4;
        }
      }
      return md5.digest("hex");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function getFilenameMD5(name: string): string {
  return crypto.createHash(KOREADER_HASH_ALGO).update(name).digest("hex");
}

function extractSeries(
  title: string,
  filename?: string,
): { series: string; volume: number } | null {
  return scraperExtractSeries(title, filename || "");
}

function sanitizeMetadata(
  rawTitle: string,
  rawAuthors: string,
  rawTags: string[],
  filename?: string,
) {
  let title = cleanString(rawTitle);
  let author = cleanString(rawAuthors);
  const tags = (rawTags || [])
    .map(cleanString)
    .filter(
      (t) =>
        t &&
        !/http|t\.me|channel|\.com|\.org|download|share|thebookr/i.test(t) &&
        t.length < 30,
    );

  const isAuthorJunk =
    !author ||
    /http|t\.me|channel|admin|unknown|\.com|\.org|thebookr/i.test(author);

  if ((!title || isAuthorJunk) && filename) {
    const base = path.basename(filename, path.extname(filename));
    const parts = base.split(/[-–—]/).map(cleanString).filter(Boolean);
    if (parts.length >= 2) {
      if (!title || title.length < 3) title = parts[1] || parts[0];
      if (isAuthorJunk) author = parts[0] || "Unknown";
    } else {
      if (!title || title.length < 3) title = base;
      if (isAuthorJunk) author = "Unknown";
    }
  }

  return { title: cleanString(title), author: cleanString(author), tags };
}

function safeParseJson(str: string): any {
  if (!str) return null;
  const trimmed = str.trim();
  const startBracket = trimmed.indexOf("[");
  const endBracket = trimmed.lastIndexOf("]");
  if (startBracket !== -1 && endBracket !== -1 && endBracket > startBracket) {
    try {
      return JSON.parse(trimmed.substring(startBracket, endBracket + 1));
    } catch (_err) {
      void _err;
    }
  }
  const startBrace = trimmed.indexOf("{");
  const endBrace = trimmed.lastIndexOf("}");
  if (startBrace !== -1 && endBrace !== -1 && endBrace > startBrace) {
    try {
      return JSON.parse(trimmed.substring(startBrace, endBrace + 1));
    } catch (_err) {
      void _err;
    }
  }
  try {
    return JSON.parse(trimmed);
  } catch (_err) {
    void _err;
    return null;
  }
}

export function getCalibredbPath(): string {
  if (process.env.CALIBREDB_PATH) return process.env.CALIBREDB_PATH;
  const probe = spawnSync("which", ["calibredb"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout?.trim()) return probe.stdout.trim();
  const candidates = [
    "/opt/homebrew/bin/calibredb",
    "/usr/local/bin/calibredb",
    "/usr/bin/calibredb",
    "/Applications/calibre.app/Contents/MacOS/calibredb",
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return "calibredb";
}

export function getSipsPath(): string {
  if (process.env.SIPS_PATH) return process.env.SIPS_PATH;
  const probe = spawnSync("which", ["sips"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout?.trim()) return probe.stdout.trim();
  if (fs.existsSync("/usr/bin/sips")) return "/usr/bin/sips";
  return "sips";
}

export function getCwebpPath(): string | null {
  if (process.env.CWEBP_PATH) return process.env.CWEBP_PATH;
  const candidates = [
    "/opt/homebrew/bin/cwebp",
    "/usr/local/bin/cwebp",
    "/usr/bin/cwebp",
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  const probe = spawnSync("which", ["cwebp"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout?.trim()) return probe.stdout.trim();
  return null;
}

let calibreBooksCache: { books: any[]; timestamp: number; etag?: string; dbPath?: string } = {
  books: [],
  timestamp: 0,
};

function runCalibredb(args: string[]) {
  const env = { ...process.env };
  delete env.HTTP_PROXY;
  delete env.http_proxy;
  delete env.HTTPS_PROXY;
  delete env.https_proxy;
  delete env.ALL_PROXY;
  delete env.all_proxy;
  env.PATH =
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + (env.PATH || "");

  return spawnSync(getCalibredbPath(), args, {
    encoding: "utf8",
    env,
    timeout: 30000,
  });
}

export function getCalibreBooksResult(forceFresh = false): {
  books: any[];
  success: boolean;
} {
  if (serverDependencies.getCalibreBooks) {
    const res = serverDependencies.getCalibreBooks(forceFresh);
    return Array.isArray(res) ? { books: res, success: true } : res;
  }
  const now = Date.now();
  const currentEtag = getCalibreDbETag();
  const dbPath = getCalibreDbPath();
  if (
    !forceFresh &&
    calibreBooksCache.books.length > 0 &&
    calibreBooksCache.etag === currentEtag &&
    calibreBooksCache.dbPath === dbPath &&
    now - calibreBooksCache.timestamp < 10000
  ) {
    return { books: calibreBooksCache.books, success: true };
  }

  // 1. Direct in-process bun:sqlite query against Calibre metadata.db in read-only mode
  try {
    const dbPath = getCalibreDbPath();
    if (fs.existsSync(dbPath)) {
      const db = new Database(dbPath, { readonly: true });
      try {
        db.run("PRAGMA busy_timeout = 3000;");

        // Check whether optional tables exist in this database schema
        const hasLangTable = Boolean(
          db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='books_languages_link' LIMIT 1").get()
        );
        const hasCommentsTable = Boolean(
          db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='comments' LIMIT 1").get()
        );
        // Calibre keeps star ratings in a many-to-many join; guard both tables so
        // older or pruned schemas still produce a feed (rating simply stays null).
        const hasRatingsTable = Boolean(
          db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='books_ratings_link' LIMIT 1").get()
        ) && Boolean(
          db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ratings' LIMIT 1").get()
        );

        const commentsSelect = hasCommentsTable ? "c.text as comments" : "NULL as comments";
        const commentsJoin = hasCommentsTable ? "LEFT JOIN comments c ON b.id = c.book" : "";
        const ratingSelect = hasRatingsTable ? "MAX(r.rating) as rating" : "NULL as rating";
        const ratingJoin = hasRatingsTable
          ? "LEFT JOIN books_ratings_link brl ON b.id = brl.book LEFT JOIN ratings r ON brl.rating = r.id"
          : "";

        const sqlQuery = hasLangTable
          ? `
            SELECT b.id, b.title, b.path, b.has_cover as cover, b.pubdate,
                   GROUP_CONCAT(DISTINCT a.name) as authors,
                   s.name as series, b.series_index,
                   GROUP_CONCAT(DISTINCT t.name) as tags,
                   pub.name as publisher,
                   GROUP_CONCAT(DISTINCT l.lang_code) as languages,
                   ${ratingSelect},
                   ${commentsSelect}
            FROM books b
            JOIN data d ON b.id = d.book AND UPPER(d.format) = 'EPUB'
            LEFT JOIN books_authors_link bal ON b.id = bal.book
            LEFT JOIN authors a ON bal.author = a.id
            LEFT JOIN books_series_link bsl ON b.id = bsl.book
            LEFT JOIN series s ON bsl.series = s.id
            LEFT JOIN books_tags_link btl ON b.id = btl.book
            LEFT JOIN tags t ON btl.tag = t.id
            LEFT JOIN books_publishers_link bpl ON b.id = bpl.book
            LEFT JOIN publishers pub ON bpl.publisher = pub.id
            LEFT JOIN books_languages_link bll ON b.id = bll.book
            LEFT JOIN languages l ON bll.lang_code = l.id
            ${ratingJoin}
            ${commentsJoin}
            GROUP BY b.id
            ORDER BY b.id DESC;
          `
          : `
            SELECT b.id, b.title, b.path, b.has_cover as cover, b.pubdate,
                   GROUP_CONCAT(DISTINCT a.name) as authors,
                   s.name as series, b.series_index,
                   GROUP_CONCAT(DISTINCT t.name) as tags,
                   pub.name as publisher,
                   NULL as languages,
                   ${ratingSelect},
                   ${commentsSelect}
            FROM books b
            JOIN data d ON b.id = d.book AND UPPER(d.format) = 'EPUB'
            LEFT JOIN books_authors_link bal ON b.id = bal.book
            LEFT JOIN authors a ON bal.author = a.id
            LEFT JOIN books_series_link bsl ON b.id = bsl.book
            LEFT JOIN series s ON bsl.series = s.id
            LEFT JOIN books_tags_link btl ON b.id = btl.book
            LEFT JOIN tags t ON btl.tag = t.id
            LEFT JOIN books_publishers_link bpl ON b.id = bpl.book
            LEFT JOIN publishers pub ON bpl.publisher = pub.id
            ${ratingJoin}
            ${commentsJoin}
            GROUP BY b.id
            ORDER BY b.id DESC;
          `;

        const rows = db.query(sqlQuery).all() as any[];

        const epubBooks = rows.map((row) => ({
          id: row.id,
          title: row.title || "Untitled",
          path: row.path || "",
          cover: row.cover ? 1 : null,
          pubdate: row.pubdate || "",
          authors: row.authors || "Unknown",
          series: row.series || null,
          series_index: row.series_index ?? null,
          tags: row.tags
            ? row.tags
                .split(",")
                .map((t: string) => t.trim())
                .filter(Boolean)
            : [],
          publisher: row.publisher || null,
          rating: Number.isFinite(Number(row.rating)) && Number(row.rating) > 0 ? Number(row.rating) : null,
          comments: row.comments || null,
          languages: row.languages
            ? row.languages
                .split(",")
                .map((l: string) => l.trim().toLowerCase())
                .filter(Boolean)
            : [],
          formats: ["EPUB"],
        }));

        calibreBooksCache = {
          books: epubBooks,
          timestamp: now,
          etag: currentEtag,
          dbPath,
        };
        return { books: epubBooks, success: true };
      } finally {
        db.close();
      }
    }
  } catch (sqliteErr) {
    console.warn(
      "Direct SQLite Calibre query failed, falling back to calibredb:",
      sqliteErr,
    );
  }

  // 2. Fallback to runCalibredb if direct database read encounters any error
  try {
    const res = runCalibredb([
      "list",
      "--with-library",
      SERVER_URL,
      "--search",
      "format:epub",
      "--fields",
      "id,title,authors,formats,cover,tags,series,series_index,publisher,pubdate,comments,rating,languages",
      "--for-machine",
    ]);
    if (res.status === 0 && res.stdout) {
      const parsed = safeParseJson(res.stdout);
      if (Array.isArray(parsed)) {
        // Clean EPUB-only collection enforcement
        const epubBooks = parsed
          .filter((b: any) => {
            const fmts = (b.formats || []).map((f: string) =>
              String(f).toUpperCase(),
            );
            return fmts.includes("EPUB");
          })
          .map((b: any) => ({
            ...b,
            authors: Array.isArray(b.authors)
              ? b.authors.map((a: any) => String(a).trim()).filter(Boolean).join(", ")
              : typeof b.authors === "string"
                ? b.authors
                : "Unknown",
            languages: Array.isArray(b.languages)
              ? b.languages.map((l: string) => String(l).trim().toLowerCase()).filter(Boolean)
              : typeof b.languages === "string" && b.languages
                ? b.languages.split(",").map((l: string) => l.trim().toLowerCase()).filter(Boolean)
                : [],
            formats: ["EPUB"],
          }));
        calibreBooksCache = {
          books: epubBooks,
          timestamp: now,
          etag: currentEtag,
          dbPath,
        };
        return { books: epubBooks, success: true };
      }
    }
  } catch (e) {
    console.error("Error listing calibre books via fallback:", e);
  }

  return {
    books: calibreBooksCache.books || [],
    success: false,
  };
}

let latestTracker: ReturnType<typeof createTracker> | undefined;
function getLatestTracker() {
  return latestTracker ??= createTracker({
    db: getCacheDb(), enabled: enabledNovelSources, config: alertConfig(process.env),
    books: () => {
      const result = getCalibreBooksResult(true);
      if (!result.success) throw Error("Library unavailable");
      return result.books;
    },
  });
}

export function getCalibreBooks(forceFresh = false) {
  if (serverDependencies.getCalibreBooks) {
    const res = serverDependencies.getCalibreBooks(forceFresh);
    return Array.isArray(res) ? res : res.books;
  }
  return getCalibreBooksResult(forceFresh).books;
}

/** Sort keys the native OPDS catalog understands. */
const OPDS_SORT_KEYS = ["title", "author", "series", "added"] as const;
type OpdsSortKey = (typeof OPDS_SORT_KEYS)[number];

/** A book counts as read once its furthest KOSync percentage reaches this. */
const OPDS_FINISHED_THRESHOLD = 0.99;

/**
 * Coerces untrusted catalogue text into a comparable string. OPDS clients pass
 * human labels (titles, author strings, series names) that routinely differ
 * only by surrounding whitespace, so the key is always trimmed.
 */
function opdsSortText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function opdsCompareText(a: unknown, b: unknown): number {
  return opdsSortText(a).localeCompare(opdsSortText(b), undefined, {
    sensitivity: "base",
    numeric: true,
  });
}

function opdsSeriesIndex(book: any): number {
  const raw = Number(book?.series_index);
  return Number.isFinite(raw) ? raw : 0;
}

/**
 * Comparator for one of the documented OPDS sort keys.
 *
 * Every comparison ends on the Calibre book id, so two books can never swap
 * places between two requests. A total order is exactly what makes paging over
 * a sorted feed coherent: without it page 2 could repeat or skip an entry.
 */
function createOpdsComparator(sort: OpdsSortKey): (a: any, b: any) => number {
  return (a, b) => {
    let diff = 0;
    if (sort === "title") {
      diff = opdsCompareText(a?.title, b?.title);
    } else if (sort === "author") {
      diff =
        opdsCompareText(a?.authors, b?.authors) ||
        opdsCompareText(a?.title, b?.title);
    } else if (sort === "series") {
      // Series-less books sort after every series, then by title within a series.
      const aSeries = opdsSortText(a?.series);
      const bSeries = opdsSortText(b?.series);
      if (!aSeries || !bSeries) {
        diff = (aSeries ? 0 : 1) - (bSeries ? 0 : 1);
      } else {
        diff =
          opdsCompareText(aSeries, bSeries) ||
          opdsSeriesIndex(a) - opdsSeriesIndex(b);
      }
      if (!diff) diff = opdsCompareText(a?.title, b?.title);
    } else {
      // "added" is newest first, matching the default browse: Calibre ids
      // increase per ingest, so the newest volume carries the highest id.
      diff = (Number(b?.id) || 0) - (Number(a?.id) || 0);
    }
    if (diff) return diff;
    return (Number(a?.id) || 0) - (Number(b?.id) || 0);
  };
}

/**
 * Resolves the OPDS `filter` parameter against data the catalog actually has.
 *
 * `unread` and a tag value are the documented filters. Anything else - other
 * words, or a tag no book carries - resolves to null so the caller serves the
 * unfiltered catalog. An e-reader asking for a filter this server does not
 * understand must not be handed an empty shelf.
 */
function resolveOpdsFilter(
  raw: string,
  books: any[],
): { kind: "unread" } | { kind: "tag"; tag: string } | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.toLowerCase() === "unread") return { kind: "unread" };

  const wanted = value.toLowerCase();
  const known = books.some(
    (b: any) =>
      Array.isArray(b?.tags) &&
      b.tags.some(
        (t: unknown) => typeof t === "string" && t.trim().toLowerCase() === wanted,
      ),
  );
  if (!known) return null;
  return { kind: "tag", tag: wanted };
}

/**
 * Maps Calibre book ids to their furthest reading percentage, from the KOSync
 * progress table joined through the cached EPUB hash index.
 *
 * Returns null when there is no read-state source at all (no KOSync database),
 * so `filter=unread` degrades to no filtering instead of silently declaring the
 * whole library unread.
 */
function getOpdsProgressAndTimestampsByBookId(
  books: any[],
): { progress: Map<number, number>; timestamps: Map<number, number> } | null {
  if (!fs.existsSync(getKosyncDbPath())) return null;

  const hashToBookId = new Map<string, number>();
  for (const [hash, entry] of Object.entries(getCalibreHashMap(books).map)) {
    if (hash && typeof entry?.id === "number") hashToBookId.set(hash, entry.id);
  }

  return withKosyncDb((db) => {
    const rows = db.query("SELECT document, percentage, timestamp FROM progress").all() as any[];
    const progress = new Map<number, number>();
    const timestamps = new Map<number, number>();
    for (const row of rows) {
      const bookId = hashToBookId.get(String(row?.document ?? ""));
      if (bookId === undefined) continue;
      const ratio = normalizePercentage(row?.percentage);
      const previous = progress.get(bookId);
      if (previous === undefined || ratio > previous) progress.set(bookId, ratio);
      const ts = Number(row?.timestamp);
      if (Number.isFinite(ts) && ts > (timestamps.get(bookId) ?? -Infinity)) {
        timestamps.set(bookId, ts);
      }
    }
    return { progress, timestamps };
  }, { readonly: true });
}

function getOpdsProgressByBookId(books: any[]): Map<number, number> | null {
  return getOpdsProgressAndTimestampsByBookId(books)?.progress ?? null;
}

export function getBookPath(bookId: number): string | null {
  const books = getCalibreBooks();
  const book = books.find((b: any) => b.id === bookId);
  if (book?.path) return book.path;

  try {
    const dbPath = getCalibreDbPath();
    if (fs.existsSync(dbPath)) {
      const db = new Database(dbPath, { readonly: true });
      try {
        db.run("PRAGMA busy_timeout = 3000;");
        const row = db.query("SELECT path FROM books WHERE id = ?").get(bookId) as any;
        if (row?.path) return row.path;
      } finally {
        db.close();
      }
    }
  } catch (_err) {
    void _err;
  }
  return null;
}

export function getMasterCoverPath(bookId: number): string | null {
  const relPath = getBookPath(bookId);
  if (relPath) {
    const libDir = getCalibreLibraryDir();
    const coverPath = path.join(libDir, relPath, "cover.jpg");
    if (fs.existsSync(coverPath)) {
      return coverPath;
    }
  }
  return null;
}

export class SipsConcurrencyLimiter {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(public readonly maxConcurrent = 4) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      if (this.queue.length > 0) {
        const next = this.queue.shift();
        if (next) next();
      }
    }
  }

  getActiveCount(): number {
    return this.active;
  }

  getQueueLength(): number {
    return this.queue.length;
  }
}

export const sipsLimiter = new SipsConcurrencyLimiter(4);

export async function downscaleImageAsync(
  inputPath: string,
  outputPath: string,
  targetWidth: number,
  format: "jpeg" | "webp" = "jpeg",
): Promise<boolean> {
  const sipsBin = getSipsPath();
  if (!fs.existsSync(sipsBin) && sipsBin !== "sips") {
    return false;
  }

  return sipsLimiter.run(async () => {
    if (format === "webp") {
      // 1. First attempt native sips WebP conversion
      try {
        const proc = Bun.spawn(
          [
            sipsBin,
            "-s",
            "format",
            "webp",
            "-Z",
            String(targetWidth),
            inputPath,
            "--out",
            outputPath,
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        let timer: any = null;
        const timeout = new Promise<number>((_, reject) => {
          timer = setTimeout(() => {
            try {
              proc.kill();
            } catch (_killErr) {
              void _killErr;
            }
            reject(new Error("sips timeout"));
          }, 15000);
        });
        const exitCode = await Promise.race([proc.exited, timeout]);
        if (timer) clearTimeout(timer);
        if (exitCode === 0 && fs.existsSync(outputPath)) {
          return true;
        }
      } catch (_sipsErr) {
        void _sipsErr;
      }

      // 2. If native sips webp format fails or is unsupported by OS, downscale via sips to jpeg then convert via cwebp
      const cwebpBin = getCwebpPath();
      if (cwebpBin) {
        const tempJpg = outputPath + `.tmp_${Date.now()}_${Math.random().toString(16).slice(2)}.jpg`;
        try {
          const downProc = Bun.spawn(
            [sipsBin, "-s", "format", "jpeg", "-Z", String(targetWidth), inputPath, "--out", tempJpg],
            { stdout: "ignore", stderr: "ignore" },
          );
          let downTimer: any = null;
          const downTimeout = new Promise<number>((_, reject) => {
            downTimer = setTimeout(() => {
              try {
                downProc.kill();
              } catch (_killErr) {
                void _killErr;
              }
              reject(new Error("sips timeout"));
            }, 15000);
          });
          const downExitCode = await Promise.race([downProc.exited, downTimeout]);
          if (downTimer) clearTimeout(downTimer);
          if (downExitCode === 0 && fs.existsSync(tempJpg)) {
            const cwebpProc = Bun.spawn(
              [cwebpBin, "-q", "80", tempJpg, "-o", outputPath],
              { stdout: "ignore", stderr: "ignore" },
            );
            let cwebpTimer: any = null;
            const cwebpTimeout = new Promise<number>((_, reject) => {
              cwebpTimer = setTimeout(() => {
                try {
                  cwebpProc.kill();
                } catch (_killErr) {
                  void _killErr;
                }
                reject(new Error("cwebp timeout"));
              }, 15000);
            });
            const cwebpExit = await Promise.race([cwebpProc.exited, cwebpTimeout]);
            if (cwebpTimer) clearTimeout(cwebpTimer);
            if (cwebpExit === 0 && fs.existsSync(outputPath)) {
              return true;
            }
          }
        } catch (_cwebpErr) {
          void _cwebpErr;
        } finally {
          if (fs.existsSync(tempJpg)) {
            try {
              fs.unlinkSync(tempJpg);
            } catch (_unErr) {
              void _unErr;
            }
          }
        }
      }

      // WebP conversion failed: do NOT write JPEG into .webp path. Fail cleanly so caller can fall back.
      if (fs.existsSync(outputPath)) {
        try {
          fs.unlinkSync(outputPath);
        } catch (_un) {
          void _un;
        }
      }
      return false;
    }

    // Default: JPEG downscaling
    try {
      const proc = Bun.spawn(
        [sipsBin, "-Z", String(targetWidth), inputPath, "--out", outputPath],
        { stdout: "ignore", stderr: "ignore" },
      );
      let timer: any = null;
      const timeout = new Promise<number>((_, reject) => {
        timer = setTimeout(() => {
          try {
            proc.kill();
          } catch (_killErr) {
            void _killErr;
          }
          reject(new Error("sips timeout"));
        }, 15000);
      });
      const exitCode = await Promise.race([proc.exited, timeout]);
      if (timer) clearTimeout(timer);
      return exitCode === 0 && fs.existsSync(outputPath);
    } catch (err) {
      console.warn("Async sips downscaling failed:", err);
      return false;
    }
  });
}

const UNKNOWN_AUTHOR_TOKENS = new Set([
  "",
  "unknown",
  "anonymous",
  "uncredited",
  "various",
  "various authors",
  "n/a",
  "na",
  "none",
]);

export function stringifyAuthors(val: any): string {
  if (!val) return "";
  if (Array.isArray(val)) {
    return val
      .map((a) => String(a || "").trim())
      .filter(Boolean)
      .join(", ");
  }
  return String(val).trim();
}

export function isAuthorKnown(author: any): boolean {
  const str = stringifyAuthors(author);
  if (!str) return false;
  const clean = str.trim().toLowerCase();
  if (UNKNOWN_AUTHOR_TOKENS.has(clean)) return false;
  return !isJunkAuthor(str);
}

export function matchesActiveBookIdentity(
  activeBook: any,
  cachedTitle: string,
  cachedAuthors?: string | string[] | any,
  filepath?: string,
): boolean {
  if (!activeBook || !cachedTitle) return false;

  const activeTitle = (activeBook.title || "").trim();
  const cTitle = (cachedTitle || "").trim();
  if (!activeTitle || !cTitle) return false;

  // 1. Conservative Title Matching
  // Exact case-insensitive match with standardized whitespace.
  // Symbol-distinct titles (e.g. "Re:Zero" vs "ReZero", "Fate/Zero" vs "Fate: Zero",
  // "Volume 1" vs "Volume 2", or distinct subtitles) are preserved as distinct.
  const normTitleA = activeTitle.replace(/\s+/g, " ").toLowerCase();
  const normTitleB = cTitle.replace(/\s+/g, " ").toLowerCase();
  if (normTitleA !== normTitleB) {
    return false;
  }

  // 2. Author Ownership Validation
  const activeAuthorStr = stringifyAuthors(activeBook.authors);
  const cachedAuthorStr = stringifyAuthors(cachedAuthors);

  const isAlias = Boolean(filepath && filepath.startsWith("alias:"));

  const activeKnown = isAuthorKnown(activeAuthorStr);
  const cachedKnown = isAuthorKnown(cachedAuthorStr);

  // Both authors are known: normalize and compare
  if (activeKnown && cachedKnown) {
    const normA = normalizeAuthorForDedup(activeAuthorStr);
    const normB = normalizeAuthorForDedup(cachedAuthorStr);
    if (normA !== normB) {
      // Contradictory ownership: different authors for same active ID and title
      return false;
    }
    return true;
  }

  // If one author is known and the other is different/unknown:
  // Contradictory or unknown ownership must not be accepted by title resemblance alone
  if (activeKnown !== cachedKnown) {
    return false;
  }

  // Both authors are unknown / uncredited
  if (!activeKnown && !cachedKnown) {
    // Explicit aliases preserve established supported semantics when ownership has not demonstrably changed
    if (isAlias) {
      return activeAuthorStr.toLowerCase() === cachedAuthorStr.toLowerCase();
    }
    // For ordinary filepath hashes, unknown ownership cannot be accepted by title resemblance alone
    return false;
  }

  return false;
}

/**
 * Separate, explicit hash-index refresh path that scans the Calibre library
 * on disk and updates file_hashes cache with binary/content hashes.
 */
export function refreshCalibreHashIndex(options: { forceFreshBooks?: boolean } = {}) {
  let books: any[] = [];
  try {
    const getBooksFn = serverDependencies.getCalibreBooks ?? getCalibreBooks;
    books = getBooksFn(options.forceFreshBooks ?? false);
    if (!Array.isArray(books)) books = [];
  } catch {
    books = [];
  }
  const activeBookById = new Map<number, any>();
  for (const b of books) {
    if (b && typeof b.id === "number") {
      activeBookById.set(b.id, b);
    }
  }

  const selectStmt = cacheDb.prepare(
    "SELECT hash, book_id FROM file_hashes WHERE filepath = ? AND mtime = ?",
  );
  const insertStmt = cacheDb.prepare(
    "INSERT OR REPLACE INTO file_hashes (filepath, mtime, hash, book_id, title, authors, cover) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );

  let indexedCount = 0;

  function scanDir(dir: string) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          scanDir(full);
        } else if (e.name.endsWith(".epub")) {
          const stat = fs.statSync(full);
          const mtime = Math.floor(stat.mtimeMs);

          const cached = selectStmt.get(full + "#bin256", mtime) as any;
          if (!cached || cached.book_id == null) {
            const parentDir = path.basename(path.dirname(full));
            const idMatch = parentDir.match(/\((\d+)\)$/);
            const matchedById = idMatch
              ? books.find((b: any) => b.id === Number(idMatch[1]))
              : null;

            const bookMatch =
              matchedById ||
              books.find(
                (b: any) =>
                  b.title
                    .toLowerCase()
                    .includes(
                      path.basename(e.name, path.extname(e.name)).toLowerCase(),
                    ) ||
                  e.name.toLowerCase().includes(b.title.toLowerCase()),
              );
            const bId = bookMatch ? bookMatch.id : null;
            const bTitle = bookMatch
              ? bookMatch.title
              : path.basename(e.name, path.extname(e.name));
            const bAuthors = bookMatch
              ? bookMatch.authors || "Unknown"
              : "Unknown";
            const bCover = bookMatch ? (bookMatch.cover ? 1 : 0) : 0;

            const h1 = getKOReaderBinary256(full);
            const h2 = getKOReaderPartial512(full);
            const h3 = getFilenameMD5(e.name);
            const h4 = getFilenameMD5(bTitle + ".epub");

            const hashSet = new Set(
              [h1, h2, h3, h4].filter(Boolean) as string[],
            );
            for (const h of hashSet) {
              insertStmt.run(
                full + "#" + h,
                mtime,
                h,
                bId,
                bTitle,
                bAuthors,
                bCover,
              );
              indexedCount++;
            }
            // Only write sentinel when successfully resolved to an active book
            // Unresolved files will be retried on next scan once catalog is available
            if (bId !== null && typeof bId === "number" && bookMatch) {
              insertStmt.run(
                full + "#bin256",
                mtime,
                h1 || "sentinel",
                bId,
                bTitle,
                bAuthors,
                bCover,
              );
            }
          }
        }
      }
    } catch (_e) {
      void _e;
    }
  }

  scanDir(getCalibreLibraryDir());
  return { indexedCount };
}

export function getCalibreHashMap(
  knownBooksInput?: any,
  options?: { scanDisk?: boolean },
) {
  if (options?.scanDisk) {
    try {
      refreshCalibreHashIndex();
    } catch {
      // Outage during disk refresh does not abort hash map lookup
    }
  }

  const map: Record<
    string,
    { id: number; title: string; authors: string; cover: boolean }
  > = {};
  const rejectedHashes = new Set<string>();
  let books: any[] = [];
  let booksFetchFailed = false;

  try {
    if (
      knownBooksInput &&
      typeof knownBooksInput === "object" &&
      "success" in knownBooksInput
    ) {
      books = knownBooksInput.books || [];
      booksFetchFailed = !knownBooksInput.success;
    } else if (Array.isArray(knownBooksInput)) {
      books = knownBooksInput;
      booksFetchFailed = false;
    } else if (serverDependencies.getCalibreBooks) {
      books = serverDependencies.getCalibreBooks();
      booksFetchFailed = !Array.isArray(books);
    } else {
      const res = getCalibreBooksResult();
      books = res.books;
      booksFetchFailed = !res.success;
    }
  } catch {
    booksFetchFailed = true;
    books = [];
  }

  const activeBookById = new Map<number, any>();
  if (!booksFetchFailed) {
    for (const b of books) {
      if (b && typeof b.id === "number") {
        activeBookById.set(b.id, b);
      }
    }
  }

  try {
    const allCached = cacheDb
      .query(
        "SELECT filepath, hash, book_id, title, authors, cover FROM file_hashes",
      )
      .all() as any[];
    for (const row of allCached) {
      if (!row.hash) continue;

      // Unmatched record check: row.book_id must not be null/undefined
      if (row.book_id == null || typeof row.book_id !== "number") {
        continue;
      }

      if (booksFetchFailed) {
        // When catalog fetch fails, we do NOT treat unavailable as confirmed deletion.
        // Preserve existing cached duplicate reservation / safety checks for known cached books.
        if (!map[row.hash]) {
          map[row.hash] = {
            id: row.book_id,
            title: row.title,
            authors: row.authors || "Unknown",
            cover: !!row.cover,
          };
        }
        continue;
      }

      // Catalog was successfully fetched: active book existence check
      const activeBook = activeBookById.get(row.book_id);
      if (!activeBook) {
        // Book was confirmed deleted from Calibre (inactive cached identity)
        rejectedHashes.add(row.hash);
        continue;
      }

      // Exact identity validation (same-ID changed ownership & contradictory author guard)
      if (
        !matchesActiveBookIdentity(
          activeBook,
          row.title,
          row.authors,
          row.filepath,
        )
      ) {
        // Ownership changed / contradictory author / symbol-distinct title
        rejectedHashes.add(row.hash);
        continue;
      }

      // Preserve live identity (neighboring same hash live identities preserved)
      if (!map[row.hash]) {
        map[row.hash] = {
          id: activeBook.id,
          title: activeBook.title,
          authors: activeBook.authors || row.authors || "Unknown",
          cover: !!(activeBook.cover ?? row.cover),
        };
      }
    }
  } catch (_e) {
    void _e;
  }

  return { map, books, booksFetchFailed, rejectedHashes };
}

/**
 * Ingests a single book file into Calibre.
 * Strictly enforces canonical EPUB-only format policy.
 */
export async function ingestBookFile(filePath: string, originalFileName: string, sourceCatalog?: Map<number, string>) {
  const ext = path.extname(originalFileName).toLowerCase();
  const format = ext.replace(/^\./, "").toUpperCase();

  // Enforce EPUB-only canonical format
  if (format !== "EPUB" || !isCanonicalEpub(originalFileName)) {
    return {
      success: false,
      rejected: true,
      format,
      error: `Rejected non-canonical format "${ext}". Only EPUB format is accepted for the canonical collection.`,
    };
  }

  // Enforce physical EPUB container validation before reaching calibredb
  const contentValidation = validateEpubContent(filePath);
  if (!contentValidation.valid) {
    return {
      success: false,
      rejected: true,
      format,
      error: `Invalid EPUB container "${originalFileName}": ${contentValidation.error}`,
    };
  }

  const sanitized = sanitizeMetadata("", "", [], originalFileName);
  const epubMeta = extractEpubMetadata(filePath);
  const candidateTitle = epubMeta.title || sanitized.title;
  const candidateAuthor =
    epubMeta.author && epubMeta.author !== "Unknown"
      ? epubMeta.author
      : sanitized.author;
  const candidateComments = epubMeta.description || "";

  // Junk Ingest Gate: check before calibredb add using candidate metadata
  const junkCheck = await evaluateJunkGate(
    candidateTitle,
    originalFileName,
    candidateAuthor,
  );
  if (junkCheck.quarantined) {
    moveToQuarantine(filePath, path.basename(originalFileName));
    return {
      success: false,
      rejected: true,
      format,
      error: `Quarantined by junk ingest gate: ${junkCheck.reason || "Invalid artifact"}`,
    };
  }

  let books: any[] = [];
  let catalogFetchFailed = false;
  try {
    if (serverDependencies.getCalibreBooks) {
      books = serverDependencies.getCalibreBooks(true);
      if (!Array.isArray(books)) {
        catalogFetchFailed = true;
        books = [];
      }
    } else {
      const res = getCalibreBooksResult(true);
      books = res.books;
      catalogFetchFailed = !res.success;
    }
  } catch {
    catalogFetchFailed = true;
    books = [];
  }
  if (sourceCatalog && catalogFetchFailed) throw new Error("Catalog unavailable");
  const fileHash = getKOReaderBinary256(filePath);

  // 1. Check if exact hash exists in Calibre Library
  // On a cold hash cache, ensure the hash index is populated so exact-content duplicates are not missed
  const { map } = getCalibreHashMap(
    catalogFetchFailed ? { books: [], success: false } : books,
    { scanDisk: true },
  );

  if (fileHash && map[fileHash]) {
    const existing = map[fileHash];
    return {
      success: true,
      duplicate: true,
      bookId: existing.id,
      message: `Book "${existing.title}" is already in your library.`,
    };
  }

  // 2. Check if normalized title already exists
  const incomingSeries = await extractSeriesWithJev(candidateTitle, originalFileName, extractSeries);

  let existingBook: any = null;
  for (const b of books) {
    if (
      await isSameBookAsync(
        {
          title: b.title,
          authors: b.authors,
          series: b.series,
          series_index: b.series_index,
        },
        {
          title: candidateTitle,
          author: candidateAuthor,
          series: incomingSeries,
        },
      )
    ) {
      if (sourceCatalog && existingBook) return { success: false, ambiguous: true };
      existingBook = b;
      if (!sourceCatalog) break;
    }
  }

  if (existingBook) {
    return {
      success: true,
      duplicate: true,
      bookId: existingBook.id,
      message: `Book "${existingBook.title}" already exists in your library.`,
    };
  }

  // 3. Brand new book: Categorize & detect language before adding to Calibre
  const preClassification = await resolveBookLanguageAndTags({
    title: candidateTitle,
    author: candidateAuthor,
    comments: candidateComments,
    filename: originalFileName,
    tags: sanitized.tags || [],
    embeddedLanguage: epubMeta.language,
  });

  const addArgs = [
    "add",
    filePath,
    "--with-library",
    SERVER_URL,
    "--automerge",
    "ignore",
  ];
  if (preClassification.language && preClassification.language !== "other") {
    addArgs.push("--languages", preClassification.language);
  }
  if (preClassification.tags.length > 0)
    addArgs.push("--tags", preClassification.tags.join(","));
  if (epubMeta.title) addArgs.push("--title", epubMeta.title);
  if (epubMeta.author && epubMeta.author !== "Unknown")
    addArgs.push("--authors", epubMeta.author);

  const addRes = runCalibredb(addArgs);

  if (addRes.status === 0) {
    const match = addRes.stdout?.match(/Added book ids?:?\s*([0-9]+)/i);
    const newId = match ? parseInt(match[1], 10) : null;
    if (sourceCatalog) {
      const reports = addRes.stdout.split(/\r?\n/).filter(line => /Added book ids?/i.test(line));
      if (!newId || !Number.isSafeInteger(newId) || reports.length !== 1 ||
          !/^Added book ids?:?\s*\d+$/i.test(reports[0].trim())) return { success: false, missingId: true };
      if (sourceCatalog.has(newId) || !readSourceCatalog().epubs.has(newId)) throw new CatalogMismatch();
    }

    if (newId) {
      const freshBooks = getCalibreBooks(true);
      const newBook = freshBooks.find((b: any) => b.id === newId);
      if (newBook) {
        const clean = sanitizeMetadata(
          newBook.title,
          newBook.authors,
          newBook.tags,
          originalFileName,
        );
        const finalAuthor = await cleanAuthorWithJev(clean.author || newBook.authors, clean.title || newBook.title);
        const finalClassification = await resolveBookLanguageAndTags({
          title: clean.title || newBook.title || candidateTitle,
          author: finalAuthor || candidateAuthor,
          comments: candidateComments,
          filename: originalFileName,
          tags: clean.tags || [],
          embeddedLanguage: epubMeta.language,
        });

        const setArgs = [
          "set_metadata",
          String(newId),
          "--with-library",
          SERVER_URL,
        ];
        if (clean.title && clean.title !== newBook.title)
          setArgs.push("--field", `title:${clean.title}`);
        if (finalAuthor && finalAuthor !== newBook.authors)
          setArgs.push("--field", `authors:${finalAuthor}`);
        if (finalClassification.tags.length)
          setArgs.push("--field", `tags:${finalClassification.tags.join(",")}`);
        if (finalClassification.language !== "other") {
          setArgs.push("--field", `languages:${finalClassification.language}`);
        }
        if (!newBook.series && incomingSeries) {
          setArgs.push("--field", `series:${incomingSeries.series}`);
          setArgs.push("--field", `series_index:${incomingSeries.volume}`);
        }

        // Check if comments metadata is empty or placeholder and auto-populate
        let synopsis: string | null = null;
        if (isCommentsEmpty(newBook.comments)) {
          synopsis = extractEpubDescription(filePath);
          if (!synopsis && candidateComments && !isCommentsEmpty(candidateComments)) {
            synopsis = sanitizeSynopsis(candidateComments);
          }
          if (synopsis && !isCommentsEmpty(synopsis)) {
            setArgs.push("--field", `comments:${synopsis}`);
          }
        }

        if (setArgs.length > 4) {
          runCalibredb(setArgs);
        }

        // If comments was empty and EPUB had no synopsis, attempt online auto-enrichment in background
        if (isCommentsEmpty(newBook.comments) && !synopsis) {
          autoEnrichBookSynopsis(newId, {
            filePath,
            title: clean.title || newBook.title || candidateTitle,
            author: finalAuthor || candidateAuthor,
            series: incomingSeries?.series || newBook.series,
            series_index: incomingSeries?.volume || newBook.series_index,
            tags: finalClassification.tags || [],
            filename: originalFileName,
          })
            .then((res) => {
              if (res.enriched) getCalibreBooks(true);
            })
            .catch(() => {});
        }

        // Durable Metadata Enrichment via Job Queue (survives restarts, auto-retries)
        const isManga =
          format === "CBZ" ||
          format === "CBR" ||
          (finalClassification.tags || []).some((t) => /manga|comic/i.test(t));
        jobQueue.enqueue("metadata_enrich", {
          bookId: newId,
          title: clean.title,
          author: finalAuthor,
          filename: originalFileName,
          tags: finalClassification.tags || [],
          isManga,
        });
      }
    }

    return {
      success: true,
      duplicate: false,
      bookId: newId,
      message: `Added "${sanitized.title}" to library`,
    };
  } else {
    return {
      success: false,
      error: addRes.stderr || "Failed to add book",
    };
  }
}

function getKosyncProgress() {
  try {
    return (
      withKosyncDb(
        (db) => {
          const rows = db
            .query(
              "SELECT id, document, progress, percentage, device, device_id, filename, title, authors, timestamp FROM progress ORDER BY timestamp DESC LIMIT 50;",
            )
            .all() as any[];

          let { map, books, booksFetchFailed, rejectedHashes } =
            getCalibreHashMap();

          let refreshedIndex = false;
          const bookById = new Map<number, any>();
          for (const b of books) {
            if (typeof b?.id === "number") bookById.set(b.id, b);
          }

          return rows.map((r) => {
            let displayTitle = r.title || r.filename;
            let displayAuthors = r.authors;
            let bookId: number | null = null;
            let cover: boolean = false;

            if (map[r.document]) {
              displayTitle = map[r.document].title;
              displayAuthors = map[r.document].authors;
              bookId = map[r.document].id;
              cover = map[r.document].cover;
            }

            // If this document was explicitly rejected by U12 identity validation
            // (e.g. book deleted, or same-ID contradictory author, or symbol-distinct title),
            // do NOT allow fuzzy title-only fallback to override that rejection!
            let wasRejected = rejectedHashes && rejectedHashes.has(r.document);

            // Cold-cache resilience: if document hash missed the map and was not rejected,
            // refresh the hash index explicitly once before relying on title/filename fallback
            if (
              !bookId &&
              !wasRejected &&
              r.document &&
              !booksFetchFailed &&
              books.length > 0
            ) {
              if (!refreshedIndex) {
                refreshedIndex = true;
                refreshCalibreHashIndex();
                const refreshed = getCalibreHashMap(books);
                map = refreshed.map;
                rejectedHashes = refreshed.rejectedHashes;
                wasRejected = rejectedHashes && rejectedHashes.has(r.document);
              }
              if (map[r.document]) {
                displayTitle = map[r.document].title;
                displayAuthors = map[r.document].authors;
                bookId = map[r.document].id;
                cover = map[r.document].cover;
              }
            }

            if (!bookId && !wasRejected && (r.title || r.filename)) {
              // Strip terminal extension (.epub, .kepub.epub) from filename when title is missing
              const rawTitle = (
                r.title ||
                (r.filename
                  ? r.filename.replace(/\.(epub|kepub\.epub)$/i, "")
                  : "")
              ).trim();
              const bookMatch = books.find((b: any) =>
                matchesActiveBookIdentity(b, rawTitle, r.authors),
              );

              if (bookMatch) {
                bookId = bookMatch.id;
                cover = !!bookMatch.cover;
                displayTitle = bookMatch.title;
                displayAuthors = bookMatch.authors || displayAuthors;
              }
            }

            if (!bookId && !wasRejected) {
              try {
                const alias = db
                  .query(
                    "SELECT canonical_id, normalized_title, normalized_authors FROM document_aliases WHERE document_hash = ?",
                  )
                  .get(r.document) as any;

                if (alias) {
                  const bookMatch = books.find((b: any) =>
                    matchesActiveBookIdentity(
                      b,
                      alias.normalized_title,
                      alias.normalized_authors,
                      `alias:${r.document}`,
                    ),
                  );
                  if (bookMatch) {
                    bookId = bookMatch.id;
                    cover = !!bookMatch.cover;
                    displayTitle = bookMatch.title;
                    displayAuthors = bookMatch.authors || displayAuthors;
                  } else {
                    displayTitle = alias.normalized_title;
                    displayAuthors =
                      alias.normalized_authors || "Unknown Author";
                  }
                }
              } catch (_e) {
                void _e;
              }
            }

            if (!displayTitle) {
              const match = books.find(
                (b: any) =>
                  cleanString(b.title).toLowerCase() ===
                  cleanString(r.filename || "").toLowerCase(),
              );
              if (match) {
                displayTitle = match.title;
                displayAuthors = match.authors;
                bookId = match.id;
                cover = !!match.cover;
              } else {
                displayTitle = "Active Reading Session";
                displayAuthors = "KOReader Document";
              }
            }

            if (displayTitle) {
              displayTitle = cleanString(displayTitle);
              if (displayTitle.endsWith(".epub")) {
                displayTitle = displayTitle.replace(/\.epub$/i, "");
              }
            }

            // Normalize percentage to a clean 0..1 float ratio
            let rawPct =
              typeof r.percentage === "number"
                ? r.percentage
                : parseFloat(r.percentage);
            if (Number.isNaN(rawPct) || rawPct === undefined) rawPct = 0;
            const normalizedRatio = rawPct > 1 ? rawPct / 100 : rawPct;
            const percentage = Math.max(0, Math.min(1, normalizedRatio));

            const matchedBook = bookId !== null ? bookById.get(bookId) : undefined;
            const seriesName = matchedBook?.series ? cleanString(matchedBook.series) : undefined;
            const rawSeriesIndex = matchedBook?.series_index != null ? Number(matchedBook.series_index) : undefined;
            const seriesIndex =
              rawSeriesIndex !== undefined && Number.isFinite(rawSeriesIndex) && rawSeriesIndex > 0
                ? rawSeriesIndex
                : undefined;

            return {
              ...r,
              percentage,
              displayTitle,
              displayAuthors: cleanString(displayAuthors) || "Unknown Author",
              bookId,
              cover,
              ...(seriesName ? { series: seriesName } : {}),
              ...(seriesIndex !== undefined ? { seriesIndex } : {}),
            };
          });
        },
        { readonly: true },
      ) || []
    );
  } catch (e) {
    console.error("Error reading kosync db:", e);
  }
  return [];
}

function extractHighlightsFromSdr(
  bookId: number,
): Array<{ text: string; notes: string; datetime: string; page?: number; chapter?: string }> {
  const highlights: Array<{
    text: string;
    notes: string;
    datetime: string;
    page?: number;
    chapter?: string;
  }> = [];
  try {
    const books = getCalibreBooks();
    const book = books.find((b: any) => b.id === bookId);
    if (!book) return highlights;

    const parseLuaFile = (filePath: string) => {
      try {
        const luaContent = fs.readFileSync(filePath, "utf8");
        const parsed = extractHighlightsFromLua(luaContent);
        for (const h of parsed.highlights) {
          let pageNum: number | undefined;
          if (typeof h.page === "number") {
            pageNum = h.page;
          } else if (h.page) {
            const n = parseInt(String(h.page), 10);
            if (!Number.isNaN(n)) pageNum = n;
          }
          highlights.push({
            text: h.text,
            notes: h.notes || "",
            datetime: h.datetime || new Date().toISOString(),
            page: pageNum,
            chapter: h.chapter,
          });
        }
      } catch (_parseErr) {
        void _parseErr;
      }
    };

    // 1. Direct targeted check in book directory
    if (book.path) {
      const bookFolder = path.join(getCalibreLibraryDir(), book.path);
      if (fs.existsSync(bookFolder)) {
        const entries = fs.readdirSync(bookFolder, { withFileTypes: true });
        for (const e of entries) {
          if (e.isDirectory() && e.name.endsWith(".sdr")) {
            const sdrDir = path.join(bookFolder, e.name);
            const sdrFiles = fs.readdirSync(sdrDir);
            for (const f of sdrFiles) {
              if (f.endsWith(".lua")) {
                parseLuaFile(path.join(sdrDir, f));
              }
            }
          }
        }
      }
    }

    if (highlights.length > 0) {
      return highlights;
    }
  } catch (e) {
    console.error("Error extracting SDR highlights:", e);
  }
  return highlights;
}

export async function searchAllBookSources(query: string) {
  const results: any[] = [];
  const cleanQ = cleanString(query);

  // 1. Google Books
  try {
    const gRes = await safeFetchWithSsrf(
      `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(cleanQ)}&maxResults=5`,
    );
    if (gRes.ok) {
      const data = (await gRes.json()) as any;
      if (data.items) {
        for (const item of data.items) {
          const info = item.volumeInfo || {};
          let cover =
            info.imageLinks?.extraLarge ||
            info.imageLinks?.large ||
            info.imageLinks?.medium ||
            info.imageLinks?.thumbnail ||
            "";
          if (cover)
            cover = cover
              .replace("http://", "https://")
              .replace("&edge=curl", "");

          results.push({
            title: cleanString(info.title || ""),
            authors: (info.authors || []).map(cleanString).join(", "),
            publisher: cleanString(info.publisher || ""),
            publishedDate: info.publishedDate || "",
            description: info.description || "",
            coverUrl: cover,
            tags: (info.categories || []).map(cleanString).filter(Boolean),
            pageCount: info.pageCount || null,
            source: "Google Books",
          });
        }
      }
    }
  } catch (_e) {
    void _e;
  }

  // 2. OpenLibrary
  try {
    const olRes = await safeFetchWithSsrf(
      `https://openlibrary.org/search.json?q=${encodeURIComponent(cleanQ)}&limit=5`,
    );
    if (olRes.ok) {
      const data = (await olRes.json()) as any;
      if (data.docs) {
        for (const doc of data.docs) {
          const coverId = doc.cover_i;
          results.push({
            title: cleanString(doc.title || ""),
            authors: (doc.author_name || []).map(cleanString).join(", "),
            publisher: cleanString((doc.publisher || [])[0] || ""),
            publishedDate: doc.first_publish_year
              ? String(doc.first_publish_year)
              : "",
            description: Array.isArray(doc.first_sentence)
              ? doc.first_sentence[0]
              : doc.first_sentence || "",
            coverUrl: coverId
              ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg`
              : "",
            tags: (doc.subject ? doc.subject.slice(0, 4) : [])
              .map(cleanString)
              .filter(Boolean),
            pageCount: doc.number_of_pages_median || null,
            source: "OpenLibrary",
          });
        }
      }
    }
  } catch (_e) {
    void _e;
  }

  return results;
}

function jsonResponse(data: any, status = 200, origin?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
    "X-Content-Type-Options": "nosniff",
  };

  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers["Vary"] = "Origin";
  }

  return new Response(JSON.stringify(data), { status, headers });
}

const SOURCE_FEED_CACHE_LIMIT = 32;
const SOURCE_IMPORT_BODY_LIMIT = 4096;
const SOURCE_PAGE_LIMIT = 10000;
const sourceFeedCache = new WeakMap<Source, Map<string, { expiresAt: number; result: SourcePage }>>();

class SourceFeedTimeoutError extends Error {}

function normalizeSourceBook(source: Source, value: unknown): SourceBook | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.key !== "string" || typeof raw.title !== "string" || typeof raw.author !== "string" || typeof raw.url !== "string") return null;
  const key = raw.key.trim();
  const title = raw.title.trim();
  if (!key || key.length > 512 || !title) return null;
  let url: string;
  try {
    url = assertTrustedSourceUrl(source, raw.url);
  } catch {
    return null;
  }
  let cover: string | undefined;
  if (typeof raw.cover === "string" && raw.cover.trim()) {
    try {
      const parsed = new URL(raw.cover.trim());
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password && (!parsed.port || parsed.port === "443")) cover = parsed.href;
    } catch {
      cover = undefined;
    }
  }
  return {
    key,
    title: title.slice(0, 1024),
    author: raw.author.trim().slice(0, 512),
    url,
    ...(cover ? { cover } : {}),
  };
}

async function getSourceFeedForQuery(source: Source, query: string, page: number): Promise<SourcePage> {
  const cacheKey = JSON.stringify([query, page]);
  const cached = sourceFeedCache.get(source)?.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  const timeoutMs = Math.max(1, serverDependencies.sourceFeedTimeoutMs ?? SOURCE_FEED_TIMEOUT_MS);
  const maxItems = Math.max(1, serverDependencies.sourceFeedMaxItems ?? SOURCE_FEED_MAX_ITEMS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      Promise.resolve().then(async () => source.feedPage
        ? source.feedPage(query, page)
        : { items: await source.feed!(query), nextPage: null }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SourceFeedTimeoutError("Source feed timed out")), timeoutMs);
      }),
    ]);
    if (!Array.isArray(raw?.items) || (raw.nextPage !== null && raw.nextPage !== page + 1)) {
      throw new Error("Source feed returned malformed data");
    }
    if (source.feedPage && raw.items.length > maxItems) throw new Error("Source page exceeds the item limit");
    const items: SourceBook[] = [];
    const seen = new Set<string>();
    for (const value of raw.items) {
      if (items.length >= maxItems) break;
      const item = normalizeSourceBook(source, value);
      if (!item || seen.has(item.key)) continue;
      seen.add(item.key);
      items.push(item);
    }
    let perSource = sourceFeedCache.get(source);
    if (!perSource) {
      perSource = new Map();
      sourceFeedCache.set(source, perSource);
    }
    if (perSource.size >= SOURCE_FEED_CACHE_LIMIT) {
      const oldest = perSource.keys().next().value;
      if (oldest !== undefined) perSource.delete(oldest);
    }
    const result = { items, nextPage: page === SOURCE_PAGE_LIMIT ? null : raw.nextPage };
    perSource.set(cacheKey, { expiresAt: Date.now() + SOURCE_FEED_CACHE_TTL_MS, result });
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function sourceMethodNotAllowed(origin: string | undefined, allow: string): Response {
  const response = jsonResponse({ error: "Method not allowed" }, 405, origin);
  response.headers.set("Allow", allow);
  return response;
}

class CatalogMismatch extends Error {}

// The normal catalog fallback reads from the writer itself and can hide a split library.
function readSourceCatalog() {
  const db = new Database(getCalibreDbPath(), { readonly: true });
  try {
    const rows = db.query(
      "SELECT id, uuid, EXISTS(SELECT 1 FROM data WHERE book = books.id AND format = 'EPUB') AS epub FROM books",
    ).all() as { id: number; uuid: string; epub: number }[];
    return {
      ids: new Map(rows.map(row => [row.id, row.uuid])),
      epubs: new Set(rows.filter(row => row.epub).map(row => row.id)),
    };
  } finally { db.close(); }
}

function checkSourceCatalog() {
  const list = runCalibredb(["list", "--with-library", SERVER_URL, "--fields", "id,uuid", "--for-machine"]);
  const writer = list.status === 0 && safeParseJson(list.stdout);
  if (!Array.isArray(writer)) throw new Error("Writer unavailable");
  const catalog = readSourceCatalog();
  if (writer.length !== catalog.ids.size || new Set(writer.map(row => row.id)).size !== writer.length ||
      writer.some(row => !row.uuid || catalog.ids.get(row.id) !== row.uuid)) throw new CatalogMismatch();
  return catalog;
}

const importFailures = {
  download_failed: ["Download", 502, "Could not download the EPUB."],
  download_timeout: ["Download", 504, "The download timed out."],
  invalid_epub: ["EPUB Validation", 422, "The file did not pass EPUB validation."],
  catalog_mismatch: ["Calibre", 409, "Catalog mismatch. Check the library before retrying."],
  missing_id: ["Calibre", 502, "Calibre returned no verified book ID. Check the library before retrying."],
  ambiguous: ["Calibre", 409, "Multiple library records match this book."],
  calibre_failed: ["Calibre", 502, "Could not confirm the import. Check the library before retrying."],
} as const;

async function handleSourceRoutes(
  req: Request,
  url: URL,
  corsOrigin: string | undefined,
  server?: any,
): Promise<Response | null> {
  if (url.pathname !== "/api/sources" && !url.pathname.startsWith("/api/sources/")) return null;
  const method = req.method.toUpperCase();

  if (url.pathname === "/api/sources") {
    if (method !== "GET") return sourceMethodNotAllowed(corsOrigin, "GET");
    return jsonResponse({
      sources: listSources().map((source) => ({ id: source.id, label: source.label, kind: source.kind })),
    }, 200, corsOrigin);
  }

  const match = url.pathname.match(/^\/api\/sources\/([a-z][a-z0-9-]{0,31})\/(feed|import)$/);
  if (!match) return jsonResponse({ error: "Source not found" }, 404, corsOrigin);
  const id = match[1];
  const operation = match[2];
  if (operation === "feed" && method !== "GET") return sourceMethodNotAllowed(corsOrigin, "GET");
  if (operation === "import" && method !== "POST") return sourceMethodNotAllowed(corsOrigin, "POST");

  const source = getSource(id);
  if (!source) return jsonResponse({ error: "Source not found" }, 404, corsOrigin);

  if (operation === "feed") {
    if (!source.feed && !source.feedPage) {
      return jsonResponse({ error: "This source does not support feeds" }, 400, corsOrigin);
    }
    const rawQuery = url.searchParams.get("q") ?? "";
    if (rawQuery.length > SOURCE_QUERY_MAX_LENGTH) {
      return jsonResponse({ error: "Query is too long" }, 400, corsOrigin);
    }
    const pages = url.searchParams.getAll("page");
    const rawPage = pages[0] ?? "1";
    const page = Number(rawPage);
    if (pages.length > 1 || !/^[0-9]+$/.test(rawPage) || page < 1 || page > SOURCE_PAGE_LIMIT) {
      return jsonResponse({ error: "Invalid page number" }, 400, corsOrigin);
    }
    if (!source.feedPage && page !== 1) {
      return jsonResponse({ error: "This source does not support pagination" }, 400, corsOrigin);
    }
    try {
      const result = await getSourceFeedForQuery(source, rawQuery.trim(), page);
      return jsonResponse(source.feedPage ? result : { items: result.items }, 200, corsOrigin);
    } catch (error: any) {
      if (error instanceof SourceFeedTimeoutError) {
        return jsonResponse({ error: "Source feed timed out" }, 504, corsOrigin);
      }
      return jsonResponse({ error: sanitizeErrorMessage(error) }, 502, corsOrigin);
    }
  }

  if (source.kind !== "epub" || typeof source.resolve !== "function") {
    return jsonResponse({ error: "This source does not support EPUB import" }, 400, corsOrigin);
  }
  const contentType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return jsonResponse({ error: "Content-Type must be application/json" }, 415, corsOrigin);
  }
  const declaredLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > SOURCE_IMPORT_BODY_LIMIT) {
    return jsonResponse({ error: "Request body is too large" }, 413, corsOrigin);
  }
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return jsonResponse({ error: "Could not read the request body" }, 400, corsOrigin);
  }
  if (new TextEncoder().encode(rawBody).byteLength > SOURCE_IMPORT_BODY_LIMIT) {
    return jsonResponse({ error: "Request body is too large" }, 413, corsOrigin);
  }
  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400, corsOrigin);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "The body must be a JSON object with only key" }, 400, corsOrigin);
  }
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "key") {
    return jsonResponse({ error: "The body must contain only key" }, 400, corsOrigin);
  }
  const key = body.key;
  if (
    typeof key !== "string" ||
    !key.trim() ||
    key.length > SOURCE_KEY_MAX_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(key)
  ) {
    return jsonResponse({ error: "Invalid key" }, 400, corsOrigin);
  }

  server?.timeout?.(req, 255);
  const fail = (reason: keyof typeof importFailures) => {
    const [stage, status, error] = importFailures[reason];
    console.error(`[source-import] source=${id} stage=${stage} status=${status} reason=${reason}`);
    return jsonResponse({ ok: false, stage, error }, status, corsOrigin);
  };
  const importer = serverDependencies.sourceImporter;
  let prepared;
  if (!importer) {
    try {
      prepared = await downloadSourceEpub(source, key);
    } catch (error) {
      return fail(error instanceof Error && /timed out/i.test(error.message) ? "download_timeout" : "download_failed");
    }
  }
  try {
    const before = checkSourceCatalog();
    const result = importer ? await importer(source, key)
      : await ingestBookFile(prepared!.filePath, prepared!.fileName, before.ids);
    if (result?.rejected) return fail("invalid_epub");
    if (result?.ambiguous) return fail("ambiguous");
    if (result?.missingId) return fail("missing_id");
    if (result?.success !== true) return fail("calibre_failed");
    const { bookId, duplicate } = result;
    if (!Number.isSafeInteger(bookId) || bookId <= 0 || typeof duplicate !== "boolean") return fail("missing_id");
    const after = checkSourceCatalog();
    if (!after.epubs.has(bookId) || (duplicate
      ? !before.epubs.has(bookId) || before.ids.get(bookId) !== after.ids.get(bookId)
      : before.ids.has(bookId))) return fail("catalog_mismatch");
    return jsonResponse({ ok: true, result: { success: true, bookId, duplicate } }, 200, corsOrigin);
  } catch (error) {
    return fail(error instanceof CatalogMismatch ? "catalog_mismatch" : "calibre_failed");
  } finally {
    prepared?.cleanup();
  }
}

function etagMatchesHeader(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch || !etag) return false;
  const target = etag.replace(/^W\//i, "").trim();
  for (const rawPart of ifNoneMatch.split(",")) {
    const candidate = rawPart.trim();
    if (candidate === "*") return true;
    if (candidate.replace(/^W\//i, "").trim() === target) {
      return true;
    }
  }
  return false;
}

export interface ProxyPathValidationResult {
  valid: boolean;
  error?: string;
  canonicalPath?: string;
}

/**
 * Strictly validates and canonicalizes proxy paths and query strings before forwarding.
 * Rejects path traversal, %2e%2e, backslashes, null bytes, duplicate slashes, and control characters.
 */
export function validateAndCanonicalizeProxyPath(
  rawPath: string,
  rawSearch: string = "",
): ProxyPathValidationResult {
  if (!rawPath || !rawPath.startsWith("/")) {
    return { valid: false, error: "Path must start with /" };
  }

  // 1. Reject raw null bytes, backslashes, control characters, and duplicate slashes
  if (
    /[\0\r\n\t\x00-\x1f\x7f\\]/.test(rawPath) ||
    /%00/i.test(rawPath) ||
    /%5c/i.test(rawPath) ||
    /%0[0-9a-f]|%1[0-9a-f]|%7f/i.test(rawPath) ||
    rawPath.includes("//")
  ) {
    return {
      valid: false,
      error: "Path contains disallowed characters or duplicate slashes",
    };
  }

  // Check query string for null bytes or control characters as well
  if (
    rawSearch &&
    (/[\0\r\n\t\x00-\x1f\x7f\\]/.test(rawSearch) ||
      /%00/i.test(rawSearch) ||
      /%5c/i.test(rawSearch) ||
      /%0[0-9a-f]|%1[0-9a-f]|%7f/i.test(rawSearch))
  ) {
    return {
      valid: false,
      error: "Query string contains disallowed characters",
    };
  }

  // 2. Reject encoded path traversal tokens before decoding
  if (
    /%2e%2e/i.test(rawPath) ||
    /%2e\./i.test(rawPath) ||
    /\.%2e/i.test(rawPath) ||
    /%2f/i.test(rawPath) ||
    /%252e/i.test(rawPath) ||
    /%252f/i.test(rawPath)
  ) {
    return { valid: false, error: "Encoded path traversal sequence detected" };
  }

  // 3. Decode URI components safely
  let decoded: string;
  try {
    decoded = decodeURI(rawPath);
  } catch {
    return { valid: false, error: "Malformed URI encoding in path" };
  }

  // 4. Verify decoded path doesn't contain backslashes, nulls, control characters, or unrolled traversal
  if (
    /[\0\r\n\t\x00-\x1f\x7f\\]/.test(decoded) ||
    /%2e%2e/i.test(decoded) ||
    /%2f/i.test(decoded)
  ) {
    return {
      valid: false,
      error: "Decoded path contains control characters, backslashes, or nested traversal",
    };
  }

  // 5. Check path segments for traversal or empty segments
  const segments = decoded.split("/");
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "" && i < segments.length - 1) {
      return { valid: false, error: "Duplicate slashes in path" };
    }
    if (seg === "." || seg === "..") {
      return { valid: false, error: "Path traversal detected" };
    }
  }

  // 6. Strict pattern matching
  // Route A: /favicon.png
  if (rawPath === "/favicon.png") {
    return { valid: true, canonicalPath: "/favicon.png" };
  }

  // Route B: /opds or /opds/...
  if (rawPath === "/opds" || rawPath.startsWith("/opds/")) {
    for (let i = 2; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg && i === segments.length - 1) continue;
      if (!/^[a-zA-Z0-9_\-\.~%!$&'()*+,;=:@]+$/.test(seg)) {
        return {
          valid: false,
          error: "Disallowed characters in OPDS path segment",
        };
      }
    }
    return { valid: true, canonicalPath: rawPath };
  }

  // Route C: /get/<format>/<id>/<library>
  if (rawPath.startsWith("/get/")) {
    if (segments.length !== 5) {
      return {
        valid: false,
        error:
          "Calibre get URL must follow /get/<format>/<id>/<library> structure",
      };
    }
    const [, , format, idStr, library] = segments;
    if (!/^[a-zA-Z0-9_-]+$/.test(format)) {
      return { valid: false, error: "Invalid format in get URL" };
    }
    if (!/^[1-9][0-9]*$/.test(idStr)) {
      return { valid: false, error: "Invalid numeric ID in get URL" };
    }
    if (!/^[a-zA-Z0-9_\-\.~%]+$/.test(library)) {
      return { valid: false, error: "Invalid library name in get URL" };
    }
    return { valid: true, canonicalPath: rawPath };
  }

  return { valid: false, error: "Not an OPDS or Calibre asset route" };
}

export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  // Strictly exclude streaming and binary types
  if (
    lower.includes("text/event-stream") ||
    lower.includes("application/x-ndjson") ||
    lower.includes("application/octet-stream") ||
    lower.includes("application/epub+zip") ||
    (lower.includes("image/") && !lower.includes("image/svg+xml")) ||
    lower.includes("video/") ||
    lower.includes("audio/") ||
    lower.includes("font/")
  ) {
    return false;
  }
  return (
    lower.includes("application/json") ||
    lower.includes("text/html") ||
    lower.includes("text/plain") ||
    lower.includes("text/css") ||
    lower.includes("text/javascript") ||
    lower.includes("application/javascript") ||
    lower.includes("application/xml") ||
    lower.includes("text/xml") ||
    lower.includes("application/atom+xml") ||
    lower.includes("image/svg+xml")
  );
}

export function appendVary(headers: Headers, headerName: string): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", headerName);
  } else {
    const parts = existing.split(",").map((s) => s.trim().toLowerCase());
    if (!parts.includes(headerName.toLowerCase())) {
      headers.set("Vary", `${existing}, ${headerName}`);
    }
  }
}

export function getPreferredEncoding(
  acceptEncoding: string | null,
): "gzip" | "deflate" | null {
  if (!acceptEncoding) return null;

  // Parse comma-separated encodings with quality values (RFC 7231 / RFC 9110)
  // e.g. "gzip;q=1.0, deflate;q=0.5, *;q=0"
  const entries: Array<{ encoding: string; q: number }> = [];
  const parts = acceptEncoding.split(",");

  for (const part of parts) {
    const [rawEncoding, ...params] = part.trim().split(";");
    const enc = rawEncoding.trim().toLowerCase();
    if (!enc) continue;

    let q = 1.0;
    for (const p of params) {
      const trimmed = p.trim().toLowerCase();
      if (trimmed.startsWith("q=")) {
        const parsedQ = parseFloat(trimmed.slice(2));
        if (!isNaN(parsedQ)) {
          q = Math.max(0, Math.min(1, parsedQ));
        }
      }
    }
    entries.push({ encoding: enc, q });
  }

  // Find explicit q-value for gzip, deflate, and wildcard *
  let gzipQ = -1;
  let deflateQ = -1;
  let wildcardQ = -1;

  for (const { encoding, q } of entries) {
    if (encoding === "gzip") gzipQ = q;
    else if (encoding === "deflate") deflateQ = q;
    else if (encoding === "*") wildcardQ = q;
  }

  // Fallback to wildcard if not explicitly defined
  if (gzipQ === -1 && wildcardQ !== -1) gzipQ = wildcardQ;
  if (deflateQ === -1 && wildcardQ !== -1) deflateQ = wildcardQ;

  // Must have q > 0 to be acceptable
  const gzipAcceptable = gzipQ > 0;
  const deflateAcceptable = deflateQ > 0;

  if (gzipAcceptable && deflateAcceptable) {
    // Prefer higher q-value; default to gzip if equal
    return gzipQ >= deflateQ ? "gzip" : "deflate";
  }
  if (gzipAcceptable) return "gzip";
  if (deflateAcceptable) return "deflate";

  return null;
}

export async function compressResponseIfNeeded(
  res: Response,
  req: Request,
): Promise<Response> {
  // Never compress non-200 / 204 / 304 / 206 Partial Content
  if (
    res.status === 204 ||
    res.status === 304 ||
    res.status === 206 ||
    res.status < 200 ||
    !res.body ||
    req.method.toUpperCase() === "HEAD"
  ) {
    return res;
  }

  // Never compress if partial content range or explicitly forbidden from transforming
  if (
    res.headers.has("Content-Range") ||
    res.headers.get("Cache-Control")?.includes("no-transform") ||
    res.headers.has("Content-Encoding")
  ) {
    return res;
  }

  if (res.headers.get("X-Skip-Compression") === "1") {
    const cleanHeaders = new Headers(res.headers);
    cleanHeaders.delete("X-Skip-Compression");
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: cleanHeaders,
    });
  }

  // Cap sync buffering to 10MB to avoid event loop stalls
  const declaredLen = parseInt(res.headers.get("Content-Length") || "0", 10);
  if (declaredLen > 10 * 1024 * 1024) {
    return res;
  }

  const contentType = res.headers.get("Content-Type");
  if (!isCompressibleContentType(contentType)) {
    return res;
  }

  const acceptEncoding = req.headers.get("accept-encoding");
  const encoding = getPreferredEncoding(acceptEncoding);

  if (!encoding) {
    const newHeaders = new Headers(res.headers);
    appendVary(newHeaders, "Accept-Encoding");
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: newHeaders,
    });
  }

  let bodyBuffer: Buffer;
  try {
    const arrayBuf = await res.arrayBuffer();
    bodyBuffer = Buffer.from(arrayBuf);
  } catch (_e) {
    void _e;
    return res;
  }

  if (bodyBuffer.length <= 1024 || bodyBuffer.length > 10 * 1024 * 1024) {
    const newHeaders = new Headers(res.headers);
    newHeaders.set("Content-Length", String(bodyBuffer.length));
    appendVary(newHeaders, "Accept-Encoding");
    return new Response(bodyBuffer, {
      status: res.status,
      statusText: res.statusText,
      headers: newHeaders,
    });
  }

  let compressed: Uint8Array | Buffer;
  try {
    if (encoding === "gzip") {
      compressed =
        typeof (globalThis as any).Bun?.gzipSync === "function"
          ? (globalThis as any).Bun.gzipSync(bodyBuffer)
          : zlib.gzipSync(bodyBuffer);
    } else {
      compressed =
        typeof (globalThis as any).Bun?.deflateSync === "function"
          ? (globalThis as any).Bun.deflateSync(bodyBuffer)
          : zlib.deflateSync(bodyBuffer);
    }
  } catch (err) {
    console.error(`[Server] Compression failed (${encoding}):`, err);
    const fallbackHeaders = new Headers(res.headers);
    appendVary(fallbackHeaders, "Accept-Encoding");
    return new Response(bodyBuffer, {
      status: res.status,
      statusText: res.statusText,
      headers: fallbackHeaders,
    });
  }

  const newHeaders = new Headers(res.headers);
  newHeaders.set("Content-Encoding", encoding);
  newHeaders.set("Content-Length", String(compressed.byteLength));
  appendVary(newHeaders, "Accept-Encoding");
  const existingEtag = newHeaders.get("ETag");
  if (existingEtag && !existingEtag.startsWith("W/")) {
    newHeaders.set("ETag", `W/${existingEtag}`);
  }

  return new Response(compressed as any, {
    status: res.status,
    statusText: res.statusText,
    headers: newHeaders,
  });
}

/**
 * Primary HTTP Request Handler with Hardened WAN Security, CORS, CSRF,
 * and Durable Job Queue Lifecycle.
 */
async function handleRequestCore(
  req: Request,
  server?: any,
): Promise<Response> {
  const origin = req.headers.get("origin") || "";
  const originAllowed = isAllowedOrigin(origin);
  const corsOrigin = originAllowed ? origin : undefined;

  // Handle CORS OPTIONS preflight
  if (req.method === "OPTIONS") {
    const preflightHeaders: Record<string, string> = {
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-API-Key, X-Telegram-Init-Data, X-Requested-With",
      "X-Content-Type-Options": "nosniff",
    };
    if (originAllowed) {
      preflightHeaders["Access-Control-Allow-Origin"] = origin;
      preflightHeaders["Access-Control-Allow-Credentials"] = "true";
      preflightHeaders["Vary"] = "Origin";
    }
    return new Response(null, { headers: preflightHeaders });
  }

  let url: URL;
  try {
    url = new URL(req.url);
  } catch (_err) {
    void _err;
    return new Response("Bad Request", { status: 400 });
  }

  // Static Brand Assets (LightHouse Logo, Vector Mark & Touch Icons)
  if (url.pathname.startsWith("/assets/")) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: {
          Allow: "GET, HEAD",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const filename = path.basename(url.pathname);
    const allowedAssets: Record<string, string> = {
      "logo.svg": "image/svg+xml",
      "mark.svg": "image/svg+xml",
      "logo.png": "image/png",
      "apple-touch-icon.png": "image/png",
    };

    const mime = allowedAssets[filename];
    if (!mime || filename !== url.pathname.slice("/assets/".length)) {
      return new Response("Not Found", {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const candidatePaths = [
      path.resolve((import.meta as any).dir, "assets", filename),
      path.resolve(LIGHTHOUSE_ROOT, "assets", filename),
      path.resolve(LIGHTHOUSE_ROOT, "uploader", "assets", filename),
    ];
    const assetPath = candidatePaths.find((p) => fs.existsSync(p));

    if (!assetPath) {
      return new Response("Not Found", {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const headers = {
      "Content-Type": mime,
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    } as Record<string, string>;

    if (corsOrigin && isAllowedOrigin(corsOrigin)) {
      headers["Access-Control-Allow-Origin"] = corsOrigin;
      headers["Vary"] = "Origin";
    }

    if (req.method === "HEAD") {
      return new Response(null, { headers });
    }
    return new Response(fs.readFileSync(assetPath), { headers });
  }

  // Calibre OPDS Server & Download Reverse Proxy (WAN & LAN)
  // Proxies /opds, /opds/*, /get/*, and /favicon.png to Calibre server (SERVER_URL)
  const isOpdsProxyRoute =
    url.pathname === "/opds" ||
    url.pathname.startsWith("/opds/") ||
    url.pathname.startsWith("/get/") ||
    url.pathname === "/favicon.png";

  if (isOpdsProxyRoute) {
    // 1. Path validation & canonicalization
    const pathCheck = validateAndCanonicalizeProxyPath(
      url.pathname,
      url.search,
    );
    if (!pathCheck.valid) {
      return new Response(`Bad Request: ${pathCheck.error || "Invalid path"}`, {
        status: 400,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    // 2. Restrict proxy to GET and HEAD methods
    if (req.method !== "GET" && req.method !== "HEAD") {
      const notAllowedHeaders: Record<string, string> = {
        Allow: "GET, HEAD",
        "X-Content-Type-Options": "nosniff",
      };
      if (corsOrigin) {
        notAllowedHeaders["Access-Control-Allow-Origin"] = corsOrigin;
        notAllowedHeaders["Access-Control-Allow-Credentials"] = "true";
        notAllowedHeaders["Vary"] = "Origin";
      }
      return new Response("Method Not Allowed", {
        status: 405,
        headers: notAllowedHeaders,
      });
    }

    const envServerUrl = process.env.CALIBRE_SERVER_URL;
    const serverBase = (
      (envServerUrl && envServerUrl !== "undefined"
        ? envServerUrl
        : SERVER_URL) || "http://127.0.0.1:8088"
    ).replace(/\/+$/, "");
    const targetUrl = `${serverBase}${pathCheck.canonicalPath}${url.search}`;

    // 3. Header Forwarding Allowlist:
    // Allow only: 'range', 'if-none-match', 'if-modified-since', 'accept', 'accept-encoding', 'user-agent'.
    // Discard client 'cookie', 'authorization', 'forwarded', 'x-forwarded-*'.
    const ALLOWED_FORWARD_HEADERS = new Set([
      "range",
      "if-none-match",
      "if-modified-since",
      "accept",
      "accept-encoding",
      "user-agent",
    ]);

    const forwardedHeaders = new Headers();
    for (const [key, value] of req.headers.entries()) {
      const lower = key.toLowerCase();
      if (ALLOWED_FORWARD_HEADERS.has(lower)) {
        forwardedHeaders.set(lower, value);
      }
    }

    forwardedHeaders.set("x-forwarded-host", url.host);
    forwardedHeaders.set("x-forwarded-proto", url.protocol.replace(":", ""));
    const socketIp = server?.requestIP?.(req)?.address;
    if (socketIp) {
      forwardedHeaders.set("x-forwarded-for", socketIp);
    }

    try {
      const upstreamRes = await safeFetchWithSsrf(
        targetUrl,
        {
          method: req.method,
          headers: forwardedHeaders,
          redirect: "manual",
          signal: req.signal,
        },
        5,
        { allowCalibreServer: true },
      );

      // 4. Response Header Filtering:
      // Strip 'set-cookie' and hop-by-hop headers
      const STRIPPED_RESPONSE_HEADERS = new Set([
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "set-cookie",
        "te",
        "trailer",
        "trailers",
        "transfer-encoding",
        "upgrade",
      ]);

      const proxyHeaders = new Headers();
      for (const [key, value] of upstreamRes.headers.entries()) {
        const lower = key.toLowerCase();
        if (STRIPPED_RESPONSE_HEADERS.has(lower)) {
          continue;
        }
        proxyHeaders.set(key, value);
      }
      proxyHeaders.delete("set-cookie");

      // Rewrite Location header if Calibre server issues a redirect to its internal origin
      const location = proxyHeaders.get("location");
      if (location) {
        try {
          const locUrl = new URL(location, targetUrl);
          const upstreamOrigin = new URL(serverBase).origin.toLowerCase();
          if (locUrl.origin.toLowerCase() === upstreamOrigin) {
            proxyHeaders.set(
              "location",
              locUrl.pathname + locUrl.search + locUrl.hash,
            );
          }
        } catch {
          // preserve original location if unparseable
        }
      }

      // Ensure proper CORS and security headers
      if (corsOrigin && isAllowedOrigin(corsOrigin)) {
        proxyHeaders.set("Access-Control-Allow-Origin", corsOrigin);
        proxyHeaders.set("Access-Control-Allow-Credentials", "true");
        const existingVary = proxyHeaders.get("Vary");
        proxyHeaders.set(
          "Vary",
          existingVary ? `${existingVary}, Origin` : "Origin",
        );
      }
      if (!proxyHeaders.has("X-Content-Type-Options")) {
        proxyHeaders.set("X-Content-Type-Options", "nosniff");
      }

      if (
        req.method === "HEAD" ||
        upstreamRes.status === 204 ||
        upstreamRes.status === 304
      ) {
        if (upstreamRes.status === 204) {
          proxyHeaders.delete("content-length");
          proxyHeaders.delete("content-type");
        }
        return new Response(null, {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          headers: proxyHeaders,
        });
      }

      if (pathCheck.canonicalPath?.startsWith("/get/")) {
        proxyHeaders.set("X-Skip-Compression", "1");
      }

      // If upstream returned OPDS XML, rewrite any internal loopback URLs (127.0.0.1:8088 / localhost:8088)
      // to client-facing host/protocol so remote devices can resolve links and covers
      const upstreamContentType = proxyHeaders.get("content-type") || "";
      if (
        (upstreamContentType.includes("application/atom+xml") ||
          upstreamContentType.includes("application/xml") ||
          upstreamContentType.includes("text/xml")) &&
        upstreamRes.body
      ) {
        let rawXml: string;
        const upstreamEncoding = proxyHeaders.get("content-encoding")?.toLowerCase();
        if (upstreamEncoding === "gzip" || upstreamEncoding === "deflate") {
          const arrayBuf = await upstreamRes.arrayBuffer();
          const buf = Buffer.from(arrayBuf);
          if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
            const decompressed =
              typeof (globalThis as any).Bun?.gunzipSync === "function"
                ? (globalThis as any).Bun.gunzipSync(buf)
                : zlib.gunzipSync(buf);
            rawXml = Buffer.from(decompressed).toString("utf8");
          } else if (upstreamEncoding === "deflate") {
            try {
              const decompressed =
                typeof (globalThis as any).Bun?.inflateSync === "function"
                  ? (globalThis as any).Bun.inflateSync(buf)
                  : zlib.inflateSync(buf);
              rawXml = Buffer.from(decompressed).toString("utf8");
            } catch {
              rawXml = buf.toString("utf8");
            }
          } else {
            rawXml = buf.toString("utf8");
          }
        } else {
          rawXml = await upstreamRes.text();
        }

        const clientProto =
          req.headers.get("x-forwarded-proto") ||
          url.protocol.replace(":", "");
        const rewritten = rewriteOpdsXml(
          rawXml,
          url.host,
          clientProto,
          serverBase,
        );

        // Clear upstream transport encoding since rawXml is now decoded text
        proxyHeaders.delete("content-encoding");

        const rewrittenBytes = Buffer.byteLength(rewritten, "utf8");
        proxyHeaders.set("Content-Length", String(rewrittenBytes));

        // Representation validator semantics (RFC 9110 Section 8.8.1):
        // If the representation was modified (grown or shrunk), upstream validators are invalid.
        // If unchanged, upstream validators remain valid.
        const isChanged = rewritten !== rawXml;
        if (isChanged) {
          proxyHeaders.delete("etag");
          proxyHeaders.delete("content-md5");
        }

        return new Response(rewritten, {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          headers: proxyHeaders,
        });
      }

      // Stream body responses for large file downloads (ReadableStream from fetch)
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: proxyHeaders,
      });
    } catch (err: any) {
      if (req.signal?.aborted || err?.name === "AbortError") {
        return new Response(null, {
          status: 499,
          statusText: "Client Closed Request",
        });
      }
      console.error(`[Server] OPDS reverse proxy error for ${targetUrl}:`, err);
      const errorHeaders: Record<string, string> = {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      };
      if (corsOrigin) {
        errorHeaders["Access-Control-Allow-Origin"] = corsOrigin;
        errorHeaders["Access-Control-Allow-Credentials"] = "true";
        errorHeaders["Vary"] = "Origin";
      }
      return new Response("Bad Gateway: Unable to connect to Calibre server", {
        status: 502,
        headers: errorHeaders,
      });
    }
  }

  // API: Native OPDS 1.2 Catalog Delivery (from metadata.db)
  if (
    url.pathname === "/api/opds" ||
    url.pathname === "/api/opds/feed" ||
    url.pathname === "/api/opds/catalog"
  ) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      const notAllowedHeaders: Record<string, string> = {
        Allow: "GET, HEAD",
        "X-Content-Type-Options": "nosniff",
      };
      if (corsOrigin) {
        notAllowedHeaders["Access-Control-Allow-Origin"] = corsOrigin;
        notAllowedHeaders["Access-Control-Allow-Credentials"] = "true";
        notAllowedHeaders["Vary"] = "Origin";
      }
      return new Response("Method Not Allowed", {
        status: 405,
        headers: notAllowedHeaders,
      });
    }
    const books = getCalibreBooks();
    const query = (
      url.searchParams.get("search") ??
      url.searchParams.get("q") ??
      url.searchParams.get("query") ??
      ""
    ).trim();

    const filteredBooks = query
      ? books.filter((b: any) => {
          const q = query.toLowerCase();
          const matchTitle = Boolean(b.title && b.title.toLowerCase().includes(q));
          const matchAuthor = Boolean(b.authors && b.authors.toLowerCase().includes(q));
          const matchSeries = Boolean(b.series && b.series.toLowerCase().includes(q));
          return matchTitle || matchAuthor || matchSeries;
        })
      : books;

    // `sort` and `filter` are applied to the WHOLE matched result set here,
    // before any page window is taken below. Otherwise a sort would only
    // reorder whatever happened to be on the current page, and walking the
    // feed would produce a globally unordered catalog.
    // Unknown values are ignored rather than rejected, so a client asking for
    // something this server does not understand still gets today's browse.
    const rawSort = (url.searchParams.get("sort") ?? "").trim().toLowerCase();
    const sortKey = (OPDS_SORT_KEYS as readonly string[]).includes(rawSort)
      ? (rawSort as OpdsSortKey)
      : null;

    const rawFilter = url.searchParams.get("filter") ?? "";
    const opdsFilter = resolveOpdsFilter(rawFilter, books);

    let matchedBooks = filteredBooks;
    if (opdsFilter?.kind === "tag") {
      const wantedTag = opdsFilter.tag;
      matchedBooks = matchedBooks.filter(
        (b: any) =>
          Array.isArray(b?.tags) &&
          b.tags.some(
            (t: unknown) =>
              typeof t === "string" && t.trim().toLowerCase() === wantedTag,
          ),
      );
    } else if (opdsFilter?.kind === "unread") {
      const progressByBookId = getOpdsProgressByBookId(books);
      if (progressByBookId) {
        matchedBooks = matchedBooks.filter((b: any) => {
          const pct = progressByBookId.get(b?.id);
          return pct === undefined || pct < OPDS_FINISHED_THRESHOLD;
        });
      }
    }

    if (sortKey) {
      matchedBooks = [...matchedBooks].sort(createOpdsComparator(sortKey));
    }

    // OPDS paging (standard `start`/`count` parameters). Without them the feed
    // keeps returning the whole catalog, so existing OPDS clients and the
    // manual setup path are unaffected; with them a low-memory e-reader can
    // walk the library a page at a time instead of downloading it all at once.
    const rawStart = Number.parseInt(url.searchParams.get("start") ?? "", 10);
    const startIndex = Number.isFinite(rawStart) && rawStart > 0 ? rawStart : 0;
    const rawCount = Number.parseInt(url.searchParams.get("count") ?? "", 10);
    const pageCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.min(rawCount, 200) : 0;
    const pageBooks = pageCount > 0
      ? matchedBooks.slice(startIndex, startIndex + pageCount)
      : matchedBooks.slice(startIndex);

    const feedPathWithSearch = url.pathname + (url.search || "");
    const feedTitle = query
      ? `LightHouse OPDS Catalog - Search: ${query}`
      : "LightHouse OPDS Catalog";

    let nextHref: string | undefined;
    if (pageCount > 0 && startIndex + pageBooks.length < matchedBooks.length) {
      const nextParams = new URLSearchParams(url.searchParams);
      nextParams.set("start", String(startIndex + pageBooks.length));
      nextParams.set("count", String(pageCount));
      // Carry the effective sort/filter forward so page N+1 pages the same
      // ordered, filtered result set instead of silently reverting to default.
      if (sortKey) nextParams.set("sort", sortKey);
      else nextParams.delete("sort");
      if (opdsFilter) nextParams.set("filter", rawFilter.trim());
      else nextParams.delete("filter");
      nextHref = `${url.pathname}?${nextParams.toString()}`;
    }

    const opdsXml = generateOpdsFeed(pageBooks, {
      title: feedTitle,
      feedUrl: feedPathWithSearch,
      publicBaseUrl: `${url.protocol}//${url.host}`,
      nextHref,
      startIndex,
      totalResults: matchedBooks.length,
    });

    const opdsEtagInput = opdsXml.replace(/<updated>[^<]*<\/updated>/g, "");
    const opdsEtag = `"${crypto.createHash("sha1").update(opdsEtagInput).digest("hex").slice(0, 16)}"`;
    const opdsHeaders: Record<string, string> = {
      "Content-Type":
        "application/atom+xml;profile=opds-catalog;kind=acquisition;charset=utf-8",
      "Cache-Control": "public, max-age=60, must-revalidate",
      ETag: opdsEtag,
      "X-Content-Type-Options": "nosniff",
    };
    if (corsOrigin && isAllowedOrigin(corsOrigin)) {
      opdsHeaders["Access-Control-Allow-Origin"] = corsOrigin;
      opdsHeaders["Access-Control-Allow-Credentials"] = "true";
      opdsHeaders["Vary"] = "Origin";
    }
    if (req.method === "GET" && etagMatchesHeader(req.headers.get("if-none-match"), opdsEtag)) {
      return new Response(null, { status: 304, headers: opdsHeaders });
    }
    if (req.method === "HEAD") {
      return new Response(null, { status: 200, headers: opdsHeaders });
    }
    return new Response(opdsXml, { status: 200, headers: opdsHeaders });
  }

  // API: KOReader plugin version manifest for 1-tap OTA update checks
  if (
    url.pathname === "/api/koplugin/version" &&
    (req.method === "GET" || req.method === "HEAD")
  ) {
    const res = jsonResponse(
      {
        version: KOPLUGIN_VERSION,
        downloadPath: "/api/koplugin/download",
      },
      200,
      corsOrigin,
    );
    if (req.method === "HEAD") {
      return new Response(null, { status: 200, headers: res.headers });
    }
    return res;
  }

  // API: KOReader plugin (.koplugin) download
  //
  // Generates a per-request archive from the repo template plus the current
  // server settings. Unlike the other read-only GET routes this one is always
  // authenticated, including over the LAN path: the artifact contains a
  // credential, and the server has no way to tell a reader's browser from an
  // arbitrary LAN host. The credential itself is never echoed in the response,
  // never written to disk, and never accepted from a query string.
  if (
    (url.pathname === "/api/koplugin/download" ||
      url.pathname === "/api/koreader/plugin/download") &&
    (req.method === "GET" || req.method === "HEAD")
  ) {
    const pluginSocketIp = server?.requestIP?.(req)?.address;
    const pluginIsWan = isWanRequest(req, {
      server,
      remoteAddress: pluginSocketIp,
    });
    const pluginAuth = authenticateRequest(req, {
      server,
      remoteAddress: pluginSocketIp,
      isWan: pluginIsWan,
    });
    if (!pluginAuth.authenticated) {
      return jsonResponse(
        {
          success: false,
          error: pluginAuth.error || "Authentication required",
        },
        401,
        corsOrigin,
      );
    }

    // The generated plugin embeds the global READING_API_KEY. A scoped key must
    // never be able to trade its limited credential for the master key, so this
    // artifact stays restricted to the legacy global key (and LAN/TMA callers).
    if (pluginAuth.keyName) {
      return jsonResponse(
        {
          success: false,
          error:
            "Plugin download requires the global READING_API_KEY, not a scoped key",
          code: "insufficient_scope",
          keyName: pluginAuth.keyName,
        },
        403,
        corsOrigin,
      );
    }

    try {
      const trustForwarded = Boolean(
        pluginSocketIp &&
          ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"].includes(
            pluginSocketIp.replace(/^::ffff:/, "").trim(),
          ),
      );
      const pluginBaseUrl = resolvePluginBaseUrl(req, url, {
        trustForwarded,
        allowLoopback: false,
      });
      const generated = generateKoplugin({
        baseUrl: pluginBaseUrl,
        apiKey: resolveApiKeyFromEnv(),
      });

      const pluginHeaders: Record<string, string> = kopluginDownloadHeaders();
      if (corsOrigin && isAllowedOrigin(corsOrigin)) {
        pluginHeaders["Access-Control-Allow-Origin"] = corsOrigin;
        pluginHeaders["Access-Control-Allow-Credentials"] = "true";
        pluginHeaders["Vary"] = "Origin";
      }

      if (req.method === "HEAD") {
        return new Response(null, { status: 200, headers: pluginHeaders });
      }

      return new Response(generated.zip, {
        status: 200,
        headers: {
          ...pluginHeaders,
          "Content-Length": String(generated.zip.length),
        },
      });
    } catch (pluginErr) {
      // Never surface the key or the rendered config; only the failure reason.
      console.error(
        "[Koplugin] generation failed:",
        pluginErr instanceof Error ? pluginErr.message : "unknown error",
      );
      return jsonResponse(
        { success: false, error: "Plugin generation failed" },
        500,
        corsOrigin,
      );
    }
  }

  const isMutating = ["POST", "PUT", "DELETE", "PATCH"].includes(
    req.method.toUpperCase(),
  );

  // 1. CSRF & Origin Validation on mutating routes
  if (isMutating) {
    const csrfCheck = validateOriginAndCsrf(req);
    if (!csrfCheck.valid) {
      return jsonResponse(
        {
          success: false,
          error: csrfCheck.error || "CSRF origin validation failed",
        },
        403,
        corsOrigin,
      );
    }
  }

  // 2. WAN Authentication Gate on mutating routes (strictly based on socket address)
  const socketIp = server?.requestIP?.(req)?.address;
  const isWan = isWanRequest(req, {
    server,
    remoteAddress: socketIp,
  });
  const authOpts: AuthenticateRequestOptions = {
    server,
    remoteAddress: socketIp,
    isWan,
  };
  // Joplin Clipper (KOReader highlight export). These routes do not use
  // READING_API_KEY: KOReader sends only its Joplin token. That token must be a
  // private JOPLIN_TOKEN. handleJoplinRequest fails closed (503/401) before any
  // note write, including on WAN. /ping stays unauthenticated for reachability.
  if (isJoplinRoute(url.pathname)) {
    return await handleJoplinRequest(req, url, { corsOrigin, cacheDb: getCacheDb() });
  }

  if (isMutating && isWan) {
    const auth = authenticateRequest(req, {
      ...authOpts,
      requiredScope: requiredScopeForRequest(req.method, url.pathname),
    });
    if (!auth.authenticated) {
      // 403 means the credential is valid but its scopes do not allow this
      // route (read-only key attempting a mutation); 401 means no credential.
      const status = auth.forbidden ? 403 : 401;
      return jsonResponse(
        {
          success: false,
          error: auth.error || "Authentication required for public WAN access",
          ...(auth.code ? { code: auth.code } : {}),
          ...(auth.requiredScope ? { requiredScope: auth.requiredScope } : {}),
          ...(auth.keyName ? { keyName: auth.keyName } : {}),
        },
        status,
        corsOrigin,
      );
    }
  }

  // API: Session Verification & Cookie Handoff
  if (
    url.pathname === "/api/auth/session" &&
    (req.method === "GET" || req.method === "POST" || req.method === "DELETE")
  ) {
    if (req.method === "DELETE") {
      const response = jsonResponse(
        { success: true, message: "Logged out" },
        200,
        corsOrigin,
      );
      response.headers.append(
        "Set-Cookie",
        "reading_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      );
      response.headers.append(
        "Set-Cookie",
        "reading_tma=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      );
      return response;
    }

    const auth = authenticateRequest(req, authOpts);
    const response = jsonResponse(
      {
        success: auth.authenticated,
        method: auth.method,
        user: auth.user || null,
        isWan,
        // Non-secret identity of the presented credential, so clients can see
        // which scoped key authenticated and what it may do.
        keyName: auth.keyName || null,
        scopes: auth.scopes || null,
        ...(auth.code ? { code: auth.code } : {}),
      },
      auth.authenticated ? 200 : 401,
      corsOrigin,
    );

    if (auth.authenticated && req.method === "POST") {
      const apiKey = authOpts.apiKey || process.env.READING_API_KEY || "";
      const cookieOpts = `Path=/; HttpOnly; SameSite=Lax${isWan ? "; Secure" : ""}; Max-Age=2592000`; // 30 days
      const authHeader = req.headers.get("authorization") || "";
      const xApiKey = req.headers.get("x-api-key") || "";
      const providedKey = authHeader.startsWith("Bearer ")
        ? authHeader.substring(7).trim()
        : xApiKey || apiKey;

      // Only the legacy global key may be handed back as a session cookie.
      // A scoped key authenticates its own request but must never be upgraded
      // to a cookie carrying the global full-access key.
      if (
        apiKey &&
        !auth.keyName &&
        (providedKey === apiKey ||
          auth.method === "bearer" ||
          auth.method === "api_key" ||
          auth.method === "cookie" ||
          auth.method === "lan")
      ) {
        response.headers.append(
          "Set-Cookie",
          `reading_session=${encodeURIComponent(apiKey)}; ${cookieOpts}`,
        );
      }
    }

    return response;
  }

  // API: List books
  if (url.pathname === "/api/books" && req.method === "GET") {
    const etag = getCalibreDbETag();
    const ifNoneMatch = req.headers.get("if-none-match");

    const cacheHeaders: Record<string, string> = {
      ETag: etag,
      "Cache-Control": "public, max-age=5, must-revalidate",
      Vary: "Accept-Encoding",
    };
    if (corsOrigin && isAllowedOrigin(corsOrigin)) {
      cacheHeaders["Access-Control-Allow-Origin"] = corsOrigin;
      cacheHeaders["Access-Control-Allow-Credentials"] = "true";
      cacheHeaders["Vary"] = "Origin, Accept-Encoding";
    }

    if (
      ifNoneMatch &&
      (ifNoneMatch === etag ||
        ifNoneMatch.includes(etag) ||
        ifNoneMatch === etag.replace(/"/g, ""))
    ) {
      return new Response(null, {
        status: 304,
        headers: cacheHeaders,
      });
    }

    const books = getCalibreBooks();
    let responseBooks = books;
    try {
      const counts = getHighlightCounts(getCacheDb());
      responseBooks = books.map((b: any) => {
        const normT = b.title ? b.title.trim().toLowerCase() : "";
        const count =
          counts.byBookId[b.id] ||
          (normT ? counts.byTitle[normT] : 0) ||
          0;
        const preview =
          counts.previewsByBookId[b.id] ||
          (normT ? counts.previewsByTitle[normT] : "") ||
          null;
        return {
          ...b,
          highlightCount: count,
          highlightPreview: preview,
        };
      });
    } catch {
      // Keep original books array if count lookup fails
    }

    return new Response(JSON.stringify(responseBooks), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        ...cacheHeaders,
      },
    });
  }

  // API: Library Facets
  if (url.pathname === "/api/library/facets" && req.method === "GET") {
    const books = getCalibreBooks();
    const authorMap: Record<string, number> = {};
    const seriesMap: Record<string, number> = {};
    const tagMap: Record<string, number> = {};
    const formatMap: Record<string, number> = {};

    for (const b of books) {
      if (b.authors) {
        const auths = b.authors
          .split(/[&,]/)
          .map((a: string) => cleanString(a))
          .filter(Boolean);
        for (const a of auths) authorMap[a] = (authorMap[a] || 0) + 1;
      }
      if (b.series) {
        const s = cleanString(b.series);
        seriesMap[s] = (seriesMap[s] || 0) + 1;
      }
      if (b.tags && Array.isArray(b.tags)) {
        for (const t of b.tags) {
          const cleanT = cleanString(t);
          if (cleanT && !/http|t\.me|thebookr/i.test(cleanT))
            tagMap[cleanT] = (tagMap[cleanT] || 0) + 1;
        }
      }
      if (b.formats && Array.isArray(b.formats)) {
        for (const f of b.formats) {
          if (f) formatMap[f] = (formatMap[f] || 0) + 1;
        }
      }
    }

    return jsonResponse(
      {
        totalBooks: books.length,
        authors: Object.entries(authorMap)
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count),
        series: Object.entries(seriesMap)
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count),
        tags: Object.entries(tagMap)
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count),
        formats: Object.entries(formatMap)
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count),
      },
      200,
      corsOrigin,
    );
  }

  // API: Library groupings (Authors / Series).
  //
  // The KOReader plugin's library has a Books / Authors / Series switch, and a
  // series row names its volume count, how many are read, and the next volume's
  // cover. That cannot be counted from the paged OPDS feed, so the whole grouping
  // is folded here - with the same furthest-progress read rule the feed uses -
  // and served as one small document the device pages locally.
  if (url.pathname === "/api/library/groups" && req.method === "GET") {
    const requested = (url.searchParams.get("by") ?? "series").trim().toLowerCase();
    const by: "series" | "author" =
      requested === "author" || requested === "authors" ? "author" : "series";
    const groupedBooks = getCalibreBooks();
    const progressState = getOpdsProgressAndTimestampsByBookId(groupedBooks);
    const progress = progressState?.progress ?? new Map<number, number>();
    const payload = buildLibraryGroups(
      groupedBooks,
      progress,
      by,
      OPDS_FINISHED_THRESHOLD,
      progressState?.timestamps,
    );
    const jsonBody = JSON.stringify(payload);
    const groupsEtag = `"${crypto.createHash("sha1").update(jsonBody).digest("hex").slice(0, 16)}"`;
    const groupHeaders: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-cache",
      ETag: groupsEtag,
      "X-Content-Type-Options": "nosniff",
    };
    if (corsOrigin && isAllowedOrigin(corsOrigin)) {
      groupHeaders["Access-Control-Allow-Origin"] = corsOrigin;
      groupHeaders["Access-Control-Allow-Credentials"] = "true";
      groupHeaders["Vary"] = "Origin";
    }
    if (etagMatchesHeader(req.headers.get("if-none-match"), groupsEtag)) {
      return new Response(null, { status: 304, headers: groupHeaders });
    }
    return new Response(jsonBody, { status: 200, headers: groupHeaders });
  }

  // API: Durable Job Queue Inspection. Read-only library and reading-data
  // endpoints remain public on WAN; only mutation routes use the auth gate above.
  if (url.pathname === "/api/metadata/providers" && req.method === "GET") {
    // Discovery surface for the pluggable metadata provider registry: which
    // sources are registered, what they can supply, and how they rank. Sidecar
    // providers configured under data/metadata-providers.json (or env) appear
    // here with kind "sidecar".
    let providers: ReturnType<typeof listMetadataProviders> = [];
    let routing: Record<string, string[][]> = {};
    let error: string | null = null;
    try {
      providers = listMetadataProviders();
      routing = getMetadataProviderRegistry().getRoutingTable();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    return jsonResponse(
      {
        success: error === null,
        error: error ?? undefined,
        count: providers.length,
        providers,
        routing,
        protocol: {
          version: 1,
          sidecar: {
            manifest: "GET {endpoint}/manifest",
            search: "GET {endpoint}/search?q=&category=&volume=&author=",
            book: "GET {endpoint}/book/{id}",
          },
        },
      },
      200,
      corsOrigin,
    );
  }

  if (url.pathname === "/api/jobs/recent" && req.method === "GET") {
    const limitParam = parseInt(url.searchParams.get("limit") || "50", 10);
    const statusParam = url.searchParams.get("status") as any;
    const typeParam = url.searchParams.get("type") as any;
    const rawJobs = jobQueue.getRecentJobs({
      limit: isNaN(limitParam) ? 50 : limitParam,
      status: statusParam || undefined,
      type: typeParam || undefined,
    });
    const sanitizedJobs = rawJobs.map(sanitizeJobForResponse);

    return jsonResponse(
      { success: true, count: sanitizedJobs.length, jobs: sanitizedJobs },
      200,
      corsOrigin,
    );
  }

  const jobDetailMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (jobDetailMatch && req.method === "GET") {
    const jobId = jobDetailMatch[1];
    if (jobId !== "recent") {
      const job = jobQueue.getJob(jobId);
      if (!job)
        return jsonResponse(
          { success: false, error: "Job not found" },
          404,
          corsOrigin,
        );

      const statusMap: Record<string, string> = { processing: "running" };
      const cleanStatus = statusMap[job.status] || job.status;

      const sanitizedJob = sanitizeJobForResponse(job);
      const cleanJob = {
        ...sanitizedJob,
        status: cleanStatus,
      };

      const bookPayload =
        sanitizedJob.result && typeof sanitizedJob.result === "object"
          ? (sanitizedJob.result.book ||
              (sanitizedJob.result.bookId !== undefined ||
              sanitizedJob.result.title !== undefined
                ? sanitizedJob.result
                : null))
          : null;

      return jsonResponse(
        {
          success: true,
          jobId: job.id,
          id: job.id,
          status: cleanStatus,
          book: bookPayload,
          result: sanitizedJob.result,
          error: sanitizedJob.error,
          job: cleanJob,
        },
        200,
        corsOrigin,
      );
    }
  }

  const jobRetryMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/retry$/);
  if (jobRetryMatch && req.method === "POST") {
    if (isWan) {
      const auth = authenticateRequest(req, {
        ...authOpts,
        requiredScope: requiredScopeForRequest(req.method, url.pathname),
      });
      if (!auth.authenticated) {
        return jsonResponse(
          {
            success: false,
            error:
              auth.error || "Authentication required for public WAN job retry",
            ...(auth.code ? { code: auth.code } : {}),
            ...(auth.requiredScope
              ? { requiredScope: auth.requiredScope }
              : {}),
          },
          auth.forbidden ? 403 : 401,
          corsOrigin,
        );
      }
    }

    const jobId = jobRetryMatch[1];
    if (!jobId)
      return jsonResponse(
        { success: false, error: "Missing job ID" },
        400,
        corsOrigin,
      );
    const existingJob = jobQueue.getJob(jobId);
    if (!existingJob)
      return jsonResponse(
        { success: false, error: "Job not found" },
        404,
        corsOrigin,
      );
    if (existingJob.status !== "failed")
      return jsonResponse(
        {
          success: false,
          error: `Cannot retry job in '${existingJob.status}' state; only failed jobs can be retried`,
        },
        400,
        corsOrigin,
      );

    const retried = jobQueue.retryJob(jobId);
    if (!retried)
      return jsonResponse(
        { success: false, error: "Failed to queue job for retry" },
        500,
        corsOrigin,
      );

    return jsonResponse(
      {
        success: true,
        message: `Job ${jobId} queued for retry`,
        job: sanitizeJobForResponse(retried),
      },
      200,
      corsOrigin,
    );
  }

  // API: Book Cover Proxy & Native Downscaled Thumbnail Cache
  const bookCoverMatch = url.pathname.match(/^\/api\/books\/([^/]+)\/cover$/);
  if (bookCoverMatch) {
    const bookId = validateIntegerId(bookCoverMatch[1]);
    if (!bookId) return new Response("Invalid book ID", { status: 400 });

    const acceptHeader = req.headers.get("accept") || "";
    const clientAcceptsWebp = acceptHeader.toLowerCase().includes("image/webp");
    const requestedFormat: "webp" | "jpeg" = clientAcceptsWebp ? "webp" : "jpeg";
    const extension = clientAcceptsWebp ? "webp" : "jpg";
    const contentType = clientAcceptsWebp ? "image/webp" : "image/jpeg";

    const widthParam = url.searchParams.get("w");

    if (widthParam) {
      const targetWidth = Math.min(
        Math.max(parseInt(widthParam, 10) || 360, 64),
        1600,
      );
      const cacheFilePath = path.join(
        getCoverCacheDir(),
        `${bookId}_${targetWidth}.${extension}`,
      );

      // Check master cover on disk to verify cache freshness
      const diskCoverPath = getMasterCoverPath(bookId);
      let isCacheStale = false;
      if (fs.existsSync(cacheFilePath) && diskCoverPath && fs.existsSync(diskCoverPath)) {
        try {
          const cacheMtime = fs.statSync(cacheFilePath).mtimeMs;
          const diskMtime = fs.statSync(diskCoverPath).mtimeMs;
          if (diskMtime > cacheMtime) {
            isCacheStale = true;
          }
        } catch (_statErr) {
          void _statErr;
        }
      }

      if (fs.existsSync(cacheFilePath) && !isCacheStale) {
        const etag = getFileETag(cacheFilePath) || `"${Date.now().toString(16)}"`;

        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              "Cache-Control": "public, max-age=86400",
              Vary: "Accept",
            },
          });
        }

        const file = (globalThis as any).Bun?.file
          ? (globalThis as any).Bun.file(cacheFilePath)
          : fs.readFileSync(cacheFilePath);

        return new Response(file, {
          headers: {
            "Content-Type": contentType,
            "Cache-Control": "public, max-age=86400",
            ETag: etag,
            Vary: "Accept",
          },
        });
      }

      // Master cover resolution for generation/refresh
      let tempMasterPath: string | null = null;
      let masterInputPath: string | null = null;
      let masterBuffer: Buffer | null = null;

      if (diskCoverPath) {
        masterInputPath = diskCoverPath;
      } else {
        // Fallback: Fetch master cover from Calibre server loopback
        try {
          const masterRes = await safeFetchWithSsrf(
            `${SERVER_URL}/get/cover/${bookId}/Agent_Library`,
            {},
            5,
            { allowCalibreServer: true },
          );
          if (!masterRes.ok) {
            return new Response("Cover not found", { status: 404 });
          }

          masterBuffer = Buffer.from(await masterRes.arrayBuffer());
          tempMasterPath = `/tmp/master_cover_${bookId}_${Date.now()}.jpg`;
          fs.writeFileSync(tempMasterPath, masterBuffer);
          masterInputPath = tempMasterPath;
        } catch (_fetchErr: any) {
          console.error(`[Server] Master cover fetch failed for book #${bookId}:`, _fetchErr?.message || _fetchErr);
          return new Response("Cover not found", { status: 404 });
        }
      }

      try {
        const atomicTempPath = cacheFilePath + `.tmp_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        const success = await downscaleImageAsync(
          masterInputPath,
          atomicTempPath,
          targetWidth,
          requestedFormat,
        );

        if (success && fs.existsSync(atomicTempPath)) {
          try {
            fs.renameSync(atomicTempPath, cacheFilePath);
          } catch (_renErr) {
            // In case of parallel write, if cacheFilePath exists, proceed
            if (!fs.existsSync(cacheFilePath)) {
              throw _renErr;
            }
          }
        } else if (fs.existsSync(atomicTempPath)) {
          try {
            fs.unlinkSync(atomicTempPath);
          } catch (_un) {
            void _un;
          }
        }

        if (fs.existsSync(cacheFilePath)) {
          const etag = getFileETag(cacheFilePath) || `"${Date.now().toString(16)}"`;

          if (req.headers.get("if-none-match") === etag) {
            return new Response(null, {
              status: 304,
              headers: {
                ETag: etag,
                "Cache-Control": "public, max-age=86400",
                Vary: "Accept",
              },
            });
          }

          const file = (globalThis as any).Bun?.file
            ? (globalThis as any).Bun.file(cacheFilePath)
            : fs.readFileSync(cacheFilePath);

          return new Response(file, {
            headers: {
              "Content-Type": contentType,
              "Cache-Control": "public, max-age=86400",
              ETag: etag,
              Vary: "Accept",
            },
          });
        }
      } finally {
        if (tempMasterPath && fs.existsSync(tempMasterPath)) {
          try {
            fs.unlinkSync(tempMasterPath);
          } catch (_unlinkErr) {
            void _unlinkErr;
          }
        }
      }

      // Fallback to original master if downscaling fails
      if (!masterBuffer && diskCoverPath && fs.existsSync(diskCoverPath)) {
        const etag = getFileETag(diskCoverPath) || `"${Date.now().toString(16)}"`;
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              "Cache-Control": "public, max-age=86400",
              Vary: "Accept",
            },
          });
        }
        const file = (globalThis as any).Bun?.file
          ? (globalThis as any).Bun.file(diskCoverPath)
          : fs.readFileSync(diskCoverPath);
        return new Response(file, {
          headers: {
            "Content-Type": "image/jpeg",
            "Cache-Control": "public, max-age=86400",
            ETag: etag,
            Vary: "Accept",
          },
        });
      }

      if (masterBuffer) {
        const etag = `"${masterBuffer.length.toString(16)}-${crypto.createHash("sha256").update(masterBuffer).digest("hex").slice(0, 16)}"`;
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              "Cache-Control": "public, max-age=86400",
              Vary: "Accept",
            },
          });
        }
        return new Response(masterBuffer, {
          headers: {
            "Content-Type": "image/jpeg",
            "Cache-Control": "public, max-age=86400",
            ETag: etag,
            Vary: "Accept",
          },
        });
      }

      return new Response("Cover not found", { status: 404 });
    }

    // Master cover request (full resolution)
    // If WebP is requested, check if on-demand converted master WebP cover exists in cache
    if (clientAcceptsWebp) {
      const masterWebpCache = path.join(
        getCoverCacheDir(),
        `master_${bookId}.webp`,
      );
      const diskCoverPath = getMasterCoverPath(bookId);
      let isMasterWebpStale = false;
      if (fs.existsSync(masterWebpCache) && diskCoverPath && fs.existsSync(diskCoverPath)) {
        try {
          const cacheMtime = fs.statSync(masterWebpCache).mtimeMs;
          const diskMtime = fs.statSync(diskCoverPath).mtimeMs;
          if (diskMtime > cacheMtime) {
            isMasterWebpStale = true;
          }
        } catch (_statErr) {
          void _statErr;
        }
      }

      if (fs.existsSync(masterWebpCache) && !isMasterWebpStale) {
        const etag = getFileETag(masterWebpCache) || `"${Date.now().toString(16)}"`;
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              "Cache-Control": "public, max-age=86400",
              Vary: "Accept",
            },
          });
        }
        const file = (globalThis as any).Bun?.file
          ? (globalThis as any).Bun.file(masterWebpCache)
          : fs.readFileSync(masterWebpCache);
        return new Response(file, {
          headers: {
            "Content-Type": "image/webp",
            "Cache-Control": "public, max-age=86400",
            ETag: etag,
            Vary: "Accept",
          },
        });
      }

      // Convert master cover to WebP if master disk file exists
      if (diskCoverPath && fs.existsSync(diskCoverPath)) {
        const atomicMasterTemp = masterWebpCache + `.tmp_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        // Downscale with large target width (e.g. 2400) to preserve full master resolution
        const converted = await downscaleImageAsync(
          diskCoverPath,
          atomicMasterTemp,
          2400,
          "webp",
        );
        if (converted && fs.existsSync(atomicMasterTemp)) {
          try {
            fs.renameSync(atomicMasterTemp, masterWebpCache);
          } catch (_ren) {
            if (!fs.existsSync(masterWebpCache)) throw _ren;
          }
        } else if (fs.existsSync(atomicMasterTemp)) {
          try {
            fs.unlinkSync(atomicMasterTemp);
          } catch (_un) {
            void _un;
          }
        }

        if (fs.existsSync(masterWebpCache)) {
          const etag = getFileETag(masterWebpCache) || `"${Date.now().toString(16)}"`;
          if (req.headers.get("if-none-match") === etag) {
            return new Response(null, {
              status: 304,
              headers: {
                ETag: etag,
                "Cache-Control": "public, max-age=86400",
                Vary: "Accept",
              },
            });
          }
          const file = (globalThis as any).Bun?.file
            ? (globalThis as any).Bun.file(masterWebpCache)
            : fs.readFileSync(masterWebpCache);
          return new Response(file, {
            headers: {
              "Content-Type": "image/webp",
              "Cache-Control": "public, max-age=86400",
              ETag: etag,
              Vary: "Accept",
            },
          });
        }
      }
    }

    const diskCoverPath = getMasterCoverPath(bookId);
    if (diskCoverPath && fs.existsSync(diskCoverPath)) {
      const etag = getFileETag(diskCoverPath) || `"${Date.now().toString(16)}"`;

      if (req.headers.get("if-none-match") === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: etag,
            "Cache-Control": "public, max-age=86400",
            Vary: "Accept",
          },
        });
      }

      const file = (globalThis as any).Bun?.file
        ? (globalThis as any).Bun.file(diskCoverPath)
        : fs.readFileSync(diskCoverPath);

      return new Response(file, {
        headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "public, max-age=86400",
          ETag: etag,
          Vary: "Accept",
        },
      });
    }

    // Fallback: Fetch master cover from Calibre server loopback if not on disk
    try {
      const coverRes = await safeFetchWithSsrf(
        `${SERVER_URL}/get/cover/${bookId}/Agent_Library`,
        {},
        5,
        { allowCalibreServer: true },
      );
      if (coverRes.ok) {
        const coverBuf = Buffer.from(await coverRes.arrayBuffer());
        const etag = `"${coverBuf.length.toString(16)}-${crypto.createHash("sha256").update(coverBuf).digest("hex").slice(0, 16)}"`;

        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              "Cache-Control": "public, max-age=86400",
              Vary: "Accept",
            },
          });
        }

        return new Response(coverBuf, {
          headers: {
            "Content-Type": coverRes.headers.get("Content-Type") || "image/jpeg",
            "Cache-Control": "public, max-age=86400",
            ETag: etag,
            Vary: "Accept",
          },
        });
      }
    } catch (_coverErr) {
      void _coverErr;
    }
    return new Response("Cover not found", { status: 404 });
  }

  // API: Book Download Proxy (Delivers clean sanitized metadata-based filename)
  const bookDownloadMatch = url.pathname.match(
    /^\/api\/books\/([^/]+)\/download\/([^/]+)$/,
  );
  if (bookDownloadMatch) {
    const bookId = validateIntegerId(bookDownloadMatch[1]);
    const format = validateBookFormat(bookDownloadMatch[2]);

    if (!bookId || !format) {
      return new Response("Invalid book ID or format", { status: 400 });
    }

    let fileRes: Response;
    try {
      fileRes = await safeFetchWithSsrf(
        `${SERVER_URL}/get/${format}/${bookId}/Agent_Library`,
        {},
        5,
        { allowCalibreServer: true },
      );
    } catch (err: any) {
      console.error(`[Server] Calibre download fetch error for book ${bookId}:`, err);
      return new Response("Bad Gateway: Unable to connect to Calibre server", {
        status: 502,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (fileRes.ok) {
      const books = getCalibreBooks();
      const book = books.find((b: any) => b.id === bookId) || {
        title: `Book-${bookId}`,
        authors: "Unknown",
      };
      const downloadFilename = generateMetadataFilename({
        title: book.title,
        authors: book.authors,
        series: book.series,
        seriesIndex: book.series_index ?? book.seriesIndex,
        format,
        fallbackBase: `Book-${bookId}`,
      });

      return new Response(await fileRes.arrayBuffer(), {
        headers: {
          "Content-Type":
            fileRes.headers.get("Content-Type") || "application/octet-stream",
          "Content-Disposition": buildContentDisposition(downloadFilename),
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    return new Response("File not found", { status: 404 });
  }

  // API: KOSync Live Telemetry
  if (url.pathname === "/api/kosync/active" && req.method === "GET") {
    const progress = getKosyncProgress();
    return jsonResponse(progress, 200, corsOrigin);
  }

  // API: Reading Stats
  if (url.pathname === "/api/kosync/stats" && req.method === "GET") {
    const progress = getKosyncProgress();

    // Group by distinct book/document keeping the latest session
    const latestByBook = new Map<string, any>();
    for (const p of progress) {
      const key = p.bookId
        ? `book_${p.bookId}`
        : p.document || p.displayTitle;
      if (!latestByBook.has(key)) {
        latestByBook.set(key, p);
      }
    }

    const uniqueBooks = Array.from(latestByBook.values());
    const finishedBooks = uniqueBooks.filter((p) => p.percentage >= 0.99);
    const activeBooks = uniqueBooks.filter(
      (p) => p.percentage < 0.99 && p.percentage > 0,
    );

    const days = new Set<string>();
    for (const p of progress) {
      if (p.timestamp) {
        const dateStr = new Date(p.timestamp * 1000)
          .toISOString()
          .split("T")[0];
        days.add(dateStr);
      }
    }

    const yearParam = url.searchParams.get("year");
    const targetYear = yearParam ? parseInt(yearParam, 10) : new Date().getFullYear();
    const kosyncData = withKosyncDb(
      (db) => queryKosyncRecords(db, { calibreHashMap: getCalibreHashMap().map }),
      { readonly: true },
    );
    const rawRecords = kosyncData?.rawRecords || [];
    const latestBooks = uniqueBooks.length > 0 ? uniqueBooks : (kosyncData?.latestByBook || []);
    let calibreBooks: any[] = [];
    try {
      calibreBooks = getCalibreBooks(false) || [];
    } catch (_e) {
      void _e;
    }

    const extended = buildReadingStatsPayload({
      rawRecords,
      latestBooks,
      calibreBooks,
      year: targetYear,
    });

    return jsonResponse(
      {
        totalSessions: progress.length,
        readingDaysCount: Math.max(days.size, extended.readingDaysCount),
        finishedCount: finishedBooks.length,
        finishedBooks,
        activeBooks,
        streaks: extended.streaks,
        dailyReadingTime: extended.dailyReadingTime,
        heatmap: extended.heatmap,
        libraryHealth: extended.libraryHealth,
        goal: extended.goal,
        recentSessions: extended.recentSessions,
        summary: extended.summary,
      },
      200,
      corsOrigin,
    );
  }

  // API: Yearly Reading Goal (GET / POST)
  if (url.pathname === "/api/kosync/goal" && req.method === "GET") {
    const yearParam = url.searchParams.get("year");
    const year = yearParam ? parseInt(yearParam, 10) : new Date().getFullYear();
    const goal = getReadingGoal(year);
    return jsonResponse(goal, 200, corsOrigin);
  }

  if (url.pathname === "/api/kosync/goal" && req.method === "POST") {
    const { data: body, error: parseErr } = await parseJsonBody<any>(req);
    if (parseErr || !body) {
      return jsonResponse(
        { success: false, error: parseErr || "Invalid JSON payload" },
        400,
        corsOrigin,
      );
    }
    const year = typeof body.year === "number" ? body.year : new Date().getFullYear();
    const targetBooks = typeof body.targetBooks === "number" ? body.targetBooks : (body.targetBooks === null ? null : undefined);
    const targetHours = typeof body.targetHours === "number" ? body.targetHours : (body.targetHours === null ? null : undefined);

    const updated = setReadingGoal(year, { targetBooks, targetHours });
    return jsonResponse({ success: true, goal: updated }, 200, corsOrigin);
  }

  // API: Bulk Clean Metadata
  if (url.pathname === "/api/library/clean-metadata" && req.method === "POST") {
    try {
      const books = getCalibreBooks(true);
      let cleanedCount = 0;

      for (const b of books) {
        const clean = sanitizeMetadata(b.title, b.authors, b.tags);
        const setArgs = [
          "set_metadata",
          String(b.id),
          "--with-library",
          SERVER_URL,
        ];
        let hasChanges = false;

        if (clean.title && clean.title !== b.title) {
          setArgs.push("--field", `title:${clean.title}`);
          hasChanges = true;
        }
        if (clean.author && clean.author !== b.authors) {
          setArgs.push("--field", `authors:${clean.author}`);
          hasChanges = true;
        }
        const currentTags = (Array.isArray(b.tags) ? b.tags : b.tags ? [b.tags] : []).join(",");
        const newTags = (clean.tags || []).join(",");
        if (newTags !== currentTags) {
          setArgs.push("--field", `tags:${newTags}`);
          hasChanges = true;
        }

        if (hasChanges) {
          runCalibredb(setArgs);
          cleanedCount++;
        }
      }

      getCalibreBooks(true);
      return jsonResponse(
        {
          success: true,
          message: `Sanitized metadata for ${cleanedCount} books`,
        },
        200,
        corsOrigin,
      );
    } catch (err) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Backfill Covers for Web Articles without a Cover
  if (
    url.pathname === "/api/library/backfill-covers" &&
    req.method === "POST"
  ) {
    try {
      const books = getCalibreBooks(true);
      const candidates = books.filter((b: any) => {
        const tags = Array.isArray(b.tags) ? b.tags : b.tags ? [b.tags] : [];
        const isWeb = tags.some(
          (t: string) => t === "Web Article" || t === "Read Later",
        );
        const hasCover = b.cover && b.cover !== 0 && b.cover !== false;
        return isWeb && !hasCover;
      });

      const job = jobQueue.enqueue("cover_backfill", {
        candidateBookIds: candidates.map((c: any) => c.id),
      });

      return jsonResponse(
        {
          success: true,
          count: candidates.length,
          jobId: job.id,
          message: `Enqueued cover backfill job for ${candidates.length} web articles.`,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Get highlights for a specific book
  const bookHighlightsMatch = url.pathname.match(
    /^\/api\/books\/([^/]+)\/highlights$/,
  );
  if (bookHighlightsMatch && req.method === "GET") {
    const bookId = validateIntegerId(bookHighlightsMatch[1]);
    if (!bookId) {
      return jsonResponse(
        { success: false, error: "Invalid book ID" },
        400,
        corsOrigin,
      );
    }

    try {
      const books = getCalibreBooks();
      const book = books.find((b: any) => b.id === bookId);
      const title = book?.title || `Book #${bookId}`;
      const forceFresh =
        url.searchParams.has("refresh") || url.searchParams.has("fresh");

      const db = getCacheDb();
      let highlights = ensureBookHighlightsIndexed(db, bookId, title, {
        forceFresh,
      });

      // If fresh requested or highlights empty, also recheck SDR highlights
      if (forceFresh || highlights.length === 0) {
        const sdrHighlights = extractHighlightsFromSdr(bookId);
        if (sdrHighlights.length > 0) {
          const records = sdrHighlights
            .map((h) => ({
              book_id: bookId,
              book_title: title,
              chapter: h.chapter || null,
              page: h.page || null,
              quote: cleanQuoteText(h.text),
              note: h.notes || null,
              timestamp: h.datetime || null,
            }))
            .filter((r) => r.quote && r.quote.trim().length > 0);
          if (records.length > 0) {
            batchUpsertHighlights(db, records);
            highlights = getHighlightsForBook(db, bookId, title, 1000);
          }
        }
      }

      // Bound results to 1000 highlights max
      const safeHighlights = highlights.slice(0, 1000).map((h) => ({
        id: h.id,
        chapter: h.chapter || null,
        page: h.page || null,
        quote: h.quote,
        note: h.note || null,
        timestamp: h.timestamp || null,
      }));

      return jsonResponse(
        {
          success: true,
          count: safeHighlights.length,
          book_id: bookId,
          title,
          highlights: safeHighlights,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Annotation store (unified highlights) — filterable list, summary, create,
  // delete, and Markdown/CSV/JSON export. Every route reads the same store, so a
  // deleted annotation disappears from the list and from every export.
  function annotationFilterFromRequest(source: URL): {
    bookId: number | null;
    title: string | null;
    color: string | null;
    style: string | null;
    source: string | null;
    query: string | null;
    limit: number;
  } {
    const bookIdRaw =
      source.searchParams.get("book_id") || source.searchParams.get("bookId");
    const limitRaw = source.searchParams.get("limit");
    const parsedLimit = limitRaw ? parseInt(limitRaw, 10) : NaN;
    return {
      bookId: bookIdRaw ? validateIntegerId(bookIdRaw) : null,
      title: source.searchParams.get("title"),
      color: source.searchParams.get("color"),
      style: source.searchParams.get("style"),
      source: source.searchParams.get("source"),
      query: source.searchParams.get("q") || source.searchParams.get("query"),
      limit: Number.isNaN(parsedLimit)
        ? 500
        : Math.min(Math.max(parsedLimit, 1), 5000),
    };
  }

  if (url.pathname === "/api/annotations" && req.method === "GET") {
    try {
      const db = getCacheDb();
      const rows = queryAnnotations(db, annotationFilterFromRequest(url));
      return jsonResponse(
        {
          success: true,
          count: rows.length,
          summary: annotationSummary(db),
          annotations: rows,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  if (url.pathname === "/api/annotations" && req.method === "POST") {
    try {
      const parsed = await parseJsonBody<{
        title?: string;
        bookTitle?: string;
        bookId?: number | string;
        quote?: string;
        text?: string;
        note?: string;
        chapter?: string;
        page?: number | string;
        color?: string;
        style?: string;
        source?: string;
      }>(req);
      if (parsed.error || !parsed.data) {
        return jsonResponse(
          { success: false, error: parsed.error || "Missing body" },
          400,
          corsOrigin,
        );
      }

      const body = parsed.data;
      const quote = cleanQuoteText(body.quote || body.text || "");
      if (!quote) {
        return jsonResponse(
          { success: false, error: "A non-empty quote is required" },
          400,
          corsOrigin,
        );
      }

      const bookId = body.bookId === undefined ? null : validateIntegerId(body.bookId);
      let title = (body.title || body.bookTitle || "").trim();
      if (!title && bookId) {
        const book = getCalibreBooks().find((b: any) => b.id === bookId);
        title = book?.title || "";
      }
      if (!title) {
        return jsonResponse(
          { success: false, error: "A book title or bookId is required" },
          400,
          corsOrigin,
        );
      }

      // A highlight added in the reader belongs to the `web` source unless the
      // caller names a real one; an unknown source is rejected, not invented.
      const requestedSource = body.source ? resolveSource(body.source) : "web";
      if (!requestedSource) {
        return jsonResponse(
          { success: false, error: `Unknown source: ${body.source}` },
          400,
          corsOrigin,
        );
      }

      const db = getCacheDb();
      upsertAnnotation({
        db,
        bookId,
        bookTitle: title,
        source: requestedSource,
        quote,
        note: body.note ?? null,
        chapter: body.chapter ?? null,
        page: normalizePage(body.page),
        color: body.color ?? null,
        style: body.style ?? null,
      });

      return jsonResponse(
        { success: true, count: 1 },
        201,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  const annotationDeleteMatch = url.pathname.match(/^\/api\/annotations\/(\d+)$/);
  if (annotationDeleteMatch && req.method === "DELETE") {
    try {
      const id = validateIntegerId(annotationDeleteMatch[1]);
      if (!id) {
        return jsonResponse(
          { success: false, error: "Invalid annotation id" },
          400,
          corsOrigin,
        );
      }
      const db = getCacheDb();
      const existing = getAnnotationById(db, id);
      if (!existing) {
        return jsonResponse(
          { success: false, error: "Annotation not found" },
          404,
          corsOrigin,
        );
      }
      const removed = deleteAnnotation(db, id);
      return jsonResponse(
        {
          success: removed,
          id,
          book_title: existing.book_title,
          message: removed
            ? "Annotation deleted from the store and every export"
            : "Annotation not found",
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  if (url.pathname === "/api/highlights/export" && req.method === "GET") {
    try {
      const formatRaw = (url.searchParams.get("format") || "markdown").toLowerCase();
      if (!isAnnotationExportFormat(formatRaw)) {
        return jsonResponse(
          {
            success: false,
            error: "format must be one of: markdown, csv, json",
          },
          400,
          corsOrigin,
        );
      }

      const result = exportAnnotations(getCacheDb(), {
        format: formatRaw,
        filter: annotationFilterFromRequest(url),
      });

      return new Response(result.content, {
        status: 200,
        headers: {
          "content-type": result.contentType,
          "content-disposition": `attachment; filename="${result.filename}"`,
          "x-annotation-count": String(result.count),
          "cache-control": "no-store",
          ...(corsOrigin ? { "access-control-allow-origin": corsOrigin } : {}),
        },
      });
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Highlights lookup and library-wide counts
  if (url.pathname === "/api/highlights" && req.method === "GET") {
    try {
      const db = getCacheDb();
      const titleParam = url.searchParams.get("title");
      const bookIdParam = url.searchParams.get("book_id") || url.searchParams.get("id");

      if (bookIdParam) {
        const bookId = validateIntegerId(bookIdParam);
        if (!bookId) {
          return jsonResponse(
            { success: false, error: "Invalid book ID" },
            400,
            corsOrigin,
          );
        }
        const books = getCalibreBooks();
        const book = books.find((b: any) => b.id === bookId);
        const title = book?.title || `Book #${bookId}`;
        const highlights = ensureBookHighlightsIndexed(db, bookId, title);
        return jsonResponse(
          {
            success: true,
            count: highlights.length,
            book_id: bookId,
            title,
            highlights: highlights.slice(0, 1000).map((h) => ({
              id: h.id,
              chapter: h.chapter || null,
              page: h.page || null,
              quote: h.quote,
              note: h.note || null,
              timestamp: h.timestamp || null,
            })),
          },
          200,
          corsOrigin,
        );
      }

      if (titleParam) {
        const title = titleParam.trim();
        const highlights = getHighlightsByTitle(db, title);
        return jsonResponse(
          {
            success: true,
            count: highlights.length,
            title,
            highlights: highlights.slice(0, 1000).map((h) => ({
              id: h.id,
              chapter: h.chapter || null,
              page: h.page || null,
              quote: h.quote,
              note: h.note || null,
              timestamp: h.timestamp || null,
            })),
          },
          200,
          corsOrigin,
        );
      }

      // Aggregate counts across library
      const counts = getHighlightCounts(db);
      return jsonResponse(
        {
          success: true,
          counts,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Export Obsidian Markdown with Real Highlights
  const bookObsidianMatch = url.pathname.match(
    /^\/api\/books\/([^/]+)\/obsidian\.md$/,
  );
  if (bookObsidianMatch) {
    const bookId = validateIntegerId(bookObsidianMatch[1]);
    if (!bookId) return new Response("Invalid book ID", { status: 400 });

    const books = getCalibreBooks();
    const book = books.find((b: any) => b.id === bookId);
    const progress = getKosyncProgress().find(
      (p) => p.bookId === bookId || (book && p.displayTitle === book.title),
    );

    const title = book?.title || progress?.displayTitle || "Book Notes";
    const author = book?.authors || progress?.displayAuthors || "Unknown";
    const pct = progress ? Math.round(progress.percentage * 100) : 0;
    const dateStr = new Date().toISOString().split("T")[0];

    const highlights = extractHighlightsFromSdr(bookId);

    const highlightLines: string[] = [];
    if (highlights.length > 0) {
      highlights.forEach((h, i) => {
        highlightLines.push(`### Highlight ${i + 1}`);
        highlightLines.push(`> ${h.text}`);
        if (h.notes) highlightLines.push(`**Note:** ${h.notes}`);
        highlightLines.push(
          `*Captured: ${h.datetime}${h.page ? " | Page: " + h.page : ""}*`,
        );
        highlightLines.push("");
      });
    } else {
      highlightLines.push(
        "*(No highlights found in .sdr sidecar for this document)*",
      );
      highlightLines.push("");
      highlightLines.push(`- Current Progress: ${pct}%`);
    }

    const md = [
      "---",
      `title: "${title}"`,
      `author: "${author}"`,
      `series: "${book?.series || ""}"`,
      `date_created: ${dateStr}`,
      `progress_percent: ${pct}%`,
      "tags:",
      "  - book-notes",
      "  - reading-hq",
      "---",
      "",
      `# ${title}`,
      `> **Author:** ${author}  `,
      `> **Series:** ${book?.series ? book.series + " #" + (book.series_index || 1) : "Standalone"}  `,
      `> **Reading Progress:** ${pct}% (Synced from KOReader)  `,
      `> **Last Read:** ${progress?.timestamp ? new Date(progress.timestamp * 1000).toLocaleString() : dateStr}  `,
      "",
      "---",
      "",
      "## Book Summary",
      book?.comments
        ? book.comments.replace(/<[^>]*>?/gm, "")
        : "No summary provided.",
      "",
      "---",
      "",
      "## Highlights & Annotations",
      ...highlightLines,
    ].join("\n");

    const obsidianFilename = generateMetadataFilename({
      title: `${title} Notes`,
      authors: author,
      series: book?.series || null,
      seriesIndex: book?.series_index || null,
      format: "md",
      fallbackBase: "notes",
    });

    return new Response(md, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": buildContentDisposition(obsidianFilename),
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // API: Wireless Over-The-Air Highlights & Note Sync to Obsidian
  if (url.pathname === "/api/highlights/sync" && req.method === "POST") {
    try {
      const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB
      const contentLength = req.headers.get("content-length");
      if (contentLength && parseInt(contentLength, 10) > MAX_BODY_BYTES) {
        return jsonResponse(
          { success: false, error: "Payload too large (max 5MB)" },
          413,
          corsOrigin,
        );
      }

      const contentType = req.headers.get("content-type") || "";
      let title: string | undefined;
      let author: string | undefined;
      let highlights: HighlightEntry[] = [];
      let bookId: number | undefined;
      let progress: number | undefined;

      const rawText = await req.text();
      if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
        return jsonResponse(
          { success: false, error: "Payload too large (max 5MB)" },
          413,
          corsOrigin,
        );
      }

      if (contentType.includes("application/json") || rawText.trim().startsWith("{") || rawText.trim().startsWith("[")) {
        let body: any;
        try {
          body = JSON.parse(rawText);
        } catch (_jsonErr) {
          void _jsonErr;
          return jsonResponse(
            { success: false, error: "Invalid JSON payload" },
            400,
            corsOrigin,
          );
        }

        if (body.bookId !== undefined) {
          const validId = validateIntegerId(body.bookId);
          if (!validId) {
            return jsonResponse(
              { success: false, error: "Invalid bookId" },
              400,
              corsOrigin,
            );
          }
          bookId = validId;
          const books = getCalibreBooks();
          const book = books.find((b: any) => b.id === bookId);
          if (!book) {
            return jsonResponse(
              { success: false, error: "Book not found in Calibre" },
              404,
              corsOrigin,
            );
          }
          title = book.title;
          author = book.authors;
          highlights = extractHighlightsFromSdr(bookId);
        } else if (body.all) {
          const syncRes = await syncObsidian({ apply: true });
          return jsonResponse(
            {
              success: true,
              message: "Synced all books to Obsidian",
              count: syncRes.totalHighlightsFound,
              booksProcessed: syncRes.totalBooksScanned,
            },
            200,
            corsOrigin,
          );
        } else if (Array.isArray(body.documents)) {
          let totalSynced = 0;
          for (const doc of body.documents) {
            const docParsed = extractHighlightsFromLua(doc);
            if (docParsed.title || doc.title) {
              const res = await syncObsidian({
                apply: true,
                books: [
                  {
                    title: docParsed.title || doc.title,
                    author: docParsed.author || doc.author || "Unknown",
                    highlights:
                      docParsed.highlights.length > 0
                        ? docParsed.highlights
                        : (doc.entries || []).map((e: any) => ({
                            text: e.text || e.highlight || "",
                            notes: e.notes || e.note,
                            chapter: e.chapter,
                            page: e.page || e.pageno,
                            datetime: e.datetime || e.time,
                          })),
                    progress:
                      docParsed.percentFinished !== undefined
                        ? docParsed.percentFinished
                        : doc.progress,
                  },
                ],
              });
              totalSynced += res.totalHighlightsFound;
            }
          }
          return jsonResponse(
            {
              success: true,
              message: `Processed ${body.documents.length} document(s)`,
              count: totalSynced,
            },
            200,
            corsOrigin,
          );
        } else if (body.title || body.entries || body.highlights) {
          title = body.title;
          author = body.author;
          progress =
            typeof body.progress === "number"
              ? body.progress
              : typeof body.progress === "string" &&
                  !Number.isNaN(parseFloat(body.progress))
                ? parseFloat(body.progress)
                : undefined;
          const rawEntries = body.entries || body.highlights || [];
          if (Array.isArray(rawEntries)) {
            for (const e of rawEntries) {
              const text = (e.text || e.highlight || e.quote || "").trim();
              const notes = (e.notes || e.note || e.comment || "").trim();
              if (text || notes) {
                highlights.push({
                  text,
                  notes: notes || undefined,
                  chapter: e.chapter,
                  page: e.page ?? e.pageno,
                  datetime: e.datetime || e.time,
                });
              }
            }
          }
        } else if (typeof body.markdown === "string") {
          const lines = body.markdown.split("\n");
          for (const l of lines) {
            const trimmed = l.trim();
            if (trimmed.startsWith("# ") && !title) {
              title = trimmed.slice(2).trim();
            } else if (trimmed.startsWith("> ")) {
              highlights.push({ text: trimmed.slice(2).trim() });
            }
          }
          title = title || body.title;
          author = body.author;
        }
      } else {
        const lines = rawText.split("\n");
        for (const l of lines) {
          const trimmed = l.trim();
          if (trimmed.startsWith("# ") && !title) {
            title = trimmed.slice(2).trim();
          } else if (trimmed.startsWith("> ")) {
            highlights.push({ text: trimmed.slice(2).trim() });
          }
        }
      }

      if (!title && highlights.length === 0 && !bookId) {
        return jsonResponse(
          {
            success: false,
            error:
              "Payload must contain book title, bookId, or highlight entries",
          },
          400,
          corsOrigin,
        );
      }

      const syncResult = await syncObsidian({
        apply: true,
        books: [
          {
            title: title || "Untitled",
            author: author || "Unknown",
            bookId,
            progress,
            highlights,
          },
        ],
      });

      const syncedItem = syncResult.items[0];
      const hCacheDb = getCacheDb();

      // Index newly synced highlights into book_highlights table so web reader has them immediately
      try {
        if (highlights.length > 0 && (syncedItem?.title || title)) {
          const syncTitle = syncedItem?.title || title || "Untitled";
          const hRecords: HighlightRecord[] = highlights
            .map((h) => ({
              book_id: bookId ?? null,
              book_title: syncTitle,
              chapter: h.chapter || null,
              page: normalizePage(h.page),
              quote: cleanQuoteText(h.text || ""),
              note: h.notes || null,
              timestamp: h.datetime || null,
            }))
            .filter((r) => r.quote.length > 0);

          if (hRecords.length > 0) {
            batchUpsertHighlights(hCacheDb, hRecords);
          }
        }
      } catch (_idxErr) {
        void _idxErr;
      }

      invalidateHighlightCountsCache(hCacheDb);
      const relPath = syncedItem?.filename ? path.join("Books", syncedItem.filename) : "";
      return jsonResponse(
        {
          success: true,
          count: syncResult.totalHighlightsFound,
          bookTitle: syncedItem?.title || title || "Untitled",
          filename: syncedItem?.filename,
          path: relPath,
          action: syncedItem?.action || "updated",
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Link Unmapped KOSync Document to Calibre Book
  if (url.pathname === "/api/kosync/link-document" && req.method === "POST") {
    try {
      const parsedBody = await parseJsonBody<{ document?: string; bookId?: number }>(req);
      if (parsedBody.error || !parsedBody.data) {
        return jsonResponse(
          { success: false, error: parsedBody.error || "Missing or invalid body" },
          400,
          corsOrigin,
        );
      }
      const body = parsedBody.data;
      const bookId = validateIntegerId(body.bookId);
      const cleanDoc = (body.document || "").trim();
      if (!cleanDoc || !bookId) {
        return jsonResponse(
          { success: false, error: "Valid document and bookId required" },
          400,
          corsOrigin,
        );
      }

      const getBooksFn = serverDependencies.getCalibreBooks ?? getCalibreBooks;
      const books = getBooksFn();
      const book = books.find((b: any) => b.id === bookId);
      if (!book) {
        return jsonResponse(
          { success: false, error: "Book not found in Calibre" },
          404,
          corsOrigin,
        );
      }

      const canonicalId =
        cleanString(book.title).toLowerCase() +
        "__" +
        cleanString(book.authors || "").toLowerCase();
      const now = Math.floor(Date.now() / 1000);

      const linked = withKosyncDb((db) => {
        db.run(`
          CREATE TABLE IF NOT EXISTS document_aliases (
            document_hash TEXT PRIMARY KEY,
            canonical_id TEXT,
            normalized_title TEXT,
            normalized_authors TEXT,
            created_at INTEGER
          );
        `);

        db.prepare(
          `INSERT INTO document_aliases (document_hash, canonical_id, normalized_title, normalized_authors, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(document_hash) DO UPDATE SET
             canonical_id = excluded.canonical_id,
             normalized_title = excluded.normalized_title,
             normalized_authors = excluded.normalized_authors`,
        ).run(
          cleanDoc,
          canonicalId,
          book.title,
          book.authors || "Unknown",
          now,
        );

        db.prepare(
          `UPDATE progress
           SET title = ?, authors = ?
           WHERE document = ?`,
        ).run(book.title, book.authors || "Unknown", cleanDoc);
        return true;
      });

      if (linked) {
        // Cache mapping in cache.db file_hashes
        try {
          cacheDb.run(
            "INSERT OR REPLACE INTO file_hashes (filepath, mtime, hash, book_id, title, authors, cover) VALUES (?, ?, ?, ?, ?, ?, ?)",
            `alias:${cleanDoc}`,
            Date.now(),
            cleanDoc,
            book.id,
            book.title,
            book.authors || "Unknown",
            book.cover ? 1 : 0,
          );
        } catch (_cErr) {
          void _cErr;
        }

        return jsonResponse(
          {
            success: true,
            message: `Linked hash ${cleanDoc.substring(0, 8)}... to "${book.title}"`,
          },
          200,
          corsOrigin,
        );
      }

      return jsonResponse(
        { success: false, error: "KOSync database missing" },
        500,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Delete Single KOSync Progress Entry
  const kosyncProgressMatch = url.pathname.match(
    /^\/api\/kosync\/progress\/([^/]+)$/,
  );
  if (kosyncProgressMatch && req.method === "DELETE") {
    try {
      const targetParam = kosyncProgressMatch[1]?.trim();
      const progressId = validateIntegerId(targetParam);
      const isDocHash =
        !progressId && /^[a-f0-9]{16,64}$/i.test(targetParam || "");

      if (!progressId && !isDocHash) {
        return jsonResponse(
          { success: false, error: "Invalid progress ID or document hash" },
          400,
          corsOrigin,
        );
      }

      const deleted = withKosyncDb((db) => {
        if (progressId) {
          db.run("DELETE FROM progress WHERE id = ?;", [progressId]);
        } else if (isDocHash) {
          db.run("DELETE FROM progress WHERE document = ?;", [targetParam]);
        }
        return true;
      });

      if (deleted) {
        return jsonResponse(
          { success: true, message: `Removed progress entry ${targetParam}` },
          200,
          corsOrigin,
        );
      }
      return jsonResponse(
        { success: false, error: "KOSync database not found" },
        404,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Clear All KOSync Progress Entries
  if (url.pathname === "/api/kosync/progress/clear" && req.method === "POST") {
    try {
      const cleared = withKosyncDb((db) => {
        db.run("DELETE FROM progress;");
        return true;
      });
      if (cleared) {
        return jsonResponse(
          { success: true, message: "Cleared all sync sessions" },
          200,
          corsOrigin,
        );
      }
      return jsonResponse(
        { success: false, error: "KOSync database not found" },
        404,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Ingest Web Article from URL (Read Later EPUB with SSRF Protection)
  if (url.pathname === "/api/ingest-url" && req.method === "POST") {
    try {
      const parsedBody = await parseJsonBody<{
        url?: string;
        async?: boolean | string;
      }>(req);
      if (parsedBody.error || !parsedBody.data) {
        return jsonResponse(
          { success: false, error: parsedBody.error || "Missing or invalid body" },
          400,
          corsOrigin,
        );
      }
      const body = parsedBody.data;
      if (!body.url || typeof body.url !== "string") {
        return jsonResponse(
          { success: false, error: "Missing or invalid 'url' parameter" },
          400,
          corsOrigin,
        );
      }
      const targetUrl = body.url.trim();

      // Validate URL against SSRF vulnerabilities (obsidian:// URIs validate format without network SSRF)
      if (targetUrl.toLowerCase().startsWith("obsidian://")) {
        try {
          validateArticleUrl(targetUrl);
          parseObsidianUri(targetUrl);
        } catch (err: any) {
          return jsonResponse(
            {
              success: false,
              error: err.message || "Invalid Obsidian URL format",
            },
            400,
            corsOrigin,
          );
        }
      } else {
        const ssrfCheck = await validateUrlForSSRF(targetUrl, {
          allowProxyBypass: true,
        });
        if (!ssrfCheck.safe) {
          return jsonResponse(
            {
              success: false,
              error: `SSRF protection: ${ssrfCheck.error || "Unsafe target URL rejected by SSRF guard"}`,
            },
            400,
            corsOrigin,
          );
        }
      }

      const isAsync =
        body.async === true ||
        body.async === "true" ||
        url.searchParams.get("async") === "true";

      if (isAsync) {
        const job = jobQueue.enqueue("url_article_ingest", { url: targetUrl });
        return jsonResponse(
          {
            success: true,
            jobId: job.id,
            status: "queued",
          },
          200,
          corsOrigin,
        );
      }

      const ingestFn =
        serverDependencies.ingestArticleFromUrl ?? ingestArticleFromUrl;
      const result = await ingestFn(targetUrl);
      if (!result.success) {
        return jsonResponse(result, 500, corsOrigin);
      }

      const getBooks = serverDependencies.getCalibreBooks ?? getCalibreBooks;
      getBooks(true);
      return jsonResponse(result, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        {
          success: false,
          error:
            sanitizeErrorMessage(err) || "Failed to ingest article from URL",
        },
        500,
        corsOrigin,
      );
    }
  }

  // API: Ingest Raw Text / Markdown into Reading HQ
  if (url.pathname === "/api/ingest-text" && req.method === "POST") {
    try {
      const parsedBody = await parseJsonBody<{
        title?: string;
        author?: string;
        authors?: string;
        content?: string;
        siteName?: string;
        async?: boolean | string;
      }>(req);
      if (parsedBody.error || !parsedBody.data) {
        return jsonResponse(
          { success: false, error: parsedBody.error || "Missing or invalid body" },
          400,
          corsOrigin,
        );
      }
      const body = parsedBody.data;
      if (!body.title || typeof body.title !== "string" || !body.title.trim()) {
        return jsonResponse(
          { success: false, error: "Missing or invalid 'title' parameter" },
          400,
          corsOrigin,
        );
      }
      if (!body.content || typeof body.content !== "string" || !body.content.trim()) {
        return jsonResponse(
          { success: false, error: "Missing or invalid 'content' parameter" },
          400,
          corsOrigin,
        );
      }

      const isAsync =
        body.async === true ||
        body.async === "true" ||
        url.searchParams.get("async") === "true";

      const ingestPayload = {
        title: body.title.trim(),
        author: (body.author || body.authors || "").trim(),
        content: body.content,
        siteName: (body.siteName || "").trim(),
      };

      if (isAsync) {
        const job = jobQueue.enqueue("text_article_ingest", ingestPayload);
        return jsonResponse(
          {
            success: true,
            jobId: job.id,
            status: "queued",
          },
          200,
          corsOrigin,
        );
      }

      const ingestFn =
        serverDependencies.ingestRawText ?? ingestRawText;
      const result = await ingestFn(ingestPayload);
      if (!result.success) {
        return jsonResponse(result, 500, corsOrigin);
      }

      const getBooks = serverDependencies.getCalibreBooks ?? getCalibreBooks;
      getBooks(true);
      return jsonResponse(result, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        {
          success: false,
          error:
            sanitizeErrorMessage(err) || "Failed to ingest raw text",
        },
        500,
        corsOrigin,
      );
    }
  }

  // API: Light Novel Discovery Single Novel Details
  const discoverNovelDetailMatch = url.pathname.match(
    /^\/api\/discover\/novel\/([^/]+)$/,
  );
  if (discoverNovelDetailMatch && req.method === "GET") {
    try {
      const rawNovelId = decodeURIComponent(discoverNovelDetailMatch[1]).trim();
      const getNovelFn = serverDependencies.getDiscoverNovelById ?? getDiscoverNovelById;
      const cacheDb = getCacheDb();
      const novel = await getNovelFn(rawNovelId, {
        cacheDb,
        getCalibreBooks: serverDependencies.getCalibreBooks ?? getCalibreBooks,
        resolveSourceVolumes: serverDependencies.resolveSourceVolumes,
      });

      if (!novel) {
        return jsonResponse(
          { success: false, error: "Novel not found" },
          404,
          corsOrigin,
        );
      }

      return jsonResponse(
        {
          success: true,
          novel,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err?.message || err) },
        500,
        corsOrigin,
      );
    }
  }

  if ((url.pathname === "/api/discover/latest" && req.method === "GET") ||
      (url.pathname === "/api/discover/latest/refresh" && req.method === "POST")) {
    try {
      const tracker = serverDependencies.latestTracker ?? getLatestTracker();
      return jsonResponse(await tracker.read(req.method === "POST"), 200, corsOrigin);
    } catch {
      return jsonResponse({ error: "Latest updates unavailable" }, 503, corsOrigin);
    }
  }

  // API: Light Novel Discovery Feed (Trending, New Releases, All Titles / Complete Catalog)
  if (
    (url.pathname === "/api/discover/novels" ||
      url.pathname === "/api/discover/feed" ||
      url.pathname === "/api/discover/catalog") &&
    req.method === "GET"
  ) {
    try {
      const isCatalogRoute = url.pathname === "/api/discover/catalog";
      const tabParam = (url.searchParams.get("tab") || (isCatalogRoute ? "all" : "trending")).toLowerCase().trim();
      let tab: "trending" | "new" | "all" = isCatalogRoute ? "all" : "trending";
      if (tabParam === "new" || tabParam === "new_releases") {
        tab = "new";
      } else if (tabParam === "all" || tabParam === "all_titles") {
        tab = "all";
      } else if (tabParam === "trending") {
        tab = "trending";
      }
      const source = (url.searchParams.get("source") || "all") as any;
      const genre = url.searchParams.get("genre") || undefined;
      const statusParam = (url.searchParams.get("status") || "all").toLowerCase().trim();
      let status: any = statusParam;
      if (statusParam === "ready") {
        status = "available";
      } else if (
        statusParam === "incomplete" ||
        statusParam === "missing" ||
        statusParam === "missing_volumes"
      ) {
        status = "incomplete";
      }
      const q = url.searchParams.get("q") || undefined;
      const sortParam = (url.searchParams.get("sort") || "popularity").toLowerCase().trim();
      let sort: any = sortParam;
      if (sortParam === "popular") sort = "popularity";
      else if (sortParam === "rating") sort = "score";
      else if (sortParam === "title" || sortParam === "title_asc" || sortParam === "alphabetical") sort = "title_asc";
      const page = parseInt(url.searchParams.get("page") || "1", 10) || 1;
      const pageSize = parseInt(url.searchParams.get("pageSize") || "36", 10) || 36;

      const discoverFn = serverDependencies.getDiscoverNovels ?? getDiscoverNovels;
      const cacheDb = getCacheDb();

      const result = await discoverFn(
        {
          tab,
          source,
          genre,
          status,
          q,
          sort,
          page,
          pageSize,
        },
        {
          cacheDb,
          getCalibreBooks: serverDependencies.getCalibreBooks ?? getCalibreBooks,
        },
      );

      const items = result.novels.map((n) => ({
        ...n,
        feedType: result.tab === "new" ? "new_releases" : (result.tab === "all" ? "all_titles" : "trending"),
      }));

      const responseTab =
        (tabParam === "new_releases" || url.pathname === "/api/discover/feed") &&
        result.tab === "new"
          ? "new_releases"
          : (tabParam === "all_titles" && result.tab === "all" ? "all_titles" : result.tab);

      const counts = result.counts ?? {
        trending: result.tab === "trending" ? result.count : null,
        newReleases: result.tab === "new" ? result.count : null,
        all: result.tab === "all" ? result.count : null,
      };

      return jsonResponse(
        {
          success: true,
          tab: responseTab,
          novels: result.novels,
          items,
          count: result.count,
          total: result.count,
          counts,
          // Disclosure: the client must be able to say it is showing the curated fallback
          // instead of a live feed, and why the feed is degraded.
          feedSource: result.feedSource ?? "live",
          feedOrigin: result.feedOrigin,
          feedGeneratedAt: result.feedGeneratedAt ?? null,
          feedErrors: result.feedErrors ?? [],
          genres: result.genres,
          sources: result.sources,
          page: result.page,
          pageSize: result.pageSize,
          totalPages: result.totalPages,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err?.message || err) },
        500,
        corsOrigin,
      );
    }
  }

  const sourceRouteResponse = await handleSourceRoutes(req, url, corsOrigin, server);
  if (sourceRouteResponse) return sourceRouteResponse;

  // API: Light Novel Discovery Ingest (Lnori & Elsci.one 1-Click Queue)
  if (url.pathname === "/api/discover/ingest" && req.method === "POST") {
    try {
      let body: {
        url?: string;
        source?: string;
        novelId?: string;
        title?: string;
        force?: boolean;
      };
      try {
        body = (await req.json()) as any;
      } catch {
        return jsonResponse(
          { success: false, error: "Missing or invalid request body" },
          400,
          corsOrigin,
        );
      }

      if (!body || !body.url || typeof body.url !== "string" || !body.url.trim()) {
        return jsonResponse(
          { success: false, error: "Missing or invalid 'url' parameter" },
          400,
          corsOrigin,
        );
      }

      const targetUrl = cleanAndNormalizeNovelUrl(body.url.trim());
      const cleanNovelId =
        body.novelId && typeof body.novelId === "string"
          ? stripEmojis(body.novelId.trim().slice(0, 128))
          : undefined;
      const cleanTitle =
        body.title && typeof body.title === "string"
          ? stripEmojis(body.title.trim().slice(0, 256))
          : undefined;

      const requestedNovelSource = typeof body.source === "string" ? body.source.toLowerCase().trim() : "";
      const inferredNovelSource = isElscioneUrl(targetUrl) ? "elscione" : isLnoriUrl(targetUrl) ? "lnori" : "";
      const sourceToCheck = requestedNovelSource || inferredNovelSource;
      if (
        (sourceToCheck === "lnori" || sourceToCheck === "elscione") &&
        !enabledNovelSources().includes(sourceToCheck)
      ) {
        return jsonResponse(
          { success: false, error: "This novel source is disabled" },
          404,
          corsOrigin,
        );
      }

      // Server-side atomic duplicate check: if already active or queued for this targetUrl or novelId, reuse existing job
      for (const [existingJobId, reg] of discoverJobRegistry.entries()) {
        const urlMatches = areMatchingNovelUrls(reg.targetUrl, targetUrl);
        const novelIdMatches =
          cleanNovelId && reg.novelId && reg.novelId === cleanNovelId;
        if (urlMatches || novelIdMatches) {
          const progress = getDiscoverJobProgress(existingJobId);
          if (
            progress &&
            (progress.phase === "queued" ||
              progress.phase === "downloading" ||
              progress.phase === "processing")
          ) {
            return jsonResponse(
              {
                success: true,
                queued: true,
                alreadyActive: true,
                jobId: existingJobId,
                runId: reg.runId,
                message: `Ingestion already in progress for this novel (job #${existingJobId})`,
              },
              200,
              corsOrigin,
            );
          }
        }
      }

      if (
        activeLnoriState.active &&
        activeLnoriState.targetUrl &&
        areMatchingNovelUrls(activeLnoriState.targetUrl, targetUrl)
      ) {
        const runId = activeLnoriState.runId || "";
        const extractedJobId =
          parseInt(runId.replace(/\D+/g, ""), 10) || ++nextNumericJobCounter;
        const sourceName: "lnori" | "elscione" = isElscioneUrl(targetUrl)
          ? "elscione"
          : "lnori";
        registerDiscoverJob(
          extractedJobId,
          runId,
          sourceName,
          targetUrl,
          cleanNovelId,
          cleanTitle,
        );
        return jsonResponse(
          {
            success: true,
            queued: true,
            alreadyActive: true,
            jobId: extractedJobId,
            runId,
            message: `Ingestion already in progress for this novel (job #${extractedJobId})`,
          },
          200,
          corsOrigin,
        );
      }

      for (const item of lnoriQueue) {
        if (item.targetUrl && areMatchingNovelUrls(item.targetUrl, targetUrl)) {
          const runId = item.id || "";
          const extractedJobId =
            parseInt(runId.replace(/\D+/g, ""), 10) || ++nextNumericJobCounter;
          const sourceName: "lnori" | "elscione" = isElscioneUrl(targetUrl)
            ? "elscione"
            : "lnori";
          registerDiscoverJob(
            extractedJobId,
            runId,
            sourceName,
            targetUrl,
            cleanNovelId,
            cleanTitle,
          );
          return jsonResponse(
            {
              success: true,
              queued: true,
              alreadyActive: true,
              jobId: extractedJobId,
              runId,
              message: `Ingestion already in progress for this novel (job #${extractedJobId})`,
            },
            200,
            corsOrigin,
          );
        }
      }

      const rawSource = (body.source || "").toLowerCase().trim();
      let source: "lnori" | "elscione";

      if (rawSource) {
        if (rawSource !== "lnori" && rawSource !== "elscione") {
          return jsonResponse(
            {
              success: false,
              error: "Invalid 'source' parameter. Must be 'lnori' or 'elscione'",
            },
            400,
            corsOrigin,
          );
        }
        source = rawSource;
      } else {
        if (isLnoriUrl(targetUrl)) {
          source = "lnori";
        } else if (isElscioneUrl(targetUrl)) {
          source = "elscione";
        } else {
          return jsonResponse(
            {
              success: false,
              error: "Invalid 'source' parameter. Must be 'lnori' or 'elscione'",
            },
            400,
            corsOrigin,
          );
        }
      }

      if (source === "lnori") {
        if (!isLnoriUrl(targetUrl)) {
          return jsonResponse(
            {
              success: false,
              error: `Target URL must be a valid lnori.com series or book URL`,
            },
            400,
            corsOrigin,
          );
        }
        const enqueueFn = serverDependencies.enqueueLnoriJob ?? enqueueLnoriJob;
        const isForce = Boolean(body.force);
        const job = enqueueFn(targetUrl, isForce);
        const runId = job.runId || `lnori-${job.jobId}`;
        registerDiscoverJob(
          job.jobId,
          runId,
          "lnori",
          targetUrl,
          cleanNovelId,
          cleanTitle,
        );
        return jsonResponse(
          {
            success: true,
            queued: true,
            jobId: job.jobId,
            runId,
            message: `Ingestion queued! Downloading in background... (Enqueued Lnori light novel ingestion job #${job.jobId})`,
          },
          200,
          corsOrigin,
        );
      }

      if (source === "elscione") {
        if (!isElscioneUrl(targetUrl)) {
          return jsonResponse(
            {
              success: false,
              error: `Target URL must be a valid server.elscione.com or server.elsci.one series or book URL`,
            },
            400,
            corsOrigin,
          );
        }
        const parsed = parseElscioneUrl(targetUrl);
        if (parsed?.seriesTitle) {
          if (/[:?*"<>|/\\]/.test(parsed.seriesTitle)) {
            return jsonResponse(
              {
                success: false,
                error: `Target Elscione folder contains invalid characters: ${parsed.seriesTitle}`,
              },
              400,
              corsOrigin,
            );
          }
          if (!REAL_ELSCIONE_FOLDERS.includes(parsed.seriesTitle)) {
            return jsonResponse(
              {
                success: false,
                error: `Target Elscione folder does not exist in catalog: ${parsed.seriesTitle}`,
              },
              400,
              corsOrigin,
            );
          }
        }
        const enqueueFn = serverDependencies.enqueueElscioneJob ?? enqueueElscioneJob;
        const isForce = Boolean(body.force);
        const job = enqueueFn(targetUrl, isForce);
        const runId = job.runId || `elscione-${job.jobId}`;
        registerDiscoverJob(
          job.jobId,
          runId,
          "elscione",
          targetUrl,
          cleanNovelId,
          cleanTitle,
        );
        return jsonResponse(
          {
            success: true,
            queued: true,
            jobId: job.jobId,
            runId,
            message: `Ingestion queued! Downloading in background... (Enqueued Elsci.one light novel ingestion job #${job.jobId})`,
          },
          200,
          corsOrigin,
        );
      }
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err?.message || err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Light Novel Discovery Active Jobs Listing
  if (url.pathname === "/api/discover/jobs/active" && req.method === "GET") {
    try {
      const getActiveFn =
        serverDependencies.getActiveDiscoverJobs ?? getActiveDiscoverJobs;
      const jobs = getActiveFn();
      return jsonResponse({ success: true, jobs }, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err?.message || err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Light Novel Discovery Live Job Progress
  const discoverProgressMatch = url.pathname.match(
    /^\/api\/discover\/(?:progress|job)\/([^/]+)$/,
  );
  if (discoverProgressMatch && req.method === "GET") {
    try {
      const rawJobId = discoverProgressMatch[1];
      const progress = getDiscoverJobProgress(rawJobId);
      if (!progress) {
        return jsonResponse(
          { success: false, error: "Job not found" },
          404,
          corsOrigin,
        );
      }
      return jsonResponse(progress, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err?.message || err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Light Novel Series & Volume Ingestion (Lnori & Elscione)
  if (
    (url.pathname === "/api/lnori/ingest" ||
      url.pathname === "/api/elscione/ingest" ||
      url.pathname === "/api/novel/ingest") &&
    req.method === "POST"
  ) {
    try {
      let body: {
        url?: string;
        stream?: boolean | string;
        format?: string;
      };
      try {
        body = (await req.json()) as any;
      } catch {
        return jsonResponse(
          { success: false, error: "Missing or invalid 'url' parameter" },
          400,
          corsOrigin,
        );
      }

      if (!body || !body.url || typeof body.url !== "string" || !body.url.trim()) {
        return jsonResponse(
          { success: false, error: "Missing or invalid 'url' parameter" },
          400,
          corsOrigin,
        );
      }
      const targetUrl = cleanAndNormalizeNovelUrl(body.url.trim());

      // Validate target URL with isLnoriUrl or isElscioneUrl
      const isElscione = isElscioneUrl(targetUrl);
      const isLnori = isLnoriUrl(targetUrl);
      const novelSourceId = isElscione ? "elscione" : isLnori ? "lnori" : null;
      if (novelSourceId && !enabledNovelSources().includes(novelSourceId)) {
        return jsonResponse(
          { success: false, error: "This novel source is disabled" },
          404,
          corsOrigin,
        );
      }

      if (url.pathname === "/api/elscione/ingest" && !isElscione) {
        return jsonResponse(
          {
            success: false,
            error: "Target URL must be a valid server.elscione.com or server.elsci.one series or book URL",
          },
          400,
          corsOrigin,
        );
      }

      if (
        url.pathname === "/api/lnori/ingest" &&
        !isLnori &&
        !isElscione
      ) {
        return jsonResponse(
          {
            success: false,
            error: "Target URL must be a valid lnori.com series or book URL (or server.elscione.com / server.elsci.one)",
          },
          400,
          corsOrigin,
        );
      }

      if (!isLnori && !isElscione) {
        return jsonResponse(
          {
            success: false,
            error: "Target URL must be a valid lnori.com, server.elscione.com, or server.elsci.one series or book URL",
          },
          400,
          corsOrigin,
        );
      }

      // Validate URL against SSRF vulnerabilities
      const ssrfCheck = await validateUrlForSSRF(targetUrl, {
        allowProxyBypass: true,
      });
      if (!ssrfCheck.safe) {
        return jsonResponse(
          {
            success: false,
            error: `SSRF protection: ${ssrfCheck.error || "Unsafe target URL rejected by SSRF guard"}`,
          },
          400,
          corsOrigin,
        );
      }

      const acceptHeader = req.headers.get("accept") || "";
      const isNDJSON =
        acceptHeader.includes("application/x-ndjson") ||
        body.stream === "ndjson" ||
        body.format === "ndjson";
      const isSSE =
        acceptHeader.includes("text/event-stream") ||
        body.stream === "sse" ||
        (Boolean(body.stream) && !isNDJSON);
      const isStream = Boolean(body.stream || isSSE || isNDJSON);

      // Check if an ingestion is already active with the same or matching URL/series
      if (activeLnoriState.active && activeLnoriState.targetUrl && areMatchingNovelUrls(activeLnoriState.targetUrl, targetUrl)) {
        if (
          (body as any).background === true ||
          (body as any).async === true
        ) {
          return jsonResponse(
            {
              success: true,
              queued: true,
              message: "Ingestion already active for this novel. Downloading in background...",
              runId: activeLnoriState.runId,
              targetUrl,
            },
            200,
            corsOrigin,
          );
        }
        if (isStream) {
          // Reconnect client stream to existing active ingestion
          const contentType =
            isNDJSON && !isSSE
              ? "application/x-ndjson; charset=utf-8"
              : "text/event-stream; charset=utf-8";

          const streamHeaders: Record<string, string> = {
            "Content-Type": contentType,
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          };
          if (corsOrigin) {
            streamHeaders["Access-Control-Allow-Origin"] = corsOrigin;
            streamHeaders["Access-Control-Allow-Credentials"] = "true";
            streamHeaders["Vary"] = "Origin";
          }

          let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
          const cleanupKeepalive = () => {
            if (keepaliveTimer !== null) {
              clearInterval(keepaliveTimer);
              keepaliveTimer = null;
            }
          };

          let removeListener = () => {};
          const encoder = new TextEncoder();
          const runId = activeLnoriState.runId;

          const stream = new ReadableStream({
            start(controller) {
              const isSSEFormat = contentType.startsWith("text/event-stream");

              const sendEvent = (event: LnoriProgressEvent & { runId?: string }) => {
                try {
                  const outboundEvent: LnoriProgressEvent & { runId?: string } = {
                    ...event,
                    runId: event.runId || runId,
                    status:
                      event.phase === "error" && event.status
                        ? sanitizeErrorMessage(event.status)
                        : event.status,
                    volumeTitle: event.volumeTitle,
                  };
                  if (outboundEvent.data) {
                    outboundEvent.data = { ...outboundEvent.data };
                    if (typeof outboundEvent.data.error === "string") {
                      outboundEvent.data.error = sanitizeErrorMessage(
                        outboundEvent.data.error,
                      );
                    }
                  }
                  const json = JSON.stringify(outboundEvent);
                  const chunk = isSSEFormat ? `data: ${json}\n\n` : `${json}\n`;
                  controller.enqueue(encoder.encode(chunk));
                } catch (enqueueErr) {
                  console.debug("[Lnori] Reconnected stream enqueue failed:", enqueueErr);
                  removeListener();
                  cleanupKeepalive();
                }
              };

              const listener = (event: LnoriProgressEvent & { runId?: string }) => {
                sendEvent(event);
                if (event.phase === "complete" || event.phase === "error") {
                  removeListener();
                  cleanupKeepalive();
                  try {
                    controller.close();
                  } catch (closeErr) {
                    console.debug("[Lnori] Reconnected stream controller close failed:", closeErr);
                  }
                }
              };

              removeListener = () => {
                const idx = activeLnoriListeners.indexOf(listener);
                if (idx !== -1) {
                  activeLnoriListeners.splice(idx, 1);
                }
              };

              activeLnoriListeners.push(listener);

              if (isSSEFormat) {
                try {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                } catch {
                  removeListener();
                  cleanupKeepalive();
                }

                keepaliveTimer = setInterval(() => {
                  try {
                    controller.enqueue(encoder.encode(": keepalive\n\n"));
                  } catch {
                    removeListener();
                    cleanupKeepalive();
                  }
                }, 15000);
              }

              // Send immediate snapshot of current active state
              sendEvent({
                phase:
                  activeLnoriState.phase === "idle"
                    ? "manifest"
                    : activeLnoriState.phase,
                index: activeLnoriState.index,
                total: activeLnoriState.total,
                volumeTitle: activeLnoriState.volumeTitle || undefined,
                status: activeLnoriState.status || undefined,
                data: activeLnoriState.data || undefined,
              });
            },
            cancel() {
              removeListener();
              cleanupKeepalive();
            },
          });

          return new Response(stream, {
            status: 200,
            headers: streamHeaders,
          });
        }

        // Non-streaming duplicate active request: return existing active runId/state
        return jsonResponse(
          {
            success: true,
            active: true,
            runId: activeLnoriState.runId,
            state: getActiveLnoriState(),
          },
          200,
          corsOrigin,
        );
      }

      // Check if this URL is already in queue
      const existingQueueIndex = lnoriQueue.findIndex((item) =>
        areMatchingNovelUrls(item.targetUrl, targetUrl),
      );
      if (existingQueueIndex !== -1) {
        const queuedItem = lnoriQueue[existingQueueIndex];
        return jsonResponse(
          {
            success: true,
            queued: true,
            queuePosition: existingQueueIndex + 1,
            queueLength: lnoriQueue.length,
            runId: queuedItem.id,
          },
          200,
          corsOrigin,
        );
      }

      const MAX_LNORI_QUEUE = 25;

      // If a download currently owns the single execution lane, queue this one on the same durable
      // queue the worker uses, so a restart rehydrates it instead of dropping it.
      if (lnoriActiveRunId !== null) {
        if (lnoriQueue.length >= MAX_LNORI_QUEUE) {
          return jsonResponse(
            {
              success: false,
              error: `Light novel ingestion queue is full (${MAX_LNORI_QUEUE} items). Please wait for active downloads to finish.`,
            },
            429,
            corsOrigin,
          );
        }

        const idPrefix = isElscione ? "elscione" : "lnori";
        const parsedTarget = isLnori ? parseLnoriUrl(targetUrl) : null;
        const queueRunId = `${idPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const queueItem: LnoriQueueItem = {
          id: queueRunId,
          targetUrl,
          seriesId: parsedTarget?.id,
          createdAt: new Date().toISOString(),
          source: isElscione ? "elscione" : "lnori",
        };
        queueItem.durableJobId = persistQueuedNovelJob(queueItem) ?? undefined;
        lnoriQueue.push(queueItem);
        const queuePosition = lnoriQueue.length;

        return jsonResponse(
          {
            success: true,
            queued: true,
            queuePosition,
            queueLength: lnoriQueue.length,
            runId: queueRunId,
            message: "Ingestion queued! Downloading in background...",
          },
          200,
          corsOrigin,
        );
      }

      // Idle: reserve slot synchronously to prevent concurrent post-validation TOCTOU races
      const idPrefix = isElscione ? "elscione" : "lnori";
      const sourceName = isElscione ? "Elscione" : "Lnori";
      const runId = `${idPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const nowIso = new Date().toISOString();
      // Claim the lane synchronously to keep the post-validation TOCTOU window closed; the task
      // itself republishes this same run state through publishRunState().
      lnoriActiveRunId = runId;
      activeLnoriState = {
        runId,
        active: true,
        targetUrl,
        phase: "manifest",
        status: `Initializing ${sourceName} background ingestion...`,
        index: 0,
        total: 0,
        volumeTitle: null,
        data: null,
        completedData: null,
        error: null,
        startedAt: nowIso,
        updatedAt: nowIso,
      };

      if (isStream) {
        const contentType =
          isNDJSON && !isSSE
            ? "application/x-ndjson; charset=utf-8"
            : "text/event-stream; charset=utf-8";

        const streamHeaders: Record<string, string> = {
          "Content-Type": contentType,
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        };
        if (corsOrigin) {
          streamHeaders["Access-Control-Allow-Origin"] = corsOrigin;
          streamHeaders["Access-Control-Allow-Credentials"] = "true";
          streamHeaders["Vary"] = "Origin";
        }

        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
        const cleanupKeepalive = () => {
          if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
        };

        let removeListener = () => {};

        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            const isSSEFormat = contentType.startsWith("text/event-stream");

            const sendEvent = (event: LnoriProgressEvent & { runId?: string }) => {
              try {
                const outboundEvent: LnoriProgressEvent & { runId?: string } = {
                  ...event,
                  runId: event.runId || runId,
                  status:
                    event.phase === "error" && event.status
                      ? sanitizeErrorMessage(event.status)
                      : event.status,
                  volumeTitle: event.volumeTitle,
                };
                if (outboundEvent.data) {
                  outboundEvent.data = { ...outboundEvent.data };
                  if (typeof outboundEvent.data.error === "string") {
                    outboundEvent.data.error = sanitizeErrorMessage(
                      outboundEvent.data.error,
                    );
                  }
                }
                const json = JSON.stringify(outboundEvent);
                const chunk = isSSEFormat ? `data: ${json}\n\n` : `${json}\n`;
                controller.enqueue(encoder.encode(chunk));
              } catch (enqueueErr) {
                // Client disconnected or controller closed:
                // IMPORTANT: Do NOT abort background ingestion! Web downloads continue in background.
                console.debug(
                  "[Lnori] Stream controller enqueue failed (client disconnected, background task continues):",
                  enqueueErr,
                );
                removeListener();
                cleanupKeepalive();
              }
            };

            const listener = (event: LnoriProgressEvent & { runId?: string }) => {
              sendEvent(event);
              if (event.phase === "complete" || event.phase === "error") {
                removeListener();
                cleanupKeepalive();
                try {
                  controller.close();
                } catch (closeErr) {
                  console.debug("[Lnori] Stream controller close failed in listener:", closeErr);
                }
              }
            };

            removeListener = () => {
              const idx = activeLnoriListeners.indexOf(listener);
              if (idx !== -1) {
                activeLnoriListeners.splice(idx, 1);
              }
            };

            activeLnoriListeners.push(listener);

            if (isSSEFormat) {
              try {
                controller.enqueue(encoder.encode(": keepalive\n\n"));
              } catch (keepaliveInitErr) {
                console.debug("[Lnori] Initial keepalive enqueue failed:", keepaliveInitErr);
                removeListener();
                cleanupKeepalive();
              }

              keepaliveTimer = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                } catch {
                  removeListener();
                  cleanupKeepalive();
                }
              }, 15000);
            }

            // Start the background ingestion task now that the listener is attached
            executeLnoriIngestTask(runId, targetUrl);
          },
          cancel() {
            // Stream cancelled by client: clean up listener and keepalive, but DO NOT abort background task
            removeListener();
            cleanupKeepalive();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: streamHeaders,
        });
      }

      // Non-streaming request: await the background promise so synchronous non-streaming callers receive full result
      if (
        (body as any).background === true ||
        (body as any).async === true
      ) {
        // Asynchronous non-blocking dispatch for 1-click Discover ingestion
        executeLnoriIngestTask(runId, targetUrl);
        return jsonResponse(
          {
            success: true,
            queued: true,
            message: "Ingestion queued! Downloading in background...",
            runId,
            targetUrl,
            source: isElscione ? "elscione" : "lnori",
          },
          200,
          corsOrigin,
        );
      }

      const result = await executeLnoriIngestTask(runId, targetUrl);
      if (!result || !result.success) {
        return jsonResponse(
          {
            success: false,
            error:
              sanitizeErrorMessage(result?.error) ||
              activeLnoriState.error ||
              `Failed to ingest light novel from ${sourceName}`,
            ...(result?.errorDetails || activeLnoriState.data?.errorDetails
              ? { errorDetails: result?.errorDetails || activeLnoriState.data?.errorDetails }
              : {}),
            ...(result?.failedVolumes || activeLnoriState.data?.failedVolumes
              ? { failedVolumes: result?.failedVolumes || activeLnoriState.data?.failedVolumes }
              : {}),
          },
          500,
          corsOrigin,
        );
      }

      return jsonResponse(
        {
          success: true,
          seriesTitle: result.seriesTitle,
          author: result.author,
          importedCount: result.importedCount,
          skippedCount: result.skippedCount,
          totalCount: result.totalCount,
          tags: result.tags,
          calibreBookIds: result.calibreBookIds,
          ...(result.skippedErrors ? { skippedErrors: result.skippedErrors } : {}),
          ...(result.errorDetails ? { errorDetails: result.errorDetails } : {}),
          ...(result.failedVolumes ? { failedVolumes: result.failedVolumes } : {}),
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        {
          success: false,
          error:
            sanitizeErrorMessage(err) ||
            "Failed to ingest light novel",
        },
        500,
        corsOrigin,
      );
    }
  }

  // API: Light Novel Live Progress (Lnori & Elscione)
  if (
    (url.pathname === "/api/lnori/progress" ||
      url.pathname === "/api/elscione/progress" ||
      url.pathname === "/api/novel/progress") &&
    req.method === "GET"
  ) {
    try {
      const state = getActiveLnoriState();
      const targetRunId = url.searchParams.get("runId");
      let currentQueuePosition: number | null = null;
      let reportedState = state;

      if (targetRunId) {
        if (state.runId === targetRunId) {
          reportedState = state;
        } else if (completedLnoriJobs.has(targetRunId)) {
          // If live active state has already moved on, report the recorded terminal state
          reportedState = completedLnoriJobs.get(targetRunId)!;
        } else {
          const qIdx = (state.queuedItems || []).findIndex(
            (item) => item.id === targetRunId,
          );
          if (qIdx !== -1) {
            currentQueuePosition = qIdx + 1;
          }
        }
      }

      return jsonResponse(
        {
          success: true,
          active: reportedState.runId === state.runId ? state.active : false,
          state: reportedState,
          queueLength: state.queueLength || 0,
          queuedItems: state.queuedItems || [],
          currentQueuePosition,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        {
          success: false,
          active: false,
          state: null,
          queueLength: 0,
          queuedItems: [],
          currentQueuePosition: null,
          error: sanitizeErrorMessage(err),
        },
        500,
        corsOrigin,
      );
    }
  }

  // API: Light Novel Cancel Ingestion (Lnori & Elscione)
  if (
    (url.pathname === "/api/lnori/cancel" ||
      url.pathname === "/api/elscione/cancel" ||
      url.pathname === "/api/novel/cancel") &&
    req.method === "POST"
  ) {
    try {
      let runIdToCancel: string | undefined;
      try {
        const body = (await req.json()) as any;
        if (body && typeof body.runId === "string" && body.runId.trim()) {
          runIdToCancel = body.runId.trim();
        }
      } catch {
        // Request may have no body or non-JSON body, which is fine (defaults to active)
      }

      const isElscioneCancel = url.pathname === "/api/elscione/cancel";
      const isNovelCancel = url.pathname === "/api/novel/cancel";
      const sourceBrand = isElscioneCancel
        ? "Elscione"
        : isNovelCancel
          ? "light novel"
          : "Lnori";

      const cancelled = cancelActiveLnoriIngest(runIdToCancel);
      return jsonResponse(
        {
          success: true,
          cancelled,
          message: cancelled
            ? (runIdToCancel
                ? `${sourceBrand} ingestion ${runIdToCancel} cancelled`
                : `${sourceBrand} ingestion cancellation requested`)
            : (runIdToCancel
                ? `No active or queued ${sourceBrand} ingestion found matching ${runIdToCancel}`
                : `No active ${sourceBrand} ingestion to cancel`),
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Upload Book (Strict Resource Limits, SSRF/Zip-Bomb Guards & Canonical EPUB Validation)
  if (url.pathname === "/api/upload" && req.method === "POST") {
    try {
      const contentLengthStr = req.headers.get("content-length");
      if (contentLengthStr) {
        const contentLength = parseInt(contentLengthStr, 10);
        if (contentLength > MAX_UPLOAD_SIZE) {
          return jsonResponse(
            {
              success: false,
              error: `Upload payload (${Math.round(contentLength / 1024 / 1024)}MB) exceeds safety limit (${MAX_UPLOAD_SIZE / 1024 / 1024}MB)`,
            },
            413,
            corsOrigin,
          );
        }
      }

      const formData = await req.formData();
      const file = formData.get("file") as File;
      if (!file || typeof file === "string") {
        return jsonResponse(
          { success: false, error: "No file provided" },
          400,
          corsOrigin,
        );
      }

      const fileName = file.name;
      const ext = path.extname(fileName).toLowerCase();

      // Check format eligibility
      const isArchive = isArchiveFile(fileName);
      const isEpub = isCanonicalEpub(fileName);

      if (!isArchive && !isEpub) {
        return jsonResponse(
          {
            success: false,
            error: `Rejected non-canonical format "${ext}". Only EPUB format is accepted for the canonical collection.`,
          },
          400,
          corsOrigin,
        );
      }

      const arrayBuffer = await file.arrayBuffer();

      // Check Junk Ingest Gate on single file uploads before writing into Books_Drop
      if (!isArchive) {
        const preliminaryCheck = sanitizeMetadata("", "", [], fileName);
        const preJunk = await evaluateJunkGate(
          preliminaryCheck.title,
          fileName,
          preliminaryCheck.author,
        );
        if (preJunk.quarantined) {
          const tempPreFile = path.join(os.tmpdir(), `pre_q_upload_${Date.now()}_${path.basename(fileName)}`);
          fs.writeFileSync(tempPreFile, Buffer.from(arrayBuffer));
          moveToQuarantine(tempPreFile, path.basename(fileName));
          return jsonResponse(
            {
              success: false,
              rejected: true,
              format: ext.replace(/^\./, "").toUpperCase() || "UNKNOWN",
              error: `Quarantined by junk ingest gate: ${preJunk.reason || "Invalid artifact"}`,
            },
            400,
            corsOrigin,
          );
        }
      }

      const safeBase = path.basename(fileName, ext);
      const tempName = `${safeBase}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${ext}`;
      const destPath = path.join(getDropDir(), tempName);
      fs.writeFileSync(destPath, Buffer.from(arrayBuffer));

      if (isArchive) {
        console.log(
          `[Upload] Archive received: ${fileName}. Inspecting and unpacking...`,
        );
        const unp = unpackArchive(destPath);
        try {
          fs.unlinkSync(destPath);
        } catch {}

        if (!unp.success) {
          return jsonResponse(
            {
              success: false,
              error: unp.error || "Archive extraction failed",
              quarantined: unp.quarantined || [],
            },
            400,
            corsOrigin,
          );
        }

        console.log(
          `[Upload] Archive ${fileName} yielded ${unp.books.length} canonical EPUB(s). Processing...`,
        );
        const results: any[] = [];
        for (const book of unp.books) {
          const r = await ingestBookFile(book.tempPath, book.originalName);
          results.push({ name: book.originalName, ...r });
        }
        unp.cleanup();

        const importedCount = results.filter(
          (r: any) => r.success && !r.duplicate,
        ).length;
        const duplicateCount = results.filter(
          (r: any) => r.success && r.duplicate,
        ).length;
        const failedCount = results.filter((r: any) => !r.success).length;
        const archiveSuccess = importedCount > 0 || (results.length > 0 && failedCount === 0 && duplicateCount === results.length);

        const uploadResponsePayload = {
          success: archiveSuccess,
          isArchive: true,
          archiveName: fileName,
          total: unp.books.length,
          imported: importedCount,
          duplicates: duplicateCount,
          failed: failedCount,
          quarantined: unp.quarantined || [],
          quarantinedCount: (unp.quarantined || []).length,
          results,
          error: !archiveSuccess
            ? (results.length === 0
                ? "Archive contained no valid EPUBs"
                : duplicateCount > 0
                  ? "All books in archive failed or were skipped"
                  : "All books in archive failed to import")
            : undefined,
        };
        return jsonResponse(
          recursivelySanitize(uploadResponsePayload),
          archiveSuccess ? 200 : 400,
          corsOrigin,
        );
      }

      // Single file ingestion: strictly enforce .epub format
      if (!isEpub) {
        try {
          fs.unlinkSync(destPath);
        } catch {}
        return jsonResponse(
          {
            success: false,
            rejected: true,
            format: ext.replace(/^\./, "").toUpperCase() || "UNKNOWN",
            error: `Rejected format "${ext}". home-reading-stack is an EPUB-only collection; only .epub files (or archives containing .epub files) are accepted.`,
          },
          400,
          corsOrigin,
        );
      }

      const result = await ingestBookFile(destPath, fileName);
      try {
        fs.unlinkSync(destPath);
      } catch {}

      return jsonResponse(result, result.success ? 200 : 500, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Delete Book
  const deleteBookMatch = url.pathname.match(/^\/api\/books\/([^/]+)$/);
  if (deleteBookMatch && req.method === "DELETE") {
    const bookId = validateIntegerId(deleteBookMatch[1]);
    if (!bookId) {
      return jsonResponse(
        { success: false, error: "Invalid book ID" },
        400,
        corsOrigin,
      );
    }

    const books = getCalibreBooks();
    const book = books.find((b: any) => b.id === bookId);
    const bookTitle = book?.title;

    const delRes = runCalibredb([
      "remove",
      String(bookId),
      "--with-library",
      SERVER_URL,
    ]);

    getCalibreBooks(true);
    if (delRes.status === 0) {
      deleteHighlightsForBook(getCacheDb(), bookId, bookTitle);
      purgeCoverCache(bookId);
      return jsonResponse(
        { success: true, message: `Removed book ${bookId}` },
        200,
        corsOrigin,
      );
    } else {
      return jsonResponse(
        {
          success: false,
          error: sanitizeErrorMessage(delRes.stderr || "Delete failed"),
        },
        500,
        corsOrigin,
      );
    }
  }

  // API: Bulk Delete Books
  if (url.pathname === "/api/books/bulk-delete" && req.method === "POST") {
    try {
      const parsedBody = await parseJsonBody<{ bookIds?: (string | number)[] }>(req);
      if (parsedBody.error || !parsedBody.data) {
        return jsonResponse(
          { success: false, error: parsedBody.error || "Missing or invalid body" },
          400,
          corsOrigin,
        );
      }
      const body = parsedBody.data;
      if (
        !body.bookIds ||
        !Array.isArray(body.bookIds) ||
        !body.bookIds.length
      ) {
        return jsonResponse(
          { success: false, error: "No book IDs provided" },
          400,
          corsOrigin,
        );
      }

      const validIds: number[] = [];
      for (const raw of body.bookIds) {
        const id = validateIntegerId(raw);
        if (!id) {
          return jsonResponse(
            { success: false, error: `Invalid book ID: ${raw}` },
            400,
            corsOrigin,
          );
        }
        validIds.push(id);
      }

      const books = getCalibreBooks();
      const titleMap = new Map<number, string>();
      for (const b of books) {
        if (b.id) titleMap.set(b.id, b.title);
      }

      const idsStr = validIds.map(String).join(",");
      const delRes = runCalibredb([
        "remove",
        idsStr,
        "--with-library",
        SERVER_URL,
      ]);

      getCalibreBooks(true);
      if (delRes.status === 0) {
        for (const id of validIds) {
          deleteHighlightsForBook(getCacheDb(), id, titleMap.get(id));
          purgeCoverCache(id);
        }
        return jsonResponse(
          { success: true, message: `Removed ${validIds.length} books` },
          200,
          corsOrigin,
        );
      } else {
        return jsonResponse(
          {
            success: false,
            error: sanitizeErrorMessage(delRes.stderr || "Bulk delete failed"),
          },
          500,
          corsOrigin,
        );
      }
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Multi-Source Metadata Lookup
  if (url.pathname === "/api/metadata/lookup" && req.method === "POST") {
    try {
      const parsedBody = await parseJsonBody<{ query?: string }>(req);
      if (parsedBody.error) {
        return jsonResponse(
          { success: false, results: [], error: parsedBody.error },
          400,
          corsOrigin,
        );
      }
      const query = parsedBody.data?.query;
      if (!query) return jsonResponse({ results: [] }, 200, corsOrigin);

      const isManga = req.url.includes("manga=true");
      const isLn =
        req.url.includes("ln=true") || req.url.includes("lightnovel=true");
      const results = await searchUniversalMetadata(query, {
        isManga: isManga ? true : undefined,
        isLightNovel: isLn ? true : undefined,
      });
      return jsonResponse({ results }, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { results: [], error: sanitizeErrorMessage(err) },
        200,
        corsOrigin,
      );
    }
  }

  // API: Update Metadata & Cover
  const bookMetadataMatch = url.pathname.match(
    /^\/api\/books\/([^/]+)\/metadata$/,
  );
  if (bookMetadataMatch && req.method === "POST") {
    try {
      const bookId = validateIntegerId(bookMetadataMatch[1]);
      if (!bookId) {
        return jsonResponse(
          { success: false, error: "Invalid book ID" },
          400,
          corsOrigin,
        );
      }

      const parsedBody = await parseJsonBody<{
        title?: string;
        authors?: string;
        tags?: string;
        series?: string;
        seriesIndex?: string | number;
        comments?: string;
        rating?: number;
        coverUrl?: string;
      }>(req);
      if (parsedBody.error || !parsedBody.data) {
        return jsonResponse(
          { success: false, error: parsedBody.error || "Missing or invalid body" },
          400,
          corsOrigin,
        );
      }
      const body = parsedBody.data;

      const cleanTitle = cleanString(body.title || "");
      const cleanAuth = cleanString(body.authors || "");
      const cleanTags = (body.tags || "")
        .split(",")
        .map(cleanString)
        .filter((t) => t && !/http|t\.me|thebookr/i.test(t))
        .join(",");

      const args = [
        "set_metadata",
        String(bookId),
        "--with-library",
        SERVER_URL,
      ];
      if (cleanTitle) args.push("--field", `title:${cleanTitle}`);
      if (cleanAuth) args.push("--field", `authors:${cleanAuth}`);
      if (cleanTags !== undefined) args.push("--field", `tags:${cleanTags}`);
      if (body.series !== undefined)
        args.push("--field", `series:${cleanString(body.series)}`);
      if (body.seriesIndex !== undefined)
        args.push("--field", `series_index:${body.seriesIndex}`);
      if (body.comments !== undefined)
        args.push("--field", `comments:${body.comments}`);
      if (body.rating !== undefined)
        args.push("--field", `rating:${body.rating}`);

      let tempCover = "";
      if (body.coverUrl) {
        const coverUrl = body.coverUrl;
        if (!isAllowedCoverUrl(coverUrl)) {
          return jsonResponse(
            {
              success: false,
              error: "Cover domain not permitted",
            },
            400,
            corsOrigin,
          );
        }
        const ssrfCheck = await validateUrlForSSRF(coverUrl, {
          allowProxyBypass: true,
        });
        if (!ssrfCheck.safe) {
          return jsonResponse(
            {
              success: false,
              error:
                ssrfCheck.error || "Unsafe cover URL rejected by SSRF guard",
            },
            400,
            corsOrigin,
          );
        }

        try {
          const cRes = await safeFetchWithSsrf(coverUrl, {
            signal: AbortSignal.timeout(15000),
          });
          if (cRes.ok) {
            const cType = cRes.headers.get("content-type") || "";
            if (!cType || cType.includes("image") || cType.includes("octet-stream")) {
              const cBuf = Buffer.from(await cRes.arrayBuffer());
              if (cBuf.length >= 512 && cBuf.length <= 25 * 1024 * 1024) {
                tempCover = path.join(os.tmpdir(), `cover_${bookId}_${Date.now()}.jpg`);
                fs.writeFileSync(tempCover, cBuf);
                args.push("--field", `cover:${tempCover}`);
              }
            }
          }
        } catch (e) {
          console.error("Cover download error:", e);
        }
      }

      const setRes = runCalibredb(args);
      if (tempCover && fs.existsSync(tempCover)) {
        try {
          fs.unlinkSync(tempCover);
        } catch (_cleanErr) {
          void _cleanErr;
        }
      }

      if (body.coverUrl) {
        purgeCoverCache(bookId);
      }

      getCalibreBooks(true);
      if (setRes.status === 0) {
        return jsonResponse(
          { success: true, message: "Metadata sanitized & updated" },
          200,
          corsOrigin,
        );
      } else {
        return jsonResponse(
          {
            success: false,
            error: sanitizeErrorMessage(setRes.stderr || "Update failed"),
          },
          500,
          corsOrigin,
        );
      }
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Kindle USB Status & Live Progress
  if (url.pathname === "/api/kindle/status" && req.method === "GET") {
    try {
      const scopeParam = url.searchParams.get("scope");
      const scope: "unread" | "all" = scopeParam === "all" ? "all" : "unread";
      const status = getKindleStatus(undefined, scope);
      return jsonResponse(status, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { detected: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Kindle Sync Preview
  if (url.pathname === "/api/kindle/preview" && req.method === "GET") {
    try {
      const scopeParam = url.searchParams.get("scope");
      const scope = scopeParam === "all" ? "all" : "unread";
      const forceAll = url.searchParams.get("forceAll") === "true";
      const preview = previewKindleSync(undefined, { scope, forceAll });
      return jsonResponse(preview, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { detected: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Kindle Live Progress
  if (url.pathname === "/api/kindle/progress" && req.method === "GET") {
    try {
      const progress = getKindleProgress();
      const status = getKindleStatus();
      return jsonResponse({ progress, status }, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { progress: null, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Kindle Bulk Sync
  if (url.pathname === "/api/kindle/sync" && req.method === "POST") {
    try {
      // 1. Synchronous Atomic Admit Gate
      if (!tryAcquireKindleSyncLock()) {
        return jsonResponse(
          {
            success: true,
            alreadyRunning: true,
            message: "Sync already in progress",
            results: { inProgress: true },
          },
          200,
          corsOrigin,
        );
      }

      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        // Fall back to empty options if JSON body was omitted
      }
      let scope: "unread" | "all" = "unread";
      if (body?.scope === "all" || body?.forceAll) {
        scope = "all";
      }

      const forceAll = Boolean(body?.forceAll);
      const subfolderByAuthor = body?.subfolderByAuthor !== false;

      // 2. Upfront pre-flight check via previewKindleSync
      const preview = previewKindleSync(undefined, { scope, forceAll });
      if (!preview.detected) {
        releaseKindleSyncLock("error", "No Kindle device detected under /Volumes");
        return jsonResponse(
          {
            success: false,
            error: "No Kindle device detected under /Volumes",
            results: {
              success: false,
              mountPath: null,
              totalBooks: 0,
              alreadySynced: 0,
              transferred: 0,
              failed: 0,
              skipped: 0,
              bytesTransferred: 0,
              highlightsPulled: 0,
              errors: [{ bookId: 0, title: "None", error: "No Kindle device detected under /Volumes" }],
            },
          },
          500,
          corsOrigin,
        );
      }

      if (!preview.sufficientSpace && preview.pendingCount > 0) {
        const reqMb = (preview.requiredBytes / (1024 * 1024)).toFixed(1);
        const freeMb = (preview.freeBytes / (1024 * 1024)).toFixed(1);
        const errMsg = `Insufficient Kindle storage: requires ${reqMb} MB (including 50MB reserve), but only ${freeMb} MB available`;
        releaseKindleSyncLock("error", errMsg);
        return jsonResponse(
          {
            success: false,
            error: errMsg,
            results: {
              success: false,
              mountPath: preview.mountPath,
              totalBooks: preview.totalCandidates,
              alreadySynced: preview.alreadySyncedCount,
              transferred: 0,
              failed: preview.pendingCount,
              skipped: 0,
              bytesTransferred: 0,
              highlightsPulled: 0,
              errors: [{ bookId: 0, title: "Storage", error: errMsg }],
            },
          },
          507,
          corsOrigin,
        );
      }

      // Check if user requested cancellation during pre-flight
      if (isKindleSyncCancelled()) {
        releaseKindleSyncLock("cancelled");
        const cancelledResult = {
          success: false,
          cancelled: true,
          mountPath: preview.mountPath,
          booksDir: null,
          totalBooks: preview.totalCandidates,
          alreadySynced: preview.alreadySyncedCount,
          transferred: 0,
          failed: 0,
          skipped: 0,
          bytesTransferred: 0,
          highlightsPulled: 0,
          errors: [],
        };
        return jsonResponse(
          {
            success: true,
            cancelled: true,
            started: false,
            message: "Sync cancelled by user",
            results: cancelledResult,
          },
          200,
          corsOrigin,
        );
      }

      // Ensure activeKindleProgress is populated with live scanning progress before returning 202
      setActiveKindleProgress({
        phase: "scanning",
        currentIndex: 0,
        totalCandidates: preview.totalCandidates,
        transferredCount: 0,
        alreadySyncedCount: preview.alreadySyncedCount,
        failedCount: 0,
        skippedCount: 0,
        bytesTransferred: 0,
        percent: 5,
        highlightsPulledCount: 0,
        booksDir: preview.mountPath ? resolveKindleBooksDir(preview.mountPath, false) : undefined,
      });

      // 3. Kick off background transfer with lock already held
      syncAllBooksToKindle({
        forceAll,
        subfolderByAuthor,
        scope,
        lockAlreadyAcquired: true,
      }).catch((syncErr) => {
        console.error("[Kindle] Background sync exception:", syncErr);
        if (isKindleLocked()) {
          releaseKindleSyncLock(
            "error",
            syncErr instanceof Error ? syncErr.message : String(syncErr),
          );
        }
      });

      return jsonResponse(
        {
          success: true,
          started: true,
          message: "Kindle sync started in background",
          results: {
            inProgress: true,
            started: true,
            totalBooks: preview.totalCandidates,
            alreadySynced: preview.alreadySyncedCount,
          },
        },
        202,
        corsOrigin,
      );
    } catch (err: any) {
      releaseKindleSyncLock();
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Kindle Cancel Sync
  if (url.pathname === "/api/kindle/cancel" && req.method === "POST") {
    try {
      const cancelled = cancelKindleSync();
      return jsonResponse(
        {
          success: true,
          cancelled,
          message: "Sync cancellation requested",
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Kindle Eject Device
  if (url.pathname === "/api/kindle/eject" && req.method === "POST") {
    try {
      const ejectRes = ejectKindleVolume();
      return jsonResponse(
        ejectRes,
        ejectRes.success ? 200 : 500,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, message: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Kindle Clean Device Duplicates
  if (url.pathname === "/api/kindle/clean-device-duplicates" && req.method === "POST") {
    try {
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        // Fall back to empty options if JSON body was omitted
      }

      const volumesDir = process.env.LIGHTHOUSE_VOLUMES_DIR || "/Volumes";
      const detectFn = serverDependencies.detectKindleVolume || detectKindleVolume;
      const mountPath = detectFn(volumesDir);
      if (!mountPath) {
        return jsonResponse(
          { success: false, error: "No Kindle device detected under /Volumes" },
          404,
          corsOrigin,
        );
      }

      if (!tryAcquireKindleSyncLock()) {
        return jsonResponse(
          { success: false, error: "Cannot clean duplicates while sync is active" },
          409,
          corsOrigin,
        );
      }

      try {
        const useJev = body.useJev === true;
        const cleanFn =
          serverDependencies.cleanKindleDeviceDuplicatesAsync ||
          serverDependencies.cleanKindleDeviceDuplicates ||
          cleanKindleDeviceDuplicatesAsync;
        const res = await cleanFn(mountPath, { useJev });
        return jsonResponse(
          {
            success: true,
            cleanedCount: res.cleanedCount,
            bytesFreed: res.bytesFreed,
            message: `Cleaned ${res.cleanedCount} duplicate file(s) (${(res.bytesFreed / (1024 * 1024)).toFixed(1)} MB freed)`,
          },
          200,
          corsOrigin,
        );
      } finally {
        releaseKindleSyncLock();
      }
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Single Book Send to Kindle
  const bookSendKindleMatch = url.pathname.match(
    /^\/api\/books\/([^/]+)\/send-kindle$/,
  );
  if (bookSendKindleMatch && req.method === "POST") {
    try {
      const bookId = validateIntegerId(bookSendKindleMatch[1]);
      if (!bookId) {
        return jsonResponse(
          { success: false, error: "Invalid book ID" },
          400,
          corsOrigin,
        );
      }
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        // Fall back to empty options if JSON body was omitted
      }
      const res = await syncSingleBookToKindle(bookId, {
        forceAll: Boolean(body?.forceAll),
        subfolderByAuthor: body?.subfolderByAuthor !== false,
      });
      return jsonResponse(
        res,
        res.success ? 200 : 400,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: External SSD Backup Status
  if (url.pathname === "/api/backup/ssd/status" && req.method === "GET") {
    try {
      const status = getSsdBackupStatus();
      return jsonResponse(status, 200, corsOrigin);
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: External SSD Backup Configuration & LaunchAgent Update
  if (url.pathname === "/api/backup/ssd/config" && req.method === "POST") {
    try {
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return jsonResponse(
          { success: false, error: "Malformed JSON payload" },
          400,
          corsOrigin,
        );
      }

      const patch: Record<string, unknown> = {};
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
      if (typeof body.scheduleTime === "string") {
        try {
          validateScheduleTime(body.scheduleTime);
          patch.scheduleTime = body.scheduleTime.trim();
        } catch (err: any) {
          return jsonResponse(
            { success: false, error: err?.message || "Invalid scheduleTime" },
            400,
            corsOrigin,
          );
        }
      }
      if (typeof body.targetMount === "string" && body.targetMount.trim().length > 0) {
        const valRes = validateTargetDirectory(body.targetMount);
        if (!valRes.valid) {
          return jsonResponse(
            { success: false, error: valRes.error },
            400,
            corsOrigin,
          );
        }
        patch.targetMount = valRes.resolvedPath;
      }

      const updatedConfig = saveSsdBackupConfig(patch);
      const launchAgentRes = updateLaunchAgentSchedule({
        scheduleTime: updatedConfig.scheduleTime,
        enabled: updatedConfig.enabled,
      });

      return jsonResponse(
        {
          success: true,
          config: updatedConfig,
          launchAgent: launchAgentRes,
        },
        200,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // API: Trigger External SSD Whole-Library Backup Immediately
  if (url.pathname === "/api/backup/ssd/run" && req.method === "POST") {
    try {
      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        // Body is optional
      }

      let target: string | undefined = undefined;
      if (typeof body.target === "string" && body.target.trim().length > 0) {
        const valRes = validateTargetDirectory(body.target);
        if (!valRes.valid) {
          return jsonResponse(
            { success: false, error: valRes.error },
            400,
            corsOrigin,
          );
        }
        target = valRes.resolvedPath;
      }
      const dryRun = Boolean(body.dryRun);

      const result = await performSsdBackup({
        target,
        dryRun,
      });

      return jsonResponse(
        result,
        result.success ? 200 : result.skipped ? 200 : 500,
        corsOrigin,
      );
    } catch (err: any) {
      return jsonResponse(
        { success: false, error: sanitizeErrorMessage(err) },
        500,
        corsOrigin,
      );
    }
  }

  // 404 handler for unmatched API routes
  if (url.pathname.startsWith("/api/")) {
    return jsonResponse(
      { success: false, error: "API endpoint not found" },
      404,
      corsOrigin,
    );
  }

  // Serve SPA HTML
  try {
    if (fs.existsSync(HTML_PATH)) {
      const stat = fs.statSync(HTML_PATH);
      const mtime = Math.floor(stat.mtimeMs);
      const size = stat.size;
      let etag = _cachedHtmlEtag;
      if (!_cachedHtml || _cachedHtmlMtime !== mtime || _cachedHtmlSize !== size) {
        _cachedHtml = fs.readFileSync(HTML_PATH, "utf8");
        _cachedHtmlMtime = mtime;
        _cachedHtmlSize = size;
        _cachedHtmlEtag = `"${mtime.toString(16)}-${size.toString(16)}"`;
        etag = _cachedHtmlEtag;
      }

      const ifNoneMatch = req.headers.get("if-none-match");
      const htmlHeaders: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=60, must-revalidate",
        ETag: etag,
        "X-Content-Type-Options": "nosniff",
        Vary: "Accept-Encoding",
      };
      if (corsOrigin && isAllowedOrigin(corsOrigin)) {
        htmlHeaders["Access-Control-Allow-Origin"] = corsOrigin;
        htmlHeaders["Access-Control-Allow-Credentials"] = "true";
        htmlHeaders["Vary"] = "Origin, Accept-Encoding";
      }

      if (
        ifNoneMatch &&
        (ifNoneMatch === etag ||
          ifNoneMatch.includes(etag) ||
          ifNoneMatch.replace(/^W\//, "") === etag ||
          ifNoneMatch === etag.replace(/"/g, ""))
      ) {
        return new Response(null, {
          status: 304,
          headers: htmlHeaders,
        });
      }

      if (req.method.toUpperCase() === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: htmlHeaders,
        });
      }

      return new Response(_cachedHtml, {
        status: 200,
        headers: htmlHeaders,
      });
    }
  } catch (_e) {
    void _e;
  }

  return new Response("Reading HQ Web App", {
    headers: { "Content-Type": "text/plain" },
  });
}

/**
 * Primary HTTP Request Handler with Hardened WAN Security, CORS, CSRF,
 * Transparent Gzip/Deflate Compression, and Durable Job Queue Lifecycle.
 */
export async function handleRequest(
  req: Request,
  server?: any,
): Promise<Response> {
  try {
    const res = await handleRequestCore(req, server);
    return compressResponseIfNeeded(res, req);
  } catch (err: any) {
    console.error("[Server] Unhandled request error:", err);
    let origin = "";
    try {
      origin = req?.headers?.get("origin") || "";
    } catch {
      // ignore header access errors
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    };
    if (origin && isAllowedOrigin(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Access-Control-Allow-Credentials"] = "true";
      headers["Vary"] = "Origin";
    }
    return new Response(
      JSON.stringify({
        success: false,
        error: sanitizeErrorMessage(err) || "Internal server error",
      }),
      { status: 500, headers },
    );
  }
}

// Start Server & Background Job Queue Worker when run directly
if ((import.meta as any).main) {
  const listenPort = parseInt(
    process.env.UPLOADER_PORT || process.env.PORT || "8086",
    10,
  );
  // Probe the Calibre library BEFORE binding anything. The library can live on
  // a removable volume (this deployment symlinks `~/Calibre Libraries/Agent
  // Library` onto an external disk). Under launchd there is no TCC
  // removable-volume entitlement, so the read comes back `Operation not
  // permitted`; and when such a volume stops answering, `open`/`readdir` never
  // return at all, so bun blocks inside the syscall. Either way this process
  // used to bind the port, log "listening" and serve nothing - a live PID that
  // looked exactly like a lost startup race. The probe runs out of process with
  // a hard deadline, so a blocked filesystem call cannot take this process with
  // it. See INC-11 in INCIDENTS.md.
  const libraryGate = await evaluateLibraryStartupGate({
    libraryDir: getCalibreLibraryDir(),
    dbPath: getCalibreDbPath(),
  });
  const gateMessage = formatStartupGateMessage(libraryGate);
  if (gateMessage) console.error(gateMessage);
  if (libraryGate.exitCode !== 0) process.exit(libraryGate.exitCode);

  // Open and prepare cache.db BEFORE binding the socket. A process that is not
  // ready must never hold the port: it used to bind first and then serve
  // nothing (or die in a KeepAlive respawn loop) when another process held the
  // database. Failing here exits non-zero with the real error instead.
  try {
    getCacheDb();
    jobQueue.startWorker(1000);
    // Rebuild any ingest that was queued when the process last stopped, so a restart does not
    // silently drop volumes the user already asked for.
    recoverPersistedNovelQueue();
  } catch (err) {
    console.error(
      "[Server] Fatal: could not open cache.db; refusing to bind port " +
        `${listenPort}.`,
    );
    console.error(err);
    process.exit(1);
  }
  try {
    (globalThis as any).Bun.serve({
      port: listenPort,
      hostname: "0.0.0.0",
      fetch: handleRequest,
    });
  } catch (err) {
    console.error(`[Server] Fatal: could not bind port ${listenPort}.`);
    console.error(err);
    process.exit(1);
  }
  if (alertConfig(process.env)) {
    const check = async () => {
      try { await getLatestTracker().tick(); }
      catch { console.warn("[Latest] Owned series check unavailable"); }
    };
    setInterval(check, 30 * 60_000);
    void check();
  }
  console.log(
    `[Server] Reading HQ Web Uploader listening on http://0.0.0.0:${listenPort}`,
  );
}

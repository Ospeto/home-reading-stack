import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type SourceKind = "novels" | "epub" | "discovery";

export interface SourceBook {
  key: string;
  title: string;
  author: string;
  url: string;
  cover?: string;
}

export interface SourcePage {
  items: SourceBook[];
  nextPage: number | null;
}

export interface Source {
  id: string;
  label: string;
  kind: SourceKind;
  hosts: string[];
  feed?: (query: string) => Promise<SourceBook[]>;
  feedPage?: (query: string, page: number) => Promise<SourcePage>;
  resolve?: (key: string) => Promise<string>;
  allowDownloadRedirect?: (initial: URL, target: URL) => boolean;
}

const SOURCE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const UPLOADER_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_KINDS = new Set<SourceKind>(["novels", "epub", "discovery"]);

let activeSources: Source[] = [];
let importGeneration = 0;

function normalizeSource(id: string, value: unknown): Source | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.id !== id || typeof raw.label !== "string" || !raw.label.trim()) return null;
  if (raw.label.length > 80 || !SOURCE_KINDS.has(raw.kind as SourceKind)) return null;
  if (!Array.isArray(raw.hosts) || raw.hosts.length === 0) return null;
  const hosts: string[] = [];
  for (const host of raw.hosts) {
    if (typeof host !== "string") return null;
    const normalized = host.toLowerCase();
    if (normalized !== host || !HOSTNAME.test(normalized)) return null;
    if (!hosts.includes(normalized)) hosts.push(normalized);
  }
  if (raw.feed !== undefined && typeof raw.feed !== "function") return null;
  if (raw.feedPage !== undefined && typeof raw.feedPage !== "function") return null;
  if (raw.resolve !== undefined && typeof raw.resolve !== "function") return null;
  return {
    id,
    label: raw.label.trim(),
    kind: raw.kind as SourceKind,
    hosts,
    ...(raw.feed ? { feed: raw.feed as Source["feed"] } : {}),
    ...(raw.feedPage ? { feedPage: raw.feedPage as Source["feedPage"] } : {}),
    ...(raw.resolve ? { resolve: raw.resolve as Source["resolve"] } : {}),
    ...(typeof raw.allowDownloadRedirect === "function"
      ? { allowDownloadRedirect: raw.allowDownloadRedirect as Source["allowDownloadRedirect"] } : {}),
  };
}

function enabledIds(rootDir: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(rootDir, "sources.json"), "utf8"));
    if (!parsed || !Array.isArray(parsed.enabled)) return [];
    const ids: string[] = [];
    for (const id of parsed.enabled) {
      if (typeof id === "string" && SOURCE_ID.test(id) && !ids.includes(id)) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

async function loadSources(rootDir: string): Promise<Source[]> {
  const sources: Source[] = [];
  for (const id of enabledIds(rootDir)) {
    try {
      const file = path.join(rootDir, "sources", `${id}.ts`);
      const url = `${pathToFileURL(file).href}?v=${++importGeneration}`;
      const loaded = await import(url);
      const source = normalizeSource(id, loaded?.default);
      if (source) sources.push(source);
    } catch {
      // A missing or malformed adapter is unavailable; the rest stay usable.
    }
  }
  return sources;
}

export async function reloadSourceRegistry(rootDir = UPLOADER_DIR): Promise<Source[]> {
  activeSources = await loadSources(rootDir);
  return listSources();
}

export function listSources(): Source[] {
  return activeSources.slice();
}

export function getSource(id: string): Source | undefined {
  return typeof id === "string" ? activeSources.find((source) => source.id === id) : undefined;
}

export function sourceForUrl(url: string): Source | undefined {
  if (typeof url !== "string") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.port !== "" && parsed.port !== "443")
  ) {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  return activeSources.find((source) => source.hosts.includes(hostname));
}

export function enabledNovelSources(): string[] {
  return activeSources.filter((source) => source.kind === "novels").map((source) => source.id);
}

await reloadSourceRegistry();

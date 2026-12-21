import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeFetchWithSsrf } from "./security";
import type { Source } from "./source-registry";

export const SOURCE_QUERY_MAX_LENGTH = 100;
export const SOURCE_FEED_MAX_ITEMS = 24;
export const SOURCE_FEED_TIMEOUT_MS = 8000;
export const SOURCE_FEED_CACHE_TTL_MS = 5 * 60 * 1000;
export const SOURCE_IMPORT_MAX_BYTES = 100 * 1024 * 1024;
export const SOURCE_IMPORT_TIMEOUT_MS = 120000;
export const SOURCE_IMPORT_MAX_REDIRECTS = 3;
export const SOURCE_KEY_MAX_LENGTH = 256;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface DownloadSourceEpubOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  scratchRoot?: string;
}

export interface PreparedSourceEpub {
  filePath: string;
  fileName: string;
  cleanup: () => void;
}

export function assertTrustedSourceUrl(source: Source, raw: string, initial?: URL): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Source URL is invalid");
  }
  if (parsed.protocol !== "https:") throw new Error("Source URL must use HTTPS");
  if (parsed.username || parsed.password) throw new Error("Source URL must not carry credentials");
  if (parsed.port && parsed.port !== "443") throw new Error("Source URL must use the default HTTPS port");
  const host = parsed.hostname.toLowerCase();
  const trusted = initial && source.allowDownloadRedirect
    ? source.allowDownloadRedirect(initial, parsed)
    : source.hosts.some((allowed) => allowed.toLowerCase() === host);
  if (!trusted) {
    throw new Error("Source URL host is not trusted for this source");
  }
  return parsed.href;
}

function safeFilePart(raw: string): string {
  const part = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60);
  return part || "book";
}

export async function downloadSourceEpub(
  source: Source,
  key: string,
  options: DownloadSourceEpubOptions = {},
): Promise<PreparedSourceEpub> {
  if (!source || typeof source.resolve !== "function") {
    throw new Error("Source does not support EPUB import");
  }
  if (
    typeof key !== "string" ||
    !key.trim() ||
    key.length > SOURCE_KEY_MAX_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(key)
  ) {
    throw new Error("Invalid source book key");
  }

  const fetchImpl = options.fetchImpl ?? ((url, init) => safeFetchWithSsrf(url, init));
  const timeoutMs = Math.max(1, options.timeoutMs ?? SOURCE_IMPORT_TIMEOUT_MS);
  const maxBytes = Math.max(1, options.maxBytes ?? SOURCE_IMPORT_MAX_BYTES);
  const maxRedirects = Math.max(0, options.maxRedirects ?? SOURCE_IMPORT_MAX_REDIRECTS);
  const scratchRoot = options.scratchRoot ?? os.tmpdir();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = (async (): Promise<PreparedSourceEpub> => {
    let scratchDir: string | undefined;
    try {
      const resolved = await source.resolve(key);
      if (typeof resolved !== "string") throw new Error("Source resolver returned an invalid URL");
      const initial = new URL(assertTrustedSourceUrl(source, resolved));
      let current = initial.href;
      let redirects = 0;
      let response: Response;

      while (true) {
        response = await fetchImpl(current, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            accept: "application/epub+zip, application/octet-stream;q=0.9, */*;q=0.1",
          },
        });
        if (!REDIRECT_STATUSES.has(response.status)) break;
        const location = response.headers.get("location");
        try {
          await response.body?.cancel();
        } catch {
          // A body that cannot be cancelled does not make the redirect target more trusted.
        }
        if (!location) throw new Error("Source redirect is missing a Location header");
        if (redirects >= maxRedirects) throw new Error("Too many source redirects");
        redirects++;
        current = assertTrustedSourceUrl(source, new URL(location, current).href, initial);
      }

      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cleanup errors on an already failed response.
        }
        throw new Error("Source download failed with HTTP " + response.status);
      }

      const contentLength = response.headers.get("content-length");
      if (contentLength !== null) {
        const declared = Number(contentLength);
        if (Number.isFinite(declared) && declared > maxBytes) {
          throw new Error("Source file exceeds the allowed size");
        }
      }
      if (!response.body) throw new Error("Source download returned no body");

      scratchDir = fs.mkdtempSync(path.join(scratchRoot, "lighthouse-source-import-"));
      fs.chmodSync(scratchDir, 0o700);
      const filePath = path.join(scratchDir, "download.epub");
      const fileName = source.id + "-" + safeFilePart(key) + ".epub";
      const fd = fs.openSync(filePath, "wx", 0o600);
      let total = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const value = chunk.value;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error("Source file exceeds the allowed size");
          }
          fs.writeSync(fd, value);
        }
        if (total === 0) throw new Error("Source download returned an empty file");
      } finally {
        fs.closeSync(fd);
      }

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        fs.rmSync(scratchDir!, { recursive: true, force: true });
      };
      return { filePath, fileName, cleanup };
    } catch (error) {
      if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
      throw error;
    }
  })();

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Source import timed out"));
    }, timeoutMs);
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

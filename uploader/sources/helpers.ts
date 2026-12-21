import { validateUrlForSSRF } from "../security";
export type AdapterHttp = (url: string, init?: RequestInit) => Promise<Response>;
export interface AdapterOptions {
  http?: AdapterHttp;
  contact?: string;
  maxBytes?: number;
  timeoutMs?: number;
}
export interface CacheEntry<T> { value: T; time: number}
export const cacheFor = <T>() => new Map<string, CacheEntry<T>>();
export function requestPacer() {
  let next = 0;
  return async (signal: AbortSignal) => {
    while (next > performance.now()) {
      await new Promise(resolve => setTimeout(resolve, Math.ceil(next - performance.now())));
      signal.throwIfAborted();
    }
    next = performance.now() + 1000;
  };
}
const DEFAULT_MAX_BYTES = 512 * 1024;
const USER_AGENT = "LightHouse/1.0 (bounded keyless catalog)";
const redirectStatus = new Set([301, 302, 303, 307, 308]);
export function publicUrl(input: string, allowedHosts: readonly string[]): string | undefined {
  let u: URL;
  try { u = new URL(input); } catch { return undefined; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return undefined;
  if (!allowedHosts.includes(u.hostname.toLowerCase()) || u.pathname.includes("..") || /%(?:2e|2f)/i.test(u.pathname) || u.searchParams.getAll("fl[]").length > 16 || [...u.searchParams.keys()].some(k => k !== "fl[]" && k !== "q" && k.length > 32) || [...u.searchParams.values()].reduce((n,v) => n + v.length,0) > 10000) return undefined;
  return u.href;
}
export async function sourceFetch(input: string, policy: { allowedHosts: string[]; maxBytes?: number; timeoutMs?: number; accept?: string; userAgent?: string; pace?: (signal: AbortSignal) => Promise<void> }, transport?: AdapterHttp): Promise<Response> {
  const maxBytes = policy.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 2 * 1024 * 1024) throw new Error("Invalid source size bound");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1, Math.min(policy.timeoutMs ?? 7_500, 20_000)));
  let url = publicUrl(input, policy.allowedHosts), response: Response | undefined;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      if (!url) throw new Error("Source URL not allowed");
      const http = transport ?? ((target: string, init?: RequestInit) => fetch(target, init));
      if (!transport) {
        const checked = await validateUrlForSSRF(url);
        if (!checked.safe) throw new Error("Source target refused by SSRF guard");
      }
      const init: RequestInit = { redirect: "manual", signal: controller.signal, headers: { Accept: policy.accept ?? "application/atom+xml, application/json;q=0.9, text/html;q=0.8", "User-Agent": policy.userAgent ?? USER_AGENT } };
      if (policy.pace) await policy.pace(controller.signal);
      controller.signal.throwIfAborted();
      response = await http(url, init);
      if (redirectStatus.has(response.status)) {
        const next = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!next || hop === 3) throw new Error("Source redirect not permitted");
        url = publicUrl(new URL(next, url).href, policy.allowedHosts);
        if (!url) throw new Error("Source redirect host not trusted");
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error("Source request failed: " + response.status);
      }
      const declared = Number(response.headers.get("content-length") ?? 0);
      if (declared > maxBytes) { await response.body?.cancel().catch(() => {}); throw new Error("Source response too large"); }
      const chunks: Uint8Array[] = []; let total = 0;
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const part = await reader.read(); if (part.done) break;
            total += part.value.byteLength;
            if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new Error("Source response too large"); }
            chunks.push(part.value);
          }
        } finally { reader.releaseLock(); }
      }
      const body = new Uint8Array(total); let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      return new Response(body, { status: 200, headers: { "content-type": response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "" } });
    }
    throw new Error("Source redirects exhausted");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Source")) throw error;
    throw new Error("Source request failed: " + (error instanceof Error ? error.name : "unknown"));
  } finally { clearTimeout(timeout); }
}
export async function cached<T>(cache: Map<string, CacheEntry<T>>, max: number, key: string, ms: number, load: () => Promise<T>): Promise<T> {
  const row = cache.get(key);
  if (row && Date.now() - row.time < ms) return row.value;
  const value = await load();
  if (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, time: Date.now() });
  return value;
}
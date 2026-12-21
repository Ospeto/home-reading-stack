import type { Database } from "bun:sqlite";
import catalog from "./discover-catalog.json";
import { extractElscioneManifest, extractVolumeNumberFromFilename } from "./elscione";
import { extractManifestFromHtml, fetchLnoriHtml, parseLnoriUrl } from "./lnori";
import { aliasLookupMap, normalizeTitleForMatch as normalize, seriesEligibility } from "./novel-aliases";
import {
  resolveCalibreVolumeKeys,
  resolveCanonicalVolumeKey,
  isAuxiliaryNamespace,
  volumeDisplayLabel,
  type VolumeKey,
} from "./volume-model";

type Provider = "elscione" | "lnori";
type Series = { source: Provider; url: string; title: string; id: string };
type Book = { title: string; series?: string | null; series_index?: number | null };
type Catalog = Pick<typeof catalog, "elscioneFolders" | "lnoriSeries">;
type Transport = (url: string, init?: RequestInit) => Promise<Response>;
type Options = {
  db: Database;
  books: () => Book[];
  enabled: () => string[];
  config: ReturnType<typeof alertConfig>;
  catalog?: Catalog;
  fetch?: Transport;
  now?: () => number;
};
type Entry = VolumeKey & { published?: number };
type Snapshot = { keys: Entry[]; history: Record<string, number>; checked: number };
type Row = Pick<Series, "source" | "title" | "url"> & {
  volume: number;
  missing: number[];
  newVolumes: number[];
  updatedAt: number | null;
};
const providers: Provider[] = ["elscione", "lnori"];
const ttl = 15 * 60_000;
const keyOf = (k: VolumeKey) => k.namespace + "/" + k.volume;

export function alertConfig(env: Record<string, string | undefined>) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = env.NOVEL_ALERT_CHAT_ID?.trim();
  return env.NOVEL_ALERTS_ENABLED === "1" && token && chat && /^[1-9]\d{0,18}$/.test(chat)
    ? { token, chat }
    : null;
}

function identity(title: string) {
  const normalized = normalize(title);
  const suffix = normalized.match(/ (?:part|year|season) \d+$/)?.[0] ?? "";
  const base = normalized.slice(0, normalized.length - suffix.length);
  return [base, ...(aliasLookupMap.get(base) ?? [])].sort()[0] + suffix;
}

function seriesList(data: Catalog) {
  const unique = new Map<string, Series | null>();
  function add(source: Provider, title: string, url: string) {
    const id = identity(title);
    const key = source + "/" + id;
    if (id) unique.set(key, unique.has(key) ? null : { source, title, url, id });
  }
  for (const title of data.elscioneFolders) {
    if (!/[\x00-\x1f:?*"<>|/\\]/.test(title) && !/^\.{1,2}$/.test(title))
      add(
        "elscione",
        title,
        "https://server.elscione.com/Officially%20Translated%20Light%20Novels/" +
          encodeURIComponent(title) +
          "/",
      );
  }
  for (const { id, slug } of data.lnoriSeries) {
    if (Number.isSafeInteger(id) && id > 0 && /^[a-z0-9-]+$/i.test(slug))
      add("lnori", slug.replace(/-/g, " "), "https://lnori.com/series/" + id + "/" + slug);
  }
  return [...unique.values()].filter((s): s is Series => !!s);
}

function localKey(key: VolumeKey, title: string) {
  const suffix = key.namespace.replace(":", " ");
  return normalize(title).endsWith(" " + suffix) ? { ...key, namespace: "main" } : key;
}

function holdings(books: Book[]) {
  const owned = new Map<string, Set<string>>();
  for (const b of books) {
    const prefix = b.title.replace(/[,：:\-–—\s]+(?:vol(?:ume)?|v|book|bk|part|pt|#)\.?\s*\d.*$/i, "");
    const series = b.series || (prefix !== b.title ? prefix : "");
    if (!series || !seriesEligibility(series)(b.title)) continue;
    const id = identity(series);
    const keys = owned.get(id) ?? new Set<string>();
    for (const key of resolveCalibreVolumeKeys({ ...b, seriesIndex: b.series_index }))
      keys.add(keyOf(localKey(key, series)));
    if (keys.size) owned.set(id, keys);
  }
  return owned;
}

async function inventory(s: Series, fetch: Transport | undefined, signal: AbortSignal) {
  let labels: string[];
  const dates = new Map<string, number>();
  if (s.source === "elscione") {
    const m = await extractElscioneManifest(s.url, { fetch, signal, useHelper: false });
    if (
      m.isSingleVolume ||
      identity(m.seriesTitle) !== s.id ||
      (m.totalCount && m.totalCount !== m.volumes.length)
    )
      throw Error("Incomplete folder");
    labels = m.volumes.map((v) => v.filename);
  } else {
    const parsed = parseLnoriUrl(s.url);
    if (parsed?.type !== "series") throw Error("Invalid series");
    const html = await fetchLnoriHtml(s.url, {
      fetch,
      signal,
      proxyProbe: fetch ? () => false : undefined,
    });
    const m = extractManifestFromHtml(html, s.url, parsed);
    if (identity(m.seriesTitle) !== s.id) throw Error("Series mismatch");
    const parts = new Map<string, number>();
    for (const match of html.matchAll(
      /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
    )) {
      const schema = JSON.parse(match[1]);
      if (!Array.isArray(schema?.hasPart)) continue;
      for (const part of schema.hasPart) {
        const url = new URL(part?.url, "https://lnori.com");
        if (url.origin !== "https://lnori.com" || !/^\/book\/\d+\//.test(url.pathname))
          throw Error("Untrusted book");
        if (
          typeof part.datePublished === "string" &&
          /^\d{4}-\d{2}-\d{2}(T|$)/.test(part.datePublished)
        ) {
          parts.set(url.pathname, Date.parse(part.datePublished));
        }
      }
    }
    labels = m.volumePaths.map((path) => {
      const slug = path.match(/^\/book\/\d+\/([^/?#]+)/)?.[1];
      if (!slug) throw Error("Incomplete listing");
      const label = decodeURIComponent(slug).replace(/[-_]/g, " ");
      const date = parts.get(path);
      if (date && Number.isFinite(date)) dates.set(label, date);
      return label;
    });
  }
  const eligible = seriesEligibility(s.title);
  const keys = new Map<string, Entry>();
  for (const label of labels) {
    if (!eligible(label)) continue;
    const raw = label.replace(/\.epub$/i, "").replace(/[-_]/g, " ");
    const explicit = /(?:\b(?:vol(?:ume)?|v|book|bk)\.?\s*(?:\d|[ivx]+\b)|#\s*\d)/i.test(raw);
    const bare = raw.match(/^(.*?)\b\d+(?:\.\d+)?\s*$/);
    if (
      !explicit &&
      !(s.source === "elscione" && bare && (!bare[1].trim() || identity(bare[1]) === s.id))
    )
      continue;
    let key = resolveCanonicalVolumeKey(raw, s.title);
    if (!key && s.source === "elscione") {
      const volume = extractVolumeNumberFromFilename(label);
      if (volume !== undefined) key = { namespace: "main", volume };
    }
    if (key && !isAuxiliaryNamespace(key.namespace) && Number.isFinite(key.volume) && key.volume >= 0) {
      const entry = localKey(key, s.title);
      keys.set(keyOf(entry), { ...entry, published: dates.get(label) });
    }
  }
  if (!keys.size || signal.aborted) throw Error("Unverified inventory");
  return [...keys.values()].sort((a, b) => a.volume - b.volume);
}
export function createTracker(options: Options) {
  const { db, config, now = Date.now } = options;
  const catalogRows = seriesList(options.catalog ?? catalog);
  db.run("CREATE TABLE IF NOT EXISTS novel_snapshots(url TEXT PRIMARY KEY, data TEXT NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS novel_alert_history(id TEXT PRIMARY KEY)");
  db.run(
    "CREATE TABLE IF NOT EXISTS novel_scan_cursor(name TEXT PRIMARY KEY, position INTEGER NOT NULL)",
  );
  const get = db.query<{ data: string }, [string]>("SELECT data FROM novel_snapshots WHERE url=?");
  const save = db.query("INSERT OR REPLACE INTO novel_snapshots VALUES (?,?)");
  const claim = db.query("INSERT OR IGNORE INTO novel_alert_history VALUES (?)");
  const snapshot = (url: string): Snapshot | undefined => {
    const row = get.get(url);
    return row && JSON.parse(row.data);
  };
  function batch(name: string, list: Series[], count: number, step = count) {
    if (list.length <= count) return list;
    const row = db
      .query<{ position: number }, [string]>("SELECT position FROM novel_scan_cursor WHERE name=?")
      .get(name);
    const start = (row?.position ?? 0) % list.length;
    db.run("INSERT OR REPLACE INTO novel_scan_cursor VALUES (?,?)", [
      name,
      (start + step) % list.length,
    ]);
    return [...list.slice(start), ...list.slice(0, start)].slice(0, count);
  }

  const pending = new Map<string, Promise<VolumeKey[]>>();
  function refresh(s: Series, signal: AbortSignal) {
    const active = pending.get(s.url);
    if (active) return active;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
    const request = inventory(s, options.fetch, deadline)
      .then((keys) => {
        const prev = snapshot(s.url);
        const checked = now();
        const history = prev?.history ?? {};
        for (const key of keys) history[keyOf(key)] ??= prev ? checked : 0;
        save.run(s.url, JSON.stringify({ keys, history, checked }));
        return keys;
      })
      .finally(() => pending.delete(s.url));
    pending.set(s.url, request);
    return request;
  }

  const failed = new Set<string>();
  let visible = new Set<string>();
  async function scan(periodic: boolean, enabled: string[], owned: ReturnType<typeof holdings>) {
    const queues: Series[][] = [];
    for (const provider of providers.filter((p) => enabled.includes(p))) {
      const all = catalogRows.filter((s) => s.source === provider);
      const tracked = all.filter((s) => owned.has(s.id));
      const work = batch(
        (periodic ? "timer/" : "owned/") + provider,
        tracked,
        periodic ? 12 : 4,
      ).slice();
      if (!periodic) {
        const others = all.filter((s) => !owned.has(s.id));
        work.push(...batch("catalog/" + provider, others, 4, 2));
        work.unshift(...all.filter((s) => visible.has(s.url)));
      }
      queues.push([...new Set(work)]);
    }
    const signal = AbortSignal.timeout(periodic ? 60_000 : 12_000);
    if (!periodic) failed.clear();
    const results = new Map<Series, VolumeKey[]>();
    async function worker(work: Series[]) {
      while (work.length) {
        const s = work.shift()!;
        try {
          signal.throwIfAborted();
          results.set(s, await refresh(s, signal));
          failed.delete(s.url);
        } catch {
          failed.add(s.url);
        }
      }
    }
    await Promise.all(queues.flatMap((work) => [worker(work), worker(work)]));
    return results;
  }

  function display(enabled: string[], owned: ReturnType<typeof holdings>) {
    const tracked: Row[] = [];
    const changes: { row: Row; at: number }[] = [];
    const undated: { row: Row; checked: number }[] = [];
    const stale = new Set<Provider>();
    let checkedAt: number | null = null;
    const snapshots = db
      .query<{ url: string; data: string }, []>("SELECT url,data FROM novel_snapshots")
      .all();
    const values = new Map(snapshots.map((v) => [v.url, JSON.parse(v.data) as Snapshot]));
    for (const s of catalogRows) {
      if (!enabled.includes(s.source)) continue;
      if (failed.has(s.url)) stale.add(s.source);
      const data = values.get(s.url);
      if (!data) continue;
      checkedAt = Math.max(checkedAt ?? 0, data.checked);
      const library = owned.get(s.id);
      const namespaces = new Set(data.keys.map((k) => k.namespace));
      for (const ns of namespaces) {
        const keys = data.keys.filter((k) => k.namespace === ns);
        const missing = keys.filter((k) => !library?.has(keyOf(k))).map((k) => k.volume);
        const recent = keys.filter(
          (k) => data.history[keyOf(k)] > 0 && now() - data.history[keyOf(k)] < 7 * 86400000,
        );
        const title =
          ns === "main" ? s.title : s.title + " " + volumeDisplayLabel(ns, 1).replace(/ Volume 1$/, "");
        const row: Row = {
          source: s.source,
          url: s.url,
          title,
          volume: keys.at(-1)!.volume,
          missing,
          newVolumes: recent.map((k) => k.volume),
          updatedAt: null,
        };
        if (library && missing.length)
          tracked.push({ ...row, newVolumes: row.newVolumes.filter((v) => missing.includes(v)) });
        const observed = recent.sort(
          (a, b) => data.history[keyOf(b)] - data.history[keyOf(a)] || b.volume - a.volume,
        )[0];
        const dated = keys
          .filter((k) => k.published && k.published <= now())
          .sort((a, b) => b.published! - a.published!)[0];
        const last = observed ?? dated;
        if (!last) undated.push({ row, checked: data.checked });
        else
          changes.push({
            row: {
              ...row,
              volume: last.volume,
              updatedAt: last.published && last.published <= now() ? last.published : null,
            },
            at: observed ? data.history[keyOf(observed)] : dated.published!,
          });
      }
    }
    const sorted = changes.sort((a, b) => b.at - a.at).map((c) => c.row);
    sorted.push(...undated.sort((a, b) => b.checked - a.checked).map((c) => c.row));
    const items = sorted.slice(0, 12);
    for (const p of providers) {
      const first = sorted.find((r) => r.source === p);
      if (first && !items.includes(first)) items[11] = first;
    }
    visible = new Set(items.map((row) => row.url));
    return { items, tracked, checkedAt, staleSources: [...stale], alertsEnabled: !!config };
  }

  let expires = 0,
    scope = "";
  let loading: Promise<void> | undefined;
  async function read(force = false) {
    const enabled = options.enabled();
    if (!loading && (force || now() >= expires || scope !== enabled.join())) {
      scope = enabled.join();
      loading = scan(false, enabled, holdings(options.books()))
        .then(() => {
          expires = now() + ttl;
        })
        .finally(() => {
          loading = undefined;
        });
    }
    await loading;
    return display(options.enabled(), holdings(options.books()));
  }

  async function notify() {
    if (!config) return;
    const results = await scan(true, options.enabled(), holdings(options.books()));
    const current = holdings(options.books());
    // A new provider's silent baseline must not claim an established provider's addition first.
    const known = db.query("SELECT 1 FROM novel_alert_history WHERE id=?");
    const established = (s: Series) => Number(!!known.get(JSON.stringify([s.id, s.source])));
    const ordered = [...results].sort(([a], [b]) => established(b) - established(a));
    for (const [s, keys] of ordered) {
      const library = current.get(s.id);
      if (!library || !options.enabled().includes(s.source)) continue;
      const additions = db.transaction(() => {
        const baseline = claim.run(JSON.stringify([s.id, s.source])).changes;
        return keys.filter(
          (k) =>
            claim.run(JSON.stringify([s.id, k.namespace, k.volume])).changes &&
            !baseline &&
            !library.has(keyOf(k)),
        );
      })();
      for (const k of additions) {
        const text =
          s.title +
          " — " +
          volumeDisplayLabel(k.namespace, k.volume) +
          " · " +
          (s.source === "lnori" ? "Lnori" : "Elsci.one") +
          "\n" +
          s.url;
        try {
          const response = await (options.fetch ?? fetch)(
            "https://api.telegram.org/bot" + config.token + "/sendMessage",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              redirect: "error",
              signal: AbortSignal.timeout(8000),
              body: JSON.stringify({ chat_id: config.chat, text, disable_web_page_preview: true }),
            },
          );
          if (!response.ok || !(await response.json()).ok) throw Error();
        } catch {
          console.warn("[Latest] Alert delivery unconfirmed. Claim retained.");
        }
      }
    }
  }
  let running: Promise<void> | undefined;
  return {
    read,
    tick: () =>
      (running ??= notify().finally(() => {
        running = undefined;
      })),
  };
}

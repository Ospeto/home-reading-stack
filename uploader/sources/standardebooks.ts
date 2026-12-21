import type { Source, SourceBook } from "../source-registry";
import { publicUrl, cacheFor, cached, sourceFetch, type AdapterOptions } from "./helpers";
const hosts = ["standardebooks.org"];

function entities(value: string): string {
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}
export function StandardEbooksAdapter(options: AdapterOptions = {}): Source & { feed: NonNullable<Source["feed"]>; resolve: NonNullable<Source["resolve"]> } {
  const cache = cacheFor<SourceBook[]>();
  const validKey = (key: string) => /^ebooks\/[a-z0-9-]+(?:\/[a-z0-9_-]+){1,5}$/.test(key) && !key.split('/').includes('downloads');
  const fetchText = async (url: string) => (await sourceFetch(url, { allowedHosts: hosts, accept: "text/html", maxBytes: options.maxBytes, timeoutMs: options.timeoutMs }, options.http)).text();
  async function acquisition(page: URL): Promise<string> {
    const html = await fetchText(page.href);
    const target = html.match(/<meta\b[^>]*http-equiv=["']refresh["'][^>]*content=["']\s*0;\s*url=([^"']+)["']/i)?.[1];
    if (!target) throw new Error("Missing Standard Ebooks download link");
    const url = new URL(entities(target), page);
    if (!publicUrl(url.href, hosts) || url.pathname !== page.pathname || url.hash ||
        url.searchParams.size !== 1 || !url.searchParams.get('download-token')) {
      throw new Error("Unexpected Standard Ebooks download link");
    }
    return url.href;
  }
  const catalog = (html: string) => {
    const items: SourceBook[] = [], seen = new Set<string>();
    for (const match of html.matchAll(/<a\s[^>]*?href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
      let u: URL;
      try { u = new URL(entities(match[1] ?? match[2] ?? match[3] ?? ""), "https://standardebooks.org"); } catch { continue; }
      const parts = u.pathname.split("/").filter(Boolean);
      if (!publicUrl(u.href, hosts) || u.search || u.hash || !validKey(parts.join('/')) || seen.has(u.href)) continue;
      let title = entities(match[4].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
      if (!title || title.length > 300) title = parts[2].replace(/-/g, " ").replace(/\b\w/g, c => c.toUpperCase());
      seen.add(u.href);
      items.push({ key: parts.join("/"), title, author: parts[1].replace(/-/g, " "), url: u.href });
      if (items.length >= 24) break;
    }
    return items;
  };
  return {
    id: "standardebooks", label: "Standard Ebooks", kind: "epub", hosts,
    feed: async (query) => {
      const q = query.trim().slice(0, 160);
      const url = "https://standardebooks.org/ebooks" + (q ? "?query=" + encodeURIComponent(q) : "");
      return cached(cache, 16, q, 300_000, async () => catalog(await fetchText(url)));
    },
    resolve: async (key) => {
      if (!validKey(key)) throw new Error("Invalid Standard Ebooks key");
      const page = "https://standardebooks.org/" + key, html = await fetchText(page);
      for (const match of html.matchAll(/href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
        try {
          const u = new URL(entities(match[1] ?? match[2]), page);
          const prefix = '/' + key + '/downloads/';
          if (publicUrl(u.href, hosts) && !u.search && !u.hash && u.pathname.startsWith(prefix) && /^[a-z0-9_-]+\.epub$/i.test(u.pathname.slice(prefix.length))) return acquisition(u);
        } catch { continue; }
      }
      throw new Error("No declared EPUB acquisition");
    },
  };
}
export default StandardEbooksAdapter();
import type { Source, SourceBook } from "../source-registry";
import { cacheFor, cached, requestPacer, sourceFetch, type AdapterOptions } from "./helpers";
const hosts = ["www.gutenberg.org"];
function entities(value: string): string {
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}
function xmlText(raw: string, tag: string): string {
  const m = raw.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)<\\/" + tag + ">"));
  return m ? entities(m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()) : "";
}
function xmlAttr(tag: string, attr: string): string | undefined {
  const m = tag.match(new RegExp("\\s" + attr + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')"));
  return m ? entities(m[1] ?? m[2] ?? "") : undefined;
}
export function GutenbergAdapter(options: AdapterOptions = {}): Source & { feed: NonNullable<Source["feed"]>; resolve: NonNullable<Source["resolve"]> } {
  const cache = cacheFor<Array<SourceBook & { acquisition?: string }>>();
  const pace = requestPacer();
  const fetchXml = (url: string) => cached(cache, 24, url, 5 * 60_000, async () => {
    const r = await sourceFetch(url, { pace, allowedHosts: hosts, accept: "application/atom+xml, application/xml;q=0.9, text/xml;q=0.8", maxBytes: options.maxBytes, timeoutMs: options.timeoutMs }, options.http);
    const raw = await r.text();
    return [...raw.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g)].flatMap((m): Array<SourceBook & { acquisition?: string }> => {
      const entry = m[1];
      const id = xmlText(entry, "id").match(/(?:\/ebooks\/|urn:gutenberg:)(\d{1,8})(?:\.opds|:)/)?.[1];
      const title = xmlText(entry, "title");
      if (!id || !title || title.length > 300) return [];
      const author = xmlText(entry, 'name') || (/<content\s+type="text"/.test(entry) ? xmlText(entry, 'content') : '');
      let acquisition: string | undefined;
      for (const [link] of entry.matchAll(/<link\b[^>]*>/g)) {
        if (xmlAttr(link, 'rel') !== 'http://opds-spec.org/acquisition' || xmlAttr(link, 'type') !== 'application/epub+zip') continue;
        const href = xmlAttr(link, 'href');
        if (!href) continue;
        try {
          const u = new URL(href, 'https://www.gutenberg.org');
          if (u.origin !== 'https://www.gutenberg.org' || u.username || u.password || u.search || u.hash) continue;
          if (['.epub', '.epub.images', '.epub.noimages', '.epub3.images'].some(ext => u.pathname === '/ebooks/' + id + ext) ||
              (u.pathname.startsWith('/cache/epub/' + id + '/') && /^[\w.-]+\.epub$/.test(u.pathname.split('/').slice(4).join('/')))) {
            acquisition = u.href;
            break;
          }
        } catch { continue; }
      }
      return [{ key: id, title, author: author || 'Unknown author', url: 'https://www.gutenberg.org/ebooks/' + id, acquisition }];
    }).slice(0, 24);
  });
  return {
    id: "gutenberg", label: "Project Gutenberg", kind: "epub", hosts,
    feed: async (query) => {
      const q = query.trim();
      if (q.length > 160) throw new Error("Search query too long");
      const rows = await fetchXml("https://www.gutenberg.org/ebooks/search.opds/" + (q ? "?query=" + encodeURIComponent(q) : ""));
      return rows.map(({ key, title, author, url }) => ({ key, title, author, url }));
    },
    resolve: async (key) => {
      if (!/^\d{1,8}$/.test(key)) throw new Error("Invalid Gutenberg key");
      const row = (await fetchXml("https://www.gutenberg.org/ebooks/" + key + ".opds")).find(b => b.key === key && b.acquisition);
      if (!row?.acquisition) throw new Error("No declared EPUB acquisition");
      return row.acquisition;
    },
  };
}
export default GutenbergAdapter();
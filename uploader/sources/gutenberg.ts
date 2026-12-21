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
export function GutenbergAdapter(options: AdapterOptions = {}): Source & { feedPage: NonNullable<Source["feedPage"]>; feed: NonNullable<Source["feed"]>; resolve: NonNullable<Source["resolve"]> } {
  const cache = cacheFor<{ rows: Array<SourceBook & { acquisition?: string }>; more: boolean }>();
  const pace = requestPacer();
  const fetchXml = (url: string) => cached(cache, 24, url, 5 * 60_000, async () => {
    const r = await sourceFetch(url, { pace, allowedHosts: hosts, accept: "application/atom+xml, application/xml;q=0.9, text/xml;q=0.8", maxBytes: options.maxBytes, timeoutMs: options.timeoutMs }, options.http);
    const raw = await r.text();
    const entries = [...raw.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g)]
      .filter(([, entry]) => !/\/ebooks\/\w+\/search\.opds\//.test(xmlText(entry, "id")));
    const rows = entries.slice(0, 24).flatMap(([, entry]) => {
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
    });
    return { rows, more: entries.length > 24 };
  });
  const listing = (query: string, page: number) => {
    const q = query.trim();
    if (q.length > 160) throw new Error("Search query too long");
    const url = new URL("https://www.gutenberg.org/ebooks/search.opds/");
    if (q) url.searchParams.set("query", q);
    if (page > 1) url.searchParams.set("start_index", String(1 + (page - 1) * 24));
    return fetchXml(url.href);
  };
  return {
    id: "gutenberg", label: "Project Gutenberg", kind: "epub", hosts,
    feed: async query => (await listing(query, 1)).rows.map(({ key, title, author, url }) => ({ key, title, author, url })),
    feedPage: async (query, page) => {
      const { rows, more } = await listing(query, page);
      const items = rows.map(({ key, title, author, url }) => ({ key, title, author, url,
        cover: 'https://www.gutenberg.org/cache/epub/' + key + '/pg' + key + '.cover.medium.jpg' }));
      return { items, nextPage: more ? page + 1 : null };
    },
    resolve: async (key) => {
      if (!/^\d{1,8}$/.test(key)) throw new Error("Invalid Gutenberg key");
      const row = (await fetchXml("https://www.gutenberg.org/ebooks/" + key + ".opds")).rows.find(b => b.key === key && b.acquisition);
      if (!row?.acquisition) throw new Error("No declared EPUB acquisition");
      return row.acquisition;
    },
  };
}
export default GutenbergAdapter();
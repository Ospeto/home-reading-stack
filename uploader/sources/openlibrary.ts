import type { Source, SourceBook, SourcePage } from "../source-registry";
import { cacheFor, cached, requestPacer, sourceFetch, type AdapterOptions } from "./helpers";
export function OpenLibraryAdapter(options: AdapterOptions = {}): Source & { feed: NonNullable<Source["feed"]>; feedPage: NonNullable<Source["feedPage"]> } {
  const cache = cacheFor<{ items: SourceBook[]; count: number; total?: number }>(), pace = requestPacer();
  const searchSize = 8, trendingSize = 20;
  function listing(q: string, page: number) {
    const endpoint = new URL(q ? "https://openlibrary.org/search.json" : "https://openlibrary.org/trending/now.json");
    if (q) {
      endpoint.searchParams.set('q', q);
      endpoint.searchParams.set('limit', String(searchSize));
    }
    if (page > 1) endpoint.searchParams.set('page', String(page));
    return cached(cache, 16, endpoint.href, 300_000, async () => {
      const contact = options.contact?.trim().slice(0, 120) ?? "";
      const userAgent = "LightHouse/1.0 (Open Library discovery" + (contact ? "; contact=" + contact : "") + ")";
      const doc = await (await sourceFetch(endpoint.href, { pace, allowedHosts: ["openlibrary.org"], accept: "application/json", maxBytes: options.maxBytes, timeoutMs: options.timeoutMs, userAgent }, options.http)).json() as { works?: unknown; docs?: unknown; numFound?: number; num_found?: number; start?: number };
      const rows = q ? doc.docs : doc.works;
      if (!Array.isArray(rows)) throw new Error("Invalid Open Library listing");
      if (rows.length > (q ? searchSize : 24)) throw new Error("Open Library page exceeds item limit");
      if (q && doc.start !== undefined && doc.start !== (page - 1) * searchSize) throw new Error("Unexpected Open Library offset");
      const items = rows.flatMap((raw): SourceBook[] => {
        if (!raw || typeof raw !== "object") return [];
        const item = raw as Record<string, unknown>;
        const key = typeof item.key === "string" ? item.key : "", title = typeof item.title === "string" ? item.title.trim() : "";
        if (!/^\/works\/OL[0-9]{1,15}W$/.test(key) || !title) return [];
        const author = Array.isArray(item.author_name) ? item.author_name.filter(a => typeof a === "string").join(", ") : typeof item.author_name === "string" ? item.author_name : "Unknown author";
        const coverId = item.cover_i;
        const cover = typeof coverId === "number" && Number.isSafeInteger(coverId) && coverId > 0 ? "https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg" : undefined;
        return [{ key, title: title.slice(0, 300), author: (author || "Unknown author").slice(0, 300), url: "https://openlibrary.org" + key, ...(cover ? { cover } : {}) }];
      });
      return { items, count: rows.length, total: doc.numFound ?? doc.num_found };
    });
  }
  async function feedPage(query: string, page: number): Promise<SourcePage> {
    const q = query.trim().slice(0, 160);
    const { items, count, total } = await listing(q, page);
    // Trending omits totals. Reuse the lookahead when the reader continues.
    const more = page < 10000 && (q && Number.isSafeInteger(total)
      ? page * searchSize < total!
      : count >= (q ? searchSize : trendingSize) && (await listing(q, page + 1)).count > 0);
    return { items, nextPage: more ? page + 1 : null };
  }
  return {
    id: "openlibrary", label: "Open Library", kind: "discovery", hosts: ["openlibrary.org", "covers.openlibrary.org"],
    feedPage,
    feed: async query => (await listing(query.trim().slice(0, 160), 1)).items,
  };
}
export default OpenLibraryAdapter({ contact: process.env.OPENLIBRARY_CONTACT });
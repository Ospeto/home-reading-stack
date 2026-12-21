import type { Source, SourceBook } from "../source-registry";
import { cacheFor, cached, requestPacer, sourceFetch, type AdapterOptions } from "./helpers";
export function OpenLibraryAdapter(options: AdapterOptions = {}): Source & { feed: NonNullable<Source["feed"]> } {
  const cache = cacheFor<SourceBook[]>(), pace = requestPacer();
  return {
    id: "openlibrary", label: "Open Library", kind: "discovery", hosts: ["openlibrary.org", "covers.openlibrary.org"],
    feed: async (query) => {
      const q = query.trim().slice(0, 160);
      const key = q + ":" + (options.contact ?? "").trim().slice(0, 120);
      return cached(cache, 16, key, 5 * 60_000, async () => {
        const endpoint = q ? "https://openlibrary.org/search.json?q=" + encodeURIComponent(q) + "&limit=8" : "https://openlibrary.org/trending/now.json";
        const contact = options.contact?.trim().slice(0, 120) ?? "";
        const userAgent = "LightHouse/1.0 (Open Library discovery" + (contact ? "; contact=" + contact : "") + ")";
        const doc = await (await sourceFetch(endpoint, { pace, allowedHosts: ["openlibrary.org"], accept: "application/json", maxBytes: options.maxBytes, timeoutMs: options.timeoutMs, userAgent }, options.http)).json() as { works?: unknown; docs?: unknown };
        const rows = q ? doc.docs : doc.works;
        if (!Array.isArray(rows)) throw new Error("Invalid Open Library listing");
        return rows.slice(0, 24).flatMap((raw): SourceBook[] => {
          if (!raw || typeof raw !== "object") return [];
          const item = raw as Record<string, unknown>;
          const key = typeof item.key === "string" ? item.key : "", title = typeof item.title === "string" ? item.title.trim() : "";
          if (!/^\/works\/OL[0-9]{1,15}W$/.test(key) || !title) return [];
          const author = Array.isArray(item.author_name) ? item.author_name.filter(a => typeof a === "string").join(", ") : typeof item.author_name === "string" ? item.author_name : "Unknown author";
          const coverId = item.cover_i;
          const cover = typeof coverId === "number" && Number.isSafeInteger(coverId) && coverId > 0 ? "https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg" : undefined;
          return [{ key, title: title.slice(0, 300), author: (author || "Unknown author").slice(0, 300), url: "https://openlibrary.org" + key, ...(cover ? { cover } : {}) }];
        });
      });
    },
  };
}
export default OpenLibraryAdapter({ contact: process.env.OPENLIBRARY_CONTACT });
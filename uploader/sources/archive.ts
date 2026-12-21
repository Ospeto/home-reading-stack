import type { Source, SourceBook, SourcePage } from "../source-registry";
import { cacheFor, cached, sourceFetch, type AdapterOptions } from "./helpers";

const hosts = ["archive.org"];
const licenses = ["publicdomain/zero/1.0/", "publicdomain/mark/1.0/", "licenses/by/4.0/", "licenses/by-sa/4.0/"]
  .map(path => "https://creativecommons.org/" + path);
const fields = ["identifier", "title", "creator", "format", "licenseurl", "rights", "collection", "mediatype",
  "access-restricted-item", "access-restricted", "is_dark", "private", "restricted", "access_restricted_item"];
const filters = ["mediatype:texts", "format:EPUB", "-collection:(printdisabled OR inlibrary OR lending OR restricted)",
  "-access-restricted-item:*", "-access-restricted:*", "-is_dark:*", "-private:*", "-restricted:*",
  "(" + licenses.map(url => 'licenseurl:"' + url + '"').join(" OR ") + ")"];

type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) && !value.includes("..");

function restricted(row: Row): boolean {
  const collections = Array.isArray(row.collection) ? row.collection : [row.collection];
  if (collections.some(name => name !== undefined && (typeof name !== "string" || /^(printdisabled|inlibrary|lending|restricted|access-restricted-item)$/i.test(name)))) return true;
  return Object.entries(row).some(([key, value]) =>
    /^(accessrestricted(item)?|private|restricted|printdisabled|isdark|dark|isprivate)$/.test(key.toLowerCase().replace(/[-_]/g, "")) &&
    ![false, 0, "false", "0"].includes(value as string));
}

function openText(row: Row): boolean {
  const license = row.licenseurl ?? row.rights;
  return row.mediatype === "texts" && !restricted(row) && typeof license === "string" && licenses.includes(license) &&
    (row.rights === undefined || row.rights === license);
}

function publicEpub(file: unknown): file is Row & { name: string } {
  return object(file) && !restricted(file) && file.source !== "private" && file.format === "EPUB" &&
    typeof file.name === "string" && /^[^./\\%?#\x00-\x1f][^/\\%?#\x00-\x1f]{0,240}\.epub$/i.test(file.name) && !file.name.includes("..");
}

export function InternetArchiveAdapter(options: AdapterOptions = {}): Required<Source> {
  const cache = cacheFor<SourcePage>();
  const get = async (url: string) => (await sourceFetch(url, {
    allowedHosts: hosts, accept: "application/json", maxBytes: options.maxBytes, timeoutMs: options.timeoutMs,
  }, options.http)).json();
  const feedPage = async (query: string, page: number) => {
    const topic = query.trim().slice(0, 80).replace(/["\\\x00-\x1f]/g, " ").trim();
    return cached(cache, 16, JSON.stringify([topic, page]), 300_000, async () => {
      const q = filters.join(" AND ") + (topic ? ' AND title:"' + topic + '"' : "");
      const url = "https://archive.org/advancedsearch.php?q=" + encodeURIComponent(q) +
        "&rows=24&page=" + page + "&output=json&sort[]=downloads+desc&sort[]=identifier+asc" + fields.map(field => "&fl[]=" + field).join("");
      const data = await get(url);
      if (!Array.isArray(data?.response?.docs)) throw new Error("Invalid Internet Archive listing");
      const { docs, numFound } = data.response;
      const items = docs.slice(0, 24).flatMap((row: unknown): SourceBook[] => {
        if (!object(row) || !identifier(row.identifier) || !openText(row) || typeof row.title !== "string" || !row.title.trim()) return [];
        if (!(row.format === "EPUB" || (Array.isArray(row.format) && row.format.includes("EPUB")))) return [];
        const creator = Array.isArray(row.creator) ? row.creator.filter(v => typeof v === "string").join(", ") : row.creator;
        return [{ key: row.identifier, title: row.title.trim().slice(0, 300),
          author: typeof creator === "string" && creator ? creator.slice(0, 300) : "Unknown author",
          url: "https://archive.org/details/" + row.identifier, cover: "https://archive.org/services/img/" + row.identifier }];
      });
      return { items, nextPage: Number.isSafeInteger(numFound) && page * 24 < numFound ? page + 1 : null };
    });
  };
  return {
    id: "archive", label: "Internet Archive", kind: "epub", hosts,
    feed: async query => (await feedPage(query, 1)).items,
    feedPage,
    allowDownloadRedirect: (initial, target) => {
      if (initial.hostname !== "archive.org" || !/^dn\d{6}\.ca\.archive\.org$/.test(target.hostname)) return false;
      const file = /^\/download\/([^/]+\/[^/]+\.epub)$/i.exec(initial.pathname);
      const storage = /^\/\d+\/items\/([^/]+\/[^/]+)$/.exec(target.pathname);
      return !!file && !target.search && !target.hash && storage?.[1] === file[1];
    },
    resolve: async key => {
      if (!identifier(key)) throw new Error("Invalid Internet Archive identifier");
      const item = await get("https://archive.org/metadata/" + key);
      if (!object(item) || restricted(item) || !object(item.metadata) || item.metadata.identifier !== key ||
          !openText(item.metadata) || !Array.isArray(item.files)) throw new Error("Ineligible Internet Archive item");
      const file = item.files.find(publicEpub);
      if (!file) throw new Error("No public EPUB in Internet Archive item");
      return "https://archive.org/download/" + key + "/" + encodeURIComponent(file.name);
    },
  };
}
export default InternetArchiveAdapter();

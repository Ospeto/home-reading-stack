/**
 * Normalizes title for fuzzy string comparison against Calibre metadata and catalogue registries.
 */
export function normalizeTitleForMatch(title: string): string {
  if (!title) return "";
  return title
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[-_—–~:|/]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const KNOWN_LIGHT_NOVEL_ALIAS_CLUSTERS: string[][] = [
  ["bookworm", "ascendance of a bookworm"],
  // DanMachi (Mainline)
  [
    "danmachi",
    "is it wrong to try to pick up girls in a dungeon",
    "dungeon ni deai wo motomeru no wa machigatteiru darou ka",
  ],
  // DanMachi - Sword Oratoria
  [
    "danmachi sword oratoria",
    "sword oratoria",
    "is it wrong to try to pick up girls in a dungeon on the side sword oratoria",
    "dungeon ni deai wo motomeru no wa machigatteiru darou ka gaiden sword oratoria",
  ],
  // DanMachi - Familia Chronicle
  [
    "danmachi familia chronicle",
    "familia chronicle",
  ],
  // DanMachi - Minor Myths and Legends
  [
    "danmachi minor myths and legends",
    "minor myths and legends",
  ],
  // Re:Zero
  [
    "rezero",
    "re zero",
    "re zero starting life in another world",
    "re zero kara hajimeru isekai seikatsu",
  ],
  // Oregairu
  [
    "oregairu",
    "my youth romantic comedy is wrong",
    "my youth romantic comedy is wrong as i expected",
    "my teen romantic comedy is in reverse as i expected",
    "my teen romantic comedy is wrong as i expected",
    "yahari ore no seishun love come wa machigatteiru",
  ],
  // KonoSuba
  [
    "konosuba",
    "gods blessing on this wonderful world",
    "kono subarashii sekai ni shukufuku wo",
    "konosuba gods blessing on this wonderful world",
  ],
  // Tensura / Slime
  [
    "slime",
    "tensura",
    "that time i got reincarnated as a slime",
    "tensei shitara slime datta ken",
  ],
  // Mahouka
  [
    "mahouka",
    "the irregular at magic high school",
    "mahouka koukou no rettousei",
  ],
  // SAO
  [
    "sao",
    "sword art online",
  ],
  // COTE
  [
    "cote",
    "classroom of the elite",
    "youkoso jitsuryoku shijou shugi no kyoushitsu e",
  ],
  // Roshidere
  [
    "roshidere",
    "alya sometimes hides her feelings in russian",
    "tokidoki bosotto roshia go de dereru tonari no alya san",
  ],
  // Monogatari
  [
    "monogatari",
    "bakemonogatari",
    "monogatari series",
    "monster tale",
  ],
  // Black Bullet
  [
    "black bullet",
    "burakku buretto",
  ],
  // The Rising of the Shield Hero
  [
    "the rising of the shield hero",
    "shield hero",
    "tate no yuusha no nariagari",
    "tate no yuusha",
  ],
  // Rascal Does Not Dream / Bunny Girl Senpai
  [
    "rascal does not dream",
    "rascal does not dream series",
    "rascal does not dream of bunny girl senpai",
    "bunny girl senpai",
    "seishun buta yarou",
  ],
  // Trapped in a Dating Sim / Mobuseka (Mainline)
  [
    "trapped in a dating sim",
    "trapped in a dating sim the world of otome games is tough for mobs",
    "mobuseka",
    "otome game sekai wa mob ni kibishii sekai desu",
  ],
  // Trapped in a Dating Sim - Otome Games Are Tough For Us, Too! (Spinoff)
  [
    "trapped in a dating sim otome games are tough for us too",
    "otome games are tough for us too",
    "ano sekai wa mob ni kibishii sekai desu marie route",
  ],
  // How a Realist Hero Rebuilt the Kingdom
  [
    "how a realist hero rebuilt the kingdom",
    "realist hero",
    "genjitsu shugi yuusha no oukoku saikenki",
  ],
  // Reincarnated as a Sword / Tenken
  [
    "reincarnated as a sword",
    "tenken",
    "tensei shitara ken deshita",
  ],
  // The Asterisk War
  [
    "the asterisk war",
    "asterisk war",
    "gakusen toshi asterisk",
  ],
  // Combatants Will Be Dispatched
  [
    "combatants will be dispatched",
    "sentoin hakenshimasu",
  ],
  // 7th Time Loop
  [
    "7th time loop",
    "7th time loop the villainess enjoys a carefree life",
    "loop 7 kaime no akuyaku reijou wa",
  ],
  // Sound! Euphonium / Hibike! Euphonium
  [
    "sound euphonium",
    "hibike euphonium",
  ],
  // Kino no Tabi / Kino's Journey
  [
    "kinos journey",
    "kino no tabi",
  ],
  // The Beginning After The End
  [
    "the beginning after the end",
    "tbate",
  ],
  // Secrets of the Silent Witch
  [
    "secrets of the silent witch",
    "silent witch",
  ],
  // Sentenced to Be a Hero
  [
    "sentenced to be a hero",
    "yuusha kei ni shosu",
  ],
];

export const aliasLookupMap = new Map<string, string[]>();
for (const cluster of KNOWN_LIGHT_NOVEL_ALIAS_CLUSTERS) {
  const normCluster = cluster.map((s) => normalizeTitleForMatch(s)).filter(Boolean);
  for (const item of normCluster) {
    const existing = aliasLookupMap.get(item) || [];
    const others = normCluster.filter((x) => x !== item);
    aliasLookupMap.set(item, Array.from(new Set([...existing, ...others])));
  }
}

export function seriesEligibility(seriesTitle: string) {
  const series = normalizeTitleForMatch(seriesTitle);
  const names = new Set([series, ...(aliasLookupMap.get(series) ?? [])]);
  const namespace = /\b(?:year|season|part|pt)\s*(?:\d+|[ivx]+)\b/;
  const scope = series.match(namespace);
  if (scope) {
    const base = series.slice(0, scope.index).trim();
    const suffix = series.slice(scope.index);
    for (const alias of aliasLookupMap.get(base) ?? []) names.add(alias + " " + suffix);
  }
  return (label: string, sourceSeries?: string) => {
    if (sourceSeries && !names.has(normalizeTitleForMatch(sourceSeries))) return false;
    const text = label.replace(/\.epub$/i, "").replace(/[-_–—]/g, " ");
    let marker = text.search(/(?:\b(?:vol(?:ume)?|book|bk|v)\.?\s*(?:\d|[ivx]+\b)|#\s*\d)/i);
    if (marker < 0 && /\.epub$/i.test(label)) {
      marker = label.search(/(?:\s+-\s*\d+(?:\.\d+)?(?:\s|-)|\b\d+(?:\.\d+)?\.epub$)/i);
    }
    const prefix = normalizeTitleForMatch(marker < 0 ? text : text.slice(0, marker));
    if (!prefix || names.has(prefix)) return true;
    const local = prefix.match(namespace);
    if (local) {
      const base = prefix.slice(0, local.index).trim();
      if (scope) return !base && prefix === scope[0];
      return !base || names.has(base);
    }
    if (marker >= 0) return /^\d+$/.test(prefix);
    return !aliasLookupMap.has(prefix) && !DISTINCT_SPINOFF_MARKERS.some(re => re.test(prefix) && !re.test(series));
  };
}

export const DISTINCT_SPINOFF_MARKERS: RegExp[] = [
  /\bprogressive\b/i,
  /\balternative\b/i,
  /\bgun gale online\b/i,
  /\bsword oratoria\b/i,
  /\bmagian company\b/i,
  /\bex\b/i,
  /\bclovers? regret\b/i,
  /\bgaiden\b/i,
  /\bside stor(?:y|ies)\b/i,
  /\bshort stor(?:y|ies)\b/i,
  /\bafter stor(?:y|ies)\b/i,
  /\ban explosion on this wonderful world\b/i,
  /\bparchment and wolf\b/i,
  /\bnt\b/i,
  /\bgt\b/i,
  /\bss\b/i,
  /\bfamilia chronicle\b/i,
  /\bminor myths and legends\b/i,
  /\b(?:otome games are tough (?:for )?us|tough (?:for )?us too|for us\s*too|us too|marie route)\b/i,
  // Derivative companion books that carry the parent's name but are their own work.
  /\b(?:ill|i ll|i will) do anything to become a librarian\b/i,
  /\bcompanion (?:book|volume)\b/i,
  /\bcolou?r (?:book|illustrations?)\b/i,
];

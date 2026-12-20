/**
 * The research harness's tool surface: tool definitions and the pure helpers
 * behind them. Free of Gecko and Zotero imports so it runs under plain Node.
 *
 * The harness exposes only these tools. Permissions live in which tools exist,
 * not in prompts, so nothing else this plugin can do is reachable over MCP.
 */

export const HARNESS_TOOL_NAMES = [
  "search_library",
  "add_by_doi",
  "get_item",
  "get_pdf_path",
  "add_to_collection",
  "get_source_frontmatter",
  "fetch_pdf_via_libkey",
] as const;

export type HarnessToolName = (typeof HARNESS_TOOL_NAMES)[number];

export function isHarnessTool(name: unknown): name is HarnessToolName {
  return (HARNESS_TOOL_NAMES as readonly unknown[]).includes(name);
}

/** A failure the caller should see as a tool error (MCP `isError: true`), not a crash. */
export class ToolError extends Error {
  /** A stable name for the failure, e.g. `timeout`, so callers can tell failures apart without parsing the message. */
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

const readOnly = { annotations: { readOnlyHint: true } };

export const HARNESS_TOOL_DEFINITIONS = [
  {
    name: "search_library",
    ...readOnly,
    description:
      "Search the user's Zotero library. With `doi`, returns every item in the library (trash excluded) whose DOI matches, " +
      "each with whether it has a PDF; there can be more than one, e.g. an item saved from the browser next to one added by DOI. " +
      "With `q`, searches title, creator and year. Give exactly one of `doi` or `q`.",
    inputSchema: {
      type: "object",
      properties: {
        doi: { type: "string", description: "A DOI, bare (10.xxxx/...) or as a doi.org URL" },
        q: { type: "string", description: "Words to match in title, creator or year" },
        limit: { type: "number", description: "Maximum results for `q` (default 20, at most 100)" },
      },
    },
  },
  {
    name: "add_by_doi",
    description:
      "Add a paper to Zotero by DOI, using Zotero's own metadata lookup. Zotero attaches an open-access PDF when it finds one; " +
      "paywalled PDFs are never fetched, and then the item is left without a PDF and `pdf` is null. " +
      "If the library already has the DOI, nothing is added and the existing items are returned (status `exists`).",
    inputSchema: {
      type: "object",
      properties: {
        doi: { type: "string", description: "A DOI, bare (10.xxxx/...) or as a doi.org URL" },
      },
      required: ["doi"],
    },
  },
  {
    name: "get_item",
    ...readOnly,
    description:
      "Get one Zotero item's full metadata by item key: type, title, creators, date, venue, identifiers (DOI, PMID, PMCID), " +
      "abstract, the collections it is in, and its attachments.",
    inputSchema: {
      type: "object",
      properties: {
        itemKey: { type: "string", description: "The item's 8-character key" },
      },
      required: ["itemKey"],
    },
  },
  {
    name: "get_pdf_path",
    ...readOnly,
    description:
      "Get the local file path of an item's PDF: the first PDF, in Zotero's own ranking, whose file is on this computer. " +
      "Takes a regular item's key or a PDF attachment's key. `pdf` is null when there is none.",
    inputSchema: {
      type: "object",
      properties: {
        itemKey: { type: "string", description: "The item's or the PDF attachment's 8-character key" },
      },
      required: ["itemKey"],
    },
  },
  {
    name: "add_to_collection",
    description:
      "Add items to an existing Zotero collection, named by key or by exact name. Never creates a collection: " +
      "a collection that doesn't exist, or a name that matches more than one, is an error. " +
      "If any item key is unknown, nothing is added.",
    inputSchema: {
      type: "object",
      properties: {
        itemKeys: { type: "array", items: { type: "string" }, description: "Keys of the items to add" },
        collection: { type: "string", description: "The collection's 8-character key or its exact name" },
      },
      required: ["itemKeys", "collection"],
    },
  },
  {
    name: "get_source_frontmatter",
    ...readOnly,
    description:
      "Get a source note's bibliographic frontmatter and filename for a Zotero item, computed from the item: " +
      "`frontmatter` holds zotero_key, doi, title, authors, year, journal and pdf, in the template's order. " +
      "Paste it as is, never retyping a field; add design and design_note after journal, and set pdf's version. " +
      "`filename` is the note's name, <firstauthor><year>-<zotero_key>.md. pdf.attachment_key is the PDF get_pdf_path returns.",
    inputSchema: {
      type: "object",
      properties: {
        itemKey: { type: "string", description: "The regular item's 8-character key" },
      },
      required: ["itemKey"],
    },
  },
  {
    name: "fetch_pdf_via_libkey",
    description:
      "Fetch a paywalled PDF through UBC's LibKey link and attach it to an existing Zotero item, so no second item is made. " +
      "Opens a visible Zotero window, where the user may need to sign in to OpenAthens or clear a bot check, and waits up to 3 minutes for a PDF. " +
      "The PDF is kept only if the item's DOI appears on its first pages; otherwise it is moved to the trash. " +
      "Returns `pdf` (attachmentKey, path) with status `attached`, or `exists` if the item already has a PDF; `formatPageSkipped` says whether LibKey's format-choice page was passed. " +
      "Errors carry a `code`: no_doi, timeout, window_closed, fetch_failed, not_pdf, unreadable, doi_mismatch, viewer_unavailable, not_regular_item; nothing is attached after any of them.",
    inputSchema: {
      type: "object",
      properties: {
        itemKey: { type: "string", description: "The regular item's 8-character key" },
      },
      required: ["itemKey"],
    },
  },
];

const DOI_PATTERN = /10\.\d{4,9}\/\S+/;

/** Drops trailing sentence punctuation, and a closing bracket only when it is unbalanced. */
function trimDoiEnd(doi: string): string {
  let out = doi;
  for (;;) {
    const last = out.at(-1) ?? "";
    if (/[.,;:"']/.test(last)) {
      out = out.slice(0, -1);
      continue;
    }
    const open = { ")": "(", "]": "[", "}": "{", ">": "<" }[last];
    if (open && out.split(open).length <= out.split(last).length - 1) {
      out = out.slice(0, -1);
      continue;
    }
    return out;
  }
}

/**
 * The DOI in `input`, lower-cased for comparison (DOIs are case-insensitive),
 * or null if there is none. Accepts a bare DOI, `doi:` prefixes and doi.org
 * URLs (their query and fragment dropped); trailing sentence punctuation and
 * unbalanced closing brackets are dropped.
 */
export function normalizeDoi(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      text = url.pathname;
    } catch {
      // not a URL after all
    }
  }
  try {
    text = decodeURIComponent(text);
  } catch {
    // not URL-encoded
  }
  const match = text.match(DOI_PATTERN);
  if (!match) return null;
  const doi = trimDoiEnd(match[0]);
  return doi.length > match[0].indexOf("/") + 1 ? doi.toLowerCase() : null;
}

/**
 * Identifiers Zotero keeps in the Extra field as `Key: value` lines
 * (PMID, PMCID, and DOI for item types without a DOI field).
 */
export function idsFromExtra(extra: unknown): { DOI?: string; PMID?: string; PMCID?: string } {
  const ids: { DOI?: string; PMID?: string; PMCID?: string } = {};
  if (typeof extra !== "string") return ids;
  for (const line of extra.split(/\r?\n/)) {
    const m = line.match(/^\s*(DOI|PMID|PMCID)\s*:\s*(\S+)/i);
    if (!m) continue;
    const key = m[1].toUpperCase() as "DOI" | "PMID" | "PMCID";
    if (ids[key]) continue;
    if (key === "DOI") {
      const doi = normalizeDoi(line.slice(line.indexOf(":") + 1));
      if (doi) ids.DOI = doi;
    } else if (key === "PMCID") {
      ids.PMCID = m[2].toUpperCase().startsWith("PMC") ? m[2].toUpperCase() : `PMC${m[2]}`;
    } else if (/^\d+$/.test(m[2])) {
      ids.PMID = m[2];
    }
  }
  return ids;
}

/** The item's DOI, normalized: the DOI field if set, else a `DOI:` line in Extra. */
export function itemDoi(doiField: unknown, extra: unknown): string | null {
  return normalizeDoi(doiField) ?? idsFromExtra(extra).DOI ?? null;
}

export interface CollectionInfo {
  key: string;
  name: string;
  /** Names from the top level down, e.g. "Thesis / Chapter 2". */
  path: string;
}

/**
 * Finds the collection `ref` names: a key first, then an exact name, then a
 * name differing only in case. Throws ToolError when there is no such
 * collection or the name is ambiguous; never suggests creating one.
 */
export function resolveCollection(collections: CollectionInfo[], ref: unknown): CollectionInfo {
  if (typeof ref !== "string" || !ref.trim()) {
    throw new ToolError("collection is required: a collection key or its exact name");
  }
  const wanted = ref.trim();
  const byKey = collections.find((c) => c.key === wanted);
  if (byKey) return byKey;
  let matches = collections.filter((c) => c.name === wanted);
  if (!matches.length) matches = collections.filter((c) => c.name.toLowerCase() === wanted.toLowerCase());
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const list = matches.map((c) => `${c.key} (${c.path})`).join(", ");
    throw new ToolError(`More than one collection is named "${wanted}": ${list}. Pass the key instead.`);
  }
  throw new ToolError(
    `Collection not found: "${wanted}". This tool doesn't create collections; create it in Zotero first.`,
  );
}

/** The year in a Zotero date string, or "" (e.g. "2023-05-01", "May 2023", "2023"; never one with a leading 0). */
export function yearOf(date: unknown): string {
  if (typeof date !== "string") return "";
  return date.match(/\b([1-9]\d{3})\b/)?.[1] ?? "";
}

/** A creator as Zotero's getCreatorsJSON gives it: two-field, or single-field (`name`, e.g. an institution). */
export interface CreatorJSON {
  creatorType: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

/**
 * The creators a source note lists as `authors`: those of the item type's
 * primary creator type (authors, for an article), else its editors, else its
 * contributors, the same fallback Zotero uses for its "Creator" column.
 */
export function bibCreators(creators: CreatorJSON[], primaryType: string): CreatorJSON[] {
  for (const type of [primaryType, "editor", "contributor"]) {
    const found = creators.filter((c) => c.creatorType === type);
    if (found.length) return found;
  }
  return [];
}

/** A creator as the note writes it: "Last, First", or the single-field name. */
export function creatorName(c: CreatorJSON): string {
  if (c.name !== undefined) return c.name.trim();
  const last = (c.lastName ?? "").trim();
  const first = (c.firstName ?? "").trim();
  return last && first ? `${last}, ${first}` : last || first;
}

// Letters NFKD doesn't split into an ASCII base and a mark.
const ASCII_FOLD: Record<string, string> = {
  ß: "ss", ẞ: "ss", æ: "ae", Æ: "ae", œ: "oe", Œ: "oe", ø: "o", Ø: "o", ł: "l", Ł: "l",
  đ: "d", Đ: "d", ð: "d", Ð: "d", þ: "th", Þ: "th", ı: "i", ħ: "h", Ħ: "h",
};

/** `text` in lowercase ASCII letters only: accents folded (`Müller` → `muller`), everything else dropped. */
export function asciiLetters(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[ßẞæÆœŒøØłŁđĐðÐþÞıħĦ]/g, (ch) => ASCII_FOLD[ch])
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

/** Used when the item has no creator, or the name has no ASCII letter. */
export const NO_AUTHOR = "anon";

/**
 * The filename's <firstauthor>: the creator's last name in lowercase ASCII
 * letters (`van der Berg` → `vanderberg`). For a single-field creator (an
 * institution) the first word's letters, at most 20.
 */
export function filenameAuthor(c: CreatorJSON | undefined): string {
  if (!c) return NO_AUTHOR;
  const slug =
    c.name !== undefined
      ? asciiLetters(c.name.trim().split(/\s+/)[0] ?? "").slice(0, 20)
      : asciiLetters(c.lastName || c.firstName || "");
  return slug || NO_AUTHOR;
}

/**
 * A YAML double-quoted string. JSON's escapes are YAML's, but JSON leaves DEL,
 * C1 controls, line/paragraph separators and noncharacters raw, which YAML
 * rejects or reads as line breaks; those are escaped too.
 */
function yamlQuoted(value: string): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Plain when that is unambiguous YAML for this string; otherwise double-quoted. */
export function yamlScalar(value: string | null): string {
  if (value === null || value === "") return "null";
  const plain =
    /^\p{L}(?:[\p{L}\p{N} .,()'\/\-–]*[\p{L}\p{N}.)])?$/u.test(value) &&
    !/^(?:null|true|false|yes|no|on|off|y|n)$/i.test(value);
  const doi = /^10\.\d{4,9}\/[A-Za-z0-9._\-()\/;<>]+$/.test(value);
  return plain || doi ? value : yamlQuoted(value);
}

/** A Zotero key, quoted when YAML could read it as anything but a string (`23456789`, `234567E2`). */
export function yamlKey(key: string | null): string {
  if (key === null || key === "") return "null";
  const plain =
    /^[A-Za-z0-9]+$/.test(key) &&
    /[A-Za-z]/.test(key) &&
    !/^\d*[eE]\d+$/.test(key) &&
    !/^0[xob]/i.test(key) &&
    !/^(?:null|true|false|yes|no|on|off|y|n)$/i.test(key);
  return plain ? key : yamlQuoted(key);
}

export interface SourceItem {
  key: string;
  doi: string | null;
  title: string;
  creators: CreatorJSON[];
  /** The item type's primary creator type, e.g. "author". */
  primaryCreatorType: string;
  /** Zotero's `date` field. */
  date: string;
  journal: string;
  /** The PDF page cites point into: get_pdf_path's choice, or null. */
  pdfAttachmentKey: string | null;
}

/**
 * A source note's bibliographic frontmatter lines (the template's order) and
 * its filename. The year comes from one value, so the two always agree: the
 * date's year, or `nd` in the filename and `year: null` without one.
 */
export function sourceFrontmatter(item: SourceItem): { filename: string; frontmatter: string } {
  const authors = bibCreators(item.creators, item.primaryCreatorType).filter((c) => creatorName(c));
  const year = yearOf(item.date);
  const filename = `${filenameAuthor(authors[0])}${year || "nd"}-${item.key}.md`;
  const names = authors.map(creatorName);
  const lines = [
    `zotero_key: ${yamlKey(item.key)}`,
    `doi: ${yamlScalar(item.doi)}`,
    `title: ${yamlScalar(item.title.trim())}`,
    names.length ? "authors:" : "authors: []",
    ...names.map((n) => `  - ${yamlScalar(n)}`),
    `year: ${year || "null"}`,
    `journal: ${yamlScalar(item.journal.trim())}`,
    `pdf: {attachment_key: ${yamlKey(item.pdfAttachmentKey)}, version: null}`,
  ];
  return { filename, frontmatter: lines.join("\n") + "\n" };
}

/** Coerces the `itemKeys` argument (an array, or one key or a JSON array as a string) to keys. */
export function coerceKeys(value: unknown): string[] {
  let raw: unknown = value;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text.startsWith("[")) {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = [text];
      }
    } else {
      raw = text ? text.split(/[\s,]+/) : [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((k) => String(k).trim()).filter(Boolean))];
}

/** The text payload of a tool result. */
export function toolResult(value: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

// fetch_pdf_via_libkey helpers

export const LIBKEY_LIBRARY_ID = 498;

/** The libkey.io landing page for a DOI: each `/`-separated segment encoded, the slashes kept. */
export function libkeyUrl(doi: string): string {
  const path = doi
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `https://libkey.io/libraries/${LIBKEY_LIBRARY_ID}/${path}`;
}

/** Whether `pageUrl` is a LibKey page of our library. */
export function isLibkeyPage(pageUrl: string): boolean {
  try {
    const page = new URL(pageUrl);
    return page.origin === "https://libkey.io" && page.pathname.startsWith(`/libraries/${LIBKEY_LIBRARY_ID}/`);
  } catch {
    return false;
  }
}

/**
 * The address behind the "Download PDF" button of LibKey's format-choice page,
 * or null if `pageUrl` isn't that page or the link isn't there yet. The button
 * opens a new window (target=_blank), which Zotero's viewer hands to the
 * system browser, so the tool loads this address in the viewer instead.
 */
export function libkeyPdfLink(pageUrl: string, href: string | null | undefined): string | null {
  if (!isLibkeyPage(pageUrl) || !href) return null;
  const page = new URL(pageUrl);
  const pdfPath = new RegExp(`^/libraries/${LIBKEY_LIBRARY_ID}/articles/\\d+/full-text-file$`);
  // The PDF address itself is no format page: a "#" there must not loop back to it.
  if (pdfPath.test(page.pathname)) return null;
  let link: URL;
  try {
    link = new URL(href, page.href);
  } catch {
    return null;
  }
  // Rebuilt from the path alone: no credentials, query or fragment carried over.
  return link.origin === "https://libkey.io" && pdfPath.test(link.pathname) ? `https://libkey.io${link.pathname}` : null;
}

/**
 * The hrefs of the format page's "Download PDF" buttons (`a.article-pdf-option`),
 * in page order, found in the page's serialized HTML. The viewer runs LibKey in
 * a content process, so the tool reads the page as HTML through Zotero's
 * PageData actor rather than as a DOM. Check each with libkeyPdfLink.
 */
export function libkeyPdfHrefs(html: string | null | undefined): string[] {
  if (!html) return [];
  const visible = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, "");
  const hrefs: string[] = [];
  for (const tag of visible.match(/<a(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi) ?? []) {
    const attrs = new Map<string, string>();
    for (const m of tag.matchAll(/\s([^\s=>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const name = m[1].toLowerCase();
      if (!attrs.has(name)) attrs.set(name, (m[2] ?? m[3]).replace(/&amp;/g, "&"));
    }
    if ((attrs.get("class") ?? "").split(/\s+/).includes("article-pdf-option") && attrs.get("href")) {
      hrefs.push(attrs.get("href")!);
    }
  }
  return hrefs;
}

/** PDF text renders some hyphens as Unicode look-alikes, and hides zero-width characters. */
const DOI_TEXT_HYPHENS = /[\u2010\u2011\u2012\u2013\u2014\u2212]/g;
const DOI_TEXT_INVISIBLES = /[\u00ad\u200b\u200c\u200d\ufeff]/g;

/** Between two characters of a DOI, PDF text may break the line, add spaces, or hyphenate at a line end. */
const DOI_TEXT_GAP = "(?:\\s+|-[^\\S\\r\\n]*[\\r\\n]\\s*)?";

/**
 * Whether a DOI appears in text extracted from a PDF: case-insensitive, with
 * Unicode hyphens folded to "-", zero-width characters dropped, and line
 * breaks, spaces or a line-end hyphenation ("drug-\npo") allowed inside it.
 * No digit may come right before it, nor a letter or digit right after, so
 * 10.1000/abc doesn't match 10.1000/abc1.
 */
export function doiInText(doi: string, text: string): boolean {
  if (!doi) return false;
  const normalised = text.replace(DOI_TEXT_HYPHENS, "-").replace(DOI_TEXT_INVISIBLES, "");
  const body = [...doi].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(DOI_TEXT_GAP);
  return new RegExp(`(?<!\\d)${body}(?![\\p{L}\\d])`, "iu").test(normalised);
}

/**
 * Why Zotero's `BrowserRequest.downloadPDFViaViewer(url, path, options)`, an
 * internal function this tool relies on, can't be used, or null if it can.
 * Zotero 10.0.10 defines it with three parameters.
 */
export function viewerApiProblem(fn: unknown): string | null {
  if (typeof fn !== "function") return "Zotero.BrowserRequest.downloadPDFViaViewer is missing.";
  if (fn.length < 2) {
    return `Zotero.BrowserRequest.downloadPDFViaViewer takes ${fn.length} parameter(s), not (url, path); its signature changed.`;
  }
  return null;
}

export type ViewerFailure = "timeout" | "closed" | "other";

/** Classifies a BrowserRequest.downloadPDFViaViewer rejection from Zotero 10's viewer. */
export function viewerFailure(error: unknown): ViewerFailure {
  let message: string;
  if (typeof error === "object" && error !== null) {
    const { message: candidate } = error as { message?: unknown };
    message = typeof candidate === "string" ? candidate : String(error);
  } else {
    message = String(error);
  }
  if (/timed out/i.test(message)) return "timeout";
  if (/closed the viewer/i.test(message)) return "closed";
  return "other";
}

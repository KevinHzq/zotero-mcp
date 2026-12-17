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
] as const;

export type HarnessToolName = (typeof HARNESS_TOOL_NAMES)[number];

export function isHarnessTool(name: unknown): name is HarnessToolName {
  return (HARNESS_TOOL_NAMES as readonly unknown[]).includes(name);
}

/** A failure the caller should see as a tool error (MCP `isError: true`), not a crash. */
export class ToolError extends Error {}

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

/** The year in a Zotero date string, or "" (e.g. "2023-05-01", "May 2023", "2023"). */
export function yearOf(date: unknown): string {
  if (typeof date !== "string") return "";
  return date.match(/\b(\d{4})\b/)?.[1] ?? "";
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

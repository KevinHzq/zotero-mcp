/**
 * The research harness's Zotero tools, run inside Zotero. Tool
 * definitions and pure helpers live in ./shapes; this file only talks to
 * Zotero. Everything works on the user's own library.
 */
import { runSerializedWrite } from "../deferredNotifierCommitter";
import {
  ToolError,
  coerceKeys,
  idsFromExtra,
  itemDoi,
  normalizeDoi,
  resolveCollection,
  sourceFrontmatter,
  toolResult,
  yearOf,
  type CollectionInfo,
  type HarnessToolName,
} from "./shapes";

const PDF = "application/pdf";

function libraryID(): number {
  return Zotero.Libraries.userLibraryID;
}

function field(item: any, name: string): string {
  try {
    return item.getField(name) || "";
  } catch {
    return ""; // not a field of this item type
  }
}

async function itemByKey(key: unknown): Promise<any> {
  if (typeof key !== "string" || !key.trim()) throw new ToolError("itemKey is required");
  const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID(), key.trim());
  // Trashing an item leaves its attachments' own `deleted` false, so check the parent too.
  if (!item || item.deleted || item.parentItem?.deleted) {
    throw new ToolError(`No item with key ${key.trim()} in the library (trash excluded).`);
  }
  return item;
}

/**
 * The item's PDF attachments in Zotero's own ranking (getBestAttachments,
 * the order "Open PDF" uses), trashed ones dropped, each with its local path
 * when the file is on this computer.
 */
async function rankedPdfs(item: any): Promise<Array<{ attachmentKey: string; path: string | null }>> {
  const attachments: any[] = await item.getBestAttachments();
  const pdfs = [];
  for (const att of attachments) {
    if (att.deleted || att.attachmentContentType !== PDF) continue;
    const path = (await att.fileExists()) ? att.getFilePath() : null;
    pdfs.push({ attachmentKey: att.key, path: path || null });
  }
  return pdfs;
}

/** The short form search results and add_by_doi report. */
async function summary(item: any) {
  const pdfs = await rankedPdfs(item);
  return {
    itemKey: item.key,
    title: field(item, "title"),
    firstCreator: field(item, "firstCreator"),
    year: yearOf(field(item, "date")),
    DOI: itemDoi(field(item, "DOI"), field(item, "extra")),
    hasPdf: pdfs.some((p) => p.path !== null),
    pdfs,
  };
}

/** Regular, non-trashed items whose DOI (field or Extra) equals `doi`, oldest first. */
async function itemsWithDoi(doi: string): Promise<any[]> {
  const ids = new Set<number>();
  // `contains` is a case-insensitive LIKE; matches are checked exactly below.
  for (const condition of ["DOI", "extra"]) {
    const search = new Zotero.Search();
    (search as any).libraryID = libraryID();
    search.addCondition(condition as any, "contains", doi);
    for (const id of await search.search()) ids.add(id);
  }
  const items: any[] = ids.size ? await Zotero.Items.getAsync([...ids]) : [];
  return items
    .filter((i) => i.isRegularItem() && !i.deleted)
    .filter((i) => itemDoi(field(i, "DOI"), field(i, "extra")) === doi)
    .sort((a, b) => String(a.dateAdded).localeCompare(String(b.dateAdded)));
}

async function searchLibrary(args: any) {
  const hasDoi = args?.doi !== undefined && args?.doi !== null && String(args.doi).trim() !== "";
  const hasQ = typeof args?.q === "string" && args.q.trim() !== "";
  if (hasDoi === hasQ) throw new ToolError("Give exactly one of doi or q.");
  if (hasDoi) {
    const doi = normalizeDoi(args.doi);
    if (!doi) throw new ToolError(`Not a DOI: ${JSON.stringify(args.doi)}`);
    const items = await itemsWithDoi(doi);
    return { doi, count: items.length, items: await Promise.all(items.map(summary)) };
  }
  const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 20), 1), 100);
  const search = new Zotero.Search();
  (search as any).libraryID = libraryID();
  search.addCondition("quicksearch-titleCreatorYear" as any, "contains", args.q.trim());
  const ids = await search.search();
  const items = (ids.length ? await Zotero.Items.getAsync(ids) : []).filter(
    (i: any) => i.isRegularItem() && !i.deleted,
  );
  const shown = items.slice(0, limit);
  return { q: args.q.trim(), count: items.length, truncated: items.length > shown.length, items: await Promise.all(shown.map(summary)) };
}

async function addByDoi(args: any) {
  const doi = normalizeDoi(args?.doi);
  if (!doi) throw new ToolError(`Not a DOI: ${JSON.stringify(args?.doi)}`);

  const existing = await itemsWithDoi(doi);
  if (existing.length) {
    return {
      doi,
      status: "exists",
      message: "The library already has this DOI; nothing was added.",
      items: await Promise.all(existing.map(summary)),
    };
  }

  const translate = new (Zotero as any).Translate.Search();
  translate.setIdentifier({ DOI: doi });
  const translators = await translate.getTranslators();
  if (!translators?.length) throw new ToolError(`Zotero has no translator for DOI ${doi}.`);
  translate.setTranslator(translators);
  let newItems: any[];
  try {
    newItems = await translate.translate({ libraryID: libraryID(), collections: false, saveAttachments: true });
  } catch (error) {
    throw new ToolError(`Zotero couldn't resolve DOI ${doi}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const item = newItems?.find((i: any) => i.isRegularItem());
  if (!item) throw new ToolError(`Zotero couldn't resolve DOI ${doi}: no item returned.`);

  // Import saves only open-access PDFs it finds on the way; "Find Available
  // PDF" also tries the DOI landing page and URL. Neither sees a browser login.
  let pdf = (await rankedPdfs(item)).find((p) => p.path !== null) ?? null;
  if (!pdf) {
    try {
      await (Zotero as any).Attachments.addAvailableFile(item);
    } catch (error) {
      ztoolkit.log(`[Harness] Find Available PDF failed for ${item.key}: ${error}`, "warn");
    }
    pdf = (await rankedPdfs(item)).find((p) => p.path !== null) ?? null;
  }

  return {
    doi,
    status: "imported",
    item: await summary(item),
    pdf,
    message: pdf
      ? "Added, with an open-access PDF."
      : "Added without a PDF: Zotero found no open-access PDF. A paywalled PDF has to be saved from the browser.",
  };
}

async function getItem(args: any) {
  const item = await itemByKey(args?.itemKey);
  if (!item.isRegularItem()) throw new ToolError(`${item.key} is an attachment or note, not a regular item.`);
  const json = item.toJSON();
  // Not bibliographic, and `relations` can be long.
  for (const key of ["key", "version", "relations", "collections", "deleted"]) delete json[key];

  const collections = [];
  for (const id of item.getCollections()) {
    const c = Zotero.Collections.get(id) as any;
    if (c && !c.deleted) collections.push({ key: c.key, name: c.name });
  }

  const attachments = [];
  for (const id of item.getAttachments()) {
    const att = Zotero.Items.get(id) as any;
    if (!att || att.deleted) continue;
    // No URL: publisher links can carry signed access tokens.
    attachments.push({
      attachmentKey: att.key,
      title: field(att, "title"),
      contentType: att.attachmentContentType || "",
      fileOnDisk: att.isFileAttachment() ? await att.fileExists() : false,
    });
  }

  const extraIds = idsFromExtra(field(item, "extra"));
  return {
    itemKey: item.key,
    ...json,
    ids: {
      DOI: itemDoi(field(item, "DOI"), field(item, "extra")),
      PMID: extraIds.PMID ?? null,
      PMCID: extraIds.PMCID ?? null,
    },
    year: yearOf(field(item, "date")),
    collections,
    attachments,
    hasPdf: (await rankedPdfs(item)).some((p) => p.path !== null),
  };
}

async function getPdfPath(args: any) {
  const item = await itemByKey(args?.itemKey);
  if (item.isAttachment()) {
    if (item.attachmentContentType !== PDF) throw new ToolError(`${item.key} is an attachment but not a PDF.`);
    const path = (await item.fileExists()) ? item.getFilePath() : null;
    return {
      itemKey: item.parentKey || item.key,
      pdf: path ? { attachmentKey: item.key, path } : null,
      ...(path ? {} : { message: "The PDF's file isn't on this computer." }),
    };
  }
  if (!item.isRegularItem()) throw new ToolError(`${item.key} is a note, not an item or a PDF.`);
  const pdfs = await rankedPdfs(item);
  const pdf = pdfs.find((p) => p.path !== null) ?? null;
  return {
    itemKey: item.key,
    pdf,
    ...(pdf
      ? {}
      : { message: pdfs.length ? "The item's PDFs aren't on this computer." : "The item has no PDF attachment." }),
  };
}

/** A field or its type-specific equivalent (a case's caseName for title, a patent's issueDate for date). */
function mappedField(item: any, name: string, unformatted = false): string {
  try {
    return item.getField(name, unformatted, true) || "";
  } catch {
    return "";
  }
}

/** The venue a source note calls `journal`: the publication title or its equivalent for the item type. */
function venue(item: any): string {
  // Base-mapped: proceedingsTitle, bookTitle etc. map to publicationTitle.
  return mappedField(item, "publicationTitle") || mappedField(item, "repository");
}

async function getSourceFrontmatter(args: any) {
  const item = await itemByKey(args?.itemKey);
  if (!item.isRegularItem()) throw new ToolError(`${item.key} is an attachment or note, not a regular item.`);
  const primaryID = Zotero.CreatorTypes.getPrimaryIDForType(item.itemTypeID);
  const pdf = (await rankedPdfs(item)).find((p) => p.path !== null) ?? null;
  return {
    itemKey: item.key,
    ...sourceFrontmatter({
      key: item.key,
      doi: itemDoi(field(item, "DOI"), field(item, "extra")),
      title: mappedField(item, "title"),
      creators: item.getCreatorsJSON(),
      primaryCreatorType: primaryID ? Zotero.CreatorTypes.getName(primaryID) : "author",
      // Unformatted, Zotero's multipart date leads with its parsed SQL date
      // ("2023-05-01 May 1, 2023"), so yearOf reads the year Zotero parsed.
      date: mappedField(item, "date", true),
      journal: venue(item),
      pdfAttachmentKey: pdf?.attachmentKey ?? null,
    }),
    ...(pdf ? {} : { message: "No PDF on this computer, so pdf.attachment_key is null." }),
  };
}

function libraryCollections(): CollectionInfo[] {
  const all = (Zotero.Collections.getByLibrary(libraryID(), true) as any[]).filter((c) => !c.deleted);
  const byID = new Map(all.map((c) => [c.id, c]));
  const pathOf = (c: any): string => {
    const names = [c.name];
    for (let p = byID.get(c.parentID); p; p = byID.get(p.parentID)) names.unshift(p.name);
    return names.join(" / ");
  };
  return all.map((c) => ({ key: c.key, name: c.name, path: pathOf(c) }));
}

async function addToCollection(args: any) {
  const keys = coerceKeys(args?.itemKeys);
  if (!keys.length) throw new ToolError("itemKeys is required, e.g. [\"ABCD1234\"]");
  const target = resolveCollection(libraryCollections(), args?.collection);
  const collection = Zotero.Collections.getByLibraryAndKey(libraryID(), target.key) as any;

  const items = [];
  const notFound = [];
  for (const key of keys) {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID(), key);
    if (!item || item.deleted || !item.isRegularItem()) notFound.push(key);
    else items.push(item);
  }
  if (notFound.length) {
    throw new ToolError(`Nothing was added: no regular item with key ${notFound.join(", ")} (trash excluded).`);
  }

  const added: string[] = [];
  const alreadyIn: string[] = [];
  const toAdd = items.filter((item) => {
    if (!item.inCollection(collection.id)) return true;
    alreadyIn.push(item.key);
    return false;
  });
  // One transaction: all of them are added or none.
  await Zotero.DB.executeTransaction(async () => {
    for (const item of toAdd) {
      item.addToCollection(collection.id);
      await item.save();
    }
  });
  added.push(...toAdd.map((item) => item.key));
  return { collection: { key: target.key, name: target.name, path: target.path }, added, alreadyIn };
}

const HANDLERS: Record<HarnessToolName, (args: any) => Promise<unknown>> = {
  search_library: searchLibrary,
  add_by_doi: (args) => runSerializedWrite(() => addByDoi(args)),
  get_item: getItem,
  get_pdf_path: getPdfPath,
  add_to_collection: (args) => runSerializedWrite(() => addToCollection(args)),
  get_source_frontmatter: getSourceFrontmatter,
};

/** Runs a harness tool; the MCP `tools/call` result, with `isError` set on failure. */
export async function callHarnessTool(name: HarnessToolName, args: unknown) {
  try {
    return toolResult(await HANDLERS[name](args ?? {}));
  } catch (error) {
    if (error instanceof ToolError) return toolResult({ error: error.message }, true);
    ztoolkit.log(`[Harness] ${name} failed: ${error}`, "error");
    return toolResult({ error: `Internal error in ${name}: ${error instanceof Error ? error.message : String(error)}` }, true);
  }
}

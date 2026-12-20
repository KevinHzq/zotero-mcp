/**
 * The research harness's Zotero tools, run inside Zotero. Tool
 * definitions and pure helpers live in ./shapes; this file only talks to
 * Zotero. Everything works on the user's own library.
 */
import { runSerializedWrite } from "../deferredNotifierCommitter";
import {
  ToolError,
  coerceKeys,
  doiInText,
  idsFromExtra,
  itemDoi,
  isLibkeyPage,
  libkeyPdfHrefs,
  libkeyPdfLink,
  libkeyUrl,
  normalizeDoi,
  resolveCollection,
  sourceFrontmatter,
  toolResult,
  viewerApiProblem,
  viewerFailure,
  yearOf,
  type CollectionInfo,
  type HarnessToolName,
} from "./shapes";

const PDF = "application/pdf";

declare const IOUtils: any;
declare const PathUtils: any;
declare const Services: any;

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
      : "Added without a PDF: Zotero found no open-access PDF. For a paywalled one, try fetch_pdf_via_libkey.",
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

/** How many of a fetched PDF's first pages must show the item's DOI. */
const DOI_CHECK_PAGES = 3;

/**
 * How long the LibKey window waits for a PDF. Zotero's own default (60 s) is
 * too short for an OpenAthens sign-in with Duo. Hermes waits 300 s for a tool.
 */
const LIBKEY_TIMEOUT_MS = 180_000;

/**
 * While the viewer for `url` is open, sends it past LibKey's format-choice
 * page: LibKey shows that page unless a format was remembered in the last
 * 24 hours, and its "Download PDF" button would open the system browser.
 * Each format page is followed once. `skipped` says whether any was.
 */
function skipLibkeyFormatPage(url: string): { stop: () => void; skipped: () => boolean } {
  // Each PDF link is followed once: if LibKey sends the viewer back to the
  // format page, it waits for the person rather than reloading in a loop.
  const followedLinks = new Set<string>();
  let busy = false;
  let stopped = false;
  const check = async () => {
    for (const win of Services.wm.getEnumerator("zotero:basicViewer")) {
      if (win.viewerOriginalURI !== url) continue;
      const browser = win.document.querySelector("browser");
      const page = browser?.browsingContext?.currentWindowGlobal;
      // The URL of the very document the actor will read, not the browser's,
      // which can lag behind during a navigation.
      const pageUrl = page?.documentURI?.spec ?? "";
      if (!page || !isLibkeyPage(pageUrl)) continue;
      // LibKey runs in a content process, out of the parent's DOM reach;
      // Zotero's PageData actor serializes the page for us.
      const html = await page.getActor("PageData").sendQuery("documentHTML");
      if (stopped || browser.browsingContext?.currentWindowGlobal !== page || page.documentURI?.spec !== pageUrl) return;
      const link = libkeyPdfHrefs(html)
        .map((href) => libkeyPdfLink(pageUrl, href))
        .find((l): l is string => l !== null);
      if (!link || followedLinks.has(link)) continue;
      const principal = page.documentPrincipal;
      if (!principal || principal.isSystemPrincipal) continue;
      ztoolkit.log(`[Harness] LibKey format page; loading ${link} in the viewer`);
      // Loaded as a click on the LibKey page would be, with that page's
      // principal, but in this viewer instead of the system browser.
      browser.loadURI(Services.io.newURI(link), { triggeringPrincipal: principal });
      followedLinks.add(link);
      return;
    }
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    check()
      .catch((error) => {
        // Closing the viewer on success aborts a query in flight; that's no fault.
        if (!stopped) ztoolkit.log(`[Harness] Watching the LibKey viewer failed: ${error}`, "warn");
      })
      .finally(() => {
        busy = false;
      });
  }, 500);
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    skipped: () => followedLinks.size > 0,
  };
}

/** One LibKey window at a time; the wait for a sign-in can take minutes. */
let libkeyTail: Promise<void> = Promise.resolve();

function oneLibkeyFetchAtATime<T>(operation: () => Promise<T>): Promise<T> {
  const run = libkeyTail.then(operation);
  libkeyTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** The item, its DOI and any PDF already on disk; throws if the item can't take a fetched PDF. */
async function checkTarget(itemKey: unknown) {
  const item = await itemByKey(itemKey);
  if (!item.isRegularItem()) {
    throw new ToolError(`${item.key} is an attachment or note, not a regular item.`, "not_regular_item");
  }
  const doi = itemDoi(field(item, "DOI"), field(item, "extra"));
  if (!doi) {
    throw new ToolError(`Item ${item.key} has no DOI, so LibKey can't look it up. Nothing was attached.`, "no_doi");
  }
  const existing = (await rankedPdfs(item)).find((p) => p.path !== null) ?? null;
  return { item, doi, existing };
}

function alreadyHasPdf(item: any, doi: string, pdf: unknown) {
  return {
    itemKey: item.key,
    doi,
    status: "exists",
    pdf,
    message: "The item already has a PDF on this computer; nothing was fetched.",
  };
}

/**
 * Fetches a paywalled PDF through UBC's LibKey link in a visible Zotero
 * window and attaches it to the existing item, so no second item is made.
 * The window uses Zotero's own cookie store: the user signs in to
 * OpenAthens, or clears a bot check, there when asked. Nothing stays
 * attached unless the PDF's first pages show the item's DOI. Only the
 * Zotero writes at the end hold the plugin's write queue.
 */
async function fetchPdfViaLibkey(args: any) {
  const first = await checkTarget(args?.itemKey);
  if (first.existing) return alreadyHasPdf(first.item, first.doi, first.existing);
  const doi = first.doi;

  const browserRequest = (Zotero as any).BrowserRequest;
  const problem = viewerApiProblem(browserRequest?.downloadPDFViaViewer);
  if (problem) {
    throw new ToolError(`This Zotero can't fetch through LibKey: ${problem} Nothing was attached.`, "viewer_unavailable");
  }

  let formatPageSkipped = false;
  const tmpPath = PathUtils.join(Zotero.getTempDirectory().path, `harness-libkey-${first.item.key}-${Date.now()}.pdf`);
  try {
    try {
      // Opens a visible window and resolves once a PDF response arrives. The
      // viewer reads its timeout from this pref synchronously when called, so
      // it is raised only for that moment and other Zotero requests keep theirs.
      const url = libkeyUrl(doi);
      const savedTimeout = Zotero.Prefs.get("browserRequest.timeout");
      let download: Promise<unknown>;
      Zotero.Prefs.set("browserRequest.timeout", LIBKEY_TIMEOUT_MS);
      try {
        download = browserRequest.downloadPDFViaViewer(url, tmpPath);
      } finally {
        if (savedTimeout === undefined) Zotero.Prefs.clear("browserRequest.timeout");
        else Zotero.Prefs.set("browserRequest.timeout", savedTimeout);
      }
      const watcher = skipLibkeyFormatPage(url);
      try {
        await download;
      } finally {
        watcher.stop();
        formatPageSkipped = watcher.skipped();
      }
    } catch (error) {
      const kind = viewerFailure(error);
      if (kind === "timeout") {
        throw new ToolError(
          `No PDF arrived from LibKey for ${doi} within ${LIBKEY_TIMEOUT_MS / 1000} s ` +
            `(sign-in not finished, a page waiting for a click, or no UBC access). Nothing was attached.`,
          "timeout",
        );
      }
      if (kind === "closed") {
        throw new ToolError(
          `The LibKey window was closed before a PDF arrived for ${doi}. Nothing was attached.`,
          "window_closed",
        );
      }
      throw new ToolError(
        `Fetching ${doi} through LibKey failed: ${(error as any)?.message || String(error)}. Nothing was attached.`,
        "fetch_failed",
      );
    }
    const result = await runSerializedWrite(() => attachFetchedPdf(args?.itemKey, tmpPath));
    return { ...result, formatPageSkipped };
  } finally {
    try {
      await IOUtils.remove(tmpPath, { ignoreAbsent: true });
    } catch (error) {
      ztoolkit.log(`[Harness] Couldn't delete ${tmpPath}: ${error}`, "warn");
    }
  }
}

/** Imports the fetched file onto the item, keeping it only if it is a readable PDF that shows the DOI. */
async function attachFetchedPdf(itemKey: unknown, tmpPath: string) {
  // The wait can take minutes: the item may have been trashed, got a PDF or
  // a new DOI meanwhile, so the PDF is checked against the item as it is now.
  const { item, doi, existing } = await checkTarget(itemKey);
  if (existing) return alreadyHasPdf(item, doi, existing);

  const attachment = await (Zotero as any).Attachments.importFromFile({
    file: tmpPath,
    parentItemID: item.id,
    fileBaseName: (Zotero as any).Attachments.getFileBaseNameFromItem(item),
  });
  const reject = async (code: string, why: string) => {
    attachment.deleted = true;
    await attachment.saveTx();
    throw new ToolError(`${why} It was moved to the Zotero trash; nothing is attached.`, code);
  };
  if (attachment.attachmentContentType !== PDF) {
    await reject("not_pdf", `What LibKey returned for ${doi} isn't a PDF (${attachment.attachmentContentType || "unknown type"}).`);
  }
  let text: string;
  try {
    text = (await (Zotero as any).PDFWorker.getFullText(attachment.id, DOI_CHECK_PAGES))?.text ?? "";
  } catch (error) {
    ztoolkit.log(`[Harness] Couldn't read the text of ${attachment.key}: ${error}`, "warn");
    return await reject("unreadable", `The file LibKey returned for ${doi} couldn't be read as a PDF.`);
  }
  if (!doiInText(doi, text)) {
    await reject(
      "doi_mismatch",
      `The PDF LibKey returned doesn't show ${doi} on its first ${DOI_CHECK_PAGES} pages, so it may be another paper.`,
    );
  }

  return {
    itemKey: item.key,
    doi,
    status: "attached",
    pdf: { attachmentKey: attachment.key, path: attachment.getFilePath() },
    message: "Fetched through LibKey and attached to the existing item.",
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
  fetch_pdf_via_libkey: (args) => oneLibkeyFetchAtATime(() => fetchPdfViaLibkey(args)),
};

/** Runs a harness tool; the MCP `tools/call` result, with `isError` set on failure. */
export async function callHarnessTool(name: HarnessToolName, args: unknown) {
  try {
    return toolResult(await HANDLERS[name](args ?? {}));
  } catch (error) {
    if (error instanceof ToolError) {
      return toolResult({ error: error.message, ...(error.code ? { code: error.code } : {}) }, true);
    }
    ztoolkit.log(`[Harness] ${name} failed: ${error}`, "error");
    return toolResult({ error: `Internal error in ${name}: ${error instanceof Error ? error.message : String(error)}` }, true);
  }
}

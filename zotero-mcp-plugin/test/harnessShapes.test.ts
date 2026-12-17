import { expect } from "chai";
import { readFileSync } from "node:fs";
import {
  HARNESS_TOOL_DEFINITIONS,
  HARNESS_TOOL_NAMES,
  ToolError,
  coerceKeys,
  idsFromExtra,
  isHarnessTool,
  itemDoi,
  normalizeDoi,
  resolveCollection,
  toolResult,
  yearOf,
  type CollectionInfo,
} from "../src/modules/harness/shapes.ts";

describe("harness tool surface", function () {
  it("defines exactly the spec's tools", function () {
    expect(HARNESS_TOOL_DEFINITIONS.map((t) => t.name)).to.deep.equal([...HARNESS_TOOL_NAMES]);
    expect([...HARNESS_TOOL_NAMES].sort()).to.deep.equal(
      ["add_by_doi", "add_to_collection", "get_item", "get_pdf_path", "search_library"],
    );
  });

  it("marks only the read tools read-only", function () {
    const readOnly = HARNESS_TOOL_DEFINITIONS.filter((t: any) => t.annotations?.readOnlyHint).map((t) => t.name);
    expect(readOnly.sort()).to.deep.equal(["get_item", "get_pdf_path", "search_library"]);
  });

  it("rejects every upstream tool name", function () {
    for (const name of ["get_item_details", "add_by_identifier", "trash_item", "write_item", "semantic_search", "get_content"]) {
      expect(isHarnessTool(name), name).to.equal(false);
    }
    expect(isHarnessTool("add_by_doi")).to.equal(true);
  });
});

describe("normalizeDoi", function () {
  it("accepts bare DOIs, prefixes and doi.org URLs, lower-cased", function () {
    expect(normalizeDoi("10.1016/J.NURPRA.2024.105217")).to.equal("10.1016/j.nurpra.2024.105217");
    expect(normalizeDoi("doi:10.3389/fpsyt.2023.1336040")).to.equal("10.3389/fpsyt.2023.1336040");
    expect(normalizeDoi("https://doi.org/10.3389/fpsyt.2023.1336040")).to.equal("10.3389/fpsyt.2023.1336040");
    expect(normalizeDoi("https://dx.doi.org/10.1000%2Fabc")).to.equal("10.1000/abc");
  });

  it("drops trailing punctuation", function () {
    expect(normalizeDoi("see 10.1000/xyz123.")).to.equal("10.1000/xyz123");
    expect(normalizeDoi("(10.1000/xyz123)")).to.equal("10.1000/xyz123");
  });

  it("keeps parentheses inside a DOI, even at the end", function () {
    expect(normalizeDoi("10.1016/S0140-6736(20)30183-5")).to.equal("10.1016/s0140-6736(20)30183-5");
    expect(normalizeDoi("10.1000/abc(2)")).to.equal("10.1000/abc(2)");
    expect(normalizeDoi("(see 10.1000/abc(2))")).to.equal("10.1000/abc(2)");
  });

  it("drops a doi.org URL's query and fragment", function () {
    expect(normalizeDoi("https://doi.org/10.1038/nature12373?utm_source=email")).to.equal("10.1038/nature12373");
    expect(normalizeDoi("https://doi.org/10.1038/nature12373#refs")).to.equal("10.1038/nature12373");
  });

  it("needs a suffix after the slash", function () {
    expect(normalizeDoi("10.1000/.")).to.equal(null);
  });

  it("returns null for anything without a DOI", function () {
    expect(normalizeDoi("not a doi")).to.equal(null);
    expect(normalizeDoi("PMID: 31452104")).to.equal(null);
    expect(normalizeDoi(undefined)).to.equal(null);
    expect(normalizeDoi(42)).to.equal(null);
  });
});

describe("idsFromExtra", function () {
  it("reads PMID, PMCID and DOI lines", function () {
    expect(idsFromExtra("PMID: 31452104\nPMCID: PMC6712345\nDOI: 10.1000/ABC")).to.deep.equal({
      PMID: "31452104",
      PMCID: "PMC6712345",
      DOI: "10.1000/abc",
    });
  });

  it("adds the PMC prefix and keeps the first of repeated keys", function () {
    expect(idsFromExtra("PMCID: 6712345\nPMID: 1\nPMID: 2")).to.deep.equal({ PMCID: "PMC6712345", PMID: "1" });
  });

  it("reads a DOI line with a prefix or a trailing note, and skips a non-numeric PMID", function () {
    expect(idsFromExtra("DOI: doi:10.1000/X\nPMID: pending")).to.deep.equal({ DOI: "10.1000/x" });
    expect(idsFromExtra("DOI: 10.1000/x (publisher)")).to.deep.equal({ DOI: "10.1000/x" });
  });

  it("ignores other lines and non-strings", function () {
    expect(idsFromExtra("Citation Key: smith2020\ntex.note: PMID 5")).to.deep.equal({});
    expect(idsFromExtra(null)).to.deep.equal({});
  });
});

describe("itemDoi", function () {
  it("prefers the DOI field, then Extra", function () {
    expect(itemDoi("10.1000/A", "DOI: 10.1000/b")).to.equal("10.1000/a");
    expect(itemDoi("", "DOI: 10.1000/B")).to.equal("10.1000/b");
    expect(itemDoi("", "")).to.equal(null);
  });
});

describe("resolveCollection", function () {
  const collections: CollectionInfo[] = [
    { key: "AAAA1111", name: "Thesis", path: "Thesis" },
    { key: "BBBB2222", name: "Methods", path: "Thesis / Methods" },
    { key: "CCCC3333", name: "Methods", path: "Grant / Methods" },
    { key: "DDDD4444", name: "Reading list", path: "Reading list" },
  ];

  it("finds by key, then exact name, then case-insensitive name", function () {
    expect(resolveCollection(collections, "BBBB2222").key).to.equal("BBBB2222");
    expect(resolveCollection(collections, "Thesis").key).to.equal("AAAA1111");
    expect(resolveCollection(collections, " reading LIST ").key).to.equal("DDDD4444");
  });

  it("reports a missing collection without creating one", function () {
    expect(() => resolveCollection(collections, "New topic"))
      .to.throw(ToolError, /Collection not found: "New topic"\. This tool doesn't create collections/);
  });

  it("reports an ambiguous name with each match's key and path", function () {
    expect(() => resolveCollection(collections, "Methods"))
      .to.throw(ToolError, /BBBB2222 \(Thesis \/ Methods\), CCCC3333 \(Grant \/ Methods\)/);
  });

  it("requires a collection", function () {
    expect(() => resolveCollection(collections, "")).to.throw(ToolError, /collection is required/);
    expect(() => resolveCollection(collections, undefined)).to.throw(ToolError);
  });
});

describe("yearOf", function () {
  it("finds a four-digit year", function () {
    expect(yearOf("2023-05-01")).to.equal("2023");
    expect(yearOf("May 2023")).to.equal("2023");
    expect(yearOf("")).to.equal("");
    expect(yearOf(undefined)).to.equal("");
  });
});

describe("coerceKeys", function () {
  it("accepts arrays, JSON arrays, and separated strings, without duplicates", function () {
    expect(coerceKeys(["A", " B ", "A"])).to.deep.equal(["A", "B"]);
    expect(coerceKeys('["A","B"]')).to.deep.equal(["A", "B"]);
    expect(coerceKeys("A, B C")).to.deep.equal(["A", "B", "C"]);
    expect(coerceKeys("")).to.deep.equal([]);
    expect(coerceKeys(undefined)).to.deep.equal([]);
  });
});

describe("toolResult", function () {
  it("wraps JSON as text, flagging errors", function () {
    expect(toolResult({ a: 1 })).to.deep.equal({ content: [{ type: "text", text: '{\n  "a": 1\n}' }] });
    expect(toolResult({ error: "x" }, true).isError).to.equal(true);
  });
});

// StreamableMCPServer can't load under plain Node (Gecko imports), so this
// guards the routing by its source: an upstream merge that brings back the
// old dispatcher or tool list fails here.
describe("MCP server routing", function () {
  const source = readFileSync(new URL("../src/modules/streamableMCPServer.ts", import.meta.url), "utf8");
  const body = (name: string) => {
    const start = source.indexOf(`  private ${name}(`);
    const asyncStart = source.indexOf(`  private async ${name}(`);
    const at = start >= 0 ? start : asyncStart;
    expect(at, name).to.be.greaterThan(-1);
    return source.slice(at, source.indexOf("\n  }\n", at));
  };

  it("lists only the harness tools", function () {
    expect(body("getRuntimeTools").replace(/\s+/g, " ")).to.match(/\{ return HARNESS_TOOL_DEFINITIONS;$/);
  });

  it("calls only the harness tools", function () {
    const call = body("handleToolCall");
    expect(call).to.match(/if \(!isHarnessTool\(name\)\) \{\s+return this\.createError\(request\.id \?\? null, -32602/);
    expect(call).to.match(/return this\.createResponse\(request\.id \?\? null, await callHarnessTool\(name, args\)\);/);
    expect(call).not.to.match(/getToolRegistry|switch \(name\)/);
  });
});

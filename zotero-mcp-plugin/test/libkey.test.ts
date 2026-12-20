import { expect } from "chai";
import {
  LIBKEY_LIBRARY_ID,
  doiInText,
  ToolError,
  libkeyPdfHrefs,
  libkeyPdfLink,
  libkeyUrl,
  viewerApiProblem,
  viewerFailure,
} from "../src/modules/harness/shapes.ts";

describe("libkeyUrl", function () {
  it("builds the library URL, keeping the DOI's slashes literal", function () {
    expect(LIBKEY_LIBRARY_ID).to.equal(498);
    expect(libkeyUrl("10.1176/appi.ajp.2020.20010001")).to.equal(
      "https://libkey.io/libraries/498/10.1176/appi.ajp.2020.20010001",
    );
  });

  it("encodes :, <, > and ; but keeps / ( )", function () {
    expect(
      libkeyUrl("10.1002/(sici)1097-0258(19980430)17:8<857::aid-sim777>3.0.co;2-e"),
    ).to.equal(
      "https://libkey.io/libraries/498/10.1002/(sici)1097-0258(19980430)17%3A8%3C857%3A%3Aaid-sim777%3E3.0.co%3B2-e",
    );
  });
});

describe("doiInText", function () {
  it("matches case-insensitively and ignores trailing punctuation", function () {
    expect(doiInText("10.1000/abc", "DOI: 10.1000/ABC.")).to.equal(true);
  });

  it("rejects a match glued to a following digit", function () {
    expect(doiInText("10.1000/abc", "see 10.1000/abc1")).to.equal(false);
  });

  it("matches across a line break inside a doi.org URL", function () {
    expect(
      doiInText("10.1176/appi.ajp.2020.20010001", "https://doi.org/10.1176/appi.ajp.\n2020.20010001"),
    ).to.equal(true);
  });

  it("undoes a line-end hyphenation, including CRLF", function () {
    expect(doiInText("10.1016/j.drugpo.2021.103456", "10.1016/j.drug-\npo.2021.103456")).to.equal(true);
    expect(doiInText("10.1016/j.drugpo.2021.103456", "10.1016/j.drug-\r\npo.2021.103456")).to.equal(true);
  });

  it("folds Unicode hyphens to ASCII", function () {
    expect(doiInText("10.1000/a-b", "10.1000/a\u2010b")).to.equal(true);
  });

  it("matches across a plain space or newline, with no hyphen", function () {
    expect(doiInText("10.1000/abc", "10.1000/ abc")).to.equal(true);
    expect(doiInText("10.1000/abc", "10.1000/\nabc")).to.equal(true);
  });

  it("rejects a match preceded by a digit", function () {
    expect(doiInText("10.1000/abc", "110.1000/abc")).to.equal(false);
  });

  it("tries every occurrence, not just the first", function () {
    expect(doiInText("10.1000/abc", "10.1000/abc1 and 10.1000/abc")).to.equal(true);
  });

  it("matches when a word follows on the same line or the next", function () {
    expect(doiInText("10.1176/appi.ajp.2020.20010001", "doi.org/10.1176/appi.ajp.2020.20010001 Received May 2020")).to.equal(true);
    expect(doiInText("10.1176/appi.ajp.2020.20010001", "DOI 10.1176/appi.ajp.2020.20010001\nAccepted")).to.equal(true);
  });

  it("matches DOIs with regex metacharacters", function () {
    const doi = "10.1002/(sici)1097-0258(19980430)17:8<857::aid-sim777>3.0.co;2-e";
    expect(doiInText(doi, `doi: ${doi.toUpperCase()} Copyright`)).to.equal(true);
    expect(doiInText("10.1000/a+b", "10.1000/aab")).to.equal(false);
    expect(doiInText("10.1000/a.b", "10.1000/axb")).to.equal(false);
  });

  it("rejects text with no DOI or another paper's DOI", function () {
    expect(doiInText("10.1000/abc", "")).to.equal(false);
    expect(doiInText("10.1000/abc", "https://doi.org/10.1000/abd")).to.equal(false);
  });

  it("is false for an empty DOI", function () {
    expect(doiInText("", "10.1000/abc")).to.equal(false);
  });
});

describe("viewerFailure", function () {
  it("classifies Zotero 10's viewer download errors", function () {
    expect(viewerFailure("BrowserRequest: Viewer PDF download timed out after 60000ms")).to.equal("timeout");
    expect(viewerFailure(new Error("BrowserRequest: User closed the viewer"))).to.equal("closed");
  });

  it("reads the message off a plain object", function () {
    expect(viewerFailure({ message: "BrowserRequest: User closed the viewer" })).to.equal("closed");
    expect(viewerFailure({ message: "BrowserRequest: Viewer PDF download timed out after 60000ms" })).to.equal(
      "timeout",
    );
  });

  it("falls back to other for anything else", function () {
    expect(viewerFailure(undefined)).to.equal("other");
    expect(viewerFailure("BrowserRequest: something else")).to.equal("other");
  });
});

describe("viewerApiProblem", function () {
  it("accepts Zotero 10's (url, path, options) function", function () {
    expect(viewerApiProblem(async function (_url: string, _path: string, _options: unknown) {})).to.equal(null);
  });

  it("names a missing function or a changed signature", function () {
    expect(viewerApiProblem(undefined)).to.match(/missing/);
    expect(viewerApiProblem(async function (_url: string) {})).to.match(/signature changed/);
  });
});

describe("ToolError", function () {
  it("carries an optional code", function () {
    expect(new ToolError("no PDF", "timeout").code).to.equal("timeout");
    expect(new ToolError("plain").code).to.equal(undefined);
    expect(new ToolError("plain")).to.be.instanceOf(Error);
  });
});

describe("libkeyPdfLink", function () {
  const page = "https://libkey.io/libraries/498/10.1097/ADM.0000000000000828";

  it("resolves the format page's Download PDF link", function () {
    expect(libkeyPdfLink(page, "/libraries/498/articles/467755657/full-text-file")).to.equal(
      "https://libkey.io/libraries/498/articles/467755657/full-text-file",
    );
  });

  it("ignores other pages and other links", function () {
    expect(libkeyPdfLink("https://journals.lww.com/x", "/libraries/498/articles/1/full-text-file")).to.equal(null);
    expect(libkeyPdfLink("https://libkey.io/libraries/499/10.1/x", "/libraries/499/articles/1/full-text-file")).to.equal(null);
    expect(libkeyPdfLink(page, "/libraries/498/articles/467755657/content-location")).to.equal(null);
    expect(libkeyPdfLink(page, "https://evil.example/libraries/498/articles/1/full-text-file")).to.equal(null);
    expect(libkeyPdfLink(page, null)).to.equal(null);
    expect(libkeyPdfLink("not a url", "/x")).to.equal(null);
    expect(libkeyPdfLink("http://libkey.io/libraries/498/10.1/x", "https://libkey.io/libraries/498/articles/1/full-text-file")).to.equal(null);
  });

  it("drops credentials, query and fragment from the link", function () {
    expect(libkeyPdfLink(page, "https://u:p@libkey.io/libraries/498/articles/7/full-text-file?x=1#y")).to.equal(
      "https://libkey.io/libraries/498/articles/7/full-text-file",
    );
  });
});

describe("libkeyPdfHrefs", function () {
  it("finds the Download PDF button's href in the format page's HTML", function () {
    const html =
      '<html><body><a href="/libraries/498/articles/467755657/content-location" class="article-link-option">Article</a>' +
      '<a id="ember12" class="ember-view article-pdf-option linking-options-a" target="_blank" ' +
      'href="/libraries/498/articles/467755657/full-text-file">Download PDF</a></body></html>';
    expect(libkeyPdfHrefs(html)).to.deep.equal(["/libraries/498/articles/467755657/full-text-file"]);
  });

  it("returns every button in order, so a placeholder can't hide the real one", function () {
    const html = '<a class="article-pdf-option" href="#">x</a><a class="article-pdf-option" href="/real">y</a>';
    expect(libkeyPdfHrefs(html)).to.deep.equal(["#", "/real"]);
  });

  it("ignores comments, scripts and templates, and look-alike attributes", function () {
    const html =
      '<!-- <a class="article-pdf-option" href="/c"> --><script>"<a class=\'article-pdf-option\' href=\'/s\'>"</script>' +
      '<template><a class="article-pdf-option" href="/t"></a></template>' +
      '<a data-x=\'class="article-pdf-option"\' class="other" href="/d">no</a>';
    expect(libkeyPdfHrefs(html)).to.deep.equal([]);
  });

  it("returns nothing when there is no such button", function () {
    expect(libkeyPdfHrefs('<a class="article-pdf-optional" href="/x">x</a>')).to.deep.equal([]);
    expect(libkeyPdfHrefs('<a class="article-pdf-option">no href</a>')).to.deep.equal([]);
    expect(libkeyPdfHrefs("")).to.deep.equal([]);
    expect(libkeyPdfHrefs(null)).to.deep.equal([]);
  });

  it("decodes &amp; and accepts single quotes", function () {
    expect(libkeyPdfHrefs("<a href='/a?x=1&amp;y=2' class='article-pdf-option'>")).to.deep.equal(["/a?x=1&y=2"]);
  });
});

describe("libkeyPdfLink on the PDF address itself", function () {
  it("does not treat the full-text-file page as a format page", function () {
    expect(libkeyPdfLink("https://libkey.io/libraries/498/articles/1/full-text-file", "#")).to.equal(null);
  });
});

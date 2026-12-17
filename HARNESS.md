# The research harness fork

This branch, `harness`, is a fork of [cookjohn/zotero-mcp](https://github.com/cookjohn/zotero-mcp) v1.7.0 (MIT) for [research_harness](https://github.com/KevinHzq/research_harness). That repo pins one release of it by URL and sha256; see its ADR 0005 for why the plugin lives here.

## What differs from upstream

- **Six tools, nothing else.** `tools/list` and `tools/call` serve only `search_library`, `add_by_doi`, `get_item`, `get_pdf_path`, `add_to_collection` and `get_source_frontmatter` ([`src/modules/harness/`](zotero-mcp-plugin/src/modules/harness/)). Upstream's other tools, its "Write Operations" and semantic-search switches, and tools other plugins register are unreachable over MCP. The harness grants permissions by which tools exist, not by prompts.
- **Behaviour the harness relies on.**
  - `search_library` by DOI returns every non-trashed item with that DOI (field or Extra), each with its PDFs in Zotero's own ranking and whether the file is on disk.
  - `add_by_doi` returns `exists` with the existing items rather than importing a duplicate. Otherwise it imports through Zotero's translators, runs "Find Available PDF" if no PDF came with the import, and reports `pdf` (path) or `null`.
  - `add_to_collection` never creates a collection: a missing or ambiguous one is an error, and an unknown item key adds nothing.
  - `get_source_frontmatter` returns a source note's bibliographic YAML (`zotero_key`, `doi`, `title`, `authors`, `year`, `journal`, `pdf`, in the template's order) and its filename `<firstauthor><year>-<zotero_key>.md`, so the model never types those fields. `authors` lists every creator of the item type's primary type (else editors, else contributors) as `Last, First`. `<firstauthor>` is the first one's last name in lowercase ASCII letters (`van der Berg` → `vanderberg`, `Müller` → `muller`); for an institution, its first word's letters, at most 20; `anon` when there is no creator or no ASCII letter. Filename and YAML take one year from `date`: no date gives `nd` and `year: null`. `pdf.attachment_key` is the PDF `get_pdf_path` picks; `pdf.version` is left `null` for the model.
  - No attachment URLs are returned, because publisher links can carry signed tokens.
  - Expected failures come back as MCP tool errors (`isError: true`) with a message, not JSON-RPC errors.
- **Its own add-on.** ID `zotero-research-harness@kevinhzq.github.io`, version 0.x, Zotero 10 only. At startup it forces remote access and semantic indexing off, since upstream settings share its preference prefix. Updates come from this branch's `update.json`, never from upstream. It serves on the same port as upstream (23120), so remove upstream's plugin before installing this one.

Upstream's code is otherwise left in place, unused, so upstream fixes can still be merged.

## Release

```bash
cd zotero-mcp-plugin && npm ci && npx mocha && npm run build
```

Then tag `harness-v<version>` and attach `.scaffold/build/zotero-mcp-research-harness.xpi` to a GitHub release. Bump `update.json`, and the pin in research_harness's `versions.toml`.

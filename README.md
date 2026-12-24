# Loupe MCP

Loupe is an MCP server that reads documents for AI agents. It turns PDFs, scans, photos and Office files into text, at one of two quality levels:

| Quality | How | Result |
|---|---|---|
| `fast` | Azure Document Intelligence, layout model | Markdown per page |
| `accurate` | Document Intelligence (high-resolution OCR), the PDF's text layer and form fields, and an image of the page, reconciled per page by a vision model | HTML per page; photos and drawings described, checkboxes, handwriting and strike-through marked |

Accepted inputs: PDF; JPEG, PNG, BMP, TIFF (multi-page), HEIC/HEIF; DOCX, DOCM, XLSX, PPTX; HTML. Types are detected by content, never by name.

Files come and go through an artifact service such as Lighttable: an agent passes a short-lived link to the artifact that holds the documents, reads the text page by page in context, or has all results written into another artifact. Loupe copies the documents itself, takes no uploads and hands out no downloads. Jobs run independently of the MCP connection, report progress per document, and continue on another replica if one restarts. One Loupe deployment serves many projects.

The full design is in [docs/CONCEPT.md](docs/CONCEPT.md).

## Tools

| Tool | Purpose |
|---|---|
| `submit` | Copies the documents behind a read link and starts a job over them at quality `fast` or `accurate`, optionally with a choice of files, a language hint and a page selection |
| `get_job` | Status, progress per document and page methods |
| `read_result` | Whole pages of one document's transcript, as many as fit into a window |
| `export_result` | Writes all results of a job and an overview into a new version of an artifact, through its upload link |
| `cancel_job` | Stops a job; documents already read stay readable |

A typical session, with the artifact service's own tools in between:

```text
(artifact service)  put scans/ into an artifact, get a read link
submit("https://lighttable.example.com/l/…", "accurate", language: "de")  → j_4fKq9…, 120 documents
get_job("j_4fKq9…", wait: 10)                                             → running, 37 of 120 succeeded
read_result("j_4fKq9…", "scans/contract.pdf")                             → pages 1–4
(artifact service)  create an artifact, get an upload link
export_result("j_4fKq9…", "https://lighttable.example.com/l/…")           → its address, 120 files
```

## Run locally (stdio)

Requires Node.js 24, pnpm, and an Azure Document Intelligence resource plus an Azure OpenAI deployment of a vision model.

```bash
pnpm install
cp .env.example .env.loupe   # add your endpoints and keys
node src/index.ts --env-file .env.loupe
```

Register it with Claude Code:

```bash
claude mcp add loupe -- node /path/to/loupe-mcp/src/index.ts --env-file /path/to/.env.loupe
```

In stdio mode, the store is `./.loupe/store`, and files stay on your machine: `submit` takes a `path` (a file or a directory) in place of a link, `export_result` a `directory` that is missing or empty. Set `LOUPE_ARTIFACT_HOSTS` to use links as well.

With Docker (the published image runs the HTTP transport by default), mount the directories Loupe should see:

```bash
docker run -i --rm --env-file .env.loupe -e LOUPE_TRANSPORT=stdio -e LOUPE_STORE_DIR=/tmp/store \
  -v "$PWD:/work" -w /work ghcr.io/coreprocess/loupe-mcp:0.2.0
```

## Deploy

Loupe runs as one shared container deployment, protected by Microsoft Entra ID (OAuth 2.1, MCP authorization spec): directly when the host is on a domain verified in the tenant, otherwise through Loupe's built-in authorization server, which signs users in at Entra (`LOUPE_AUTH=entra-broker`). See [docs/deployment.md](docs/deployment.md), the configuration reference in [docs/configuration.md](docs/configuration.md), and the Terraform module in [terraform/](terraform/).

## Development

```bash
pnpm lint && pnpm typecheck && pnpm test   # unit tests, no Docker
pnpm test:integration                       # Azurite, two replicas; needs Docker
```

The tests run against mocks of Document Intelligence, Azure OpenAI and the artifact service; test documents are generated.

## License

[MIT](LICENSE)

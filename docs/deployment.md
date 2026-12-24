# Deployment on Azure

Loupe runs as one deployment that several projects share. This guide uses the Terraform module in [`terraform/`](../terraform/) and Azure Container Apps. The same image runs anywhere that provides the environment variables.

## 1. Prerequisites

- A Container Apps environment. Loupe reaches no private data sources, only its store, the artifact service, Azure Document Intelligence, Azure OpenAI and Entra ID, so any environment works, including one that belongs to another application.
- An **artifact service** such as Lighttable, e.g. `https://lighttable.example.com`, that Loupe can reach. Documents and results only pass through it. If Loupe should call it on an internal address, name both (step 2).
- An **Azure Document Intelligence** resource, and an **Azure OpenAI** resource with a deployment of the vision model (default name `gpt-5.6-luna`). Both may be shared with other applications; their region or data zone decides where documents are processed.
- A **verified custom domain** for the Container App, e.g. `https://loupe.example.com`, either on the Container App's own ingress (with a managed certificate) or on a gateway in front. Requirements:
  - no response buffering (`/mcp` uses server-sent events);
  - idle timeouts of about 10 seconds are fine; a call may take up to 45 seconds in all.
- Permission to create Entra app registrations, and an Entra group for the people who may use Loupe.

## 2. Terraform

```hcl
module "loupe" {
  source = "github.com/coreprocess/loupe-mcp//terraform?ref=v0.2.0"

  name                         = "loupe-tst"
  resource_group_name          = "rg-shared-tst"
  location                     = "westeurope"
  container_app_environment_id = azurerm_container_app_environment.main.id
  public_url                   = "https://loupe.example.com"
  artifact_hosts               = ["https://lighttable.example.com"] # or "https://lighttable.example.com=http://lighttable.internal:8080"

  document_intelligence = { id = azurerm_cognitive_account.documents.id, endpoint = azurerm_cognitive_account.documents.endpoint }
  openai                = { id = azurerm_cognitive_account.openai.id, endpoint = azurerm_cognitive_account.openai.endpoint }
  vision_model          = "gpt-5.6-luna"

  users = [azuread_group.loupe_users.object_id]
}
```

The module creates:

- **A user-assigned identity for Loupe**, with *Cognitive Services User* on the Document Intelligence resource and *Cognitive Services OpenAI User* on the Azure OpenAI resource. No API keys are needed.
- **A private storage account** for the store, with a container that the identity gets *Storage Blob Data Contributor* on (that container only), and a lifecycle rule one day after the retention as the backstop behind Loupe's own deletion.
- **The Entra app registration** described in step 3.
- **The Container App**, with at least one replica, so open jobs keep running. More replicas share the jobs through the queue.

Point the custom domain at the `fqdn` output. Further settings (`LOUPE_ACCURATE_MAX_PAGES`, concurrency, limits) go into `settings`.

## 3. Entra ID

Choose the mode by the host name:

- **`LOUPE_AUTH=entra`** if the Loupe host is on a domain verified in your tenant. Entra issues the tokens. The Terraform module uses this mode.
- **`LOUPE_AUTH=entra-broker`** otherwise. No Claude client can change the `resource` parameter that Entra matches against the Application ID URI, so Loupe runs the OAuth flow itself and signs users in at Entra.

### Direct mode (`entra`)

The module applies this configuration. If you configure Entra by hand, the order and exactness matter:

1. **Set the access token version to 2 first.** Apps on v1 tokens cannot use custom HTTPS identifier URIs.
2. **Set the Application ID URI to exactly the MCP URL:** `https://loupe.example.com/mcp`, with no trailing slash, on a verified domain.
3. **Expose the scope `Loupe.Access`.** Clients request `https://loupe.example.com/mcp/Loupe.Access`.
4. **Add the app role** `Loupe.User`, the only one. Set *assignment required* on the enterprise application and assign groups.
5. **Add redirect URIs:**
   - `https://claude.ai/api/mcp/auth_callback` (web, for the claude.ai connector)
   - `http://localhost` and `http://127.0.0.1` (mobile and desktop, for Claude Code)
6. **Grant admin consent** for the scope.

**Applications without a user.** A service that runs unattended can sign in as itself. Allow *Applications* as member type of the app role, and assign the role to the service's service principal or managed identity (module: `applications`). The service requests a token for `<client ID of the app registration>/.default` and sends it as bearer token; no scope is involved.

### Broker mode (`entra-broker`)

1. **Add a web redirect URI** `https://loupe.example.com/oauth/callback`. No Application ID URI and no exposed scope are needed.
2. **Add the app role** `Loupe.User`, set *assignment required* and assign groups.
3. **Add a credential**, preferably a federated identity credential for Loupe's managed identity (issuer `https://login.microsoftonline.com/<tenant>/v2.0`, subject = the identity's principal ID, audience `api://AzureADTokenExchange`), and set `LOUPE_AUTH_ASSERTION_IDENTITY` to the identity's client ID. Alternatively set `LOUPE_AUTH_CLIENT_SECRET`.
4. **Grant admin consent** for `openid profile offline_access`.

Set `LOUPE_AUTH=entra-broker`, `LOUPE_AUTH_TENANT_ID`, `LOUPE_AUTH_CLIENT_ID`, `LOUPE_PUBLIC_URL` and `LOUPE_AUTH_SIGNING_KEY`, a random secret of at least 32 bytes that all replicas share. Loupe signs and seals its OAuth tokens with it; the other modes need no key.

## 4. Connect Claude

**claude.ai custom connector (recommended).** An organization admin adds a custom connector with:

- the URL `https://loupe.example.com/mcp`
- the client ID (Terraform output `client_id`)
- the client secret (output `connector_client_secret`)

Each user signs in once. The connector is then available in Claude Code on the web, in scheduled cloud tasks, and in local Claude Code when logged in with the claude.ai account.

**Claude Code without the connector:**

```bash
claude mcp add --transport http --client-id <client-id> --callback-port 8765 loupe https://loupe.example.com/mcp
```

**In broker mode** clients register themselves: `claude mcp add --transport http loupe https://loupe.example.com/mcp`.

**Files.** An agent needs the artifact service next to Loupe: it puts documents there, passes Loupe a read link, and gets results through an upload link. Loupe's own hostname needs no entry in the network allowlist of a cloud sandbox, because nothing but connector traffic goes there.

## 5. Operations

- **Audit log.** JSON lines on stdout (`stream: "audit"`): every tool call, with the artifact's ID and version, every document copied (name, bytes, SHA-256, detected type) and every document read. Links, document content and transcripts are never logged.
- **Retention.** Jobs expire with their documents and results after `LOUPE_RETENTION` (default 2 days); Loupe deletes them every 10 minutes, and the lifecycle rule one day later is the backstop.
- **Restarts.** A replica that stops hands its running jobs to another one. Only a job that is still copying its documents ends, as `failed` with `interrupted`, because links are never stored; agents submit it again.
- **Health.** `GET /healthz`.
- **Throughput.** `LOUPE_ANALYSIS_CONCURRENCY` and `LOUPE_VISION_CONCURRENCY` are per replica; keep their sum over all replicas within the rate limits of the Document Intelligence resource and the vision model deployment. Throttling is retried for up to 10 minutes per call.

## 6. Updating from 0.1

Version 0.2 takes documents from artifacts and exports results to them; uploads to Loupe and downloads from it are gone.

1. **Provide an artifact service** and set `LOUPE_ARTIFACT_HOSTS` (module: `artifact_hosts`). It is required for http; Loupe does not start without it.
2. **Rename the settings.** Loupe ignores the old names:

   | 0.1 | 0.2 |
   |---|---|
   | `LOUPE_SIGNING_KEY` | `LOUPE_AUTH_SIGNING_KEY`, only for `entra-broker` |
   | `LOUPE_UPLOAD_MAX_FILES` | `LOUPE_JOB_MAX_FILES` |
   | `LOUPE_UPLOAD_MAX_BYTES` | `LOUPE_JOB_MAX_BYTES` |
   | `LOUPE_URL_TTL` | none |

   **Keep the value of the signing key** in broker mode: with another one, everybody has to sign in again. Without `LOUPE_AUTH_SIGNING_KEY`, Loupe does not start in this mode. The other modes need no key any more.
3. **Terraform module:** remove `key_vault_id`. The module no longer needs a Key Vault and deletes the signing key it created there.
4. **Let open jobs finish before you update.** Their documents belong to uploads, which version 0.2 does not read, so what is still open fails. Results of finished jobs stay readable until they expire.
5. **Agents** no longer find `create_upload`, and `get_job` names no download address. They pass `submit` a read link and get all results with `export_result` ([Connect Claude](#4-connect-claude)).

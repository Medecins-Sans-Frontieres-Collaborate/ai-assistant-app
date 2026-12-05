# App-Layer Access Control — Agents & MCP Connectors (Option 2 implementation)

> **Scope note.** This document was originally agent-only. It now also covers **admin-authored MCP
> connectors**, which reuse the same canonical-key namespace, the same rules, the same local-admin
> delegation, and the same audit history. Storage prefixes and the `AGENT_ACCESS_*` env vars keep
> their original names deliberately — renaming them would require migrating live blobs and a
> coordinated env change for zero functional gain. The admin UI is titled "Access & Connectors".

**Status:** Implemented (v1) — flag-gated, off by default.
**Origin:** `docs/AGENT_PERMISSION_GRANULARITY_PROPOSAL.md` Option 2, with modifications agreed 2026-07-17.

---

## Trust model (read this first)

- **Azure project RBAC remains the outer gate.** App-layer rules only ever _further restrict_ what a
  user's own Azure RBAC already allows. They can never grant access Azure denies.
- The application is the trust boundary **only** for sub-project granularity within projects the user
  can already reach via their OBO token.
- **Admins are also bound by RBAC.** Global admins see agents through their _own_ OBO discovery
  (regional + office + custom sources) — there is no app-identity enumeration endpoint, and the
  production fail-closed policy (no app-identity fallback) is unchanged. A global admin can view or
  edit the rule for _any_ existing canonical key (agents they cannot discover show as
  "not discoverable by you" in the UI); authoring a _new_ rule through the UI requires the agent to
  appear in the admin's own discovery, while arbitrary keys remain supported via
  `PUT /api/agent-access/rules` directly. Note the discovery filter applies to admins' own
  `/api/agents` results too: an admin who restricts an agent without including themselves sees it
  flagged "not discoverable by you" yet can still edit its rule.
- **BYO agents are out of scope.** `byom-` custom-source models bypass this system entirely (they
  live outside app curation by design). The `/api/agents/browse` endpoint (BYO source browsing) is
  likewise not filtered in v1. In the other direction, prompt agents never appear in the BYO
  connect flow: `AgentSourceForm` filters `/api/agents` responses to entries whose `source` equals
  the validated resource path, so app-defined personas (source `prompt-agent`) and other discovery
  buckets are excluded from the connection's agent list and count.

## Storage layout

All blobs live in the **primary region's** storage account/container (same account as file uploads:
`AZURE_BLOB_STORAGE_NAME` + `AZURE_BLOB_STORAGE_CONTAINER`, falling back to
`AZURE_BLOB_STORAGE_IMAGE_CONTAINER` per the app-wide convention), under a reserved prefix that cannot
collide with user upload paths (`<userId-guid>/uploads/...`):

```
system/agent-access/config.json                          # delegation map (global-admin writable only)
system/agent-access/rules/<sha256(canonicalKey)>.json    # one rule file per agent
system/agent-access/history/<sha256(canonicalKey)>/<iso-ts>.json  # immutable audit copies
system/agent-access/prompt-agents/<id>.json              # app-defined prompt agents (see below)
system/agent-access/connectors/<id>.json                 # admin-authored MCP connectors (see below)
system/agent-access/guides/<id>.json                     # admin workflow guides — META only (see below)
system/agent-access/guide-payloads/<id>/<ref>.<json|jsonl>.gz  # immutable guide payload versions (body / entries)
system/agent-access/map-datasets/meta/<id>.json          # map dataset listing records (~500B)
system/agent-access/map-datasets/data/<id>.json          # map dataset payloads (up to ~1MB)
```

`connectors/` is a sibling of `rules/` for exactly the same reason as `prompt-agents/`, and shares
the skip-with-a-loud-error listing posture: one malformed connector blob must never take down the
ruleset that gates every Foundry invocation. `guides/` follows the same pattern.

### Guide payloads live outside the snapshot

The access snapshot re-downloads every listed record on every refresh, on
every replica. Guide payloads (a 100k-character style body, a 5,000-entry
glossary) therefore do NOT live in `guides/<id>.json`: that record is META
(name, kind, language pair, `payloadRef`, `payloadFormat`, `entryCount`) and
the payload sits in an immutable blob under `guide-payloads/<id>/`. A save
writes a NEW payload blob under a fresh ref (`If-None-Match: *`), then swaps
the meta under the client's `If-Match` — so a lost CAS race can never leave
the meta pointing at another writer's payload (the loser's blob is discarded).
Readers go through `hydrateGuide()` (lib/services/agentAccess/guidePayloadStore.ts),
which loads the blob through a per-replica byte-bounded LRU cache
(payloadCache.ts) keyed by blob name — immutable, so never revalidated.
Superseded versions are pruned once the version that replaced them is older
than a grace window, so a replica on a stale snapshot still finds the ref it
holds. Prose kinds are gzipped JSON; terminology entries are gzipped JSONL so a
corrupt line degrades alone. Records written before the split keep their
payload inline and still serve; the next admin save (or
`scripts/migrateGuidePayloads.ts`) migrates them. Map dataset data blobs use
the same cache with ETag revalidation (they are mutable CAS anchors).

**Map datasets deviate from the other entities in three documented ways.** (1) They are SPLIT into a
meta blob (listings) and a data blob (payload): a dataset can hold 2,000 map features (~1MB), and
both the ≤60s snapshot refresh and the admin listing download every blob under a prefix they read —
so datasets NEVER enter the `AgentAccessService` snapshot at all. Listings read `meta/` only; loads
read `data/` directly per request (an explicit user/admin action). Access needs nothing in the
snapshot because rules are entity-agnostic — a `map-dataset::<id>` rule rides the ordinary
fail-closed rules listing. (2) The CAS anchor is the DATA blob: its ETag is the If-Match token; the
meta blob is a derived projection rewritten unconditionally after each successful data write (a
failed meta write is logged loudly and self-heals on the next save — listings stale, loads
truthful). (3) History entries carry the META only — a ~1MB verbatim payload copy per save would be
a second store, not an audit trail.

`prompt-agents/` is deliberately a **sibling** of `rules/`, never nested under it: the rules listing
is fail-closed (any schema-invalid blob under `rules/` fails the whole ruleset load and denies all
Foundry invocations), so an alien blob type must never live there. The prompt-agents listing has the
**opposite** posture: a malformed/hand-placed persona blob is **skipped with a loud
`console.error`** (a dropped persona fails safe — it vanishes from discovery and its botId falls
through to vanilla chat), and the persona listing as a whole loads in an **independently-degradable
step** of the snapshot refresh — a persona-side storage failure keeps the previous personas
(last-known-good) while rules/config still refresh and enforce. A broken persona can therefore never
brick Foundry invocations or freeze rule propagation.

- **Canonical key** = `${source.trim().toLowerCase()}::${agentName.trim().toLowerCase()}`.
  ARM resource paths are case-insensitive to Azure but were compared as raw strings elsewhere in the
  app — rule matching MUST canonicalize both halves (lowercase + trim) to prevent case-variant
  bypass.
- **Writes MUST bypass `AzureBlobStorage.upload()`** (its same-byte-length dedupe silently drops
  writes — see `lib/services/backup/server/backupBlobStore.ts:18-24`) and use
  `getBlockBlobClient().upload(...)` with ETag conditions (`ifMatch` for updates,
  `ifNoneMatch: '*'` for creates). 412 → surface as a 409 conflict to the client. This mirrors the
  backup-manifest CAS pattern exactly.
- Every successful rule write also **attempts** to append an immutable history blob
  (`ifNoneMatch: '*'`) recording the full rule + `updatedBy` + timestamp — the audit/rollback trail.
  The append is **best-effort**: if it fails, the rule mutation still succeeds (200) and the failure
  is only logged (`[agent-access-admin] HISTORY WRITE FAILED`), so gaps are possible during storage
  incidents; a 412 on a history blob is treated as idempotent success (retry after a lost response).
  The structured audit log line always fires regardless. `config.json` (delegation map) changes
  write **no** history blob — they are traceable only via the `[agent-access-admin]` log line (and
  blob versioning, if enabled on the storage account).

### Rule file schema (zod-validated)

```jsonc
{
  "version": 1,
  "source": "/subscriptions/.../projects/x", // original casing preserved for display
  "agentName": "finance-bot",
  "access": {
    "type": "restricted", // "public" | "restricted"
    "allowDomains": ["example.com"], // matched against the part after '@' in session.user.mail
    "allowUsers": ["a@example.com"], // matched lowercased against session.user.mail
    "allowGroups": [], // SCAFFOLD ONLY — persisted, never evaluated (see below)
  },
  "updatedBy": "admin@example.com",
  "updatedAt": "2026-07-17T00:00:00Z",
}
```

### config.json schema

```jsonc
{
  "version": 1,
  "localAdmins": [
    { "email": "lead@example.com", "agentKeys": ["<canonicalKey>", "..."] },
  ],
  "updatedBy": "admin@example.com",
  "updatedAt": "2026-07-17T00:00:00Z",
}
```

## Evaluation semantics

`evaluateAccess(userMail, source, agentName)`:

1. No rule file for the canonical key → **allow** (deny-list semantics; the proposal's
   `defaultWhenUnmatched: allow`). An explicit `"type": "public"` rule is equivalent but documents
   intent.
2. `"type": "restricted"` → allow iff lowercased `userMail` is in `allowUsers` OR its domain is in
   `allowDomains`. Missing/undefined `session.user.mail` → **deny** for restricted agents.
3. `allowGroups` is stored but **never evaluated** in v1; a non-empty `allowGroups` on a matched
   rule logs a warning so admins notice it grants nothing yet.
4. **Unresolved source at invocation** (client omitted/invalid `agentSourcePath` and lazy discovery
   could not resolve it): if _any_ rule exists for that `agentName` under _any_ source, the user
   must satisfy **every** such rule; if none exist → allow. This closes the
   omit-the-source-path bypass.
5. **Rules unavailable** (blob read failure): serve the last-known-good in-memory ruleset. If the
   feature is enabled and there is no LKG (cold start + storage outage), **invocation is denied for
   all Foundry agents** (fail closed) and discovery passes through unfiltered (visibility-only
   surface; names may show but nothing is invocable). Break-glass: set
   `AGENT_ACCESS_CONTROL_ENABLED=false` and redeploy.

## Enforcement points (both, always)

1. **Discovery filter** — `app/api/agents/route.ts`, after the dedupe loop: drop agents the user
   fails `evaluateAccess` for (source is always known here). UX-level only.
2. **Invocation guard** — `lib/services/chat/pipeline/Middleware.ts`
   (`createCredentialMiddleware`): covers **every** agent invocation that can reach the agent
   execution path (`agentMode` + `model.agentId` — i.e. `foundry-`, `org-`, and `custom-` model ids
   alike, since those fields are client-controlled), not just the Foundry-classified subset.
   Foundry-classified agents are evaluated after `agentName`/`sourcePath`/endpoint resolution;
   other agent-mode invocations never resolve a verified source path and are evaluated under the
   unresolved-source semantics (`source: null`). A deny or `unavailable` decision blocks the
   invocation **in every environment** (an access denial is policy, not credential plumbing — it
   does not inherit the dev-mode leniency of the OBO fail-closed path). This is the security
   control: it re-checks on every invocation, so neither the 24h `userAgentEndpoints` trust-anchor
   cache nor the lazy discovery block can keep a revoked user invoking (max revocation latency =
   rules cache TTL).

Every allow/deny decision at the invocation guard emits a structured audit log line
(`agent-access-audit`: user mail, agentName, source, decision, reason).

## Caching & staleness

`AgentAccessService` is a per-process singleton: lists + fetches all rule blobs, TTL **60 seconds**,
keeps last-known-good on refresh failure. Admin writes invalidate the cache on the replica that
served the write; other replicas converge within the TTL. **Max cross-replica revocation latency ≈
60s.** (All existing caches in this app are per-process with no cross-replica invalidation; this
follows the same convention with a deliberately short TTL because it is a security control.)

Freshness by surface: `/api/agent-access/me` and the admin page's server gate answer from the same
≤60s snapshot; `GET /api/agent-access/rules` and `GET/PUT /api/agent-access/config` read storage
directly so the ETags they echo are always current for CAS editing. The client caches `/me` for
5 minutes (React Query `staleTime`), so a delegation change can take up to ~6 minutes to appear in
the Settings sidebar — harmless, since every server surface re-checks authorization itself. During
a cold-start storage outage, config-based local admins transiently lose adminship (the `/me`
response, the admin page, and the rules routes) until a refresh succeeds; `AGENT_ACCESS_ADMINS`
global admins are env-derived and unaffected.

## Admin identity

- **Global admins:** `AGENT_ACCESS_ADMINS` env var — comma-separated emails, matched lowercased +
  trimmed against `session.user.mail` (which is Graph `mail`, not UPN — populate the env var with
  `mail` values). Requires a redeploy to change; this is the bootstrap mechanism.
- **Local admins:** listed in `config.json` (`localAdmins`), editable only by global admins through
  the UI — no redeploy needed. A local admin may create/edit/delete rules **only** for the canonical
  keys delegated to them (a simple per-file authorization check — this is why rules are one file per
  agent).
- **Agent-less local admins:** `isLocalAdmin` is **membership** in `localAdmins` — an entry with an
  empty `agentKeys` list still confers adminship (sidebar link, admin page, `GET` routes answer 200
  with empty lists). A zero-key local admin can **create prompt agents** (the create auto-delegates
  the new key to them — see below) but can edit nothing else until keys are delegated. This is the
  intended onboarding path: add someone as a local admin with no keys, and they can start authoring
  their own prompt agents immediately.
- Known caveat: email-keyed identity inherits Graph `mail` weaknesses (can be undefined; IT-side
  mail changes move adminship). Acceptable for v1; oid-keying is the upgrade path if it bites.

## API surface (`/api/agent-access/*`, all `auth()`-gated + admin-gated, 404 when feature disabled)

| Route                             | Method  | Who                                  | Notes                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | ------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/agent-access/me`            | GET     | any signed-in                        | `{ isGlobalAdmin, isLocalAdmin, editableAgentKeys }` — drives UI visibility                                                                                                                                                                                                                                                                                                                           |
| `/api/agent-access/rules`         | GET     | admins                               | global: all rules (+ etags); local: only delegated keys                                                                                                                                                                                                                                                                                                                                               |
| `/api/agent-access/rules`         | PUT     | admins (per-key authz)               | body `{source, agentName, access}`, header `If-Match` (update) or `If-None-Match: *` (create); 409 on conflict; writes history                                                                                                                                                                                                                                                                        |
| `/api/agent-access/rules`         | DELETE  | admins (per-key authz)               | query `source`+`agentName`, header `If-Match`; writes tombstone history                                                                                                                                                                                                                                                                                                                               |
| `/api/agent-access/config`        | GET/PUT | global only                          | delegation map, same CAS pattern                                                                                                                                                                                                                                                                                                                                                                      |
| `/api/agent-access/prompt-agents` | GET     | admins                               | global: all agents; local: only delegated keys. `{ promptAgents: [{canonicalKey, agent, etag}], promptAgentsUnavailable, fetchedAt }`. On a direct-read failure, admin status (incl. local admins) is resolved from the service snapshot's LKG config so the degraded `promptAgentsUnavailable: true` 200 is served instead of a false 403; a cold replica with no snapshot still fails closed (403). |
| `/api/agent-access/prompt-agents` | POST    | **any** admin (incl. zero-key local) | body `{name, description?, systemPrompt, modelId}`; server generates the id; non-global creators are auto-delegated (503 + rollback on failure; a _failed_ rollback answers a distinct 503 naming the orphaned agent id — see below); writes history                                                                                                                                                  |
| `/api/agent-access/prompt-agents` | PUT     | admins (per-key authz)               | body = POST fields + `id`, header `If-Match` (strong ETag required); 409 on conflict; writes history                                                                                                                                                                                                                                                                                                  |
| `/api/agent-access/prompt-agents` | DELETE  | admins (per-key authz)               | query `id`, header `If-Match`; writes tombstone history; delegation keys are left dangling (see below)                                                                                                                                                                                                                                                                                                |
| `/api/agent-access/connectors`    | GET     | admins                               | global: all connectors; local: only delegated keys. Sealed OAuth secrets are replaced by `hasClientSecret: boolean` — the secret is never echoed. Also returns `secretSealingAvailable` so the editor can disable the OAuth style rather than offer a choice the server will 503                                                                                                                      |
| `/api/agent-access/connectors`    | POST    | **any** admin (incl. zero-key local) | body `{name, description?, url, transport?, authStyle, tokenHelpUrl?, oauthClientId?, oauthClientSecret?, oauthScopes?}`; server generates the id; same auto-delegation + rollback contract as prompt agents                                                                                                                                                                                          |
| `/api/agent-access/connectors`    | PUT     | admins (per-key authz)               | body = POST fields + `id`, header `If-Match`. **Omitting `oauthClientSecret` keeps the stored one**; an empty string clears it                                                                                                                                                                                                                                                                        |
| `/api/agent-access/connectors`    | DELETE  | admins (per-key authz)               | query `id`, header `If-Match`; writes tombstone history                                                                                                                                                                                                                                                                                                                                               |
| `/api/mcp/connectors`             | GET     | any signed-in                        | **End-user** listing: the connectors this user may use, already access-filtered. Deliberately omits the URL and OAuth client id — the client never needs either                                                                                                                                                                                                                                       |

## Prompt agents

App-defined personas — display name + description + **system prompt** + **model id** — created and
managed by admins through the same panel, served to users through `/api/agents`, and invoked on the
**standard** chat path (never the Foundry agent path). They ride the same feature gate:
`AGENT_ACCESS_CONTROL_ENABLED=false` means no admin routes (404), no discovery entries, no
invocation resolution.

### Identity & storage

- Id: server-generated at create, `prompt-<12 lowercase hex>`, **immutable** — renames never orphan
  rules or delegations. Canonical key: `prompt-agent::<id>` (`PROMPT_AGENT_SOURCE = 'prompt-agent'`
  is a pseudo-source; it cannot collide with ARM paths, which start with `/`). These keys flow
  through `config.json` delegation and access rules as plain strings.
- Native prompt-agent system prompts may contain up to **100,000 UTF-16 code units** after
  trimming outer whitespace. The editor and create/update API share
  `PROMPT_AGENT_MAX_PROMPT_CHARS` in `lib/constants/promptAgents.ts`. Stored prompts are not
  truncated on read or during persona injection; the selected model's context window still
  bounds the complete chat request.
- Blob: `system/agent-access/prompt-agents/<id>.json`, zod-validated (read-side permissive per the
  schema-evolution rule):

```jsonc
{
  "version": 1,
  "id": "prompt-ab12cd34ef56",
  "name": "Travel Advisor",
  "description": "Helps plan travel",
  "systemPrompt": "You are ...",
  "modelId": "gpt-5.2", // must exist in OpenAIModels; never foundry-/org-/custom-/byom-
  "createdBy": "lead@example.com",
  "createdAt": "2026-07-18T00:00:00Z",
  "updatedBy": "lead@example.com",
  "updatedAt": "2026-07-18T00:00:00Z",
}
```

- Same CAS discipline as rules (writes bypass `AzureBlobStorage.upload()`, `If-Match` /
  `If-None-Match: *`, 412 → 409) and the same best-effort history blobs at
  `history/<sha256(canonicalKey)>/<iso-ts>.json` (upserts + delete tombstones).

### Auto-delegation on create (local admins)

Any admin may create — including zero-key local admins. After a **non-global** admin's create, the
server appends the new canonical key to every `localAdmins` entry matching the creator (CAS
read-modify-write, up to 3 attempts on 412). If delegation persistently fails, the just-created
agent blob is **deleted again** and the create answers 503
(`Could not record delegation; agent creation rolled back`) — a local admin must never own an agent
they cannot edit. Global-admin creates skip delegation.

If the **rollback delete itself fails** (compound storage failure), the route never claims a
rollback happened: it answers a distinct 503 naming the agent id
(`Could not record delegation AND rollback failed: agent <id> still exists without delegation and
needs global-admin cleanup`), logs `ROLLBACK DELETE FAILED` with the id, and appends a best-effort
history `upsert` entry so the orphan is on the durable audit trail. The orphan has **no rule**
(visible to every user under deny-list semantics) and **no delegation** (only a global admin can
edit/delete it from the admin panel) — global admins should clean it up promptly.

**Deletes leave delegation keys dangling** in `config.json` — they render as "Unknown agent key" in
the Local admins UI and can be unchecked there. Accepted for v1.

### Enforcement

1. **Discovery:** `/api/agents` appends prompt agents from the AgentAccessService snapshot (same
   60s TTL/LKG cycle as rules — no direct storage read on this hot path), filtered per-user via
   `evaluateAccess(userMail, 'prompt-agent', id)`. The wire shape is
   `{ id, name, description, agentName: id, source: 'prompt-agent', type: 'prompt' }` —
   **systemPrompt and modelId are never sent to users** (admin surfaces read the admin route). The
   Foundry endpoint trust-anchor caching does not run for them. Prompt agents are served on
   **every** `/api/agents` response path — including when Foundry discovery is skipped entirely (no
   ARM paths configured) or degrades (production OBO token failure): personas need neither ARM
   discovery nor an OBO token. During a snapshot outage the LKG snapshot serves; a cold-start
   outage snapshot simply carries no prompt agents (a persona-listing failure alone degrades only
   the persona half — see the storage section).
2. **Invocation guard:** the client selects a prompt agent through the existing `org-` model-id
   wiring, which sets `conversation.bot` (`botId`) — a client-controlled value, so discovery
   filtering is UX only. `createCredentialMiddleware` re-resolves the botId against the snapshot on
   every request and re-runs `evaluateAccess`; deny/unavailable → `AGENT_UNAVAILABLE` in **every**
   environment, with the same `agent-access-audit` log line as the Foundry guard. The guard runs
   **first**, before the byom early-return and the Foundry model classification, so a prompt botId
   paired with a `byom-`/Foundry-shaped model cannot skip it on any classification path. Fail-closed
   'unavailable': when the botId is `prompt-`-shaped and **no snapshot was ever loaded** (cold start
   during a storage outage), the invocation blocks with `AGENT_UNAVAILABLE` — same contract as the
   Foundry guard. With a snapshot present, a `prompt-` botId that resolves to no record (deleted)
   silently degrades to vanilla chat, like removed static agents. Non-`prompt-` botIds (static RAG
   agents) never touch the access service on this path.

### Invocation semantics (model swap)

`createModelSelectionMiddleware` resolves the botId to the record and **swaps the executing model**
to `OpenAIModels[record.modelId]` — unlike static org agents (whose base model is cosmetic), the
admin-chosen model actually executes. The resolution (and swap) is **scoped to requests whose model
id is `org-<botId>`** — `conversation.bot` is sent on every request and survives model switches that
bypass ModelSelect (workflow model select, `useModelSelection`), so a stale botId never hijacks an
explicitly selected base/`byom-`/Foundry model. `agentMode` is forced false and `model.agentId` is
never set, so the request can never misroute into the Foundry execution path. A `PromptAgentEnricher`
(registered before RAGEnricher, which skips prompt agents) overrides the system prompt with the
record's, then appends the usual conversation-context sections. If the stored `modelId` vanishes
from `OpenAIModels`, the swap is skipped with a loud log and default model behavior applies (the
access guard still runs regardless — it is independent of the swap).

Prompt agents otherwise ride the standard execution path: web search follows the normal
searchMode behavior (`ToolRouterEnricher` exempts them from the static org-agent gate), and
large-file summarization runs **without** the org knowledge-base grounding (`FileProcessor` drops
`botId` from the summarization call when a prompt agent is resolved — a prompt-agent chat must
never trigger a knowledge-base search).

### Caching & picker staleness

Admin mutations invalidate the server snapshot (this replica) and, client-side, the
`['agent-access-prompt-agents']`, `['agent-access-rules']`, `['agent-access-admin-agents']`,
`['foundry-agents']`, `['agent-access-config']` and `['agent-access-me']` queries — so the admin's
own model picker updates without a reload. **Other users** converge on the picker's normal 24h
staleTime/refresh, exactly like Foundry agent discovery today. Cross-replica server convergence is
the usual ≤60s TTL.

### Known limitations (prompt agents)

- Picker visibility inherits the `exploreBots` flag gating (prompt agents render in the same
  section as org/discovered agents).
- 24h picker staleness for non-admin users (above).
- Static `rag`/organization agents (config/organization-agents.json) are guarded by rules stored
  under `org-agent::<id>` — the same key an admin override record would use. They are listed in the
  admin org-agents block (read-only settings, editable access, an Override action that prefills the
  create form). No rule → allow, so a fresh deployment behaves as before. Exception: when the access
  snapshot is unavailable (cold start + storage outage), a static-id botId serves rule-free (audited
  `rules-unavailable-static-fallback`) rather than blocking — a storage outage must never take every
  built-in agent down. Discovery folds denied static ids into `/api/agents`'s `suppressedOrgAgentIds`.

## Admin UI

- Page: `app/[locale]/(chat)/admin/agent-access` — server component gates (feature flag + admin
  check) and redirects non-admins; the client never being shown a link is NOT the security control.
- Entry point: a Settings-sidebar item visible only when `/api/agent-access/me` says the user is an
  admin.
- Global admins see: all agents from their own `/api/agents` discovery, merged with all existing
  rules (rules whose agent they can't discover appear as "not discoverable by you").
  Local admins see only their delegated keys.
- The Agents area is three labelled groups with the same row shape: **Foundry and prompt agents**
  (the merged list), **Microsoft 365 agents** and **Organization knowledge agents**. Discovery
  emits knowledge and M365 agents under the SAME canonical key their sections edit
  (`org-agent::<id>`, `m365-agent::<id>`), so the merged list leaves them to their sections
  (`isAgentListSource`, `components/AgentAccess/types.ts`) instead of listing one agent twice;
  rules for non-agent sources (connectors, guides, datasets, form templates, channel profiles…)
  never surface as "not discoverable" agent rows either. The delegation picker still sees every
  row. Every list uses the same vocabulary: **Access** opens the rule editor (toggles to Cancel
  while open), **Edit agent** / **Edit** the record, **Delete** a red text button with an inline
  "Yes, delete / Cancel" confirm; the access pill is the shared `AccessPill`.
- Editor: access type (Everyone / Restricted), chip inputs for domains and user emails, and a
  **disabled Groups section** labeled as pending tenant consent.
- Saves send the ETag; a 409 prompts a reload-and-retry.
- **Prompt agents:** an "Add agent" button (visible to every admin, including zero-key local
  admins) opens an inline create card (name, description, system prompt, model — the model list
  excludes agent-backed ids, region-unavailable models, and any id missing from the static
  `OpenAIModels` registry, mirroring the server's `validateModelId`; a stored id that has left the
  registry stays selected but is labeled "(unavailable)", and the resulting 400 surfaces as a
  model-specific error). Prompt-agent rows carry a "Prompt agent" badge and, alongside the normal
  access-rule editor, an "Edit agent" inline editor (PUT with `If-Match`) and a Delete action with
  inline confirm (`DELETE` with `If-Match`); 409s — and a 404 on edit, meaning the agent was
  deleted elsewhere — surface the same reload-and-retry banner. Prompt agents appear in the Local
  admins delegation checkboxes like any other row. For local admins the merged list trusts the
  admin prompt-agents GET (already filtered per delegated key against fresh config) rather than
  re-filtering those rows through `/me`'s ≤60s-stale `editableAgentKeys`, so a fresh create by a
  zero-key local admin never vanishes behind a stale snapshot on another replica.

## MCP connectors

Admin-authored MCP servers whose URL is **tenant-specific** — NetSuite's per-account host, a
customer's own Matomo — which the compile-time catalog (`config/mcpCatalog.ts`) structurally cannot
express, because its `url` is a fixed string shared by every deployment. Curated catalog entries
stay where they are; connectors are the escape hatch for everything per-tenant.

### Identity & storage

Canonical key is `mcp-connector::<id>` where `<id>` is a server-generated, immutable
`connector-<12 hex>`. Because the id is immutable, renames never orphan a rule or a delegation, and
the sealed client secret's AAD binding stays meaningful (see below).

### Enforcement — the important part

A connector is **not** safe to resolve from a client-sent key alone, unlike a catalog entry that
everyone may use. MCP server entries live in the user's `localStorage`, which long outlives a
revoked rule, so entitlement is re-checked **on every request that could reach a connector URL**:

- `resolveMcpServers` (`config/mcpCatalog.ts`) stays pure and client-importable; the access check is
  **injected** as `resolveConnector`, exactly as `isAllowedCustomUrl` already was.
- `createConnectorResolver` (`lib/services/mcp/connectorResolution.ts`) builds that callback from the
  session and audits every decision through `emitAccessAudit`.
- Wired into **both** URL-reaching paths: `StandardChatHandler` and `/api/mcp/tools`, plus all three
  `/api/mcp/oauth/*` routes.

Fails closed on every ambiguity: feature disabled, connector unknown, ruleset `unavailable`, or no
resolver wired at all. Note the last one — **omitting `resolveConnector` disables connectors
entirely**, so a call site that forgets the check cannot accidentally reach a connector URL.
`unavailable` denies here even though discovery paths pass through on it: reaching a connector's URL
is invocation, not discovery.

A denied connector is dropped rather than falling through to the custom-URL branch, even when the
client also sends a `url` alongside the `connectorId`.

### URL validation

Validated as **https + public-shaped host at write time** (`isHttpsPublicShapedUrl`). Connectors
resolve as `trusted: true` (skipping the per-request DNS guard, like catalog entries) and the tool
loop fetches them from the app's own network position — so a connector pointing at loopback or
link-local would be a genuine SSRF primitive.

### OAuth client secrets at rest

Unlike every other credential in the MCP stack, a connector's OAuth **client** secret is a
deployment secret that must live server-side so the token proxy can inject it; it cannot ride in the
per-user client vault. `lib/services/agentAccess/connectorSecretCrypto.ts` is the only thing that
puts it in storage:

- AES-256-GCM under `HKDF(AUTH_SECRET, info='connector-oauth-client-secret')` — the same stateless
  posture as `/api/mcp/vault-key`, no new key-management surface.
- AAD binds each ciphertext to its connector id, so a sealed secret copied onto another connector
  record fails authentication instead of silently authenticating the wrong server.
- **No AUTH_SECRET ⇒ it refuses to seal rather than degrading to plaintext.** The API then rejects
  the OAuth style with `503 CONNECTOR_SECRETS_UNCONFIGURED` and the editor disables the option with
  an explanation. Bearer and none-style connectors are unaffected.
- A rotated `AUTH_SECRET` makes stored secrets unreadable; that surfaces as a distinct
  `CONNECTOR_SECRET_UNREADABLE` (503) telling an admin to re-enter it — never a silent fallback to
  DCR, which would authenticate as the wrong client and fail confusingly at the vendor.

### Connector templates (formerly presets)

`config/mcpConnectorPresets.ts` holds connector templates: NetSuite, Matomo and Databricks today.
A template declares named fields (label, help, validation pattern, required or optional), one or
more surfaces (a URL template, transport, required OAuth scopes, a maturity label, an optional help
line, setup warning and acknowledgement), the host suffixes its URLs may have, the auth styles it
offers, whether dynamic client registration may be attempted, and explicit OAuth endpoint templates
for providers that publish no discovery. The expansion code is
`lib/utils/shared/mcp/connectorTemplate.ts`.

Two rules of the expansion apply to every template:

- An optional field is only legal as a query value; left blank, its `name=value` pair is dropped
  from the address.
- A surface whose path holds a free `path` field cannot be pointed at an address that another
  surface of the same template produces (compared without regard to letter case). The value is
  refused with the field error `reserved` and the owning surface is named, in the forms and on the
  server alike. Otherwise an instance could reach a dedicated surface's endpoint without that
  surface's maturity label, warning, acknowledgement and start-and-poll pairs.

Conveniences of the forms, in front of validation and never instead of it
(`normalizeTemplateFieldValues`): an address pasted into a `hostname` field is reduced to its host
name when the person leaves the field or saves, and a field that declares
`pastedUrlQueryParameter` is filled from that address's query when it is still empty. An address
with a user name, a password or a port is left as typed and refused. The server only ever receives
field values.

What a template says to people is also data, drawn by `ConnectorTemplateFields.tsx` for any
template that declares it, in the user's form and in the admin editor alike:

- `setupHint` and `notes`: what has to be registered at the vendor first, and what else to know.
- `dataNotice`: one line about where results go. Shown at setup and on every connector row made
  from the template (user-added rows and organization rows).
- `bearerNote`: shown under the token box when the person pastes a token.
- `tokenHelpUrl`, and `tokenHelpUrlsByHostSuffix` for a vendor that documents each cloud
  separately: the "Create a token" link under the token box in the user's form, and the prefill of
  the admin's "Link to token instructions" box, chosen by the host typed
  (`getTemplateTokenHelpUrl`).
- Per surface: `help` (what it is and what it needs), the OAuth scopes it requests (listed at
  setup while sign-in is the chosen authentication, so the person registering the app knows which
  to allow), `warning`, and `acknowledgement`.
- `maturity`: a surface that is not generally available is labelled Preview or Beta in the surface
  picker and on the connector row.

The name offered for a new connector is the template's label followed by the surface's label when
the template has more than one surface ("Databricks SQL"), and follows the choice until the person
types a name of their own. A user-added row made from such a template also says which surface it
is, and its edit and disconnect buttons carry the server's name.

An `acknowledgement` is the wording of a checkbox. Neither form saves a connector on that surface
until it is ticked: Save stays available, says "Tick the box to confirm" at the checkbox and moves
focus there. A saved instance is not asked again when it is edited on the same surface. It is a
setup step only: it is not stored, grants nothing, and changes no tool handling.

Errors in the template part are said on the control they belong to. A value is judged when the
person leaves its field, never while it is being typed and never before it was touched; a
well-formed host the template does not list is reported on the host field with the endings that
are accepted. In the user's form a refused Save shows every problem at once (name, fields,
acknowledgement, token, client ID) and moves focus to the first control that is wrong; a failed
connection moves focus to the message at the top. The form is a modal dialog through `useModal`:
focus moves in when it opens and back to the opener when it closes, Tab stays inside, Escape
closes.

A template that does not offer the `none` auth style needs a credential, so its token box is
required: a blank one is refused in the form and nothing is sent. A free address keeps its
optional token.

A saved credential stays with its host. When a user edits a server so that it points at another
host (another workspace, another free address, or a template that is no longer offered), the saved
token, the saved OAuth client and the user's own OAuth app secret are not used for the new host:
the token has to be entered again and sign-in starts without them. Changing only the surface or
the path on the same host keeps them.

For an **admin**, a template is a convenience only, never a trust boundary. Choosing one in the
editor shows its fields; as they are filled in, the Server URL and OAuth endpoint boxes receive the
expanded addresses (until then they hold the raw `{placeholder}` templates, which block Save). The
boxes stay editable, and the server re-validates the final URL under the same rules as any
admin-authored connector (https, public-shaped host). The record stores `templateKey` and
`templateSurfaceKey` so generic mechanisms can find the surface's metadata; they carry no authority
over the URL.

For an **individual** (templates whose `audiences` include `individual`; Databricks is the first),
the template is the trust boundary. A user adds an instance in Settings, Connectors, "Other MCP
servers", behind the same gates as a free URL (`MCP_CUSTOM_SERVERS_ENABLED`, the
`mcpArbitraryServers` flag and the user's opt-in). The browser sends only the template key, the
surface key and the field values; `resolveTemplateInstance` in `config/mcpCatalog.ts` rebuilds the
URL, the OAuth endpoints and the scopes, checks every value, enforces the allowed host suffixes on
label boundaries, and the result resolves as an untrusted server (DNS check, redirects refused).
When a template forbids dynamic client registration and no client id is available (the user's own
OAuth app, a deployment OAuth app an admin stored for the template key through
`/api/agent-access/catalog-oauth`, or env), sign-in refuses to start with
`OAUTH_CLIENT_ID_REQUIRED`.

A template for individuals that spells out no OAuth endpoints is discovered like any other server,
from the host the user typed. Because that host also chooses the metadata it publishes, every
discovered endpoint (authorization server, issuer, authorization, token and registration
endpoints) must be on the template's allowed hosts as well, or the OAuth routes answer
`OAUTH_DISCOVERY_REJECTED` (`assertEndpointsWithinTemplateHosts` in `mcpOauthDiscovery.ts`). The
authorization code, the refresh token and a deployment app's client secret therefore never leave
the hosts the template lists, whichever way its endpoints are obtained.

#### Start-and-poll tools

Some connectors answer in two steps: one tool starts a job and returns a handle, a second tool is
called until the job is done. A surface can declare such a pair in `metadata.startPollPairs`: the
start tool, the poll tool, how each poll argument is obtained (a value read from the start result,
or a named argument copied from the start call), how a result says the job is running or failed,
and an optional cancel tool. Values are read declaratively, by JSON pointer with a regular
expression over the text as a fallback (`lib/utils/shared/mcp/toolResultReader.ts`); a template
never supplies code. `describeTemplateProblems` checks every declaration.

When the model calls a declared start tool and the user approves it, the tool loop follows the polls
itself inside that one call (`lib/services/mcp/pollContinuation.ts`, used by both provider loops
through `toolLoopCore.ts`): one approval card, one tool record, one tool round, one unit of the
daily connector limit. Polls wait 1 s at first and 1.5 times longer each time, up to 8 s, and the
whole exchange stops 5 s short of the 120 s per-call budget, or of the time the turn has for tools
when that is less (below). The outcomes:

- Finished: the poll result is the tool result.
- Failed: the poll result is returned as a failed call.
- A poll that cannot be made, or that the connector answers with a tool error (a rate limit, a
  gateway error): a failed call that keeps the connector's text and names the poll tool and its
  arguments, and says the job may still be running. Without the handle the model's only way
  forward would be to start the job, possibly a write, a second time.
- Still running at the budget: a normal result that names the poll tool and its arguments, so the
  model can poll once more in a later round (which asks for approval like any call). The job is
  not cancelled.
- Turn abandoned (Stop, tab closed, stage timeout): the cancel tool, if declared, is called once
  with the poll arguments.
- A handle that is missing or is not a short printable value: nothing is polled, and the start
  result is returned with a note.

Time. Approved calls run before the model inside the model handler stage, under the one stage
timer that also covers the model's time to first byte (the user's model timeout, 90 s by default).
A turn that resumes approved calls therefore gets their time added to that timer: 120 s for each
group of four calls, since four run at a time (`resumedToolBudgetMs` in
`lib/services/chat/pipeline/turnWorkload.ts`, `planTurnBudget`). The model's own wait is never
shortened, and under the 10 minute ceiling it is the tools that give way. The handler passes the
loop the moment the tools' share ends (`toolExecutionDeadlineAt`), and a start-and-poll call hands
its job over to the model at that moment at the latest, so a slow job reaches the model as "still
running, here is the handle" and never as a stage timeout that loses the handle.

Approvals are not loosened by this. Polls happen only as part of an approved start call, with
arguments the server builds from the declaration alone; the poll and cancel tools stay listed, and
a call the model makes to either of them goes through approval as usual. Declare a pair only when
the poll tool does nothing but read the job that the start call created. The same applies to an
admin connector whose record names a template surface.

#### The Databricks template

One template, `databricks`, for admins and individuals. An instance is a workspace plus one
surface, so a person can add several side by side under their own names (for example a Genie
instance and a SQL instance on the same workspace). Every address is on the workspace host the
person types (or pastes: the browser's workspace address is reduced to its host name, and its
`o=` number fills the workspace ID), which must end in `azuredatabricks.net` (Azure), `cloud.databricks.com` (AWS) or
`gcp.databricks.com` (Google Cloud). Account-wide custom URLs and government or China clouds are
not accepted; adding one is a new entry in `allowedHostSuffixes`.

| Surface (`key`)                                | Maturity            | Address after the workspace host                                    | OAuth scope     | Tools                                                                                 |
| ---------------------------------------------- | ------------------- | ------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------- |
| Genie (`genie`, default)                       | Generally available | `/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=<workspace id>` | `ai-gateway`    | `genie_ask`, `genie_poll_response`, `genie_get_query_result`, `genie_cancel_response` |
| One Genie agent (`genie-agent`)                | Preview             | `/api/2.0/mcp/genie/<genie agent id>`                               | `genie`         | `query_space_<id>`                                                                    |
| SQL (`sql`)                                    | Beta                | `/ai-gateway/mcp-services/system.ai.dbsql?o=<workspace id>`         | `ai-gateway`    | `execute_sql`, `execute_sql_read_only`, `poll_sql_result`                             |
| AI Search index (`ai-search`)                  | Preview             | `/api/2.0/mcp/ai-search/<catalog>/<schema>/<index>`                 | `ai-search`     | one per index                                                                         |
| Unity Catalog function (`uc-function`)         | Preview             | `/api/2.0/mcp/functions/<catalog>/<schema>/<function>`              | `unity-catalog` | one per function                                                                      |
| Another MCP server on the workspace (`custom`) | not labelled        | `/<path the person types>?o=<workspace id>`                         | `ai-gateway`    | whatever the server offers                                                            |

`offline_access` is added to every scope list so sign-in returns a refresh token.

The workspace ID is optional. The hosts the template accepts are per-workspace addresses, which
identify the workspace by themselves ("Per-workspace URLs already identify the workspace, so the o
parameter is optional for them"), and an AWS or Google Cloud address may show no `o=` at all. Left
blank, `?o=` is dropped from the address.

The custom surface cannot stand in for one of the others: a server path that is the address of
Genie, SQL, a Genie agent, an AI Search index or a function is refused and the form names the
choice to make instead, so SQL cannot be connected without its Beta label, warning and
acknowledgement.

Sign-in. Databricks has no dynamic client registration for third-party apps, so the template sets
`allowDynamicClientRegistration: false` and spells the workspace endpoints out
(`/oidc/v1/authorize`, `/oidc/v1/token`; authorization code with PKCE). A Databricks account admin
must first add an OAuth app connection (account console, Settings, App connections) with this app's
callback address (`<app origin>/mcp-oauth-callback`) and the scopes of the surfaces in use.
UNVERIFIED: which of those scopes the console form offers. The documentation shows `ai-gateway`
entered there; for `genie`, `ai-search` and `unity-catalog` no page shows a console choice, and
fine-grained scopes are documented as set through the account API. The setup text says so. The
client id then comes from the usual places, in the usual order: the user's own OAuth app, then the
deployment app an admin stored for the `databricks` template key through
`/api/agent-access/catalog-oauth` (there is no `MCP_OAUTH_*` environment variable for it), never
registration. A stored deployment app only serves workspaces of the Databricks account it was
registered in. With no client id available the form says so before any window opens. An admin-authored connector needs a client
secret, so its app connection must be created with "Generate a client secret"; a user's own app may
be a public client. A personal access token is offered through the bearer style on every surface;
the form notes that such tokens are long-lived and links to the token page of the workspace's
cloud. The documentation supports a token through Unity Gateway ("MCP authentication": "Supported
through Unity Gateway. Not supported for MCP servers on Databricks Apps"), which covers Genie, SQL
and registered services. For the workspace endpoints (`/api/2.0/mcp/...`: Genie agent, AI Search,
functions) the only statement is on "Connect Claude desktop", as a local-testing option ("It works
for Databricks-provided and registered MCPs, and workspace MCP endpoints"). UNVERIFIED on each
preview endpoint; a rejected token ends in an authentication error from the workspace.

SQL is Beta. It is labelled Beta in the surface picker and on the connector row, the setup form
warns that statements can change data unless the workspace blocks writes and that they run on the
workspace's SQL warehouse at its cost, and the person must tick the acknowledgement once to add
the instance. The warning says each statement asks for approval and is shown in full "unless you
choose to always approve the tool", because that is what happens. Tool handling is the ordinary
one: every call asks (no auto-approval, and no
always-confirm status either, so a user's own "always approve" rule applies as for any connector),
and the consent card shows the whole statement (see "Long text arguments on the consent card"
below). An admin can publish Genie without SQL: they are separate surfaces, hence separate
connectors with their own access rules.

Start-and-poll pairs are declared for Genie (`genie_ask` then `genie_poll_response` with
`conversation_id` and `response_id` read from the start result's structured content, status
`in_progress` meaning "poll again" and `failed` meaning failed, `genie_cancel_response` on an
abandoned turn) and for SQL (`execute_sql` and `execute_sql_read_only` then `poll_sql_result` with
`statement_id`, state `PENDING` or `RUNNING` meaning "poll again", `FAILED` or `CANCELED` meaning
failed, no cancel tool). The other surfaces declare none.

Limits and cost. Calls count against the generic daily connector limit below; there is no
Databricks limit. Tool definitions are sent only for instances that are on for the chat (enabled in
settings, not turned off or pinned away in the connector tray), so an unused instance costs no
tokens. The documented surfaces are small (five tools at most); a custom server can expose any
number, and no per-group index is built for it.

Not covered: a server hosted as a Databricks App. It lives on its own app hostname, takes scopes
chosen per app and accepts no personal access tokens, so it needs its own surface (an app host
field, the app host suffixes and a per-instance scope). Silent Microsoft Entra sign-in for Azure
Databricks is not built.

Facts above were read from the vendor's public documentation in December 2026 and are cited beside
each value in `config/mcpConnectorPresets.ts`. Still to be checked against a real workspace with a
registered client id:

- That sign-in completes against `/oidc/v1/authorize` and `/oidc/v1/token` with this app's callback
  and PKCE, that the listed scopes are accepted for a custom app connection, and that the refresh
  token works (default lifetime 7 days, set on the app connection).
- That each address answers the MCP handshake over streamable HTTP, and which tools it lists.
- The real shape of Genie and SQL results (handles and status where the template reads them), and
  the arguments `genie_cancel_response` takes (the documentation does not list them; it is called
  with the poll arguments).
- Whether the Genie agent surface needs polling. The documentation names no poll tool for it, so
  no pair is declared.
- Answer times against the 120 s per-call budget.
- That a personal access token is accepted on each preview endpoint (Genie agent, AI Search,
  functions), and on Genie and SQL through Unity Gateway.
- Which scopes the account console's app connection form offers, and how `genie`, `ai-search` and
  `unity-catalog` are set when it does not offer them.
- That an address without `?o=` answers on a per-workspace host of each cloud.
- Whether a path other than a Unity Gateway service works on the custom surface with the
  `ai-gateway` scope, and whether the `o` parameter is accepted on such a path.

### Long text arguments on the consent card

The approval card (`components/Chat/ChatMessages/ApprovalConsentCard.tsx`) shows a tool call's
arguments as indented JSON. A top-level string argument that has a line break or is at least 120
characters long (a SQL statement, a prompt) is taken out of the JSON and shown whole under its
argument name, with its real line breaks, wrapped, in a block that scrolls and can be focused from
the keyboard (`splitLongTextArguments` in `lib/utils/shared/chat/formatToolArguments.ts`). Nothing
is shortened. This applies to every connector.

### Tool results

`lib/services/mcp/McpClientService.ts` turns a tool result into text. A result with a text block
reads as its text blocks. A result without one is rendered from its `structuredContent` as compact
JSON, followed by the text of embedded resources; other blocks are named (`[image content]`). The
existing caps apply to that text as to any other: 60,000 characters to the model, 30,000 in the
tool record.

### Daily connector tool-call limit

`feature.mcp.toolCallsPerDay` (`config/limits.ts`, in the "Connectors (MCP)" group of the admin
limits page) counts calls to remote connectors across all of them. It is unlimited until an admin
sets a figure: the key meters every remote connector, including the curated and admin connectors
people already use, so it ships without a cap of its own. It is charged in
`toolLoopCore.ts` once per approved call, immediately before the call is sent: denied or
unanswered calls, calls whose arguments cannot be parsed, and calls whose connector cannot be
reached cost nothing, and a start call with its polls costs one. Over the limit the call is not
made and the model is told "Daily connector tool limit reached"; the chat continues. Microsoft 365
tools keep their own `feature.m365.*` limits and are not counted here.

### Known limitations (connectors)

- No per-connector **tool** scoping — a user entitled to a connector gets all of its tools.
- `allowGroups` is scaffolded but unevaluated, exactly as for agents.
- Deleting a connector leaves its delegation keys dangling in `config.json` (same accepted behaviour
  as prompt agents).

## Group grants — scaffold status & completion checklist

Group-based grants are **schema-complete but disabled**. Blocked on Entra tenant admin consent
(`docs/M365_GRAPH_PERMISSIONS_REQUEST.md` — tenant currently routes all consent to admins;
`Group.Read.All` is in Phase 3 of that request). To complete the cycle later:

1. Obtain either the `groups` optional claim on the app registration's token configuration **or**
   `Group.Read.All`/`GroupMember.Read.All` consent for a server-side `/me/memberOf` call.
2. Implement group resolution in `auth.ts` / a session-cached resolver, **including the >~200-group
   overage path** (Entra emits a Graph link instead of the inline list) and a groups-specific TTL
   (do not inherit the 30-day JWT lifetime — that would make group revocation latency 30 days).
3. Wire `allowGroups` into `evaluateAccess` (fail closed: unresolvable membership ⇒ the groups
   clause grants nothing).
4. Enable the Groups section in the rule editor.
5. Decide guest/B2B behavior (guests may carry no group claims).

## Environment variables

| Var                               | Default | Purpose                                                                                                                                                                                                       |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_ACCESS_CONTROL_ENABLED`    | `false` | Master gate for enforcement + admin API + UI                                                                                                                                                                  |
| `AGENT_ACCESS_ADMINS`             | —       | Comma-separated global-admin emails (Graph `mail` values)                                                                                                                                                     |
| `AUTH_SECRET` / `NEXTAUTH_SECRET` | —       | Already required for auth; **also** derives the key that seals connector OAuth client secrets. Absent ⇒ the OAuth connector style is disabled in the API (503 `CONNECTOR_SECRETS_UNCONFIGURED`) and in the UI |

## Known limitations (v1, accepted)

- Rules key on the mutable data-plane `agentName` — a rename in a shared project orphans the rule
  (dangling rules render in the UI as "not discoverable", which is also the detection mechanism).
  Binding to an immutable agent id is the upgrade path once the data plane exposes one uniformly.
- Rules blob lives in the primary region's storage account; the EU deployment reads cross-region
  (60s cache makes this one list+get per minute per replica).
- `/api/agents/browse` is unfiltered (BYO scope).
- No global allow-list mode (`defaultWhenUnmatched: deny`) — per-agent `restricted` rules cover the
  known requirement; add a config.json setting if a full allow-list posture is ever needed.

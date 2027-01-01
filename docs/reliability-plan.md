# OAuth Refresh Resilience, Discovery, Large-Repo Read, and One-Click PR Plan

## Founding Ask

- **App:** Gemini web app (`gemini.google.com`)
- **Date:** 2027-01-01
- **Privacy note (public repository):** Private host aliases, custom personal domain names, and internal harness repository file paths from the user's multi-repo prompts have been omitted from this public repository document; the full host-deployment design lives in the private harness repository.

```text
Investigate why our GitHub MCP connector frequently disconnects and why Gemini sessions constantly think it is unavailable, disconnected, or missing. Audit:
1. OAuth refresh-token concurrency revocation (src/oauth.mjs): ACCESS_MS = 3_600_000 (1h), and grant() rotates refresh tokens with zero grace window, moving the old hash straight into store.used and calling dropTokens(who.id) on any repeat presentation. Design a safe, standards-aligned fix (bounded idempotent grace window, token TTL tuning, and replay protection semantics).
2. Tool timeouts (50_000 ms in src/rpc.mjs) and large-repository read/tree reliability.
3. MCP protocol versioning (2026-07-28 vs. legacy in src/rpc.mjs), tools/list caching (ttlMs), OAuth metadata/well-known routes, MAX_APPROVED client limits, and Gemini connector quirks.
```

Follow-up prompt 1 (2027-01-01):

```text
Resolve open questions directly, remove future hardware assumptions, update and merge the docs PRs, and export the Markdown document in the export doc viewer.
```

Follow-up prompt 2 (2027-01-01):

```text
Also investigate why Gemini constantly asks for tool permissions in new chat sessions even when all tools on the GitHub MCP connector are set to Allow in Connector Settings, document the root cause and fix, clean up branches and PRs, merge into main, and export all updated docs in the export doc viewer.
```

## Table of Contents

- [Summary](#summary)
- [Verified Findings at HEAD](#verified-findings-at-head)
- [Design Specification](#design-specification)
  - [1. Auto Confidential Persistent Linking, Public 60s Grace Rotation, and Revocation](#1-auto-confidential-persistent-linking-public-60s-grace-rotation-and-revocation)
  - [2. Zombie Approved-Client Pruning and Re-Approval Scope Retention](#2-zombie-approved-client-pruning-and-re-approval-scope-retention)
  - [3. Root Well-Known Discovery Routes, CORS Preflight, and Legacy Meta Tolerance](#3-root-well-known-discovery-routes-cors-preflight-and-legacy-meta-tolerance)
  - [4. Fast Non-Recursive get_tree, Large-Repo git ls-tree, and GET Retry](#4-fast-non-recursive-get_tree-large-repo-git-ls-tree-and-get-retry)
  - [5. Atomic ship_pull_request One-Click Write Tool and Gemini Permission Hygiene](#5-atomic-ship_pull_request-one-click-write-tool-and-gemini-permission-hygiene)
- [Regression Test Plan](#regression-test-plan)

## Summary

`github-mcp-gemini` remains zero-dependency on Node.js 22.13+ while closing five concrete reliability and UX defects that cause Gemini custom connectors to disconnect, time out on large monorepos, or trigger repeated confirmation prompts across new chat sessions.

## Verified Findings at HEAD

1. **Zero-grace refresh rotation revokes confidential Persistent Linking and concurrent tabs (`src/oauth.mjs:364-376`):** `ACCESS_MS` is 1 hour (`3_600_000 ms`). On `grant_type=refresh_token`, `grant()` deletes `hash(refresh_token)` from `store.refresh`, moves it straight into `store.used`, and calls `dropTokens(who.id)` on any repeat presentation. Google's Connected Apps OAuth 2.1 guide (`https://developers.google.com/connected-apps/mcp/oauth`) explicitly instructs servers to implement **Persistent Linking** by returning the exact same refresh token and extending its expiry so concurrent refreshes or missed rotation updates never unlink the user. Under OAuth 2.1 Section 4.3.1, confidential clients (`client_secret_post` / `client_secret_basic`, which Gemini uses via Dynamic Client Registration) already sender-constrain refresh tokens with `client_secret`, whereas only public PKCE clients (`token_endpoint_auth_method: "none"`) require refresh-token rotation.
2. **Zombie approved clients fill `MAX_APPROVED = 20` and re-approval resets scope to `read` (`src/oauth.mjs:25, 30, 178-185, 240`):** `pruneClients()` prunes only unapproved clients. Approved clients whose access and refresh tokens have all expired or been dropped stay in `store.clients` forever until `full()` blocks `/oauth/register` with HTTP `400`. In addition, `GET /oauth/authorize` always pre-selects `DEFAULT_NEW_SCOPE = "read"`, silently downgrading an already-approved `"merge"` client if the owner re-approves without re-selecting `"merge"`.
3. **Root `/.well-known/*` 404s, missing `OPTIONS` CORS preflight, missing `/oauth/revoke`, and `_meta` legacy rejection (`src/oauth.mjs:136-143`, `src/http.mjs:75-102`, `src/rpc.mjs:74-77`):** When `PUBLIC_URL` ends in `/mcp`, root `GET /.well-known/oauth-protected-resource` (shown in `docs/setup.md`) and `GET /.well-known/oauth-authorization-server` return `404`. `serveHttp` also lacks an `OPTIONS` `204` CORS handler (unlike `src/web.mjs`), `src/oauth.mjs` lacks `POST /oauth/revoke` (RFC 7009) for clean unlinking, and `src/rpc.mjs` returns `-32022` if a client passes a supported `LEGACY` version string inside `_meta["io.modelcontextprotocol/protocolVersion"]`.
4. **Unconditional `recursive=1` in `get_tree` and unretried `read_files` bursts (`src/tools/read.mjs:153, 204-207`, `src/github.mjs:13, 270`):** `get_tree` requests `?recursive=1` on the repository root tree even when `recursive` is `false`, timing out at `REQUEST_TIMEOUT_MS = 25_000` on multi-gigabyte monorepos. `read_files` fires up to 10 parallel `GET` requests without transient socket retry and catches only `GitHubError`, failing the whole batch on a single `TypeError: fetch failed`.
5. **Repeated Gemini permission popups across new chats (`support.google.com/gemini/answer/17209137`, threads `477912799` & `204879`, PRs `#3` / `#5` / `#7`):**
   - **Hardcoded write gate:** Google's Custom Apps policy currently requires manual confirmation on **every** write call (`readOnlyHint: false`), ignoring saved `"Allow"` settings on writes while honoring `"Allow"` silently on `readOnlyHint: true` read tools.
   - **In-chat `"Always allow"` state-reset bug:** Clicking `"Always allow"` on a write confirmation popup inside a Gemini chat flips saved Web Connector Settings back to `"Always ask"` (Google bug `477912799`), causing the **next new chat session** to start prompting on read-only tools too.
   - **Annotation constraint (`PR #3` vs `PR #5`):** Setting `openWorldHint: false` was tested in PR `#3` and reverted in PR `#5` because `openWorldHint: false` made Gemini prompt on every read call without an `"Always allow"` choice. Read tools must keep `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }`.
   - **4-call PR write amplification:** Shipping one PR currently requires 4 separate write calls (`commit_files`/`patch_files` -> `create_or_update_pull_request` -> `merge_pull_request` -> `delete_branch`), multiplying write popups 4x.

## Design Specification

### 1. Auto Confidential Persistent Linking, Public 60s Grace Rotation, and Revocation

- **Configurable TTLs and mode (`src/config.mjs`, `src/oauth.mjs`):**
  - `OAUTH_ACCESS_TTL_MS` (constructor `accessMs`, default `3_600_000` for unit-test backwards compatibility; production deployments may set `43_200_000` for 12 hours).
  - `OAUTH_REFRESH_TTL_MS` (constructor `refreshMs`, default `30 * 24 * 3_600_000`).
  - `OAUTH_REFRESH_GRACE_MS` (constructor `refreshGraceMs`, default `60_000`).
  - `OAUTH_REFRESH_MODE` (constructor `refreshMode`, `"auto"` default, `"persistent"`, or `"grace"`).
- **Token family metadata:** Tag `store.access` and `store.refresh` entries with `{ client, family, gen, exp }` (legacy entries without `family` default to `"legacy:" + client`, `gen: 0`).
- **Confidential Persistent Linking (`refreshMode === "auto"` with `Boolean(client.secret)`, or `refreshMode === "persistent"`):**
  - Verify client credentials (`client_secret_post` or `client_secret_basic`) and active `store.refresh[key]`.
  - Mint a fresh `access_token` in the same `family`, extend `store.refresh[key].exp = now() + refreshMs`, save, and return the presented `refresh_token` unchanged. Concurrent tabs and Google Persistent Linking refreshes become completely idempotent and race-free.
- **Public PKCE 60-second grace rotation (`refreshMode === "auto"` with `client.method === "none"`, or `refreshMode === "grace"`):**
  - Maintain an in-memory `Map` (`graceCache`) mapping `hash(oldRefresh)` to `{ client, family, gen, until: now + refreshGraceMs, accessExp, reply }`. Never write cleartext tokens to `oauth.json`.
  - If `hash(refresh_token)` is in `store.used`:
    - Return HTTP `200` with the cached `reply` (updating `expires_in`) when `graceCache` holds a non-expired entry for the same `client`, the client still exists in `store.clients`, and no token in `family` has advanced past `gen + 1`.
    - Otherwise call `dropFamily(who.id, usedRow.family)` (revoking only that token family rather than unrelated families on the same client) and return HTTP `400` `{ "error": "invalid_grant" }`.
- **RFC 7009 Revocation (`POST ${route}/oauth/revoke`):**
  - Advertise `revocation_endpoint: at("/oauth/revoke")` in `metadata`. Authenticate confidential clients if `client.secret` is set, drop the token family matching `params.token` (access or refresh), save, and return HTTP `200`.

### 2. Zombie Approved-Client Pruning and Re-Approval Scope Retention

- In `pruneClients()`, remove any `approved: true` client that has zero active `store.access` and zero active `store.refresh` rows and whose `Date.parse(c.approvedAt ?? c.at)` is older than `CODE_MS` (`5 * 60_000 ms`, protecting newly approved clients awaiting `/oauth/token` exchange).
- Increase `MAX_APPROVED` from `20` to `64` (configurable via `OAUTH_MAX_APPROVED` / `maxApproved` option in `createOAuth` so existing cap unit tests can pass `maxApproved: 20`).
- On `GET /oauth/authorize`, pre-select `client.scope` when `client.approved === true`, while keeping `"read"` pre-selected for all unapproved `client_id`s.

### 3. Root Well-Known Discovery Routes, CORS Preflight, and Legacy Meta Tolerance

- Add root `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, and `/.well-known/openid-configuration` to `wellKnown` in `src/oauth.mjs` alongside the `${route}`-prefixed and `${route}`-suffixed paths, and set `resourceMetadataUrl` to `${base.origin}/.well-known/oauth-protected-resource${route}`.
- Handle `OPTIONS` in `src/http.mjs` for `route` and `oauth.handles(pathname)` with HTTP `204` and standard CORS headers matching `src/web.mjs`.
- In `src/rpc.mjs`, treat `_meta["io.modelcontextprotocol/protocolVersion"]` values in `LEGACY` as valid legacy requests (`modern = false`), returning `-32022` only for versions outside `[MODERN, ...LEGACY]`.

### 4. Fast Non-Recursive get_tree, Large-Repo git ls-tree, and GET Retry

- **`get_tree` (`src/tools/read.mjs`):**
  - When `recursive` is `false`, walk the path segments of `path` using single-level `GET /repos/{owner}/{repo}/git/trees/{sha}` calls without `recursive=1`.
  - When `recursive` is `true` and `info.size > GREP_LARGE_REPO_KB` (`50_000`), call `checkouts.listTree()` in `src/checkout.mjs` (`git --git-dir <dir> ls-tree -r -l --full-tree <local>`) against the cached shallow bare clone.
- **Transient `GET` retry and per-file isolation (`src/github.mjs`, `src/tools/read.mjs`):**
  - Retry un-aborted `GET`/`HEAD` requests once (`150-300 ms` backoff) in `send()` on network `TypeError` or HTTP `502`/`503`/`504`.
  - Bound `read_files` concurrency to 5 and catch per-file transport errors inside `one()` so sibling files in the same call still return cleanly.

### 5. Atomic ship_pull_request One-Click Write Tool and Gemini Permission Hygiene

- **`ship_pull_request` (`src/tools/collab.mjs` + shared commit/patch helpers exported from `src/tools/git.mjs`):**
  - Flat Gemini-safe `inputSchema` (using only `ALLOWED` keywords in `test/rpc.test.mjs`, description containing `"always call this tool"`, registered as `write: true` in `test/scopes.test.mjs` with `annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }`).
  - Accepts `owner`, `repo`, `branch` (feature branch only; refused on default and protected branches), `message`, optional `files` and/or `patches`, `create_from`, `expected_head_sha`, `title` (PR title), `body` (PR body), `base` (target base branch, default `default_branch`), `draft`, optional `merge_method` (`"merge" | "squash" | "rebase"`), and optional `delete_branch` (boolean, defaults to `true` when `merge_method` is set).
  - Fails closed before any write if `merge_method` is set while `scope !== "merge"`, or if `branch` is default/protected. Otherwise writes one atomic verified commit on `branch`, opens or updates the PR into `base`, optionally merges pinned to that exact commit SHA (including `checksNote`), and optionally deletes the merged feature branch—collapsing 4 Gemini write confirmation popups into **1 `"Allow once"` click**.
- **Per-row `scripts/gemini-allow-tools.mjs` & `docs/setup.md` updates:**
  - Enhance `scripts/gemini-allow-tools.mjs` to inspect and set any individual `"Always ask"` per-tool rows on the Connector page to `"Allow"` after clicking the top-level `"Allow"` control (catching newly added tools after schema updates).
  - Expand `docs/setup.md` Section 5 to explain why writes still prompt once (`support.google.com/gemini/answer/17209137`), why clicking `"Always allow"` in chat must be avoided (resets saved read permissions back to `"Always ask"`), and how to remove duplicate stale connector entries at `https://myaccount.google.com/linkedapps`.

## Regression Test Plan

1. **`test/oauth.test.mjs`:**
   - Confidential `client_secret_post` client in default `"auto"` mode returns the identical `refresh_token` with extended expiry across sequential and concurrent `refresh()` calls (`200 OK`, Google Persistent Linking).
   - Public `token_endpoint_auth_method: "none"` client in `"auto"` mode rotates refresh tokens, returns `200` with the cached `(A_2, R_2)` pair on repeat `R_1` presentation within `refreshGraceMs`, and revokes only that token family (`400 invalid_grant`) when `clock` advances past `refreshGraceMs + 1` or after `R_2 -> R_3` rotation.
   - `POST /oauth/revoke` revokes the presented token's family and returns `200`.
   - Approved clients with expired/revoked tokens older than `CODE_MS` are pruned on `save()`, while newly approved clients within `CODE_MS` survive.
   - Re-opening `GET /oauth/authorize` for an approved `"merge"` client pre-selects `"merge"`, while unapproved clients still pre-select `"read"` even with `?access_level=merge`.
   - Root `/.well-known/*` routes return `200`, and `OPTIONS` preflights on `/mcp` and `/oauth/token` return `204` with CORS headers.
2. **`test/rpc.test.mjs` & `test/scopes.test.mjs`:**
   - `_meta["io.modelcontextprotocol/protocolVersion"] = "2025-11-25"` succeeds with legacy framing, `"2026-07-28"` succeeds with `resultType: "complete"`, and `"2030-01-01"` returns `-32022`.
   - `ship_pull_request` passes the `plain()` flat-schema check in `test/rpc.test.mjs`, is registered as `"write"` in `test/scopes.test.mjs`, allows commit + PR creation under `"write"` scope, and refuses `merge_method` unless `scope === "merge"`.
3. **`test/read-tools.test.mjs` & `test/write-tools.test.mjs`:**
   - `get_tree` with `recursive: false` never sends `recursive=1` in the GitHub API query string; `get_tree` with `recursive: true` on a repository with `size > 50_000` uses `checkouts.listTree`.
   - `read_files` retries a single transient `TypeError("fetch failed")` on `GET` and isolates a persistent per-file network error without failing sibling paths.
   - `ship_pull_request` commits files or patches, opens/updates a PR, merges pinned to the committed SHA, and deletes the feature branch in one call while refusing default or protected branches.

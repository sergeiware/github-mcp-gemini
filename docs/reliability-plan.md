# OAuth Refresh Resilience, Discovery, and Large-Repo Read Plan

## Founding Ask

- **App:** Gemini web app (`gemini.google.com`)
- **Date:** 2027-01-01
- **Privacy note (public repository):** Private host aliases, custom personal domain names, and internal harness repository file paths from the user's multi-repo prompt have been omitted from this public repository document; the full host-deployment design lives in the private harness repository.

```text
Investigate why our GitHub MCP connector frequently disconnects and why Gemini sessions constantly think it is unavailable, disconnected, or missing. Audit:
1. OAuth refresh-token concurrency revocation (src/oauth.mjs): ACCESS_MS = 3_600_000 (1h), and grant() rotates refresh tokens with zero grace window, moving the old hash straight into store.used and calling dropTokens(who.id) on any repeat presentation. Design a safe, standards-aligned fix (bounded idempotent grace window, token TTL tuning, and replay protection semantics).
2. Tool timeouts (50_000 ms in src/rpc.mjs) and large-repository read/tree reliability.
3. MCP protocol versioning (2026-07-28 vs. legacy in src/rpc.mjs), tools/list caching (ttlMs), OAuth metadata/well-known routes, MAX_APPROVED client limits, and Gemini connector quirks.
```

## Table of Contents

- [Summary](#summary)
- [Verified Findings at HEAD](#verified-findings-at-head)
- [Design Specification](#design-specification)
  - [1. Family-Scoped Refresh Grace Window and Persistent Mode](#1-family-scoped-refresh-grace-window-and-persistent-mode)
  - [2. Zombie Approved-Client Pruning and Re-Approval Scope Retention](#2-zombie-approved-client-pruning-and-re-approval-scope-retention)
  - [3. Root Well-Known Discovery Routes, CORS Preflight, and Legacy Meta Tolerance](#3-root-well-known-discovery-routes-cors-preflight-and-legacy-meta-tolerance)
  - [4. Fast Non-Recursive get_tree, Large-Repo git ls-tree, and GET Retry](#4-fast-non-recursive-get_tree-large-repo-git-ls-tree-and-get-retry)
- [Regression Test Plan](#regression-test-plan)

## Summary

`github-mcp-gemini` remains zero-dependency on Node.js 22.13+ while closing four concrete reliability defects that cause Gemini custom connectors to disconnect or time out during multi-tab sessions and large-repository reads.

## Verified Findings at HEAD

1. **Zero-grace refresh rotation revokes active clients (`src/oauth.mjs:364-376`):** `ACCESS_MS` is 1 hour (`3_600_000 ms`). On `grant_type=refresh_token`, `grant()` deletes `hash(refresh_token)` from `store.refresh`, moves it straight into `store.used`, and calls `dropTokens(who.id)` on any second presentation. Concurrent Gemini tabs/workers refreshing after 1 hour—or a single HTTP retry across a proxy blip—hit `store.used` milliseconds later and wipe the newly minted token pair. Furthermore, Google's Connected Apps OAuth 2.1 Persistent Linking documentation advises servers to support non-rotating refresh tokens when clients reuse the initial refresh token across refresh cycles.
2. **Zombie approved clients fill `MAX_APPROVED = 20` and re-approval resets scope to `read` (`src/oauth.mjs:25, 30, 178-185, 240`):** `pruneClients()` prunes only unapproved clients. Approved clients whose access and refresh tokens have all expired or been dropped stay in `store.clients` forever until `full()` blocks `/oauth/register` with HTTP `400`. In addition, `GET /oauth/authorize` always pre-selects `DEFAULT_NEW_SCOPE = "read"`, silently downgrading an already-approved `"merge"` client if the owner re-approves without re-selecting `"merge"`.
3. **Root `/.well-known/*` 404s, missing `OPTIONS` CORS preflight, and `_meta` legacy rejection (`src/oauth.mjs:136-143`, `src/http.mjs:75-102`, `src/rpc.mjs:74-77`):** When `PUBLIC_URL` ends in `/mcp`, root `GET /.well-known/oauth-protected-resource` (shown in `docs/setup.md`) and `GET /.well-known/oauth-authorization-server` return `404`. `serveHttp` also lacks an `OPTIONS` `204` CORS handler (unlike `src/web.mjs`), and `src/rpc.mjs` returns `-32022` if a client passes a supported `LEGACY` version string inside `_meta["io.modelcontextprotocol/protocolVersion"]`.
4. **Unconditional `recursive=1` in `get_tree` and unretried `read_files` bursts (`src/tools/read.mjs:153, 204-207`, `src/github.mjs:13, 270`):** `get_tree` requests `?recursive=1` on the repository root tree even when `recursive` is `false`, timing out at `REQUEST_TIMEOUT_MS = 25_000` on multi-gigabyte monorepos. `read_files` fires up to 10 parallel `GET` requests without transient socket retry and catches only `GitHubError`, failing the whole batch on a single `TypeError: fetch failed`.

## Design Specification

### 1. Family-Scoped Refresh Grace Window and Persistent Mode

- **Configurable TTLs and mode (`src/config.mjs`, `src/oauth.mjs`):**
  - `OAUTH_ACCESS_TTL_MS` (constructor `accessMs`, default `3_600_000` for unit-test backwards compatibility; production deployments may set `43_200_000` for 12 hours).
  - `OAUTH_REFRESH_TTL_MS` (constructor `refreshMs`, default `30 * 24 * 3_600_000`).
  - `OAUTH_REFRESH_GRACE_MS` (constructor `refreshGraceMs`, default `60_000`).
  - `OAUTH_REFRESH_MODE` (constructor `refreshMode`, `"grace"` default or `"persistent"`).
- **Token family metadata:** Tag `store.access` and `store.refresh` entries with `{ client, family, gen, exp }` (legacy entries without `family` default to `"legacy:" + client`, `gen: 0`).
- **60-second in-memory grace replay (`refreshMode = "grace"`):**
  - Maintain an in-memory `Map` (`graceCache`) mapping `hash(oldRefresh)` to `{ client, family, gen, until: now + refreshGraceMs, accessExp, reply }`. Never write cleartext tokens to `oauth.json`.
  - If `hash(refresh_token)` is in `store.used`:
    - Return HTTP `200` with the cached `reply` (updating `expires_in`) when `graceCache` holds a non-expired entry for the same `client`, the client still exists in `store.clients`, and no token in `family` has advanced past `gen + 1`.
    - Otherwise call `dropFamily(who.id, usedRow.family)` (revoking only that token family rather than unrelated families on the same client) and return HTTP `400` `{ "error": "invalid_grant" }`.
- **Non-rotating mode (`refreshMode = "persistent"`):** Mint a fresh `access_token` in the same `family`, extend `store.refresh[key].exp = now() + refreshMs`, and return the presented `refresh_token` unchanged.

### 2. Zombie Approved-Client Pruning and Re-Approval Scope Retention

- In `pruneClients()`, remove any `approved: true` client that has zero active `store.access` and zero active `store.refresh` rows and whose `Date.parse(c.approvedAt ?? c.at)` is older than `CODE_MS` (`5 * 60_000 ms`, protecting newly approved clients awaiting `/oauth/token` exchange).
- Increase `MAX_APPROVED` from `20` to `64` (configurable via `maxApproved` option in `createOAuth` so existing cap unit tests can pass `maxApproved: 20`).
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

## Regression Test Plan

1. **`test/oauth.test.mjs`:**
   - Concurrent/within-grace `refresh()` calls with `R_1` return `200` with the identical `(A_2, R_2)` pair and keep `A_2` valid.
   - Advancing `clock` past `refreshGraceMs + 1` (or rotating `R_2 -> R_3` first and then replaying `R_1`) returns `400 invalid_grant` and revokes that token family while a second family on the same client stays `200`.
   - `refreshMode: "persistent"` returns the identical `refresh_token` across multiple refresh cycles and extends its expiry.
   - Approved clients with expired/revoked tokens older than `CODE_MS` are pruned on `save()`, while newly approved clients within `CODE_MS` survive.
   - Re-opening `GET /oauth/authorize` for an approved `"merge"` client pre-selects `"merge"`, while unapproved clients still pre-select `"read"` even with `?access_level=merge`.
   - Root `/.well-known/*` routes return `200`, and `OPTIONS` preflights on `/mcp` and `/oauth/token` return `204` with CORS headers.
2. **`test/rpc.test.mjs`:**
   - `_meta["io.modelcontextprotocol/protocolVersion"] = "2025-11-25"` succeeds with legacy framing, `"2026-07-28"` succeeds with `resultType: "complete"`, and `"2030-01-01"` returns `-32022`.
3. **`test/read-tools.test.mjs`:**
   - `get_tree` with `recursive: false` never sends `recursive=1` in the GitHub API query string.
   - `get_tree` with `recursive: true` on a repository with `size > 50_000` uses `checkouts.listTree`.
   - `read_files` retries a single transient `TypeError("fetch failed")` on `GET` and isolates a persistent per-file network error without failing sibling paths.

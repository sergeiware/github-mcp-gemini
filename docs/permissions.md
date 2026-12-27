# Classic Token Scope Comparison and Permissions Model

This document compares every scope of a non-destructive GitHub classic personal access token (`audit_log`, `gist`, `manage_runners:org`, `notifications`, `project`, `read:org`, `repo`, `workflow`, `write:discussion`, `write:packages`, with no `delete_repo` or `admin:org`) against `github-mcp-gemini` and documents the hybrid GitHub App + scoped user-token model.

## Security and non-destructive guarantees

1. **GitHub App stays minimal:** The GitHub App installation token keeps only `Contents (R/W)`, `Issues (R/W)`, `Pull requests (R/W)`, and `Metadata (R)` — it does **not** grant `Administration: write` (which at GitHub also covers repository deletion).
2. **Scope-checked user token for creation and platform tools:** When `GITHUB_USER_TOKEN_COMMAND` (for example `gh auth token`), `GITHUB_USER_TOKEN_FILE`, or `GITHUB_USER_TOKEN` is configured alongside App auth, `github-mcp-gemini` reads the user token at call time and inspects GitHub's `x-oauth-scopes` header at server start and before the first user-token tool call. If `delete_repo` or `admin:org` is present, user-token tools are refused.
3. **Hard transport-level refusals:** `assertSafeRequest()` in `src/github.mjs` unconditionally refuses `DELETE /repos/{owner}/{repo}`, `POST /repos/{owner}/{repo}/transfer`, and `PATCH /repos/{owner}/{repo}` with `archived: true`, `visibility: "public"`, or `private: false` before any HTTP call.
4. **Private by default + fail-closed owner allowlist:** Every request that uses the user token (including 404 fallback from GitHub App auth, `create_repo`, and platform tools) enforces `ALLOWED_USER_TOKEN_OWNERS` (or `ALLOWED_CREATE_OWNERS`), failing closed when the list is empty. Requests for any other owner keep the GitHub App's 404 and never call the user token. User-wide tools (`list_notifications`, `list_gists`) drop any items belonging to owners outside the allowlist. `create_repo` creates private repositories unless `visibility: "public"` is explicitly passed.

## Classic token scope comparison

| Classic token scope | Area | MCP tools | Status | Notes / reason for any gap |
|---|---|---|---|---|
| `repo` | Repositories, code, branches, commits, issues, PRs, repo creation | `list_repos`, `get_repo_overview`, `get_tree`, `read_files`, `grep_repo`, `search_code`, `list_commits`, `compare_refs`, `create_branch`, `commit_files`, `patch_files`, `reset_branch`, `delete_branch`, `list_pull_requests`, `get_pull_request`, `create_or_update_pull_request`, `merge_pull_request`, `list_issues`, `get_issue`, `create_or_update_issue`, `add_comment`, `create_repo`, `get_repo_settings` | Covered | App token handles repo reads, PRs, issues, and verified commits. Scoped user token handles `create_repo` (orgs + personal user account, private by default, `auto_init` or template). Repo deletion, transfer, archival, and making private repos public are refused in code. |
| `workflow` | Actions workflows, runs, dispatch, rerun | `list_workflows`, `list_workflow_runs`, `get_workflow_run`, `trigger_workflow`, `rerun_workflow_run` | Covered | Workflow-run deletion is omitted by design. |
| `manage_runners:org` | Organization self-hosted runners | `list_org_runners` | Read-only | Lists runner online/busy status and labels. Registration-token minting and runner removal are omitted so secrets are never returned to a chat model and runners cannot be deleted accidentally. |
| `read:org` | Organization profile, members, teams | `get_org` | Covered | Read-only organization profile, member list, and team list. |
| `write:packages` | GitHub Packages | `list_packages` | Read-only | Lists organization packages by ecosystem (`npm`, `container`, `docker`, etc.). Binary uploads belong to package-manager CLIs (`npm`, `docker`, `uv`), not JSON-RPC text tools; package deletion is omitted. |
| `project` | GitHub Projects (v2) | `list_projects` | Read-only | Lists organization or user Projects (v2) via GraphQL. Project deletion is omitted. |
| `write:discussion` | Repository Discussions | `list_discussions`, `create_discussion` | Covered | Lists discussions and opens new discussions by category via GraphQL. Discussion deletion is omitted. |
| `gist` | Gists | `list_gists` | Read-only | Lists the authenticated user's gists via the user token. Gist deletion is omitted. |
| `notifications` | User notifications | `list_notifications` | Read-only | Lists the authenticated user's unread or all notifications via the user token. |
| `audit_log` | Organization audit log | None | Omitted (written reason) | `GET /orgs/{org}/audit-log` requires GitHub Enterprise Cloud and returns HTTP 404/403 on standard GitHub organizations. |
| *(Excluded)* `delete_repo`, `admin:org` | Repo deletion, transfer, org admin | None (refused) | Refused in code | Refused both by the startup/call-time `x-oauth-scopes` check and by `assertSafeRequest()` in `src/github.mjs`. |

## Recommended GitHub App permissions

Keep the private GitHub App minimal (do **not** grant `Administration: write` to the App):

- **Contents**: Read and write
- **Issues**: Read and write
- **Pull requests**: Read and write
- **Metadata**: Read-only

For `create_repo` and the platform/user-scoped tools, configure `GITHUB_USER_TOKEN_COMMAND` (for example `gh auth token`) or `GITHUB_USER_TOKEN_FILE` (mode `600`) with a token that has **no** `delete_repo` or `admin:org` scope, and set `ALLOWED_USER_TOKEN_OWNERS` (or `ALLOWED_CREATE_OWNERS`) to the exact owner accounts the user token is permitted to access. When the allowlist is empty, all user-token requests fail closed.

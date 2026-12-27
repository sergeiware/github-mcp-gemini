# Classic Token Scope Comparison and GitHub App Permissions

This document compares every scope of a typical non-destructive GitHub classic personal access token (`audit_log`, `gist`, `manage_runners:org`, `notifications`, `project`, `read:org`, `repo`, `workflow`, `write:discussion`, `write:packages`, with no `delete_repo` or `admin:org`) against `github-mcp-gemini` and lists the exact GitHub App permissions required.

## Destructive-action guarantees

`github-mcp-gemini` enforces non-destructive boundaries in code, even when the GitHub App holds **Administration: Read and write** (which GitHub requires for creating organization repositories):

- **No repository deletion:** No tool deletes a repository, and `assertSafeRequest()` in `src/github.mjs` unconditionally refuses `DELETE /repos/{owner}/{repo}` before any HTTP call.
- **No repository transfer:** No tool transfers a repository, and `assertSafeRequest()` unconditionally refuses `POST /repos/{owner}/{repo}/transfer` before any HTTP call.
- **No accidental archival:** `update_repo_settings` is disabled by default (`ADMIN_TOOLS=1` required) and refuses `archived`, `visibility`, or `default_branch` changes unless `confirm` is explicitly set to `"owner/repo"`.
- **No runner or package deletion:** Runner, package, and project tools are read-only; no tool mints runner registration tokens or deletes runners, packages, discussions, or workflow runs.

## Classic token scope comparison

| Classic token scope | Area | MCP tools | Status | Notes / reason for any gap |
|---|---|---|---|---|
| `repo` | Repositories, code, branches, commits, issues, PRs, settings | `list_repos`, `get_repo_overview`, `get_tree`, `read_files`, `grep_repo`, `search_code`, `list_commits`, `compare_refs`, `create_branch`, `commit_files`, `patch_files`, `reset_branch`, `delete_branch`, `list_pull_requests`, `get_pull_request`, `create_or_update_pull_request`, `merge_pull_request`, `list_issues`, `get_issue`, `create_or_update_issue`, `add_comment`, `create_repo`, `get_repo_settings`, `update_repo_settings`, `set_repo_topics` | Covered | `create_repo` defaults to `visibility="private"` and supports orgs (`POST /orgs/{org}/repos`), user accounts (`POST /user/repos` when `GITHUB_USER_TOKEN` or `GITHUB_TOKEN` is configured), `auto_init`, and templates. Repo deletion and transfer are refused in code. |
| `workflow` | Actions workflows, runs, dispatch, workflow file edits | `list_workflows`, `list_workflow_runs`, `get_workflow_run`, `trigger_workflow`, `rerun_workflow_run`, plus `commit_files`/`patch_files` on `.github/workflows/*.yml` | Covered | Workflow-run deletion is omitted by design. |
| `manage_runners:org` | Organization self-hosted runners | `list_org_runners` | Read-only | Lists runner online/busy state and labels. Registration-token minting and runner removal are omitted so secrets are never returned to a chat model and runners cannot be deleted accidentally. |
| `read:org` | Organization profile, members, teams | `get_org` | Covered | Read-only organization profile, member list, and team list. |
| `write:packages` | GitHub Packages | `list_packages` | Read-only | Lists organization packages by ecosystem (`npm`, `container`, `docker`, etc.). Binary uploads belong to package-manager CLIs (`npm`, `docker`, `uv`), not JSON-RPC text tools; package deletion is omitted. |
| `project` | GitHub Projects (v2) | `list_projects` | Read-only | Lists organization or user Projects (v2) via GraphQL. Project deletion is omitted. |
| `write:discussion` | Repository Discussions | `list_discussions`, `create_discussion` | Covered | Lists discussions and opens new discussions by category via GraphQL. Discussion deletion is omitted. |
| `gist` | Gists | None | Omitted (written reason) | GitHub's Gists REST API (`/gists`) does not accept GitHub App installation tokens (user tokens only). Gists are personal scratch artifacts outside repository workflows and are omitted to keep the tool surface compact. |
| `notifications` | User notifications | None | Omitted (written reason) | GitHub's `/notifications` endpoint is strictly user-scoped and unsupported by GitHub App installation tokens. |
| `audit_log` | Organization audit log | None | Omitted (written reason) | `GET /orgs/{org}/audit-log` requires GitHub Enterprise Cloud and returns HTTP 404/403 on standard GitHub organizations. |
| *(Excluded)* `delete_repo`, `admin:org` | Repo deletion, transfer, org admin | None (refused) | Refused in code | Blocked unconditionally in `src/github.mjs` (`assertSafeRequest`). |

## Exact GitHub App permissions

Configure the private GitHub App with these exact permissions (and approve the updated permissions on the organization installation):

### Repository permissions

| Permission | Access | Used by |
|---|---|---|
| **Administration** | Read and write | `create_repo` (`POST /orgs/{org}/repos` and template generation), `get_repo_settings`, `update_repo_settings`, `set_repo_topics` (deletion and transfer are blocked in server code) |
| **Actions** | Read and write | `list_workflows`, `list_workflow_runs`, `get_workflow_run`, `trigger_workflow`, `rerun_workflow_run` |
| **Contents** | Read and write | Code reads, branches, `commit_files`, `patch_files`, `grep_repo` |
| **Discussions** | Read and write | `list_discussions`, `create_discussion` |
| **Issues** | Read and write | `list_issues`, `get_issue`, `create_or_update_issue`, `add_comment` |
| **Metadata** | Read-only | Required by GitHub Apps for repository reads |
| **Packages** | Read-only | `list_packages` |
| **Pull requests** | Read and write | `list_pull_requests`, `get_pull_request`, `create_or_update_pull_request`, `merge_pull_request` |
| **Workflows** | Read and write | Editing `.github/workflows/*.yml` via `commit_files` or `patch_files` |

### Organization permissions

| Permission | Access | Used by |
|---|---|---|
| **Members** | Read-only | `get_org` (members and teams) |
| **Projects** | Read-only | `list_projects` |
| **Self-hosted runners** | Read-only | `list_org_runners` |

### Personal user repositories (`POST /user/repos`)

GitHub App installation tokens can create repositories in an organization (`POST /orgs/{org}/repos`), but GitHub's API requires a **user token** for personal user repositories (`POST /user/repos`). To enable `create_repo` for a personal user account alongside GitHub App authentication, set `GITHUB_USER_TOKEN_FILE` (mode `600`, or `GITHUB_USER_TOKEN`) to a token that has `repo` (without `delete_repo`).

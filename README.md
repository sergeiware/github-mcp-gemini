# github-mcp-gemini

A zero-dependency remote MCP server that gives the Gemini app (`gemini.google.com`) read and write access to GitHub, shown in Gemini as **GitHub**, with surgical file patching and GitHub-verified signed commits.

Built on [marciob/github-mcp](https://github.com/marciob/github-mcp) (MIT) and hardened for Gemini custom connectors.

## Highlights

- **Zero npm dependencies**: runs on Node.js 22.13+ using built-in `fetch` and `node:crypto`.
- **Exact display name**: advertises `serverInfo.name = "GitHub"` and `serverInfo.title = "GitHub"`.
- **Surgical file patching (`patch_files`)**: exact search-and-replace across one or more files in a single atomic commit without re-sending entire files. Fails closed on missing targets, ambiguous matches, or binary files.
- **Verified signed commits (`VERIFY_COMMITS=1`)**: writes commits via GitHub's GraphQL `createCommitOnBranch` mutation so GitHub signs them with the **Verified** badge (enabled by default with GitHub App auth, opt-in with fine-grained PATs).
- **GitHub App authentication**: supports a private **GitHub App** (RS256 JWT + cached 1-hour installation tokens). The server reaches every repository that the App or token reaches; there is no second list to maintain. `PROTECTED_BRANCHES` guards branches.
- **Gemini-compatible OAuth 2.1 + schemas**: dynamic client registration with allowed redirect hosts and flat JSON schemas (no `anyOf`, `$ref`, or `additionalProperties`).

## Differences from GitHub's official MCP server and from marciob/github-mcp

| Capability | GitHub official MCP (`api.githubcopilot.com/mcp`) | `marciob/github-mcp` | `github-mcp-gemini` |
|---|---|---|---|
| Display name in Gemini | Fixed (`GitHub MCP Server`, cannot be renamed) | `github-mcp` | **`GitHub`** (exact) |
| Surgical multi-file patching | Not available (full-file rewrites) | Not available (`commit_files` full-file only) | **`patch_files`** (atomic search-and-replace, fail-closed) |
| Verified signed commits | Unsigned REST commits | Unsigned REST git-data commits | **GraphQL `createCommitOnBranch`** (GitHub **Verified** badge) |
| GitHub App auth (per-repo installation) | OAuth App / PAT | Fine-grained PAT only | **GitHub App (RS256 JWT + cached installation token)** or fine-grained PAT |
| Tool schema size and Gemini compatibility | ~43 verbose tools; dynamic registration issues | 21 flat Gemini-safe tools | **36 flat Gemini-safe tools** (adds `patch_files`, `create_repo`, Actions/org/packages/projects/discussions/gists/notifications) |
| Setup guide and Gemini Allow automation | Manual | Basic README | **`docs/setup.md`, `scripts/setup.sh`, `scripts/gemini-allow-tools.mjs`** |

Summary of changes from `marciob/github-mcp`:

1. Added `patch_files` for atomic multi-file exact search-and-replace edits (fail-closed on missing match, ambiguous match unless `replace_all: true`, or binary files).
2. Added GraphQL `createCommitOnBranch` support (`VERIFY_COMMITS=1`, default on for GitHub App auth) so commits receive GitHub's **Verified** signature badge.
3. Added zero-dependency GitHub App authentication (`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`) with RS256 JWT signing and automatic installation token caching/refresh.
4. Set `serverInfo.name` and `serverInfo.title` to `"GitHub"` so Gemini displays the connector as **GitHub**.
5. Added a full setup guide (`docs/setup.md`), interactive environment setup script (`scripts/setup.sh`), and a zero-dependency Chrome CDP helper (`scripts/gemini-allow-tools.mjs`) to set every tool on the connector to **Allow**.

## Tools

See [docs/permissions.md](docs/permissions.md) for the full classic-token scope comparison and exact GitHub App permissions table.

Read (23):

| Tool | What it does |
|---|---|
| `list_repos` | Lists the repositories that the token reaches. |
| `get_repo_overview` | Returns default branch, branches, top-level tree, and README. |
| `get_tree` | Lists files under a directory (one level or recursive). |
| `read_files` | Reads up to 10 files (truncates long files at 2,000 lines with pagination). |
| `grep_repo` | Searches every matching line in one repository tarball at any ref. |
| `search_code` | GitHub search for code, issues, and pull requests. |
| `list_commits` | Lists recent commits on a branch or path. |
| `compare_refs` | Shows commits and unified diff between two refs. |
| `list_pull_requests` | Lists pull requests. |
| `get_pull_request` | Shows a pull request, its diff, and optional comments/reviews. |
| `list_issues` | Lists issues. |
| `get_issue` | Shows an issue with its comments. |
| `get_repo_settings` | Reads visibility, fork source, archive state, features, merge options, and topics. |
| `list_workflows` | Lists GitHub Actions workflows in a repository. |
| `list_workflow_runs` | Lists recent GitHub Actions workflow runs with optional filters. |
| `get_workflow_run` | Shows one workflow run and its jobs. |
| `list_org_runners` | Lists organization self-hosted runners (read-only). |
| `get_org` | Shows organization profile, members, and teams (read-only). |
| `list_packages` | Lists organization packages by ecosystem (read-only). |
| `list_projects` | Lists organization or user Projects (v2) via GraphQL (read-only). |
| `list_discussions` | Lists repository Discussions via GraphQL. |
| `list_gists` | Lists the authenticated user's gists (read-only). |
| `list_notifications` | Lists the authenticated user's notifications (read-only). |

Write (13, removed when `READ_ONLY=1`; repository deletion and transfer are unconditionally refused in code):

| Tool | What it does |
|---|---|
| `create_repo` | Creates an organization or user repository (private by default; explicit `visibility="public"` for public; supports `auto_init` or template generation). |
| `patch_files` | Applies exact search-and-replace edits to one or more files in one commit without resending full files. |
| `commit_files` | Writes one commit with full file contents or deletions; creates the branch if missing. |
| `create_branch` | Creates a new branch from a ref. |
| `reset_branch` | Force-moves a branch (blocked on `PROTECTED_BRANCHES`); returns previous SHA. |
| `delete_branch` | Deletes a non-default branch (blocked on `PROTECTED_BRANCHES`); returns previous SHA. |
| `create_or_update_pull_request` | Opens, edits, closes, or reopens a pull request. |
| `merge_pull_request` | Merges with merge, squash, or rebase, pinned to the expected head SHA, or to the current head when none is given. |
| `create_or_update_issue` | Opens or edits an issue. |
| `add_comment` | Comments on an issue or pull request. |
| `trigger_workflow` | Dispatches a `workflow_dispatch` event on a ref. |
| `rerun_workflow_run` | Reruns a workflow run (all jobs or failed jobs only). |
| `create_discussion` | Opens a new repository Discussion under a named category. |

Settings (2, enabled only with `ADMIN_TOOLS=1`):

| Tool | What it does |
|---|---|
| `update_repo_settings` | Updates repository settings (`confirm: "owner/repo"` required for visibility, archive, or default branch). |
| `set_repo_topics` | Replaces repository topics. |

## Quick start

See [docs/setup.md](docs/setup.md) for the complete walkthrough (GitHub App creation, fine-grained PAT option, HTTPS hosting, OAuth approval, and Gemini tool permissions).

```bash
./scripts/setup.sh
set -a && source ~/.github-mcp-gemini/env && set +a
npm start
```

### Required Gemini step: set every tool to Allow

Writes from Gemini require every tool on the custom connector to be set to **Allow** (and repeated after any remove/re-add):

1. Open [gemini.google.com](https://gemini.google.com) -> **Settings** -> **Personalize** -> **Connectors**.
2. Scroll to the custom connectors section and open **GitHub**.
3. Choose **Allow** at the top of the tool list.

Or automate it against a Chrome session started with `--remote-debugging-port=9222`:

```bash
node scripts/gemini-allow-tools.mjs --connector GitHub --cdp-url http://127.0.0.1:9222
```

## Configuration

| Variable | Required | Description |
|---|---|---|
| `PUBLIC_URL` | Yes | Public HTTPS URL of the MCP endpoint (e.g. `https://host.example/mcp`). |
| `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_FILE` | App auth | Private GitHub App credentials (recommended; key file must be mode `600`). |
| `GITHUB_APP_2_ID`, `GITHUB_APP_2_INSTALLATION_ID`, `GITHUB_APP_2_PRIVATE_KEY_FILE` | No | A second private App, for repositories of another account. Continue with `GITHUB_APP_3_…`. A private App installs only on the account that owns it. |
| `GITHUB_TOKEN_FILE` or `GITHUB_TOKEN` | PAT auth | Fine-grained GitHub PAT (file mode `600` recommended). |
| `GITHUB_USER_TOKEN_FILE` or `GITHUB_USER_TOKEN` | No | Optional user token (must not carry `delete_repo` or `admin:org`) used alongside GitHub App auth for `create_repo` and platform/user-scoped tools. |
| `GITHUB_USER_TOKEN_COMMAND` | No | Command executed at call time to read a user token (e.g. `gh auth token`), never stored on disk or logged. |
| `ALLOWED_CREATE_OWNERS` | No | Comma-separated allowlist of organization or user accounts that `create_repo` is permitted to target. |
| `VERIFY_COMMITS` | No | `1` to commit via GraphQL `createCommitOnBranch` for GitHub-verified commits (default `1` for App auth, `0` for PAT). |
| `PROTECTED_BRANCHES` | No | Comma-separated branch patterns protected from force-reset and delete (e.g. `main,release/*`). |
| `READ_ONLY` | No | `1` to disable all write tools. |
| `ADMIN_TOOLS` | No | `1` to enable `update_repo_settings` and `set_repo_topics`. |
| `APPROVAL_SECRET_FILE` or `APPROVAL_SECRET` | No | Secret for the OAuth approval page (auto-generated in `DATA_DIR/approval.secret` if unset). |
| `DATA_DIR` | No | State directory for OAuth tokens and approval secret. Default `~/.github-mcp-gemini`. |
| `HOST` / `PORT` | No | Bind host (`127.0.0.1`) and port (`7814`). |
| `ALLOWED_REDIRECT_HOSTS` | No | Comma-separated OAuth redirect hosts (defaults to Gemini's hosts). An entry that starts with `https://` allows only that exact callback URL. Localhost is always allowed. |

## Tests

```bash
npm test
```

## License

MIT. See [LICENSE](LICENSE).

// Puts the parts together: GitHub client, policy, tools, MCP server.
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ICONS } from "./icon.mjs";

const execFileAsync = promisify(execFile);

function tokenCommandProvider(command) {
  const parts = String(command).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const [bin, ...args] = parts;
  return async ({ signal } = {}) => {
    try {
      const { stdout } = await execFileAsync(bin, args, { timeout: 10_000, maxBuffer: 64 * 1024, signal });
      const tok = stdout.trim();
      if (!tok) throw new Error("empty token output");
      return tok;
    } catch {
      throw new Error("Could not read GitHub user token from configured command");
    }
  };
}
import { createServer } from "./rpc.mjs";
import { createGitHub, createGitHubAppAuth } from "./github.mjs";
import { createPolicy } from "./policy.mjs";
import { createCheckouts } from "./checkout.mjs";
import { readTools } from "./tools/read.mjs";
import { toolContext } from "./tools/context.mjs";
import { gitTools } from "./tools/git.mjs";
import { collabTools } from "./tools/collab.mjs";
import { adminTools } from "./tools/admin.mjs";
import { repoTools } from "./tools/repos.mjs";
import { platformTools } from "./tools/platform.mjs";

export function packageVersion() {
  try {
    return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0";
  }
}

// The first 512 characters stand alone, because one client reads no more.
export function instructions({ readOnly, adminTools: admin }) {
  return (
    "This server gives access to GitHub: repositories, files, code search, issues and pull requests. " +
    "The code and the issues change all the time: always call a tool to get them, and never answer from memory or from an earlier chat. " +
    (readOnly ? "" : "To change a repository: commit to a new branch, open a pull request, then merge it with merge_pull_request. Do not commit to the default branch. ") +
    "Start with list_repos to find a repository, then get_repo_overview. Read code with get_tree and read_files. " +
    (readOnly
      ? "This server is read-only."
      : "Read the files before you change them. Use patch_files for targeted edits or commit_files for full files (all files of one change in one commit). " +
        "Never say that a change is done before a tool confirms it, and give the user the link from the result." +
        (admin ? " To rename a repository or change visibility, archive or the default branch, ask the user first, then call update_repo_settings with confirm. Deletion is disabled: direct the user to https://github.com/<owner>/<repo>/settings." : ""))
  );
}

export function createApp({ config, fetch = globalThis.fetch }) {
  const userAgent = `github-mcp-gemini/${packageVersion()}`;
  const userTokenProvider = config.githubUserTokenCommand ? tokenCommandProvider(config.githubUserTokenCommand) : null;
  const allowedUserTokenOwners = config.allowedUserTokenOwners ?? config.allowedCreateOwners ?? [];
  const gh = config.githubApps
    ? createGitHub({
        installations: config.githubApps.map((app) => createGitHubAppAuth({ ...app, apiUrl: config.githubApiUrl, fetch, userAgent })),
        userToken: config.githubUserToken ?? null,
        userTokenProvider,
        allowedUserTokenOwners,
        apiUrl: config.githubApiUrl,
        fetch,
        userAgent,
      })
    : createGitHub({ token: config.githubToken, userTokenProvider, allowedUserTokenOwners, apiUrl: config.githubApiUrl, fetch, userAgent });
  const policy = createPolicy({ protectedBranches: config.protectedBranches, allowedOwners: config.allowedOwners ?? [] });
  const ctx = toolContext({
    gh,
    policy,
    appAuth: Boolean(config.githubApps),
    verifyCommits: Boolean(config.verifyCommits),
    protectDefaultBranch: Boolean(config.protectDefaultBranch),
    allowForcePush: config.allowForcePush !== false,
    allowedCreateOwners: allowedUserTokenOwners,
    neverPublicRepos: config.neverPublicRepos ?? [],
    neverPublicRepoIds: config.neverPublicRepoIds ?? [],
  });
  ctx.checkouts = createCheckouts({ dataDir: config.dataDir, cloneUrl: config.githubCloneUrl, tokenFor: gh.tokenFor });
  const all = [...readTools(ctx), ...gitTools(ctx), ...collabTools(ctx), ...repoTools(ctx), ...platformTools(ctx), ...adminTools(ctx)];
  // Settings tools need ADMIN_TOOLS on, and READ_ONLY removes every write.
  const tools = all.filter((t) => (!t.admin || config.adminTools) && (!t.write || !config.readOnly));
  const server = createServer({
    tools,
    instructions: instructions(config),
    serverInfo: { name: "GitHub", title: "GitHub", version: packageVersion(), icons: ICONS },
  });
  return { server, gh, policy, tools };
}

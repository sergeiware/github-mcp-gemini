// The configuration, from environment variables. Each secret can come from
// the variable itself or from a file (the variable with _FILE after it). A
// file is better, because a variable can show in a process list or a log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DEFAULT_REDIRECT_HOSTS } from "./oauth.mjs";

const csv = (s) => String(s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const flag = (v) => ["1", "true", "yes"].includes(String(v ?? "").toLowerCase());

function secret(env, name) {
  if (env[`${name}_FILE`]) {
    const file = env[`${name}_FILE`].replace(/^~(?=\/)/, os.homedir());
    const mode = fs.statSync(file).mode & 0o077;
    if (mode !== 0) throw new Error(`${file} can be read by other users. Run: chmod 600 ${file}`);
    const dirMode = fs.statSync(path.dirname(file)).mode & 0o077;
    if (dirMode & 0o022) throw new Error(`other users can write to ${path.dirname(file)}. Run: chmod 700 ${path.dirname(file)}`);
    return fs.readFileSync(file, "utf8").trim();
  }
  return env[name]?.trim() || null;
}

// A private GitHub App installs only on the account that owns it, so each
// account has its own App: GITHUB_APP_*, then GITHUB_APP_2_*, and so on.
function appsOf(env) {
  const apps = [];
  for (let n = 1; ; n++) {
    const prefix = n === 1 ? "GITHUB_APP" : `GITHUB_APP_${n}`;
    const app = {
      appId: env[`${prefix}_ID`]?.trim() || null,
      installationId: env[`${prefix}_INSTALLATION_ID`]?.trim() || null,
      privateKey: secret(env, `${prefix}_PRIVATE_KEY`),
    };
    const set = Object.values(app).filter(Boolean).length;
    if (set === 0) return apps;
    if (set < 3) throw new Error(`GitHub App auth requires ${prefix}_ID, ${prefix}_INSTALLATION_ID, and ${prefix}_PRIVATE_KEY_FILE (or ${prefix}_PRIVATE_KEY)`);
    apps.push(app);
  }
}

export function loadConfig(env = process.env) {
  const dataDir = (env.DATA_DIR || path.join(os.homedir(), ".github-mcp-gemini")).replace(/^~(?=\/)/, os.homedir());

  const githubToken = secret(env, "GITHUB_TOKEN");
  const githubApps = appsOf(env);
  const hasApp = githubApps.length > 0;
  const githubUserToken = secret(env, "GITHUB_USER_TOKEN") || (hasApp ? githubToken : null);
  const githubUserTokenCommand = env.GITHUB_USER_TOKEN_COMMAND?.trim() || null;
  const allowedUserTokenOwners = csv(env.ALLOWED_USER_TOKEN_OWNERS || env.ALLOWED_CREATE_OWNERS).map((o) => o.toLowerCase());
  const allowedCreateOwners = allowedUserTokenOwners;
  if (!githubToken && !hasApp) {
    throw new Error("set GITHUB_TOKEN_FILE (mode 600) or GITHUB_TOKEN, or configure GitHub App auth (GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY_FILE)");
  }

  if (!env.PUBLIC_URL) throw new Error("set PUBLIC_URL: the https address of the MCP endpoint, such as https://host.example/7f3a9c...");
  let publicUrl = env.PUBLIC_URL.replace(/\/+$/, "");
  const u = new URL(publicUrl);
  let route = u.pathname.replace(/\/+$/, "");
  if (!route) {
    route = "/mcp";
    publicUrl += route;
  }

  // The approval secret: from the configuration, or made once and kept in
  // the data directory.
  let approvalSecret = secret(env, "APPROVAL_SECRET");
  let approvalSecretFile = null;
  if (!approvalSecret) {
    approvalSecretFile = path.join(dataDir, "approval.secret");
    try {
      approvalSecret = fs.readFileSync(approvalSecretFile, "utf8").trim();
    } catch {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      approvalSecret = crypto.randomBytes(24).toString("base64url");
      fs.writeFileSync(approvalSecretFile, approvalSecret + "\n", { mode: 0o600 });
    }
  }

  const adminToken = secret(env, "ADMIN_TOKEN");
  if (adminToken && adminToken === approvalSecret) throw new Error("ADMIN_TOKEN and APPROVAL_SECRET must differ");

  const port = Number(env.PORT || 7814);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT is a number from 0 to 65535");

  // Verified commits via GraphQL createCommitOnBranch: default on for GitHub
  // App auth, opt-in via VERIFY_COMMITS=1 for PAT auth.
  const verifyCommits = env.VERIFY_COMMITS !== undefined ? flag(env.VERIFY_COMMITS) : hasApp;

  return {
    githubToken,
    githubUserToken,
    githubUserTokenCommand,
    allowedUserTokenOwners,
    allowedCreateOwners,
    allowedOwners: csv(env.ALLOWED_OWNERS).map((o) => o.toLowerCase()),
    neverPublicRepos: csv(env.NEVER_PUBLIC_REPOS).map((r) => r.toLowerCase()),
    neverPublicRepoIds: csv(env.NEVER_PUBLIC_REPO_IDS),
    githubApps: hasApp ? githubApps : null,
    githubApiUrl: env.GITHUB_API_URL || "https://api.github.com",
    githubCloneUrl: env.GITHUB_CLONE_URL || "https://github.com",
    publicUrl,
    route,
    approvalSecret,
    approvalSecretFile,
    adminToken,
    host: env.HOST || "127.0.0.1",
    port,
    dataDir,
    oauthFile: path.join(dataDir, "oauth.json"),
    protectedBranches: csv(env.PROTECTED_BRANCHES),
    protectDefaultBranch: env.ALLOW_DEFAULT_BRANCH_WRITES === undefined ? true : !flag(env.ALLOW_DEFAULT_BRANCH_WRITES),
    allowForcePush: flag(env.ALLOW_FORCE_PUSH),
    readOnly: flag(env.READ_ONLY),
    adminTools: flag(env.ADMIN_TOOLS),
    verifyCommits,
    redirectHosts: env.ALLOWED_REDIRECT_HOSTS ? csv(env.ALLOWED_REDIRECT_HOSTS) : DEFAULT_REDIRECT_HOSTS,
  };
}

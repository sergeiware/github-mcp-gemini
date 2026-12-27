#!/usr/bin/env node
// The command line: start the server, check the token, manage OAuth clients.
import crypto from "node:crypto";
import { loadConfig } from "../src/config.mjs";
import { createApp, packageVersion } from "../src/app.mjs";
import { createOAuth } from "../src/oauth.mjs";
import { serveHttp } from "../src/http.mjs";

const HELP = `github-mcp-gemini ${packageVersion()}

Usage:
  github-mcp-gemini serve          Start the MCP server over HTTP
  github-mcp-gemini check          Check GitHub auth and print the configuration
  github-mcp-gemini clients        List the OAuth clients (such as Gemini)
  github-mcp-gemini revoke <id>    Remove one OAuth client and its tokens ("all" for every client)
  github-mcp-gemini random         Print a random value, for a route, a secret or a token

Configuration: environment variables. See README.md and docs/setup-guide.md.`;

const log = (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);

function oauthOf(config) {
  return createOAuth({
    approvalSecret: config.approvalSecret,
    publicUrl: config.publicUrl,
    route: config.route,
    file: config.oauthFile,
    redirectHosts: config.redirectHosts,
    title: "GitHub",
    log,
  });
}

async function main([cmd, ...rest]) {
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return console.log(HELP);
  if (cmd === "random") return console.log(crypto.randomBytes(16).toString("hex"));

  const config = loadConfig();

  if (cmd === "serve") {
    const { server, gh, tools } = createApp({ config });
    if (gh.hasUserToken) {
      try {
        const checked = await gh.checkUserTokenScopes();
        log(`user token scope check passed (${checked.scopes.length ? checked.scopes.join(", ") : "fine-grained"})`);
      } catch (e) {
        log(`user token scope check refused user-token tools: ${e.message}`);
      }
    }
    const oauth = oauthOf(config);
    const running = await serveHttp({ server, adminToken: config.adminToken, oauth, route: config.route, host: config.host, port: config.port, log });
    log(`github-mcp-gemini ${packageVersion()} listens on http://${config.host}:${running.port}${config.route} for ${config.publicUrl}`);
    log(`${tools.length} tools${config.readOnly ? " (read-only)" : ""}${config.adminTools && !config.readOnly ? " (with settings tools)" : ""}${config.verifyCommits ? " (verified commits)" : ""}. Auth: ${config.githubApps ? "GitHub App" : "PAT"}. Protected branches: ${config.protectedBranches.join(", ") || "none"}`);
    if (config.approvalSecretFile) log(`approval secret: in ${config.approvalSecretFile}`);
    const stop = () => running.close().then(() => process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    return;
  }

  if (cmd === "check") {
    const { gh, tools } = createApp({ config });
    if (config.githubApps) {
      for (const installation of gh.installations) {
        const r = await gh.request("GET", "/installation/repositories", { query: { per_page: 5 }, installation });
        console.log(`Auth mode: GitHub App (installation ${installation.id} on ${await installation.account()})`);
        console.log(`Accessible repositories: ${r.data.total_count ?? r.data.repositories?.length ?? 0}`);
        console.log(`Rate limit left: ${r.headers.get("x-ratelimit-remaining")} of ${r.headers.get("x-ratelimit-limit")}`);
      }
    } else {
      const r = await gh.request("GET", "/user");
      console.log(`GitHub user: ${r.data.login}`);
      const scopes = r.headers.get("x-oauth-scopes");
      console.log(`Token type: ${scopes === null ? "fine-grained (permissions are set on github.com)" : `classic, scopes: ${scopes || "none"}`}`);
      console.log(`Rate limit left: ${r.headers.get("x-ratelimit-remaining")} of ${r.headers.get("x-ratelimit-limit")}`);
    }
    console.log(`Public URL: ${config.publicUrl}`);
    console.log(`Listens on: http://${config.host}:${config.port}${config.route}`);
    console.log(`Allowed redirect hosts: ${config.redirectHosts.join(", ")}`);
    console.log(`Verified commits (GraphQL): ${config.verifyCommits ? "enabled" : "disabled"}`);
    console.log(`Protected branches: ${config.protectedBranches.join(", ") || "none"}`);
    console.log(`Tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);
    console.log(`Admin token: ${config.adminToken ? "set" : "not set"}`);
    console.log(`Approval secret: ${config.approvalSecretFile ? `in ${config.approvalSecretFile}` : "set"}`);
    return;
  }

  if (cmd === "clients") {
    const rows = oauthOf(config).clients();
    if (rows.length === 0) return console.log("No OAuth client.");
    for (const c of rows) console.log(`${c.id}  ${c.approved ? "approved" : "not approved"}  ${c.at.slice(0, 16)}  ${c.name}  ${c.redirectHosts.join(" ")}`);
    return;
  }

  if (cmd === "revoke") {
    const id = rest[0];
    if (!id) throw new Error("give a client id from: github-mcp-gemini clients (or all)");
    if (!oauthOf(config).revoke(id)) throw new Error(`no client ${id}`);
    return console.log(id === "all" ? "Removed all clients and tokens." : `Removed ${id} and its tokens.`);
  }

  throw new Error(`unknown command: ${cmd}\n\n${HELP}`);
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`github-mcp-gemini: ${e.message}\n`);
  process.exit(1);
});

import { ToolError } from "../rpc.mjs";
import { seg, ownerFromPath } from "../github.mjs";
import { ALWAYS, OWNER, REPO, str, int, bool, oneOf, day } from "./common.mjs";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const ACT = "To trigger or create this item, always call this tool, and never say it is done before the tool confirms it.";

const PACKAGE_TYPES = ["npm", "maven", "rubygems", "docker", "nuget", "container"];
const RUN_STATUSES = [
  "completed",
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
  "in_progress",
  "queued",
  "requested",
  "waiting",
  "pending",
];

function notificationOwner(n) {
  if (n?.repository?.owner?.login) return String(n.repository.owner.login).toLowerCase();
  const full = String(n?.repository?.full_name ?? "");
  const slash = full.indexOf("/");
  return slash > 0 ? full.slice(0, slash).toLowerCase() : null;
}

function gistOwner(g) {
  if (g?.owner?.login) return String(g.owner.login).toLowerCase();
  try {
    const parts = new URL(g?.html_url ?? "").pathname.split("/").filter(Boolean);
    return parts.length >= 2 ? parts[0].toLowerCase() : null;
  } catch {
    return null;
  }
}

export function platformTools(ctx) {
  const { gh, policy, target, appAuth = false } = ctx;
  const useUserFor = (owner) => gh.hasUserToken && gh.isAllowedUserTokenOwner(owner);
  const req = (method, path, opts = {}) => {
    const targetOwner = opts.owner ?? ownerFromPath(path);
    if (useUserFor(targetOwner)) return gh.userRequest(method, path, { ...opts, owner: targetOwner });
    if (appAuth) return gh.request(method, path, opts);
    return gh.userRequest(method, path, { ...opts, owner: targetOwner });
  };
  const get = (path, opts) => req("GET", path, opts).then((r) => r.data);
  const gql = (query, variables, opts = {}) => {
    if (useUserFor(opts.owner)) return gh.userGraphql(query, variables, opts);
    if (appAuth) return gh.graphql(query, variables, opts);
    return gh.userGraphql(query, variables, opts);
  };

  function checkOrg(args) {
    const org = str(args, "org", { required: true, max: 100 });
    policy.checkRepo(org, "repo");
    return org;
  }

  return [
    {
      name: "list_workflows",
      title: "List GitHub Actions workflows",
      description: `Lists the GitHub Actions workflows defined in a repository. ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: { owner: OWNER, repo: REPO },
        required: ["owner", "repo"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const { owner, repo, base } = target(args);
        const data = await get(`${base}/actions/workflows`, { query: { per_page: 50 }, signal });
        const list = data?.workflows ?? [];
        if (list.length === 0) return `No workflows in ${owner}/${repo}.`;
        return [
          `Workflows in ${owner}/${repo} (${list.length}):`,
          ...list.map((w) => `- #${w.id}  ${w.name}  (${w.path}, ${w.state})`),
        ].join("\n");
      },
    },
    {
      name: "list_workflow_runs",
      title: "List GitHub Actions workflow runs",
      description: `Lists recent GitHub Actions workflow runs for a repository, optionally filtered by workflow ID or filename, branch, or status. ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: {
          owner: OWNER,
          repo: REPO,
          workflow_id: { type: "string", description: 'Optional workflow numeric ID or file name (such as "ci.yml").' },
          branch: { type: "string", description: "Optional branch name filter." },
          status: { type: "string", enum: RUN_STATUSES, description: "Optional run status or conclusion filter." },
          limit: { type: "integer", description: "Number of runs to return (1 to 30, default 10)." },
        },
        required: ["owner", "repo"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const { owner, repo, base } = target(args);
        const workflowId = str(args, "workflow_id", { max: 200 });
        const branch = str(args, "branch", { max: 200 });
        const status = args.status !== undefined && args.status !== "" ? oneOf(args, "status", RUN_STATUSES) : undefined;
        const perPage = int(args, "limit", { min: 1, max: 30 }) ?? 10;
        const path = workflowId ? `${base}/actions/workflows/${seg(workflowId)}/runs` : `${base}/actions/runs`;
        const data = await get(path, { query: { branch, status, per_page: perPage }, signal });
        const runs = data?.workflow_runs ?? [];
        if (runs.length === 0) return `No matching workflow runs in ${owner}/${repo}.`;
        return [
          `Workflow runs in ${owner}/${repo} (${runs.length}):`,
          ...runs.map(
            (r) =>
              `- #${r.id}  ${r.name ?? "workflow"}  ${r.status}${r.conclusion ? `/${r.conclusion}` : ""}  branch:${r.head_branch ?? "?"}  ${day(r.created_at)}  ${r.html_url}`,
          ),
        ].join("\n");
      },
    },
    {
      name: "get_workflow_run",
      title: "Get a workflow run and its jobs",
      description: `Shows details of one GitHub Actions workflow run and the status of each job and step. ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: {
          owner: OWNER,
          repo: REPO,
          run_id: { type: "integer", description: "Numeric workflow run ID." },
        },
        required: ["owner", "repo", "run_id"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const { base } = target(args);
        const runId = int(args, "run_id", { min: 1, max: Number.MAX_SAFE_INTEGER });
        if (!runId) throw new ToolError('"run_id" is required');
        const [run, jobsData] = await Promise.all([
          get(`${base}/actions/runs/${runId}`, { signal }),
          get(`${base}/actions/runs/${runId}/jobs`, { query: { per_page: 50 }, signal }),
        ]);
        const jobs = jobsData?.jobs ?? [];
        const lines = [
          `Run #${run.id}: ${run.name}  (${run.status}${run.conclusion ? `/${run.conclusion}` : ""})`,
          `Branch: ${run.head_branch ?? "?"}  SHA: ${String(run.head_sha ?? "").slice(0, 12)}  Event: ${run.event ?? "?"}`,
          run.html_url,
        ];
        if (jobs.length) {
          lines.push("", `Jobs (${jobs.length}):`);
          for (const j of jobs) {
            lines.push(`- ${j.name}: ${j.status}${j.conclusion ? `/${j.conclusion}` : ""}`);
          }
        }
        return lines.join("\n");
      },
    },
    {
      name: "trigger_workflow",
      title: "Trigger a workflow dispatch",
      description: `Dispatches a workflow_dispatch event for a GitHub Actions workflow on a given branch or tag. ${ACT}`,
      inputSchema: {
        type: "object",
        properties: {
          owner: OWNER,
          repo: REPO,
          workflow_id: { type: "string", description: 'Workflow numeric ID or file name (such as "ci.yml").' },
          ref: { type: "string", description: "Branch or tag name to run the workflow on." },
          inputs_json: { type: "string", description: "Optional JSON object of workflow_dispatch string inputs." },
        },
        required: ["owner", "repo", "workflow_id", "ref"],
      },
      annotations: WRITE,
      write: true,
      merge: true,
      async run(args, { signal }) {
        const { owner, repo, base } = target(args);
        const workflowId = str(args, "workflow_id", { required: true, max: 200 });
        const ref = str(args, "ref", { required: true, max: 250 });
        const rawInputs = str(args, "inputs_json", { max: 10_000 });
        let inputs;
        if (rawInputs !== undefined) {
          let parsed;
          try {
            parsed = JSON.parse(rawInputs);
          } catch {
            throw new ToolError('"inputs_json" must be valid JSON');
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new ToolError('"inputs_json" must be a JSON object');
          }
          inputs = parsed;
        }
        await req("POST", `${base}/actions/workflows/${seg(workflowId)}/dispatches`, {
          body: { ref, ...(inputs ? { inputs } : {}) },
          signal,
        });
        return `Dispatched workflow ${workflowId} on ${owner}/${repo}@${ref}.`;
      },
    },
    {
      name: "rerun_workflow_run",
      title: "Rerun a workflow run",
      description: `Reruns a GitHub Actions workflow run (all jobs, or only failed jobs when failed_only is true). ${ACT}`,
      inputSchema: {
        type: "object",
        properties: {
          owner: OWNER,
          repo: REPO,
          run_id: { type: "integer", description: "Numeric workflow run ID." },
          failed_only: { type: "boolean", description: "true to rerun only failed jobs." },
        },
        required: ["owner", "repo", "run_id"],
      },
      annotations: WRITE,
      write: true,
      merge: true,
      async run(args, { signal }) {
        const { owner, repo, base } = target(args);
        const runId = int(args, "run_id", { min: 1, max: Number.MAX_SAFE_INTEGER });
        if (!runId) throw new ToolError('"run_id" is required');
        const failedOnly = bool(args, "failed_only");
        const suffix = failedOnly ? "rerun-failed-jobs" : "rerun";
        await req("POST", `${base}/actions/runs/${runId}/${suffix}`, { body: {}, signal });
        return `Requested ${failedOnly ? "failed-job rerun" : "rerun"} for workflow run #${runId} in ${owner}/${repo}.`;
      },
    },
    {
      name: "list_org_runners",
      title: "List organization self-hosted runners",
      description: `Lists self-hosted GitHub Actions runners registered to an organization, with online/busy status and labels. Read-only (no runner removal or token minting). ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: { org: { type: "string", description: "Organization name." } },
        required: ["org"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const org = checkOrg(args);
        const data = await get(`/orgs/${seg(org)}/actions/runners`, { query: { per_page: 100 }, signal });
        const runners = data?.runners ?? [];
        if (runners.length === 0) return `No self-hosted runners registered for ${org}.`;
        return [
          `Self-hosted runners for ${org} (${runners.length}):`,
          ...runners.map((r) => {
            const labels = (r.labels ?? []).map((l) => l.name).filter(Boolean).join(", ");
            return `- ${r.name} (#${r.id})  ${r.status}${r.busy ? " busy" : " idle"}  os:${r.os ?? "?"}  [${labels}]`;
          }),
        ].join("\n");
      },
    },
    {
      name: "get_org",
      title: "Get organization overview",
      description: `Shows an organization's profile, member count, and teams (read-only). ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: { org: { type: "string", description: "Organization name." } },
        required: ["org"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const org = checkOrg(args);
        const [info, members, teams] = await Promise.all([
          get(`/orgs/${seg(org)}`, { signal }),
          get(`/orgs/${seg(org)}/members`, { query: { per_page: 50 }, signal }).catch(() => null),
          get(`/orgs/${seg(org)}/teams`, { query: { per_page: 50 }, signal }).catch(() => null),
        ]);
        const lines = [
          `Organization: ${info.login}${info.name ? ` (${info.name})` : ""}`,
          info.description ? `Description: ${info.description}` : null,
          `Public repos: ${info.public_repos ?? 0}  Private repos: ${info.total_private_repos ?? info.owned_private_repos ?? "?"}`,
          info.html_url,
        ].filter(Boolean);
        if (Array.isArray(members)) {
          lines.push(`Members (${members.length}): ${members.map((m) => m.login).join(", ") || "none"}`);
        }
        if (Array.isArray(teams)) {
          lines.push(`Teams (${teams.length}): ${teams.map((t) => t.slug).join(", ") || "none"}`);
        }
        return lines.join("\n");
      },
    },
    {
      name: "list_packages",
      title: "List organization packages",
      description: `Lists GitHub Packages published under an organization by package type (read-only; no package deletion). ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: {
          org: { type: "string", description: "Organization name." },
          package_type: { type: "string", enum: PACKAGE_TYPES, description: 'Package ecosystem (for example "npm", "container", "docker").' },
        },
        required: ["org", "package_type"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const org = checkOrg(args);
        const packageType = oneOf(args, "package_type", PACKAGE_TYPES);
        const data = await get(`/orgs/${seg(org)}/packages`, { query: { package_type: packageType, per_page: 50 }, signal });
        const raw = Array.isArray(data) ? data : [];
        const items = gh.hasUserToken ? raw.filter((p) => !p?.owner?.login || gh.isAllowedUserTokenOwner(p.owner.login)) : raw;
        if (items.length === 0) return `No ${packageType} packages found for ${org}.`;
        return [
          `${packageType} packages in ${org} (${items.length}):`,
          ...items.map((p) => `- ${p.name}  (${p.visibility ?? "?"})  ${p.html_url ?? ""}`.trim()),
        ].join("\n");
      },
    },
    {
      name: "list_projects",
      title: "List GitHub Projects (v2)",
      description: `Lists GitHub Projects (v2) for an organization or user account (read-only). ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: {
          owner: OWNER,
          owner_type: { type: "string", enum: ["org", "user"], description: 'Account type: "org" (default) or "user".' },
        },
        required: ["owner"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const owner = str(args, "owner", { required: true, max: 100 });
        policy.checkRepo(owner, "repo");
        const ownerType = oneOf(args, "owner_type", ["org", "user"], "org");
        const field = ownerType === "user" ? "user" : "organization";
        const query = `query($login: String!) { ${field}(login: $login) { projectsV2(first: 20) { nodes { number title closed url } } } }`;
        const data = await gql(query, { login: owner }, { owner, signal });
        const nodes = data?.[field]?.projectsV2?.nodes ?? [];
        if (nodes.length === 0) return `No Projects (v2) found for ${owner}.`;
        return [
          `Projects for ${owner} (${nodes.length}):`,
          ...nodes.map((p) => `- #${p.number}  ${p.title}  (${p.closed ? "closed" : "open"})  ${p.url}`),
        ].join("\n");
      },
    },
    {
      name: "list_discussions",
      title: "List repository discussions",
      description: `Lists recent GitHub Discussions in a repository. ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: {
          owner: OWNER,
          repo: REPO,
          limit: { type: "integer", description: "Number of discussions to return (1 to 30, default 10)." },
        },
        required: ["owner", "repo"],
      },
      annotations: READ,
      async run(args, { signal }) {
        const { owner, repo } = target(args);
        const first = int(args, "limit", { min: 1, max: 30 }) ?? 10;
        const query = `query($owner: String!, $repo: String!, $first: Int!) {
          repository(owner: $owner, name: $repo) {
            discussions(first: $first, orderBy: { field: UPDATED_AT, direction: DESC }) {
              nodes { number title category { name } author { login } url updatedAt }
            }
          }
        }`;
        const data = await gql(query, { owner, repo, first }, { owner, signal });
        const nodes = data?.repository?.discussions?.nodes ?? [];
        if (nodes.length === 0) return `No discussions in ${owner}/${repo}.`;
        return [
          `Discussions in ${owner}/${repo} (${nodes.length}):`,
          ...nodes.map((d) => `- #${d.number}  [${d.category?.name ?? "?"}] ${d.title}  by ${d.author?.login ?? "?"}  ${day(d.updatedAt)}  ${d.url}`),
        ].join("\n");
      },
    },
    {
      name: "create_discussion",
      title: "Create a repository discussion",
      description: `Opens a new GitHub Discussion in a repository under a named category. ${ACT}`,
      inputSchema: {
        type: "object",
        properties: {
          owner: OWNER,
          repo: REPO,
          category: { type: "string", description: 'Discussion category name or slug (such as "General" or "Ideas").' },
          title: { type: "string", description: "Title of the discussion." },
          body: { type: "string", description: "Markdown body of the discussion." },
        },
        required: ["owner", "repo", "category", "title", "body"],
      },
      annotations: WRITE,
      write: true,
      async run(args, { signal }) {
        const { owner, repo } = target(args);
        const category = str(args, "category", { required: true, max: 100 });
        const title = str(args, "title", { required: true, max: 256 });
        const body = str(args, "body", { required: true, max: 60_000 });
        const lookup = `query($owner: String!, $repo: String!) {
          repository(owner: $owner, name: $repo) {
            id
            discussionCategories(first: 25) { nodes { id name slug } }
          }
        }`;
        const info = await gql(lookup, { owner, repo }, { owner, signal });
        const repoId = info?.repository?.id;
        const cats = info?.repository?.discussionCategories?.nodes ?? [];
        const wanted = category.trim().toLowerCase();
        const match = cats.find((c) => c.name.toLowerCase() === wanted || c.slug.toLowerCase() === wanted);
        if (!repoId || !match) {
          const available = cats.map((c) => c.name).join(", ") || "none";
          throw new ToolError(`Discussion category "${category}" was not found in ${owner}/${repo}. Available categories: ${available}`);
        }
        const mutation = `mutation($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
          createDiscussion(input: { repositoryId: $repositoryId, categoryId: $categoryId, title: $title, body: $body }) {
            discussion { number title url }
          }
        }`;
        const created = await gql(mutation, { repositoryId: repoId, categoryId: match.id, title, body }, { owner, signal });
        const d = created?.createDiscussion?.discussion;
        return `Created discussion #${d.number}: ${d.title}\n${d.url}`;
      },
    },
    {
      name: "list_gists",
      title: "List gists",
      description: `Lists the authenticated user's gists (read-only; requires a user token). ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", description: "Number of gists to return (1 to 30, default 10)." },
        },
      },
      annotations: READ,
      async run(args, { signal }) {
        const perPage = int(args, "limit", { min: 1, max: 30 }) ?? 10;
        const data = (await gh.userRequest("GET", "/gists", { query: { per_page: perPage }, signal })).data;
        const items = (Array.isArray(data) ? data : []).filter((g) => gh.isAllowedUserTokenOwner(gistOwner(g)));
        if (items.length === 0) return "No gists found.";
        return [
          `Gists (${items.length}):`,
          ...items.map((g) => `- ${g.id}  (${g.public ? "public" : "secret"})  ${g.description || Object.keys(g.files ?? {}).join(", ") || "untitled"}  ${g.html_url}`),
        ].join("\n");
      },
    },
    {
      name: "list_notifications",
      title: "List GitHub notifications",
      description: `Lists the authenticated user's GitHub notifications (read-only; requires a user token). ${ALWAYS}`,
      inputSchema: {
        type: "object",
        properties: {
          all: { type: "boolean", description: "true to include read notifications (default false: unread only)." },
          limit: { type: "integer", description: "Number of notifications to return (1 to 30, default 10)." },
        },
      },
      annotations: READ,
      async run(args, { signal }) {
        const all = bool(args, "all");
        const perPage = int(args, "limit", { min: 1, max: 30 }) ?? 10;
        const data = (await gh.userRequest("GET", "/notifications", { query: { all: all ? "true" : undefined, per_page: perPage }, signal })).data;
        const items = (Array.isArray(data) ? data : []).filter((n) => gh.isAllowedUserTokenOwner(notificationOwner(n)));
        if (items.length === 0) return all ? "No notifications found." : "No unread notifications.";
        return [
          `Notifications (${items.length}):`,
          ...items.map((n) => `- [${n.reason ?? "update"}] ${n.repository?.full_name ?? "?"}: ${n.subject?.title ?? "?"} (${day(n.updated_at)})`),
        ].join("\n");
      },
    },
  ];
}

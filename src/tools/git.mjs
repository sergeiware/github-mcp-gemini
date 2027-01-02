// Tools for branches and commits. Writes support both the REST git data API
// and GitHub's GraphQL createCommitOnBranch mutation (when VERIFY_COMMITS=1 or
// using GitHub App auth) so commits receive GitHub's Verified signature badge.
//
// Sources:
// - https://docs.github.com/en/rest/git/refs
// - https://docs.github.com/en/rest/git/trees
// - https://docs.github.com/en/rest/git/commits
// - https://docs.github.com/en/graphql/reference/mutations#createcommitonbranch
import { ToolError } from "../rpc.mjs";
import { seg, filePath } from "../github.mjs";
import { ALWAYS, OWNER, REPO, REF, PER_PAGE, str, int, bool, day } from "./common.mjs";
import { formatFiles } from "./diff.mjs";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const ACT = "To change the repository, always call this tool, and never say that a change is done before the tool confirms it.";
const NEXT = "Then open a pull request with create_or_update_pull_request, and merge it with merge_pull_request.";
const BRANCH = "Feature branch to commit to, such as fix/login-error. Not the default branch: changes reach it through a pull request.";
export const MAX_FILES = 100;
const MAX_PATCHES = 100;
export const MAX_CONTENT = 10 * 1024 * 1024;
const SHA = /^[0-9a-f]{40}$/i;

export const FILES_SCHEMA = {
  type: "array",
  description: `The files of the commit, at most ${MAX_FILES}.`,
  items: {
    type: "object",
    properties: {
      path: { type: "string", description: 'Path of the file, such as "src/app.ts".' },
      content: { type: "string", description: "The complete new content of the file. Not needed for a delete." },
      delete: { type: "boolean", description: "true: delete this file." },
      base64: { type: "boolean", description: "true: content is base64, for a binary file." },
    },
    required: ["path"],
  },
};

export const PATCHES_SCHEMA = {
  type: "array",
  description: `Targeted edits to apply in order, at most ${MAX_PATCHES}.`,
  items: {
    type: "object",
    properties: {
      path: { type: "string", description: 'Path of the existing file, such as "src/app.ts".' },
      find: { type: "string", description: "Exact existing text to replace." },
      replace: { type: "string", description: "Replacement text." },
      replace_all: { type: "boolean", description: "true: replace every occurrence of find in this file. Default false (requires unique match)." },
    },
    required: ["path", "find", "replace"],
  },
};

const CREATE_COMMIT_MUTATION = `
mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit {
      oid
      url
      signature {
        isValid
      }
    }
  }
}`;

// A branch name that git accepts, without the rare cases.
export function branchName(args, key, { required = true } = {}) {
  const b = str(args, key, { required, max: 250 });
  if (b === undefined) return undefined;
  if (!/^[A-Za-z0-9._/-]+$/.test(b) || b.startsWith("/") || b.startsWith("-") || b.endsWith("/") || b.endsWith(".lock") || b.includes("..") || b.includes("//")) {
    throw new ToolError(`"${key}" is not a valid branch name: use letters, digits, ".", "_", "-" and "/"`);
  }
  return b;
}

function splitMessage(message) {
  const idx = message.indexOf("\n");
  if (idx === -1) return { headline: message };
  const headline = message.slice(0, idx).trim();
  const body = message.slice(idx + 1).replace(/^\n+/, "");
  return body ? { headline: headline || message.slice(0, 72), body } : { headline: headline || message };
}

export function createGitHelpers(ctx) {
  const { gh, policy, verifyCommits, protectDefaultBranch, resolve } = ctx;
  const refPath = (base, branch) => `${base}/git/refs/heads/${filePath(branch)}`;

  // The SHA at the tip of a branch, or null when there is no such branch.
  // An empty repository gives { empty: true }.
  async function head(base, branch, signal) {
    try {
      return (await gh.get(`${base}/git/ref/heads/${filePath(branch)}`, { signal })).object.sha;
    } catch (e) {
      if (e.status === 404) return null;
      if (e.status === 409) return { empty: true };
      throw e;
    }
  }

  function guard(branch, what) {
    if (policy.isProtected(branch)) throw new ToolError(`${branch} is a protected branch on this server: ${what} is not allowed. The owner sets PROTECTED_BRANCHES.`);
  }

  async function guardWriteBranch(base, branch, what, signal, scope) {
    guard(branch, what);
    const mustProtectDefault = protectDefaultBranch || (scope !== undefined && scope !== "merge");
    if (mustProtectDefault && (await gh.get(base, { signal })).default_branch === branch) {
      throw new ToolError(`${branch} is the default branch of the repository: ${what} is not allowed. Create a feature branch and open a pull request instead.`);
    }
  }

  async function commitWithGraphql({ owner, repo, branch, message, files, tip, note, signal }) {
    const additions = files
      .filter((f) => !f.delete)
      .map((f) => ({
        path: f.path,
        contents: f.base64 ? f.content.replace(/\s+/g, "") : Buffer.from(f.content, "utf8").toString("base64"),
      }));
    const deletions = files.filter((f) => f.delete).map((f) => ({ path: f.path }));
    const fileChanges = {
      ...(additions.length ? { additions } : {}),
      ...(deletions.length ? { deletions } : {}),
    };
    const data = await gh.graphql(
      CREATE_COMMIT_MUTATION,
      {
        input: {
          branch: { repositoryNameWithOwner: `${owner}/${repo}`, branchName: branch },
          message: splitMessage(message),
          fileChanges,
          expectedHeadOid: tip,
        },
      },
      { owner, signal },
    );
    const commit = data?.createCommitOnBranch?.commit;
    if (!commit?.oid) throw new ToolError("GitHub did not return a commit SHA from createCommitOnBranch.");
    const n = (k, w) => `${k} ${w}${k === 1 ? "" : "s"}`;
    const verified = commit.signature?.isValid ? " (verified)" : "";
    const url = commit.url ?? `https://github.com/${owner}/${repo}/commit/${commit.oid}`;
    return {
      sha: commit.oid,
      url,
      noChange: false,
      text: `Committed ${commit.oid.slice(0, 7)}${verified} to ${branch}: ${n(additions.length, "file")} written, ${deletions.length} deleted.${note}\n${url}`,
    };
  }

  async function writeCommit({ base, owner, repo, branch, message, files, createFrom, expected, signal }) {
    const work = [...files];
    let tip = await head(base, branch, signal);
    let note = "";
    if (tip?.empty) {
      const first = work.find((f) => !f.delete);
      if (!first) throw new ToolError("The repository is empty: there is nothing to delete.");
      const r = await gh.request("PUT", `${base}/contents/${filePath(first.path)}`, {
        body: { message, content: first.base64 ? first.content : Buffer.from(first.content, "utf8").toString("base64"), branch },
        signal,
      });
      tip = r.data.commit.sha;
      work.splice(work.indexOf(first), 1);
      note = ` The repository was empty: ${first.path} went in a first commit (${tip.slice(0, 7)}).`;
      if (work.length === 0) {
        return {
          sha: tip,
          url: r.data.commit.html_url,
          noChange: false,
          text: `Committed ${tip.slice(0, 7)} to ${branch}: 1 file.${note}\n${r.data.commit.html_url}`,
        };
      }
    } else if (!tip) {
      const start = await resolve(base, createFrom, signal);
      await gh.request("POST", `${base}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha: start.sha }, signal });
      tip = start.sha;
      note = ` Created the branch ${branch} from ${start.ref}.`;
    } else if (expected && expected.toLowerCase() !== tip.toLowerCase() && !tip.toLowerCase().startsWith(expected.toLowerCase())) {
      throw new ToolError(`The branch ${branch} is at ${tip.slice(0, 7)}, not at ${expected}. Nothing was written. Read the files again, then commit.`);
    }

    if (verifyCommits) {
      return commitWithGraphql({ owner, repo, branch, message, files: work, tip, note, signal });
    }

    const parent = await gh.get(`${base}/git/commits/${seg(tip)}`, { signal });
    const current = await gh.get(`${base}/git/trees/${seg(parent.tree.sha)}`, { query: { recursive: 1 }, signal });
    const modes = new Map(current.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.mode]));
    for (const f of work) {
      if (f.delete && !current.truncated && !modes.has(f.path)) throw new ToolError(`Cannot delete ${f.path}: there is no such file on ${branch}. Nothing was written.`);
    }
    const entries = await Promise.all(
      work.map(async (f) => {
        const mode = modes.get(f.path) ?? "100644";
        if (f.delete) return { path: f.path, mode, type: "blob", sha: null };
        if (f.base64) {
          const b = await gh.request("POST", `${base}/git/blobs`, { body: { content: f.content, encoding: "base64" }, signal });
          return { path: f.path, mode, type: "blob", sha: b.data.sha };
        }
        return { path: f.path, mode, type: "blob", content: f.content };
      }),
    );
    const tree = (await gh.request("POST", `${base}/git/trees`, { body: { base_tree: parent.tree.sha, tree: entries }, signal })).data;
    if (tree.sha === parent.tree.sha) {
      return {
        sha: tip,
        url: null,
        noChange: true,
        text: `No change: the files on ${branch} already have this content. Nothing was written.${note}`,
      };
    }
    const commit = (await gh.request("POST", `${base}/git/commits`, { body: { message, tree: tree.sha, parents: [tip] }, signal })).data;
    try {
      await gh.request("PATCH", refPath(base, branch), { body: { sha: commit.sha, force: false }, signal });
    } catch (e) {
      if (e.status === 422) throw new ToolError(`The branch ${branch} moved while the commit was made. Nothing was written to the branch. Read the files again, then commit.`);
      throw e;
    }
    const changed = work.filter((f) => !f.delete).length;
    const deleted = work.length - changed;
    const n = (k, w) => `${k} ${w}${k === 1 ? "" : "s"}`;
    const url = commit.html_url ?? `https://github.com/${owner}/${repo}/commit/${commit.sha}`;
    return {
      sha: commit.sha,
      url,
      noChange: false,
      text: `Committed ${commit.sha.slice(0, 7)} to ${branch}: ${n(changed, "file")} written, ${deleted} deleted.${note}\n${url}`,
    };
  }

  async function resolvePatches({ base, branch, patches, createFrom, expected, signal }) {
    const tip = await head(base, branch, signal);
    if (tip?.empty) throw new ToolError("The repository is empty: there are no existing files to patch.");
    let sourceRef = tip;
    if (!sourceRef) {
      const start = await resolve(base, createFrom, signal);
      sourceRef = start.sha;
    } else if (expected && expected.toLowerCase() !== tip.toLowerCase() && !tip.toLowerCase().startsWith(expected.toLowerCase())) {
      throw new ToolError(`The branch ${branch} is at ${tip.slice(0, 7)}, not at ${expected}. Nothing was written. Read the files again, then patch.`);
    }

    const byPath = new Map();
    for (const p of patches) {
      if (!byPath.has(p.path)) byPath.set(p.path, []);
      byPath.get(p.path).push(p);
    }

    const files = [];
    let totalSize = 0;
    for (const [p, filePatches] of byPath.entries()) {
      const raw = await gh.get(`${base}/contents/${filePath(p)}`, { query: { ref: sourceRef }, signal });
      if (Array.isArray(raw) || raw?.type !== "file") {
        throw new ToolError(`Cannot patch ${p}: it is not a regular file. Nothing was written.`);
      }
      if (raw.encoding !== "base64" || typeof raw.content !== "string") {
        throw new ToolError(`Cannot patch ${p}: file content is unavailable or too large for contents API. Nothing was written.`);
      }
      const buf = Buffer.from(raw.content, "base64");
      if (buf.includes(0)) throw new ToolError(`Cannot patch ${p}: it appears to be a binary file. Nothing was written.`);
      let text = buf.toString("utf8");
      for (const h of filePatches) {
        const parts = text.split(h.find);
        const count = parts.length - 1;
        if (count === 0) {
          throw new ToolError(`Patch failed on ${p}: target text not found. Nothing was written.`);
        }
        if (count > 1 && !h.replaceAll) {
          throw new ToolError(`Patch failed on ${p}: target text matched ${count} times. Include more surrounding context or set replace_all: true. Nothing was written.`);
        }
        text = h.replaceAll ? parts.join(h.replace) : text.replace(h.find, () => h.replace);
      }
      totalSize += text.length;
      if (totalSize > MAX_CONTENT) throw new ToolError(`Patched files exceed ${MAX_CONTENT / 1024 / 1024} MB. Nothing was written.`);
      files.push({ path: p, content: text, delete: false, base64: false });
    }

    return { files, expected: expected || tip || undefined };
  }

  return { refPath, head, guard, guardWriteBranch, writeCommit, resolvePatches };
}

export function gitTools(ctx) {
  const { gh, allowForcePush, target, resolve } = ctx;
  const { refPath, head, guard, guardWriteBranch, writeCommit, resolvePatches } = createGitHelpers(ctx);

  const tools = [];

  tools.push({
    name: "list_commits",
    title: "List commits",
    description: `Lists the recent commits of a branch, the newest first, optionally only those that touch one path. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        ref: REF,
        path: { type: "string", description: "Only commits that change this file or directory." },
        page: { type: "integer", description: "Page number, from 1." },
      },
      required: ["owner", "repo"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = target(args);
      const page = int(args, "page", { max: 100 }) ?? 1;
      const rows = await gh.get(`${base}/commits`, { query: { sha: str(args, "ref", { max: 250 }), path: str(args, "path", { max: 1000 }), per_page: PER_PAGE, page }, signal });
      const lines = rows.map((c) => `${c.sha.slice(0, 7)}  ${day(c.commit.author?.date)}  ${c.author?.login ?? c.commit.author?.name ?? "?"}  ${c.commit.message.split("\n")[0].slice(0, 120)}`);
      if (rows.length === PER_PAGE) lines.push(`More: call again with page ${page + 1}.`);
      return lines.length ? lines.join("\n") : "No commit.";
    },
  });

  tools.push({
    name: "compare_refs",
    title: "Compare two refs",
    description: `Shows the commits and the diff between two branches, tags or commits (base...head). Use it to review what a branch changes. ${ALWAYS}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        base: { type: "string", description: "The older ref, such as main." },
        head: { type: "string", description: "The newer ref, such as my-feature." },
        diff: { type: "boolean", description: "false: list the files only, with no diff. Default true." },
      },
      required: ["owner", "repo", "base", "head"],
    },
    annotations: READ,
    async run(args, { signal }) {
      const { base } = target(args);
      const from = str(args, "base", { required: true, max: 250 });
      const to = str(args, "head", { required: true, max: 250 });
      const withPatch = args.diff === undefined ? true : bool(args, "diff");
      const c = await gh.get(`${base}/compare/${filePath(from)}...${filePath(to)}`, { query: { per_page: 100 }, signal });
      const out = [
        `${to} is ${c.ahead_by} commits ahead of and ${c.behind_by} behind ${from} (${c.status}). ${c.files?.length ?? 0} files changed.`,
        ...c.commits.slice(-20).map((x) => `${x.sha.slice(0, 7)}  ${x.commit.message.split("\n")[0].slice(0, 120)}`),
        "",
        formatFiles(c.files ?? [], { withPatch }),
      ];
      return out.join("\n");
    },
  });

  tools.push({
    name: "create_branch",
    title: "Create a branch",
    description: `Creates a new branch from a branch, tag or commit. commit_files can also create the branch, so you need this tool only for an empty new branch. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        branch: { type: "string", description: "Name of the new branch, such as fix/login-error." },
        from_ref: { type: "string", description: "Branch, tag or commit SHA to start from. Empty: the default branch." },
      },
      required: ["owner", "repo", "branch"],
    },
    annotations: WRITE,
    write: true,
    async run(args, { signal }) {
      const { base } = target(args);
      const branch = branchName(args, "branch");
      const start = await resolve(base, str(args, "from_ref", { max: 250 }), signal);
      if (await head(base, branch, signal)) throw new ToolError(`The branch ${branch} exists already.`);
      await gh.request("POST", `${base}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha: start.sha }, signal });
      return `Created the branch ${branch} at ${start.sha.slice(0, 7)} (from ${start.ref}).`;
    },
  });

  tools.push({
    name: "commit_files",
    title: "Commit files",
    description:
      "Writes one commit to a feature branch, with many files added, changed or deleted at once. Give the complete new content of each file. " +
      "If the branch does not exist, the tool creates it from create_from (default: the default branch). " +
      `The commit goes on top of the branch: if someone pushed in the meantime, it fails, and you read the files again. ${NEXT} ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        branch: { type: "string", description: BRANCH },
        message: { type: "string", description: "Commit message." },
        files: FILES_SCHEMA,
        create_from: { type: "string", description: "If the branch does not exist: the branch, tag or SHA to create it from. Empty: the default branch." },
        expected_head_sha: { type: "string", description: "Optional. The SHA that you expect at the tip of the branch. If the branch is somewhere else, nothing is written." },
      },
      required: ["owner", "repo", "branch", "message", "files"],
    },
    annotations: WRITE,
    write: true,
    async run(args, { signal, scope }) {
      const { base, owner, repo } = target(args);
      const branch = branchName(args, "branch");
      const message = str(args, "message", { required: true, max: 20_000 });
      const expected = str(args, "expected_head_sha", { max: 40 });
      const createFrom = str(args, "create_from", { max: 250 });
      const files = parseFiles(args.files);
      await guardWriteBranch(base, branch, "a direct commit", signal, scope);
      return (await writeCommit({ base, owner, repo, branch, message, files, createFrom, expected, signal })).text;
    },
  });

  tools.push({
    name: "patch_files",
    title: "Patch files",
    description:
      "Applies targeted search-and-replace edits to one or more existing files in a single commit without re-sending entire files. " +
      "Each patch replaces an exact text match; if a match is missing or ambiguous (unless replace_all is true), nothing is written. " +
      `If the branch does not exist, creates it from create_from (default: the default branch). ${NEXT} ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        branch: { type: "string", description: BRANCH },
        message: { type: "string", description: "Commit message." },
        patches: PATCHES_SCHEMA,
        create_from: { type: "string", description: "If the branch does not exist: the branch, tag or SHA to create it from. Empty: the default branch." },
        expected_head_sha: { type: "string", description: "Optional. The SHA that you expect at the tip of the branch. If the branch is somewhere else, nothing is written." },
      },
      required: ["owner", "repo", "branch", "message", "patches"],
    },
    annotations: WRITE,
    write: true,
    async run(args, { signal, scope }) {
      const { base, owner, repo } = target(args);
      const branch = branchName(args, "branch");
      const message = str(args, "message", { required: true, max: 20_000 });
      const expected = str(args, "expected_head_sha", { max: 40 });
      const createFrom = str(args, "create_from", { max: 250 });
      const patches = parsePatches(args.patches);
      await guardWriteBranch(base, branch, "a direct patch", signal, scope);
      const resolved = await resolvePatches({ base, branch, patches, createFrom, expected, signal });
      return (await writeCommit({ base, owner, repo, branch, message, files: resolved.files, createFrom, expected: resolved.expected, signal })).text;
    },
  });

  tools.push({
    name: "reset_branch",
    title: "Reset a branch (force)",
    description:
      "Moves a branch to another commit, as a force push. Commits after that point leave the branch. " +
      `The result gives the old SHA, so the change can be undone with this tool. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: {
        owner: OWNER,
        repo: REPO,
        branch: { type: "string", description: "The branch to move." },
        to: { type: "string", description: "Commit SHA, branch or tag to move the branch to." },
      },
      required: ["owner", "repo", "branch", "to"],
    },
    annotations: DESTRUCTIVE,
    write: true,
    async run(args, { signal, scope }) {
      const { base } = target(args);
      const branch = branchName(args, "branch");
      if (!allowForcePush) {
        throw new ToolError("Force updates (reset_branch) are disabled on this server. The owner sets ALLOW_FORCE_PUSH=1 to allow them.");
      }
      await guardWriteBranch(base, branch, "a force update", signal, scope);
      const before = await head(base, branch, signal);
      if (!before || before.empty) throw new ToolError(`No branch ${branch}.`);
      const to = str(args, "to", { required: true, max: 250 });
      const sha = SHA.test(to) ? to : (await resolve(base, to, signal)).sha;
      if (sha === before) return `${branch} is at ${sha.slice(0, 7)} already. Nothing changed.`;
      await gh.request("PATCH", refPath(base, branch), { body: { sha, force: true }, signal });
      return `Moved ${branch} from ${before} to ${sha}. To undo: reset_branch with to "${before}".`;
    },
  });

  tools.push({
    name: "delete_branch",
    title: "Delete a branch",
    description: `Deletes a branch. The default branch cannot be deleted. The result gives the SHA of the branch, so it can be made again with create_branch. ${ACT}`,
    inputSchema: {
      type: "object",
      properties: { owner: OWNER, repo: REPO, branch: { type: "string", description: "The branch to delete." } },
      required: ["owner", "repo", "branch"],
    },
    annotations: DESTRUCTIVE,
    write: true,
    async run(args, { signal }) {
      const { base } = target(args);
      const branch = branchName(args, "branch");
      guard(branch, "a delete");
      const info = await gh.get(base, { signal });
      if (info.default_branch === branch) throw new ToolError(`${branch} is the default branch of the repository. It cannot be deleted.`);
      const before = await head(base, branch, signal);
      if (!before || before.empty) throw new ToolError(`No branch ${branch}.`);
      await gh.request("DELETE", refPath(base, branch), { signal });
      return `Deleted the branch ${branch}. It was at ${before}. To undo: create_branch with branch "${branch}" and from_ref "${before}".`;
    },
  });

  return tools;
}

function validPath(raw, label) {
  const path = typeof raw === "string" ? raw.replace(/^\/+/, "") : "";
  if (!path || path.length > 1000 || path.split("/").some((p) => p === "" || p === "." || p === "..") || path.startsWith(".git/")) {
    throw new ToolError(`${label} is not a valid path`);
  }
  return path;
}

export function parseFiles(value) {
  if (!Array.isArray(value) || value.length === 0) throw new ToolError('"files" is a list of { path, content } objects, with one file or more');
  if (value.length > MAX_FILES) throw new ToolError(`"files" takes at most ${MAX_FILES} files in one commit`);
  const seen = new Set();
  let size = 0;
  return value.map((f, i) => {
    if (!f || typeof f !== "object") throw new ToolError(`files[${i}] is an object with path and content`);
    const path = validPath(f.path, `files[${i}].path`);
    if (seen.has(path)) throw new ToolError(`${path} is in "files" two times`);
    seen.add(path);
    const del = f.delete === true || f.delete === "true";
    const b64 = f.base64 === true || f.base64 === "true";
    if (!del && typeof f.content !== "string") throw new ToolError(`files[${i}] (${path}) needs "content", the complete new text of the file, or "delete": true`);
    if (b64 && !/^[A-Za-z0-9+/=\s]*$/.test(f.content)) throw new ToolError(`files[${i}] (${path}): content is not base64`);
    size += del ? 0 : f.content.length;
    if (size > MAX_CONTENT) throw new ToolError(`The files hold more than ${MAX_CONTENT / 1024 / 1024} MB. Commit them in parts.`);
    return { path, content: del ? null : f.content, delete: del, base64: b64 };
  });
}

export function parsePatches(value) {
  if (!Array.isArray(value) || value.length === 0) throw new ToolError('"patches" is a list of { path, find, replace } objects, with one patch or more');
  if (value.length > MAX_PATCHES) throw new ToolError(`"patches" takes at most ${MAX_PATCHES} patches in one commit`);
  return value.map((p, i) => {
    if (!p || typeof p !== "object") throw new ToolError(`patches[${i}] is an object with path, find and replace`);
    const path = validPath(p.path, `patches[${i}].path`);
    if (typeof p.find !== "string" || p.find.length === 0) throw new ToolError(`patches[${i}] (${path}) needs a non-empty "find" string`);
    if (typeof p.replace !== "string") throw new ToolError(`patches[${i}] (${path}) needs a "replace" string`);
    const replaceAll = p.replace_all === true || p.replace_all === "true";
    return { path, find: p.find, replace: p.replace, replaceAll };
  });
}

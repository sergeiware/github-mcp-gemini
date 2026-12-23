// Branch protection, plus a check of the owner and repo names.
import { ToolError } from "./rpc.mjs";

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

// There is no repository list here: the server reaches every repository that
// its GitHub credential reaches.
// `protectedBranches`: branch names (or "*" patterns) that get no force
// update and no delete.
export function createPolicy({ protectedBranches = [] } = {}) {
  const prot = protectedBranches.map((p) => p.trim()).filter(Boolean);
  const glob = (pat, s) => new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i").test(s);

  // Checks that both names are well formed before they go in a URL.
  function checkRepo(owner, repo) {
    if (typeof owner !== "string" || !NAME.test(owner)) throw new ToolError('"owner" is a GitHub user or organization name, such as "octocat"');
    if (typeof repo !== "string" || !NAME.test(repo)) throw new ToolError('"repo" is a repository name, such as "hello-world"');
  }

  function isProtected(branch) {
    return prot.some((p) => glob(p, branch));
  }

  return { checkRepo, isProtected, protectedBranches: prot };
}

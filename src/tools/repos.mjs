import { ToolError } from "../rpc.mjs";
import { seg } from "../github.mjs";
import { str, bool, oneOf } from "./common.mjs";

const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const ACT = "To create the repository, always call this tool, and never say that it is created before the tool confirms it.";

export function repoTools(ctx) {
  const { gh, policy, appAuth } = ctx;
  let cachedUserLogin = null;

  async function authenticatedUserLogin(signal) {
    if (!gh.hasUserToken) return null;
    if (!cachedUserLogin) {
      const res = await gh.userRequest("GET", "/user", { signal });
      cachedUserLogin = String(res.data?.login ?? "").toLowerCase() || null;
    }
    return cachedUserLogin;
  }

  async function findInstallationFor(owner, signal) {
    if (!appAuth || !owner) return null;
    const wanted = owner.toLowerCase();
    for (const auth of gh.installations) {
      if (typeof auth.accountInfo !== "function") continue;
      const info = await auth.accountInfo({ signal }).catch(() => null);
      if (info && info.login === wanted) return { auth, info };
    }
    return null;
  }

  return [
    {
      name: "create_repo",
      title: "Create a repository",
      description:
        "Creates a new GitHub repository under an organization or the authenticated user account. " +
        'Private is the default; pass visibility="public" only when a public repository is explicitly requested. ' +
        "Supports an optional description, an initial README commit (auto_init), or generating from a template repository (template_owner and template_repo). " +
        `No tool can delete or transfer repositories. ${ACT}`,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: 'Name of the new repository, such as "my-project".' },
          owner: { type: "string", description: "Organization or user account name. Omit to create under the authenticated user account." },
          description: { type: "string", description: "Short description of the repository (up to 350 characters)." },
          visibility: { type: "string", enum: ["private", "public"], description: 'Visibility of the new repository. Defaults to "private".' },
          auto_init: { type: "boolean", description: "true to create an initial commit with a README. Cannot be combined with a template repository." },
          template_owner: { type: "string", description: "Owner of a template repository to generate from." },
          template_repo: { type: "string", description: "Name of a template repository to generate from." },
        },
        required: ["name"],
      },
      annotations: CREATE,
      write: true,
      async run(args, { signal }) {
        const name = str(args, "name", { required: true, max: 100 });
        const owner = str(args, "owner", { max: 100 });
        const description = str(args, "description", { max: 350 });
        const visibility = oneOf(args, "visibility", ["private", "public"], "private");
        const isPrivate = visibility !== "public";
        const autoInit = bool(args, "auto_init");
        const templateOwner = str(args, "template_owner", { max: 100 });
        const templateRepo = str(args, "template_repo", { max: 100 });

        policy.checkRepo(owner ?? "user", name);
        if (Boolean(templateOwner) !== Boolean(templateRepo)) {
          throw new ToolError('Both "template_owner" and "template_repo" are required when creating from a template.');
        }
        if (templateOwner && templateRepo) {
          policy.checkRepo(templateOwner, templateRepo);
          if (autoInit) {
            throw new ToolError('"auto_init" cannot be combined with a template repository; GitHub initializes the repository from the template.');
          }
        }

        const matched = owner ? await findInstallationFor(owner, signal) : null;
        let isOrg = false;
        let orgInstallation = null;

        if (!owner) {
          isOrg = false;
        } else if (matched) {
          if (String(matched.info.type ?? "").toLowerCase() === "organization") {
            isOrg = true;
            orgInstallation = matched.auth;
          } else {
            isOrg = false;
          }
        } else if (appAuth) {
          const userLogin = await authenticatedUserLogin(signal).catch(() => null);
          if (userLogin && userLogin === owner.toLowerCase()) {
            isOrg = false;
          } else {
            isOrg = true;
          }
        } else {
          const userLogin = await authenticatedUserLogin(signal);
          isOrg = !userLogin || userLogin !== owner.toLowerCase();
        }

        if (!isOrg && !gh.hasUserToken) {
          throw new ToolError(
            "Creating a personal user repository requires a user token (GITHUB_USER_TOKEN or GITHUB_TOKEN). " +
              "GitHub App installation tokens can only create organization repositories (pass an organization name in \"owner\").",
          );
        }

        let created;
        try {
          if (templateOwner && templateRepo) {
            const targetOwner = owner ?? (await authenticatedUserLogin(signal));
            if (!targetOwner) throw new ToolError('Could not determine target owner for template generation; pass "owner".');
            const body = {
              owner: targetOwner,
              name,
              private: isPrivate,
              ...(description !== undefined ? { description } : {}),
            };
            const path = `/repos/${seg(templateOwner)}/${seg(templateRepo)}/generate`;
            created = isOrg
              ? (await gh.request("POST", path, { body, installation: orgInstallation ?? undefined, signal })).data
              : (await gh.userRequest("POST", path, { body, signal })).data;
          } else if (isOrg) {
            const body = {
              name,
              private: isPrivate,
              ...(description !== undefined ? { description } : {}),
              ...(autoInit ? { auto_init: true } : {}),
            };
            created = (await gh.request("POST", `/orgs/${seg(owner)}/repos`, { body, installation: orgInstallation ?? undefined, signal })).data;
          } else {
            if (owner) {
              const userLogin = await authenticatedUserLogin(signal);
              if (userLogin && userLogin !== owner.toLowerCase()) {
                throw new ToolError(`The configured user token belongs to "${userLogin}", not "${owner}".`);
              }
            }
            const body = {
              name,
              private: isPrivate,
              ...(description !== undefined ? { description } : {}),
              ...(autoInit ? { auto_init: true } : {}),
            };
            created = (await gh.userRequest("POST", "/user/repos", { body, signal })).data;
          }
        } catch (e) {
          if (e.status === 403 && isOrg) {
            throw new ToolError(`${e.message}. The GitHub App or token needs "Administration: Read and write" on organization ${owner}.`);
          }
          throw e;
        }

        const vis = created.visibility ?? (created.private ? "private" : "public");
        const details = [
          `Created ${created.full_name} (${vis})`,
          created.default_branch ? `Default branch: ${created.default_branch}` : null,
          created.description ? `Description: ${created.description}` : null,
          templateOwner && templateRepo ? `Template: ${templateOwner}/${templateRepo}` : null,
          created.html_url,
        ].filter(Boolean);
        return details.join("\n");
      },
    },
  ];
}

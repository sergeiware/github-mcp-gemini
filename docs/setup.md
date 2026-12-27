# Setup Guide

This guide walks through configuring `github-mcp-gemini`, exposing it over HTTPS, connecting it to the Gemini app as **GitHub**, and setting every tool to **Allow** so write actions work.

## 1. Prerequisites

- Node.js 22.13 or newer (`node --version`).
- A public HTTPS URL that routes to the server (for example a Cloudflare Tunnel, reverse proxy, or Vercel deployment).
- GitHub credentials for the repositories you want Gemini to access:
  - **Recommended: GitHub App** (installed on all your repositories, automatic GitHub-verified commits via GraphQL `createCommitOnBranch`, short-lived 1-hour installation tokens).
  - **Alternative: Fine-grained personal access token** (set `VERIFY_COMMITS=1` to use GraphQL `createCommitOnBranch`).

## 2. Create GitHub credentials

### Option A: Private GitHub App (recommended)

1. Open GitHub Settings -> Developer settings -> GitHub Apps -> **New GitHub App**.
2. Set a name and homepage URL (any URL you own), and uncheck **Active** under Webhook.
3. Grant minimal Repository permissions on the GitHub App (do **not** grant `Administration: write` to the App; see [docs/permissions.md](permissions.md) for the full scope model):
   - **Contents**: Read and write
   - **Pull requests**: Read and write
   - **Issues**: Read and write
   - **Metadata**: Read-only
   To enable `create_repo` and platform/user-scoped tools without granting repository-deletion rights to the App, also configure `GITHUB_USER_TOKEN_COMMAND` (for example `gh auth token`) or `GITHUB_USER_TOKEN_FILE` (mode `600`) using a token without `delete_repo` or `admin:org`, and set `ALLOWED_CREATE_OWNERS`.
4. Under **Where can this GitHub App be installed?**, choose **Only on this account**, then create the app.
5. Note the **App ID** and generate a private key (`.pem` file).
6. Click **Install App**, select **All repositories** so that new repositories appear without another step, and note the numeric **Installation ID** from the URL (`.../installations/<id>`).
   - If a newly created repository returns `403 Resource not accessible by integration` or shows `Your rights: unknown`, the App installation is set to **Only select repositories**; switch it to **All repositories**.
7. Save the private key with mode `600`:

```bash
mkdir -p ~/.github-mcp-gemini && chmod 700 ~/.github-mcp-gemini
mv ~/Downloads/*.private-key.pem ~/.github-mcp-gemini/github-app.pem
chmod 600 ~/.github-mcp-gemini/github-app.pem
```

### Option B: Fine-grained PAT

1. Open GitHub Settings -> Developer settings -> Personal access tokens -> **Fine-grained tokens** -> **Generate new token**.
2. Set **Repository access** to **All repositories**.
3. Grant **Contents** (Read and write), **Pull requests** (Read and write), **Issues** (Read and write), and **Metadata** (Read-only).
4. Save the token with mode `600`:

```bash
mkdir -p ~/.github-mcp-gemini && chmod 700 ~/.github-mcp-gemini
printf '%s\n' '<your-token>' > ~/.github-mcp-gemini/github.token
chmod 600 ~/.github-mcp-gemini/github.token
```

## 3. Configure and start the server

Run the interactive setup script to generate `~/.github-mcp-gemini/env` and an approval secret with safe file permissions:

```bash
./scripts/setup.sh
```

Or configure the environment file manually (`~/.github-mcp-gemini/env`, mode `600`):

```bash
PUBLIC_URL=https://your-host.example/mcp
HOST=127.0.0.1
PORT=7814
DATA_DIR=~/.github-mcp-gemini

# Option A: GitHub App (VERIFY_COMMITS defaults to 1)
GITHUB_APP_ID=123456
GITHUB_APP_INSTALLATION_ID=78901234
GITHUB_APP_PRIVATE_KEY_FILE=~/.github-mcp-gemini/github-app.pem
# Another account: create a private App there too, and add its values.
# GITHUB_APP_2_ID=234567
# GITHUB_APP_2_INSTALLATION_ID=89012345
# GITHUB_APP_2_PRIVATE_KEY_FILE=~/.github-mcp-gemini/github-app-2.pem

# Option B: Fine-grained PAT (uncomment instead of App vars above)
# GITHUB_TOKEN_FILE=~/.github-mcp-gemini/github.token
# VERIFY_COMMITS=1

# Protected branches
PROTECTED_BRANCHES=main,master,release/*
```

Start the server:

```bash
set -a && source ~/.github-mcp-gemini/env && set +a
npm start
```

Verify the OAuth discovery endpoint responds over HTTPS:

```bash
curl -fsS "https://your-host.example/.well-known/oauth-protected-resource"
```

## 4. Connect in the Gemini app

1. Open [gemini.google.com](https://gemini.google.com).
2. Open **Settings** -> **Personalize** -> **Connectors**.
3. Scroll to the custom connectors section and click **Add a custom app** (or **Add connector**).
4. Enter:
   - **Name**: `GitHub`
   - **Server URL**: your `PUBLIC_URL` (for example `https://your-host.example/mcp`)
   - Leave OAuth client ID and client secret blank (the server supports OAuth 2.1 dynamic client registration).
5. Complete the OAuth redirect: paste the approval secret from `~/.github-mcp-gemini/approval.secret` and click **Approve**. Do this within one hour of adding the app; after that, add it again.

## 5. Set every tool to Allow (required for writes)

Gemini defaults custom connector tools to ask or block writes until you allow them in connector settings. You must repeat this step any time you remove and re-add the connector.

### Manual steps

1. In [gemini.google.com](https://gemini.google.com), open **Settings** -> **Personalize** -> **Connectors**.
2. Scroll to the custom connectors section and open **GitHub**.
3. At the top of the tool permissions list, select **Allow** so every tool is set to Allow.

### Automated script (Chrome with remote debugging)

If you run Chrome with `--remote-debugging-port=9222` and are signed into Gemini:

```bash
node scripts/gemini-allow-tools.mjs --connector "GitHub" --cdp-url "http://127.0.0.1:9222"
```

Pass `--dry-run` first to inspect the connector page without clicking.

### If Gemini still asks for approval

A [Gemini support thread](https://support.google.com/gemini/thread/477912799) reports a Google bug on web and mobile: tapping **Always allow** in the pop-up inside a chat changes the saved setting for that tool back to **Always ask**.

- Do not tap **Always allow** in the pop-up. **Allow once** leaves the saved setting alone.
- If the web app starts asking, open the connector settings and check that every tool is still set to **Allow**. Set any that are not.
- The mobile app may ask even when every tool is set to **Allow**. No server setting is known to prevent that.

## 6. Verify with a real write test

1. Start a new chat in Gemini and mention `@GitHub`.
2. Ask Gemini to create a branch on a test repository, apply a targeted edit with `patch_files`, and open a pull request with `create_or_update_pull_request`.
3. Open the resulting pull request on GitHub and confirm the commit shows the **Verified** badge.
4. Only after the new **GitHub** connector passes a real write test, remove any older GitHub connector from Gemini settings.

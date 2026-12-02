# aibrain

Command line client for AI Brain. Search and read your workspace, propose changes (they may wait for a human to approve), ask the assistant and steer live agents, from your shell or from a coding agent.

**Pre-publish status:** `@aibrain/cli` (`AIbrainplatform/aibrain-cli`, Apache-2.0) is prepared for distribution and **not published to npm or the public mirror yet**. Once the first release (`v0.1.0`) is published, install via npm:

```bash
# Available after first publish
npx @aibrain/cli --version
npm install -g @aibrain/cli
```

Until the first public release is pushed, build it from the AI Brain repository:

```bash
pnpm install --frozen-lockfile
pnpm --filter @aibrain/cli build        # writes packages/cli/dist/aibrain.mjs
node packages/cli/dist/aibrain.mjs --version
```

Requires Node.js 22 or newer. The bundle (`dist/aibrain.mjs`) has no runtime dependencies; to put a local build on your `PATH`: `ln -s "$PWD/packages/cli/dist/aibrain.mjs" ~/.local/bin/aibrain`.

> **Public mirror notice:** [`AIbrainplatform/aibrain-cli`](https://github.com/AIbrainplatform/aibrain-cli) is an automated, one-way mirror of `packages/cli` from the AI Brain repository. Please report issues or open security disclosures via the repository issue tracker rather than submitting mirror-only PRs.

## Sign in

```bash
aibrain login                       # opens your browser; tokens go to the OS keychain
aibrain login --device              # RFC 8628 device-code sign-in (SSH / headless hosts)
aibrain login --no-browser          # prints the URL; paste the redirected URL (or its code) back
aibrain login --api-url http://127.0.0.1:3107   # a local API
aibrain whoami                      # workspace, scopes, token expiry (offline)
aibrain logout                      # revokes the grant and deletes local credentials
```

`login` uses OAuth 2.1 with PKCE (or RFC 8628 device authorization via `--device`) and binds the credential to **one workspace**, chosen on the consent screen. Access tokens last 20 minutes and refresh automatically; the refresh token rotates on every use and is saved before the new access token is used.

**Headless / CI:** use `aibrain login --device` on interactive SSH hosts, or set `AIBRAIN_TOKEN` to a workspace-bound personal access token (`aib_pat_...`) in automated pipelines. PATs are sent as-is and never refreshed.

**Where tokens live**

| OS      | Store                                           | Notes                                                                                                        |
| ------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| macOS   | Keychain (`security`)                           | the `security` tool takes the value as an argument, so it is briefly visible to other processes of your user |
| Linux   | Secret Service (`secret-tool`, libsecret)       | needs a running keyring (GNOME Keyring, KWallet); the value goes over stdin                                  |
| Windows | Credential Manager (PowerShell `PasswordVault`) | the value is passed through the child environment                                                            |

There is no silent plaintext fallback. Without a keychain, `login` fails and tells you so; `--insecure-storage` (or `AIBRAIN_INSECURE_STORAGE=1`) stores a `0600` file in a `0700` config directory and prints a warning. Tokens are never printed or logged.

## Use

```bash
aibrain search "renewal terms" --json
aibrain get wiki <pageObjectId> --json
aibrain task create "Send Acme the revised quote" --json
aibrain gap flag "Checked wiki for Q4 SLA tiers; page missing" --gap-kind missing --json
aibrain approvals status <approvalId> --json
aibrain help                         # commands; `aibrain <command> --help` for details
```

Every command accepts `--json` (one stable envelope, `schemaVersion` 1: results on stdout, errors on stderr), `--workspace <id>` and `--api-url <url>`. Proposals take `--operation-id <uuid>`; repeat the same command with the same id after a timeout and nothing is duplicated.

| Exit code | Meaning                                                                                  |
| --------- | ---------------------------------------------------------------------------------------- |
| 0         | ok                                                                                       |
| 1         | error (network, server, conflict, not found)                                             |
| 2         | usage (bad arguments)                                                                    |
| 3         | auth (not logged in, session expired)                                                    |
| 4         | policy denied (workspace policy, scope or role)                                          |
| 5         | pending approval: proposed, **not applied**; the output has `approvalId` and `reviewUrl` |

The CLI can check an approval but never approve or reject one.

Environment: `AIBRAIN_TOKEN`, `AIBRAIN_API_URL` (default `https://api.aibrainplatform.com`), `AIBRAIN_WORKSPACE`, `AIBRAIN_CONFIG_DIR` (default `~/.config/aibrain`).

## Agent skills

```bash
# Available after first publish to AIbrainplatform/aibrain-cli
npx skills add AIbrainplatform/aibrain-cli

# Built-in export / install commands
aibrain skills export --format claude --dir ./skills     # or agentskills, cursor
aibrain skills install --target claude --dry-run         # ~/.claude/skills
aibrain skills install --target cursor                   # ./.cursor/skills (run in your project)
```

The pack is workflow guidance (search before acting, approvals, idempotency, privacy). It never widens what the server allows.

## Develop

From the AI Brain monorepo:

```bash
pnpm --filter @aibrain/cli check:types
pnpm --filter @aibrain/cli test      # mock servers only; no network, no real keychain
```

Or in a standalone checkout of `AIbrainplatform/aibrain-cli`:

```bash
npm install --ignore-scripts
npm run check:types
npm test
npm run build
```

The tests that install skills create `.claude` and `.cursor` directories under a temp folder; run them outside a sandbox that blocks those names.

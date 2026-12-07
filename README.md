# ff

`ff` is a standalone, local-first application for coding agents. Its own daemon
manages projects, working environments and conversations; its web UI and CLI
connect directly to that daemon. No hosted IDE, external account or tunnel is
required to start ff or access its local interface.

The current local product is usable end to end:

- local projects and persistent threads backed by SQLite;
- the GLM Coding Plan API with a native file/shell tool loop;
- Grok Build through Agent Client Protocol (`grok agent stdio`);
- streamed text, reasoning, tool calls, approvals, cancellation and usage;
- normal chat threads plus explicit Chief of Staff threads with durable,
  independently running child agents;
- normal checkouts, reusable saved worktrees, or a fresh isolated worktree;
- one HTTP/WebSocket API shared by the web app and CLI;
- in-chat provider/model/effort controls that can switch a thread between GLM and
  Grok Build while keeping its history and agent tree;
- a durable editable follow-up queue with strict FIFO, idempotent delivery and
  repairable failed attachments;
- Russian UI, system/light/dark themes, adjustable UI and code typography;
- native folder/file pickers, thread fork/rename/archive/delete, a command palette,
  restorable per-chat drafts, unread child results, truthful provider readiness,
  run context and bounded workspace patches including new files.

> Plugins, skills, marketplace surfaces and remote hosts are intentionally out of
> the current product scope.

## Requirements

- Node.js 24 or newer (the daemon uses the built-in `node:sqlite` module)
- pnpm 10.17+
- `git` and `rg` on `PATH`
- a Z.AI Coding Plan key and/or the Grok Build CLI

## Quick start

```bash
pnpm install
pnpm build

# GLM Coding Plan
# Optional: ff also discovers an existing Z.AI Coding Plan login from OpenCode.
export FF_GLM_API_KEY="your-z-ai-key"

pnpm start
```

Open <http://127.0.0.1:45991>. Choose a local repository in the native folder
picker, create a normal chat or an isolated worktree chat, select GLM or Grok
Build, and send the first task.

For development with Vite hot reload:

```bash
pnpm dev
```

The Vite UI is at <http://127.0.0.1:45992> and proxies the daemon on port
45991. Override them with `FF_WEB_PORT` and `FF_PORT`; `FF_CORE_URL` can point
Vite at a daemon on another address.

Both commands run directly from a regular terminal; no IDE needs to stay open.
The standalone production interface and API share port 45991. User data lives
in `~/.ff` (or `FF_HOME`), independently of the editor used to develop ff.
The development server accepts local hostnames only. Remote access is not
configured: an authenticated HTTPS entry point must be set up separately before
exposing this file/process-controlling application to a network.

## Provider setup

### GLM Coding Plan

`@ff/provider-glm` calls the [official OpenAI-compatible Coding Plan endpoint](https://docs.z.ai/devpack/tool/others):

```text
https://api.z.ai/api/coding/paas/v4/chat/completions
```

Credential lookup order is `config.json` → `FF_GLM_API_KEY` → `ZAI_API_KEY` →
`ZHIPU_API_KEY` → OpenCode's `~/.local/share/opencode/auth.json`
(`zai-coding-plan` profile) → Z.AI-compatible Claude settings. `XDG_DATA_HOME`
is honored for the OpenCode path. Discovered CLI credentials are read in memory;
they are never copied into the repository or ff configuration.

The default model is `glm-5.2`; it can be changed in `~/.ff/config.json`. The
built-in catalog also exposes `glm-5.3`, `glm-5.3-highspeed`, `glm-5.3-flash`,
`glm-5-turbo`, `glm-5.2-highspeed`, and `glm-4.7`.

> Compatibility note: Z.AI currently says Coding Plan subscription benefits are
> limited to its officially supported tools. `ff` implements the documented
> protocol and endpoint, but it is a new third-party client; confirm account/plan
> eligibility with Z.AI before relying on subscription quota in production.

The provider supplies six local workspace tools: read file, list files, search
with Ripgrep, write file, patch exact text, and run a shell command. A
`chief`-mode GLM root also receives three Chief of Staff tools to spawn, inspect
and wait for real child threads; a normal `chat` root never receives those
tools. Paths are confined to the thread workspace, symlink escapes are rejected,
output and runtime are bounded, and mutating actions follow the thread permission
mode.

Children are read-only in the parent's environment by default. A child that
needs to edit should use a dedicated Git worktree. The Chief may delegate to a
different provider, so a GLM lead can assign a bounded task to Grok Build and
then incorporate its result. Every model-initiated spawn surfaces a fresh
one-shot approval request. Autonomous `spawn/list/wait` controls currently
belong to GLM Chief roots; a Grok Chief is still a lead thread, and its children
can be created explicitly with Delegate in the UI or `--parent` in the CLI.

### Grok Build

Install and authenticate the [official Grok Build CLI](https://docs.x.ai/build/overview), then verify it starts:

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
grok
```

`ff` discovers it on `PATH`, asks `grok models` for available models, and starts
each agent as an ACP subprocess:

```bash
grok agent stdio
```

You can instead set `XAI_API_KEY` for a non-browser environment. ACP filesystem
requests are served inside the selected workspace; approval requests surface in
both the UI and CLI. Read-only Grok runs use its `plan` permission mode, while
unrelated ambient secret variables are removed from the subprocess environment;
explicit provider environment values and `XAI_API_KEY` remain available to the
provider process but are redacted from stderr-backed health and turn errors.
Grok Full access (`auto` in ff) launches the ACP agent with `--always-approve`
and `session/new` `_meta.yoloMode`, so Grok does not keep asking the client.

Reasoning effort is a persisted per-thread setting. Grok 4.6 exposes
`default`, `low`, `medium`, `high`, and `xhigh`; Grok 4.5 exposes the same list
without `xhigh`. The values are passed to the official CLI through
`--reasoning-effort`. Z.AI's GLM Chat Completions contract has a binary
`thinking.type` control rather than a graded effort scale, so GLM truthfully
exposes only `default` (provider configuration), `none` (disabled), and `high`
(enabled). Unsupported combinations are rejected before the current session is
disposed.

An idle thread can be updated atomically through the HTTP API. It may be
renamed, archived/restored, or have its provider, model, reasoning effort, and
permission mode changed independently or in one request. Rename and archive
state retain the provider session; provider-setting changes start a fresh one.
All updates preserve the transcript, usage, environment, and Chief/child tree.
An idle, error, or archived conversation can also be forked from its current
durable transcript. The branch opens as an independent idle provider session;
live state, approvals and queued follow-ups stay only on the source.

## Configuration

On first start, `ff` creates `~/.ff/config.json` with mode `0600`:

```json
{
  "port": 45991,
  "host": "127.0.0.1",
  "defaultProviderId": "glm",
  "defaultPermissionMode": "ask",
  "providers": {
    "glm": {
      "enabled": true,
      "baseUrl": "https://api.z.ai/api/coding/paas/v4",
      "defaultModel": "glm-5.2"
    },
    "acp": {
      "grok": {
        "enabled": true,
        "name": "Grok Build",
        "command": "grok",
        "args": ["agent", "stdio"]
      }
    }
  }
}
```

Environment overrides: `FF_HOME`, `FF_CONFIG`, `FF_HOST`, `FF_PORT`,
`FF_WEB_PORT`, `FF_CORE_URL` (Vite proxy), and `FF_SERVER_URL` (CLI only).

Keep the default loopback bind unless you put authentication and TLS in front of
the daemon: its API intentionally controls local files and processes.

## CLI

After `pnpm build`, use `pnpm ff …`:

```bash
pnpm ff status
pnpm ff project add /absolute/path/to/repo
pnpm ff thread new --project proj_xxx --provider glm --effort high --worktree --request-id create-123 "Fix the failing tests"
pnpm ff thread new --project proj_xxx --chief --provider glm "Coordinate the release"
pnpm ff thread new --project proj_xxx --parent thr_lead --provider acp-grok "Review the API boundary"
pnpm ff thread list --project proj_xxx --limit 100
pnpm ff thread show thr_xxx --watch --timeout 21600
pnpm ff thread show thr_xxx --limit 50 --before 12345 --json
pnpm ff thread rename thr_xxx "Release review"
pnpm ff thread archive thr_xxx
pnpm ff thread unarchive thr_xxx
pnpm ff thread send thr_xxx --request-id send-123 "Now run the whole suite"
pnpm ff thread diff thr_xxx
pnpm ff thread cancel thr_xxx
```

New roots are normal chats unless `--chief` is supplied; omitted child access
defaults to `read_only`. Create/send commands generate idempotency keys, and an
explicit `--request-id` can be reused after an interrupted invocation. A
thread-creation retry must carry the same payload; a key reused for another
request is rejected before any provider side effect. Every
read command supports `--json`; project/thread lists expose bounded `--limit`
and opaque `--cursor` pagination, while transcript reads expose `--limit` and
`--before`. See `pnpm ff --help` for permission resolution, watch deadlines,
and server selection.

The local UI can invoke macOS-native pickers without accepting executable
input: `POST /api/system/pick-directory` selects a project folder and
`POST /api/system/pick-files` selects up to ten attachments inside a registered
environment. `POST /api/system/reveal-path` reveals a registered
project/environment or a real descendant inside it; message links are scoped to
the selected environment. These OS actions are loopback-only.

## Repository map

```text
packages/
  shared/         serializable domain model, provider SPI, wire contract
  core/           SQLite store, orchestration, worktrees, HTTP + WebSocket
  provider-glm/   native Coding Plan coding-agent loop
  provider-acp/   generic ACP client and Grok Build preset
  cli/            first-class API client and daemon launcher
  web/            React/Vite command-center UI
```

See [Architecture](docs/architecture.md) and [HTTP API](docs/api.md) for the
runtime boundaries and routes. The mandatory automated and browser checks live
in the [release gate](docs/release-gate.md); the latest executed evidence is in
the [QA report](docs/qa-report.md).

## Safety model

Thread permission modes are:

- `ask`: edits and shell commands pause for approval;
- `accept_edits`: workspace edits proceed, shell commands still ask;
- `auto`: edits and shell commands proceed without approval prompts;
- `read_only`: mutating tools are denied.

The daemon listens on loopback by default. Managed worktrees live under
`~/.ff/worktrees`; v0.1 never automatically deletes one with user changes.
An isolated git worktree protects branch state, but it is not a security
sandbox. Use `auto` only for trusted tasks and workspaces because it permits
shell execution without another prompt. Isolated worktrees
currently require the registered project path to be the Git repository root.
Within one environment, read-only turns may overlap; any potentially mutating
turn holds an exclusive lock so two agents cannot edit the same checkout at once.
Stopping a Chief while it waits does not cancel children that are already
running; their durable threads and results remain available in the navigator.

## Verification

```bash
pnpm typecheck
pnpm test
pnpm build
```

Provider tests use fake HTTP/ACP transports and never need real credentials.

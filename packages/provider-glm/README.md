# `@ff/provider-glm`

Native GLM Coding Plan provider for ff. It calls Z.AI's OpenAI-compatible Coding
Plan endpoint directly and runs a local coding-tool loop in the thread workspace.

## API assumptions

- Base URL: `https://api.z.ai/api/coding/paas/v4`
- Completion route: `POST /chat/completions`
- Authentication: `Authorization: Bearer <key>`
- Streaming is standard SSE (`data: {...}` followed by `data: [DONE]`).
- Assistant deltas may contain `content`, `reasoning_content`, and indexed
  `tool_calls`. Complete reasoning is returned unmodified in subsequent messages
  with `thinking.clear_thinking: false`, as required for preserved thinking.
- Token usage, when supplied on any stream chunk, uses
  `prompt_tokens`, `completion_tokens`, and
  `prompt_tokens_details.cached_tokens`.

No API call is made by `health()`. A found credential returns `ok: true` so core
may attempt a user-requested run, together with `readiness: "configured"` to
make clear that upstream access was not verified. `credentialSource` contains
only a fixed source name, never the credential itself. No credentials are stored
by this package. The key resolution order is provider config `apiKey`,
`FF_GLM_API_KEY`, `ZAI_API_KEY`, `ZHIPU_API_KEY`, OpenCode's
`zai-coding-plan` profile, then
`~/.claude/settings.json`'s `ANTHROPIC_AUTH_TOKEN` only when that file's
`ANTHROPIC_BASE_URL` has the exact `api.z.ai` hostname. Credentials discovered
from another CLI are never forwarded to a custom endpoint.

Streams must end with the provider `[DONE]` marker. Wire bytes, individual SSE
events, visible text, reasoning, tool-call counts/arguments, attachments and
session history all have local hard limits. Completed older turns are compacted
before the next request; an active turn fails safely instead of growing without
bound.

## Provider-only options

The factory accepts the shared GLM config fields plus an optional injected
`fetch` function for embedding/tests. The default model is `glm-5.2`; configure
`defaultModel` if a Coding Plan subscription exposes a different model.

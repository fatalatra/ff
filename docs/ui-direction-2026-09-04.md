# FF: product-specific UI direction

Decision: stop using `ui-ux-pro-max` for this project, as explicitly requested by
the user. No replacement skill, plugin or component dependency was installed.
This records the chosen direction, not a claim that another redesign has shipped.

## References checked on 2026-09-04

- [Linear's March 2026 refresh](https://linear.app/now/behind-the-latest-design-refresh):
  quieter navigation, softer separators, stable placement of actions and a clear
  priority for the working content over supporting chrome.
- [VS Code custom layout](https://code.visualstudio.com/docs/configure/custom-layout):
  explicit control over navigation, secondary information and working space.

These are references for behavior and hierarchy, not pixel-copy specifications
or evidence that FF has reached their quality level.

## Application to FF

1. Preserve the user's warm palette, selectable light/dark theme and typography.
   Tune contrast through existing shared tokens, not local color overrides.
2. The conversation and composer lead. Team detail, tools, progress explanations
   and metadata unfold when needed; avoid stacking permanent status panels that
   consume the conversation viewport.
3. Navigation follows project → working environment → chat/team → child.
   Use compact rows and stable disclosure controls. Ordinary chats remain first
   class and never require going through Chief.
4. Keep project actions, conversation actions and message actions in predictable
   places. A click must either act, show the next choice, or explain a blocker
   together with a reachable recovery action.
5. Model, effort, access and delivery mode must represent actual backend
   capabilities. A queue is not same-turn steering; an idle agent is not proof
   that a task succeeded.
6. Explicit sends and retries preserve text, attachments and request identity.
   Destructive recovery is never a concealed side effect of opening a panel.
7. Main draft, child quick reply and collected team excerpts are distinct. Moving
   between them must not replace a user's draft or send generated text implicitly.

## Evidence boundary

Current work verifies logic, rendered semantics, types and builds without browser
automation. Chrome remains prohibited. Source/SSR tests cannot establish visual
balance, clipping, focus behavior in a real window or end-to-end provider behavior.

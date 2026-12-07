import { API_LIMITS } from "@ff/shared";

/** Insert a suggestion without replacing or truncating the user's draft. */
export function appendComposerSuggestion(draft: string, suggestion: string, limit: number = API_LIMITS.messageChars): string | undefined {
  const separator = !draft || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  const next = `${draft}${separator}${suggestion}`;
  return Array.from(next.trim()).length <= limit ? next : undefined;
}

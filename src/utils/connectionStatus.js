// New data supersedes an inferred history status, but never a recorded terminal state.
export function getMessageConnectionStatus(existing, event) {
  if (event.protocol === "sse" && existing?.type === "history-summary" && existing.statusInferred) {
    return "open";
  }
  return existing?.status || "open";
}

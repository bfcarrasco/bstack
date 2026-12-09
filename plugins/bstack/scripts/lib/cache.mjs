// Subagent transcripts record their prompt cache writes only as `ephemeral_5m_input_tokens`; main
// sessions record `ephemeral_1h_input_tokens`. The shorter lifetime bounds every wait an agent sits
// through in the foreground, with a minute left for the turn around it.
export const SUBAGENT_CACHE_MS = 5 * 60 * 1000;
export const MAX_WAIT_MS = SUBAGENT_CACHE_MS - 60 * 1000;

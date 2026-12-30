export const TERMINAL_STATUSES = new Set([
    "succeeded",
    "failed",
    "unknown",
    "cancelled",
]);
export const isTerminal = (s) => TERMINAL_STATUSES.has(s);

// Tunables for worker/worker.js, kept in their own module because the Workers
// runtime treats every named export of the main module as an entrypoint.

// YouTube refuses some requests from Cloudflare (429) and lets the next one through.
export const RETRY = { tries: 3, delayMs: 400 };

// Longest video (caption lines, about an hour of speech) the AI translates.
export const MAX_LINES = 1800;

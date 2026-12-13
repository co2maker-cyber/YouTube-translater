// Tunables for worker/worker.js, kept in their own module because the Workers
// runtime treats every named export of the main module as an entrypoint.

// YouTube refuses some requests from Cloudflare (429, or a "sign in to confirm
// you're not a bot" answer, 403) and lets the next one through.
export const RETRY = { tries: 4, delayMs: 400, statuses: [403, 429] };

// Longest video (caption lines) the AI translates. With 60-line batches that is
// at most 30 Claude calls, well inside the Workers free plan's 50 outgoing
// requests per visit.
export const MAX_LINES = 1800;

// Speech recognition (/api/listen): Cloudflare Workers AI Whisper.
export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
// Longest audio chunk accepted per request: 16 kHz mono 16-bit WAV, 90 seconds.
export const MAX_CHUNK_SECONDS = 90;

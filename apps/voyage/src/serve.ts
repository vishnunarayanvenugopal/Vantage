import { fileURLToPath } from 'node:url';
import { createVoyageServer } from './server.js';
import { llmIntentParserFromEnv } from './llm-intent.js';
import { openVoyageStore } from './voyage-store.js';

/**
 * Starts the Voyage screen on loopback. Environment:
 *   VOYAGE_PORT          port to listen on (default 4707)
 *   VOYAGE_STORE_PATH    JSON store file (default apps/voyage/data/voyage-store.json, created from the seed)
 *   VOYAGE_DAEMON_TOKEN  shared secret for daemon heartbeats; without it every heartbeat is refused
 *   VOYAGE_LLM_MODEL, VERTEX_PROJECT, GEMINI_API_KEY  see llm-intent.ts; none set means no model
 */

const DEFAULT_PORT = 4707;
const HOST = '127.0.0.1';

const port = parsePort(process.env.VOYAGE_PORT);
const storePath = process.env.VOYAGE_STORE_PATH ?? fileURLToPath(new URL('../data/voyage-store.json', import.meta.url));
const seedPath = fileURLToPath(new URL('../data/voyage-seed.json', import.meta.url));
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

const store = openVoyageStore({ filePath: storePath, seedPath });
const daemonToken = process.env.VOYAGE_DAEMON_TOKEN;
if (!daemonToken) console.warn('voyage: VOYAGE_DAEMON_TOKEN is not set, so daemon heartbeats will be refused');

const parse = llmIntentParserFromEnv();
console.log(parse ? 'voyage: chat reader is a hosted model' : 'voyage: no model configured, chat keeps its deterministic reader');

const server = createVoyageServer({ store, publicDir, ...(parse ? { chat: { parse } } : {}), ...(daemonToken ? { daemonToken } : {}) });
server.listen(port, HOST, () => {
  console.log(`Voyage screen: http://${HOST}:${port}/`);
});

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    console.error(`voyage: VOYAGE_PORT must be a whole number from 1 to 65535, got "${raw}"`);
    process.exit(1);
  }
  return value;
}

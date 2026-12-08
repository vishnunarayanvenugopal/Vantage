import { startWeb } from './server.js';
import { CommandBuilder } from '../../builder/src/command-provider.js';
import { createComposerAgent, createConversationAgent } from './composer-agent.js';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const personal = process.env.LIFE_OS_PERSONAL_MODE === '1';
if (process.env.LIFE_OS_PERSONAL_MODE !== undefined && !personal) throw new Error('LIFE_OS_PERSONAL_MODE must be exactly 1 when set');
const database = personal ? process.env.LIFE_OS_PERSONAL_DATABASE : process.env.LIFE_OS_WEB_DATABASE;
let accounts = personal ? process.env.LIFE_OS_PERSONAL_ACCOUNTS : process.env.LIFE_OS_WEB_ACCOUNTS;
const port = Number(process.env.LIFE_OS_WEB_PORT ?? 4173);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
if (personal && (process.env.LIFE_OS_WEB_DATABASE || process.env.LIFE_OS_WEB_ACCOUNTS)) throw new Error('personal mode cannot use demo web configuration');
if (personal && !process.env.LIFE_OS_PERSONAL_CONFIG) throw new Error('Configure LIFE_OS_PERSONAL_CONFIG outside the repository');
if (!personal && (process.env.LIFE_OS_PERSONAL_DATABASE || process.env.LIFE_OS_PERSONAL_ACCOUNTS || process.env.LIFE_OS_PERSONAL_CONFIG)) throw new Error('demo mode cannot use personal configuration');
if (!personal && process.env.LIFE_OS_WEB_HOST && process.env.LIFE_OS_WEB_HOST !== '127.0.0.1') throw new Error('demo mode binds to loopback only');
if (personal) {
  const configPath = resolve(process.env.LIFE_OS_PERSONAL_CONFIG!);
  if (configPath.startsWith(resolve(process.cwd()) + '/')) throw new Error('personal config must be outside the repository');
  if ((statSync(configPath).mode & 0o077) !== 0) throw new Error('personal config permissions must be owner-only (0600)');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as { mode?: string; username?: string; workspace?: string; salt?: string; digest?: string; activated?: boolean };
  if (config.mode !== 'personal' || config.activated !== true || !config.username || !config.workspace || !config.salt || !config.digest) throw new Error('personal profile is not activated or config is invalid');
  accounts = JSON.stringify([{ username: config.username, workspace: config.workspace, salt: config.salt, digest: config.digest }]);
}
if (!database || !accounts) throw new Error(personal ? 'Configure LIFE_OS_PERSONAL_DATABASE and activate the personal config' : 'Configure LIFE_OS_WEB_DATABASE and LIFE_OS_WEB_ACCOUNTS or use pnpm web:demo');
const model = CommandBuilder.fromEnvironment();
const auditModel = CommandBuilder.fromEnvironmentAudit() ?? model;
const server = await startWeb(database, JSON.parse(accounts), port, undefined, undefined, personal ? 'personal' : 'demo', createComposerAgent(model), createConversationAgent(model), createConversationAgent(auditModel));
console.log(server.url);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  await server.close();
  process.exit();
});

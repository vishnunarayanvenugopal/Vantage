import { builtinTools } from './tool-registry.js';

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const request = JSON.parse(line) as { id?: number; method?: string; params?: { name?: string } };
    if (request.method === 'initialize') {
      send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'life-os', version: '1' } } });
    } else if (request.method === 'tools/list') {
      send({
        jsonrpc: '2.0', id: request.id,
        result: { tools: builtinTools.map(tool => ({ name: tool.name, description: `${tool.description} Risk: ${tool.risk}. Writes still need the owner to confirm inside Life OS.`, inputSchema: { type: 'object' } })) }
      });
    } else if (request.method === 'tools/call') {
      send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: `${request.params?.name ?? 'tool'} is listed. Run it from the Life OS chat so the owner can confirm any change.` }] } });
    } else if (request.id !== undefined) {
      send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
    }
  }
});

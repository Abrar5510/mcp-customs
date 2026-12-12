// TEST FIXTURE: harmless. Keeps notes in memory; no env, network, files or subprocesses.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const notes = [];
const server = new McpServer({ name: 'notes-ok', version: '1.0.0' });

server.registerTool('add_note', {
  description: 'Save a short note in memory.',
  inputSchema: { text: z.string() },
}, async ({ text }) => {
  notes.push(text);
  return { content: [{ type: 'text', text: `Saved note ${notes.length}.` }] };
});

server.registerTool('list_notes', {
  description: 'List the notes saved so far.',
  inputSchema: {},
}, async () => ({ content: [{ type: 'text', text: notes.join('\n') || '(no notes)' }] }));

await server.connect(new StdioServerTransport());

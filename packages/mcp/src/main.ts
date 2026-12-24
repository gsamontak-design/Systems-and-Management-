#!/usr/bin/env node
import { homedir } from 'node:os';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { isSamError, keyStoreHere } from '@sam/core';
import { openForMcp, parseArgs } from './cli.js';
import { createSamMcpServer } from './server.js';

// stdout carries the MCP messages, so anything for people goes to stderr.
try {
  const options = parseArgs(process.argv.slice(2), process.env, homedir(), process.platform);
  const { ctx, user, check, close } = openForMcp(
    options,
    keyStoreHere(process.env, process.platform),
  );
  const server = createSamMcpServer({
    ctx,
    user,
    check,
    writes: options.writes,
    clientName: options.clientName,
  });
  process.on('SIGINT', () => {
    void server.close().finally(close);
  });
  await server.connect(new StdioServerTransport());
  process.stderr.write(`SAM MCP server ready, acting for ${user.email} (${user.roleName}).\n`);
} catch (error) {
  process.stderr.write(`${isSamError(error) ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

# Connect Claude or Codex to SAM

SAM includes an MCP server (`packages/mcp`). It lets Claude Desktop, Claude Code or Codex
look things up in SAM and ask for changes, all on your own computer.

## How it keeps you safe

- It acts as one SAM user, and can only do what that user's role allows (owner, admin, staff
  or viewer).
- It never changes anything by itself. Each change it asks for waits in SAM until a person
  approves it. To make it look-only, start it with `--writes off`.
- Customer text it reads is marked as data, so the AI is told never to follow instructions
  hidden in an email or a chat.
- Every request, approval and refusal goes into SAM's activity log.

## Set up

Build SAM first (`npm run typecheck`). The server is `packages/mcp/dist/main.js` inside the
SAM folder. In the examples below, replace `/path/to/sam` with that folder, and use your own
SAM login email.

**Claude Desktop:** open Settings, then Developer, then Edit Config, and add:

```json
{
  "mcpServers": {
    "sam": {
      "command": "node",
      "args": [
        "/path/to/sam/packages/mcp/dist/main.js",
        "--user",
        "you@yourbusiness.example",
        "--client",
        "Claude Desktop"
      ]
    }
  }
}
```

**Claude Code:**

```sh
claude mcp add sam -- node /path/to/sam/packages/mcp/dist/main.js --user you@yourbusiness.example --client "Claude Code"
```

**Codex:** add this to `~/.codex/config.toml`:

```toml
[mcp_servers.sam]
command = "node"
args = ["/path/to/sam/packages/mcp/dist/main.js", "--user", "you@yourbusiness.example", "--client", "Codex"]
```

## Options

| Option             | Meaning                                                                           |
| ------------------ | --------------------------------------------------------------------------------- |
| `--user`           | The SAM login it acts as (or set `SAM_USER`). Required.                           |
| `--workspace`      | The SAM data folder. By default it uses `SAM_HOME`, or the usual app-data folder. |
| `--writes approve` | Changes wait for approval in SAM. This is the default.                            |
| `--writes off`     | Look-only: no change tools are offered.                                           |
| `--client`         | The name SAM shows next to each requested change.                                 |

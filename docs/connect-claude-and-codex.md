# Connect Claude or Codex to SAM

SAM includes an MCP server (`packages/mcp`). It lets Claude Desktop, Claude Code or Codex
look things up in SAM and ask for changes, all on your own computer.

## How it keeps you safe

- Each connection has its own private key, made in SAM for one person. It can only see and do
  what that person may, hidden records and fields included.
- You can stop a connection at any time in SAM, and it stops at its very next request.
- It never changes anything by itself. Each change it asks for waits in SAM until a person
  approves it. To make it look-only, add `--writes off`.
- Customer text it reads is marked as data, so the AI is told never to follow instructions
  hidden in an email or a chat.
- Every request, approval and refusal goes into SAM's activity log.

## Set up

1. In SAM, click your name, then **Your sign-in**, and find **AI apps outside SAM**.
2. Choose the app and press **Connect an AI app**. SAM shows what to paste, already filled in,
   with a private key. It is shown only once.
3. Paste it where SAM says, and restart the app.

What SAM shows looks like this for Claude Desktop (Settings, Developer, Edit Config):

```json
{
  "mcpServers": {
    "sam": {
      "command": "/Applications/SAM.app/Contents/Resources/node",
      "args": [
        "/Applications/SAM.app/Contents/Resources/app/mcp.mjs",
        "--workspace",
        "/Users/you/Library/Application Support/SAM",
        "--client",
        "Claude Desktop"
      ],
      "env": { "SAM_KEY": "samai_..." }
    }
  }
}
```

Anyone with the key can read what you can read in SAM, so don't share that text. If it leaks,
press **Stop** next to the connection and make a new one.

## If it worked before and now asks for a key

Older versions of SAM only asked for your email address (`--user`). Any program could give
that, so it no longer works. Follow the steps above and put the new text in place of the old
one. Nothing else changes.

## Options

| Option             | Meaning                                                                           |
| ------------------ | --------------------------------------------------------------------------------- |
| `SAM_KEY`          | The private key from SAM, in the environment. Required.                           |
| `--workspace`      | The SAM data folder. By default it uses `SAM_HOME`, or the usual app-data folder. |
| `--writes approve` | Changes wait for approval in SAM. This is the default.                            |
| `--writes off`     | Look-only: no change tools are offered.                                           |
| `--client`         | The name SAM shows next to each requested change.                                 |

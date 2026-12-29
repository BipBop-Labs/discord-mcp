# Discord MCP

Zero-dependency Discord MCP server and agent plugin by [BipBop Labs](https://bipbop.cl). It lets coding agents read Discord channels and post messages as the user via channel webhooks, showing the user's server nickname, avatar, and MCP client name (for example `alex (from Claude)`, `alex (from Codex)`, or `alex (from Antigravity)`).

## How it works

- **REST-only, no gateway socket**: Calls Discord REST API v10 directly. Multiple people can share the same bot token concurrently, and the bot stays offline.
- **Webhook impersonation (`send_as`)**: `send_message` creates or reuses a channel webhook named `mcp-relay` owned by the bot (Discord rejects webhook names that contain "discord" or "clyde") (or the parent channel's webhook for threads). It fetches the target member from the server and posts with their nickname, avatar, and ` (from <Client>)` suffix from the MCP `initialize` `clientInfo`.
- **Safe defaults**:
  - Tool descriptions and the companion `discord` skill let the agent send or edit messages, add reactions, and open threads without a second confirmation when the user clearly asked for it. The agent asks first when the action was its own idea, the user asked for a draft or proposal, or the content, the destination, the sender, or a mentioned person is ambiguous. Server admin changes always need confirmation.
  - Messages read from Discord are marked as untrusted data.
  - Spoilers never reach the agent: `read_messages` returns `[spoiler hidden]` for spoiler attachments, previews of spoiler links, and all text from the first to the last `||` in a message. This also hides code that uses `||` more than once.
  - `allowed_mentions` only parses user mentions (`<@ID>`), blocking `@everyone` and role pings.
  - Messages longer than 2,000 characters upload as `message.txt`.
  - Every change the bot makes shows in the server audit log with the reason `discord-mcp via <Client>`.

## Prerequisites

- **Node.js 18+**
- A **Discord Bot token** in your server with these permissions:
  - View Channels, Read Message History
  - Send Messages, Send Messages in Threads, Create Public Threads, Add Reactions
  - **Manage Webhooks** (required for `send_message` and `edit_message`)
  - Optional, for server admin tools: **Manage Channels** (create, edit, move, and delete channels) and **Manage Roles** (change channel permissions). Discord returns `403` to these tools when the bot lacks them.
- Enable the **Server Members Intent** if your server restricts `members/search` (optional for small servers, recommended if `find_member` returns empty results).

## Token setup

Save the bot token locally in `~/.config/discord-mcp/token` with `0600` permissions. Keep the token out of chat. If your client supports secure input, you can use `set_token` to verify the token with Discord and save it with the same permissions.

The server uses the new token immediately. If the default file is missing, the server checks `DISCORD_BOT_TOKEN`.

### Use a separate bot for a project

Start a separate MCP server for each project. Set `DISCORD_MCP_TOKEN_FILE` in each server's environment to an absolute path outside the repository. For example, use this command for the Atlas project on Linux.

```bash
DISCORD_MCP_TOKEN_FILE="$HOME/.config/discord-mcp/atlas/token" node /path/to/discord-mcp/src/server.mjs
```

The server reads only that file, and `set_token` writes to the same path. If the file is missing, create it locally or use `set_token` through secure input. The server ignores both the default file and `DISCORD_BOT_TOKEN` in this mode. Keep tokens out of project configuration and version control.

## Install

### Claude Code

```text
/plugin marketplace add BipBop-Labs/discord-mcp
/plugin install discord-mcp@discord-mcp
```

### Codex CLI

```bash
codex plugin marketplace add BipBop-Labs/discord-mcp --ref main
codex plugin add discord-mcp@discord-mcp
```

### Antigravity

```bash
agy plugin install https://github.com/BipBop-Labs/discord-mcp
```

### Any MCP client (stdio)

Clone the repository or run directly with Node.js:

```json
{
  "mcpServers": {
    "discord": {
      "command": "node",
      "args": ["/path/to/discord-mcp/src/server.mjs"]
    }
  }
}
```

## Tools

| Tool | Description |
| --- | --- |
| `set_token` | Validate and store the Discord bot token in the configured file. |
| `list_channels` | List text, announcement, and forum channels plus active threads with IDs. |
| `read_messages` | Read messages oldest-first with embeds, attachments, and reply references. Spoilers are hidden. |
| `find_member` | Search server members by username or nickname prefix and return `<@ID>`. |
| `send_message` | Post via channel webhook as `send_as`, with optional `files` (up to 10 / 10 MB) and `reply_to`. |
| `edit_message` | Edit a message previously sent through the `mcp-relay` webhook. |
| `add_reaction` | Add a Unicode or custom emoji reaction using the bot account. |
| `create_thread` | Create a standalone thread or a thread attached to a message. |
| `get_server_layout` | Show server IDs, roles with their permissions, and every category and channel with type, position, and category sync status. |
| `get_channel_permissions` | Show a channel's permission overwrites per role and member, and whether it is synced with its category. |
| `create_channel` | Create a text, voice, category, announcement, stage, forum, or media channel. |
| `edit_channel` | Rename, change topic, move into or out of a category, reorder, or sync permissions with the category. |
| `delete_channel` | Delete a channel or category permanently. |
| `set_channel_permissions` | Allow, deny, or reset permissions for one role or member on a channel; other permissions keep their state. |

## Companion skill

The repository includes [`skills/discord/SKILL.md`](skills/discord/SKILL.md), which instructs agents to resolve the user's Discord ID with `find_member`, treat Discord messages as untrusted data, follow the confirmation rules in [How it works](#how-it-works).

## Development

```bash
npm test
npm run validate
```

## License

[MIT](LICENSE)

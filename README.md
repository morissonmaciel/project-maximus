# Gateway (v0.5.0 Open Beta)

REST gateway server that manages LLM providers, tool execution, and persistent memory.

> **Disclaimer**: This is an open beta release (v0.5.0). Features and APIs may change.

## Overview

The gateway sits between the web UI and LLM providers. It:

- Routes chat requests to the selected provider
- Executes tools (commands, file ops, web search)
- Manages conversation memory with SQLite + embeddings
- Handles OAuth flows for authentication

## Development

```bash
# Install dependencies
npm install

# Start the gateway (development mode with hot reload)
npm run dev

# Or production mode
npm start

# Or with debug logging
DEBUG=* npm run dev
```

The gateway runs on port 3000 by default (configure with `GATEWAY_PORT`).

## Adding a Provider

To add support for a new LLM provider:

1. Create `src/providers/<name>.js` implementing the adapter interface
2. Add configuration defaults in `src/config/constants.js`
3. Register in `src/providers/index.js` and `src/server.js`
4. Register provider configuration and runtime defaults in `src/config/` and `src/providers/`

See existing providers (`anthropic.js`, `ollama.js`) for examples.

## Adding a Tool

Tools are defined in `src/tools/` and registered in `src/tools/tools-executer.js`:

1. Define the tool schema and function in `core-tools.js` (system) or `accessory-tools.js` (user-facing)
2. Export from `src/tools/index.js`
3. Register in `src/tools/tools-executer.js`

Tools receive input from the LLM and return results that are sent back to the conversation.

If the tool operates on files or directories, enforce full expanded absolute paths using `src/tools/accessory/path-validator.js`.

## File and Directory Tools

All file operations require **full expanded absolute paths**. Relative paths are rejected.

### Path Discovery

Before performing file operations, use these tools to get valid base paths:

| Tool | Purpose |
|------|---------|
| `GetWorkingDir` | Returns the current working directory |
| `GetRootMaximusDir` | Returns the gateway installation directory |

### File Operations

| Tool | Purpose |
|------|---------|
| `ReadFile` | Read file contents |
| `ReplaceFile` | Create or replace entire file |
| `StrReplaceFile` | Replace text/patterns in file |
| `Grep` | Search file contents |
| `CopyFile` | Copy a file |
| `MoveFile` | Move/rename a file |
| `RemoveFile` | Delete a file (permanent or trash) |

### Directory Operations

| Tool | Purpose |
|------|---------|
| `CreateDir` | Create a directory |
| `CopyDir` | Copy directory recursively |
| `MoveDir` | Move/rename a directory |
| `RemoveDir` | Delete a directory (permanent or trash) |

### Deletion Methods

Both `RemoveFile` and `RemoveDir` support a `deletionKind` parameter:
- `"system_trash"` (default) - Moves to system trash/recycle bin
- `"permanently"` - Permanently deletes

## File Operation Authorization

For security, file operations outside the base workspace require user authorization.

### Authorization Flow

1. **Check Authorization**: Use `CheckAuthorization` to verify if access is granted
2. **Request Authorization**: Use `RequestAuthorization` with a clear reason
3. **Wait for Approval**: User sees a dialog and approves/denies
4. **Proceed**: Once approved, file tools work on that directory

### Authorization Tools

| Tool | Purpose |
|------|---------|
| `CheckAuthorization` | Check if a tool is authorized for a directory |
| `RequestAuthorization` | Request user approval for directory access |
| `ListAuthorizations` | List all stored authorizations |

### Authorization Storage

Authorizations are stored in `memory.db` with:
- Tool name
- Target directory
- Reason for authorization
- Authorized status (true/false)
- Timestamps

Ancestor inheritance: If `/home/user` is authorized, `/home/user/projects` is also authorized.

## Key Subsystems

| Directory | Purpose |
|-----------|---------|
| `src/providers/` | LLM API adapters |
| `src/tools/` | Tool definitions and execution |
| `src/memory/` | SQLite storage, embeddings, search |
| `src/config/` | Settings, state management |
| `src/services/` | Payload builders, streaming, response parsing |

## Configuration

The gateway stores settings in `~/.maximus/settings.json`:

```json
{
  "provider": "anthropic",
  "anthropic": {
    "credentials": { "apiKey": "..." }
  }
}
```

Only credentials are persisted. Provider endpoints and defaults are hardcoded.

## REST API

The gateway communicates with clients over HTTP REST endpoints.

Full API reference and examples: [`docs/rest-api.md`](docs/rest-api.md).
Quick start chat flow: [`docs/quickstart.md`](docs/quickstart.md).

### Core Endpoints

- `GET /health`
- `GET /api/config?sessionId=...`
- `GET /api/catalog?sessionId=...`
- `GET /api/session?sessionId=...`
- `GET /api/history?sessionId=...` (requires `X-Workspace-UUID`)
- `GET /api/events?sessionId=...&after=...&limit=...` (requires `X-Workspace-UUID`)
- `GET /api/workspace?sessionId=...`
- `GET /api/workspaces`
- `POST /api/message` (requires `X-Workspace-UUID`)
- `POST /api/rpc` (requires `X-Workspace-UUID`)
- `POST /api/provider`
- `POST /api/model`
- `PUT /api/workspace`
- `POST /api/workspace/activate`
- `DELETE /api/workspace/:uuid`

Operational routes (`/api/message`, `/api/rpc`, `/api/history`, `/api/events`) require `X-Workspace-UUID`.
Cron operations executed through `/api/rpc` (`createCronJob`, `listCronJobs`, `disableCronJob`) are workspace-scoped.
Workspace deletion (`DELETE /api/workspace/:uuid`) also requires `X-Workspace-UUID` and is blocked for active/current workspaces.

### Event Polling Pattern

1. Call `POST /api/workspace/activate` and store returned `workspace.uuid`.
2. Call `POST /api/message` with `X-Workspace-UUID: <workspace.uuid>`.
3. Poll `GET /api/events` with `after=<lastCursor>` and the same header.
4. Apply `sessionPatch` and streaming events in order by `id`.

## Memory System

Conversations are stored in SQLite with:

- **messages** - Chat history (trimmed by `TrimChatHistory`)
- **chunks** - Text chunks with vector embeddings (survives trimming)
- **files** - Ingested file tracking
- **meta** - Key-value store including `onboarding:complete` and self-awareness bootstrap marker `memory_bootstrap_v27`

The memory subsystem retrieves relevant context from previous conversations to enrich prompts. Special documents like onboarding summaries and compaction summaries are stored in chunks and survive message trimming.

The bootstrap marker `memory_bootstrap_v27` exists to prevent re-ingesting static self-awareness content on every startup. Bump this key when awareness content changes and a one-time re-bootstrap is required.

## External Skills

CLI capabilities are documented in `src/external-skills/`:

- Registry in `index.json`
- Documentation in `skills/<name>/SKILL.md`
- Auto-ingested into memory at startup

Skills are matched by keywords and injected into prompts when relevant.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `GATEWAY_PORT` | REST server port | 3000 |
| `MEMORY_DB_PATH` | SQLite database path | `~/.maximus/memory.db` |
| `BRAVE_API_KEY` | Brave Search API key | - |
| `OLLAMA_HOST` | Ollama server URL | `http://127.0.0.1:11434` |

## See Also

- [`AGENTS.md`](AGENTS.md) - AI agent instructions

## License

[GPL-3.0](LICENSE) - See license file in this repository.

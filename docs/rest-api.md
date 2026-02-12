# REST API Reference

This document describes the REST API exposed by the gateway server in `/Users/morissonmaciel/Github/project-maximus/src/server.js`.

## Base URL

- Local default: `http://localhost:3000`
- Override port with `GATEWAY_PORT`

## Content Type

- Request body: `application/json`
- Response body: `application/json; charset=utf-8`

## Session Model

- Most endpoints accept optional `sessionId`.
- If omitted, the gateway will create/reuse the current session and return `sessionId` in the response.

## Workspace Header (Operational APIs)

- Operational APIs require header: `X-Workspace-UUID: <workspace-uuid>`.
- Activate workspace first via `POST /api/workspace/activate` to obtain UUID.
- Endpoints that require this header:
  - `GET /api/events`
  - `GET /api/history`
  - `POST /api/message`
  - `POST /api/rpc`
  - `DELETE /api/workspace/:uuid`
- Missing or invalid UUID returns `403`.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Gateway health and current state |
| `GET` | `/api/config` | User config snapshot |
| `GET` | `/api/catalog` | Provider/model catalog snapshot |
| `GET` | `/api/session` | Session history messages |
| `GET` | `/api/providers` | Available providers list |
| `GET` | `/api/models` | Models for a provider |
| `GET` | `/api/settings` | Settings snapshot |
| `GET` | `/api/docs` | External skills/docs list |
| `GET` | `/api/workspace` | Effective workspace configuration |
| `GET` | `/api/workspaces` | List registered workspaces (global registry) |
| `GET` | `/api/events` | Incremental event polling stream |
| `GET` | `/api/history` | Session history (workspace-scoped) |
| `POST` | `/api/message` | Send user message |
| `POST` | `/api/provider` | Set active provider |
| `POST` | `/api/model` | Set model for provider |
| `POST` | `/api/workspace/activate` | Activate workspace and bind it to session |
| `DELETE` | `/api/workspace/:uuid` | Delete workspace state and registry entry |
| `PUT` | `/api/workspace` | Set workspace directory (`session` or `global`) |
| `POST` | `/api/rpc` | Execute command by `type` |

## Query Params

| Endpoint | Params |
|---|---|
| `/api/config` | `sessionId` |
| `/api/catalog` | `sessionId` |
| `/api/session` | `sessionId` |
| `/api/providers` | `sessionId` |
| `/api/models` | `sessionId`, `provider` |
| `/api/settings` | `sessionId` |
| `/api/docs` | `sessionId` |
| `/api/workspace` | `sessionId` (`GET`) |
| `/api/workspace/:uuid` | `sessionId` (optional) |
| `/api/workspaces` | none |
| `/api/events` | `sessionId`, `after`, `limit` |
| `/api/history` | `sessionId` |

## Request Examples

### Health

```bash
curl -s http://localhost:3000/health
```

Example response:

```json
{
  "ok": true,
  "state": "ready"
}
```

### Fetch Config

```bash
curl -s "http://localhost:3000/api/config?sessionId=session-123"
```

Example response shape:

```json
{
  "sessionId": "session-123",
  "config": {
    "currentProvider": "anthropic",
    "currentModel": "claude-sonnet-4-20250514",
    "providers": {},
    "system": {
      "paths": {
        "settingsDir": "/Users/you/.maximus"
      }
    }
  }
}
```

### Send Message

```bash
curl -s -X POST http://localhost:3000/api/message \
  -H "Content-Type: application/json" \
  -H "X-Workspace-UUID: <workspace-uuid>" \
  -d '{
    "sessionId": "session-123",
    "content": "Summarize today'\''s priorities."
  }'
```

Example response shape:

```json
{
  "sessionId": "session-123",
  "assistantText": "Here is a summary...",
  "events": [
    { "type": "streamStart" },
    { "type": "streamChunk", "content": "Here is " },
    { "type": "streamChunk", "content": "a summary..." },
    { "type": "streamEnd" }
  ]
}
```

### Poll Incremental Events

```bash
curl -s "http://localhost:3000/api/events?sessionId=session-123&after=0&limit=100" \
  -H "X-Workspace-UUID: <workspace-uuid>"
```

Example response:

```json
{
  "sessionId": "session-123",
  "events": [
    {
      "id": 42,
      "timestamp": "2026-02-12T18:04:30.000Z",
      "type": "sessionPatch",
      "op": "addMessage",
      "message": {
        "role": "user",
        "content": "hello"
      }
    }
  ],
  "cursor": 42
}
```

### Get Workspace-Scoped History

```bash
curl -s "http://localhost:3000/api/history?sessionId=session-123" \
  -H "X-Workspace-UUID: <workspace-uuid>"
```

Example response:

```json
{
  "sessionId": "session-123",
  "history": [
    { "role": "user", "content": "hello", "meta": null }
  ]
}
```

### Set Provider

```bash
curl -s -X POST http://localhost:3000/api/provider \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "session-123",
    "provider": "openai-codex"
  }'
```

### Set Model

```bash
curl -s -X POST http://localhost:3000/api/model \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "session-123",
    "provider": "openai-codex",
    "model": "gpt-5.1-codex-mini"
  }'
```

### Use RPC for Extended Commands

```bash
curl -s -X POST http://localhost:3000/api/rpc \
  -H "Content-Type: application/json" \
  -H "X-Workspace-UUID: <workspace-uuid>" \
  -d '{
    "sessionId": "session-123",
    "type": "getDocs"
  }'
```

Other useful `type` values include:

- `getConfig`
- `getCatalog`
- `getSession`
- `getProviders`
- `getModels`
- `getSettings`
- `getWorkspace`
- `setWorkspace`
- `activateWorkspace`
- `getWorkspaces`
- `createCronJob` (workspace-scoped)
- `listCronJobs` (workspace-scoped)
- `disableCronJob` (workspace-scoped)
- `startOAuthFlow`
- `completeOAuthFlow`
- `setApiKey`
- `setBraveApiKey`
- `requestPurgeMemory`
- `purgeMemory`
- `authResponse`

### Get Workspace

```bash
curl -s "http://localhost:3000/api/workspace?sessionId=session-123"
```

Example response:

```json
{
  "sessionId": "session-123",
  "workspace": {
    "path": "/Users/you",
    "scope": "default",
    "globalPath": "/Users/you",
    "sessionPath": null
  }
}
```

### Set Workspace

```bash
curl -s -X PUT http://localhost:3000/api/workspace \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "session-123",
    "path": "/Users/you/Github/project-maximus",
    "scope": "session"
  }'
```

### Activate Workspace (Phase 1)

Request body:

- `path` (required): absolute folder path to activate
- `sessionId` (optional): if omitted, gateway resolves/creates one

Notes:

- First activation registers the workspace in global memory.
- First activation also creates workspace-local storage at `<path>/.maximus/` (`memory.db`, `settings.json`).
- Workspace-local memory is bootstrapped with self-awareness and external skills.
- Re-activating the same `path` returns the same `workspace.uuid`.
- `workspace.uuid` is a canonical UUID string and is validated by the gateway.

```bash
curl -s -X POST http://localhost:3000/api/workspace/activate \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "session-123",
    "path": "/Users/you/Github/project-maximus"
  }'
```

Example response:

```json
{
  "sessionId": "session-123",
  "workspace": {
    "uuid": "f74e2ef4-f55e-47f8-a43f-8adcc7e02c11",
    "folderPath": "/Users/you/Github/project-maximus",
    "createdAt": 1760000000000,
    "lastAccessedAt": 1760000000000
  }
}
```

### List Registered Workspaces (Phase 1)

Returns all registered workspace entries from global registry, ordered by most recently accessed.

```bash
curl -s http://localhost:3000/api/workspaces
```

Example response:

```json
{
  "workspaces": [
    {
      "uuid": "f74e2ef4-f55e-47f8-a43f-8adcc7e02c11",
      "folderPath": "/Users/you/Github/project-maximus",
      "createdAt": 1760000000000,
      "lastAccessedAt": 1760000000000
    }
  ]
}
```

### Delete Workspace (Phase 5)

Removes workspace-local `.maximus` state and deletes registry entry.

Rules:

- Header `X-Workspace-UUID` is required and identifies the acting workspace context.
- Cannot delete currently active workspace (returns `500`).
- Cannot delete workspace with active sessions (returns `500`).
- Operation is irreversible.

```bash
curl -s -X DELETE "http://localhost:3000/api/workspace/<workspace-uuid>?sessionId=session-123" \
  -H "X-Workspace-UUID: <other-active-workspace-uuid>"
```

Example success response:

```json
{
  "sessionId": "session-123",
  "deleted": true,
  "workspace": {
    "uuid": "f74e2ef4-f55e-47f8-a43f-8adcc7e02c11",
    "folderPath": "/Users/you/Github/project-maximus"
  },
  "deletedFiles": {
    "memoryDb": true,
    "memoryDbWal": false,
    "memoryDbShm": false,
    "settings": true,
    "stateDir": true
  }
}
```

## Typical Chat Flow

1. `GET /api/config` to initialize session and config.
2. `GET /api/catalog` for providers/models.
3. `POST /api/workspace/activate` to get `workspace.uuid`.
4. `GET /api/session` to load prior history.
5. `POST /api/message` with `X-Workspace-UUID: <workspace.uuid>`.
6. `GET /api/events` loop with the same `X-Workspace-UUID` and returned `cursor`.

## Event Types You Should Handle

- `sessionPatch`
- `streamStart`
- `streamChunk`
- `streamEnd`
- `notification`
- `error`
- `config`
- `catalog`
- `providerSet`
- `modelSet`

## Error Behavior

- `400` for invalid request payload (example: missing `content` in `/api/message`).
- `404` for unknown route.
- `500` for server/runtime failures.

Standard error shape:

```json
{
  "error": "Message describing the failure"
}
```

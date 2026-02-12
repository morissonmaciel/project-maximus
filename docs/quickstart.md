# Quickstart

This guide is for the **pre-configured** case: provider and model are already set in `~/.maximus/settings.json`.

## 1) Start the Server

```bash
cd /Users/morissonmaciel/Github/project-maximus
npm install
npm start
```

Default base URL: `http://localhost:3000`

Optional custom port:

```bash
GATEWAY_PORT=4000 npm start
```

## 2) Set Base Variables

```bash
BASE_URL="http://localhost:3000"
SESSION_ID="demo-session-001"
```

## 3) Start Chat Session Immediately

Send first user message:

```bash
curl -s -X POST "$BASE_URL/api/message" \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "'"$SESSION_ID"'",
    "content": "Hello. Please introduce yourself briefly."
  }'
```

## 4) Poll Streaming/Session Events

```bash
curl -s "$BASE_URL/api/events?sessionId=$SESSION_ID&after=0&limit=100"
```

Use returned `cursor` as the next `after` value.

## 5) Continue Chat

Send another message:

```bash
curl -s -X POST "$BASE_URL/api/message" \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId": "'"$SESSION_ID"'",
    "content": "Now summarize this session in 3 bullet points."
  }'
```

## 6) Verify Persisted History

```bash
curl -s "$BASE_URL/api/session?sessionId=$SESSION_ID"
```

For full endpoint coverage, see `/Users/morissonmaciel/Github/project-maximus/docs/rest-api.md`.

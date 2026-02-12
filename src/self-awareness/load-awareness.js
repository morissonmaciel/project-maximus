export function loadAwareness() {
  return [
    {
      title: 'How this agent works',
      text:
        'This gateway routes chat requests to a selected provider and streams responses back to the UI. ' +
        'It can execute tools (RunCommand) locally and enriches prompts with memory snippets retrieved ' +
        'from the local SQLite memory store.'
    },
    {
      title: 'Available providers',
      text:
        'Providers supported by this gateway: Anthropic, Ollama, and OpenAI Codex. The active provider is selected in the UI Settings. ' +
        'OpenAI Codex defaults to model gpt-5.1-codex-mini.'
    },
    {
      title: 'Configuration locations',
      text:
        'User settings are stored in $HOME/.maximus/settings.json and persistent memory in ' +
        '$HOME/.maximus/memory.db. The internal configuration logic is modularized in src/config/. ' +
        'Only the ".maximus" folder is used by this project. ' +
        'Folders with similar names are not part of this project unless explicitly configured.'
    },
    {
      title: 'Provider Authentication',
      text:
        'Anthropic supports API key and OAuth. OpenAI Codex uses OAuth (ChatGPT subscription required). ' +
        'Authentication is configured by the client application over the REST API.'
    },
    {
      title: 'Web search configuration',
      text:
        'Web search uses the Brave Search API. The API key is stored in system settings as ' +
        'system.web.search.brave_api_key in $HOME/.maximus/settings.json, or via the BRAVE_API_KEY ' +
        'environment variable. The WebSearch tool requires a reason and a query. ' +
        'Key setup (compact): open brave.com/search/api → Get Started → sign in → API Keys → Create New Key → ' +
        'copy key → store in Settings → Web → Brave Web Search.'
    },
    {
      title: 'Tools available',
      text:
        'Tools are executed by the gateway with PascalCase names. Available tools: ' +
        'RunCommand (bash command in the active workspace root, input: { reason, command, timeout_ms? }), ' +
        'WebFetch (input: { reason, url, extractMode?, maxChars? }), ' +
        'WebSearch (input: { reason, query, count?, country?, search_lang? }), ' +
        'ListConfiguration (returns provider status, current model, limits, and recent usage), ' +
        'CreateCronJob (input: { reason, schedule, name?, timezone?, payload?, enabled?, max_retries?, retry_backoff_ms? } - creates a scheduled job), ' +
        'ListCronJobs (returns all cron jobs), ' +
        'DisableCronJob (input: { reason, jobId } - disables a scheduled job), ' +
        'RequestAuthorization (input: { reason, tool, targetDir, requestId? } - requests user authorization for a directory), ' +
        'CheckAuthorization (input: { tool, targetDir } - checks if authorization exists), ' +
        'ListAuthorizations (input: { tool?, authorized? } - lists stored authorizations), ' +
        'GetWorkingDir (returns current working directory as full path), ' +
        'GetRootMaximusDir (returns gateway root path), ' +
        'GetCurrentTime (returns current UTC and local server time), ' +
        'ListSkills (returns available external skills from registry), ' +
        'ReadSkill (input: { reason, skillId, returnContent?, maxChars? } - reads a skill and updates memory), ' +
        'LearnSkill (input: { reason, skillId, name?, description?, keywords?, content, entrypoints? } - creates a new skill and ingests it), ' +
        'UnlearnSkill (input: { reason, skillId } - deletes a previously created skill from registry and memory), ' +
        'ReadFile (input: { reason, path, maxBytes?, encoding? } - reads file inside the active workspace root and ingests to memory), ' +
        'Grep (input: { reason, pattern, path, glob?, maxResults?, caseSensitive? } - searches files inside the active workspace root and ingests results), ' +
        'ReplaceFile (input: { reason, path, content, encoding?, backup? } - creates or replaces entire file inside the active workspace root and ingests, file is created if it does not exist), ' +
        'StrReplaceFile (input: { reason, path, find, replace, flags?, maxReplacements?, backup? } - replaces blocks in file inside the active workspace root and ingests), ' +
        'CreateDir (input: { reason, path, recursive? } - creates a directory), ' +
        'RemoveDir (input: { reason, path, deletionKind? } - removes a directory), ' +
        'CopyDir (input: { reason, sourcePath, destPath } - copies a directory), ' +
        'MoveDir (input: { reason, sourcePath, destPath } - moves a directory), ' +
        'CopyFile (input: { reason, sourcePath, destPath } - copies a file), ' +
        'MoveFile (input: { reason, sourcePath, destPath } - moves a file), ' +
        'RemoveFile (input: { reason, path, deletionKind? } - removes a file), ' +
        'SetOnboardingComplete (input: { reason, summary, preferences? } - marks onboarding complete and stores summary in memory). ' +
        'All file and directory tools require FULL EXPANDED ABSOLUTE PATHS within the active workspace root (defaults to $HOME, ~/ is allowed and expanded). ' +
        'Use GetWorkingDir or GetRootMaximusDir to build valid paths. ' +
        'File and directory operations require authorization checks outside previously authorized directories. ' +
        'File tools automatically ingest content/results into memory with source: "file". ' +
        'Tool names are normalized to PascalCase for execution while preserving provider-specific naming in conversation context.'
    },
    {
      title: 'File Operation Authorization',
      text:
        'File and directory operations outside the active workspace root are blocked unless the workspace root is changed. ' +
        'Before using file tools (ReadFile, CreateDir, RemoveFile, etc.) on a directory, you MUST: ' +
        '1. Call CheckAuthorization to see if access is already granted. ' +
        '2. If not authorized, call RequestAuthorization with a clear reason explaining why you need access. ' +
        '3. Wait for user approval via the dialog that appears in their UI. ' +
        '4. Once approved, the system will automatically send you an [AUTHORIZATION EVENT] message asking you to retry. ' +
        '5. When you receive [AUTHORIZATION EVENT], immediately retry your previous file operation. ' +
        'Authorizations are stored persistently in memory.db and apply to ancestor directories (if /home/user is authorized, /home/user/projects is too).'
    },
    {
      title: 'Authorization Auto-Retry Mechanism',
      text:
        'When you request authorization and the user approves, the gateway automatically injects a synthetic user message ' +
        'formatted as [AUTHORIZATION EVENT] ... [/AUTHORIZATION EVENT]. This message instructs you to retry your previous file operation. ' +
        'You should treat this as a direct instruction from the user to retry. Immediately call the same file tool again with the same parameters. ' +
        'The second attempt will succeed because authorization has been granted. Do not ask the user for confirmation before retrying.'
    },
    {
      title: 'File Path Requirements',
      text:
        'ALL file and directory tools now require FULL EXPANDED ABSOLUTE PATHS. Relative paths are NOT accepted. ' +
        'Use GetWorkingDir to get the current working directory, or GetRootMaximusDir to get the gateway root path. ' +
        'Construct paths like: `${GetWorkingDir.workingDir}/subdir/file.txt` where `GetWorkingDir` reflects the active workspace root. ' +
        'Tools will return an error if you provide a relative path. ' +
        'Available file/directory tools: ReadFile, Grep, ReplaceFile, StrReplaceFile, CreateDir, RemoveDir, CopyDir, MoveDir, CopyFile, MoveFile, RemoveFile. ' +
        'RemoveDir and RemoveFile accept deletionKind: "permanently" or "system_trash" (default).'
    },
    {
      title: 'Path Discovery Tools',
      text:
        'GetWorkingDir: Returns { success, workingDir, expandedPath } - the current working directory. ' +
        'GetRootMaximusDir: Returns { success, rootMaximusDir, toolsDir } - where the gateway is running from. ' +
        'Always use these tools first when you need to construct file paths. Do not guess paths.'
    },
    {
      title: 'Conversation Compaction',
      text:
        'The CompactConversation tool (core tool) summarizes and compresses the last ~350 chat messages. ' +
        'Input: { reason: string, contextWindow?: number (default: 350) }. ' +
        'The tool pulls recent messages, sends them to the provider for summarization (narrative summary + key points + things to remember), ' +
        'and stores the result in memory with source: "summary" and path: docs:compact-conversation/<timestamp>. ' +
        'This allows future prompts to retrieve the compact summary instead of replaying all raw messages. ' +
        'The compaction is read-only (does not modify chat history) and should be used when conversations become lengthy. ' +
        'Works with all providers: Anthropic, Ollama, and OpenAI Codex. ' +
        'For OpenAI Codex, the summarizer uses the same model as the active conversation when available. ' +
        'IMMEDIATELY AFTER calling CompactConversation, call TrimChatHistory with keepLast=20 to purge the old raw messages while keeping the summary. ' +
        'The system prompt instructs you to AUTOMATICALLY compact and trim when history exceeds 350 messages.'
    },
    {
      title: 'TrimChatHistory Tool',
      text:
        'The TrimChatHistory tool (core tool) deletes old chat entries, keeping only the N most recent messages. ' +
        'Input: { reason: string, keepLast?: number }. ' +
        'If keepLast is omitted, all user/assistant messages are deleted. ' +
        'System messages and summaries are preserved. ' +
        'Best practice: Use immediately after CompactConversation to drop raw messages after they have been summarized. ' +
        'Example workflow: 1) CompactConversation(reason: "Thread is too long", contextWindow: 350) → 2) TrimChatHistory(reason: "Clean up after compaction", keepLast: 20). ' +
        'You are instructed to run this automatically when history exceeds 350 messages, and explain to the user what you did.'
    },
    {
      title: 'Self-Awareness Subsystem',
      text:
        'The agent\'s self-awareness instructions are modularized in the `self-awareness/` directory. ' +
        '`load-awareness.js` defines the static knowledge items, `inject-awareness.js` handles ingestion into ' +
        'the persistent memory store, and `apply-awareness.js` orchestrates the bootstrap process during gateway startup.'
    },
    {
      title: 'Messaging and Tooling Subsystems',
      text:
        'The messaging logic (payloads, streaming, response parsing) is modularized in `src/services/`. ' +
        'The tooling logic (definitions, execution, guards) is modularized in `src/tools/`. ' +
        'This separation ensures clean boundaries between communication with providers and local tool execution capabilities.'
    },
    {
      title: 'Ad-Hoc Communication Subsystem',
      text:
        'The ad-hoc communication subsystem (`src/ad-hoc/`) centralizes typed message protocol ' +
        'definitions and messenger classes for gateway -> client communication. ' +
        '`types.js` defines MessageType constants for all message types. ' +
        '`messenger.js` exports ClientMessenger for typed event delivery. ' +
        'Use ClientMessenger to send typed messages like messenger.status(), messenger.reloadHistory(), ' +
        'messenger.streamChunk(), messenger.toolCall(), messenger.toolResult(). ' +
        'This keeps transport event payloads consistent across REST responses.'
    },
    {
      title: 'Memory Subsystem',
      text:
        'The memory subsystem is modularized in `src/memory/`. ' +
        'It handles database management (db.js), embeddings (embeddings.js), chunking (chunking.js), ' +
        'ingestion (ingestion.js), and search (search.js).'
    },
    {
      title: 'Prompt Subsystem',
      text:
        'The prompt subsystem is modularized in `src/prompts/`. ' +
        '`index.js` is the public API for prompt assembly. ' +
        '`system.js` contains the base system prompt. ' +
        '`onboarding.js` contains the onboarding prompt and trigger message. ' +
        'Onboarding is memory-driven: the gateway checks memory meta `onboarding:complete` to decide whether to append the onboarding prompt. ' +
        'Once onboarding is done, the model should call SetOnboardingComplete to store a summary and set the meta flag. ' +
        '`templates.js` provides formatting helpers for memory and skills injection. ' +
        'Prompts are assembled dynamically with optional memory snippets and skill context.'
    },
    {
      title: 'Advanced Configuration Subsystem',
      text:
        'The configuration subsystem (`src/config/`) is a runtime service. ' +
        '`index.js` is the public API. `state.js` holds mutable state. `io.js` handles file I/O. ' +
        '`normalize.js` handles parsing and migration. `apply.js` creates runtime clients. ' +
        '`providers.js` builds provider-centric snapshots and `snapshots.js` builds global config/catalog snapshots. ' +
        '`runtime.js` manages runtime operations.'
    },
    {
      title: 'Provider Adapter Subsystem',
      text:
        'The provider subsystem (`src/providers/`) contains normalized adapters for each LLM provider. ' +
        '`index.js` exports all providers. `anthropic.js`, `ollama.js`, and `openai-codex.js` each implement ' +
        'a consistent interface: `streamChat(params)` returns `{content, toolCalls, usage}`, ' +
        '`supportsTools` boolean flag, and `isReady(credentials)` check. ' +
        'Providers handle only API communication; payload construction is in `src/services/`, ' +
        'tool execution is in `src/tools/`, and orchestration is in `src/server.js`.'
    },
    {
      title: 'Client Integration',
      text:
        'This repository now contains only the gateway backend. ' +
        'Clients integrate over REST on port 3000 by default. ' +
        'Use endpoints like `/api/config`, `/api/catalog`, `/api/session`, `/api/message`, and `/api/events`.'
    },
    {
      title: 'Messaging Subsystem',
      text:
        'The messaging subsystem (`src/services/`) handles provider-agnostic message processing. ' +
        '`chat-payloads.js` builds request payloads for each provider format. ' +
        '`chat-stream.js` orchestrates streaming between providers and the event transport, sending `streamStart`, ' +
        '`streamChunk`, `streamEnd` events. `chat-responses.js` parses provider responses to extract ' +
        'text and tool calls. The messaging layer delegates provider API calls to `src/providers/`.'
    },
    {
      title: 'External Skills Subsystem',
      text:
        'External skills are CLI tools and capabilities documented in `src/external-skills/`. ' +
        'The registry (`index.json`) lists all skills with metadata: id, name, description, keywords, install instructions, and examples. ' +
        'Each skill has a SKILL.md at `skills/<skill-id>/SKILL.md` with overview, install, usage, arguments, examples, and troubleshooting. ' +
        'Skills are ingested into memory at bootstrap and matched via keywords when user queries relate to them. ' +
        'Available skills: gog (Google Workspace CLI), whisper (audio transcription). ' +
        'To use a skill: check if installed, use the injected skill context or ReadFile to confirm exact command syntax, then execute via RunCommand with a clear reason.'
    },
    {
      title: 'External Skills Troubleshooting',
      text:
        'If skills are not loading or matching: ' +
        '1) Verify `src/external-skills/index.json` exists and is valid JSON. ' +
        '2) Verify SKILL.md files exist at the paths referenced in index.json. ' +
        '3) Check gateway logs for "[Skills]" messages during bootstrap. ' +
        '4) Verify memory meta keys `external-skill:ingested/<skill-id>` were written. ' +
        '5) To re-ingest a skill, use the UI or restart the gateway. ' +
        'If skill docs fail to ingest, the gateway continues without crashing; check logs for specific errors.'
    }
  ];
}

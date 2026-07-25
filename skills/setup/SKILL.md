---
name: setup
description: This skill should be used when the user asks to "set up the permission hook", "configure ai-permission-hook", "install permission hook", "migrate from cf-approve", or needs initial configuration of the LLM-evaluated permission system.
argument-hint: (no arguments needed)
allowed-tools: Read, Write, Edit, Bash, Glob, Grep, AskUserQuestion
---

# Permission Hook Setup

Interactive setup for the ai-permission-hook plugin. Walk the user through configuring LLM-evaluated auto-approval for Claude Code's PermissionRequest system.

## Setup Flow

Run through these steps in order, asking the user for input at each decision point.

### Step 1: Check for Existing cf-approve Installation

Check if `~/.claude-code-fast-permission-hook/config.json` exists. If it does, offer to migrate:

- Read the existing config to extract API key, model, provider, base URL, and system prompt customizations
- Ask the user: "I found an existing cf-approve installation. Migrate its config, cache, and logs to the new plugin?"
- If yes, copy:
  - `config.json` → `~/.claude/permission-hook/config.json` (adapt field names if needed)
  - `approval_cache.json` → `~/.claude/permission-hook/cache/approval_cache.json`
  - `approval.jsonl` → `~/.claude/permission-hook/logs/decisions.jsonl`
- Extract any machine-specific rules from the old `systemPrompt` field and offer to save them to `~/.claude/permission-hook/local.md`
- After successful migration, suggest: `npm uninstall -g @abdo-el-mobayad/claude-code-fast-permission-hook`

If no existing installation is found, proceed to Step 2.

### Step 2: Check Node.js Installation

Check if `node` is available on the system by running `command -v node`.

- If node is found, record its absolute path (e.g. `/usr/bin/node`) for use in Step 8.
- If node is NOT found:
  - Inform the user: "Node.js is required to run the permission handler but was not found on this system."
  - Ask the user how they'd like to install it:
    1. **nvm** (recommended, no sudo) — run: `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && source ~/.bashrc && nvm install 22`
    2. **System package manager** (requires sudo) — run: `curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs`
    3. **Skip** — the user will install node themselves and re-run setup later
  - If the user chooses option 1 or 2, run the install, then verify with `node --version`.
  - If the install fails (e.g. no sudo access), suggest the alternative method.
  - If the user chooses Skip, abort setup with a message: "Run `/ai-permission-hook:setup` again after installing Node.js."
  - After successful install, record the absolute path of the `node` binary.

### Step 3: Configure LLM Provider

Ask the user which provider to use:

1. **OpenRouter** (default) — base URL: `https://openrouter.ai/api/v1`, default model: `gpt-4o-mini`
2. **OpenAI** — no base URL override needed, default model: `gpt-4o-mini`
3. **Anthropic** — base URL: `https://api.anthropic.com/v1`, default model: `claude-3-5-sonnet-20241022`

### Step 4: Configure API Key

Ask the user for their API key. Warn that the key is stored in plain text at `~/.claude/permission-hook/config.json`.

### Step 5: Configure Model

Show the default model for the chosen provider. Ask if the user wants to change it. For cost efficiency, recommend lightweight models (gpt-4o-mini, claude-haiku) since permission decisions are simple classification tasks.

### Step 6: Write Config

Create `~/.claude/permission-hook/config.json` with the collected values:

```json
{
  "llm": {
    "provider": "<provider>",
    "apiKey": "<key>",
    "model": "<model>",
    "baseUrl": "<url>"
  },
  "cache": {
    "enabled": true,
    "ttlHours": 168
  },
  "logging": {
    "enabled": true,
    "level": "info"
  },
  "customAllowPatterns": [],
  "customDenyPatterns": []
}
```

Both pattern lists are regexes tested against the tool name and against the serialized tool
input, so they can target a whole tool (`"^mcp__.*__create_"`) or one specific command.
Deny is evaluated first and always wins over allow.

Match the whole input rather than a command prefix — the same operation appears in several
shapes (`git push …`, `cd <dir> && git push …`, `git -C <dir> push …`). To allow non-force
pushes in any shape while still sending force pushes to the LLM:

```json
"customAllowPatterns": [
  "^(?=.*\\bgit\\b)(?=.*\\bpush\\b)(?!.*(--force\\b|--force-with-lease\\b|\\s-f\\b|\\s\\+[^ ]*:))"
]
```

A prefix-anchored pattern like `"git push(?!.*--force)"` looks equivalent but is wrong twice
over: it misses `git -C <dir> push`, and it lets `git push origin +main:main` through, which
is a force push written as a refspec.

Also create the `cache/` and `logs/` subdirectories.

### Step 7: Test API Connectivity

Run a minimal LLM call to verify the API key works. Use the permission-handler script or make a direct curl call to the configured endpoint with a simple test prompt. Report success or failure clearly.

### Step 8: Create Wrapper Script

Resolve the plugin's absolute path using `${CLAUDE_PLUGIN_ROOT}` (available at skill runtime) and write `~/.claude/permission-hook/run.sh`.

Use the absolute node path discovered in Step 2 (e.g. `/usr/bin/node`) instead of bare `node`, since hooks run in a minimal shell environment where PATH may not include the node binary:

```bash
#!/bin/bash
exec <absolute-node-path> "<resolved-plugin-path>/scripts/permission-handler.js"
```

Make the script executable with `chmod +x`.

### Step 9: Register Hook in settings.json

Read `~/.claude/settings.json`. Check if a PermissionRequest hook already exists.

- If an existing hook points to `cf-approve` or the old `permission-hook.sh`, update it to point to the new wrapper.
- If no PermissionRequest hook exists, add one.

The hook entry should be:

```json
{
  "matcher": "*",
  "hooks": [{
    "type": "command",
    "command": "bash ~/.claude/permission-hook/run.sh"
  }]
}
```

Preserve all other settings in the file.

### Step 10: Create Local Override Template

If `~/.claude/permission-hook/local.md` does not exist, create a template:

```markdown
# Machine-Specific Permission Rules

Add environment-specific rules below. These are appended to the default security
prompt when the LLM evaluates ambiguous commands (Tier 3).

## Environment Context

<!-- Example: Uncomment and edit for your machine -->
<!-- - This is a Proxmox LXC container where /root/ is the primary home directory -->
<!-- - Development projects live under /root/ -->

## Additional Allow Rules

<!-- Example: -->
<!-- - docker exec commands on my-container are safe (our own managed service) -->
<!-- - Database operations (SQLite) on application databases are normal admin operations -->

## Additional Deny Rules

<!-- Add any extra deny rules specific to this machine -->
```

### Step 11: Summary

Report what was configured:
- Provider, model, base URL
- Config location
- Hook registered in settings.json
- Whether migration was performed
- Remind user to restart Claude Code for the hook to take effect

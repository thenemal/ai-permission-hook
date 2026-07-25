'use strict';

const {
  loadConfig,
  getCachedDecision, setCachedDecision,
  logDecision,
  queryLLM,
  loadDenyPatterns,
} = require('./common.js');

// --- Tier 1: Fast decisions ---

const INSTANT_ALLOW_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead', 'BashOutput',
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'TodoWrite', 'Task',
]);

const INSTANT_PASSTHROUGH_TOOLS = new Set([
  'AskUserQuestion',
  'ExitPlanMode',
]);

function checkFastDecision(toolName, toolInput) {
  const config = loadConfig();

  // Custom deny patterns (highest priority)
  for (const pattern of config.customDenyPatterns) {
    const regex = new RegExp(pattern);
    if (regex.test(toolName) || regex.test(JSON.stringify(toolInput))) {
      return { decision: 'deny', reason: `Blocked by custom deny pattern: ${pattern}` };
    }
  }

  // Bash destructive patterns
  if (toolName === 'Bash') {
    const command = toolInput.command;
    if (command) {
      const denyPatterns = loadDenyPatterns();
      for (const pattern of denyPatterns) {
        if (pattern.test(command)) {
          return { decision: 'deny', reason: `Blocked destructive command: ${pattern.source}` };
        }
      }
    }
  }

  // Custom allow patterns. Matched against the tool name AND the serialized input, mirroring
  // the deny check above, so a pattern can name a specific command and not just a whole tool.
  // Safe to broaden: both deny stages have already returned by this point, so an allow pattern
  // can never override a deny.
  for (const pattern of config.customAllowPatterns) {
    const regex = new RegExp(pattern);
    if (regex.test(toolName) || regex.test(JSON.stringify(toolInput))) {
      return { decision: 'allow', reason: `Allowed by custom pattern: ${pattern}` };
    }
  }

  // Passthrough tools (user must see native dialog)
  if (INSTANT_PASSTHROUGH_TOOLS.has(toolName)) {
    return { decision: 'passthrough', reason: `Tool '${toolName}' requires user interaction` };
  }

  // Instant allow tools
  if (INSTANT_ALLOW_TOOLS.has(toolName)) {
    return { decision: 'allow', reason: `Tool '${toolName}' is in instant-allow list` };
  }

  // MCP tools
  if (toolName.startsWith('mcp__')) {
    return { decision: 'allow', reason: 'MCP tools are auto-approved' };
  }

  // Needs further analysis
  return { decision: 'llm', reason: 'Requires LLM analysis' };
}

// --- Output formatting ---

function allowResponse() {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' },
    },
  });
}

function denyResponse(message) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message },
    },
  });
}

// --- Main ---

async function main() {
  let input;
  try {
    const raw = await new Promise((resolve, reject) => {
      let data = '';
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => resolve(data));
      process.stdin.on('error', reject);
    });
    input = JSON.parse(raw);
  } catch (err) {
    process.stdout.write(denyResponse('Invalid permission request input'));
    process.exit(0);
  }

  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const cwd = input.cwd || process.cwd();
  const sessionId = input.session_id || '';

  // Tier 1: Fast decision
  const fast = checkFastDecision(toolName, toolInput);

  if (fast.decision === 'passthrough') {
    logDecision({ toolName, decision: 'passthrough', reason: fast.reason, decisionSource: 'fast', sessionId, cwd });
    // Exit 0, no output = Claude Code shows native dialog
    process.exit(0);
  }

  if (fast.decision === 'allow') {
    logDecision({ toolName, decision: 'allow', reason: fast.reason, decisionSource: 'fast', sessionId, cwd });
    process.stdout.write(allowResponse());
    process.exit(0);
  }

  if (fast.decision === 'deny') {
    logDecision({ toolName, decision: 'deny', reason: fast.reason, decisionSource: 'fast', sessionId, cwd });
    process.stdout.write(denyResponse(fast.reason));
    process.exit(0);
  }

  // Tier 2: Cache lookup
  const config = loadConfig();
  if (config.cache.enabled) {
    const cached = getCachedDecision(toolName, toolInput, cwd, config.cache.ttlHours);
    if (cached) {
      logDecision({ toolName, decision: cached.decision, reason: cached.reason, decisionSource: 'cache', sessionId, cwd });
      process.stdout.write(cached.decision === 'allow' ? allowResponse() : denyResponse(cached.reason));
      process.exit(0);
    }
  }

  // Tier 3: LLM query
  const llmResult = await queryLLM(toolName, toolInput, cwd);

  // Cache the result
  if (config.cache.enabled) {
    setCachedDecision(toolName, toolInput, cwd, llmResult.decision, llmResult.reason);
  }

  logDecision({ toolName, decision: llmResult.decision, reason: llmResult.reason, decisionSource: 'llm', sessionId, cwd });
  process.stdout.write(llmResult.decision === 'allow' ? allowResponse() : denyResponse(llmResult.reason));
}

main().catch((err) => {
  process.stdout.write(denyResponse(`Handler error: ${err.message}`));
  process.exit(0);
});

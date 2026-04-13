'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const os = require('os');

// --- Paths ---

const DATA_DIR = path.join(os.homedir(), '.claude', 'permission-hook');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const CACHE_PATH = path.join(CACHE_DIR, 'approval_cache.json');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'decisions.jsonl');
const LOCAL_PROMPT_PATH = path.join(DATA_DIR, 'local.md');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PROMPT_PATH = path.join(PLUGIN_ROOT, 'config', 'default-system-prompt.md');
const DEFAULT_DENY_PATTERNS_PATH = path.join(PLUGIN_ROOT, 'config', 'default-deny-patterns.json');

// --- Directory helpers ---

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

// --- Config ---

const DEFAULT_CONFIG = {
  llm: {
    provider: 'openrouter',
    apiKey: '',
    model: 'gpt-4o-mini',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  cache: {
    enabled: true,
    ttlHours: 168,
  },
  logging: {
    enabled: true,
    level: 'info',
  },
  customAllowPatterns: [],
  customDenyPatterns: [],
};

let cachedConfig = null;

function loadConfig() {
  if (cachedConfig) return cachedConfig;
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    cachedConfig = { ...DEFAULT_CONFIG, ...parsed, llm: { ...DEFAULT_CONFIG.llm, ...parsed.llm }, cache: { ...DEFAULT_CONFIG.cache, ...parsed.cache }, logging: { ...DEFAULT_CONFIG.logging, ...parsed.logging } };
    return cachedConfig;
  } catch {
    return DEFAULT_CONFIG;
  }
}

function saveConfig(config) {
  ensureDir(DATA_DIR);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
  cachedConfig = null;
}

// --- System prompt ---

function loadSystemPrompt() {
  let prompt = '';
  try {
    prompt = fs.readFileSync(DEFAULT_PROMPT_PATH, 'utf8');
  } catch {
    prompt = 'You are a security-focused AI that evaluates tool requests. Respond with JSON: {"decision":"allow"|"deny","reason":"..."}';
  }
  try {
    const local = fs.readFileSync(LOCAL_PROMPT_PATH, 'utf8');
    if (local.trim()) {
      prompt += '\n\n## Machine-Specific Rules\n\n' + local;
    }
  } catch {
    // No local overrides
  }
  return prompt;
}

// --- Cache ---

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function cacheKey(toolName, toolInput, cwd) {
  return sha256(JSON.stringify({ toolName, toolInput, cwd }));
}

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveCache(cache) {
  ensureDir(CACHE_DIR);
  const tmpPath = CACHE_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(cache));
  fs.renameSync(tmpPath, CACHE_PATH);
}

function getCachedDecision(toolName, toolInput, cwd, ttlHours) {
  const cache = loadCache();
  const key = cacheKey(toolName, toolInput, cwd);
  const entry = cache[key];
  if (!entry) return null;

  const ageMs = Date.now() - entry.timestamp;
  const ttlMs = ttlHours * 60 * 60 * 1000;
  if (ageMs > ttlMs) {
    delete cache[key];
    saveCache(cache);
    return null;
  }
  return { decision: entry.decision, reason: entry.reason };
}

function setCachedDecision(toolName, toolInput, cwd, decision, reason) {
  const cache = loadCache();
  const key = cacheKey(toolName, toolInput, cwd);
  cache[key] = { key, decision, reason, timestamp: Date.now(), toolName, cwd };
  saveCache(cache);
}

function clearCache() {
  const cache = loadCache();
  const count = Object.keys(cache).length;
  ensureDir(CACHE_DIR);
  fs.writeFileSync(CACHE_PATH, '{}');
  return count;
}

function cacheStats() {
  const cache = loadCache();
  const entries = Object.values(cache);
  if (entries.length === 0) return { count: 0, oldestHoursAgo: 0 };
  const oldest = Math.min(...entries.map(e => e.timestamp));
  const oldestHoursAgo = Math.round((Date.now() - oldest) / (1000 * 60 * 60));
  return { count: entries.length, oldestHoursAgo };
}

// --- Logging ---

function logDecision(entry) {
  const config = loadConfig();
  if (!config.logging.enabled) return;
  ensureDir(LOG_DIR);
  const line = JSON.stringify({
    toolName: entry.toolName,
    decision: entry.decision,
    reason: entry.reason,
    decisionSource: entry.decisionSource,
    sessionId: entry.sessionId,
    cwd: entry.cwd,
    timestamp: new Date().toISOString(),
  }) + '\n';
  fs.appendFileSync(LOG_PATH, line);
}

// --- HTTP client ---

function httpPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      timeout: 15000,
    };

    const req = mod.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error(`Invalid JSON response: ${data.slice(0, 100)}`));
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });

    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

// --- LLM client ---

async function queryLLM(toolName, toolInput, cwd) {
  const config = loadConfig();
  const apiKey = config.llm.apiKey || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.LLM_API_KEY;

  if (!apiKey) {
    return { decision: 'deny', reason: 'No LLM API key configured' };
  }

  const baseUrl = config.llm.baseUrl || 'https://openrouter.ai/api/v1';
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const systemPrompt = loadSystemPrompt();

  const userPrompt = `Evaluate this tool request for auto-approval:

Tool: ${toolName}
Working Directory: ${cwd}
Input: ${JSON.stringify(toolInput)}

Should this be automatically approved or denied?`;

  try {
    const response = await httpPost(url, {
      'Authorization': `Bearer ${apiKey}`,
    }, {
      model: config.llm.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0,
      max_tokens: 200,
      response_format: { type: 'json_object' },
    });

    const content = response.choices?.[0]?.message?.content;
    if (!content) {
      return { decision: 'deny', reason: 'Empty LLM response' };
    }

    const parsed = JSON.parse(content);
    const decision = parsed.decision === 'allow' ? 'allow' : 'deny';
    return { decision, reason: parsed.reason || 'No reason provided' };
  } catch (err) {
    return { decision: 'deny', reason: `LLM error: ${err.message}` };
  }
}

// --- Deny patterns ---

function loadDenyPatterns() {
  try {
    const raw = fs.readFileSync(DEFAULT_DENY_PATTERNS_PATH, 'utf8');
    return JSON.parse(raw).map(p => new RegExp(p.source, p.flags || ''));
  } catch {
    return [];
  }
}

// --- Exports ---

module.exports = {
  DATA_DIR, CONFIG_PATH, CACHE_PATH, LOG_PATH, LOCAL_PROMPT_PATH,
  PLUGIN_ROOT, DEFAULT_PROMPT_PATH,
  ensureDir,
  loadConfig, saveConfig,
  loadSystemPrompt,
  getCachedDecision, setCachedDecision, clearCache, cacheStats,
  logDecision,
  httpPost, queryLLM,
  loadDenyPatterns,
};

const fs = require('fs');
const path = require('path');
const os = require('os');
const { writeJsonAtomic, readJsonSafe } = require('./atomic-fs.js');
const modelRegistry = require('./model-registry.js');

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'contextguard', 'skills', 'contextguard', 'data');
const CONFIG_DIR = process.env.CONTEXTGUARD_DATA_DIR || DEFAULT_DATA_DIR;
const LIVE_JSON_PATH = path.join(CONFIG_DIR, 'context_guard_live.json');
const HISTORY_JSON_PATH = path.join(CONFIG_DIR, 'context_guard_history.json');
const ACTIVE_UI_SESSION_PATH = path.join(CONFIG_DIR, 'active_ui_session.json');

if (!fs.existsSync(CONFIG_DIR)) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

let cachedHistory = null;
let cachedHistoryMtimeMs = 0;
let lastHistoryWrite = 0;
const SHARED_REVERSE_BUFFER = Buffer.alloc(131072);

const LEVEL_RANK = {
  'NO_DATA': 0,
  'UNKNOWN': 0,
  'UNKNOWN_LIMIT': 0,
  'ENCRYPTED': 0,
  'NORMAL': 1,
  'NOTICE': 2,
  'CAUTION': 3,
  'WARNING': 4,
  'CRITICAL': 5
};

function getModelContextLimit(modelName, runtimeLimit = null) {
  return modelRegistry.resolveModelLimit(modelName, runtimeLimit).limit;
}

function getThresholdInfo(rawPct, precision = '', opts = {}) {
  const isEncrypted = precision === 'legacy_encrypted_pb' || Boolean(opts.isEncrypted);
  const isUnknownLimit = Boolean(opts.isUnknownLimit || opts.isUnknownModel);

  if (isEncrypted) {
    return {
      level: 'ENCRYPTED',
      badge: '[ ENCRYPTED - Usage Unknown ]',
      colorName: 'Muted Purple',
      hex: '#8B5CF6',
      advice: 'Legacy pre-May 2026 session stored as an encrypted binary archive (.pb). Plaintext telemetry is unavailable.'
    };
  } else if (isUnknownLimit) {
    const label = opts.modelName ? `model "${opts.modelName}"` : 'this session (no model recorded)';
    const hint = opts.modelName
      ? `Run "sync-models" or "set-model-limit ${opts.modelName} <tokens>" to configure.`
      : 'Showing raw tokens only because no model name was recorded in the transcript.';
    return {
      level: 'UNKNOWN_LIMIT',
      badge: '[ UNKNOWN LIMIT ]',
      colorName: 'Muted Purple',
      hex: '#8B5CF6',
      advice: `Context limit for ${label} is unknown. ${hint}`
    };
  } else if (rawPct === null || rawPct === undefined) {
    return {
      level: 'NO_DATA',
      badge: '[ NO DATA ]',
      colorName: 'Slate Gray',
      hex: '#64748B',
      advice: 'No transcript logs found for this session.'
    };
  } else if (rawPct >= 95) {
    return {
      level: 'CRITICAL',
      badge: '[ CRITICAL - Context Limit Reached ]',
      colorName: 'Red',
      hex: '#FF0235',
      advice: 'Strongly recommend starting a new chat session immediately.'
    };
  } else if (rawPct >= 85) {
    return {
      level: 'WARNING',
      badge: '[ WARNING - New Chat Recommended ]',
      colorName: 'Red',
      hex: '#FF1744',
      advice: 'Context usage high. Prepare a continuation handoff soon.'
    };
  } else if (rawPct >= 75) {
    return {
      level: 'CAUTION',
      badge: '[ CAUTION - Plan Reset ]',
      colorName: 'Orange',
      hex: '#FF9100',
      advice: 'Context reaching 75%. Plan your conversation handoff.'
    };
  } else if (rawPct >= 60) {
    return {
      level: 'NOTICE',
      badge: '[ NOTICE ]',
      colorName: 'Yellow',
      hex: '#FFD600',
      advice: 'Moderate context usage.'
    };
  } else {
    return {
      level: 'NORMAL',
      badge: '[ OK ]',
      colorName: 'Forest Neon Green',
      hex: '#239B43',
      advice: 'Optimal context usage.'
    };
  }
}

function resolveTranscriptFile(brainDir, primaryPath) {
  if (primaryPath && fs.existsSync(primaryPath)) {
    try {
      const stats = fs.statSync(primaryPath);
      if (stats.size > 0) return { path: primaryPath, type: 'transcript.jsonl', size: stats.size };
    } catch (e) {}
  }

  if (brainDir && fs.existsSync(brainDir)) {
    const jsonl = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(jsonl)) {
      try {
        const stats = fs.statSync(jsonl);
        if (stats.size > 0) return { path: jsonl, type: 'transcript.jsonl', size: stats.size };
      } catch (e) {}
    }

    const fullJsonl = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (fs.existsSync(fullJsonl)) {
      try {
        const stats = fs.statSync(fullJsonl);
        if (stats.size > 0) return { path: fullJsonl, type: 'transcript_full.jsonl', size: stats.size };
      } catch (e) {}
    }

    const logsOverview = path.join(brainDir, '.system_generated', 'logs', 'overview.txt');
    if (fs.existsSync(logsOverview)) {
      try {
        const stats = fs.statSync(logsOverview);
        if (stats.size > 0) return { path: logsOverview, type: 'overview.txt', size: stats.size };
      } catch (e) {}
    }

    const rootOverview = path.join(brainDir, 'overview.txt');
    if (fs.existsSync(rootOverview)) {
      try {
        const stats = fs.statSync(rootOverview);
        if (stats.size > 0) return { path: rootOverview, type: 'overview.txt', size: stats.size };
      } catch (e) {}
    }

    const conversationId = path.basename(brainDir);
    const conversationsDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');

    const convPb = path.join(conversationsDir, `${conversationId}.pb`);
    if (fs.existsSync(convPb)) {
      try {
        const stats = fs.statSync(convPb);
        if (stats.size > 0) return { path: convPb, type: 'conversation.pb', size: stats.size };
      } catch (e) {}
    }
  }

  return null;
}

function extractRuntimeLimit(data) {
  if (!data || typeof data !== 'object') return null;
  const candidate = data.max_context ?? data.context_limit ?? data.context_window ?? data.maxContext ?? null;
  if (candidate === null || candidate === undefined) return null;
  const num = Number(candidate);
  return modelRegistry.isValidLimit(num) ? num : null;
}

function parsePlannerLine(line) {
  if (!line.includes('"PLANNER_RESPONSE"') || !line.includes('"input_tokens"')) return null;
  try {
    const data = JSON.parse(line);
    if (data.type === 'PLANNER_RESPONSE' && data.input_tokens !== undefined && data.input_tokens !== null) {
      const inputTokens = data.input_tokens || 0;
      const cachedTokens = data.cache_read_tokens || 0;
      const outputTokens = data.output_tokens || 0;
      const totalTokens = inputTokens + cachedTokens + outputTokens;
      return {
        tokens: totalTokens,
        inputTokens,
        cachedTokens,
        outputTokens,
        model: data.model || null,
        runtimeLimit: extractRuntimeLimit(data),
        isEstimated: false,
        isMidTurn: data.status !== 'DONE',
        precision: 'Telemetry (Last Completed Turn)',
        hasData: true,
        isEncrypted: false
      };
    }
  } catch (e) {}
  return null;
}

function scanBufferBackwards(buf, len, state) {
  let lineEnd = len;
  for (let i = len - 1; i >= 0; i--) {
    if (buf[i] === 0x0A || i === 0) {
      const lineStart = (buf[i] === 0x0A && i > 0) ? i + 1 : i;
      if (lineEnd > lineStart) {
        const line = buf.subarray(lineStart, lineEnd).toString('utf8').trim();
        if (line) {
          const parsed = parsePlannerLine(line);
          if (parsed) {
            if (state.sawTrailingActivity) {
              parsed.isMidTurn = true;
            }
            if (parsed.isMidTurn) {
              parsed.precision = 'Telemetry (Last Completed Turn - Tool Loop Active)';
            }
            return parsed;
          }
          try {
            const obj = JSON.parse(line);
            if (obj && obj.type) {
              state.sawTrailingActivity = true;
            }
          } catch (e) {}
        }
      }
      lineEnd = i;
    }
  }
  return null;
}

function readLastPlannerResponse(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stats = fs.fstatSync(fd);
    const fileSize = stats.size;
    if (fileSize === 0) return null;

    const scanState = { sawTrailingActivity: false };

    const fastSize = Math.min(131072, fileSize);
    fs.readSync(fd, SHARED_REVERSE_BUFFER, 0, fastSize, fileSize - fastSize);
    const fastHit = scanBufferBackwards(SHARED_REVERSE_BUFFER, fastSize, scanState);
    if (fastHit || fileSize <= 131072) return fastHit;

    const CHUNK_SIZE = 1048576;
    let endOffset = fileSize;
    let leftover = Buffer.alloc(0);

    while (endOffset > 0) {
      const startOffset = Math.max(0, endOffset - CHUNK_SIZE);
      const readLen = endOffset - startOffset;
      const chunkBuf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, chunkBuf, 0, readLen, startOffset);

      const combined = leftover.length > 0 ? Buffer.concat([chunkBuf, leftover]) : chunkBuf;
      const firstNewline = combined.indexOf(0x0A);

      if (startOffset === 0 || firstNewline === -1) {
        const hit = scanBufferBackwards(combined, combined.length, scanState);
        if (hit) return hit;
        if (startOffset === 0) break;
        leftover = combined;
      } else {
        const tailSlice = combined.subarray(firstNewline + 1);
        const hit = scanBufferBackwards(tailSlice, tailSlice.length, scanState);
        if (hit) return hit;
        leftover = Buffer.from(combined.subarray(0, firstNewline));
      }

      endOffset = startOffset;
    }
  } catch (err) {
    // Fail silently to fallback
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
  return null;
}

function calculateTokensFromTranscript(transcriptPath, brainDir) {
  const resolved = resolveTranscriptFile(brainDir, transcriptPath);
  if (!resolved) {
    return { tokens: null, model: null, runtimeLimit: null, precision: 'no_data', hasData: false, isEstimated: false, isMidTurn: false, isEncrypted: false };
  }

  if (resolved.type === 'conversation.pb') {
    const BYTES_PER_TOKEN_PB = 15.0;
    const estimatedTokens = Math.round(resolved.size / BYTES_PER_TOKEN_PB);
    return {
      tokens: estimatedTokens,
      model: null,
      runtimeLimit: null,
      precision: 'ESTIMATED (Archive .pb)',
      hasData: true,
      isEstimated: true,
      isMidTurn: false,
      isEncrypted: false
    };
  }

  if (resolved.type === 'transcript.jsonl' || resolved.type === 'transcript_full.jsonl') {
    const exact = readLastPlannerResponse(resolved.path);
    if (exact) {
      return exact;
    }
    return {
      tokens: 0,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      model: null,
      runtimeLimit: null,
      precision: 'Turn 0 (Awaiting Response)',
      isEstimated: false,
      isMidTurn: true,
      hasData: true,
      isEncrypted: false
    };
  }

  try {
    const BYTES_PER_TOKEN = 3.5;
    const estimatedTokens = Math.round(resolved.size / BYTES_PER_TOKEN);
    return {
      tokens: estimatedTokens,
      model: null,
      runtimeLimit: null,
      precision: `ESTIMATED (${resolved.type})`,
      isEstimated: true,
      isMidTurn: false,
      hasData: true,
      isEncrypted: false
    };
  } catch (e) {
    return { tokens: null, model: null, runtimeLimit: null, precision: 'unavailable', hasData: false, isEstimated: false, isMidTurn: false, isEncrypted: false };
  }
}

function readHistoryInternal(forceDisk = false) {
  let stat = null;
  try {
    stat = fs.statSync(HISTORY_JSON_PATH);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      cachedHistory = {};
      cachedHistoryMtimeMs = 0;
      return { ok: true, data: {} };
    }
    return { ok: false, data: cachedHistory || {} };
  }

  if (!forceDisk && cachedHistory !== null && stat.mtimeMs === cachedHistoryMtimeMs) {
    return { ok: true, data: cachedHistory };
  }

  const res = readJsonSafe(HISTORY_JSON_PATH, {}, { retries: 3 });
  if (res.ok && res.data && typeof res.data === 'object') {
    cachedHistory = res.data;
    cachedHistoryMtimeMs = stat.mtimeMs;
    return { ok: true, data: cachedHistory };
  }

  // Never wipe cachedHistory on transient read/parse failure
  return { ok: false, data: cachedHistory || {} };
}

function getHistory() {
  return readHistoryInternal(false).data;
}

function clearHistory() {
  cachedHistory = {};
  cachedHistoryMtimeMs = 0;
  if (fs.existsSync(HISTORY_JSON_PATH)) {
    try { fs.unlinkSync(HISTORY_JSON_PATH); } catch (e) {}
  }
  return true;
}

function setActiveUISession(conversationId) {
  if (!conversationId || conversationId === 'active_session') return;
  writeJsonAtomic(ACTIVE_UI_SESSION_PATH, {
    conversationId,
    updatedAt: Date.now(),
    pid: process.pid
  });
}

function getActiveUISession(maxAgeMs = 300000) {
  const res = readJsonSafe(ACTIVE_UI_SESSION_PATH, null, { retries: 2 });
  if (res.ok && res.data && res.data.conversationId && (Date.now() - (res.data.updatedAt || 0)) <= maxAgeMs) {
    return res.data.conversationId;
  }
  return null;
}

function updateChatState(conversationId, workspacePath, inputMetrics = {}) {
  const brainDir = conversationId ? path.join(os.homedir(), '.gemini', 'antigravity', 'brain', conversationId) : null;
  const updateLive = inputMetrics.updateLive !== false;

  let tokens = inputMetrics.tokens !== undefined ? inputMetrics.tokens : null;
  let precision = inputMetrics.precision || 'unavailable';
  let hasData = true;
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let modelName = inputMetrics.model || null;
  let runtimeLimit = inputMetrics.maxContext || inputMetrics.runtimeLimit || null;
  let isEstimated = Boolean(inputMetrics.isEstimated);
  let isMidTurn = Boolean(inputMetrics.isMidTurn);
  let isEncrypted = precision === 'legacy_encrypted_pb' || Boolean(inputMetrics.isEncrypted);

  if (tokens === null && (inputMetrics.transcriptPath || brainDir)) {
    const res = calculateTokensFromTranscript(inputMetrics.transcriptPath, brainDir);
    tokens = res.tokens;
    precision = res.precision;
    hasData = res.hasData;
    inputTokens = res.inputTokens || 0;
    cachedTokens = res.cachedTokens || 0;
    outputTokens = res.outputTokens || 0;
    modelName = res.model || modelName;
    runtimeLimit = res.runtimeLimit || runtimeLimit;
    isEstimated = Boolean(res.isEstimated);
    isMidTurn = Boolean(res.isMidTurn);
    isEncrypted = precision === 'legacy_encrypted_pb' || Boolean(res.isEncrypted);
  }

  const isTurn0 = precision === 'Turn 0 (Awaiting Response)' && tokens === 0;
  const limitInfo = modelRegistry.resolveModelLimit(modelName, runtimeLimit);
  const maxContext = limitInfo.limit;
  const modelLimitSource = limitInfo.source;
  const normalizedModelName = limitInfo.normalizedName || null;

  const isUnknownLimit = Boolean(hasData && !isEncrypted && !isTurn0 && tokens !== null && maxContext === null);

  if (isUnknownLimit && modelName) {
    try {
      modelRegistry.recordUnknownModel(modelName);
    } catch (e) {}
  }

  let rawPct = null;
  let pct = null;
  let remaining = null;

  if (hasData && !isEncrypted && tokens !== null) {
    if (isTurn0) {
      rawPct = 0;
      pct = 0;
      remaining = maxContext !== null ? maxContext : null;
    } else if (maxContext !== null) {
      rawPct = (tokens / maxContext) * 100;
      pct = Math.min(100, Math.round(rawPct));
      remaining = Math.max(0, maxContext - tokens);
    }
  }

  const threshold = getThresholdInfo(rawPct, precision, { isEncrypted, isUnknownLimit, modelName });
  const nowIso = new Date().toISOString();

  const liveState = {
    conversationId: conversationId || 'active_session',
    timestamp: nowIso,
    updatedAt: nowIso,
    maxContext,
    modelLimitSource,
    normalizedModelName,
    rawPercentageUsed: rawPct,
    percentageUsed: pct,
    tokensUsed: tokens,
    remainingTokens: remaining,
    inputTokens,
    cachedTokens,
    outputTokens,
    modelName: modelName || 'unknown',
    precision,
    isEstimated,
    isMidTurn,
    level: threshold.level,
    badge: threshold.badge,
    colorName: threshold.colorName,
    hexColor: threshold.hex,
    advice: threshold.advice,
    hasData,
    isEncrypted,
    isUnknownLimit
  };

  if (updateLive) {
    writeJsonAtomic(LIVE_JSON_PATH, liveState);
  }

  // Always force fresh read before merge; refuse to write if an existing history file failed to read/parse
  const histRead = readHistoryInternal(true);
  if (histRead.ok) {
    const history = { ...histRead.data };
    const key = conversationId || 'active_session';
    const existing = history[key] || {
      peakPct: null,
      peakTokens: 0,
      peakTime: null,
      peakTokenTime: null,
      highestLevel: 'NORMAL'
    };

    const prevPeakPct = (existing.peakPct !== null && existing.peakPct !== undefined) ? existing.peakPct : null;
    let peakPct = prevPeakPct;
    let peakTime = existing.peakTime || null;
    if (pct !== null && pct !== undefined) {
      if (prevPeakPct === null || pct > prevPeakPct) {
        peakPct = pct;
        peakTime = nowIso;
      } else if (pct === prevPeakPct && !peakTime) {
        peakTime = nowIso;
      }
    }

    const prevPeakTokens = existing.peakTokens || 0;
    let peakTokens = prevPeakTokens;
    let peakTokenTime = existing.peakTokenTime || null;
    if (tokens !== null && tokens !== undefined && tokens >= prevPeakTokens) {
      if (tokens > prevPeakTokens || !peakTokenTime) {
        peakTokens = tokens;
        peakTokenTime = nowIso;
      }
    }

    const prevHighest = existing.highestLevel || 'NORMAL';
    const highestLevel = (LEVEL_RANK[threshold.level] || 0) >= (LEVEL_RANK[prevHighest] || 0)
      ? threshold.level
      : prevHighest;

    const changed = existing.currentTokens !== tokens
      || existing.currentPct !== pct
      || existing.highestLevel !== highestLevel
      || existing.outputTokens !== outputTokens
      || existing.modelName !== modelName
      || existing.workspacePath !== (workspacePath || null);

    history[key] = {
      conversationId: key,
      workspacePath: workspacePath !== undefined ? workspacePath : (existing.workspacePath || null),
      currentPct: pct,
      currentTokens: tokens,
      inputTokens,
      cachedTokens,
      outputTokens,
      modelName,
      modelLimitSource,
      peakPct,
      peakTokens,
      peakTime,
      peakTokenTime,
      highestLevel,
      lastUpdated: nowIso
    };

    const now = Date.now();
    if (changed || (now - lastHistoryWrite > 5000)) {
      const wr = writeJsonAtomic(HISTORY_JSON_PATH, history);
      if (wr.ok) {
        cachedHistory = history;
        lastHistoryWrite = now;
        try {
          cachedHistoryMtimeMs = fs.statSync(HISTORY_JSON_PATH).mtimeMs;
        } catch (e) {}
      }
    }
  }

  return liveState;
}

function getLiveState() {
  const res = readJsonSafe(LIVE_JSON_PATH, null, { retries: 2 });
  if (res.ok && res.exists && res.data && typeof res.data === 'object') {
    return res.data;
  }
  const nowIso = new Date().toISOString();
  return {
    conversationId: 'active_session',
    timestamp: nowIso,
    updatedAt: nowIso,
    percentageUsed: null,
    tokensUsed: null,
    maxContext: null,
    modelLimitSource: null,
    normalizedModelName: null,
    remainingTokens: null,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    modelName: 'unknown',
    precision: 'unavailable',
    level: 'NO_DATA',
    badge: '[ NO DATA ]',
    hexColor: '#64748B',
    advice: 'Telemetry initialising...',
    hasData: false,
    isEncrypted: false,
    isUnknownLimit: false
  };
}

module.exports = {
  CONFIG_DIR,
  LIVE_JSON_PATH,
  HISTORY_JSON_PATH,
  getModelContextLimit,
  resolveModelLimit: modelRegistry.resolveModelLimit,
  getThresholdInfo,
  resolveTranscriptFile,
  parsePlannerLine,
  readLastPlannerResponse,
  updateChatState,
  getLiveState,
  getHistory,
  clearHistory,
  setActiveUISession,
  getActiveUISession,
  calculateTokensFromTranscript,
  modelRegistry
};

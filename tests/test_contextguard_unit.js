const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-unit-'));
process.env.CONTEXTGUARD_DATA_DIR = tmpDataDir;

const engine = require('../skills/contextguard/engine.js');
const doodle = require('../skills/contextguard/doodle-ui.js');
const historyMod = require('../skills/contextguard/history.js');
const handoffMod = require('../skills/contextguard/handoff.js');
const modelRegistry = require('../skills/contextguard/model-registry.js');
const atomicFs = require('../skills/contextguard/atomic-fs.js');
const ContextGuardCDPService = require('../skills/contextguard/cdp-service.js');

let passed = 0;
const asyncTests = [];

function test(name, fn) {
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      asyncTests.push({ name, promise: res });
      return;
    }
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}\n  ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

// 1. Model context limits including verified Gemini 4 Neon 512K cap, Gemini Helium 1M, Claude 5.5 1M, Gemini 2.5 Pro 1M
test('getModelContextLimit resolves active & legacy models with platform overrides', () => {
  assert.strictEqual(engine.getModelContextLimit('o3'), 200000);
  assert.strictEqual(engine.getModelContextLimit('o3-mini'), 200000);
  assert.strictEqual(engine.getModelContextLimit('gpt-4o'), 128000);
  assert.strictEqual(engine.getModelContextLimit('claude-3.7-sonnet'), 200000);
  assert.strictEqual(engine.getModelContextLimit('claude-opus-4-6-thinking'), 1000000);
  assert.strictEqual(engine.getModelContextLimit('claude-sonnet-5.5'), 1000000);
  assert.strictEqual(engine.getModelContextLimit('claude-opus-5-5'), 1000000);
  assert.strictEqual(engine.getModelContextLimit('gemini-2.5-pro'), 1048576);
  assert.strictEqual(engine.getModelContextLimit('gemini-1.5-pro'), 2097152);
  assert.strictEqual(engine.getModelContextLimit('gemini-3.8-flash-medium'), 1048576);
  assert.strictEqual(engine.getModelContextLimit('gemini-helium-high'), 1048576);
  assert.strictEqual(engine.getModelContextLimit('gemini-4-hydrogen-tiered-high'), 1048576);
  assert.strictEqual(engine.getModelContextLimit('gemini-4-neon-xhigh'), 524288);
});

// 2. doodle-ui formatting + XSS escape + never shows ENCRYPTED for UNKNOWN_LIMIT
test('doodle-ui formats <1M limits, includes outputTokens, escapes XSS, and avoids false ENCRYPTED', () => {
  assert.strictEqual(doodle.formatTokenLimit(200000), '200K');
  assert.strictEqual(doodle.formatTokenLimit(128000), '128K');
  assert.strictEqual(doodle.formatTokenLimit(524288), '512K');
  assert.strictEqual(doodle.formatTokenLimit(1048576), '1.00M');
  assert.strictEqual(doodle.formatTokenLimit(2097152), '2.00M');

  const state = {
    conversationId: 'sess-12345678901234567890',
    maxContext: 200000,
    percentageUsed: 50,
    tokensUsed: 100000,
    remainingTokens: 100000,
    inputTokens: 60000,
    cachedTokens: 35000,
    outputTokens: 5000,
    modelName: 'o3',
    modelLimitSource: 'platform',
    precision: 'Exact Ground Truth (API Reported)',
    level: 'NORMAL',
    badge: '[ OK ]',
    hexColor: '#239B43',
    advice: 'Optimal <script>alert(1)</script>'
  };

  const expectedUsed = (100000).toLocaleString();
  const expectedBreakdown = `${(60000).toLocaleString()} Prompt + ${(35000).toLocaleString()} Cached + ${(5000).toLocaleString()} Output`;

  const md = doodle.generateDoodleMarkdown(state);
  assert(md.includes(`${expectedUsed} / 200K`), 'Markdown should show 200K limit');
  assert(md.includes(expectedBreakdown), 'Markdown breakdown should include Output');
  assert(md.includes('o3'), 'Markdown should include model');

  const html = doodle.generateDoodleHtml(state);
  assert(html.includes(`${expectedUsed} / 200K`), 'HTML should show 200K limit');
  assert(html.includes(expectedBreakdown), 'HTML should include breakdown');
  assert(html.includes('o3'), 'HTML should include model name');
  assert(!html.includes('<script>alert(1)</script>'), 'HTML should escape untrusted advice');

  const unkState = {
    conversationId: 'sess-unk',
    maxContext: null,
    percentageUsed: null,
    tokensUsed: 125000,
    remainingTokens: null,
    modelName: 'future-model-x',
    precision: 'Telemetry (Last Completed Turn)',
    level: 'UNKNOWN_LIMIT',
    badge: '[ UNKNOWN LIMIT ]',
    isEncrypted: false,
    isUnknownLimit: true,
    hexColor: '#8B5CF6',
    advice: 'Unknown limit'
  };
  assert(!doodle.generateDoodleMarkdown(unkState).includes('ENCRYPTED'), 'Markdown must not label UNKNOWN_LIMIT as ENCRYPTED');
  assert(!doodle.generateDoodleHtml(unkState).includes('ENCRYPTED'), 'HTML must not label UNKNOWN_LIMIT as ENCRYPTED');
});

// 3. parsePlannerLine verifies type and extracts optional runtimeLimit
test('parsePlannerLine rejects non-PLANNER_RESPONSE and extracts optional runtimeLimit', () => {
  const fakeLine = JSON.stringify({ type: 'TOOL_RESULT', input_tokens: 5000, output_tokens: 100 });
  assert.strictEqual(engine.parsePlannerLine(fakeLine), null);

  const realLine = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    input_tokens: 1000,
    cache_read_tokens: 2000,
    output_tokens: 300,
    model: 'future-model-99',
    max_context: 300000
  });
  const parsed = engine.parsePlannerLine(realLine);
  assert(parsed !== null);
  assert.strictEqual(parsed.tokens, 3300);
  assert.strictEqual(parsed.outputTokens, 300);
  assert.strictEqual(parsed.model, 'future-model-99');
  assert.strictEqual(parsed.runtimeLimit, 300000);
});

// 4. readLastPlannerResponse scans beyond 8 MB
test('readLastPlannerResponse finds PLANNER_RESPONSE even when > 8 MB from EOF', () => {
  const bigFile = path.join(tmpDataDir, 'big_transcript.jsonl');
  const plannerLine = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    input_tokens: 42000,
    cache_read_tokens: 8000,
    output_tokens: 500,
    model: 'claude-3.7-sonnet'
  }) + '\n';
  const fillerLine = JSON.stringify({ type: 'TOOL_OUTPUT', data: 'x'.repeat(4000) }) + '\n';
  const fd = fs.openSync(bigFile, 'w');
  fs.writeSync(fd, plannerLine);
  const chunk = Buffer.from(fillerLine.repeat(250));
  for (let i = 0; i < 9; i++) {
    fs.writeSync(fd, chunk);
  }
  fs.closeSync(fd);

  const hit = engine.readLastPlannerResponse(bigFile);
  assert(hit !== null, 'Should find PLANNER_RESPONSE > 8 MB from EOF');
  assert.strictEqual(hit.tokens, 50500);
  assert.strictEqual(hit.outputTokens, 500);
  assert.strictEqual(hit.model, 'claude-3.7-sonnet');
});

// 5. highestLevel monotonicity, outputTokens, and null-model UNKNOWN_LIMIT handling
test('updateChatState preserves highestLevel peak, handles null model as UNKNOWN_LIMIT, and preserves peakTime', () => {
  engine.clearHistory();
  engine.updateChatState('peak-test', tmpDataDir, { tokens: 1000000, model: 'gemini-3.8-flash-medium', precision: 'Exact Ground Truth' });
  let hist = engine.getHistory();
  assert.strictEqual(hist['peak-test'].highestLevel, 'CRITICAL');

  engine.updateChatState('peak-test', tmpDataDir, { tokens: 10000, model: 'gemini-3.8-flash-medium', precision: 'Exact Ground Truth' });
  hist = engine.getHistory();
  assert.strictEqual(hist['peak-test'].highestLevel, 'CRITICAL');
  assert.strictEqual(hist['peak-test'].currentTokens, 10000);
  assert('outputTokens' in hist['peak-test'], 'history entry must include outputTokens');

  // Sessions with tokens but NO model must be UNKNOWN_LIMIT, never NO_DATA
  const noModelState = engine.updateChatState('no-model-test', tmpDataDir, { tokens: 212024, precision: 'Telemetry (Last Completed Turn)' });
  assert.strictEqual(noModelState.level, 'UNKNOWN_LIMIT');
  assert.strictEqual(noModelState.badge, '[ UNKNOWN LIMIT ]');
  assert.strictEqual(noModelState.isEncrypted, false);
  assert.strictEqual(noModelState.percentageUsed, null);
  assert.strictEqual(engine.getHistory()['no-model-test'].peakPct, null);
  assert.strictEqual(engine.getHistory()['no-model-test'].peakTime, null);

  fs.unlinkSync(engine.HISTORY_JSON_PATH);
  const afterReset = engine.getHistory();
  assert.deepStrictEqual(afterReset, {});
});

// 6. getLiveState fallback
test('getLiveState fallback includes outputTokens, hasData, isEncrypted, and honest NO_DATA', () => {
  if (fs.existsSync(engine.LIVE_JSON_PATH)) fs.unlinkSync(engine.LIVE_JSON_PATH);
  const fallback = engine.getLiveState();
  assert.strictEqual(fallback.outputTokens, 0);
  assert.strictEqual(fallback.hasData, false);
  assert.strictEqual(fallback.isEncrypted, false);
  assert.strictEqual(fallback.level, 'NO_DATA');
  assert.strictEqual(fallback.maxContext, null);
});

// 7. updateDOMBadge JS escaping + v4 theme + Model row
test('cdp-service updateDOMBadge produces valid JS with v4 theme and Model row', () => {
  const svc = new ContextGuardCDPService();
  let capturedJs = '';
  svc.evalJS = (js) => { capturedJs = js; };
  svc.updateDOMBadge({
    conversationId: "chat'\"\\id\nline2",
    percentageUsed: 42,
    badge: "[ 'OK' ]",
    hexColor: '#239B43',
    modelName: 'gemini-helium-high',
    modelLimitSource: 'seed',
    precision: "Exact 'Ground' \\ Truth"
  });
  assert(capturedJs.includes('doodle_black_v4'));
  assert(capturedJs.includes('gemini-helium-high (limit: seed)'));
  new Function(capturedJs);
  assert.strictEqual(ContextGuardCDPService.formatPctLog({ level: 'UNKNOWN_LIMIT', isEncrypted: false, percentageUsed: null }), 'UNKNOWN LIMIT');
  assert.strictEqual(ContextGuardCDPService.formatPctLog({ level: 'ENCRYPTED', isEncrypted: true, percentageUsed: null }), 'ENCRYPTED');
});

// 8. contextguard-panel.html static checks
test('contextguard-panel.html avoids false ENCRYPTED and null->1.00M fallback', () => {
  const panelPath = path.resolve(__dirname, '..', 'contextguard-panel.html');
  const html = fs.readFileSync(panelPath, 'utf8');
  assert(html.includes('./skills/contextguard/data/context_guard_live.json'));
  assert(!html.includes('/ 1.04M'));
  assert(!html.includes('.innerHTML'));
  assert(!html.includes('data.maxContext || 1048576'), 'Panel must not default null maxContext to 1M');
  assert(html.includes('data.isEncrypted'), 'Panel must check isEncrypted instead of level === UNKNOWN');
});

// 9. history.js does not use stale 2.70 heuristic
test('history.js does not use BYTES_PER_TOKEN = 2.70 and runs cleanly', () => {
  const histSrc = fs.readFileSync(path.resolve(__dirname, '..', 'skills', 'contextguard', 'history.js'), 'utf8');
  assert(!histSrc.includes('2.70'));
  const res = historyMod.generateHistory();
  assert(typeof res.markdown === 'string' && Array.isArray(res.sessions));
});

// 10. doodle-ui formatTokenBreakdown handles NO_DATA, ENCRYPTED, and UNKNOWN_LIMIT
test('doodle-ui formatTokenBreakdown handles NO_DATA, ENCRYPTED, and UNKNOWN_LIMIT', () => {
  assert.strictEqual(doodle.formatTokenBreakdown({ level: 'NO_DATA', tokensUsed: null }), 'No Data');
  assert.strictEqual(doodle.formatTokenBreakdown({ level: 'ENCRYPTED', isEncrypted: true, tokensUsed: null }), 'Encrypted / Unavailable');
  assert.strictEqual(doodle.formatTokenBreakdown({ level: 'UNKNOWN_LIMIT', isEncrypted: false, tokensUsed: 5000, inputTokens: 4000, outputTokens: 1000 }), `${(4000).toLocaleString()} Prompt + ${(1000).toLocaleString()} Output`);
});

// 11. --hook subagent isolation preserves active UI live state
test('--hook subagent isolation preserves active UI live state', () => {
  const { execFileSync } = require('child_process');
  const hookTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-hook-unit-'));
  try {
    const cliPath = path.resolve(__dirname, '..', 'skills', 'contextguard', 'contextguard.js');
    const parentId = 'parent-ui-session-111';
    const subId = 'subagent-session-222';
    fs.writeFileSync(path.join(hookTmp, 'active_ui_session.json'), JSON.stringify({
      conversationId: parentId,
      updatedAt: Date.now(),
      pid: process.pid
    }), 'utf8');
    fs.writeFileSync(path.join(hookTmp, 'context_guard_live.json'), JSON.stringify({
      conversationId: parentId,
      tokensUsed: 12345
    }), 'utf8');

    execFileSync('node', [cliPath, 'refresh', '--hook'], {
      env: { ...process.env, CONTEXTGUARD_DATA_DIR: hookTmp, ANTIGRAVITY_CONVERSATION_ID: subId },
      encoding: 'utf8'
    });

    const liveAfter = JSON.parse(fs.readFileSync(path.join(hookTmp, 'context_guard_live.json'), 'utf8'));
    const histAfter = JSON.parse(fs.readFileSync(path.join(hookTmp, 'context_guard_history.json'), 'utf8'));
    assert.strictEqual(liveAfter.conversationId, parentId);
    assert(histAfter[subId], 'Subagent should be recorded in history');
  } finally {
    fs.rmSync(hookTmp, { recursive: true, force: true });
  }
});

// 12. cdp-service pollActiveTranscript refreshes active UI session heartbeat
test('cdp-service pollActiveTranscript refreshes active_ui_session.json heartbeat', () => {
  const svc = new ContextGuardCDPService();
  svc.mode = 'CDP_ACTIVE';
  svc.currentChatId = 'heartbeat-test-chat';
  svc.lastUiSessionTouch = 0;
  svc.pollActiveTranscript();
  assert(svc.lastUiSessionTouch > 0);
  assert.strictEqual(engine.getActiveUISession(), 'heartbeat-test-chat');
});

// 13. 6-tier priority chain + exact-first normalization + user override hot-reload
test('model-registry enforces runtime > user > platform > cache > seed and exact-first lookup', () => {
  modelRegistry._clearCachesForTest();
  // Runtime beats everything
  assert.deepStrictEqual(
    modelRegistry.resolveModelLimit('gemini-4-neon-high', 777777),
    { limit: 777777, source: 'runtime', normalizedName: 'gemini-4-neon' }
  );
  // Platform override (512K) beats seed/cache (1M)
  assert.strictEqual(modelRegistry.resolveModelLimit('google/gemini-4-neon:batch').limit, 524288);
  assert.strictEqual(modelRegistry.resolveModelLimit('google/gemini-4-neon:batch').source, 'platform');
  // User override beats platform override and hot-reloads immediately
  modelRegistry.setUserModelLimit('gemini-4-neon', 600000);
  assert.strictEqual(modelRegistry.resolveModelLimit('gemini-4-neon-high').limit, 600000);
  assert.strictEqual(modelRegistry.resolveModelLimit('gemini-4-neon-high').source, 'user');
  // Unknown model records cleanly
  const unk = modelRegistry.resolveModelLimit('brand-new-secret-model-high');
  assert.strictEqual(unk.limit, null);
  modelRegistry.recordUnknownModel('brand-new-secret-model-high');
  const unkFile = JSON.parse(fs.readFileSync(modelRegistry.getPaths().unknownPath, 'utf8'));
  assert(unkFile['brand-new-secret-model-high']);
});

// 14. models.dev first-party provider precedence + sanity check
test('parseModelsDevPayload gives first-party providers precedence and rejects invalid limits', () => {
  const parsed = modelRegistry.parseModelsDevPayload({
    'random-reseller': { models: { 'gemini-zeta': { limit: { context: 64000 } } } },
    'google': { models: { 'gemini-zeta': { limit: { context: 1048576 } }, 'bad-small': { limit: { context: 100 } } } }
  });
  assert.strictEqual(parsed['gemini-zeta'].limit, 1048576);
  assert.strictEqual(parsed['gemini-zeta'].firstParty, true);
  assert.strictEqual(parsed['bad-small'], undefined);
});

// 15. atomic-fs never wipes cached history on corrupt JSON
test('readJsonSafe refuses to wipe existing history on corrupt JSON', () => {
  const corruptPath = path.join(tmpDataDir, 'context_guard_history.json');
  atomicFs.writeJsonAtomic(corruptPath, { keep: { conversationId: 'keep', currentTokens: 500, highestLevel: 'NORMAL', currentPct: 1, peakPct: 1, lastUpdated: new Date().toISOString() } });
  const before = engine.getHistory();
  assert(before.keep, 'Initial entry must load');

  // Corrupt the file manually and trigger updateChatState -> must NOT overwrite corrupt file with empty {}
  fs.writeFileSync(corruptPath, '{corrupt json', 'utf8');
  const safeRes = atomicFs.readJsonSafe(corruptPath, {});
  assert.strictEqual(safeRes.ok, false);
  engine.updateChatState('should-not-wipe', tmpDataDir, { tokens: 1000, model: 'gemini-helium-high' });
  assert.strictEqual(fs.readFileSync(corruptPath, 'utf8'), '{corrupt json');
  fs.unlinkSync(corruptPath);
});

// 16. handoff.js tracks modern write_file & edit_file alongside legacy tool names
test('handoff.js tracks write_file and edit_file with Path arg alongside legacy names', () => {
  const txPath = path.join(tmpDataDir, 'handoff_tx.jsonl');
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Fix bug</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [
      { name: 'write_file', args: { Path: '/a/new.js' } },
      { name: 'edit_file', args: { Path: '/a/old.js' } },
      { name: 'replace_file_content', args: { TargetFile: '/a/legacy.js' } }
    ] })
  ];
  fs.writeFileSync(txPath, lines.join('\n'), 'utf8');
  const md = handoffMod.generateTranscriptHandoff(txPath, 'sess-h', '/a');
  assert(md.includes('/a/new.js'), 'Must include write_file Path');
  assert(md.includes('/a/old.js'), 'Must include edit_file Path');
  assert(md.includes('/a/legacy.js'), 'Must include legacy TargetFile');
});

// 17. PID lockfile blocks live PID and reclaims dead PID
test('cdp-service PID lockfile protects live PID and reclaims stale PID', () => {
  const lockPath = path.join(tmpDataDir, 'test.pid');
  assert.strictEqual(ContextGuardCDPService.acquireLock(lockPath, process.pid), true);
  // Different PID must be blocked while current process is alive
  assert.strictEqual(ContextGuardCDPService.acquireLock(lockPath, process.pid + 999999), false);
  // Dead PID gets reclaimed cleanly
  fs.writeFileSync(lockPath, '99999999\n', 'utf8');
  assert.strictEqual(ContextGuardCDPService.acquireLock(lockPath, process.pid), true);
  assert.strictEqual(ContextGuardCDPService.releaseLock(lockPath, process.pid), true);
  assert.strictEqual(fs.existsSync(lockPath), false);
});

// 18. syncModelRegistry mocked OpenRouter + models.dev + ETag 304 + offline fallback
test('syncModelRegistry handles OpenRouter, models.dev fallback, ETag 304, and ENOTFOUND', async () => {
  modelRegistry._clearCachesForTest();
  let calls = 0;
  const mockFetch = async (url, opts) => {
    calls++;
    if (url.includes('openrouter')) {
      if (opts.headers['If-None-Match'] === '"or-v1"') {
        return { status: 304, ok: false, headers: { get: () => '"or-v1"' } };
      }
      return {
        status: 200,
        ok: true,
        headers: { get: (k) => k === 'etag' ? '"or-v1"' : null },
        json: async () => ({ data: [{ id: 'google/gemini-omega', context_length: 2097152 }] })
      };
    }
    return {
      status: 200,
      ok: true,
      headers: { get: () => '"md-v1"' },
      json: async () => ({ anthropic: { models: { 'claude-future-9': { limit: { context: 1500000 } } } } })
    };
  };

  const r1 = await modelRegistry.syncModelRegistry({ force: true, missingModel: 'claude-future-9', fetchImpl: mockFetch });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(modelRegistry.resolveModelLimit('gemini-omega-high').limit, 2097152);
  assert.strictEqual(modelRegistry.resolveModelLimit('claude-future-9').limit, 1500000);

  // Offline / ENOTFOUND must keep existing cache intact
  const r2 = await modelRegistry.syncModelRegistry({
    force: true,
    fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND openrouter.ai'); }
  });
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(modelRegistry.resolveModelLimit('gemini-omega-high').limit, 2097152);

  // ETag 304 returns ok with no overwrite
  const r3 = await modelRegistry.syncModelRegistry({ fetchImpl: mockFetch });
  assert.strictEqual(r3.ok, true);
  assert(r3.sources.includes('openrouter:304'));
  assert(calls >= 3);
});

(async () => {
  for (const t of asyncTests) {
    try {
      await t.promise;
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}\n  ${err.stack || err.message}`);
      process.exitCode = 1;
    }
  }
  try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch (e) {}
  console.log(`\nTotal passed: ${passed}`);
})();

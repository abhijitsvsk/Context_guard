const fs = require('fs');
const path = require('path');
const os = require('os');
const engine = require('./engine.js');
const doodle = require('./doodle-ui.js');
const handoff = require('./handoff.js');
const sessionWatcher = require('./session-watcher.js');
const modelRegistry = require('./model-registry.js');

const action = (process.argv[2] || 'status').toLowerCase();
const isHook = process.argv.includes('--hook');
let conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID;
let transcriptPath = null;
let brainDir = null;

function resolveWorkspacePath() {
  const cwd = process.cwd();
  const norm = cwd.toLowerCase();
  if (norm.includes('plugins\\contextguard') || norm.includes('plugins/contextguard') || norm.includes('sidecars\\contextguard') || norm.includes('sidecars/contextguard')) {
    return null;
  }
  return cwd;
}

if (isHook) {
  const activeUiId = engine.getActiveUISession();
  if (activeUiId) {
    if (conversationId && conversationId !== activeUiId && conversationId !== 'active_session') {
      const subBrain = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', conversationId);
      const subResolved = engine.resolveTranscriptFile(subBrain);
      engine.updateChatState(conversationId, resolveWorkspacePath(), {
        transcriptPath: subResolved ? subResolved.path : null,
        updateLive: false
      });
    }
    conversationId = activeUiId;
  }
}

if (!conversationId && !['sync-models', 'set-model-limit', 'history', 'reset'].includes(action)) {
  const active = sessionWatcher.findActiveConversation();
  if (active && active.conversationId) {
    conversationId = active.conversationId;
    transcriptPath = active.transcriptPath;
  } else {
    conversationId = 'active_session';
  }
}

const workspacePath = resolveWorkspacePath();

if (conversationId && conversationId !== 'active_session') {
  brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', conversationId);
  if (!transcriptPath && brainDir) {
    const resolved = engine.resolveTranscriptFile(brainDir);
    transcriptPath = resolved ? resolved.path : path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  }
}

async function main() {
  switch (action) {
    case 'refresh':
    case 'status': {
      const live = engine.updateChatState(conversationId, workspacePath, { transcriptPath });
      if (brainDir && fs.existsSync(brainDir)) {
        doodle.writeDoodleArtifacts(brainDir, live);
      }
      console.log(doodle.generateDoodleMarkdown(live));
      break;
    }

    case 'handoff': {
      const summary = handoff.generateTranscriptHandoff(transcriptPath, conversationId, workspacePath || process.cwd());
      console.log(summary);

      if (brainDir && fs.existsSync(brainDir)) {
        const handoffPath = path.join(brainDir, 'context_guard_handoff.md');
        fs.writeFileSync(handoffPath, summary, 'utf8');
        console.log(`\n[ContextGuard] Saved continuation handoff to: ${handoffPath}`);
      }
      break;
    }

    case 'history': {
      const hist = engine.getHistory();
      console.log('\n==================================================================');
      console.log('            ContextGuard Persistent Session History               ');
      console.log('==================================================================\n');
      const keys = Object.keys(hist);
      if (keys.length === 0) {
        console.log('No historical session records found.');
      } else {
        console.table(keys.map((k) => {
          const entry = hist[k];
          const usage = (entry.currentPct !== null && entry.currentPct !== undefined)
            ? `${entry.currentPct}%`
            : (entry.currentTokens !== null && entry.currentTokens !== undefined ? `${entry.currentTokens.toLocaleString()} tok` : 'NO DATA');
          const peak = (entry.peakPct !== null && entry.peakPct !== undefined)
            ? `${entry.peakPct}%`
            : (entry.peakTokens ? `${entry.peakTokens.toLocaleString()} tok` : 'N/A');
          return {
            SessionID: entry.conversationId.substring(0, 18) + '...',
            Model: entry.modelName || 'unknown',
            CurrentUsage: usage,
            PeakUsage: peak,
            HighestLevel: entry.highestLevel,
            LastUpdated: new Date(entry.lastUpdated).toLocaleTimeString()
          };
        }));
      }
      break;
    }

    case 'sync-models': {
      const res = await modelRegistry.syncModelRegistry({ force: true, forceModelsDev: process.argv.includes('--all') });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      break;
    }

    case 'set-model-limit': {
      const modelArg = process.argv[3];
      const limitArg = process.argv[4];
      if (!modelArg || !limitArg) {
        console.error('Usage: node contextguard.js set-model-limit <model-name> <token-limit>');
        process.exitCode = 1;
        break;
      }
      try {
        const result = modelRegistry.setUserModelLimit(modelArg, limitArg);
        console.log(`[ContextGuard] Saved user model limit: ${result.model} = ${result.limit.toLocaleString()} tokens (${result.path})`);
      } catch (err) {
        console.error(`[ContextGuard] Error: ${err.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'reset': {
      engine.clearHistory();
      console.log('[ContextGuard] History database cleared successfully.');
      break;
    }

    default: {
      console.log(`Unknown command: ${action}. Available: status, refresh, handoff, history, sync-models, set-model-limit, reset`);
    }
  }
}

main().catch((err) => {
  console.error(`[ContextGuard] Fatal error: ${err.message || err}`);
  process.exitCode = 1;
});

const fs = require('fs');
const path = require('path');
const os = require('os');
const engine = require('./engine.js');
const { formatTokenLimit } = require('./doodle-ui.js');

const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

function generateHistory() {
  const sessions = [];

  if (!fs.existsSync(BRAIN_DIR)) {
    return { markdown: '> No sessions found.', sessions: [] };
  }

  try {
    const dirs = fs.readdirSync(BRAIN_DIR);
    for (const d of dirs) {
      const fullDir = path.join(BRAIN_DIR, d);
      try {
        if (!fs.statSync(fullDir).isDirectory()) continue;
      } catch (e) { continue; }

      const resolved = engine.resolveTranscriptFile(fullDir);
      if (!resolved) continue;

      try {
        const stat = fs.statSync(resolved.path);
        const calc = engine.calculateTokensFromTranscript(resolved.path, fullDir);
        if (!calc.hasData || calc.tokens === null || calc.tokens === undefined) continue;

        const limitInfo = engine.resolveModelLimit(calc.model, calc.runtimeLimit);
        const maxCtx = limitInfo.limit;
        const isEnc = Boolean(calc.isEncrypted || calc.precision === 'legacy_encrypted_pb');
        const isTurn0 = calc.precision === 'Turn 0 (Awaiting Response)' && calc.tokens === 0;
        const isUnknownLimit = Boolean(!isEnc && !isTurn0 && maxCtx === null);
        const rawPct = isTurn0 ? 0 : (maxCtx !== null ? (calc.tokens / maxCtx) * 100 : null);
        const pct = rawPct !== null ? Math.min(100, Math.round(rawPct)) : null;
        const threshold = engine.getThresholdInfo(rawPct, calc.precision, { isEncrypted: isEnc, isUnknownLimit, modelName: calc.model });

        // Count user messages for JSONL transcripts
        let userMsgCount = 0;
        if (resolved.type === 'transcript.jsonl' || resolved.type === 'transcript_full.jsonl') {
          try {
            const content = fs.readFileSync(resolved.path, 'utf8');
            const lines = content.split('\n').filter(Boolean);
            for (const l of lines) {
              if (l.includes('"USER_INPUT"')) userMsgCount++;
            }
          } catch (e) {}
        }

        sessions.push({
          conversationId: d,
          tokens: calc.tokens,
          maxContext: maxCtx,
          pct,
          level: threshold.level,
          badge: threshold.badge,
          hexColor: threshold.hex,
          precision: calc.precision,
          modelName: calc.model || 'unknown',
          modelLimitSource: limitInfo.source,
          userMessages: userMsgCount,
          lastModified: stat.mtime,
          fileSize: resolved.size
        });
      } catch (e) {}
    }
  } catch (e) {}

  // Sort by most recent first
  sessions.sort((a, b) => b.lastModified - a.lastModified);

  // Generate markdown report
  const now = new Date().toISOString();
  let md = `# ContextGuard ~ Session History\n\n`;
  md += `> **Generated**: \`${now}\`  \n`;
  md += `> **Total Sessions**: \`${sessions.length}\`\n\n`;

  if (sessions.length === 0) {
    md += '> No sessions with transcripts found.\n';
    return { markdown: md, sessions };
  }

  md += `| # | Session ID | Context Used | Tokens | Level | User Messages | Last Active |\n`;
  md += `|---|-----------|-------------|--------|-------|--------------|-------------|\n`;

  sessions.forEach((s, i) => {
    const shortId = s.conversationId.substring(0, 12) + '...';
    const tokenStr = s.tokens >= 1048576
      ? (s.tokens / 1048576).toFixed(2) + 'M'
      : s.tokens >= 1000
        ? Math.round(s.tokens / 1000) + 'K'
        : s.tokens.toString();
    const maxStr = formatTokenLimit(s.maxContext);
    const dateStr = s.lastModified.toISOString().replace('T', ' ').substring(0, 19);
    const marker = i === 0 ? ' **← active**' : '';

    md += `| ${i + 1} | \`${shortId}\` | ${s.pct !== null ? s.pct + '%' : 'N/A'} | ${tokenStr} / ${maxStr} | ${s.badge} | ${s.userMessages} | ${dateStr}${marker} |\n`;
  });

  md += `\n---\n\n`;

  // Summary stats
  const totalTokens = sessions.reduce((sum, s) => sum + s.tokens, 0);
  const totalMessages = sessions.reduce((sum, s) => sum + s.userMessages, 0);
  const criticalCount = sessions.filter(s => s.level === 'CRITICAL').length;
  const warningCount = sessions.filter(s => s.level === 'WARNING').length;

  md += `### Summary\n\n`;
  md += `- **Total tokens across all sessions**: ${totalTokens >= 1048576 ? (totalTokens / 1048576).toFixed(2) + 'M' : Math.round(totalTokens / 1000) + 'K'}\n`;
  md += `- **Total user messages**: ${totalMessages}\n`;
  md += `- **Sessions at WARNING+**: ${warningCount + criticalCount}\n`;
  md += `- **Sessions at CRITICAL**: ${criticalCount}\n`;

  return { markdown: md, sessions };
}

module.exports = { generateHistory };

const fs = require('fs');
const path = require('path');
const engine = require('./engine.js');

function renderDoodleAsciiBar(pct) {
  const total = 20;
  const filled = Math.min(total, Math.max(0, Math.round((pct / 100) * total)));
  const empty = total - filled;
  return '█'.repeat(filled) + '░'.repeat(empty);
}

function formatTokenLimit(tokens) {
  if (tokens === null || tokens === undefined) return 'Unknown Limit';
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return 'Unknown Limit';
  if (n >= 1048576) {
    return (n / 1048576).toFixed(2) + 'M';
  }
  if (n >= 1000) {
    if (n % 65536 === 0) return (n / 1024) + 'K';
    return Math.round(n / 1000) + 'K';
  }
  return String(n);
}

function formatTokenBreakdown(state) {
  if (state.isEncrypted) {
    return 'Encrypted / Unavailable';
  }
  if (state.tokensUsed === null || state.tokensUsed === undefined || state.level === 'NO_DATA') {
    return 'No Data';
  }
  if (state.isEstimated) {
    return `~${state.tokensUsed.toLocaleString()} Estimated Tokens`;
  }
  const input = state.inputTokens || 0;
  const cached = state.cachedTokens || 0;
  const output = state.outputTokens || 0;
  if (input === 0 && cached === 0 && output === 0 && (state.tokensUsed || 0) > 0) {
    return `~${state.tokensUsed.toLocaleString()} Estimated Tokens`;
  }
  const parts = [`${input.toLocaleString()} Prompt`];
  if (cached > 0) parts.push(`${cached.toLocaleString()} Cached`);
  if (output > 0) parts.push(`${output.toLocaleString()} Output`);
  return parts.length === 1 ? `${input.toLocaleString()} Prompt Tokens` : parts.join(' + ');
}

function escapeHtml(str) {
  return String(str === undefined || str === null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generateDoodleMarkdown(state) {
  const maxCtx = state.maxContext !== undefined ? state.maxContext : null;
  const formattedMax = formatTokenLimit(maxCtx);
  const bar = (state.percentageUsed !== null && state.percentageUsed !== undefined)
    ? renderDoodleAsciiBar(state.percentageUsed)
    : '░'.repeat(20);
  const approxPrefix = state.isEstimated ? '~' : '';
  const isEnc = Boolean(state.isEncrypted);
  const isUnkLimit = Boolean(state.isUnknownLimit || state.level === 'UNKNOWN_LIMIT' || state.level === 'UNKNOWN');
  const formattedUsed = (state.tokensUsed !== null && state.tokensUsed !== undefined)
    ? `${approxPrefix}${state.tokensUsed.toLocaleString()}`
    : (isEnc ? 'ENCRYPTED' : 'NO DATA');
  const formattedRem = (state.remainingTokens !== null && state.remainingTokens !== undefined)
    ? `${approxPrefix}${state.remainingTokens.toLocaleString()} Tokens`
    : 'Unknown';
  const pctStr = (state.percentageUsed !== null && state.percentageUsed !== undefined)
    ? `${approxPrefix}${state.percentageUsed}%`
    : (isEnc ? 'ENCRYPTED' : (isUnkLimit ? 'UNKNOWN LIMIT' : 'NO DATA'));
  const updated = state.updatedAt || state.timestamp || new Date().toISOString();

  const breakdownStr = formatTokenBreakdown(state);
  const modelBase = state.modelName || 'unknown';
  const modelStr = state.modelLimitSource ? `${modelBase} (limit: ${state.modelLimitSource})` : modelBase;

  return `# ContextGuard ~ Doodle Dark Telemetry

\`\`\`
+-----------------------------------------------------------------------+
|  [ContextGuard]  ~ Doodle Dark Mode ~             [ 🔄 Refresh ]       |
+-----------------------------------------------------------------------+
|  Context   : [${bar}] ${pctStr} (${formattedUsed} / ${formattedMax})       |
|  Breakdown : ${breakdownStr}
|  Model     : ${modelStr}
+-----------------------------------------------------------------------+
|  Status    : ${state.badge}
|  Precision : ${state.precision}
|  Remaining : ${formattedRem}
|  Advice    : ${state.advice}
|  Session ID: ${state.conversationId}
+-----------------------------------------------------------------------+
|  Actions   : Run /contextguard refresh                                |
+-----------------------------------------------------------------------+
\`\`\`

> **Doodle Status Level**: \`${state.level}\`  
> **Last Updated**: \`${updated}\`  
`;
}

function generateDoodleHtml(state) {
  const maxCtx = state.maxContext !== undefined ? state.maxContext : null;
  const formattedMax = formatTokenLimit(maxCtx);
  const approxPrefix = state.isEstimated ? '~' : '';
  const isEnc = Boolean(state.isEncrypted);
  const isUnkLimit = Boolean(state.isUnknownLimit || state.level === 'UNKNOWN_LIMIT' || state.level === 'UNKNOWN');
  const formattedUsed = (state.tokensUsed !== null && state.tokensUsed !== undefined)
    ? `${approxPrefix}${state.tokensUsed.toLocaleString()}`
    : (isEnc ? 'ENCRYPTED' : 'NO DATA');
  const formattedRem = (state.remainingTokens !== null && state.remainingTokens !== undefined)
    ? `${approxPrefix}${state.remainingTokens.toLocaleString()} Tokens`
    : 'Unknown';
  const pctStr = (state.percentageUsed !== null && state.percentageUsed !== undefined)
    ? `${approxPrefix}${state.percentageUsed}%`
    : (isEnc ? 'ENCRYPTED' : (isUnkLimit ? 'UNKNOWN LIMIT' : 'NO DATA'));
  const barWidth = (state.percentageUsed !== null && state.percentageUsed !== undefined)
    ? Math.min(100, Math.max(0, state.percentageUsed))
    : 0;
  const updated = state.updatedAt || state.timestamp || new Date().toISOString();
  const hexColor = /^#[0-9a-fA-F]{3,8}$/.test(state.hexColor || '') ? state.hexColor : '#239B43';
  const breakdownStr = formatTokenBreakdown(state);
  const modelBase = state.modelName || 'unknown';
  const modelStr = state.modelLimitSource ? `${modelBase} (${state.modelLimitSource})` : modelBase;
  const convId = String(state.conversationId || 'active_session');
  const shortConvId = convId.length > 18 ? convId.substring(0, 18) + '...' : convId;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>ContextGuard - Doodle Dark UI</title>
  <style>
    body {
      background-color: #000000;
      color: #F0F0F0;
      font-family: 'Courier New', Courier, monospace;
      padding: 16px;
      margin: 0;
    }
    .doodle-card {
      border: 2px dashed #444;
      border-radius: 12px;
      padding: 20px;
      background-color: #0A0A0A;
      box-shadow: 0 4px 20px rgba(0,255,150,0.05);
      max-width: 550px;
      margin: 0 auto;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 2px dashed #333;
      padding-bottom: 12px;
      margin-bottom: 16px;
    }
    .title {
      font-size: 1.2rem;
      font-weight: bold;
      letter-spacing: 1px;
      color: #FFF;
    }
    .refresh-btn {
      background: #111;
      color: ${hexColor};
      border: 1.5px dashed ${hexColor};
      padding: 6px 12px;
      border-radius: 6px;
      font-family: inherit;
      cursor: pointer;
      font-size: 0.85rem;
      font-weight: bold;
      transition: all 0.2s ease;
    }
    .refresh-btn:hover {
      background: ${hexColor};
      color: #000;
    }
    .progress-container {
      margin: 18px 0;
    }
    .progress-label {
      display: flex;
      justify-content: space-between;
      font-size: 0.95rem;
      margin-bottom: 8px;
    }
    .bar-bg {
      background: #1A1A1A;
      border: 1.5px dashed #444;
      border-radius: 8px;
      height: 22px;
      overflow: hidden;
      position: relative;
    }
    .bar-fill {
      background: ${hexColor};
      height: 100%;
      width: ${barWidth}%;
      transition: width 0.4s ease;
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border: 1.5px solid ${hexColor};
      color: ${hexColor};
      border-radius: 6px;
      font-weight: bold;
      font-size: 0.85rem;
      margin-top: 6px;
    }
    .metrics-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin: 16px 0;
      font-size: 0.85rem;
      border-top: 1px dashed #333;
      padding-top: 14px;
    }
    .metric-item {
      background: #141414;
      padding: 8px 12px;
      border-radius: 6px;
      border: 1px solid #222;
    }
    .metric-title {
      color: #888;
      font-size: 0.75rem;
      margin-bottom: 4px;
    }
    .metric-value {
      font-weight: bold;
      color: #EEE;
    }
    .advice-box {
      background: #121212;
      border-left: 3px solid ${hexColor};
      padding: 10px 14px;
      font-size: 0.82rem;
      color: #CCC;
      margin-top: 14px;
      border-radius: 0 6px 6px 0;
    }
    .footer {
      margin-top: 16px;
      font-size: 0.75rem;
      color: #555;
      text-align: right;
    }
  </style>
</head>
<body>
  <div class="doodle-card">
    <div class="header">
      <div class="title">✏️ ContextGuard</div>
      <button class="refresh-btn" onclick="location.reload()">[ 🔄 Refresh ]</button>
    </div>

    <div class="progress-container">
      <div class="progress-label">
        <span>Context Usage</span>
        <span style="color: ${hexColor}; font-weight: bold;">${escapeHtml(pctStr)}</span>
      </div>
      <div class="bar-bg">
        <div class="bar-fill"></div>
      </div>
    </div>

    <div>
      <span class="badge">${escapeHtml(state.badge)}</span>
    </div>

    <div class="metrics-grid">
      <div class="metric-item">
        <div class="metric-title">TOKENS USED</div>
        <div class="metric-value">${escapeHtml(formattedUsed)} / ${escapeHtml(formattedMax)}</div>
      </div>
      <div class="metric-item">
        <div class="metric-title">REMAINING TOKENS</div>
        <div class="metric-value">${escapeHtml(formattedRem)}</div>
      </div>
      <div class="metric-item">
        <div class="metric-title">BREAKDOWN</div>
        <div class="metric-value" style="font-size:0.75rem;">${escapeHtml(breakdownStr)}</div>
      </div>
      <div class="metric-item">
        <div class="metric-title">MODEL</div>
        <div class="metric-value" style="font-size:0.75rem;">${escapeHtml(modelStr)}</div>
      </div>
      <div class="metric-item">
        <div class="metric-title">DATA PRECISION</div>
        <div class="metric-value">${escapeHtml(state.precision)}</div>
      </div>
      <div class="metric-item">
        <div class="metric-title">SESSION ID</div>
        <div class="metric-value" style="font-size:0.7rem;">${escapeHtml(shortConvId)}</div>
      </div>
    </div>

    <div class="advice-box">
      <strong>Recommendation:</strong> ${escapeHtml(state.advice)}
    </div>

    <div class="footer">
      Last Updated: ${escapeHtml(new Date(updated).toLocaleTimeString())}
    </div>
  </div>
</body>
</html>`;
}

function writeDoodleArtifacts(brainDir, state) {
  if (!brainDir || !fs.existsSync(brainDir)) return false;

  const mdPath = path.join(brainDir, 'context_guard_status.md');
  const htmlPath = path.join(brainDir, 'context_guard_status.html');

  try {
    fs.writeFileSync(mdPath, generateDoodleMarkdown(state), 'utf8');
    fs.writeFileSync(htmlPath, generateDoodleHtml(state), 'utf8');
    return { mdPath, htmlPath };
  } catch (e) {
    return false;
  }
}

module.exports = {
  renderDoodleAsciiBar,
  formatTokenLimit,
  formatTokenBreakdown,
  escapeHtml,
  generateDoodleMarkdown,
  generateDoodleHtml,
  writeDoodleArtifacts
};

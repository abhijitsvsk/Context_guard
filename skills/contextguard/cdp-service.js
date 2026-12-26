const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const engine = require('./engine.js');
const sessionWatcher = require('./session-watcher.js');
const modelRegistry = require('./model-registry.js');

const LOG_FILE = path.join(engine.CONFIG_DIR || path.join(__dirname, 'data'), 'cdp_service.log');
const LOCK_FILE = path.join(engine.CONFIG_DIR || path.join(__dirname, 'data'), 'cdp_service.pid');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    const dataDir = path.dirname(LOG_FILE);
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(LOG_FILE)) {
      const stats = fs.statSync(LOG_FILE);
      if (stats.size > 2 * 1024 * 1024) {
        try {
          const content = fs.readFileSync(LOG_FILE, 'utf8');
          const lines = content.split('\n');
          fs.writeFileSync(LOG_FILE, lines.slice(-500).join('\n') + '\n', 'utf8');
        } catch (e) {
          fs.writeFileSync(LOG_FILE, '', 'utf8');
        }
      }
    }
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (e) {}
  try {
    process.stdout.write(msg + '\n');
  } catch (e) {}
}

function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user/context
    return Boolean(err && err.code === 'EPERM');
  }
}

function acquireLock(lockPath = LOCK_FILE, pid = process.pid) {
  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, `${pid}\n`, 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return false;
      }
      try {
        const raw = fs.readFileSync(lockPath, 'utf8').trim();
        const existingPid = Number(raw);
        if (existingPid === pid) return true;
        if (isProcessAlive(existingPid)) {
          return false;
        }
        // Stale or corrupt lockfile: remove and retry atomic creation once
        fs.unlinkSync(lockPath);
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') {
          continue;
        }
        return false;
      }
    }
  }
  return false;
}

function releaseLock(lockPath = LOCK_FILE, pid = process.pid) {
  try {
    if (!fs.existsSync(lockPath)) return false;
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (Number(raw) === pid) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch (e) {}
  return false;
}

function formatPctLog(live) {
  if (live.percentageUsed !== null && live.percentageUsed !== undefined) {
    return `${live.percentageUsed}%`;
  }
  if (live.isEncrypted) return 'ENCRYPTED';
  if (live.level === 'UNKNOWN_LIMIT' || live.level === 'UNKNOWN') return 'UNKNOWN LIMIT';
  return 'NO DATA';
}

process.on('uncaughtException', (err) => {
  if (err && (err.code === 'EPIPE' || (err.message && err.message.includes('EPIPE')))) return;
  log(`[CDP Service] UNCAUGHT EXCEPTION: ${err.stack || err}`);
});

process.on('unhandledRejection', (reason) => {
  log(`[CDP Service] UNHANDLED REJECTION: ${reason && reason.stack ? reason.stack : reason}`);
});

class ContextGuardCDPService {
  constructor(opts = {}) {
    this.mode = 'DISCOVERING';
    this.currentChatId = null;
    this.ws = null;
    this.cdpPort = null;
    this.wsUrl = null;
    this.reconnectTimer = null;
    this.keepAliveInterval = null;
    this.livePollInterval = null;
    this.modelSyncInterval = null;
    this.lockWaitInterval = null;
    this.lastStatSig = null;
    this.lastUiSessionTouch = 0;
    this.pendingRetryTimers = [];
    this.discoveryLogged = false;
    this.hasLock = false;
    this.lockPath = opts.lockPath || LOCK_FILE;
    this.signalHandlersRegistered = false;
  }

  registerExitHandlers() {
    if (this.signalHandlersRegistered) return;
    this.signalHandlersRegistered = true;
    const cleanup = () => {
      if (this.hasLock) {
        releaseLock(this.lockPath, process.pid);
        this.hasLock = false;
      }
    };
    process.on('exit', cleanup);
    process.on('SIGINT', () => { cleanup(); process.exit(0); });
    process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  }

  async discoverCDPPort() {
    const priorityPorts = [this.cdpPort, 50270, 60152, 61009, 9229, 9222].filter(Boolean);
    for (const port of priorityPorts) {
      const target = await this.checkPortForAntigravity(port);
      if (target) return target;
    }

    try {
      const listeningPorts = await this.getListeningPorts();
      for (const port of listeningPorts) {
        if (!priorityPorts.includes(port)) {
          const target = await this.checkPortForAntigravity(port);
          if (target) return target;
        }
      }
    } catch (e) {}

    return null;
  }

  async checkPortForAntigravity(port) {
    try {
      const data = await this.httpGet(`http://127.0.0.1:${port}/json/list`, 800);
      const targets = JSON.parse(data);
      const pageTarget = targets.find((t) =>
        t.type === 'page' &&
        t.webSocketDebuggerUrl &&
        !t.url.includes('BatteryWidget') &&
        !t.url.includes('EBWebView') &&
        (t.url.includes('/c/') || t.url.includes('127.0.0.1') || (t.title && (t.title.includes('Antigravity') || t.title.includes('ContextGuard'))))
      );
      if (pageTarget) {
        this.cdpPort = port;
        return { port, wsUrl: pageTarget.webSocketDebuggerUrl, url: pageTarget.url };
      }
    } catch (e) {}
    return null;
  }

  getListeningPorts() {
    return new Promise((resolve) => {
      const cmd = `powershell -NoProfile -Command "$agPids = (Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue).Id; if ($agPids) { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $agPids -contains $_.OwningProcess } | Select-Object -ExpandProperty LocalPort -Unique | ConvertTo-Json } else { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort -Unique | ConvertTo-Json }"`;
      exec(cmd, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        try {
          let ports = JSON.parse(stdout.trim());
          if (typeof ports === 'number') ports = [ports];
          resolve(Array.isArray(ports) ? ports : []);
        } catch (e) {
          resolve([]);
        }
      });
    });
  }

  httpGet(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const req = http.get(url, { timeout: timeoutMs }, (res) => {
        let body = '';
        res.on('data', (chunk) => body += chunk);
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    });
  }

  scheduleReconnect(delayMs) {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.mode !== 'CDP_ACTIVE') {
        this.tryConnect();
      }
    }, delayMs);
  }

  closeCurrentSocket() {
    if (!this.ws) return;
    const old = this.ws;
    this.ws = null;
    try {
      old.onopen = null;
      old.onerror = null;
      old.onclose = null;
      old.onmessage = null;
      if (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING) {
        old.close();
      }
    } catch (e) {}
  }

  async start() {
    this.registerExitHandlers();

    if (!this.keepAliveInterval) {
      this.keepAliveInterval = setInterval(() => {}, 30000);
    }

    if (!acquireLock(this.lockPath, process.pid)) {
      log(`[CDP Service] Another live instance holds lock (${this.lockPath}); parking PID ${process.pid} to avoid restart loop.`);
      if (!this.lockWaitInterval) {
        this.lockWaitInterval = setInterval(() => {
          if (acquireLock(this.lockPath, process.pid)) {
            clearInterval(this.lockWaitInterval);
            this.lockWaitInterval = null;
            this.hasLock = true;
            this.beginActiveService();
          }
        }, 10000);
      }
      return;
    }

    this.hasLock = true;
    await this.beginActiveService();
  }

  async beginActiveService() {
    log(`[CDP Service] Starting persistent ContextGuard service (PID: ${process.pid})...`);

    if (!this.livePollInterval) {
      this.livePollInterval = setInterval(() => this.pollActiveTranscript(), 2000);
    }

    // Background model registry sync (non-blocking; runs if cache > 24h old and every 24h)
    this.triggerModelSyncIfNeeded({ reason: 'startup' });
    if (!this.modelSyncInterval) {
      this.modelSyncInterval = setInterval(() => {
        this.triggerModelSyncIfNeeded({ reason: 'scheduled' });
      }, modelRegistry.DEFAULT_SYNC_INTERVAL_MS);
    }

    await this.tryConnect();
  }

  triggerModelSyncIfNeeded(opts = {}) {
    if (!opts.missingModel && !modelRegistry.isCacheStale()) return;
    modelRegistry.syncModelRegistry({ missingModel: opts.missingModel }).then((res) => {
      if (res && res.ok && res.updated) {
        log(`[CDP Service] Model registry synced (${res.modelCount} models via ${(res.sources || []).join(', ')}).`);
        // Force refresh active badge if a newly discovered model just resolved
        if (this.mode === 'CDP_ACTIVE' && this.currentChatId && this.currentChatId !== 'active_session') {
          this.lastStatSig = null;
          this.pollActiveTranscript();
        }
      }
    }).catch(() => {});
  }

  pollActiveTranscript() {
    if (this.mode !== 'CDP_ACTIVE' || !this.currentChatId || this.currentChatId === 'active_session') return;
    try {
      const now = Date.now();
      if (now - this.lastUiSessionTouch > 60000) {
        engine.setActiveUISession(this.currentChatId);
        this.lastUiSessionTouch = now;
      }
      const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', this.currentChatId);
      const resolved = engine.resolveTranscriptFile(brainDir);
      if (!resolved) return;
      const stats = fs.statSync(resolved.path);
      const sig = `${this.currentChatId}:${resolved.path}:${stats.size}:${stats.mtimeMs}`;
      if (sig !== this.lastStatSig) {
        this.lastStatSig = sig;
        const live = engine.updateChatState(this.currentChatId, null, { transcriptPath: resolved.path });
        if (live.isUnknownLimit && live.modelName && live.modelName !== 'unknown') {
          this.triggerModelSyncIfNeeded({ missingModel: live.modelName });
        }
        this.updateDOMBadge(live);
      }
    } catch (e) {}
  }

  async tryConnect() {
    if (!this.discoveryLogged) {
      log('[CDP Service] Discovering Antigravity CDP debug port...');
      this.discoveryLogged = true;
    }
    const target = await this.discoverCDPPort();

    if (target) {
      log(`[CDP Service] CDP port discovered: ${target.port} (${target.wsUrl})`);
      this.wsUrl = target.wsUrl;
      const connected = await this.connectWebSocket(target.wsUrl);
      if (connected) {
        this.mode = 'CDP_ACTIVE';
        this.discoveryLogged = false;
        log('[CDP Service] Active Mode: CDP_ACTIVE with live polling & model registry');
        this.syncCurrentState(target.url);
        return;
      }
    }

    this.scheduleReconnect(15000);
  }

  connectWebSocket(wsUrl) {
    this.closeCurrentSocket();
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };

      try {
        const socket = new WebSocket(wsUrl);
        this.ws = socket;

        const timeout = setTimeout(() => {
          if (socket.readyState !== WebSocket.OPEN) {
            if (this.ws === socket) this.closeCurrentSocket();
            done(false);
          }
        }, 2500);

        socket.onopen = () => {
          clearTimeout(timeout);
          if (this.ws !== socket) {
            try { socket.close(); } catch (e) {}
            return done(false);
          }
          log('[CDP Service] WebSocket connected successfully.');
          this.setupCDPListeners(socket);
          this.sendCDP('Page.enable');
          this.sendCDP('Runtime.enable');
          this.sendCDP('Runtime.addBinding', { name: 'contextGuardTriggerRefresh' });
          done(true);
        };

        socket.onerror = (err) => {
          clearTimeout(timeout);
          if (this.ws === socket) {
            log(`[CDP Service] WebSocket error: ${(err && err.message) || 'Connection Error'}`);
          }
          done(false);
        };

        socket.onclose = () => {
          clearTimeout(timeout);
          if (this.ws !== socket) return;
          this.ws = null;
          log('[CDP Service] WebSocket closed.');
          this.mode = 'DISCOVERING';
          this.discoveryLogged = false;
          this.scheduleReconnect(4000);
          done(false);
        };
      } catch (e) {
        done(false);
      }
    });
  }

  sendCDP(method, params = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const msg = { id: Math.floor(Math.random() * 1000000), method, params };
      this.ws.send(JSON.stringify(msg));
    }
  }

  evalJS(expression) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const msg = {
        id: Math.floor(Math.random() * 1000000),
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true }
      };
      this.ws.send(JSON.stringify(msg));
    }
  }

  setupCDPListeners(socket) {
    const targetSocket = socket || this.ws;
    if (!targetSocket) return;

    targetSocket.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        const method = msg.method || '';
        const params = msg.params || {};

        if (method === 'Page.loadEventFired' || method === 'Page.domContentEventFired') {
          log(`[CDP Event] ${method} -> Re-injecting DOM overlay...`);
          this.injectDOMOverlay();
        } else if (method === 'Page.navigatedWithinDocument') {
          const url = params.url || '';
          log(`[CDP Event] Page.navigatedWithinDocument -> SPA Route Changed: ${url}`);
          this.syncCurrentState(url);
        } else if (method === 'Runtime.bindingCalled' && params.name === 'contextGuardTriggerRefresh') {
          log(`[CDP Service] Refresh button clicked in DOM overlay for session: ${params.payload || this.currentChatId}`);
          this.handleRefreshTrigger(params.payload || this.currentChatId);
        }
      } catch (e) {}
    };
  }

  handleRefreshTrigger(chatId) {
    try {
      let cid = chatId || this.currentChatId || process.env.ANTIGRAVITY_CONVERSATION_ID;
      let transcriptPath = null;
      if (!cid || cid === 'active_session') {
        const active = sessionWatcher.findActiveConversation();
        if (active && active.conversationId) {
          cid = active.conversationId;
          transcriptPath = active.transcriptPath;
        } else {
          cid = 'active_session';
        }
      } else {
        const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', cid);
        const resolved = engine.resolveTranscriptFile(brainDir);
        if (resolved) transcriptPath = resolved.path;
      }
      log(`[CDP Service] Manual refresh triggered from DOM overlay for session: ${cid}`);
      engine.setActiveUISession(cid);
      this.lastUiSessionTouch = Date.now();
      const live = engine.updateChatState(cid, null, { transcriptPath });
      if (live.isUnknownLimit && live.modelName && live.modelName !== 'unknown') {
        this.triggerModelSyncIfNeeded({ missingModel: live.modelName });
      }
      this.updateDOMBadge(live);

      const feedbackJs = `
        (function() {
          const btn = document.getElementById('contextguard-refresh-action-btn');
          if (btn) {
            btn.innerText = '✓ Refreshed!';
            btn.style.backgroundColor = '#0a2318';
            btn.style.borderColor = '#22C55E';
            btn.style.color = '#4ade80';
            setTimeout(function() {
              if (btn) {
                btn.innerText = '🔄 Refresh Telemetry';
                btn.style.backgroundColor = '#111111';
                btn.style.borderColor = '#22C55E';
                btn.style.color = '#4ade80';
                btn.style.opacity = '1';
              }
            }, 1500);
          }
        })()
      `;
      this.evalJS(feedbackJs);
    } catch (e) {
      log(`[CDP Service] Error in refresh trigger: ${e.message}`);
    }
  }

  syncCurrentState(targetUrl) {
    let chatId = null;
    if (targetUrl) {
      const match = targetUrl.match(/\/c\/([a-f0-9\-]+)/i);
      if (match) chatId = match[1];
    }

    if (!chatId) {
      const active = sessionWatcher.findActiveConversation();
      chatId = (active && active.conversationId) ? active.conversationId : (process.env.ANTIGRAVITY_CONVERSATION_ID || 'active_session');
    }

    if (this.pendingRetryTimers && this.pendingRetryTimers.length > 0) {
      this.pendingRetryTimers.forEach((t) => clearTimeout(t));
    }
    this.pendingRetryTimers = [];

    this.currentChatId = chatId;
    engine.setActiveUISession(chatId);
    this.lastUiSessionTouch = Date.now();

    const brainDir = chatId && chatId !== 'active_session'
      ? path.join(os.homedir(), '.gemini', 'antigravity', 'brain', chatId)
      : null;
    const resolved = brainDir ? engine.resolveTranscriptFile(brainDir) : null;
    const live = engine.updateChatState(chatId, null, { transcriptPath: resolved ? resolved.path : null });
    log(`[CDP Service] Fresh Telemetry updated for ${chatId.substring(0, 8)}... (${formatPctLog(live)})`);

    if (live.isUnknownLimit && live.modelName && live.modelName !== 'unknown') {
      this.triggerModelSyncIfNeeded({ missingModel: live.modelName });
    }

    // Collapse badge on navigation
    this.evalJS(`
      (function() {
        const badge = document.getElementById('contextguard-dom-badge');
        if (badge && badge.__isExpanded) {
          badge.__isExpanded = false;
          if (window.__cg_update_badge_view) window.__cg_update_badge_view();
        }
      })()
    `);

    this.updateDOMBadge(live);

    if (live.precision === 'no_data') {
      const retryDelays = [300, 1000, 3000, 5000];
      retryDelays.forEach((delayMs) => {
        const timer = setTimeout(() => {
          if (this.currentChatId === chatId) {
            const delayedLive = engine.updateChatState(chatId, null);
            if (delayedLive.precision !== 'no_data') {
              log(`[CDP Service] Progressive Retry Resolved (${delayMs}ms) for ${chatId.substring(0, 8)}... -> Updated to ${formatPctLog(delayedLive)} (${delayedLive.precision})`);
              this.updateDOMBadge(delayedLive);
            }
          }
        }, delayMs);
        this.pendingRetryTimers.push(timer);
      });
    }
  }

  injectDOMOverlay() {
    if (this.currentChatId && this.currentChatId !== 'active_session') {
      const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', this.currentChatId);
      const resolved = engine.resolveTranscriptFile(brainDir);
      const live = engine.updateChatState(this.currentChatId, null, { transcriptPath: resolved ? resolved.path : null });
      this.updateDOMBadge(live);
    } else {
      const active = sessionWatcher.findActiveConversation();
      if (active && active.conversationId) {
        this.currentChatId = active.conversationId;
        engine.setActiveUISession(active.conversationId);
        this.lastUiSessionTouch = Date.now();
        const live = engine.updateChatState(active.conversationId, null, { transcriptPath: active.transcriptPath });
        this.updateDOMBadge(live);
      } else {
        this.updateDOMBadge(engine.getLiveState());
      }
    }
  }

  updateDOMBadge(live) {
    const isEnc = Boolean(live.isEncrypted || live.level === 'ENCRYPTED');
    const isUnkLimit = Boolean(live.isUnknownLimit || live.level === 'UNKNOWN_LIMIT' || live.level === 'UNKNOWN');
    let textContent;

    if (isEnc) {
      textContent = `${live.badge}`;
    } else if (isUnkLimit && live.tokensUsed !== null && live.tokensUsed !== undefined) {
      textContent = `${live.tokensUsed.toLocaleString()} tok (${live.badge})`;
    } else if (isUnkLimit) {
      textContent = `${live.badge}`;
    } else {
      const isApprox = Boolean(live.isEstimated) || (live.precision && (live.precision.includes('ESTIMATED') || live.precision.includes('.pb') || live.precision.includes('Archive')));
      const prefix = isApprox ? '~' : '';
      const midTurnSuffix = live.isMidTurn ? ' ⏳' : '';
      const pctText = (live.percentageUsed !== null && live.percentageUsed !== undefined) ? `${prefix}${live.percentageUsed}%${midTurnSuffix}` : 'NO DATA';
      textContent = `${pctText} (${live.badge})`;
    }

    const hexColor = live.hexColor || live.colorHex || '#22C55E';
    const chatId = this.currentChatId || live.conversationId || 'active_session';
    const precisionText = live.precision || 'Telemetry';
    const modelBase = live.modelName || 'unknown';
    const limitSourceText = live.modelLimitSource ? `limit: ${live.modelLimitSource}` : 'limit: unset';
    const modelLine = `Model: ${modelBase} (${limitSourceText})`;

    const js = `
    (function() {
      let el = document.getElementById('contextguard-dom-badge');
      if (el && (!el.querySelector('#contextguard-badge-header') || !el.__cg_draggable || el.__cg_theme !== 'doodle_black_v4')) {
        el.remove();
        el = null;
      }
      if (!el) {
        el = document.createElement('div');
        el.id = 'contextguard-dom-badge';
        el.__isExpanded = false;
        el.__cg_draggable = true;
        el.__cg_theme = 'doodle_black_v4';

        el.style.position = 'fixed';
        el.style.zIndex = '999999';
        el.style.background = '#050505';
        el.style.fontFamily = "'Comic Neue', 'Chalkboard SE', 'Comic Sans MS', 'Segoe Print', cursive, sans-serif";
        el.style.fontSize = '12px';
        el.style.fontWeight = 'bold';
        el.style.letterSpacing = '0.5px';
        el.style.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.9), inset 0 0 10px rgba(255, 255, 255, 0.04)';
        el.style.userSelect = 'none';
        el.style.display = 'flex';
        el.style.flexDirection = 'column';
        el.style.overflow = 'hidden';
        el.style.transition = 'border-radius 0.15s ease';

        let savedPos = null;
        try {
          savedPos = JSON.parse(localStorage.getItem('contextguard_badge_pos') || 'null');
        } catch(e) {}

        if (savedPos && typeof savedPos.top === 'number' && typeof savedPos.left === 'number') {
          el.style.top = Math.max(0, Math.min(window.innerHeight - 30, savedPos.top)) + 'px';
          el.style.left = Math.max(0, Math.min(window.innerWidth - 60, savedPos.left)) + 'px';
          el.style.right = 'auto';
        } else {
          el.style.top = '6px';
          el.style.right = '260px';
        }

        el.style.setProperty('-webkit-app-region', 'no-drag', 'important');

        const header = document.createElement('div');
        header.id = 'contextguard-badge-header';
        header.title = 'Click to expand/collapse, drag to move';
        header.style.setProperty('-webkit-app-region', 'no-drag', 'important');
        header.style.padding = '5px 14px';
        header.style.display = 'flex';
        header.style.alignItems = 'center';
        header.style.justifyContent = 'space-between';
        header.style.gap = '8px';
        header.style.cursor = 'grab';
        header.style.whiteSpace = 'nowrap';
        header.style.fontFamily = "'Comic Neue', 'Chalkboard SE', 'Comic Sans MS', 'Segoe Print', cursive, sans-serif";
        header.style.textShadow = '0 0 2px rgba(255, 255, 255, 0.2)';

        const title = document.createElement('span');
        title.id = 'contextguard-badge-title';
        title.style.fontFamily = 'inherit';
        header.appendChild(title);

        const arrow = document.createElement('span');
        arrow.id = 'contextguard-badge-arrow';
        arrow.style.fontSize = '10px';
        arrow.style.opacity = '0.7';
        arrow.style.display = 'none';
        arrow.innerText = '▲';
        header.appendChild(arrow);

        const panel = document.createElement('div');
        panel.id = 'contextguard-badge-panel';
        panel.style.setProperty('-webkit-app-region', 'no-drag', 'important');
        panel.style.display = 'none';
        panel.style.flexDirection = 'column';
        panel.style.gap = '8px';
        panel.style.padding = '8px 14px 10px 14px';
        panel.style.background = '#090909';
        panel.style.borderTop = '1.5px dashed rgba(255, 255, 255, 0.2)';
        panel.style.fontFamily = "'Comic Neue', 'Chalkboard SE', 'Comic Sans MS', 'Segoe Print', cursive, sans-serif";

        const metaRow = document.createElement('div');
        metaRow.style.display = 'flex';
        metaRow.style.justifyContent = 'space-between';
        metaRow.style.gap = '12px';
        metaRow.style.fontSize = '11px';
        metaRow.style.color = '#A0A0A0';
        metaRow.style.fontFamily = "'Comic Neue', 'Chalkboard SE', 'Comic Sans MS', 'Segoe Print', cursive, sans-serif";
        metaRow.style.fontWeight = 'normal';
        metaRow.style.letterSpacing = '0.3px';

        const sessionLabel = document.createElement('span');
        sessionLabel.id = 'contextguard-badge-session';
        sessionLabel.style.fontFamily = 'inherit';
        metaRow.appendChild(sessionLabel);

        const precLabel = document.createElement('span');
        precLabel.id = 'contextguard-badge-prec';
        precLabel.style.fontFamily = 'inherit';
        metaRow.appendChild(precLabel);
        panel.appendChild(metaRow);

        const modelRow = document.createElement('div');
        modelRow.id = 'contextguard-badge-model';
        modelRow.style.fontSize = '11px';
        modelRow.style.color = '#C0C0C0';
        modelRow.style.fontWeight = 'normal';
        modelRow.style.letterSpacing = '0.3px';
        modelRow.style.fontFamily = "'Comic Neue', 'Chalkboard SE', 'Comic Sans MS', 'Segoe Print', cursive, sans-serif";
        panel.appendChild(modelRow);

        const btn = document.createElement('button');
        btn.id = 'contextguard-refresh-action-btn';
        btn.style.setProperty('-webkit-app-region', 'no-drag', 'important');
        btn.style.background = '#111111';
        btn.style.border = '1.5px dashed #22C55E';
        btn.style.color = '#4ade80';
        btn.style.borderRadius = '8px';
        btn.style.padding = '6px 14px';
        btn.style.fontSize = '12px';
        btn.style.fontFamily = "'Comic Neue', 'Chalkboard SE', 'Comic Sans MS', 'Segoe Print', cursive, sans-serif";
        btn.style.fontWeight = 'bold';
        btn.style.letterSpacing = '0.5px';
        btn.style.cursor = 'pointer';
        btn.style.display = 'flex';
        btn.style.alignItems = 'center';
        btn.style.justifyContent = 'center';
        btn.style.gap = '6px';
        btn.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.7)';
        btn.style.transition = 'all 0.2s ease';
        btn.innerText = '🔄 Refresh Telemetry';
        panel.appendChild(btn);

        el.appendChild(header);
        el.appendChild(panel);
        document.body.appendChild(el);

        let isDragging = false;
        let hasMoved = false;
        let startX = 0, startY = 0;
        let initialLeft = 0, initialTop = 0;

        header.addEventListener('mousedown', function(e) {
          if (e.button !== 0) return;
          e.preventDefault();
          isDragging = false;
          hasMoved = false;
          startX = e.clientX;
          startY = e.clientY;
          const rect = el.getBoundingClientRect();
          initialLeft = rect.left;
          initialTop = rect.top;

          function onMouseMove(e) {
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!hasMoved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
              hasMoved = true;
              isDragging = true;
              header.style.cursor = 'grabbing';
              document.body.style.userSelect = 'none';
            }
            if (isDragging) {
              const maxLeft = Math.max(0, window.innerWidth - (el.offsetWidth || 150));
              const maxTop = Math.max(0, window.innerHeight - (el.offsetHeight || 30));
              const curLeft = Math.max(0, Math.min(maxLeft, initialLeft + dx));
              const curTop = Math.max(0, Math.min(maxTop, initialTop + dy));
              el.style.left = curLeft + 'px';
              el.style.top = curTop + 'px';
              el.style.right = 'auto';
            }
          }

          function onMouseUp() {
            document.removeEventListener('mousemove', onMouseMove, true);
            document.removeEventListener('mouseup', onMouseUp, true);
            window.removeEventListener('mouseup', onMouseUp, true);
            header.style.cursor = 'grab';
            document.body.style.userSelect = '';
            if (hasMoved) {
              el.__justDragged = true;
              setTimeout(function() { el.__justDragged = false; }, 200);
              try {
                const rect = el.getBoundingClientRect();
                localStorage.setItem('contextguard_badge_pos', JSON.stringify({ top: Math.round(rect.top), left: Math.round(rect.left) }));
              } catch(e) {}
            }
          }

          document.addEventListener('mousemove', onMouseMove, true);
          document.addEventListener('mouseup', onMouseUp, true);
          window.addEventListener('mouseup', onMouseUp, true);
        });

        header.addEventListener('click', function(e) {
          e.stopPropagation();
          if (el.__justDragged) {
            el.__justDragged = false;
            return;
          }
          el.__isExpanded = !el.__isExpanded;
          updateView();
        });

        panel.addEventListener('mousedown', function(e) { e.stopPropagation(); });
        panel.addEventListener('click', function(e) { e.stopPropagation(); });

        btn.addEventListener('click', function(e) {
          e.stopPropagation();
          const cid = el.getAttribute('data-chat-id') || '';
          btn.innerText = '⏳ Refreshing...';
          btn.style.opacity = '0.7';
          if (window.contextGuardTriggerRefresh) {
            window.contextGuardTriggerRefresh(cid);
          }
        });
      }

      const curT = parseInt(el.style.top, 10);
      if (isNaN(curT) || curT < 0) {
        el.style.top = '6px';
        el.style.right = '260px';
        el.style.left = 'auto';
      }

      el.setAttribute('data-chat-id', ${JSON.stringify(String(chatId))});
      el.style.borderColor = ${JSON.stringify(String(hexColor))};
      el.style.color = ${JSON.stringify(String(hexColor))};
      el.style.border = ${JSON.stringify('2px dashed ' + String(hexColor))};

      const titleEl = document.getElementById('contextguard-badge-title');
      if (titleEl) {
        titleEl.innerText = ${JSON.stringify('♡ ContextGuard: ' + String(textContent))};
        titleEl.style.color = ${JSON.stringify(String(hexColor))};
      }

      const sessionEl = document.getElementById('contextguard-badge-session');
      if (sessionEl) sessionEl.innerText = ${JSON.stringify('Session: ' + String(chatId).substring(0, 10) + '...')};

      const precEl = document.getElementById('contextguard-badge-prec');
      if (precEl) precEl.innerText = ${JSON.stringify(String(precisionText))};

      const modelEl = document.getElementById('contextguard-badge-model');
      if (modelEl) modelEl.innerText = ${JSON.stringify(String(modelLine))};

      function updateView() {
        const b = document.getElementById('contextguard-dom-badge');
        if (!b) return;
        const isExp = !!b.__isExpanded;
        b.style.borderRadius = isExp ? '12px' : '9999px';
        const panelEl = document.getElementById('contextguard-badge-panel');
        if (panelEl) panelEl.style.display = isExp ? 'flex' : 'none';
        const arrowEl = document.getElementById('contextguard-badge-arrow');
        if (arrowEl) arrowEl.style.display = isExp ? 'inline' : 'none';

        if (isExp && b.style.left && b.style.left !== 'auto') {
          const rect = b.getBoundingClientRect();
          if (rect.right > window.innerWidth) {
            b.style.left = Math.max(0, window.innerWidth - rect.width - 10) + 'px';
          }
          if (rect.bottom > window.innerHeight) {
            b.style.top = Math.max(0, window.innerHeight - rect.height - 10) + 'px';
          }
        }
      }

      if (window.__cg_doc_click_handler) {
        document.removeEventListener('click', window.__cg_doc_click_handler, true);
        document.removeEventListener('click', window.__cg_doc_click_handler, false);
      }
      window.__cg_doc_click_handler = function(e) {
        const b = document.getElementById('contextguard-dom-badge');
        if (b && b.__justDragged) return;
        if (b && !b.contains(e.target)) {
          const panel = document.getElementById('contextguard-badge-panel');
          if (b.__isExpanded || (panel && panel.style.display !== 'none')) {
            b.__isExpanded = false;
            updateView();
          }
        }
      };
      document.addEventListener('click', window.__cg_doc_click_handler, true);

      window.__cg_update_badge_view = updateView;
      updateView();
    })()
    `;
    this.evalJS(js);
  }
}

if (require.main === module) {
  const service = new ContextGuardCDPService();
  service.start();
}

ContextGuardCDPService.acquireLock = acquireLock;
ContextGuardCDPService.releaseLock = releaseLock;
ContextGuardCDPService.isProcessAlive = isProcessAlive;
ContextGuardCDPService.formatPctLog = formatPctLog;
module.exports = ContextGuardCDPService;

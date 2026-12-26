const fs = require('fs');
const path = require('path');

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch (e) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function writeJsonAtomic(filePath, data, opts = {}) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const json = JSON.stringify(data, null, 2);
  const rand = Math.random().toString(36).slice(2, 10);
  const tmpPath = `${filePath}.${process.pid}.${rand}.tmp`;
  const maxRetries = opts.retries || 5;

  try {
    fs.writeFileSync(tmpPath, json, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return { ok: true };
      } catch (err) {
        lastErr = err;
        const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!retryable || attempt === maxRetries - 1) break;
        sleepSync(15 * (attempt + 1));
      }
    }
    return { ok: false, error: lastErr };
  } catch (err) {
    return { ok: false, error: err };
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (e) {}
  }
}

function readJsonSafe(filePath, fallback = null, opts = {}) {
  const maxRetries = opts.retries || 3;
  let lastErr = null;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw);
      return { ok: true, exists: true, data };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: true, exists: false, data: fallback };
      }
      lastErr = err;
      if (attempt < maxRetries - 1) {
        sleepSync(10 * (attempt + 1));
      }
    }
  }

  return { ok: false, exists: true, data: fallback, error: lastErr };
}

module.exports = {
  writeJsonAtomic,
  readJsonSafe,
  sleepSync
};

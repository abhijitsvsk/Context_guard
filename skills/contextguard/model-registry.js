const fs = require('fs');
const path = require('path');
const os = require('os');
const { writeJsonAtomic, readJsonSafe } = require('./atomic-fs.js');

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'contextguard', 'skills', 'contextguard', 'data');
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const MODELS_DEV_URL = 'https://models.dev/api.json';

const MIN_VALID_LIMIT = 4096;
const MAX_VALID_LIMIT = 10000000;
const DEFAULT_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const UNKNOWN_SYNC_COOLDOWN_MS = 10 * 60 * 1000;      // 10 minutes per model
const FETCH_TIMEOUT_MS = 5000;

const FIRST_PARTY_PROVIDERS = [
  'google',
  'anthropic',
  'openai',
  'xai',
  'x-ai',
  'deepseek',
  'mistral',
  'meta',
  'qwen',
  'cohere'
];

const EFFORT_SUFFIXES = [
  '-extra-high',
  '-xhigh',
  '-extra',
  '-high',
  '-medium',
  '-low',
  '-tiered',
  '-thinking',
  '-latest'
];

const OVERRIDES_PATH = path.join(__dirname, 'models.overrides.json');
const SEED_PATH = path.join(__dirname, 'models.seed.json');

function getDataDir() {
  return process.env.CONTEXTGUARD_DATA_DIR || DEFAULT_DATA_DIR;
}

function getPaths() {
  const dataDir = getDataDir();
  return {
    dataDir,
    userPath: path.join(dataDir, 'models.user.json'),
    cachePath: path.join(dataDir, 'models.cache.json'),
    unknownPath: path.join(dataDir, 'unknown_models.json'),
    overridesPath: OVERRIDES_PATH,
    seedPath: SEED_PATH
  };
}

function isValidLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= MIN_VALID_LIMIT && value <= MAX_VALID_LIMIT;
}

function cleanBaseId(rawName) {
  if (!rawName || typeof rawName !== 'string') return '';
  let s = rawName.trim().toLowerCase();
  if (!s || s === 'unknown') return '';
  // Strip leading ~ and provider prefixes like google/, anthropic/, openrouter/google/
  s = s.replace(/^~+/, '');
  while (s.includes('/')) {
    s = s.slice(s.indexOf('/') + 1).replace(/^~+/, '');
  }
  // Strip trailing routing tags like :batch, :free, :extended
  const colonIdx = s.indexOf(':');
  if (colonIdx > 0) {
    s = s.slice(0, colonIdx);
  }
  return s.trim();
}

function addDotDashVariants(list, id) {
  if (!id) return;
  if (!list.includes(id)) list.push(id);
  const dashed = id.replace(/\./g, '-');
  if (dashed && !list.includes(dashed)) list.push(dashed);
  const dotted = id.replace(/(\d)-(\d)/g, '$1.$2');
  if (dotted && !list.includes(dotted)) list.push(dotted);
}

function getModelCandidates(rawName) {
  const base = cleanBaseId(rawName);
  if (!base) return { exact: [], stripped: [] };

  const exact = [];
  addDotDashVariants(exact, base);

  const stripped = [];
  let current = base;
  let changed = true;
  let guard = 0;
  while (changed && guard < 6) {
    changed = false;
    guard++;
    for (const suffix of EFFORT_SUFFIXES) {
      if (current.endsWith(suffix) && current.length > suffix.length + 2) {
        current = current.slice(0, -suffix.length);
        addDotDashVariants(stripped, current);
        changed = true;
        break;
      }
    }
  }

  return {
    exact,
    stripped: stripped.filter((c) => !exact.includes(c))
  };
}

function normalizeModelName(rawName) {
  const { exact, stripped } = getModelCandidates(rawName);
  if (stripped.length > 0) return stripped[stripped.length - 1].replace(/\./g, '-');
  if (exact.length > 0) return exact[0];
  return '';
}

const fileCache = new Map();

function loadJsonMap(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.parsed;
    }
    const res = readJsonSafe(filePath, null, { retries: 2 });
    if (res.ok && res.exists && res.data && typeof res.data === 'object') {
      const modelsObj = (res.data.models && typeof res.data.models === 'object') ? res.data.models : res.data;
      const normalized = {};
      for (const [k, v] of Object.entries(modelsObj)) {
        if (k.startsWith('_')) continue;
        const limit = (typeof v === 'object' && v !== null) ? Number(v.limit || v.context) : Number(v);
        if (isValidLimit(limit)) {
          const cleanKey = cleanBaseId(k);
          if (cleanKey) {
            normalized[cleanKey] = {
              limit,
              source: (typeof v === 'object' && v && v.source) ? v.source : null
            };
          }
        }
      }
      const parsed = { raw: res.data, models: normalized };
      fileCache.set(filePath, { mtimeMs: stat.mtimeMs, parsed });
      return parsed;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      fileCache.delete(filePath);
    }
  }
  return { raw: null, models: {} };
}

function lookupInMap(mapObj, candidates, defaultSource) {
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(mapObj, key)) {
      const entry = mapObj[key];
      if (entry && isValidLimit(entry.limit)) {
        return {
          limit: entry.limit,
          source: entry.source || defaultSource,
          matchedKey: key
        };
      }
    }
  }
  return null;
}

function resolveModelLimit(modelName, runtimeLimit = null) {
  const normalizedName = normalizeModelName(modelName);
  if (isValidLimit(runtimeLimit)) {
    return { limit: runtimeLimit, source: 'runtime', normalizedName: normalizedName || cleanBaseId(modelName) };
  }

  const { exact, stripped } = getModelCandidates(modelName);
  if (exact.length === 0) {
    return { limit: null, source: null, normalizedName: '' };
  }

  const paths = getPaths();
  const tiers = [
    { data: loadJsonMap(paths.userPath).models, defaultSource: 'user' },
    { data: loadJsonMap(paths.overridesPath).models, defaultSource: 'platform' },
    { data: loadJsonMap(paths.cachePath).models, defaultSource: 'registry' },
    { data: loadJsonMap(paths.seedPath).models, defaultSource: 'seed' }
  ];

  // Step 1: exact match across priority tiers
  for (const tier of tiers) {
    const hit = lookupInMap(tier.data, exact, tier.defaultSource);
    if (hit) {
      return { limit: hit.limit, source: hit.source, normalizedName: hit.matchedKey };
    }
  }

  // Step 2: effort/tier-stripped match across priority tiers (only when exact missed)
  if (stripped.length > 0) {
    for (const tier of tiers) {
      const hit = lookupInMap(tier.data, stripped, tier.defaultSource);
      if (hit) {
        return { limit: hit.limit, source: hit.source, normalizedName: hit.matchedKey };
      }
    }
  }

  return { limit: null, source: null, normalizedName: normalizedName || exact[0] };
}

function recordUnknownModel(modelName) {
  const clean = cleanBaseId(modelName);
  if (!clean) return false;
  const { unknownPath } = getPaths();
  const existingRes = readJsonSafe(unknownPath, {}, { retries: 2 });
  if (!existingRes.ok) return false;
  const record = (existingRes.data && typeof existingRes.data === 'object') ? existingRes.data : {};
  const now = new Date().toISOString();
  const prev = record[clean];
  record[clean] = {
    modelName: String(modelName).trim(),
    normalizedName: normalizeModelName(modelName),
    firstSeen: (prev && prev.firstSeen) ? prev.firstSeen : now,
    lastSeen: now,
    seenCount: (prev && prev.seenCount ? prev.seenCount : 0) + 1
  };
  return writeJsonAtomic(unknownPath, record).ok;
}

function setUserModelLimit(modelName, limit) {
  const clean = cleanBaseId(modelName);
  const num = Number(limit);
  if (!clean) throw new Error(`Invalid model name: ${modelName}`);
  if (!isValidLimit(num)) throw new Error(`Invalid context limit (${limit}). Must be an integer between ${MIN_VALID_LIMIT} and ${MAX_VALID_LIMIT}.`);

  const { userPath, unknownPath } = getPaths();
  const existingRes = readJsonSafe(userPath, { models: {} }, { retries: 2 });
  if (!existingRes.ok) throw new Error('Failed to read existing models.user.json');

  const data = (existingRes.data && typeof existingRes.data === 'object') ? existingRes.data : { models: {} };
  if (!data.models || typeof data.models !== 'object') data.models = {};
  data.models[clean] = num;
  data.updatedAt = new Date().toISOString();

  const writeRes = writeJsonAtomic(userPath, data);
  if (!writeRes.ok) throw new Error(`Failed to write models.user.json: ${writeRes.error && writeRes.error.message}`);
  fileCache.delete(userPath);

  // Clean from unknown_models.json if present
  try {
    const unk = readJsonSafe(unknownPath, {}, { retries: 1 });
    if (unk.ok && unk.exists && unk.data && unk.data[clean]) {
      delete unk.data[clean];
      writeJsonAtomic(unknownPath, unk.data);
    }
  } catch (e) {}

  return { model: clean, limit: num, path: userPath };
}

function parseOpenRouterModels(payload) {
  const out = {};
  const list = payload && Array.isArray(payload.data) ? payload.data : [];
  for (const item of list) {
    if (!item || typeof item.id !== 'string') continue;
    const limit = Number(item.context_length);
    if (!isValidLimit(limit)) continue;
    const key = cleanBaseId(item.id);
    if (!key) continue;
    // Prefer non-batch / non-alias direct IDs over :batch / ~latest
    const isDirect = !item.id.includes(':') && !item.id.startsWith('~');
    if (!Object.prototype.hasOwnProperty.call(out, key) || isDirect) {
      out[key] = { limit, source: 'openrouter' };
    }
  }
  return out;
}

function parseModelsDevPayload(payload) {
  const out = {};
  if (!payload || typeof payload !== 'object') return out;

  const providerKeys = Object.keys(payload);
  const firstParty = providerKeys.filter((p) => FIRST_PARTY_PROVIDERS.includes(p.toLowerCase()));
  const others = providerKeys.filter((p) => !FIRST_PARTY_PROVIDERS.includes(p.toLowerCase()) && p.toLowerCase() !== 'openrouter');

  const ingestProvider = (providerId, canOverwrite) => {
    const provider = payload[providerId];
    const models = provider && provider.models && typeof provider.models === 'object' ? provider.models : null;
    if (!models) return;
    for (const [modelId, meta] of Object.entries(models)) {
      const limit = Number(meta && meta.limit ? meta.limit.context : null);
      if (!isValidLimit(limit)) continue;
      const key = cleanBaseId(modelId);
      if (!key) continue;
      if (canOverwrite || !Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = { limit, source: 'models.dev', firstParty: Boolean(canOverwrite) };
      }
    }
  };

  // Non-first-party first (lowest priority), then first-party overwrites with canonical lab caps
  for (const p of others) ingestProvider(p, false);
  for (const p of firstParty) ingestProvider(p, true);
  return out;
}

function hasModelInNormalized(modelsMap, rawName) {
  if (!rawName) return true;
  const { exact, stripped } = getModelCandidates(rawName);
  return Boolean(lookupInMap(modelsMap, exact, 'registry') || lookupInMap(modelsMap, stripped, 'registry'));
}

function isCacheStale(maxAgeMs = DEFAULT_SYNC_INTERVAL_MS) {
  const { cachePath } = getPaths();
  const res = readJsonSafe(cachePath, null, { retries: 1 });
  if (!res.ok || !res.exists || !res.data || !res.data.updatedAt) return true;
  const age = Date.now() - Date.parse(res.data.updatedAt);
  return !Number.isFinite(age) || age >= maxAgeMs;
}

const syncCooldowns = new Map();
let activeSyncPromise = null;

async function fetchJsonWithEtag(url, etag, fetchImpl) {
  const headers = { 'Accept': 'application/json', 'Accept-Encoding': 'gzip, deflate, br' };
  if (etag) headers['If-None-Match'] = etag;
  const res = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (res.status === 304) {
    return { status: 304, etag: res.headers.get('etag') || etag, data: null };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  const data = await res.json();
  return { status: 200, etag: res.headers.get('etag') || null, data };
}

async function syncModelRegistry(opts = {}) {
  if (activeSyncPromise && !opts.force) return activeSyncPromise;

  const missingModel = opts.missingModel ? cleanBaseId(opts.missingModel) : null;
  if (missingModel && !opts.force) {
    const lastTry = syncCooldowns.get(missingModel) || 0;
    if (Date.now() - lastTry < UNKNOWN_SYNC_COOLDOWN_MS) {
      return { skipped: true, reason: 'cooldown' };
    }
    syncCooldowns.set(missingModel, Date.now());
  }

  const fetchImpl = opts.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch unavailable' };
  }

  const run = async () => {
    const { cachePath } = getPaths();
    const existingRes = readJsonSafe(cachePath, { updatedAt: null, etags: {}, models: {} }, { retries: 2 });
    const prevCache = (existingRes.ok && existingRes.data && typeof existingRes.data === 'object')
      ? existingRes.data
      : { updatedAt: null, etags: {}, models: {} };
    const mergedModels = { ...(prevCache.models && typeof prevCache.models === 'object' ? prevCache.models : {}) };
    const nextEtags = { ...(prevCache.etags && typeof prevCache.etags === 'object' ? prevCache.etags : {}) };
    const sourcesUsed = [];
    const errors = [];
    let updatedAny = false;

    // 1. Primary: OpenRouter (compact ~937 KB)
    try {
      const orRes = await fetchJsonWithEtag(OPENROUTER_URL, opts.force ? null : nextEtags.openrouter, fetchImpl);
      if (orRes.status === 304) {
        sourcesUsed.push('openrouter:304');
      } else {
        const parsed = parseOpenRouterModels(orRes.data);
        const count = Object.keys(parsed).length;
        if (count > 0) {
          for (const [k, v] of Object.entries(parsed)) {
            mergedModels[k] = v;
          }
          if (orRes.etag) nextEtags.openrouter = orRes.etag;
          sourcesUsed.push(`openrouter:${count}`);
          updatedAny = true;
        }
      }
    } catch (err) {
      errors.push(`openrouter: ${err.message}`);
    }

    // 2. Secondary: models.dev (only if primary failed, forced, or missingModel still unresolved)
    const needModelsDev = Boolean(
      opts.forceModelsDev ||
      (errors.length > 0) ||
      (missingModel && !hasModelInNormalized(mergedModels, missingModel)) ||
      (Object.keys(mergedModels).length === 0)
    );

    if (needModelsDev) {
      try {
        const mdRes = await fetchJsonWithEtag(MODELS_DEV_URL, opts.force ? null : nextEtags.modelsDev, fetchImpl);
        if (mdRes.status === 304) {
          sourcesUsed.push('models.dev:304');
        } else {
          const parsed = parseModelsDevPayload(mdRes.data);
          const count = Object.keys(parsed).length;
          if (count > 0) {
            // Canonical models.dev first-party entries upgrade OpenRouter; non-first-party only fill gaps
            for (const [k, v] of Object.entries(parsed)) {
              const cleanEntry = { limit: v.limit, source: v.source };
              if (!Object.prototype.hasOwnProperty.call(mergedModels, k) || v.firstParty) {
                mergedModels[k] = cleanEntry;
              }
            }
            if (mdRes.etag) nextEtags.modelsDev = mdRes.etag;
            sourcesUsed.push(`models.dev:${count}`);
            updatedAny = true;
          }
        }
      } catch (err) {
        errors.push(`models.dev: ${err.message}`);
      }
    }

    if (updatedAny || sourcesUsed.some((s) => s.endsWith(':304'))) {
      const nextCache = {
        updatedAt: new Date().toISOString(),
        etags: nextEtags,
        sources: sourcesUsed,
        modelCount: Object.keys(mergedModels).length,
        models: mergedModels
      };
      const wr = writeJsonAtomic(cachePath, nextCache);
      if (wr.ok) fileCache.delete(cachePath);
      return {
        ok: true,
        updated: updatedAny,
        sources: sourcesUsed,
        modelCount: nextCache.modelCount,
        errors,
        path: cachePath
      };
    }

    return {
      ok: false,
      updated: false,
      sources: sourcesUsed,
      modelCount: Object.keys(mergedModels).length,
      errors
    };
  };

  activeSyncPromise = run().finally(() => { activeSyncPromise = null; });
  return activeSyncPromise;
}

module.exports = {
  OPENROUTER_URL,
  MODELS_DEV_URL,
  DEFAULT_SYNC_INTERVAL_MS,
  UNKNOWN_SYNC_COOLDOWN_MS,
  isValidLimit,
  cleanBaseId,
  getModelCandidates,
  normalizeModelName,
  resolveModelLimit,
  recordUnknownModel,
  setUserModelLimit,
  parseOpenRouterModels,
  parseModelsDevPayload,
  isCacheStale,
  syncModelRegistry,
  getPaths,
  _clearCachesForTest: () => { fileCache.clear(); syncCooldowns.clear(); }
};

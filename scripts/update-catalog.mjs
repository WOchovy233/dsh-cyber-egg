import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogPath = path.join(root, 'catalog.json');
const args = process.argv.slice(2);
const force = args.includes('--force');
const ageIndex = args.indexOf('--min-age-days');
const minAgeDays = ageIndex >= 0 ? Number(args[ageIndex + 1]) || 1 : null;
const now = new Date();
const nowIso = now.toISOString();
const doc = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
const lastAuto = Date.parse(doc.autoCheckAt || 0);

// Default cadence: every day at 08:00 Beijing time (UTC 00:00). The boundary
// does not depend on the runner's local timezone.
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
function nextBeijingRefreshAt(fromMs) {
  const shifted = new Date(fromMs + BEIJING_OFFSET_MS);
  const boundary =
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 8, 0, 0, 0) - BEIJING_OFFSET_MS;
  return boundary > fromMs ? boundary : boundary + 24 * 60 * 60 * 1000;
}
const dueAt = minAgeDays === null
  ? (lastAuto ? nextBeijingRefreshAt(lastAuto) : 0)
  : lastAuto + minAgeDays * 86400000;
if (!force && lastAuto && now.getTime() < dueAt) {
  console.log('catalog auto-check skipped; next due', new Date(dueAt).toISOString(), '(daily 08:00 Beijing time)');
  process.exit(0);
}

function zeroPrice(value) {
  if (value === 0) return true;
  return typeof value === 'string' && value.trim() !== '' && Number(value) === 0;
}

function isFreeModel(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.isFree === true) return true;
  const id = String(row.id || row.name || '').toLowerCase();
  if (/:free$|\/free$|-free$/.test(id)) return true;
  const pricing = row.pricing;
  if (!pricing || typeof pricing !== 'object') return false;
  // OpenRouter uses prompt/completion; several gateways use input/output.
  return (zeroPrice(pricing.prompt) && zeroPrice(pricing.completion))
    || (zeroPrice(pricing.input) && zeroPrice(pricing.output));
}

async function probeOnce(source) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  const checkedAt = new Date().toISOString();
  try {
    const url = String(source.baseURL || '').replace(/\/+$/, '') + '/models';
    const response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-cyber-egg-catalog/1.0' },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (response.status === 401 || response.status === 403) {
      return { checkedAt, status: 'auth-required', httpStatus: response.status, modelCount: 0, freeModelCount: 0 };
    }
    const body = await response.text();
    if (!response.ok) {
      // Some gateways (Huawei ModelArts MaaS returns 400) answer with an explicit
      // Authorization error when no Bearer token is supplied.
      const authHint = /authorization|bearer|unauthori[sz]ed|authentication required|missing (api )?key/i.test(body.slice(0, 600));
      return {
        checkedAt,
        status: response.status === 400 && authHint ? 'auth-required' : 'http-error',
        httpStatus: response.status,
        modelCount: 0,
        freeModelCount: 0,
      };
    }
    let payload = null;
    try {
      payload = JSON.parse(body);
    } catch {
      // Some gateways (GitHub Models does this) answer 200 with a tiny plain-text
      // acknowledgement instead of JSON when the request carries no key: the
      // endpoint is alive, but the model list needs authentication.
      const ack = /^[\s"'`]*(ok|unauthorized|authentication required|missing token)\b/i.test(body.slice(0, 200));
      return { checkedAt, status: ack ? 'auth-required' : 'invalid', httpStatus: response.status, modelCount: 0, freeModelCount: 0 };
    }
    const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
    return {
      checkedAt,
      status: 'ok',
      httpStatus: response.status,
      modelCount: rows.length,
      freeModelCount: rows.filter(isFreeModel).length,
    };
  } catch {
    return { checkedAt, status: 'unreachable', httpStatus: 0, modelCount: 0, freeModelCount: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// Slow or flaky gateways (Vercel AI Gateway in particular) can hit transient
// connect timeouts; two retries keep the daily probe snapshot accurate.
async function probe(source) {
  let result = await probeOnce(source);
  if (result.status === 'unreachable') {
    await new Promise(resolve => setTimeout(resolve, 1200));
    result = await probeOnce(source);
  }
  return result;
}

const sources = await Promise.all(
  (Array.isArray(doc.sources) ? doc.sources : []).map(async source => ({ ...source, probe: await probe(source) })),
);
const stable = value => JSON.stringify({
  status: value?.status || '',
  httpStatus: Number(value?.httpStatus) || 0,
  modelCount: Number(value?.modelCount) || 0,
  freeModelCount: Number(value?.freeModelCount) || 0,
});
const oldSources = Array.isArray(doc.sources) ? doc.sources : [];
const changed = sources.length !== oldSources.length || sources.some((source, index) => stable(source.probe) !== stable(oldSources[index]?.probe));
let version = String(doc.version || '');
if (changed) {
  const day = nowIso.slice(0, 10).replaceAll('-', '.');
  const match = /^(\d{4}\.\d{2}\.\d{2})\.(\d+)$/.exec(version);
  version = match && match[1] === day ? day + '.' + (Number(match[2]) + 1) : day + '.1';
}
const next = {
  ...doc,
  schema: 1,
  version,
  updatedAt: changed ? nowIso : String(doc.updatedAt || nowIso),
  autoCheckAt: nowIso,
  sources,
};
delete next.catalogSignature;
delete next.signature;
fs.writeFileSync(catalogPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
console.log('catalog probed', version, changed ? '(content changed)' : '(status only)', sources.length, 'sources');

import {
  SUPPORTED_PERCENTILES,
  resolveLinkedNodePricing,
} from './model.mjs';

export const SHARED_SCENARIO_VERSION = 3;
export const SHARED_SCENARIO_HASH_PREFIX = '#v=';
export const COMPRESSED_SCENARIO_HASH_PREFIX = '#z=';
export const LEGACY_SCENARIO_HASH_PREFIX = '#scenario=';
export const MAX_SHARED_URL_LENGTH = 8000;
export const COMPRESSION_THRESHOLD = 180;
const MAX_DECOMPRESSED_BYTES = 64_000;

export const DEFAULT_SCENARIO_VALUES = Object.freeze({
  tol: '150',
  serviceModelKind: 'uniform',
  tmin: '30',
  tmax: '90',
  workloadMix: '标准任务,30,50\n复杂任务,90,50',
  empiricalSamples: '30 40 50 60 70 80 90',
  daily: '5000',
  peakHrs: '6',
  share: '60',
  rate: '500',
  unit: '3600',
  arrivalPattern: '1',
  arrivalCv: '1',
  peakFactor: '1',
  maxUtilization: '0.8',
  redundancy: '1',
  resourcesPerNode: '8',
  resourcesPerSlot: '1',
  simulationSeed: '20260821',
  warmupTasks: '2000',
  measuredTasks: '8000',
  repetitions: '5',
});

export const DEFAULT_SCENARIO_PERCENTILE = 0.95;
export const DEFAULT_SCENARIO_TRAFFIC_MODE = 'derive';

const COMMON_LEGACY_VALUE_IDS = Object.freeze([
  'tol',
  'serviceModelKind',
  'tmin',
  'tmax',
  'workloadMix',
  'empiricalSamples',
  'daily',
  'peakHrs',
  'share',
  'rate',
  'unit',
  'arrivalPattern',
  'arrivalCv',
  'peakFactor',
  'maxUtilization',
  'redundancy',
  'simulationSeed',
  'warmupTasks',
  'measuredTasks',
  'repetitions',
]);

export const SHARED_SCENARIO_VALUE_IDS = Object.freeze([
  ...COMMON_LEGACY_VALUE_IDS,
  'resourcesPerNode',
  'resourcesPerSlot',
]);

const ALLOWED_TRAFFIC_MODES = Object.freeze(['derive', 'direct']);

const ALLOWED_ENUM_VALUES = Object.freeze({
  serviceModelKind: ['uniform', 'mix', 'empirical'],
  unit: ['3600', '60', '1'],
  arrivalPattern: ['0.5', '1', '1.5', '2', 'custom'],
  peakFactor: ['1', '1.1', '1.3', '1.5', '2'],
  maxUtilization: ['0.7', '0.8', '0.85', 'none'],
});

const COMPACT_VALUE_KEYS = Object.freeze([
  ['tol', 'tol'],
  ['serviceModelKind', 'sm'],
  ['tmin', 'lo'],
  ['tmax', 'hi'],
  ['workloadMix', 'mix'],
  ['empiricalSamples', 'emp'],
  ['daily', 'd'],
  ['peakHrs', 'ph'],
  ['share', 'sh'],
  ['rate', 'r'],
  ['unit', 'u'],
  ['arrivalPattern', 'ca'],
  ['arrivalCv', 'cac'],
  ['peakFactor', 'pf'],
  ['maxUtilization', 'mu'],
  ['redundancy', 'rd'],
  ['resourcesPerNode', 'rn'],
  ['resourcesPerSlot', 'rs'],
  ['simulationSeed', 'sd'],
  ['warmupTasks', 'wu'],
  ['measuredTasks', 'mt'],
  ['repetitions', 'rep'],
]);

const COMPACT_KEY_TO_ID = new Map(
  COMPACT_VALUE_KEYS.map(([id, key]) => [key, id]),
);

const PERCENTILE_TO_SHORT = new Map([
  [0.9, '90'],
  [0.95, '95'],
  [0.99, '99'],
]);

const SHORT_TO_PERCENTILE = new Map([
  ['90', 0.9],
  ['95', 0.95],
  ['99', 0.99],
]);

export function formatPriceInput(value) {
  return Number(value.toFixed(12)).toString();
}

function validateEnumValues(values) {
  for (const [id, allowed] of Object.entries(ALLOWED_ENUM_VALUES)) {
    const value = values[id];
    if (value !== undefined && !allowed.includes(value)) {
      throw new TypeError(`${id} 参数无效`);
    }
  }
}

function validateAndResolvePricing({
  basis,
  value,
  resourcesPerNode,
  resourcesPerSlot,
}) {
  if (!['resource', 'node'].includes(basis) || typeof value !== 'string') {
    throw new TypeError('成本参数无效');
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new TypeError('成本参数无效');
  }
  const price = Number(trimmed);
  return resolveLinkedNodePricing({
    resourcesPerNode,
    resourcesPerSlot,
    ...(basis === 'resource'
      ? { monthlyResourcePrice: price }
      : { monthlyNodePrice: price }),
  });
}

function getActiveValueIds({ serviceModelKind, trafficMode, arrivalPattern }) {
  const active = new Set([
    'tol',
    'serviceModelKind',
    'arrivalPattern',
    'peakFactor',
    'maxUtilization',
    'redundancy',
    'resourcesPerNode',
    'resourcesPerSlot',
    'simulationSeed',
    'warmupTasks',
    'measuredTasks',
    'repetitions',
  ]);
  if (serviceModelKind === 'mix') {
    active.add('workloadMix');
  } else if (serviceModelKind === 'empirical') {
    active.add('empiricalSamples');
  } else {
    active.add('tmin');
    active.add('tmax');
  }
  if (trafficMode === 'direct') {
    active.add('rate');
    active.add('unit');
  } else {
    active.add('daily');
    active.add('peakHrs');
    active.add('share');
  }
  if (arrivalPattern === 'custom') {
    active.add('arrivalCv');
  }
  return active;
}

function bytesToBase64Url(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes)
      .toString('base64')
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
  }
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function base64UrlToBytes(encoded) {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new TypeError('压缩分享链接格式无效');
  }
  const padded = encoded
    .replaceAll('-', '+')
    .replaceAll('_', '/')
    .padEnd(Math.ceil(encoded.length / 4) * 4, '=');
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(padded, 'base64'));
  }
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function readStreamWithLimit(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new RangeError('分享链接内容过大');
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function compressText(text) {
  if (typeof CompressionStream !== 'function') return null;
  const inputBytes = new TextEncoder().encode(text);
  const stream = new Blob([inputBytes])
    .stream()
    .pipeThrough(new CompressionStream('deflate-raw'));
  const compressed = await readStreamWithLimit(stream, MAX_DECOMPRESSED_BYTES);
  return bytesToBase64Url(compressed);
}

async function decompressText(encoded) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前浏览器不支持读取压缩分享链接');
  }
  const inputBytes = base64UrlToBytes(encoded);
  const stream = new Blob([inputBytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const decompressed = await readStreamWithLimit(stream, MAX_DECOMPRESSED_BYTES);
  return new TextDecoder().decode(decompressed);
}

function buildCompactQuery({ percentile, trafficMode, values, pricing }) {
  const normalizedValues = { ...DEFAULT_SCENARIO_VALUES };
  for (const id of SHARED_SCENARIO_VALUE_IDS) {
    if (values[id] !== undefined) {
      normalizedValues[id] = String(values[id]);
    }
  }
  validateEnumValues(normalizedValues);

  const activeIds = getActiveValueIds({
    serviceModelKind: normalizedValues.serviceModelKind,
    trafficMode,
    arrivalPattern: normalizedValues.arrivalPattern,
  });

  const params = new URLSearchParams();
  params.set('v', String(SHARED_SCENARIO_VERSION));
  if (percentile !== DEFAULT_SCENARIO_PERCENTILE) {
    params.set('p', PERCENTILE_TO_SHORT.get(percentile));
  }
  if (trafficMode !== DEFAULT_SCENARIO_TRAFFIC_MODE) {
    params.set('m', trafficMode);
  }

  for (const [id, key] of COMPACT_VALUE_KEYS) {
    if (!activeIds.has(id)) continue;
    if (normalizedValues[id] !== DEFAULT_SCENARIO_VALUES[id]) {
      params.set(key, normalizedValues[id]);
    }
  }

  if (pricing) {
    const resourcesPerNode = Number(normalizedValues.resourcesPerNode);
    const resourcesPerSlot = Number(normalizedValues.resourcesPerSlot);
    validateAndResolvePricing({
      basis: pricing.basis,
      value: pricing.value,
      resourcesPerNode,
      resourcesPerSlot,
    });
    params.set(
      pricing.basis === 'resource' ? 'rp' : 'np',
      pricing.value.trim(),
    );
  }

  return params.toString();
}

export async function encodeSharedScenarioUrl({
  baseHref,
  percentile,
  trafficMode,
  values,
  pricing = null,
}) {
  if (!SUPPORTED_PERCENTILES.includes(percentile)) {
    throw new TypeError('服务分位无效');
  }
  if (!ALLOWED_TRAFFIC_MODES.includes(trafficMode)) {
    throw new TypeError('流量模式无效');
  }

  const plainQuery = buildCompactQuery({
    percentile,
    trafficMode,
    values,
    pricing,
  });

  let hash = `#${plainQuery}`;
  if (plainQuery.length >= COMPRESSION_THRESHOLD) {
    const compressed = await compressText(plainQuery);
    if (compressed && compressed.length + COMPRESSED_SCENARIO_HASH_PREFIX.length < hash.length) {
      hash = `${COMPRESSED_SCENARIO_HASH_PREFIX}${compressed}`;
    }
  }

  const url = new URL(baseHref);
  url.hash = hash;
  const sharedUrl = url.toString();
  if (sharedUrl.length > MAX_SHARED_URL_LENGTH) {
    throw new RangeError('当前参数生成的链接过长，请减少实测样本后重试。');
  }

  return {
    url: sharedUrl,
    includesPricing: Boolean(pricing),
    compressed: hash.startsWith(COMPRESSED_SCENARIO_HASH_PREFIX),
  };
}

function parseCompactQuery(queryText) {
  const params = new URLSearchParams(queryText);
  if (params.get('v') !== String(SHARED_SCENARIO_VERSION)) {
    throw new TypeError('链接版本不受支持');
  }

  let percentile = DEFAULT_SCENARIO_PERCENTILE;
  if (params.has('p')) {
    percentile = SHORT_TO_PERCENTILE.get(params.get('p'));
    if (percentile === undefined) {
      throw new TypeError('服务分位无效');
    }
  }

  const trafficMode = params.get('m') ?? DEFAULT_SCENARIO_TRAFFIC_MODE;
  if (!ALLOWED_TRAFFIC_MODES.includes(trafficMode)) {
    throw new TypeError('流量模式无效');
  }

  const values = { ...DEFAULT_SCENARIO_VALUES };
  for (const [key, id] of COMPACT_KEY_TO_ID.entries()) {
    if (params.has(key)) {
      values[id] = params.get(key);
    }
  }
  validateEnumValues(values);

  const hasResourcePrice = params.has('rp');
  const hasNodePrice = params.has('np');
  if (hasResourcePrice && hasNodePrice) {
    throw new TypeError('成本参数无效');
  }

  let resolvedPricing = null;
  if (hasResourcePrice || hasNodePrice) {
    const basis = hasResourcePrice ? 'resource' : 'node';
    const rawValue = params.get(hasResourcePrice ? 'rp' : 'np');
    const linked = validateAndResolvePricing({
      basis,
      value: rawValue,
      resourcesPerNode: Number(values.resourcesPerNode),
      resourcesPerSlot: Number(values.resourcesPerSlot),
    });
    resolvedPricing = {
      basis,
      monthlyResourcePrice: linked.monthlyResourcePrice,
      monthlyNodePrice: linked.monthlyNodePrice,
      monthlySlotPrice: linked.monthlySlotPrice,
    };
  }

  return {
    percentile,
    trafficMode,
    values,
    pricing: resolvedPricing,
  };
}

function parseLegacyJsonHash({
  hash,
  defaultResourcesPerNode,
  defaultResourcesPerSlot,
}) {
  const scenario = JSON.parse(
    decodeURIComponent(hash.slice(LEGACY_SCENARIO_HASH_PREFIX.length)),
  );
  if (
    !scenario ||
    ![1, 2].includes(scenario.version) ||
    !scenario.values ||
    typeof scenario.values !== 'object'
  ) {
    throw new TypeError('链接版本不受支持');
  }
  if (!SUPPORTED_PERCENTILES.includes(scenario.percentile)) {
    throw new TypeError('服务分位无效');
  }
  if (!ALLOWED_TRAFFIC_MODES.includes(scenario.trafficMode)) {
    throw new TypeError('流量模式无效');
  }

  const pendingValues = {};
  for (const id of COMMON_LEGACY_VALUE_IDS) {
    const value = scenario.values[id];
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      throw new TypeError(`${id} 参数无效`);
    }
    pendingValues[id] = value;
  }

  if (scenario.version === 1) {
    if (scenario.values.slotsPerNode !== undefined) {
      if (typeof scenario.values.slotsPerNode !== 'string') {
        throw new TypeError('slotsPerNode 参数无效');
      }
      pendingValues.resourcesPerNode = scenario.values.slotsPerNode;
    }
    pendingValues.resourcesPerSlot = '1';
  } else {
    for (const id of ['resourcesPerNode', 'resourcesPerSlot']) {
      const value = scenario.values[id];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        throw new TypeError(`${id} 参数无效`);
      }
      pendingValues[id] = value;
    }
  }

  validateEnumValues(pendingValues);

  let resolvedPricing = null;
  if (scenario.pricing !== undefined) {
    if (!scenario.pricing || typeof scenario.pricing !== 'object') {
      throw new TypeError('成本参数无效');
    }
    const rawBasis = scenario.pricing.basis;
    const normalizedBasis =
      scenario.version === 1 && rawBasis === 'slot' ? 'resource' : rawBasis;
    if (scenario.version === 2 && rawBasis === 'slot') {
      throw new TypeError('成本参数无效');
    }
    const resourcesPerNode = Number(
      pendingValues.resourcesPerNode ?? defaultResourcesPerNode,
    );
    const resourcesPerSlot = Number(
      pendingValues.resourcesPerSlot ?? defaultResourcesPerSlot,
    );
    const linked = validateAndResolvePricing({
      basis: normalizedBasis,
      value: scenario.pricing.value,
      resourcesPerNode,
      resourcesPerSlot,
    });
    resolvedPricing = {
      basis: normalizedBasis,
      monthlyResourcePrice: linked.monthlyResourcePrice,
      monthlyNodePrice: linked.monthlyNodePrice,
      monthlySlotPrice: linked.monthlySlotPrice,
    };
  }

  return {
    percentile: scenario.percentile,
    trafficMode: scenario.trafficMode,
    values: pendingValues,
    pricing: resolvedPricing,
  };
}

export function isCompressedScenarioHash(hash) {
  return Boolean(hash && hash.startsWith(COMPRESSED_SCENARIO_HASH_PREFIX));
}

export function parseSharedScenarioFromUrlSync({
  href,
  hash,
  defaultResourcesPerNode = DEFAULT_SCENARIO_VALUES.resourcesPerNode,
  defaultResourcesPerSlot = DEFAULT_SCENARIO_VALUES.resourcesPerSlot,
}) {
  if (!hash) return null;
  const isCompact = hash.startsWith(SHARED_SCENARIO_HASH_PREFIX);
  const isLegacy = hash.startsWith(LEGACY_SCENARIO_HASH_PREFIX);
  if (!isCompact && !isLegacy) return null;

  if (href.length > MAX_SHARED_URL_LENGTH) {
    throw new RangeError('分享链接过长');
  }
  if (isCompact) {
    return parseCompactQuery(hash.slice(1));
  }
  return parseLegacyJsonHash({
    hash,
    defaultResourcesPerNode,
    defaultResourcesPerSlot,
  });
}

export async function parseSharedScenarioFromUrl({
  href,
  hash,
  defaultResourcesPerNode = DEFAULT_SCENARIO_VALUES.resourcesPerNode,
  defaultResourcesPerSlot = DEFAULT_SCENARIO_VALUES.resourcesPerSlot,
}) {
  if (!hash) return null;
  if (isCompressedScenarioHash(hash)) {
    if (href.length > MAX_SHARED_URL_LENGTH) {
      throw new RangeError('分享链接过长');
    }
    const queryText = await decompressText(
      hash.slice(COMPRESSED_SCENARIO_HASH_PREFIX.length),
    );
    return parseCompactQuery(queryText);
  }
  return parseSharedScenarioFromUrlSync({
    href,
    hash,
    defaultResourcesPerNode,
    defaultResourcesPerSlot,
  });
}

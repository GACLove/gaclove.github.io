import {
  assertPositiveNumber,
  getPercentileSpec,
  sampleServiceTime,
} from './service-model.mjs';

function interpolateSortedPercentile(sortedValues, percentile) {
  const index = (sortedValues.length - 1) * percentile;
  const lowerIndex = Math.floor(index);
  const upperIndex = Math.ceil(index);
  const fraction = index - lowerIndex;
  return (
    sortedValues[lowerIndex] * (1 - fraction) +
    sortedValues[upperIndex] * fraction
  );
}

function createSeededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStandardNormal(random) {
  const first = Math.max(Number.MIN_VALUE, random());
  const second = random();
  return Math.sqrt(-2 * Math.log(first)) * Math.cos(2 * Math.PI * second);
}

function sampleGamma(shape, random) {
  if (shape < 1) {
    return sampleGamma(shape + 1, random) * random() ** (1 / shape);
  }
  const offset = shape - 1 / 3;
  const scale = 1 / Math.sqrt(9 * offset);
  while (true) {
    const normal = sampleStandardNormal(random);
    const transformed = (1 + scale * normal) ** 3;
    if (transformed <= 0) continue;
    const draw = random();
    if (
      draw < 1 - 0.0331 * normal ** 4 ||
      Math.log(draw) <
        0.5 * normal ** 2 + offset * (1 - transformed + Math.log(transformed))
    ) {
      return offset * transformed;
    }
  }
}

function sampleGammaRenewalInterval(arrivalRate, arrivalCv, random) {
  const shape = 1 / arrivalCv ** 2;
  const scale = 1 / (arrivalRate * shape);
  return sampleGamma(shape, random) * scale;
}

const STUDENT_T_975 = [
  undefined,
  12.706,
  4.303,
  3.182,
  2.776,
  2.571,
  2.447,
  2.365,
  2.306,
  2.262,
  2.228,
  2.201,
  2.179,
  2.16,
  2.145,
  2.131,
  2.12,
  2.11,
  2.101,
  2.093,
  2.086,
  2.08,
  2.074,
  2.069,
  2.064,
  2.06,
  2.056,
  2.052,
  2.048,
  2.045,
  2.042,
];

export function calculateStudentTCritical95(degreesOfFreedom) {
  if (!Number.isInteger(degreesOfFreedom) || degreesOfFreedom < 1) {
    throw new RangeError('t 区间自由度必须是正整数');
  }
  if (degreesOfFreedom < STUDENT_T_975.length) {
    return STUDENT_T_975[degreesOfFreedom];
  }
  const z = 1.959963984540054;
  const inverseDf = 1 / degreesOfFreedom;
  return (
    z +
    ((z ** 3 + z) / 4) * inverseDf +
    ((5 * z ** 5 + 16 * z ** 3 + 3 * z) / 96) * inverseDf ** 2 +
    ((3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / 384) *
      inverseDf ** 3
  );
}

function summarizeRepetitions(values) {
  const estimate = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (values.length === 1) {
    return { estimate, lower: estimate, upper: estimate, repetitions: 1 };
  }
  const variance = values.reduce(
    (sum, value) => sum + (value - estimate) ** 2,
    0,
  ) / (values.length - 1);
  const tCritical = calculateStudentTCritical95(values.length - 1);
  const margin = tCritical * Math.sqrt(variance / values.length);
  return {
    estimate,
    lower: Math.max(0, estimate - margin),
    upper: estimate + margin,
    repetitions: values.length,
  };
}

function replaceEarliestAvailability(availabilityHeap, nextAvailability) {
  availabilityHeap[0] = nextAvailability;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    const right = left + 1;
    let earliest = index;
    if (
      left < availabilityHeap.length &&
      availabilityHeap[left] < availabilityHeap[earliest]
    ) {
      earliest = left;
    }
    if (
      right < availabilityHeap.length &&
      availabilityHeap[right] < availabilityHeap[earliest]
    ) {
      earliest = right;
    }
    if (earliest === index) return;
    [availabilityHeap[index], availabilityHeap[earliest]] = [
      availabilityHeap[earliest],
      availabilityHeap[index],
    ];
    index = earliest;
  }
}

function simulateOneRepetition({
  capacity,
  arrivalRate,
  arrivalCv,
  serviceModel,
  warmupTasks,
  measuredTasks,
  seed,
}) {
  const random = createSeededRandom(seed);
  const availabilityHeap = Array.from({ length: capacity }, () => 0);
  const latencies = [];
  let arrivalTime = 0;
  const taskCount = warmupTasks + measuredTasks;

  for (let task = 0; task < taskCount; task += 1) {
    arrivalTime += sampleGammaRenewalInterval(
      arrivalRate,
      arrivalCv,
      random,
    );
    const serviceTime = sampleServiceTime(serviceModel, random);
    const startedAt = Math.max(arrivalTime, availabilityHeap[0]);
    const completedAt = startedAt + serviceTime;
    replaceEarliestAvailability(availabilityHeap, completedAt);
    if (task >= warmupTasks) {
      latencies.push(completedAt - arrivalTime);
    }
  }
  latencies.sort((left, right) => left - right);
  return {
    mean: latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
    p90: interpolateSortedPercentile(latencies, 0.9),
    p95: interpolateSortedPercentile(latencies, 0.95),
    p99: interpolateSortedPercentile(latencies, 0.99),
  };
}

export function simulateCapacity({
  capacity,
  arrivalRate,
  arrivalCv = 1,
  serviceModel,
  warmupTasks = 2_000,
  measuredTasks = 8_000,
  repetitions = 5,
  seed = 20260821,
}) {
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new RangeError('仿真容量必须是正整数');
  }
  assertPositiveNumber(arrivalRate, '仿真到达率');
  assertPositiveNumber(arrivalCv, '仿真到达变异系数');
  if (!serviceModel) throw new TypeError('仿真必须提供明确的服务时间模型');
  if (!Number.isInteger(warmupTasks) || warmupTasks < 0) {
    throw new RangeError('预热任务数必须是非负整数');
  }
  if (warmupTasks > 100_000) {
    throw new RangeError('单次预热任务数不能超过 100,000');
  }
  if (!Number.isInteger(measuredTasks) || measuredTasks < 100) {
    throw new RangeError('每次重复至少需要 100 个计量任务');
  }
  if (measuredTasks > 100_000) {
    throw new RangeError('每次重复的计量任务数不能超过 100,000');
  }
  if (!Number.isInteger(repetitions) || repetitions < 2) {
    throw new RangeError('仿真至少需要重复 2 次以报告不确定性');
  }
  if (repetitions > 30) {
    throw new RangeError('仿真重复次数不能超过 30');
  }
  if (
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed > 0xffffffff
  ) {
    throw new RangeError('随机种子必须是 0 到 4,294,967,295 之间的整数');
  }

  const results = Array.from({ length: repetitions }, (_, repetition) =>
    simulateOneRepetition({
      capacity,
      arrivalRate,
      arrivalCv,
      serviceModel,
      warmupTasks,
      measuredTasks,
      seed: seed + repetition * 0x9e3779b1,
    }),
  );
  return {
    capacity,
    warmupTasks,
    measuredTasks,
    sampleSize: measuredTasks * repetitions,
    repetitions,
    mean: summarizeRepetitions(results.map((result) => result.mean)),
    p90: summarizeRepetitions(results.map((result) => result.p90)),
    p95: summarizeRepetitions(results.map((result) => result.p95)),
    p99: summarizeRepetitions(results.map((result) => result.p99)),
  };
}

export function runSimulationCheck({
  analyticalCapacity,
  arrivalRate,
  arrivalCv = 1,
  serviceModel,
  percentile,
  objectiveSeconds,
  warmupTasks = 2_000,
  measuredTasks = 8_000,
  repetitions = 5,
  seed = 20260821,
  maxCapacity = 100_000,
  maxEvaluations = 128,
}) {
  if (!Number.isInteger(maxEvaluations) || maxEvaluations < 1) {
    throw new RangeError('仿真候选评估上限必须是正整数');
  }
  const offeredLoad = arrivalRate * serviceModel.meanServiceTime;
  const minimumStableCapacity = Math.max(1, Math.floor(offeredLoad) + 1);
  const firstCapacity = Math.max(minimumStableCapacity, analyticalCapacity);
  if (firstCapacity > maxCapacity) {
    return {
      status: 'search-limit',
      recommendedCapacity: null,
      minimumStableCapacity,
      maxCapacity,
      evaluations: [],
    };
  }
  const metricName = getPercentileSpec(percentile).key;

  const evaluated = new Map();
  const evaluate = (capacity) => {
    if (!evaluated.has(capacity)) {
      const simulation = simulateCapacity({
        capacity,
        arrivalRate,
        arrivalCv,
        serviceModel,
        warmupTasks,
        measuredTasks,
        repetitions,
        seed,
      });
      evaluated.set(capacity, {
        capacity,
        simulation,
        meetsObjective: simulation[metricName].upper <= objectiveSeconds,
      });
    }
    return evaluated.get(capacity);
  };

  evaluate(firstCapacity);
  let reachedMinimumStableCapacity =
    firstCapacity === minimumStableCapacity;
  for (
    let candidate = firstCapacity - 1;
    candidate >= minimumStableCapacity && evaluated.size < maxEvaluations;
    candidate -= 1
  ) {
    evaluate(candidate);
    reachedMinimumStableCapacity = candidate === minimumStableCapacity;
  }

  let recommendedCapacity = reachedMinimumStableCapacity
    ? [...evaluated.values()]
        .filter((evaluation) => evaluation.meetsObjective)
        .reduce(
          (minimum, evaluation) =>
            Math.min(minimum, evaluation.capacity),
          Number.POSITIVE_INFINITY,
        )
    : null;
  if (!Number.isFinite(recommendedCapacity)) recommendedCapacity = null;

  if (reachedMinimumStableCapacity && recommendedCapacity === null) {
    let scannedThrough = firstCapacity;
    let windowSize = 1;
    while (
      scannedThrough < maxCapacity &&
      evaluated.size < maxEvaluations &&
      recommendedCapacity === null
    ) {
      const windowEnd = Math.min(
        maxCapacity,
        scannedThrough + windowSize,
      );
      for (
        let candidate = scannedThrough + 1;
        candidate <= windowEnd && evaluated.size < maxEvaluations;
        candidate += 1
      ) {
        if (evaluate(candidate).meetsObjective) {
          recommendedCapacity = candidate;
          break;
        }
      }
      scannedThrough = windowEnd;
      windowSize *= 2;
    }
  }

  if (recommendedCapacity === null) {
    return {
      status: 'search-limit',
      recommendedCapacity: null,
      minimumStableCapacity,
      maxCapacity,
      maxEvaluations,
      evaluations: [...evaluated.values()].sort(
        (left, right) => left.capacity - right.capacity,
      ),
    };
  }

  return {
    status: 'found',
    recommendedCapacity,
    minimumStableCapacity,
    evaluations: [...evaluated.values()].sort(
      (left, right) => left.capacity - right.capacity,
    ),
  };
}

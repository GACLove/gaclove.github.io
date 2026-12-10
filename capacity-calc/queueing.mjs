import {
  getPercentileEstimate,
  getServiceModelBehavior,
  resolveServiceModel,
  serviceTimePercentile,
} from './service-model.mjs';

function erlangC(capacity, offeredLoad) {
  let erlangB = 1;
  for (let slot = 1; slot <= capacity; slot += 1) {
    erlangB = (offeredLoad * erlangB) / (slot + offeredLoad * erlangB);
  }

  const utilization = offeredLoad / capacity;
  if (utilization >= 1) return 1;
  return erlangB / (1 - utilization * (1 - erlangB));
}

function totalLatencySurvival({
  time,
  waitProbability,
  conditionalWaitRate,
  serviceModel,
}) {
  const behavior = getServiceModelBehavior(serviceModel);
  const serviceSurvival = behavior.survival(serviceModel, time);
  if (waitProbability <= 0 || !Number.isFinite(conditionalWaitRate)) {
    return serviceSurvival;
  }

  const queuedSurvival = behavior.queuedSurvival(
    serviceModel,
    time,
    conditionalWaitRate,
  );
  return (
    (1 - waitProbability) * serviceSurvival +
    waitProbability * queuedSurvival
  );
}

function estimateLatencyPercentile({
  percentile,
  waitProbability,
  conditionalWaitRate,
  serviceModel,
}) {
  const targetSurvival = 1 - percentile;
  const maximumServiceTime = getServiceModelBehavior(serviceModel).maximum(
    serviceModel,
  );
  let upper = Math.max(maximumServiceTime, 1);
  while (
    totalLatencySurvival({
      time: upper,
      waitProbability,
      conditionalWaitRate,
      serviceModel,
    }) > targetSurvival &&
    upper < 1e9
  ) {
    upper *= 2;
  }

  let lower = 0;
  for (let iteration = 0; iteration < 60; iteration += 1) {
    const midpoint = (lower + upper) / 2;
    const survival = totalLatencySurvival({
      time: midpoint,
      waitProbability,
      conditionalWaitRate,
      serviceModel,
    });
    if (survival > targetSurvival) lower = midpoint;
    else upper = midpoint;
  }
  return (lower + upper) / 2;
}

export function calculateDesignArrivalRate({ observedRate, peakFactor = 1 }) {
  return observedRate * peakFactor;
}

export function estimateCapacityMetrics({
  capacity,
  arrivalRate,
  arrivalCv = 1,
  serviceModel,
  minServiceTime,
  maxServiceTime,
}) {
  const model = resolveServiceModel({
    serviceModel,
    minServiceTime,
    maxServiceTime,
  });
  const { meanServiceTime, serviceScv } = model;
  const serviceRate = 1 / meanServiceTime;
  const offeredLoad = arrivalRate * meanServiceTime;
  const spareRate = capacity * serviceRate - arrivalRate;
  if (spareRate <= 0) return { stable: false };

  const waitProbability = erlangC(capacity, offeredLoad);
  const arrivalScv = arrivalCv ** 2;
  const meanWait =
    (waitProbability / spareRate) * ((arrivalScv + serviceScv) / 2);
  const conditionalWaitRate =
    waitProbability > 0 && meanWait > 0
      ? waitProbability / meanWait
      : Number.POSITIVE_INFINITY;
  const percentile = (value) =>
    estimateLatencyPercentile({
      percentile: value,
      waitProbability,
      conditionalWaitRate,
      serviceModel: model,
    });

  return {
    stable: true,
    utilization: offeredLoad / capacity,
    mean: meanWait + meanServiceTime,
    p90: percentile(0.9),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

export function recommendProductionCapacity({
  theoreticalCapacity,
  offeredLoad,
  maxUtilization = 0.8,
  redundancy = 1,
}) {
  const utilizationCapacity =
    maxUtilization === null
      ? theoreticalCapacity
      : Math.ceil(offeredLoad / maxUtilization);
  const baseCapacity = Math.max(
    theoreticalCapacity,
    utilizationCapacity,
  );
  const normalizedRedundancy = Math.max(0, Math.floor(redundancy));
  return {
    redundancy: normalizedRedundancy,
    productionCapacity: baseCapacity + normalizedRedundancy,
  };
}

export function findMinimumCapacity({
  arrivalRate,
  serviceModel,
  minServiceTime,
  maxServiceTime,
  percentile,
  objectiveSeconds,
  arrivalCv = 1,
  maxCapacity = 100_000,
}) {
  const model = resolveServiceModel({
    serviceModel,
    minServiceTime,
    maxServiceTime,
  });
  const { meanServiceTime } = model;
  const servicePercentile = serviceTimePercentile(model, percentile);
  const offeredLoad = arrivalRate * meanServiceTime;
  const minimumStableCapacity = Math.max(1, Math.floor(offeredLoad) + 1);
  getPercentileEstimate({}, percentile);
  if (objectiveSeconds <= servicePercentile) {
    return {
      status: 'impossible-objective',
      minimumStableCapacity,
      servicePercentile,
    };
  }
  if (minimumStableCapacity > maxCapacity) {
    return { status: 'search-limit', minimumStableCapacity, maxCapacity };
  }

  const evaluated = new Map();
  const evaluate = (capacity) => {
    if (evaluated.has(capacity)) return evaluated.get(capacity);
    const value = estimateCapacityMetrics({
      capacity,
      arrivalRate,
      arrivalCv,
      serviceModel: model,
    });
    evaluated.set(capacity, value);
    return value;
  };
  const meetsObjective = (capacity) =>
    getPercentileEstimate(evaluate(capacity), percentile) <= objectiveSeconds;

  if (meetsObjective(minimumStableCapacity)) {
    return {
      status: 'found',
      capacity: minimumStableCapacity,
      metrics: evaluate(minimumStableCapacity),
      minimumStableCapacity,
    };
  }
  if (minimumStableCapacity === maxCapacity) {
    return { status: 'search-limit', minimumStableCapacity, maxCapacity };
  }

  let lastFailure = minimumStableCapacity;
  let step = 1;
  let upper = minimumStableCapacity;
  while (upper < maxCapacity) {
    upper = Math.min(maxCapacity, minimumStableCapacity + step);
    if (meetsObjective(upper)) break;
    lastFailure = upper;
    if (upper === maxCapacity) {
      return { status: 'search-limit', minimumStableCapacity, maxCapacity };
    }
    step *= 2;
  }

  let lower = lastFailure + 1;
  while (lower < upper) {
    const midpoint = Math.floor((lower + upper) / 2);
    if (meetsObjective(midpoint)) upper = midpoint;
    else lower = midpoint + 1;
  }

  return {
    status: 'found',
    capacity: lower,
    metrics: evaluate(lower),
    minimumStableCapacity,
  };
}

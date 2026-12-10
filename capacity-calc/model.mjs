import {
  calculatePackagedCapacityCost,
  describeNodePackaging,
  resolveLinkedNodePricing,
} from './procurement.mjs';
import {
  calculateDesignArrivalRate,
  estimateCapacityMetrics,
  findMinimumCapacity,
  recommendProductionCapacity,
} from './queueing.mjs';
import {
  SUPPORTED_PERCENTILES,
  createEmpiricalServiceModel,
  createUniformServiceModel,
  createWorkloadMixServiceModel,
  getPercentileEstimate,
  getPercentileSpec,
  resolveServiceModel,
  sampleServiceTime,
  serviceTimePercentile,
} from './service-model.mjs';
import {
  calculateStudentTCritical95,
  runSimulationCheck,
  simulateCapacity,
} from './simulation.mjs';

export {
  SUPPORTED_PERCENTILES,
  calculateDesignArrivalRate,
  calculatePackagedCapacityCost,
  calculateStudentTCritical95,
  createEmpiricalServiceModel,
  createUniformServiceModel,
  createWorkloadMixServiceModel,
  describeNodePackaging,
  estimateCapacityMetrics,
  findMinimumCapacity,
  getPercentileEstimate,
  getPercentileSpec,
  recommendProductionCapacity,
  resolveLinkedNodePricing,
  runSimulationCheck,
  sampleServiceTime,
  serviceTimePercentile,
  simulateCapacity,
};

export function evaluateCapacityPlan({
  serviceModel,
  minServiceTime,
  maxServiceTime,
  observedRate,
  dailyTaskVolume,
  peakFactor = 1,
  arrivalCv = 1,
  percentile = 0.95,
  objectiveSeconds,
  maxUtilization = 0.8,
  redundancy = 1,
  resourcesPerNode = 1,
  resourcesPerSlot = 1,
  monthlyResourcePrice,
  monthlyNodePrice,
  neighborhoodRadius = 4,
  maxCapacity = 100_000,
}) {
  const model = resolveServiceModel({
    serviceModel,
    minServiceTime,
    maxServiceTime,
  });
  const packagingLayout = describeNodePackaging({
    resourcesPerNode,
    resourcesPerSlot,
  });
  const pricing = resolveLinkedNodePricing({
    resourcesPerNode,
    resourcesPerSlot,
    monthlyResourcePrice,
    monthlyNodePrice,
  });
  const percentileSpec = getPercentileSpec(percentile);
  const servicePercentile = serviceTimePercentile(model, percentile);
  const designArrivalRate = calculateDesignArrivalRate({
    observedRate,
    peakFactor,
  });
  const offeredLoad = designArrivalRate * model.meanServiceTime;
  const minimumStableCapacity = Math.max(1, Math.floor(offeredLoad) + 1);
  const summary = {
    serviceModel: model,
    packagingLayout,
    pricing,
    observedRate,
    designArrivalRate,
    peakFactor,
    arrivalCv,
    offeredLoad,
    percentile,
    percentileLabel: percentileSpec.label,
    objectiveSeconds,
    servicePercentile,
    minimumStableCapacity,
  };

  if (objectiveSeconds <= servicePercentile) {
    return {
      status: 'impossible-objective',
      ...summary,
    };
  }
  if (!Number.isFinite(designArrivalRate) || designArrivalRate <= 0) {
    return {
      status: 'no-traffic',
      ...summary,
    };
  }

  const capacityResult = findMinimumCapacity({
    arrivalRate: designArrivalRate,
    arrivalCv,
    serviceModel: model,
    percentile,
    objectiveSeconds,
    maxCapacity,
  });
  if (capacityResult.status !== 'found') {
    return {
      status: capacityResult.status,
      ...summary,
      maxCapacity: capacityResult.maxCapacity,
    };
  }

  const theoreticalCapacity = capacityResult.capacity;
  const theoreticalMetrics = capacityResult.metrics;
  const selectedEstimate = getPercentileEstimate(theoreticalMetrics, percentile);
  const production = recommendProductionCapacity({
    theoreticalCapacity,
    offeredLoad,
    maxUtilization,
    redundancy,
  });
  const productionMetrics =
    production.productionCapacity === theoreticalCapacity
      ? theoreticalMetrics
      : estimateCapacityMetrics({
          capacity: production.productionCapacity,
          arrivalRate: designArrivalRate,
          arrivalCv,
          serviceModel: model,
        });
  const theoreticalCost = calculatePackagedCapacityCost({
    capacity: theoreticalCapacity,
    resourcesPerNode,
    resourcesPerSlot,
    monthlyResourcePrice: pricing.monthlyResourcePrice,
    monthlyNodePrice: pricing.monthlyNodePrice,
    dailyTaskVolume,
  });
  const productionCost = calculatePackagedCapacityCost({
    capacity: production.productionCapacity,
    resourcesPerNode,
    resourcesPerSlot,
    monthlyResourcePrice: pricing.monthlyResourcePrice,
    monthlyNodePrice: pricing.monthlyNodePrice,
    dailyTaskVolume,
  });

  const firstCandidate = Math.max(
    capacityResult.minimumStableCapacity,
    theoreticalCapacity - neighborhoodRadius,
  );
  const lastCandidate = theoreticalCapacity + neighborhoodRadius;
  const neighborhood = [];
  for (let candidate = firstCandidate; candidate <= lastCandidate; candidate += 1) {
    const metrics =
      candidate === theoreticalCapacity
        ? theoreticalMetrics
        : estimateCapacityMetrics({
            capacity: candidate,
            arrivalRate: designArrivalRate,
            arrivalCv,
            serviceModel: model,
          });
    neighborhood.push({
      capacity: candidate,
      metrics,
      meetsObjective: getPercentileEstimate(metrics, percentile) <= objectiveSeconds,
      isMinimum: candidate === theoreticalCapacity,
    });
  }

  return {
    status: 'found',
    ...summary,
    theoreticalCapacity,
    theoreticalMetrics,
    selectedEstimate,
    production,
    productionMetrics,
    theoreticalCost,
    productionCost,
    neighborhood,
    simulationScenario: {
      analyticalCapacity: theoreticalCapacity,
      arrivalRate: designArrivalRate,
      arrivalCv,
      serviceModel: model,
      percentile,
      objectiveSeconds,
    },
  };
}

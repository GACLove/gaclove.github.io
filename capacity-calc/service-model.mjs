export const SUPPORTED_PERCENTILES = Object.freeze([0.9, 0.95, 0.99]);

const PERCENTILE_SPECS = new Map([
  [0.9, { key: 'p90', label: 'P90' }],
  [0.95, { key: 'p95', label: 'P95' }],
  [0.99, { key: 'p99', label: 'P99' }],
]);

export function getPercentileSpec(percentile) {
  const spec = PERCENTILE_SPECS.get(percentile);
  if (!spec) {
    throw new RangeError(`Unsupported service objective percentile: ${percentile}`);
  }
  return spec;
}

export function getPercentileEstimate(metrics, percentile) {
  return metrics[getPercentileSpec(percentile).key];
}

export function assertPositiveNumber(value, label) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label}必须是大于 0 的有限数值`);
  }
}

function describeDiscreteMoments(values) {
  const meanServiceTime = values.reduce(
    (sum, item) => sum + item.value * item.probability,
    0,
  );
  const variance = values.reduce(
    (sum, item) =>
      sum + item.probability * (item.value - meanServiceTime) ** 2,
    0,
  );
  const serviceCv = Math.sqrt(variance) / meanServiceTime;
  return {
    meanServiceTime,
    serviceCv,
    serviceScv: serviceCv ** 2,
  };
}

export function createUniformServiceModel({
  minServiceTime,
  maxServiceTime,
}) {
  assertPositiveNumber(minServiceTime, '任务处理时长下限');
  assertPositiveNumber(maxServiceTime, '任务处理时长上限');
  if (maxServiceTime < minServiceTime) {
    throw new RangeError('任务处理时长上限不能小于下限');
  }
  const meanServiceTime = (minServiceTime + maxServiceTime) / 2;
  const serviceCv =
    (maxServiceTime - minServiceTime) /
    (Math.sqrt(3) * (maxServiceTime + minServiceTime));
  return {
    kind: 'uniform',
    minServiceTime,
    maxServiceTime,
    meanServiceTime,
    serviceCv,
    serviceScv: serviceCv ** 2,
  };
}

export function createWorkloadMixServiceModel(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new RangeError('工作负载组合至少需要一行：名称, 时长秒数, 占比%');
  }

  const components = lines.map((line, index) => {
    const fields = line.split(/[,，]/).map((field) => field.trim());
    if (fields.length !== 3 || fields.some((field) => field === '')) {
      throw new RangeError(`第 ${index + 1} 行格式无效，应为：名称, 时长秒数, 占比%`);
    }
    const durationSeconds = Number(fields[1]);
    const sharePercent = Number(fields[2].replace(/%$/, ''));
    assertPositiveNumber(durationSeconds, `第 ${index + 1} 行任务时长`);
    assertPositiveNumber(sharePercent, `第 ${index + 1} 行占比`);
    return {
      name: fields[0],
      durationSeconds,
      sharePercent,
    };
  });
  const totalShare = components.reduce(
    (sum, component) => sum + component.sharePercent,
    0,
  );
  if (Math.abs(totalShare - 100) > 1e-6) {
    throw new RangeError(`占比总和必须为 100%，当前为 ${totalShare}%`);
  }

  const values = components
    .map((component) => ({
      value: component.durationSeconds,
      probability: component.sharePercent / 100,
    }))
    .sort((left, right) => left.value - right.value);
  return {
    kind: 'workload-mix',
    components,
    values,
    ...describeDiscreteMoments(values),
  };
}

export function createEmpiricalServiceModel(text) {
  const tokens = String(text).trim().split(/[\s,，]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new RangeError('实测样本不能为空；请粘贴以秒为单位的正数');
  }
  const samples = tokens.map((token, index) => {
    const value = Number(token);
    if (!Number.isFinite(value)) {
      throw new RangeError(`第 ${index + 1} 个样本“${token}”不是有效秒数`);
    }
    assertPositiveNumber(value, `第 ${index + 1} 个样本`);
    return value;
  });
  const sortedSamples = [...samples].sort((left, right) => left - right);
  const probability = 1 / sortedSamples.length;
  const values = sortedSamples.map((value) => ({ value, probability }));
  return {
    kind: 'empirical',
    samples: sortedSamples,
    values,
    ...describeDiscreteMoments(values),
  };
}

function discretePercentile(serviceModel, percentile) {
  let cumulative = 0;
  for (const item of serviceModel.values) {
    cumulative += item.probability;
    if (cumulative + Number.EPSILON >= percentile) return item.value;
  }
  return serviceModel.values.at(-1).value;
}

function discreteSample(serviceModel, draw) {
  let cumulative = 0;
  for (const item of serviceModel.values) {
    cumulative += item.probability;
    if (draw < cumulative) return item.value;
  }
  return serviceModel.values.at(-1).value;
}

function uniformSurvival(time, minServiceTime, maxServiceTime) {
  const width = maxServiceTime - minServiceTime;
  if (width < 1e-6) return time < minServiceTime ? 1 : 0;
  if (time <= minServiceTime) return 1;
  if (time >= maxServiceTime) return 0;
  return (maxServiceTime - time) / width;
}

function waitingAndServiceSurvival(
  time,
  conditionalWaitRate,
  minServiceTime,
  maxServiceTime,
) {
  const width = maxServiceTime - minServiceTime;
  if (width < 1e-6) {
    return time <= minServiceTime
      ? 1
      : Math.exp(-conditionalWaitRate * (time - minServiceTime));
  }
  if (time <= minServiceTime) return 1;
  if (time >= maxServiceTime) {
    return (
      (Math.exp(-conditionalWaitRate * (time - maxServiceTime)) -
        Math.exp(-conditionalWaitRate * (time - minServiceTime))) /
      (conditionalWaitRate * width)
    );
  }
  return (
    ((1 - Math.exp(-conditionalWaitRate * (time - minServiceTime))) /
      conditionalWaitRate +
      (maxServiceTime - time)) /
    width
  );
}

function discreteServiceSurvival(time, serviceModel) {
  return serviceModel.values.reduce(
    (sum, item) => sum + (item.value > time ? item.probability : 0),
    0,
  );
}

function discreteWaitingAndServiceSurvival(
  time,
  conditionalWaitRate,
  serviceModel,
) {
  return serviceModel.values.reduce((sum, item) => {
    const survival =
      time <= item.value
        ? 1
        : Math.exp(-conditionalWaitRate * (time - item.value));
    return sum + item.probability * survival;
  }, 0);
}

const SERVICE_MODEL_BEHAVIORS = {
  uniform: {
    percentile: (model, percentile) =>
      model.minServiceTime +
      percentile * (model.maxServiceTime - model.minServiceTime),
    sample: (model, draw) =>
      model.minServiceTime +
      draw * (model.maxServiceTime - model.minServiceTime),
    survival: (model, time) =>
      uniformSurvival(time, model.minServiceTime, model.maxServiceTime),
    queuedSurvival: (model, time, conditionalWaitRate) =>
      waitingAndServiceSurvival(
        time,
        conditionalWaitRate,
        model.minServiceTime,
        model.maxServiceTime,
      ),
    maximum: (model) => model.maxServiceTime,
  },
  empirical: {
    percentile: (model, percentile) => {
      const index = Math.max(
        0,
        Math.ceil(percentile * model.samples.length) - 1,
      );
      return model.samples[index];
    },
    sample: (model, draw) =>
      model.samples[
        Math.min(model.samples.length - 1, Math.floor(draw * model.samples.length))
      ],
    survival: (model, time) => discreteServiceSurvival(time, model),
    queuedSurvival: (model, time, conditionalWaitRate) =>
      discreteWaitingAndServiceSurvival(time, conditionalWaitRate, model),
    maximum: (model) => model.values.at(-1).value,
  },
  'workload-mix': {
    percentile: discretePercentile,
    sample: discreteSample,
    survival: (model, time) => discreteServiceSurvival(time, model),
    queuedSurvival: (model, time, conditionalWaitRate) =>
      discreteWaitingAndServiceSurvival(time, conditionalWaitRate, model),
    maximum: (model) => model.values.at(-1).value,
  },
};

export function getServiceModelBehavior(serviceModel) {
  const behavior = SERVICE_MODEL_BEHAVIORS[serviceModel.kind];
  if (!behavior) {
    throw new RangeError(`不支持的服务时间模型：${serviceModel.kind}`);
  }
  return behavior;
}

export function resolveServiceModel({
  serviceModel,
  minServiceTime,
  maxServiceTime,
}) {
  return (
    serviceModel ??
    createUniformServiceModel({ minServiceTime, maxServiceTime })
  );
}

export function serviceTimePercentile(serviceModel, percentile) {
  return getServiceModelBehavior(serviceModel).percentile(
    serviceModel,
    percentile,
  );
}

export function sampleServiceTime(serviceModel, random = Math.random) {
  return getServiceModelBehavior(serviceModel).sample(serviceModel, random());
}

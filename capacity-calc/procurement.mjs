function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}必须是正整数`);
  }
}

export function describeNodePackaging({
  resourcesPerNode,
  resourcesPerSlot = 1,
}) {
  assertPositiveInteger(resourcesPerNode, '每节点资源单元数');
  assertPositiveInteger(resourcesPerSlot, '单槽位占用资源数');

  if (resourcesPerSlot <= resourcesPerNode) {
    const slotsPerNode = Math.floor(resourcesPerNode / resourcesPerSlot);
    return {
      placement: 'single-node',
      resourcesPerNode,
      resourcesPerSlot,
      slotsPerNode,
      nodesPerSlot: null,
      strandedResourcesPerNode:
        resourcesPerNode - slotsPerNode * resourcesPerSlot,
      strandedResourcesPerSlot: 0,
    };
  }

  const nodesPerSlot = Math.ceil(resourcesPerSlot / resourcesPerNode);
  return {
    placement: 'multi-node',
    resourcesPerNode,
    resourcesPerSlot,
    slotsPerNode: null,
    nodesPerSlot,
    strandedResourcesPerNode: 0,
    strandedResourcesPerSlot:
      nodesPerSlot * resourcesPerNode - resourcesPerSlot,
  };
}

function calculateNodePackaging({
  requiredCapacity,
  resourcesPerNode,
  resourcesPerSlot = 1,
}) {
  const layout = describeNodePackaging({ resourcesPerNode, resourcesPerSlot });
  const requiredResources = requiredCapacity * resourcesPerSlot;

  let nodeCount;
  let allocatedCapacity;
  let packagingHeadroom;

  if (layout.placement === 'single-node') {
    nodeCount = Math.ceil(requiredCapacity / layout.slotsPerNode);
    allocatedCapacity = nodeCount * layout.slotsPerNode;
    packagingHeadroom = allocatedCapacity - requiredCapacity;
  } else {
    nodeCount = requiredCapacity * layout.nodesPerSlot;
    allocatedCapacity = requiredCapacity;
    packagingHeadroom = 0;
  }

  const allocatedResources = nodeCount * resourcesPerNode;
  const resourceHeadroom = allocatedResources - requiredResources;

  return {
    ...layout,
    nodeCount,
    allocatedCapacity,
    packagingHeadroom,
    requiredResources,
    allocatedResources,
    resourceHeadroom,
  };
}

export function resolveLinkedNodePricing({
  resourcesPerNode,
  resourcesPerSlot = 1,
  monthlyResourcePrice,
  monthlyNodePrice,
}) {
  describeNodePackaging({ resourcesPerNode, resourcesPerSlot });

  const hasResourcePrice =
    monthlyResourcePrice !== undefined && monthlyResourcePrice !== null;
  const hasNodePrice =
    monthlyNodePrice !== undefined && monthlyNodePrice !== null;

  if (
    hasResourcePrice &&
    (!Number.isFinite(monthlyResourcePrice) || monthlyResourcePrice < 0)
  ) {
    throw new RangeError('单资源单元月成本必须是大于或等于 0 的有限数值');
  }
  if (
    hasNodePrice &&
    (!Number.isFinite(monthlyNodePrice) || monthlyNodePrice < 0)
  ) {
    throw new RangeError('单节点月成本必须是大于或等于 0 的有限数值');
  }

  if (!hasResourcePrice && !hasNodePrice) {
    return {
      monthlyResourcePrice: null,
      monthlyNodePrice: null,
      monthlySlotPrice: null,
    };
  }

  let resolvedResourcePrice;
  let resolvedNodePrice;

  if (hasResourcePrice && hasNodePrice) {
    const expectedNodePrice = monthlyResourcePrice * resourcesPerNode;
    const tolerance = Math.max(1, Math.abs(expectedNodePrice)) * 1e-9;
    if (Math.abs(expectedNodePrice - monthlyNodePrice) > tolerance) {
      throw new RangeError('单资源单元月成本与单节点月成本不一致');
    }
    resolvedResourcePrice = monthlyResourcePrice;
    resolvedNodePrice = monthlyNodePrice;
  } else if (hasResourcePrice) {
    resolvedResourcePrice = monthlyResourcePrice;
    resolvedNodePrice = monthlyResourcePrice * resourcesPerNode;
  } else {
    resolvedResourcePrice = monthlyNodePrice / resourcesPerNode;
    resolvedNodePrice = monthlyNodePrice;
  }

  return {
    monthlyResourcePrice: resolvedResourcePrice,
    monthlyNodePrice: resolvedNodePrice,
    monthlySlotPrice: resolvedResourcePrice * resourcesPerSlot,
  };
}

export function calculatePackagedCapacityCost({
  capacity,
  resourcesPerNode,
  resourcesPerSlot = 1,
  monthlyResourcePrice,
  monthlyNodePrice,
  dailyTaskVolume,
}) {
  const packaging = calculateNodePackaging({
    requiredCapacity: capacity,
    resourcesPerNode,
    resourcesPerSlot,
  });
  const pricing = resolveLinkedNodePricing({
    resourcesPerNode,
    resourcesPerSlot,
    monthlyResourcePrice,
    monthlyNodePrice,
  });

  const monthlyRequiredResourceCost =
    pricing.monthlyResourcePrice === null
      ? null
      : packaging.requiredResources * pricing.monthlyResourcePrice;
  const monthlyNodeCost =
    pricing.monthlyNodePrice === null
      ? null
      : packaging.nodeCount * pricing.monthlyNodePrice;

  const hasVolume = Number.isFinite(dailyTaskVolume) && dailyTaskVolume > 0;
  const costPerTask = (cost) =>
    cost !== null && hasVolume ? cost / (dailyTaskVolume * 30) : null;

  return {
    ...packaging,
    ...pricing,
    monthlyRequiredResourceCost,
    monthlyNodeCost,
    requiredResourceCostPerTask: costPerTask(monthlyRequiredResourceCost),
    nodeCostPerTask: costPerTask(monthlyNodeCost),
  };
}

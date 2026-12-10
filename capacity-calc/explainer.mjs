import { getPercentileEstimate } from './model.mjs';

function formatSeconds(seconds) {
  if (!Number.isFinite(seconds)) return '∞';
  return seconds >= 100 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

function formatRate(perSecond) {
  if (perSecond >= 1) return `${perSecond.toFixed(2)} 任务/秒`;
  if (perSecond * 60 >= 1) return `${(perSecond * 60).toFixed(1)} 任务/分钟`;
  return `${(perSecond * 3600).toFixed(0)} 任务/小时`;
}

function formatCost(value) {
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function renderFlowPipeline(plan) {
  const {
    designArrivalRate,
    peakFactor,
    offeredLoad,
    serviceModel,
    percentileLabel,
    objectiveSeconds,
    theoreticalCapacity,
    production,
    productionCost,
  } = plan;

  const packStepText =
    productionCost.placement === 'multi-node'
      ? `${production.productionCapacity} 槽位 × ${productionCost.nodesPerSlot} 节点/槽位`
      : `${production.productionCapacity} 槽位 ÷ ${productionCost.slotsPerNode} 槽位/节点`;
  const costLine =
    productionCost.monthlyNodeCost === null
      ? `整节点 ${productionCost.nodeCount} 台（已采购 ${productionCost.allocatedResources} 单元）`
      : `整节点 ${productionCost.nodeCount} 台 · ${formatCost(productionCost.monthlyNodeCost)} /月`;

  return `<div class="vg-flow">
    <div class="vg-step">
      <div class="vg-step-num">STEP 1 · 流量</div>
      <div class="vg-step-val">${formatRate(designArrivalRate)}</div>
      <div class="vg-step-sub">设计到达率（峰值 ${peakFactor.toFixed(1)}×）</div>
    </div>
    <div class="vg-arrow" aria-hidden="true">→</div>
    <div class="vg-step">
      <div class="vg-step-num">STEP 2 · 并行负载 a</div>
      <div class="vg-step-val">${offeredLoad.toFixed(1)} 任务</div>
      <div class="vg-step-sub">平均同时在跑 = λ × ${serviceModel.meanServiceTime.toFixed(0)}s（槽位必须 &gt; ${offeredLoad.toFixed(1)}）</div>
    </div>
    <div class="vg-arrow" aria-hidden="true">→</div>
    <div class="vg-step">
      <div class="vg-step-num">STEP 3 · 排队与策略</div>
      <div class="vg-step-val">${theoreticalCapacity} → ${production.productionCapacity} 槽位</div>
      <div class="vg-step-sub">${percentileLabel} ≤ ${objectiveSeconds}s 需 ${theoreticalCapacity}；叠策略与 N+${production.redundancy} 得 ${production.productionCapacity}</div>
    </div>
    <div class="vg-arrow" aria-hidden="true">→</div>
    <div class="vg-step accent">
      <div class="vg-step-num">STEP 4 · 节点装箱</div>
      <div class="vg-step-val">${productionCost.nodeCount} 个节点</div>
      <div class="vg-step-sub">${packStepText}；${costLine}</div>
    </div>
  </div>`;
}

function buildCurvePoints(plan) {
  const byCapacity = new Map();
  for (const row of plan.neighborhood) {
    byCapacity.set(row.capacity, {
      capacity: row.capacity,
      latency: getPercentileEstimate(row.metrics, plan.percentile),
      meets: row.meetsObjective,
    });
  }
  const prodCap = plan.production.productionCapacity;
  if (!byCapacity.has(prodCap) && plan.productionMetrics?.stable) {
    const prodLatency = getPercentileEstimate(
      plan.productionMetrics,
      plan.percentile,
    );
    byCapacity.set(prodCap, {
      capacity: prodCap,
      latency: prodLatency,
      meets: prodLatency <= plan.objectiveSeconds,
    });
  }
  return [...byCapacity.values()].sort((a, b) => a.capacity - b.capacity);
}

function renderLatencyCurveSvg(plan) {
  const points = buildCurvePoints(plan);
  const width = 520;
  const height = 228;
  const left = 52;
  const right = 496;
  const top = 24;
  const bottom = 186;
  const plotW = right - left;
  const plotH = bottom - top;

  const minCap = points[0].capacity;
  const maxCap = points.at(-1).capacity;
  const capSpan = Math.max(1, maxCap - minCap);

  const rawMax = Math.max(
    ...points.map((point) => point.latency),
    plan.objectiveSeconds,
    plan.servicePercentile,
  );
  const visualCap = Math.max(
    plan.objectiveSeconds * 2.1,
    plan.servicePercentile * 1.7,
  );
  const yMax = Math.max(
    Math.min(rawMax * 1.12, visualCap),
    Math.max(plan.objectiveSeconds, plan.servicePercentile) * 1.18,
  );

  const xOf = (cap) =>
    points.length === 1
      ? left + plotW / 2
      : left + ((cap - minCap) / capSpan) * plotW;
  const yOf = (seconds) => {
    const clamped = Math.max(0, Math.min(seconds, yMax));
    return bottom - (clamped / yMax) * plotH;
  };

  const floorY = yOf(plan.servicePercentile);
  const slaY = yOf(plan.objectiveSeconds);

  const polylinePoints = points
    .map((point) => `${xOf(point.capacity).toFixed(1)},${yOf(point.latency).toFixed(1)}`)
    .join(' ');
  const areaPoints = `${xOf(points[0].capacity).toFixed(1)},${floorY.toFixed(1)} ${polylinePoints} ${xOf(points.at(-1).capacity).toFixed(1)},${floorY.toFixed(1)}`;

  const ticks = [0, yMax * 0.5, yMax];
  const gridSvg = ticks
    .map((tick) => {
      const y = yOf(tick).toFixed(1);
      return `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="#232c3d" stroke-width="1" />
        <text x="${left - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" fill="#6d7c94" font-size="10" font-family="var(--mono)">${Math.round(tick)}s</text>`;
    })
    .join('');

  const theoCap = plan.theoreticalCapacity;
  const prodCap = plan.production.productionCapacity;

  const dotsSvg = points
    .map((point) => {
      const cx = xOf(point.capacity);
      const isClamped = point.latency > yMax;
      const cy = isClamped ? top + 4 : yOf(point.latency);
      const isTheo = point.capacity === theoCap;
      const isProd = point.capacity === prodCap;
      const fill = isProd
        ? '#2dd4bf'
        : isTheo
          ? '#4ade80'
          : point.meets
            ? '#4ade80'
            : '#fb7185';
      const radius = isTheo || isProd ? 5 : 3.5;
      const ring =
        isTheo || isProd
          ? `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="8.5" fill="none" stroke="${fill}" stroke-opacity="0.45" stroke-width="1.5" />`
          : '';
      const clampMark = isClamped
        ? `<text x="${cx.toFixed(1)}" y="${(cy - 6).toFixed(1)}" text-anchor="middle" fill="#fb7185" font-size="9" font-family="var(--mono)">↑</text>`
        : '';
      return `${ring}<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius}" fill="${fill}" stroke="#0b0e13" stroke-width="1.5"><title>${point.capacity} 槽位：估算 ${plan.percentileLabel} ${formatSeconds(point.latency)}</title></circle>${clampMark}`;
    })
    .join('');

  const xLabelsSvg = points
    .filter((_, idx) => points.length <= 10 || idx === 0 || idx === points.length - 1 || points[idx].capacity === theoCap || points[idx].capacity === prodCap)
    .map((point) => {
      const cx = xOf(point.capacity).toFixed(1);
      const isKey = point.capacity === theoCap || point.capacity === prodCap;
      return `<text x="${cx}" y="${bottom + 16}" text-anchor="middle" fill="${isKey ? '#edf2f7' : '#6d7c94'}" font-weight="${isKey ? '700' : '400'}" font-size="10.5" font-family="var(--mono)">${point.capacity}</text>`;
    })
    .join('');

  const theoPoint = points.find((point) => point.capacity === theoCap);
  const prodPoint = points.find((point) => point.capacity === prodCap);
  let calloutsSvg = '';
  if (theoPoint && prodPoint) {
    if (theoCap === prodCap) {
      const cx = Math.max(left + 44, Math.min(right - 44, xOf(theoCap)));
      const cy = Math.max(top + 14, yOf(theoPoint.latency) - 14);
      calloutsSvg = `<text x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" text-anchor="middle" fill="#2dd4bf" font-size="10.5" font-weight="700" font-family="var(--mono)">理论=生产 ${theoCap}</text>`;
    } else {
      const tx = Math.max(left + 36, Math.min(right - 64, xOf(theoCap) - 6));
      const ty = Math.max(top + 14, yOf(theoPoint.latency) - 13);
      const px = Math.max(left + 50, Math.min(right - 34, xOf(prodCap) + 6));
      const py = Math.min(floorY - 8, yOf(prodPoint.latency) + 20);
      calloutsSvg = `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle" fill="#4ade80" font-size="10" font-weight="700" font-family="var(--mono)">理论 c*=${theoCap}</text>
        <text x="${px.toFixed(1)}" y="${py.toFixed(1)}" text-anchor="middle" fill="#2dd4bf" font-size="10" font-weight="700" font-family="var(--mono)">生产 ${prodCap}</text>`;
    }
  }

  return `<div class="vg-card">
    <div class="vg-card-head">
      <div class="vg-card-title">1. 时延拐点曲线：为什么不能刚好按负载量 a 配槽位？</div>
      <div class="hint">槽位逼近负载量 a=${plan.offeredLoad.toFixed(1)} 时排队急剧拉长；再多槽位也无法低于任务自身耗时下界。</div>
    </div>
    <svg class="vg-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="容量与估算完成时延拐点曲线">
      <defs>
        <linearGradient id="vgCurveFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.22" />
          <stop offset="100%" stop-color="#2dd4bf" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${gridSvg}
      <rect x="${left}" y="${floorY.toFixed(1)}" width="${plotW}" height="${Math.max(0, bottom - floorY).toFixed(1)}" fill="rgba(96,165,250,0.11)" />
      <line x1="${left}" y1="${floorY.toFixed(1)}" x2="${right}" y2="${floorY.toFixed(1)}" stroke="#60a5fa" stroke-width="1" stroke-dasharray="3 3" />
      <text x="${right - 4}" y="${Math.min(bottom - 5, floorY + 13).toFixed(1)}" text-anchor="end" fill="#60a5fa" font-size="10" font-family="var(--mono)">任务自身 ${plan.percentileLabel} 下界 ≈ ${Math.round(plan.servicePercentile)}s（加槽位无法压缩）</text>
      <line x1="${left}" y1="${slaY.toFixed(1)}" x2="${right}" y2="${slaY.toFixed(1)}" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="5 4" />
      <text x="${right - 4}" y="${Math.max(top + 11, slaY - 5).toFixed(1)}" text-anchor="end" fill="#f59e0b" font-size="10" font-weight="600" font-family="var(--mono)">SLA 目标 ≤ ${plan.objectiveSeconds}s</text>
      <polygon points="${areaPoints}" fill="url(#vgCurveFill)" />
      <polyline points="${polylinePoints}" fill="none" stroke="#2dd4bf" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
      ${dotsSvg}
      ${calloutsSvg}
      <line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="#324058" stroke-width="1" />
      ${xLabelsSvg}
      <text x="${(left + right) / 2}" y="${height - 4}" text-anchor="middle" fill="#6d7c94" font-size="10" font-family="var(--sans)">并行执行槽位数 c（红=超标 · 绿=达标 · 青=生产建议）</text>
    </svg>
  </div>`;
}

function renderLatencyBreakdown(plan) {
  const serviceMean = plan.serviceModel.meanServiceTime;
  const theoMean = plan.theoreticalMetrics.mean;
  const theoWait = Math.max(0, theoMean - serviceMean);
  const prodMean = plan.productionMetrics.mean;
  const prodWait = Math.max(0, prodMean - serviceMean);
  const prodPct = getPercentileEstimate(plan.productionMetrics, plan.percentile);
  const scaleMax = Math.max(theoMean, prodMean, serviceMean, 1);

  const makeRow = (label, capacity, mean, wait, pct, util) => {
    const serviceWidth = Math.max(6, (serviceMean / scaleMax) * 100);
    const waitWidth = Math.max(0, (wait / scaleMax) * 100);
    return `<div class="vg-bar-row">
      <div class="vg-bar-meta">
        <span><b>${label}</b>（${capacity} 槽位 · 利用率 ${(util * 100).toFixed(0)}%）</span>
        <span class="mono">平均 ${formatSeconds(mean)} · 估算 ${plan.percentileLabel} ${formatSeconds(pct)}</span>
      </div>
      <div class="vg-bar-track">
        <div class="vg-bar-service" style="width:${serviceWidth.toFixed(1)}%">处理 ${formatSeconds(serviceMean)}</div>
        ${wait > 0.05 ? `<div class="vg-bar-wait" style="width:${waitWidth.toFixed(1)}%">${waitWidth >= 14 ? `排队 ${formatSeconds(wait)}` : ''}</div>` : ''}
      </div>
      <div class="vg-bar-footnote">其中估算平均排队等待 W_q ≈ ${formatSeconds(wait)}</div>
    </div>`;
  };

  const takeaway =
    plan.production.productionCapacity === plan.theoreticalCapacity
      ? `当前理论最少与生产建议重合（${plan.theoreticalCapacity} 槽位），平均排队等待约 ${formatSeconds(theoWait)}。`
      : `从理论最少 ${plan.theoreticalCapacity} 槽位扩至生产建议 ${plan.production.productionCapacity} 槽位后，平均排队等待从 ${formatSeconds(theoWait)} 降至 ${formatSeconds(prodWait)}，估算 ${plan.percentileLabel} 从 ${formatSeconds(plan.selectedEstimate)} 降至 ${formatSeconds(prodPct)}。`;

  return `<div class="vg-card">
    <div class="vg-card-head">
      <div class="vg-card-title">2. 单次任务耗时拆解：处理时长 vs 排队等待</div>
      <div class="hint">增加槽位只压缩橙色「排队等待」，蓝色「任务自身处理」需靠模型/算子提速。</div>
    </div>
    ${makeRow('理论最少', plan.theoreticalCapacity, theoMean, theoWait, plan.selectedEstimate, plan.theoreticalMetrics.utilization)}
    ${makeRow('生产建议', plan.production.productionCapacity, prodMean, prodWait, prodPct, plan.productionMetrics.utilization)}
    <div class="vg-takeaway">${takeaway}</div>
  </div>`;
}

function renderSingleNodeBox({
  nodeIndex,
  usedSlots,
  slotsPerNode,
  resourcesPerSlot,
  strandedResources,
}) {
  const slotsHtml = [];
  for (let slot = 0; slot < slotsPerNode; slot += 1) {
    const isUsed = slot < usedSlots;
    const units =
      resourcesPerSlot <= 8
        ? Array.from({ length: resourcesPerSlot }, () => '<span class="vg-unit"></span>').join('')
        : `<span class="vg-unit-count">${resourcesPerSlot}u</span>`;
    slotsHtml.push(
      `<div class="vg-slot ${isUsed ? 'used' : 'headroom'}" title="${isUsed ? `已用槽位（占 ${resourcesPerSlot} 单元）` : `装箱余量槽位（占 ${resourcesPerSlot} 单元）`}">${units}</div>`,
    );
  }
  if (strandedResources > 0) {
    const idleUnits =
      strandedResources <= 8
        ? Array.from({ length: strandedResources }, () => '<span class="vg-unit"></span>').join('')
        : `<span class="vg-unit-count">${strandedResources}u</span>`;
    slotsHtml.push(
      `<div class="vg-slot stranded" title="节点非整除闲置（${strandedResources} 单元）">${idleUnits}</div>`,
    );
  }
  return `<div class="vg-node">
    <div class="vg-node-title">节点 ${nodeIndex}</div>
    <div class="vg-node-body">${slotsHtml.join('')}</div>
  </div>`;
}

function renderSingleNodePacking(plan) {
  const cost = plan.productionCost;
  const requiredSlots = plan.production.productionCapacity;
  const { nodeCount, slotsPerNode, resourcesPerSlot, strandedResourcesPerNode } = cost;

  const fullNodes = Math.floor(requiredSlots / slotsPerNode);
  const remainderSlots = requiredSlots % slotsPerNode;
  const hasPartial = remainderSlots > 0;

  const nodes = [];
  if (nodeCount <= 6) {
    for (let i = 1; i <= nodeCount; i += 1) {
      const used = i <= fullNodes ? slotsPerNode : remainderSlots;
      nodes.push(
        renderSingleNodeBox({
          nodeIndex: i,
          usedSlots: used,
          slotsPerNode,
          resourcesPerSlot,
          strandedResources: strandedResourcesPerNode,
        }),
      );
    }
  } else {
    const shownFull = hasPartial ? 3 : 4;
    for (let i = 1; i <= shownFull; i += 1) {
      nodes.push(
        renderSingleNodeBox({
          nodeIndex: i,
          usedSlots: slotsPerNode,
          slotsPerNode,
          resourcesPerSlot,
          strandedResources: strandedResourcesPerNode,
        }),
      );
    }
    const omittedCount = nodeCount - shownFull - (hasPartial ? 1 : 0);
    nodes.push(
      `<div class="vg-node vg-ellipsis"><span>… 省略 ${omittedCount} 台满载节点</span><small>共 ${nodeCount} 台</small></div>`,
    );
    if (hasPartial) {
      nodes.push(
        renderSingleNodeBox({
          nodeIndex: nodeCount,
          usedSlots: remainderSlots,
          slotsPerNode,
          resourcesPerSlot,
          strandedResources: strandedResourcesPerNode,
        }),
      );
    }
  }

  return `<div class="vg-nodes-grid">${nodes.join('')}</div>`;
}

function renderMultiNodePacking(plan) {
  const cost = plan.productionCost;
  const requiredSlots = plan.production.productionCapacity;
  const { nodesPerSlot, resourcesPerNode, resourcesPerSlot, strandedResourcesPerSlot } = cost;
  const shownSlots = Math.min(requiredSlots, 2);

  const groups = [];
  for (let slotIndex = 1; slotIndex <= shownSlots; slotIndex += 1) {
    let remaining = resourcesPerSlot;
    const innerNodes = [];
    for (let localNode = 1; localNode <= nodesPerSlot; localNode += 1) {
      const usedHere = Math.min(resourcesPerNode, remaining);
      const idleHere = resourcesPerNode - usedHere;
      remaining -= usedHere;
      const usedBlock =
        usedHere > 0
          ? `<div class="vg-slot used">${usedHere <= 8 ? Array.from({ length: usedHere }, () => '<span class="vg-unit"></span>').join('') : `<span class="vg-unit-count">${usedHere}u</span>`}</div>`
          : '';
      const idleBlock =
        idleHere > 0
          ? `<div class="vg-slot stranded">${idleHere <= 8 ? Array.from({ length: idleHere }, () => '<span class="vg-unit"></span>').join('') : `<span class="vg-unit-count">${idleHere}u</span>`}</div>`
          : '';
      const globalNodeNum = (slotIndex - 1) * nodesPerSlot + localNode;
      innerNodes.push(
        `<div class="vg-node"><div class="vg-node-title">节点 ${globalNodeNum}</div><div class="vg-node-body">${usedBlock}${idleBlock}</div></div>`,
      );
    }
    groups.push(`<div class="vg-multi-group">
      <div class="vg-multi-label">执行槽位 ${slotIndex}（横跨 ${nodesPerSlot} 节点 · 占 ${resourcesPerSlot} 单元${strandedResourcesPerSlot > 0 ? ` · 闲置 ${strandedResourcesPerSlot} 单元` : ''}）</div>
      <div class="vg-multi-nodes">${innerNodes.join('')}</div>
    </div>`);
  }

  if (requiredSlots > shownSlots) {
    groups.push(
      `<div class="vg-node vg-ellipsis"><span>… 其余 ${requiredSlots - shownSlots} 个跨节点槽位</span><small>共 ${requiredSlots} 槽位 · ${cost.nodeCount} 台节点</small></div>`,
    );
  }

  return `<div class="vg-multi-list">${groups.join('')}</div>`;
}

function renderNodePackingDiagram(plan) {
  const cost = plan.productionCost;
  const requiredSlots = plan.production.productionCapacity;
  const subtitle =
    cost.placement === 'multi-node'
      ? `生产建议 ${requiredSlots} 槽位，每槽位占 ${cost.resourcesPerSlot} 单元、独占 ${cost.nodesPerSlot} 个节点 → 共 ${cost.nodeCount} 台节点。`
      : `生产建议 ${requiredSlots} 槽位，每节点 ${cost.resourcesPerNode} 单元可装 ${cost.slotsPerNode} 槽位 → 向上取整采购 ${cost.nodeCount} 台节点。`;

  const body =
    cost.placement === 'multi-node'
      ? renderMultiNodePacking(plan)
      : renderSingleNodePacking(plan);

  return `<div class="vg-card vg-card-wide">
    <div class="vg-card-head">
      <div class="vg-card-title">3. 整节点装箱示意：为什么「所需资源成本」与「整节点采购成本」不同？</div>
      <div class="hint">${subtitle}</div>
    </div>
    ${body}
    <div class="vg-legend">
      <span><i class="swatch used"></i>已分配槽位（计入所需资源成本）</span>
      <span><i class="swatch headroom"></i>整机取整余量槽位（计入整节点采购成本）</span>
      <span><i class="swatch stranded"></i>节点非整除闲置资源（无法再装完整槽位）</span>
    </div>
  </div>`;
}

function renderImpossibleObjectiveGuide(plan) {
  const maxVal = Math.max(plan.servicePercentile, plan.objectiveSeconds, 1);
  const serviceWidth = (plan.servicePercentile / maxVal) * 100;
  const goalWidth = (plan.objectiveSeconds / maxVal) * 100;
  return `<div class="vg-card vg-card-wide">
    <div class="vg-card-head">
      <div class="vg-card-title">为什么当前目标无法通过增加槽位达成？</div>
      <div class="hint">即使完全不排队（等待 = 0），任务自身处理耗时分位也已经超过你设定的完成时延目标。</div>
    </div>
    <div class="vg-bar-row">
      <div class="vg-bar-meta"><span>你设定的 ${plan.percentileLabel} 目标上限</span><span class="mono" style="color:var(--red)">${formatSeconds(plan.objectiveSeconds)}</span></div>
      <div class="vg-bar-track"><div class="vg-bar-wait" style="width:${goalWidth.toFixed(1)}%;background:var(--red)">目标 ${formatSeconds(plan.objectiveSeconds)}</div></div>
    </div>
    <div class="vg-bar-row">
      <div class="vg-bar-meta"><span>任务自身处理时长 ${plan.percentileLabel}（0 排队物理下界）</span><span class="mono" style="color:var(--sky)">${formatSeconds(plan.servicePercentile)}</span></div>
      <div class="vg-bar-track"><div class="vg-bar-service" style="width:${serviceWidth.toFixed(1)}%">自身耗时 ${formatSeconds(plan.servicePercentile)}</div></div>
    </div>
  </div>`;
}

export function renderVisualExplainer(plan) {
  if (!plan) {
    return '<div class="hint">修正上方无效输入后，这里会自动生成与你当前参数同步的图解。</div>';
  }
  if (plan.status === 'impossible-objective') {
    return renderImpossibleObjectiveGuide(plan);
  }
  if (plan.status !== 'found') {
    return '<div class="hint">填写有效流量并在安全搜索范围内求解后，这里会生成实时数据流、时延拐点曲线与节点装箱图解。</div>';
  }

  return `${renderFlowPipeline(plan)}
    <div class="vg-grid">
      ${renderLatencyCurveSvg(plan)}
      ${renderLatencyBreakdown(plan)}
      ${renderNodePackingDiagram(plan)}
    </div>`;
}

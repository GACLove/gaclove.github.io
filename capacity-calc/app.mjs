import { renderVisualExplainer } from './explainer.mjs';
import {
  createEmpiricalServiceModel,
  createUniformServiceModel,
  createWorkloadMixServiceModel,
  describeNodePackaging,
  evaluateCapacityPlan,
  getPercentileSpec,
  resolveLinkedNodePricing,
  runSimulationCheck,
} from './model.mjs';
import {
  SHARED_SCENARIO_VALUE_IDS,
  encodeSharedScenarioUrl,
  formatPriceInput,
  isCompressedScenarioHash,
  parseSharedScenarioFromUrl,
  parseSharedScenarioFromUrlSync,
} from './scenario.mjs';

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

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

function formatPackagingSummary(layout, pricing) {
  let text;
  if (layout.placement === 'single-node') {
    const stranded =
      layout.strandedResourcesPerNode > 0
        ? `，每节点闲置 ${layout.strandedResourcesPerNode} 资源单元`
        : '';
    text = `单机部署：每节点 ${layout.slotsPerNode} 个执行槽位（单槽位占 ${layout.resourcesPerSlot} 资源单元${stranded}）`;
  } else {
    const stranded =
      layout.strandedResourcesPerSlot > 0
        ? `，每槽位闲置 ${layout.strandedResourcesPerSlot} 资源单元`
        : '';
    text = `跨节点部署：每执行槽位独占 ${layout.nodesPerSlot} 个节点（单槽位占 ${layout.resourcesPerSlot} 资源单元${stranded}）`;
  }
  if (pricing.monthlySlotPrice !== null) {
    text += ` · 折合单槽位 ${formatCost(pricing.monthlySlotPrice)} /月`;
  }
  return text;
}

function formatPolicySummary({ arrivalCv, peakFactor, maxUtilization, redundancy }) {
  const util =
    maxUtilization === null
      ? '不限利用率'
      : `利用率 ≤ ${(maxUtilization * 100).toFixed(0)}%`;
  return `C_a ${arrivalCv.toFixed(1)} · 峰值 ${peakFactor.toFixed(1)}× · ${util} · N+${redundancy}`;
}

function formatHeroBreakdown(cost) {
  if (cost.placement === 'multi-node') {
    return `<div class="kv-strip">
      <div class="kv-item"><div class="kv-label">跨节点规格</div><div class="kv-val">每槽位 ${cost.nodesPerSlot} 节点</div></div>
      <div class="kv-item"><div class="kv-label">需求 / 已采购资源</div><div class="kv-val">${cost.requiredResources} / ${cost.allocatedResources} 单元</div></div>
      <div class="kv-item"><div class="kv-label">资源余量</div><div class="kv-val">${cost.resourceHeadroom} 单元</div></div>
    </div>`;
  }
  return `<div class="kv-strip">
    <div class="kv-item"><div class="kv-label">已采购槽位</div><div class="kv-val">${cost.allocatedCapacity} 个</div></div>
    <div class="kv-item"><div class="kv-label">需求 / 已采购资源</div><div class="kv-val">${cost.requiredResources} / ${cost.allocatedResources} 单元</div></div>
    <div class="kv-item"><div class="kv-label">装箱余量</div><div class="kv-val">${cost.packagingHeadroom} 槽位 / ${cost.resourceHeadroom} 单元</div></div>
  </div>`;
}

function formatBaselinePackaging(cost) {
  if (cost.placement === 'multi-node') {
    return `每槽位 ${cost.nodesPerSlot} 节点 · 资源余量 ${cost.resourceHeadroom}`;
  }
  return `已采购 ${cost.allocatedCapacity} 槽位 · 余量 ${cost.packagingHeadroom} 槽位 / ${cost.resourceHeadroom} 单元`;
}

function renderCapacitySummary(plan, { maxUtilization, trafficMode, dailyTaskVolume }) {
  const utilizationPolicy =
    maxUtilization === null
      ? '不限制利用率'
      : `利用率 ≤ ${(maxUtilization * 100).toFixed(0)}%`;
  const {
    theoreticalCapacity,
    theoreticalMetrics,
    selectedEstimate,
    percentileLabel,
    production,
    theoreticalCost,
    productionCost,
  } = plan;

  let html = `<div class="verdict-hero">
      <div class="verdict-top">
        <span class="verdict-badge">生产建议（推荐采购）</span>
        <span class="verdict-policy">${utilizationPolicy} · N+${production.redundancy}</span>
      </div>
      <div class="hero-metrics">
        <div class="hero-metric"><span class="hero-num">${production.productionCapacity}</span><span class="hero-unit">个执行槽位</span></div>
        <span class="hero-arrow">→</span>
        <div class="hero-metric"><span class="hero-num node-num">${productionCost.nodeCount}</span><span class="hero-unit">个节点</span></div>
      </div>
      ${formatHeroBreakdown(productionCost)}
    </div>
    <div class="baseline-strip">
      <div class="baseline-main">
        <span class="baseline-tag">理论最少</span>
        <span class="baseline-num">${theoreticalCapacity} 槽位 → ${theoreticalCost.nodeCount} 节点</span>
      </div>
      <div class="baseline-meta">利用率 ${(theoreticalMetrics.utilization * 100).toFixed(0)}% · 估算 ${percentileLabel} ${formatSeconds(selectedEstimate)} · ${formatBaselinePackaging(theoreticalCost)}</div>
    </div>`;

  if (productionCost.monthlyRequiredResourceCost === null) {
    html +=
      '<div class="cost-empty">在左侧填写「单资源单元月成本」或「单节点月成本」，即可展开月成本与单任务成本对照。</div>';
    return html;
  }

  const quoteCards = [
    {
      label: '所需资源成本',
      monthly: 'monthlyRequiredResourceCost',
      perTask: 'requiredResourceCostPerTask',
      hint: '需求槽位 × 单槽位占用 × 单资源单元月成本（不含装箱余量）',
      primary: false,
    },
    {
      label: '整节点采购成本',
      monthly: 'monthlyNodeCost',
      perTask: 'nodeCostPerTask',
      hint: '完整节点数 × 单节点月成本（包含装箱余量）',
      primary: true,
    },
  ].map((quote) => {
    const productionMonthly = productionCost[quote.monthly];
    const theoreticalMonthly = theoreticalCost[quote.monthly];
    const productionPerTask = productionCost[quote.perTask];
    const perTask =
      productionPerTask === null
        ? ''
        : `<div class="per-task-cost"><div>· 生产 ${productionPerTask.toFixed(3)} / 任务</div><div>· 理论 ${theoreticalCost[quote.perTask].toFixed(3)} / 任务</div></div>`;
    return `<div class="quote ${quote.primary ? 'primary-quote' : ''}">
      <div class="quote-label">${quote.label}</div>
      <div class="quote-main">生产 ${formatCost(productionMonthly)} /月</div>
      <div class="quote-sub">理论 ${formatCost(theoreticalMonthly)} /月</div>
      <div class="quote-hint">${quote.hint}</div>
      ${perTask}
    </div>`;
  });

  html += `<div class="cost-block">
    <div class="hint">月成本对照 · 所需资源与整节点采购对照展示，不相加</div>
    <div class="quote-grid">${quoteCards.join('')}</div>`;
  if (trafficMode === 'direct') {
    html +=
      '<div class="hint" style="margin-top:8px">直接速率模式没有独立每日任务量，因此不估算单任务成本。</div>';
  } else {
    html += `<div class="hint" style="margin-top:8px">单任务折算基于月任务量 ${Math.round(dailyTaskVolume * 30).toLocaleString()}</div>`;
  }
  html += '</div>';
  return html;
}

function renderPlanDetails(plan) {
  const {
    observedRate,
    designArrivalRate,
    peakFactor,
    arrivalCv,
    offeredLoad,
    serviceModel,
    percentile,
    percentileLabel,
    servicePercentile,
    neighborhood,
  } = plan;
  const { meanServiceTime, serviceCv } = serviceModel;
  const highlightedPercentile = Math.round(percentile * 100);

  let html = `<div class="diag-grid">
    <div class="stat"><div class="l">高峰时段平均速率</div><div class="v" style="color:var(--sky)">${formatRate(observedRate)}</div><div class="s">观察窗口</div></div>
    <div class="stat"><div class="l">设计到达率</div><div class="v" style="color:var(--accent)">${formatRate(designArrivalRate)}</div><div class="s">峰值系数 ${peakFactor.toFixed(1)}×</div></div>
    <div class="stat"><div class="l">到达变异 C_a</div><div class="v" style="color:${arrivalCv <= 1 ? 'var(--green)' : 'var(--amber)'}">${arrivalCv.toFixed(2)}</div><div class="s">到达间隔近似</div></div>
    <div class="stat"><div class="l">负载量 a</div><div class="v" style="color:var(--accent)">${offeredLoad.toFixed(1)}</div><div class="s">平均在处理任务数</div></div>
  </div>`;

  html += `<div class="diag-grid three">
    <div class="stat"><div class="l">服务变异 C_s</div><div class="v" style="color:${serviceCv < 0.4 ? 'var(--green)' : 'var(--amber)'}">${serviceCv.toFixed(2)}</div><div class="s">越小越集中</div></div>
    <div class="stat"><div class="l">平均处理时长 E[S]</div><div class="v">${meanServiceTime.toFixed(0)}s</div></div>
    <div class="stat"><div class="l">${percentileLabel} 服务时间下界</div><div class="v" style="color:var(--muted)">${Math.round(servicePercentile)}s</div><div class="s">无排队时</div></div>
  </div>`;

  html += `<div class="hint" style="margin:12px 0 6px">最小解附近各容量的估算完成时延（绿=达标，高亮列=${percentileLabel}）</div><div class="scroll"><table>
    <tr><th>执行槽位</th><th>利用率</th><th>估算平均</th><th class="${highlightedPercentile === 90 ? 'colhi' : ''}">估算 P90</th><th class="${highlightedPercentile === 95 ? 'colhi' : ''}">估算 P95</th><th class="${highlightedPercentile === 99 ? 'colhi' : ''}">估算 P99</th><th></th></tr>`;

  for (const row of neighborhood) {
    const classes = `${row.meetsObjective ? 'meets ' : ''}${row.isMinimum ? 'first' : ''}`;
    html += `<tr class="${classes}"><td>${row.capacity}</td><td>${(row.metrics.utilization * 100).toFixed(0)}%</td><td>${formatSeconds(row.metrics.mean)}</td>
      <td class="${highlightedPercentile === 90 ? 'colhi' : ''}">${formatSeconds(row.metrics.p90)}</td><td class="${highlightedPercentile === 95 ? 'colhi' : ''}">${formatSeconds(row.metrics.p95)}</td><td class="${highlightedPercentile === 99 ? 'colhi' : ''}">${formatSeconds(row.metrics.p99)}</td><td>${row.meetsObjective ? '✓' : ''}</td></tr>`;
  }

  html += '</table></div>';
  html +=
    '<div class="note">当前结果是快速工程估算，不是生产实测值。适用于任务进入公共队列、执行槽位同质且每槽位单并发的系统；多阶段流水线、动态批处理与优先级调度不在当前模型范围内。</div>';
  return html;
}

function renderSimulationReport(result, { scenario, seed, warmupTasks, measuredTasks, repetitions }) {
  const { key: metricName, label: percentileLabel } = getPercentileSpec(scenario.percentile);
  let html =
    result.status === 'found'
      ? `<div class="note">仿真校验建议：至少 <b>${result.recommendedCapacity} 个执行槽位</b>（${percentileLabel} 的 95% 区间上界 ≤ ${scenario.objectiveSeconds}s）。</div>`
      : '<div class="warn" style="margin-top:10px"><b>在仿真安全搜索上限内未找到可信达标容量。</b></div>';

  html += `<div class="scroll"><table><tr><th>执行槽位</th><th>${percentileLabel} 点估计</th><th>95% 区间</th><th>判定</th></tr>`;
  for (const evaluation of result.evaluations) {
    const metric = evaluation.simulation[metricName];
    html += `<tr class="${evaluation.meetsObjective ? 'meets' : ''}"><td>${evaluation.capacity}</td><td>${formatSeconds(metric.estimate)}</td><td>${formatSeconds(metric.lower)} – ${formatSeconds(metric.upper)}</td><td>${evaluation.meetsObjective ? '✓' : '未可信达标'}</td></tr>`;
  }
  html += `</table></div><div class="hint" style="margin-top:8px">Gamma renewal 到达；种子 ${seed}；预热 ${warmupTasks.toLocaleString()}；每个候选 ${repetitions} 次 × ${measuredTasks.toLocaleString()} 个计量任务。区间反映抽样不确定性，不是生产保证。</div>`;
  return html;
}

export function mountCapacityPlanner({
  document,
  window,
  navigator,
  Worker,
  workerUrl = './simulation-worker.mjs',
}) {
  let selectedPercentile = 0.95;
  let trafficMode = 'derive';
  let latestScenario = null;
  let scenarioRevision = 0;
  let pricingBasis = null;

  const byId = (id) => document.getElementById(id);

  function setText(id, value) {
    const el = byId(id);
    if (el) el.textContent = value;
  }

  function setHtml(id, value) {
    const el = byId(id);
    if (el) el.innerHTML = value;
  }

  function parseOptionalNumber(id) {
    const text = byId(id).value.trim();
    return text === '' ? undefined : Number(text);
  }

  function resolveActivePricingBasis() {
    return (
      pricingBasis ||
      (byId('nodePrice').value.trim() !== ''
        ? 'node'
        : byId('resourcePrice').value.trim() !== ''
          ? 'resource'
          : null)
    );
  }

  function readArrivalPattern() {
    const selectedPattern = byId('arrivalPattern').value;
    const isCustom = selectedPattern === 'custom';
    return {
      isCustom,
      arrivalCv: isCustom
        ? Math.max(0.05, Number.parseFloat(byId('arrivalCv').value) || 1)
        : Number.parseFloat(selectedPattern),
    };
  }

  function readServiceModel() {
    const kind = byId('serviceModelKind').value;
    if (kind === 'mix') {
      return {
        model: createWorkloadMixServiceModel(byId('workloadMix').value),
        label: 'Workload Mix',
      };
    }
    if (kind === 'empirical') {
      return {
        model: createEmpiricalServiceModel(byId('empiricalSamples').value),
        label: '实测经验分布',
      };
    }
    const minServiceTime = Number.parseFloat(byId('tmin').value);
    const maxServiceTime = Number.parseFloat(byId('tmax').value);
    return {
      model: createUniformServiceModel({ minServiceTime, maxServiceTime }),
      label: 'Uniform 区间',
    };
  }

  function readNodePricing() {
    const resourcesPerNode = Number(byId('resourcesPerNode').value);
    const resourcesPerSlot = Number(byId('resourcesPerSlot').value);
    const layout = describeNodePackaging({ resourcesPerNode, resourcesPerSlot });
    const linked = resolveLinkedNodePricing({
      resourcesPerNode,
      resourcesPerSlot,
      monthlyResourcePrice: parseOptionalNumber('resourcePrice'),
      monthlyNodePrice: parseOptionalNumber('nodePrice'),
    });
    return {
      resourcesPerNode,
      resourcesPerSlot,
      layout,
      ...linked,
    };
  }

  function getTraffic() {
    if (trafficMode === 'direct') {
      return {
        arrivalRate:
          (Number.parseFloat(byId('rate').value) || 0) /
          Number.parseFloat(byId('unit').value),
        dailyTaskVolume: undefined,
      };
    }
    const dailyTaskVolume = Number.parseFloat(byId('daily').value) || 0;
    const peakHours = Math.max(
      0.01,
      Number.parseFloat(byId('peakHrs').value) || 1,
    );
    const peakShare = (Number.parseFloat(byId('share').value) || 0) / 100;
    return {
      arrivalRate: (dailyTaskVolume * peakShare) / (peakHours * 3600),
      dailyTaskVolume,
    };
  }

  function syncScenarioControls() {
    document.querySelectorAll('#pctSeg button').forEach((button) => {
      button.classList.toggle(
        'on',
        Number.parseFloat(button.dataset.p) === selectedPercentile,
      );
    });
    document.querySelectorAll('#modeSeg button').forEach((button) => {
      button.classList.toggle('on', button.dataset.m === trafficMode);
    });
    byId('directMode').classList.toggle('hidden', trafficMode !== 'direct');
    byId('deriveMode').classList.toggle('hidden', trafficMode !== 'derive');
    const serviceKind = byId('serviceModelKind').value;
    byId('uniformServiceMode').classList.toggle('hidden', serviceKind !== 'uniform');
    byId('mixServiceMode').classList.toggle('hidden', serviceKind !== 'mix');
    byId('empiricalServiceMode').classList.toggle(
      'hidden',
      serviceKind !== 'empirical',
    );
    byId('arrivalCvCustomRow').classList.toggle(
      'hidden',
      byId('arrivalPattern').value !== 'custom',
    );
  }

  function syncLinkedPricing(source) {
    pricingBasis = source;
    const sourceId = source === 'resource' ? 'resourcePrice' : 'nodePrice';
    const targetId = source === 'resource' ? 'nodePrice' : 'resourcePrice';
    const text = byId(sourceId).value.trim();
    if (text === '') {
      byId(targetId).value = '';
      render();
      return;
    }
    const value = Number(text);
    const resourcesPerNode = Number(byId('resourcesPerNode').value);
    const resourcesPerSlot = Number(byId('resourcesPerSlot').value);
    if (
      Number.isFinite(value) &&
      value >= 0 &&
      Number.isInteger(resourcesPerNode) &&
      resourcesPerNode > 0
    ) {
      const pricing = resolveLinkedNodePricing({
        resourcesPerNode,
        resourcesPerSlot:
          Number.isInteger(resourcesPerSlot) && resourcesPerSlot > 0
            ? resourcesPerSlot
            : 1,
        ...(source === 'resource'
          ? { monthlyResourcePrice: value }
          : { monthlyNodePrice: value }),
      });
      byId(targetId).value = formatPriceInput(
        source === 'resource'
          ? pricing.monthlyNodePrice
          : pricing.monthlyResourcePrice,
      );
    }
    render();
  }

  function applyParsedScenario(parsed) {
    if (!parsed) return;
    for (const id of SHARED_SCENARIO_VALUE_IDS) {
      if (parsed.values[id] !== undefined) {
        byId(id).value = parsed.values[id];
      }
    }
    byId('resourcePrice').value = '';
    byId('nodePrice').value = '';
    byId('shareCosts').checked = false;
    pricingBasis = null;

    if (parsed.pricing) {
      byId('resourcePrice').value = formatPriceInput(
        parsed.pricing.monthlyResourcePrice,
      );
      byId('nodePrice').value = formatPriceInput(
        parsed.pricing.monthlyNodePrice,
      );
      byId('shareCosts').checked = true;
      pricingBasis = parsed.pricing.basis;
    }

    selectedPercentile = parsed.percentile;
    trafficMode = parsed.trafficMode;
    syncScenarioControls();
    byId('shareStatus').textContent = '已载入分享方案';
  }

  function renderInitial() {
    const initialBasis = resolveActivePricingBasis();
    if (initialBasis) syncLinkedPricing(initialBasis);
    else render();
  }

  function initializeFromHash() {
    const { href, hash } = window.location;
    if (isCompressedScenarioHash(hash)) {
      renderInitial();
      return parseSharedScenarioFromUrl({
        href,
        hash,
        defaultResourcesPerNode: byId('resourcesPerNode').value,
        defaultResourcesPerSlot: byId('resourcesPerSlot').value,
      })
        .then((parsed) => {
          applyParsedScenario(parsed);
          renderInitial();
        })
        .catch((error) => {
          byId('shareStatus').textContent = `⚠ 分享链接无效：${error.message}`;
        });
    }

    try {
      const parsed = parseSharedScenarioFromUrlSync({
        href,
        hash,
        defaultResourcesPerNode: byId('resourcesPerNode').value,
        defaultResourcesPerSlot: byId('resourcesPerSlot').value,
      });
      applyParsedScenario(parsed);
    } catch (error) {
      byId('shareStatus').textContent = `⚠ 分享链接无效：${error.message}`;
    }
    renderInitial();
    return Promise.resolve();
  }

  function readSimulationInteger(id) {
    const text = byId(id).value.trim();
    return text === '' ? Number.NaN : Number(text);
  }

  function executeSimulation(input) {
    if (typeof Worker === 'undefined') {
      return Promise.resolve(runSimulationCheck(input));
    }
    return new Promise((resolve, reject) => {
      const worker = new Worker(workerUrl, { type: 'module' });
      worker.onmessage = ({ data }) => {
        worker.terminate();
        if (data.error) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.onerror = (event) => {
        worker.terminate();
        reject(new Error(event.message || '仿真 Worker 运行失败'));
      };
      worker.postMessage(input);
    });
  }

  function render() {
    scenarioRevision += 1;
    latestScenario = null;
    byId('resultContext').textContent = '';
    byId('detailsOut').innerHTML = '';
    setText('detailsSummary', '');
    setHtml('visualGuideOut', renderVisualExplainer(null));
    byId('simulationResult').innerHTML =
      '解析输入已变化；需要时请重新运行仿真校验。';

    const peakFactor = Number.parseFloat(byId('peakFactor').value) || 1;
    const { arrivalCv } = readArrivalPattern();
    const maxUtilization =
      byId('maxUtilization').value === 'none'
        ? null
        : Number.parseFloat(byId('maxUtilization').value);
    const redundancy = Math.max(
      0,
      Number.parseInt(byId('redundancy').value, 10) || 0,
    );
    setText(
      'policySummary',
      formatPolicySummary({ arrivalCv, peakFactor, maxUtilization, redundancy }),
    );

    let service;
    try {
      service = readServiceModel();
      byId('serviceError').classList.add('hidden');
      byId('serviceError').textContent = '';
    } catch (error) {
      byId('serviceError').classList.remove('hidden');
      byId('serviceError').textContent = `⚠ ${error.message}`;
      byId('out').innerHTML =
        '<div class="cost-empty">请先修正服务时间模型输入。</div>';
      return;
    }

    let pricing;
    try {
      pricing = readNodePricing();
      byId('costError').classList.add('hidden');
      byId('costError').textContent = '';
      byId('packagingSummary').textContent = formatPackagingSummary(
        pricing.layout,
        pricing,
      );
    } catch (error) {
      byId('packagingSummary').textContent = '';
      byId('costError').classList.remove('hidden');
      byId('costError').textContent = `⚠ ${error.message}`;
      byId('out').innerHTML =
        '<div class="cost-empty">请先修正整节点采购与成本输入。</div>';
      return;
    }

    const objectiveSeconds = Math.max(
      1,
      Number.parseFloat(byId('tol').value) || 150,
    );
    const traffic = getTraffic();

    const plan = evaluateCapacityPlan({
      serviceModel: service.model,
      observedRate: traffic.arrivalRate,
      dailyTaskVolume: traffic.dailyTaskVolume,
      peakFactor,
      arrivalCv,
      percentile: selectedPercentile,
      objectiveSeconds,
      maxUtilization,
      redundancy,
      resourcesPerNode: pricing.resourcesPerNode,
      resourcesPerSlot: pricing.resourcesPerSlot,
      monthlyResourcePrice: pricing.monthlyResourcePrice,
      monthlyNodePrice: pricing.monthlyNodePrice,
    });

    byId('resultContext').textContent = `${service.label} · 设计到达率 ${formatRate(plan.designArrivalRate)} · C_a ${arrivalCv.toFixed(2)} · 估算 ${plan.percentileLabel} ≤ ${objectiveSeconds}s`;

    if (trafficMode === 'derive') {
      const peakShare = (Number.parseFloat(byId('share').value) || 0) / 100;
      const peakTasks = traffic.dailyTaskVolume * peakShare;
      let derivedText = `高峰平均速率 ≈ ${formatRate(traffic.arrivalRate)}（${Math.round(peakTasks)} 任务 / ${byId('peakHrs').value}h）`;
      if (peakFactor !== 1) {
        derivedText += ` · 设计到达率 ${formatRate(plan.designArrivalRate)}`;
      }
      if (
        (Number.parseFloat(byId('peakHrs').value) || 1) * 3600 <
        10 * service.model.meanServiceTime
      ) {
        derivedText += ' ⚠ 窗口过短，稳态近似可能不可靠';
      }
      byId('derivedRate').textContent = derivedText;
    }

    if (plan.status === 'impossible-objective') {
      byId('out').innerHTML = `<div class="warn"><b>⚠ 服务目标不高于任务处理时长本身的 ${plan.percentileLabel}（≈ ${Math.round(plan.servicePercentile)}s）</b>
        <div class="hint" style="margin-top:6px">增加执行槽位只能减少排队，不能缩短任务自身的处理时长。请优化处理时长或放宽服务目标。</div></div>`;
      setHtml('visualGuideOut', renderVisualExplainer(plan));
      return;
    }
    if (plan.status === 'no-traffic') {
      byId('out').innerHTML =
        '<div class="cost-empty">请填写每日任务量或持续到达率。</div>';
      setHtml('visualGuideOut', renderVisualExplainer(plan));
      return;
    }
    if (plan.status !== 'found') {
      byId('out').innerHTML = `<div class="warn"><b>⚠ 在安全搜索上限内未找到可行容量</b>
        <div class="hint" style="margin-top:6px">请检查输入规模与服务目标；计算器不会用“至少多少”代替未找到的答案。</div></div>`;
      setHtml('visualGuideOut', renderVisualExplainer(plan));
      return;
    }

    latestScenario = plan.simulationScenario;
    byId('out').innerHTML = renderCapacitySummary(plan, {
      maxUtilization,
      trafficMode,
      dailyTaskVolume: traffic.dailyTaskVolume,
    });
    setText(
      'detailsSummary',
      `负载量 a=${plan.offeredLoad.toFixed(1)} · E[S]=${plan.serviceModel.meanServiceTime.toFixed(0)}s`,
    );
    byId('detailsOut').innerHTML = renderPlanDetails(plan);
    setHtml('visualGuideOut', renderVisualExplainer(plan));
  }

  document.querySelectorAll('#pctSeg button').forEach((button) => {
    button.onclick = () => {
      selectedPercentile = Number.parseFloat(button.dataset.p);
      syncScenarioControls();
      render();
    };
  });

  document.querySelectorAll('#modeSeg button').forEach((button) => {
    button.onclick = () => {
      trafficMode = button.dataset.m;
      syncScenarioControls();
      render();
    };
  });

  [
    'tol',
    'tmin',
    'tmax',
    'workloadMix',
    'empiricalSamples',
    'rate',
    'unit',
    'daily',
    'peakHrs',
    'share',
    'arrivalCv',
    'peakFactor',
    'maxUtilization',
    'redundancy',
    'resourcesPerSlot',
  ].forEach((id) => {
    byId(id).addEventListener('input', render);
  });

  byId('resourcePrice').addEventListener('input', () =>
    syncLinkedPricing('resource'),
  );
  byId('nodePrice').addEventListener('input', () => syncLinkedPricing('node'));
  byId('resourcesPerNode').addEventListener('input', () => {
    const basis = resolveActivePricingBasis();
    if (basis) syncLinkedPricing(basis);
    else render();
  });

  byId('serviceModelKind').addEventListener('input', () => {
    syncScenarioControls();
    render();
  });

  byId('arrivalPattern').addEventListener('input', () => {
    syncScenarioControls();
    render();
  });

  byId('copyShareLink').onclick = async () => {
    try {
      const values = {};
      for (const id of SHARED_SCENARIO_VALUE_IDS) {
        values[id] = byId(id).value;
      }

      let pricing = null;
      if (byId('shareCosts').checked) {
        const basis = resolveActivePricingBasis();
        if (basis) {
          readNodePricing();
          pricing = {
            basis,
            value: byId(basis === 'node' ? 'nodePrice' : 'resourcePrice').value,
          };
        }
      }

      const { url, includesPricing } = await encodeSharedScenarioUrl({
        baseHref: window.location.href,
        percentile: selectedPercentile,
        trafficMode,
        values,
        pricing,
      });

      if (!navigator?.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('当前浏览器不支持自动复制');
      }
      await navigator.clipboard.writeText(url);
      byId('shareStatus').textContent = includesPricing
        ? '✓ 短链已复制（含单价）'
        : '✓ 短链已复制（不含单价）';
    } catch (error) {
      byId('shareStatus').textContent = `⚠ ${error.message}`;
    }
  };

  byId('runSimulation').onclick = async () => {
    if (!latestScenario) {
      byId('simulationResult').textContent = '请先提供有效的解析输入。';
      return;
    }
    const scenario = latestScenario;
    const revision = scenarioRevision;
    const button = byId('runSimulation');
    button.disabled = true;
    button.textContent = '校验中…';
    byId('simulationResult').textContent = '正在运行带预热的重复离散事件仿真…';
    try {
      const warmupTasks = readSimulationInteger('warmupTasks');
      const measuredTasks = readSimulationInteger('measuredTasks');
      const repetitions = readSimulationInteger('repetitions');
      const seed = readSimulationInteger('simulationSeed');
      const result = await executeSimulation({
        ...scenario,
        warmupTasks,
        measuredTasks,
        repetitions,
        seed,
      });
      if (revision !== scenarioRevision) {
        byId('simulationResult').textContent =
          '解析输入已变化；已忽略旧场景的仿真结果，请重新运行。';
        return;
      }
      byId('simulationResult').innerHTML = renderSimulationReport(result, {
        scenario,
        seed,
        warmupTasks,
        measuredTasks,
        repetitions,
      });
    } catch (error) {
      if (revision !== scenarioRevision) {
        byId('simulationResult').textContent =
          '解析输入已变化；已忽略旧场景的仿真结果，请重新运行。';
      } else {
        byId('simulationResult').innerHTML = `<div class="warn"><b>⚠ 仿真输入无效</b><div class="hint">${escapeHtml(error.message)}</div></div>`;
      }
    } finally {
      button.disabled = false;
      button.textContent = '运行校验';
    }
  };

  const ready = initializeFromHash();

  return { render, ready };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  mountCapacityPlanner({
    document,
    window,
    navigator: globalThis.navigator,
    Worker: globalThis.Worker,
  });
}

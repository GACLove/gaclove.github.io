#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
capacity_calc.py — 容量规划 / 成本估算脚本

公式提取自 source/capacity-calc/{index.html,model.mjs}。
适用模型：公共队列 + 同质执行槽位 + 每槽位同时处理一个任务。

核心公式：
  λ            = 每日任务量 × 高峰占比 ÷ (高峰小时 × 3600)     （或直接给定速率）
  λ_design     = λ × 峰值系数
  a            = λ_design × E[S]                                （负载量，槽位数必须 > a）
  C            = ErlangC(c, a)，ρ = a / c
  W_q          ≈ C/(cμ − λ_design) × (C_a² + C_s²)/2            （G/G/c 近似）
  Pp 完成时延  = 数值反求 totalSurvival(t) = 1 − p               （条件指数等待混合）
  c*           = 最小的 c，使估算 Pp(c) ≤ 服务目标
  生产容量     = max(c*, ceil(a/利用率上限)) + 冗余
  节点数       = 单机 ceil(需求槽位 ÷ floor(每节点资源 ÷ 单槽位占用))
                 跨节点 需求槽位 × ceil(单槽位占用 ÷ 每节点资源)
  所需资源成本 = 需求槽位 × 单槽位占用 × 单资源单元月成本
  整节点成本   = 节点数 × 单节点月成本
  单任务成本   = 月成本 ÷ (每日任务量 × 30)

用法示例：
  python3 capacity_calc.py --daily 5000 --peak-hours 6 --peak-share 60 \
      --tmin 30 --tmax 90 --percentile 0.95 --objective 150 \
      --arrival-cv 1.0 --peak-factor 1.0 --max-utilization 0.8 \
      --redundancy 1 --resources-per-node 8 --resources-per-slot 4 \
      --node-price 20000

  # 跨节点槽位（16 资源单元/槽位，每节点 8 资源单元）+ 工作负载组合：
  python3 capacity_calc.py --rate 500 --rate-unit hour \
      --mix "30:50,90:50" --objective 150 \
      --resources-per-node 8 --resources-per-slot 16 --node-price 20000
"""

import argparse
import math
import sys


# ---------------------------------------------------------------- 服务时间模型

class UniformServiceModel:
    """区间 [lo, hi] 内均匀分布。"""
    kind = "uniform"

    def __init__(self, lo, hi):
        if lo <= 0 or hi <= 0:
            raise ValueError("任务处理时长必须是大于 0 的有限数值")
        if hi < lo:
            raise ValueError("任务处理时长上限不能小于下限")
        self.lo = lo
        self.hi = hi
        self.mean = (lo + hi) / 2
        self.cv = (hi - lo) / (math.sqrt(3) * (hi + lo))
        self.scv = self.cv ** 2

    def percentile(self, p):
        return self.lo + p * (self.hi - self.lo)

    @property
    def maximum(self):
        return self.hi

    def survival(self, t):
        width = self.hi - self.lo
        if width < 1e-6:
            return 1.0 if t < self.lo else 0.0
        if t <= self.lo:
            return 1.0
        if t >= self.hi:
            return 0.0
        return (self.hi - t) / width

    def queued_survival(self, t, rate):
        width = self.hi - self.lo
        if width < 1e-6:
            return 1.0 if t <= self.lo else math.exp(-rate * (t - self.lo))
        if t <= self.lo:
            return 1.0
        if t >= self.hi:
            return (math.exp(-rate * (t - self.hi))
                    - math.exp(-rate * (t - self.lo))) / (rate * width)
        return ((1 - math.exp(-rate * (t - self.lo))) / rate
                + (self.hi - t)) / width


class MixServiceModel:
    """离散工作负载组合，values = [(时长秒数, 概率), ...]。"""
    kind = "mix"

    def __init__(self, values):
        # values: list of (seconds, probability)
        self.values = sorted(values)
        self.mean = sum(v * p for v, p in self.values)
        var = sum(p * (v - self.mean) ** 2 for v, p in self.values)
        self.cv = math.sqrt(var) / self.mean
        self.scv = self.cv ** 2

    def percentile(self, p):
        cum = 0.0
        for v, prob in self.values:
            cum += prob
            if cum + sys.float_info.epsilon >= p:
                return v
        return self.values[-1][0]

    @property
    def maximum(self):
        return self.values[-1][0]

    def survival(self, t):
        return sum(prob for v, prob in self.values if v > t)

    def queued_survival(self, t, rate):
        total = 0.0
        for v, prob in self.values:
            s = 1.0 if t <= v else math.exp(-rate * (t - v))
            total += prob * s
        return total


def parse_mix(text):
    """解析 "30:50,90:50"（时长:占比%），占比合计必须为 100。"""
    items = []
    total_share = 0.0
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        duration_s, share_s = part.split(":")
        duration = float(duration_s)
        share = float(share_s.replace("%", ""))
        if duration <= 0 or share <= 0:
            raise ValueError("工作负载组合的时长与占比必须大于 0")
        items.append((duration, share))
        total_share += share
    if not items:
        raise ValueError("工作负载组合为空")
    if abs(total_share - 100) > 1e-6:
        raise ValueError(f"占比总和必须为 100%，当前为 {total_share}%")
    return MixServiceModel([(v, s / 100.0) for v, s in items])


# ---------------------------------------------------------------- 排队公式

def erlang_c(capacity, offered_load):
    """Erlang-C 排队概率（用 Erlang-B 递推）。"""
    erlang_b = 1.0
    for slot in range(1, capacity + 1):
        erlang_b = (offered_load * erlang_b) / (slot + offered_load * erlang_b)
    utilization = offered_load / capacity
    if utilization >= 1:
        return 1.0
    return erlang_b / (1 - utilization * (1 - erlang_b))


def total_latency_survival(t, wait_prob, cond_wait_rate, model):
    service_survival = model.survival(t)
    if wait_prob <= 0 or not math.isfinite(cond_wait_rate):
        return service_survival
    queued = model.queued_survival(t, cond_wait_rate)
    return (1 - wait_prob) * service_survival + wait_prob * queued


def estimate_latency_percentile(p, wait_prob, cond_wait_rate, model):
    """数值反求：找 t 使 totalSurvival(t) = 1 − p（二分 60 轮）。"""
    target = 1 - p
    upper = max(model.maximum, 1.0)
    while (total_latency_survival(upper, wait_prob, cond_wait_rate, model) > target
           and upper < 1e9):
        upper *= 2
    lower = 0.0
    for _ in range(60):
        mid = (lower + upper) / 2
        if total_latency_survival(mid, wait_prob, cond_wait_rate, model) > target:
            lower = mid
        else:
            upper = mid
    return (lower + upper) / 2


def estimate_capacity_metrics(capacity, arrival_rate, arrival_cv, model):
    """G/G/c 近似：利用率 / 平均时延 / P90 / P95 / P99。"""
    service_rate = 1.0 / model.mean
    offered_load = arrival_rate * model.mean
    spare_rate = capacity * service_rate - arrival_rate
    if spare_rate <= 0:
        return None  # 不稳定
    wait_prob = erlang_c(capacity, offered_load)
    mean_wait = (wait_prob / spare_rate) * ((arrival_cv ** 2 + model.scv) / 2)
    cond_wait_rate = (wait_prob / mean_wait
                      if wait_prob > 0 and mean_wait > 0
                      else math.inf)
    pct = lambda p: estimate_latency_percentile(p, wait_prob, cond_wait_rate, model)
    return {
        "utilization": offered_load / capacity,
        "mean": mean_wait + model.mean,
        "p90": pct(0.90),
        "p95": pct(0.95),
        "p99": pct(0.99),
    }


def find_minimum_capacity(arrival_rate, arrival_cv, model, percentile,
                          objective_seconds, max_capacity=100_000):
    """从 floor(a)+1 开始倍增 + 二分，找最小可行容量。"""
    p_metric = {0.90: "p90", 0.95: "p95", 0.99: "p99"}[percentile]
    service_percentile = model.percentile(percentile)
    offered_load = arrival_rate * model.mean
    min_stable = max(1, math.floor(offered_load) + 1)
    if objective_seconds <= service_percentile:
        raise SystemExit(
            f"⚠ 服务目标 {objective_seconds}s 不高于任务处理时长本身的 "
            f"P{int(percentile*100)}（≈ {service_percentile:.0f}s）。"
            f"增加槽位只能减少排队，不能缩短任务自身处理时长。")
    if min_stable > max_capacity:
        raise SystemExit("⚠ 在安全搜索上限内未找到可行容量（负载过大）。")

    def meets(c):
        m = estimate_capacity_metrics(c, arrival_rate, arrival_cv, model)
        return m is not None and m[p_metric] <= objective_seconds

    if meets(min_stable):
        return min_stable, min_stable
    last_failure = min_stable
    step = 1
    upper = min_stable
    while upper < max_capacity:
        upper = min(max_capacity, min_stable + step)
        if meets(upper):
            break
        last_failure = upper
        if upper == max_capacity:
            raise SystemExit("⚠ 在安全搜索上限内未找到可行容量。")
        step *= 2
    lower = last_failure + 1
    while lower < upper:
        mid = (lower + upper) // 2
        if meets(mid):
            upper = mid
        else:
            lower = mid + 1
    return lower, min_stable


def recommend_production_capacity(theoretical, offered_load,
                                  max_utilization, redundancy):
    """生产容量 = max(c*, ceil(a/利用率上限)) + 冗余。"""
    if max_utilization is None:
        util_capacity = theoretical
    else:
        util_capacity = math.ceil(offered_load / max_utilization)
    return max(theoretical, util_capacity) + max(0, int(redundancy))


# ---------------------------------------------------------------- 采购与成本

def packaging(required_capacity, resources_per_node, resources_per_slot=1):
    if resources_per_node <= 0:
        raise SystemExit("⚠ 每节点资源单元数必须是正整数")
    if resources_per_slot <= 0:
        raise SystemExit("⚠ 单槽位占用资源数必须是正整数")
    required_resources = required_capacity * resources_per_slot
    if resources_per_slot <= resources_per_node:
        placement = "single-node"
        slots_per_node = resources_per_node // resources_per_slot
        nodes_per_slot = None
        nodes = math.ceil(required_capacity / slots_per_node)
        allocated = nodes * slots_per_node
        headroom = allocated - required_capacity
    else:
        placement = "multi-node"
        slots_per_node = None
        nodes_per_slot = math.ceil(resources_per_slot / resources_per_node)
        nodes = required_capacity * nodes_per_slot
        allocated = required_capacity
        headroom = 0
    allocated_resources = nodes * resources_per_node
    resource_headroom = allocated_resources - required_resources
    return {
        "placement": placement,
        "slots_per_node": slots_per_node,
        "nodes_per_slot": nodes_per_slot,
        "nodes": nodes,
        "allocated": allocated,
        "headroom": headroom,
        "required_resources": required_resources,
        "allocated_resources": allocated_resources,
        "resource_headroom": resource_headroom,
    }


def resolve_pricing(resources_per_node, resources_per_slot,
                    resource_price, node_price):
    """单资源单元月成本与单节点月成本双向换算；两者都给时必须一致。"""
    if resources_per_node <= 0:
        raise SystemExit("⚠ 每节点资源单元数必须是正整数")
    if resources_per_slot <= 0:
        raise SystemExit("⚠ 单槽位占用资源数必须是正整数")
    if resource_price is not None and (not math.isfinite(resource_price) or resource_price < 0):
        raise SystemExit("⚠ 单资源单元月成本必须是大于或等于 0 的有限数值")
    if node_price is not None and (not math.isfinite(node_price) or node_price < 0):
        raise SystemExit("⚠ 单节点月成本必须是大于或等于 0 的有限数值")
    if resource_price is None and node_price is None:
        return None, None, None
    if resource_price is not None and node_price is not None:
        expected = resource_price * resources_per_node
        if abs(expected - node_price) > max(1, abs(expected)) * 1e-9:
            raise SystemExit("⚠ 单资源单元月成本与单节点月成本不一致")
        resolved_resource = resource_price
        resolved_node = node_price
    elif resource_price is not None:
        resolved_resource = resource_price
        resolved_node = resource_price * resources_per_node
    else:
        resolved_resource = node_price / resources_per_node
        resolved_node = node_price
    return resolved_resource, resolved_node, resolved_resource * resources_per_slot


def cost_report(capacity, resources_per_node, resources_per_slot,
                resource_price, node_price, daily_volume):
    pack = packaging(capacity, resources_per_node, resources_per_slot)
    resource_price, node_price, slot_price = resolve_pricing(
        resources_per_node, resources_per_slot, resource_price, node_price)
    if resource_price is None:
        return {
            **pack,
            "resource_price": None, "node_price": None, "slot_price": None,
            "resource_cost": None, "node_cost": None,
            "resource_cost_per_task": None, "node_cost_per_task": None,
        }
    resource_cost = pack["required_resources"] * resource_price
    node_cost = pack["nodes"] * node_price
    monthly_tasks = daily_volume * 30 if daily_volume else None
    per_task = (lambda c: c / monthly_tasks) if monthly_tasks else (lambda c: None)
    return {
        **pack,
        "resource_price": resource_price,
        "node_price": node_price,
        "slot_price": slot_price,
        "resource_cost": resource_cost,
        "node_cost": node_cost,
        "resource_cost_per_task": per_task(resource_cost),
        "node_cost_per_task": per_task(node_cost),
    }


# ---------------------------------------------------------------- CLI

def build_parser():
    ap = argparse.ArgumentParser(
        description="容量规划 / 成本估算（公式提取自 capacity-calc）",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter)

    traffic = ap.add_argument_group("流量输入（二选一）")
    traffic.add_argument("--daily", type=float, help="每日任务量")
    traffic.add_argument("--peak-hours", type=float, default=6, help="高峰时段时长（小时）")
    traffic.add_argument("--peak-share", type=float, default=60, help="高峰时段任务占比（%%）")
    traffic.add_argument("--rate", type=float, help="直接给持续到达率")
    traffic.add_argument("--rate-unit", choices=["second", "minute", "hour"],
                         default="hour", help="--rate 的时间单位")
    traffic.add_argument("--peak-factor", type=float, default=1.0, help="设计峰值系数")

    svc = ap.add_argument_group("服务时间模型（二选一）")
    svc.add_argument("--tmin", type=float, help="处理时长下限（秒，Uniform 模式）")
    svc.add_argument("--tmax", type=float, help="处理时长上限（秒，Uniform 模式）")
    svc.add_argument("--mix", type=str,
                     help='工作负载组合，如 "30:50,90:50"（时长:占比%%，合计 100）')

    obj = ap.add_argument_group("服务目标")
    obj.add_argument("--percentile", type=float, default=0.95,
                     choices=[0.90, 0.95, 0.99], help="完成时延分位")
    obj.add_argument("--objective", type=float, default=150,
                     help="服务目标上限（秒）")

    queue = ap.add_argument_group("排队与生产策略")
    queue.add_argument("--arrival-cv", type=float, default=1.0,
                       help="到达间隔变异系数 C_a（0.5 平滑 / 1 Poisson / 1.5+ 突发）")
    queue.add_argument("--max-utilization", type=float, default=0.8,
                       help="生产利用率上限（0.7/0.8/0.85；<=0 或 'none' 表示不限制）")
    queue.add_argument("--redundancy", type=int, default=1, help="槽位级冗余（N+x）")

    cost = ap.add_argument_group("采购与成本")
    cost.add_argument("--resources-per-node", type=int, default=8,
                      help="每节点资源单元数（例如每台 8 张卡）")
    cost.add_argument("--resources-per-slot", type=int, default=1,
                      help="单槽位占用资源单元数（如 1/4/8；大于每节点资源数时按跨节点独占装箱）")
    cost.add_argument("--resource-price", type=float,
                      help="单资源单元月成本（如单卡月成本）")
    cost.add_argument("--node-price", type=float, help="单节点月成本")
    return ap


def fmt_seconds(s):
    if not math.isfinite(s):
        return "∞"
    return f"{round(s)}s" if s >= 100 else f"{s:.1f}s"


def fmt_rate(per_second):
    if per_second >= 1:
        return f"{per_second:.2f} 任务/秒"
    if per_second * 60 >= 1:
        return f"{per_second*60:.1f} 任务/分钟"
    return f"{per_second*3600:.0f} 任务/小时"


def fmt_money(v):
    return "—" if v is None else f"{v:,.2f}"


def main(argv=None):
    args = build_parser().parse_args(argv)

    # --- 流量
    if args.rate is not None:
        divisor = {"second": 1, "minute": 60, "hour": 3600}[args.rate_unit]
        observed_rate = args.rate / divisor
        daily_volume = None
    elif args.daily is not None:
        peak_hours = max(0.01, args.peak_hours)
        observed_rate = args.daily * (args.peak_share / 100) / (peak_hours * 3600)
        daily_volume = args.daily
    else:
        raise SystemExit("⚠ 请提供 --daily 或 --rate")

    design_rate = observed_rate * args.peak_factor

    # --- 服务模型
    if args.mix:
        model = parse_mix(args.mix)
    elif args.tmin is not None and args.tmax is not None:
        model = UniformServiceModel(args.tmin, args.tmax)
    else:
        raise SystemExit("⚠ 请提供 --tmin/--tmax 或 --mix")

    if design_rate <= 0:
        raise SystemExit("⚠ 到达率必须大于 0")

    offered_load = design_rate * model.mean
    max_util = (None if args.max_utilization is None or args.max_utilization <= 0
                else args.max_utilization)

    # --- 求解
    capacity, _min_stable = find_minimum_capacity(
        design_rate, args.arrival_cv, model,
        args.percentile, args.objective)
    metrics = estimate_capacity_metrics(
        capacity, design_rate, args.arrival_cv, model)
    production = recommend_production_capacity(
        capacity, offered_load, max_util, args.redundancy)

    theo_cost = cost_report(capacity, args.resources_per_node,
                            args.resources_per_slot,
                            args.resource_price, args.node_price, daily_volume)
    prod_cost = cost_report(production, args.resources_per_node,
                            args.resources_per_slot,
                            args.resource_price, args.node_price, daily_volume)

    p_name = f"P{int(args.percentile*100)}"
    p_key = {0.90: "p90", 0.95: "p95", 0.99: "p99"}[args.percentile]
    util_text = "不限制利用率" if max_util is None else f"利用率 ≤ {max_util*100:.0f}%"
    if theo_cost["placement"] == "single-node":
        deploy_text = (f"单机 · 每节点 {theo_cost['slots_per_node']} 槽位 "
                       f"({args.resources_per_node} 资源单元/节点, "
                       f"{args.resources_per_slot} 单元/槽位)")
    else:
        deploy_text = (f"跨节点 · 每槽位独占 {theo_cost['nodes_per_slot']} 节点 "
                       f"({args.resources_per_node} 资源单元/节点, "
                       f"{args.resources_per_slot} 单元/槽位)")

    # --- 输出
    print("=" * 62)
    print("输入摘要")
    print("-" * 62)
    print(f"  高峰平均到达率 λ      : {fmt_rate(observed_rate)}")
    print(f"  设计到达率 λ_design   : {fmt_rate(design_rate)}  (峰值系数 {args.peak_factor}×)")
    print(f"  服务时间模型          : {model.kind}  E[S]={model.mean:.1f}s  C_s={model.cv:.2f}")
    print(f"  服务目标              : {p_name} ≤ {args.objective:.0f}s   C_a={args.arrival_cv}")
    print(f"  负载量 a = λ·E[S]     : {offered_load:.1f}")
    print(f"  部署装箱规格          : {deploy_text}")
    print("=" * 62)
    print("容量结果")
    print("-" * 62)
    print(f"  理论最少槽位 c*       : {capacity}")
    print(f"    利用率              : {metrics['utilization']*100:.0f}%")
    print(f"    估算 {p_name}           : {fmt_seconds(metrics[p_key])}")
    print(f"    估算平均完成时延    : {fmt_seconds(metrics['mean'])}")
    print(f"  生产建议槽位          : {production}   ({util_text} · N+{args.redundancy})")
    print("-" * 62)
    print(f"  理论 · 节点数         : {theo_cost['nodes']} 台  "
          f"(已采购槽位 {theo_cost['allocated']} · "
          f"资源 {theo_cost['required_resources']}/{theo_cost['allocated_resources']} · "
          f"余量 {theo_cost['headroom']} 槽位/{theo_cost['resource_headroom']} 单元)")
    print(f"  生产 · 节点数         : {prod_cost['nodes']} 台  "
          f"(已采购槽位 {prod_cost['allocated']} · "
          f"资源 {prod_cost['required_resources']}/{prod_cost['allocated_resources']} · "
          f"余量 {prod_cost['headroom']} 槽位/{prod_cost['resource_headroom']} 单元)")
    print("=" * 62)
    print("成本（每月；所需资源成本与整节点采购成本对照展示，不相加）")
    print("-" * 62)
    if theo_cost["resource_cost"] is None:
        print("  未提供单价（--resource-price 或 --node-price），仅输出机器数量。")
    else:
        print(f"  所需资源成本  理论    : {fmt_money(theo_cost['resource_cost'])} /月")
        print(f"  所需资源成本  生产    : {fmt_money(prod_cost['resource_cost'])} /月")
        print(f"  整节点采购成本 理论   : {fmt_money(theo_cost['node_cost'])} /月")
        print(f"  整节点采购成本 生产   : {fmt_money(prod_cost['node_cost'])} /月")
        if daily_volume:
            print(f"  单任务成本(生产,按整节点): "
                  f"{prod_cost['node_cost_per_task']:.4f} /任务  "
                  f"(月任务量 {round(daily_volume*30):,})")
        else:
            print("  直接速率模式没有独立每日任务量，不估算单任务成本。")
    print("=" * 62)
    print("注：快速工程估算，上线前请用真实流量与处理时长校准。")


if __name__ == "__main__":
    main()

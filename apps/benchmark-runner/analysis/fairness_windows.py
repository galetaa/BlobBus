"""Window statistics and demand reconstruction for the frozen, single-payer core model."""

from bisect import bisect_left
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field
from fractions import Fraction
from heapq import heappop, heappush

from paired import exact, require

WINDOW = 60_000
WEIGHTED = {"edf_drr_auto_v1", "blobbus_v1"}


@dataclass
class Lane:
    waiting: deque = field(default_factory=deque)
    urgent: int = 0


class Demand:
    """A due descendant makes its entire waiting prefix eligible for EDF."""

    def __init__(self, weights, guard):
        self.guard = guard
        self.lanes = defaultdict(Lane)
        self.deadlines = []
        self.waiting = set()
        self.active = {kind: Counter() for kind in ("all", "normal")}
        self.open = defaultdict(dict)
        self.spans = {kind: {p: [] for p in weights} for kind in self.active}

    def update(self, actor, lane, at, waiting_delta=0, urgent_delta=0):
        after = len(lane.waiting)
        before = after - waiting_delta
        urgent_before = lane.urgent
        lane.urgent += urgent_delta
        transitions = {
            "all": int(after > 0) - int(before > 0),
            "normal": int(after > 0 and lane.urgent == 0)
            - int(before > 0 and urgent_before == 0),
        }
        for kind, delta in transitions.items():
            if not delta:
                continue
            counts = self.active[kind]
            counts[actor] += delta
            if counts[actor] == 0:
                del counts[actor]
                self.close(kind, actor, at)
            elif counts[actor] == 1 and delta == 1:
                self.open[kind][actor] = at

    def close(self, kind, actor, at):
        start = self.open[kind].pop(actor)
        spans = self.spans[kind][actor]
        if start < at:
            if spans and spans[-1][1] == start:
                spans[-1] = (spans[-1][0], at)
            else:
                spans.append((start, at))

    def advance(self, at):
        while self.deadlines and self.deadlines[0][0] <= at:
            due, event_id, actor, lane_id = heappop(self.deadlines)
            if event_id in self.waiting:
                self.update(actor, self.lanes[lane_id], due, urgent_delta=1)

    def admit(self, event, at):
        lane = self.lanes[event["lane"]]
        due = event["deadline"] - self.guard
        lane.waiting.append(event["id"])
        self.waiting.add(event["id"])
        self.update(event["producer"], lane, at, 1, int(due <= at))
        if due > at:
            heappush(
                self.deadlines, (due, event["id"], event["producer"], event["lane"])
            )

    def reserve(self, event, at):
        lane = self.lanes[event["lane"]]
        require(
            lane.waiting and lane.waiting[0] == event["id"], "ineligible lane prefix"
        )
        lane.waiting.popleft()
        self.waiting.remove(event["id"])
        self.update(
            event["producer"], lane, at, -1, -int(event["deadline"] - self.guard <= at)
        )

    def finish(self, at):
        self.advance(at)
        for kind, counts in self.active.items():
            for actor in counts:
                self.close(kind, actor, at)


def gap(spans, times, start, end):
    """Longest eligible time without a service impulse, including censored tails."""
    longest = duration = 0
    for left, right in spans:
        left, right = max(left, start), min(right, end)
        if left >= right:
            continue
        duration += right - left
        prior = left
        for i in range(bisect_left(times, left), bisect_left(times, right)):
            longest = max(longest, times[i] - prior)
            prior = times[i]
        longest = max(longest, right - prior)
    return duration, longest


def wait_stats(waits):
    ordered = sorted(waits)
    return {
        "p95WaitMs": ordered[(95 * len(ordered) - 1) // 100] if ordered else None,
        "maxWaitMs": ordered[-1] if ordered else None,
    }


def stage_stats(byte_counts, normalized):
    squares = sum(x * x for x in normalized)
    return {
        "observedBytes": sum(byte_counts),
        "qualifiedNormalizedMin": exact(min(normalized, default=None)),
        "qualifiedNormalizedMax": exact(max(normalized, default=None)),
        "jain": (
            exact(sum(normalized) ** 2 / (len(normalized) * squares))
            if squares
            else None
        ),
    }


class Series:
    def __init__(self, weights, horizon):
        self.weights = weights
        self.horizon = horizon
        self.count = (horizon + WINDOW - 1) // WINDOW
        self.ideal = defaultdict(Fraction)
        self.observations = defaultdict(list)

    def window(self, at):
        require(0 <= at <= self.horizon, "service outside observation horizon")
        return min(at // WINDOW, self.count - 1)

    def charge(self, at, event, active):
        total = sum(self.weights[p] for p in active)
        require(
            total and event["producer"] in active,
            "selected producer outside eligible set",
        )
        unit = Fraction(event["marginalBytes"], total)
        window = self.window(at)
        for p in active:
            self.ideal[window, p] += unit * self.weights[p]
        self.observe("prepared", at, event)

    def observe(self, stage, at, event):
        self.observations[stage, event["producer"]].append(
            (at, event["marginalBytes"], at - event["accepted"])
        )

    def report(self, spans, stop, all_spans):
        windows = []
        summary = {}
        stages = ("prepared", "finalized")
        times = {key: [r[0] for r in rows] for key, rows in self.observations.items()}
        for actor in self.weights:
            summary[actor] = {
                "qualifiedWindows": 0,
                "idealBytes": exact(
                    sum(self.ideal.get((w, actor), 0) for w in range(self.count))
                ),
                "stages": {
                    stage: {
                        "starvedWindows": 0,
                        "longestEligibleNoServiceMs": gap(
                            spans[actor], times.get((stage, actor), []), 0, self.horizon
                        )[1],
                    }
                    for stage in stages
                },
            }
        for w in range(self.count):
            start, end = w * WINDOW, min((w + 1) * WINDOW, self.horizon)
            actors, qualified, excluded = {}, [], Counter()
            for actor, weight in self.weights.items():
                eligible = gap(spans[actor], [], start, end)[0]
                reason = None
                if end - start != WINDOW:
                    reason = "PARTIAL_WINDOW"
                elif end > stop:
                    reason = "STOPPED"
                elif eligible != WINDOW:
                    any_ready = gap(all_spans[actor], [], start, end)[0]
                    reason = (
                        "NO_CONTINUOUS_BACKLOG"
                        if any_ready < WINDOW
                        else "NO_CONTINUOUS_NORMAL_PREFIX"
                    )
                if reason:
                    excluded[reason] += 1
                else:
                    qualified.append(actor)
                    summary[actor]["qualifiedWindows"] += 1
                a = actors[actor] = {
                    "eligibleMs": eligible,
                    "exclusion": reason,
                    "idealBytes": exact(self.ideal.get((w, actor), 0)),
                }
                for stage in stages:
                    key = stage, actor
                    t = times.get(key, [])
                    last = len(t) if end == self.horizon else bisect_left(t, end)
                    rows = self.observations.get(key, [])[bisect_left(t, start) : last]
                    size = sum(r[1] for r in rows)
                    a[stage] = {
                        "bytes": size,
                        "normalized": exact(Fraction(size, weight)),
                        **wait_stats(r[2] for r in rows),
                        "longestEligibleNoServiceMs": gap(spans[actor], t, start, end)[
                            1
                        ],
                    }
                    if reason is None and not size:
                        summary[actor]["stages"][stage]["starvedWindows"] += 1
            row = {
                "startMs": start,
                "endMs": end,
                "qualified": len(qualified),
                "exclusions": dict(excluded),
                "producers": actors,
            }
            for stage in stages:
                sizes = {p: a[stage]["bytes"] for p, a in actors.items()}
                norm = [Fraction(sizes[p], self.weights[p]) for p in qualified]
                stats = stage_stats(sizes.values(), norm)
                row[stage] = {
                    **stats,
                    "qualifiedBytes": sum(sizes[p] for p in qualified),
                }
            windows.append(row)
        for actor, a in summary.items():
            for stage in stages:
                v = a["stages"][stage]
                count = a["qualifiedWindows"]
                v["zeroServiceFraction"] = (
                    exact(Fraction(v["starvedWindows"], count)) if count else None
                )
                rows = self.observations.get((stage, actor), [])
                v["bytes"] = sum(r[1] for r in rows)
                v.update(wait_stats(r[2] for r in rows))
        full = [w for w in windows if w["endMs"] - w["startMs"] == WINDOW]
        totals = {}
        for stage in stages:
            zero = sum(w[stage]["observedBytes"] == 0 for w in full)
            totals[stage] = {
                "observedBytes": sum(w[stage]["observedBytes"] for w in windows),
                "zeroServiceWindows": zero,
                "zeroServiceFraction": (
                    exact(Fraction(zero, len(full))) if full else None
                ),
            }
        return {
            "status": "AVAILABLE",
            "totals": totals,
            "producers": summary,
            "windows": windows,
        }

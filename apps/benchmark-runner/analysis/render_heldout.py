"""Render descriptive tables and research figures from the registered held-out runs."""

import argparse
import gzip
import json
from fractions import Fraction
from pathlib import Path
from statistics import median

from heldout_release import checked_json
from paired import require, sha256_file


def rational(value):
    if value is not None:
        return Fraction(int(value["numerator"]), int(value["denominator"]))


def number(value, digits=2):
    if value is None:
        return "—"
    rounded = round(float(value), digits)
    return f"{rounded or 0:.{digits}f}".replace(".", ",")


def difference(value, scale, digits):
    estimate = rational(value["medianPairedDifference"])
    if estimate is None:
        return "—"
    lo, hi = map(rational, value["percentile95"])
    return f"{number(estimate * scale, digits)} [{number(lo * scale, digits)}; {number(hi * scale, digits)}]"


def effects(cells, dest):
    import matplotlib.pyplot as plt

    specs = [
        ("steadyCoverageFraction", 100, "Финализованная доля, п. п."),
        ("steadyMissFraction", 100, "Пропуски сроков, п. п."),
        ("steadyConditionalP95Ms", 0.001, "Условный p95 до RPC, с"),
    ]
    fig, axes = plt.subplots(1, 3, figsize=(12, 4.4), sharey=True, layout="constrained")
    labels = [" · ".join(c["cell"]) for c in cells]
    for ax, (metric, scale, title) in zip(axes, specs):
        ax.axvline(0, color="#7c8287", linestyle="--", linewidth=1)
        for i, c in enumerate(cells):
            stat = c["primaryIntervals"][metric]
            if stat["percentile95"] is None:
                continue
            lo, hi = [float(rational(v)) * scale for v in stat["percentile95"]]
            mid = float(rational(stat["medianPairedDifference"])) * scale
            ax.hlines(i, lo, hi, color="#175c73", linewidth=2)
            ax.plot(mid, i, "o", color="#175c73", markersize=5)
        ax.set_xlabel(title)
        ax.grid(axis="y", color="#e1e6e8")
        ax.spines[["top", "right", "left"]].set_visible(False)
    axes[0].set_yticks(range(len(labels)), labels)
    axes[0].invert_yaxis()
    fig.suptitle("B7 минус B5 · медиана парных разниц и 95%-й интервал")
    fig.savefig(dest, dpi=160)
    plt.close(fig)


def latency_ecdf(raw, reference, dest):
    import matplotlib.pyplot as plt
    import numpy as np

    config = reference["comparison"]
    fig, ax = plt.subplots(figsize=(8.3, 4.6), layout="constrained")
    for policy, label, color in [
        (config["primaryBaseline"], "B5", "#944122"),
        (config["variant"], "B7", "#006878"),
    ]:
        samples = []
        observed = offered = 0
        for run in config["runs"]:
            path = raw / str(run["seed"])
            result = checked_json(path / "result.json", run["resultSha256"])
            name = policy + ".jsonl.gz"
            (ref,) = [f for f in result["files"] if f["file"] == name]
            require(sha256_file(path / name) == ref["sha256"], "ECDF journal differs")
            waits = []
            count = 0
            with gzip.open(path / name, "rb") as stream:
                for line in stream:
                    if not line.startswith(b'{"kind":"EVENT",'):
                        continue
                    e = json.loads(line)
                    if e["cohort"] != "steady":
                        continue
                    count += 1
                    if e["rpc"] is not None:
                        waits.append(e["rpc"] - e["accepted"])
            expected = run["policies"][policy]
            require(
                count == expected["steadyOffered"]
                and len(waits) == expected["steadyDispatched"],
                "ECDF cohort mismatch",
            )
            waits.sort()
            require(
                waits
                and waits[(95 * len(waits) - 1) // 100]
                == expected["steadyConditionalP95Ms"],
                "ECDF and preregistered p95 differ",
            )
            samples.append(np.asarray(waits) / 1000)
            observed += len(waits)
            offered += count
        grid = np.unique(np.concatenate(([0.0], *samples)))
        curves = [np.searchsorted(s, grid, side="right") / len(s) for s in samples]
        for curve in curves:
            ax.step(grid, curve, where="post", linewidth=0.5, color=color, alpha=0.15)
        ax.step(
            grid,
            np.median(curves, axis=0),
            where="post",
            linewidth=2,
            color=color,
            label=f"{label} · отправлено {observed} из {offered}",
        )
    ax.set(
        xlabel="От принятия до подтверждения RPC, с",
        ylabel="Доля отправленных событий",
        title="W1-01 · pseudorandom · medium",
        ylim=(0, 1.03),
        xlim=(0, None),
    )
    ax.grid(alpha=0.2)
    ax.legend(loc="lower right")
    fig.savefig(dest, dpi=160)
    plt.close(fig)


def render(reg_path, reg_sha, raw, output):
    reg = checked_json(reg_path, reg_sha)
    index = json.loads((output / "verification.json").read_bytes())
    require(
        index["registrySha256"] == reg_sha
        and [c["cell"] for c in index["cells"]]
        == [[r[k] for k in ("scenario", "content", "fee")] for r in reg["cells"]],
        "incomplete report index",
    )
    cells = index["cells"]
    reports = [
        checked_json(
            output.joinpath(*c["cell"], "comparison.json"), c["comparisonSha256"]
        )
        for c in cells
    ]
    lines = [
        "# Отложенные сравнения W1",
        "",
        f"Семь ячеек замороженного протокола, по {len(reg['heldOutSeeds'])} парных seed на каждую. Все восемь политик получили одинаковые подписанные предложения внутри каждой пары. "
        "Источник результатов — локальная симуляция Prague/Electra. В этих ячейках выбор по пяти обучающим seed сохранил штатные параметры всех политик. Одни наблюдения представляют оба варианта. "
        "[Реестр до испытания](registry.json) · [Контрольные суммы архивов](verification.json)",
        "",
        "## Абсолютные результаты",
        "",
        "В таблице приведены медианы по seed. Финализованная доля использует все предложения основного интервала. Условный p95 охватывает события с подтверждением RPC. "
        "Финализированные списания и предварительный расход приведены за весь горизонт в модельных ETH. Верхний резерв указан отдельно. В полных таблицах доступны все восемь политик.",
        "",
        "| Ячейка | Политика | Предложено, все seed | Финализовано, % | p95 до RPC, с | Финализированный расход, ETH | Предварительный расход, ETH | Резерв, ETH |",
        "|---|---|---:|---:|---:|---:|---:|---:|",
    ]
    for c, r in zip(cells, reports):
        config = r["comparison"]
        for name, label in [
            (config["primaryBaseline"], "B5"),
            (config["variant"], "B7"),
        ]:
            obs = [one["policies"][name] for one in config["runs"]]
            cov = (
                median(Fraction(o["steadyFinalized"], o["steadyOffered"]) for o in obs)
                * 100
            )
            latency = median(o["steadyConditionalP95Ms"] for o in obs)
            money = [
                number(median(Fraction(int(o[k]), 10**18) for o in obs), 6)
                for k in (
                    "wholeRunFinalizedWei",
                    "wholeRunProvisionalWei",
                    "wholeRunUpperReservedWei",
                )
            ]
            lines.append(
                "| "
                + " | ".join(
                    [
                        " · ".join(c["cell"]),
                        label,
                        str(c["steadyOffers"]),
                        number(cov),
                        number(latency / 1000),
                        *money,
                    ]
                )
                + " |"
            )
    lines += [
        "",
        "## Основное сравнение",
        "",
        "B7 — BlobBus с решением об ожидании по стоимости. У B5 те же правила выбора событий EDF/DRR, а ожидание определяется заполнением, возрастом и сроком. "
        "Оценка равна медиане парных разниц B7 − B5. В скобках приведены 95%-е процентильные интервалы по 10 000 повторным выборкам seed в одной ячейке. Доли выражены в процентных пунктах.",
        "",
        "| Ячейка | Финализованная доля, п. п. | Пропуски сроков, п. п. | Условный p95 до RPC, с | Сопоставимых пар для полной стоимости |",
        "|---|---:|---:|---:|---:|",
    ]
    for c in cells:
        s = c["primaryIntervals"]
        path = "/".join(c["cell"]) + "/comparison.json"
        lines.append(
            "| "
            + " | ".join(
                [
                    f"[{' · '.join(c['cell'])}]({path})",
                    difference(s["steadyCoverageFraction"], 100, 2),
                    difference(s["steadyMissFraction"], 100, 2),
                    difference(s["steadyConditionalP95Ms"], Fraction(1, 1000), 2),
                    f'{s["wholeRunFinalCostWeiAtEqualCoverage"]["definedPairs"]}/{c["seedCount"]}',
                ]
            )
            + " |"
        )
    sparse = [c["primaryIntervals"] for c in cells if c["cell"][0] == "W1-01"]
    p95 = [
        rational(row["steadyConditionalP95Ms"]["medianPairedDifference"]) / 1000
        for row in sparse
    ]
    coverage = [
        rational(row["steadyCoverageFraction"]["medianPairedDifference"]) * 100
        for row in sparse
    ]
    qualified = sum(
        c["primaryIntervals"]["wholeRunFinalCostWeiAtEqualCoverage"]["definedPairs"]
        for c in cells
    )
    lines += [
        "",
        f"Для W1-01 медианные изменения условного p95 по шести ячейкам лежат от {number(min(p95))} до {number(max(p95))} с. "
        f"Изменения финализованной доли за тот же горизонт — от {number(min(coverage))} до {number(max(coverage))} п. п. "
        f"Во всех семи ячейках число пар B7/B5 с сопоставимой полной стоимостью составило {qualified}. "
        + (
            "Данных для оценки экономии полной стоимости в этой серии нет."
            if qualified == 0
            else "Пригодные пары распределены по ячейкам в таблице."
        ),
    ]
    lines += [
        "",
        "![Парные эффекты по ячейкам](effects.png)",
        "",
        "## Распределение задержки до RPC",
        "",
        "Тонкая линия показывает условную эмпирическую функцию распределения одного seed основного интервала. Выделенная линия — поточечная медиана 20 функций для политики. "
        "Подписи указывают наблюдаемый знаменатель и общее число предложений.",
        "",
        "![Эмпирическое распределение задержки](latency-ecdf.png)",
        "",
        "Парная разница полной стоимости определена при одинаковых множествах финализированных событий в обеих фазах и завершённом денежном учёте у обеих политик. "
        "Число пригодных пар указано по каждой ячейке. Предварительные расходы могут измениться после горизонта. "
        "Интервалы описывают каждую ячейку отдельно. Для выводов по другим семействам нагрузок, отказам и работе на цепочке требуются соответствующие серии.",
        "",
    ]
    (output / "REPORT.md").write_text("\n".join(lines), encoding="utf8")
    effects(cells, output / "effects.png")
    key = ["W1-01", "pseudorandom", "medium"]
    (selected,) = [r for r in reports if r["cell"] == key]
    latency_ecdf(raw.joinpath(*key), selected, output / "latency-ecdf.png")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registry", type=Path)
    parser.add_argument("registry_sha256")
    parser.add_argument("runs", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    render(args.registry, args.registry_sha256, args.runs, args.output)

"""Produce the phase table and the human-readable report from one simulator result."""

import csv
import io
import json
from pathlib import Path


def reports(manifest, result):
    source = result["source"]
    cols = [
        "source",
        "lifecycle",
        "configuration",
        "preset",
        "phase",
        "completeness",
        "offered",
        "accepted",
        "dispatched",
        "uniqueFinalized",
        "applicationCensored",
        "due",
        "misses",
        "conditionalAcceptedToRpcP95Ms",
    ]
    stream = io.StringIO(newline="")
    table = csv.DictWriter(stream, fieldnames=cols, lineterminator="\n")
    table.writeheader()
    money = io.StringIO(newline="")
    ledger = csv.writer(money, lineterminator="\n")
    ledger.writerow(
        [
            "source",
            "configuration",
            "financialStatus",
            "finalizedWei",
            "provisionalWei",
            "upperReservedWei",
            "unmined",
            "provisional",
        ]
    )
    report = [
        "# Результат локальной симуляции",
        "",
        f"Сценарий {manifest['scenario']}, seed {manifest['seed']}, профиль комиссий {manifest['fee']}.",
        f"Состояние прогона `{result['status']}`. Сгенерировано событий на политику — {result['offered']}.",
        "Единица повторения — один seed. Для доверительного интервала нужны независимые повторы.",
        "",
        "| Конфигурация | Предложено в основном интервале | Финализировано | Пропущено сроков / наступило | Условный p95 до RPC, мс | Финализированный расход за весь прогон, wei | Полнота |",
        "|---|---:|---:|---:|---:|---:|---|",
    ]
    for policy in result["results"]:
        name = policy.get("configuration", {}).get("journal", policy["preset"])
        for phase in ("warmup", "steady"):
            obs = policy[phase]
            table.writerow(
                dict(
                    source=source,
                    lifecycle=result["status"],
                    configuration=name,
                    preset=policy["preset"],
                    phase=phase,
                    completeness=policy["completeness"],
                    **{k: obs[k] for k in cols[6:]},
                )
            )
        ledger.writerow(
            [
                source,
                name,
                *(
                    policy[k]
                    for k in (
                        "financialStatus",
                        "finalizedWei",
                        "provisionalWei",
                        "upperReservedWei",
                        "unmined",
                        "provisional",
                    )
                ),
            ]
        )
        obs = policy["steady"]
        latency = obs["conditionalAcceptedToRpcP95Ms"]
        report.append(
            f"| {name} | {obs['offered']} | {obs['uniqueFinalized']} | "
            f"{obs['misses']} / {obs['due']} | {latency if latency is not None else 'нет наблюдений'} | "
            f"{policy['finalizedWei']} | {policy['completeness']} |"
        )
    report += [
        "",
        "В таблице задержек учтены принятые события с наблюдаемой отправкой в RPC. "
        "Пустое поле p95 в CSV означает отсутствие таких наблюдений.",
        "В costs.csv расходы и резервы указаны один раз на конфигурацию за все фазы. "
        "При UNRESOLVED часть транзакций остаётся без финального денежного результата.",
        "Данные включения и финальности получены из модели Prague/Electra.",
        "",
    ]
    return {
        "phases.csv": stream.getvalue().encode(),
        "costs.csv": money.getvalue().encode(),
        "report.md": "\n".join(report).encode(),
    }


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    for file, data in reports(
        json.loads((root / "manifest.json").read_bytes()),
        json.loads((root / "result.json").read_bytes()),
    ).items():
        if data != (root / file).read_bytes():
            raise SystemExit(f"Report differs: {file}")

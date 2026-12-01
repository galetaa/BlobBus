"""Rebuild or verify the modular specification without updating its historical ZIP."""

import argparse
import csv
import hashlib
import posixpath
import re
import sys
from collections import Counter, defaultdict
from graphlib import TopologicalSorter
from pathlib import Path
from urllib.parse import unquote, urlsplit
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
ARCHIVE = "BlobBus_TZ_v1.1.0.zip"
ARCHIVE_SHA = "bd852dd2faf1a9f3a51eb14b7afa44f1ca665f27ffbe76672ebaaae678a9d9c2"
REQ = r"REQ-[A-Z]+-\d{3}"
TEST = r"T-[A-Z]+-\d{3}"
LINK = re.compile(r"\]\(([^\s()]+)\)")
CATALOGUE = "docs/01_REQUIREMENTS.md"
TRACE = "docs/21_TRACEABILITY.md"
QA = "appendices/D_DOCUMENT_QA.md"
FULL = "BlobBus_TZ_FULL.md"


def ensure(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def rows(source, pattern):
    for line in source.splitlines():
        if re.match(r"^\| " + pattern + r" \|", line):
            yield [cell.strip() for cell in line.strip("|").split("|")]


def unique(target, key, value):
    ensure(key not in target, f"Duplicate ID {key}")
    target[key] = value


def ids(numbers):
    result = set()
    for token in numbers.replace("BB-", "").split(","):
        token = token.strip()
        if token in {"Нет", "reference sources"}:
            continue
        span = re.fullmatch(r"(\d{3})(?:(?:\.\.|–)(\d{3}))?", token)
        ensure(span, f"Invalid ticket interval {token}")
        start, end = int(span[1]), int(span[2] or span[1])
        ensure(start <= end, f"Reversed ticket interval {token}")
        result.update(f"BB-{i:03}" for i in range(start, end + 1))
    return result


def check_archive(requirements, tests):
    path = ROOT / ARCHIVE
    ensure(
        sha(path.read_bytes()) == ARCHIVE_SHA, "Public specification archive changed"
    )
    with ZipFile(path) as archive:
        ensure(archive.testzip() is None, "ZIP CRC mismatch")
        prefix = path.stem + "/"
        manifest = archive.read(prefix + "MANIFEST.md").decode()
        indexed = set()
        for name, size, digest in re.findall(
            r"^\| \[[^\]]+\]\(([^)]+)\) \| (\d+) \| `([a-f0-9]{64})` \|$",
            manifest,
            re.M,
        ):
            data = archive.read(prefix + name)
            ensure(
                len(data) == int(size) and sha(data) == digest, f"Archive digest {name}"
            )
            indexed.add(prefix + name)
            if not name.startswith("docs/"):
                continue
            for row in rows(data.decode(), REQ):
                ensure(
                    row[0] in requirements and requirements[row[0]][1] == row[2],
                    f"Baseline requirement {row[0]}",
                )
            for row in rows(data.decode(), TEST):
                ensure(row[0] in tests, f"Baseline test {row[0]}")
        ensure(
            indexed | {prefix + "MANIFEST.md"} == set(archive.namelist()),
            "Incomplete archive manifest",
        )


def template(name, fields):
    content = (HERE / (name + ".md.in")).read_text()
    return re.sub(r"\{\{(\w+)\}\}", lambda m: str(fields[m[1]]), content)


def gather(sources):
    reqs, tests, graph, ranks = {}, {}, {}, {}
    for name, source in sources.items():
        if not name.startswith("docs/") or name in {TRACE, CATALOGUE}:
            continue
        for row in rows(source, REQ):
            ensure(
                len(row) == 4 and row[2] in {"P0", "P1"} and all(row),
                f"{name} {row[0]}",
            )
            unique(reqs, row[0], (name, row[2], row[3]))
        for row in rows(source, TEST):
            unique(tests, row[0], name)
        if name.startswith("docs/18_"):
            for row in rows(source, r"BB-\d{3}"):
                if len(row) == 3:
                    unique(ranks, row[0], "P2")
                    graph[row[0]] = set()
                else:
                    ensure(len(row) == 5, f"Invalid backlog row {row[0]}")
                    unique(ranks, row[0], row[1].split()[0])
                    graph[row[0]] = ids(row[3])
    for task, deps in graph.items():
        ensure(deps <= ranks.keys(), f"Unknown dependency in {task}")
        ensure(
            ranks[task] != "P0" or all(ranks[d] == "P0" for d in deps),
            f"{task} depends on later priority",
        )
    list(TopologicalSorter(graph).static_order())
    check_archive(reqs, tests)
    return reqs, tests, ranks


def summaries(sources):
    reqs, tests, ranks = gather(sources)
    counts = Counter(v[1] for v in reqs.values())
    groups, chapter_names = defaultdict(list), defaultdict(list)
    for rid, (chapter, _, _) in reqs.items():
        group = rid.split("-")[1]
        groups[group].append(rid)
        if chapter not in chapter_names[group]:
            chapter_names[group].append(chapter)
    fields = dict(total=len(reqs), p0=counts["P0"], p1=counts["P1"], tests=len(tests))
    domain_rows = []
    for group, files in chapter_names.items():
        names = [Path(p).name for p in files]
        domain_rows.append(
            f"| {group} | {len(groups[group])} | "
            + ", ".join(f"[{n}]({n})" for n in names)
            + " |"
        )
    sources[CATALOGUE] = template(
        "catalogue", {**fields, "domains": "\n".join(domain_rows)}
    )
    with (HERE / "trace-plan.tsv").open() as stream:
        plan = {}
        for row in csv.DictReader(stream, delimiter="\t"):
            unique(plan, row["requirement"], row)
    ensure(
        plan.keys() == reqs.keys(),
        f"Trace assignments differ: {plan.keys() ^ reqs.keys()}",
    )
    for group, members in groups.items():
        suffix = " адаптации v1.1" if group in {"APP", "CLOUD", "COURSE"} else ""
        table = [
            f"## {group}: {len(members)} требований{suffix}",
            "",
            "| Требование / источник | Pri | Owner / задачи | План проверок | Gate / дополнительное evidence |",
            "|---|---|---|---|---|",
        ]
        for rid in sorted(members):
            name, pri, method = reqs[rid]
            row = plan[rid]
            owner, tasks = row["owner_and_tickets"].split("; ")
            ensure(
                owner and ids(tasks) and ids(tasks) <= ranks.keys(),
                f"Unknown task in {rid}",
            )
            test_ids = row["tests"].split(", ")
            ensure(
                all(t in tests for t in test_ids) and row["gate"],
                f"Invalid test or gate in {rid}",
            )
            table.append(
                f"| [{rid}]({Path(name).name}) | {pri} | {row['owner_and_tickets']} | {row['tests']} | {row['gate']}; {method} |"
            )
        fields[group] = "\n".join(table)
    sources[TRACE] = template("traceability", fields)
    ensure(
        {r[0] for r in rows(sources[TRACE], r"\[REQ-[^ ]+")}
        == {f"[{rid}]({Path(v[0]).name})" for rid, v in reqs.items()},
        "Missing domain in matrix template",
    )
    marker = "\n## Автоматическая проверка рабочего дерева\n"
    sources[QA] = (
        sources[QA].split(marker)[0].rstrip()
        + "\n"
        + marker
        + "\n"
        + (
            f"В профильных главах найдены {len(reqs)} уникальных требований ({counts['P0']} P0 и {counts['P1']} P1) и {len(tests)} тестовых сценариев. "
            f"В backlog проверены зависимости {sum(p != 'P2' for p in ranks.values())} основных задач и {sum(p == 'P2' for p in ranks.values())} отложенных задач. "
            "Проверены связи REQ с задачами и тестами, локальные ссылки в модульных источниках, целостность публичного ZIP и его манифеста. "
            "Результаты программных испытаний хранятся в [каталоге доказательств](../infra/evidence/).\n"
        )
    )
    return len(reqs), len(tests), len(ranks)


def rebase(source, name):
    # The frozen baseline also cites a private contributor document.
    if name == "SPEC_BASELINE.md":
        source = source.replace("[AGENTS.md](AGENTS.md)", "`AGENTS.md`")
    directory = posixpath.dirname(name)
    fence = None
    table_width = None
    output = []

    def replace(match):
        url = urlsplit(match[1])
        if url.scheme or url.netloc or not url.path:
            return match[0]
        path = posixpath.normpath(posixpath.join(directory, unquote(url.path)))
        target = (ROOT / path).resolve()
        ensure(
            target.is_relative_to(ROOT) and target.exists(),
            f"Broken link in {name}: {match[1]}",
        )
        normalized = posixpath.normpath(posixpath.join(directory, url.path))
        return "](" + url._replace(path=normalized).geturl() + ")"

    for number, line in enumerate(source.splitlines(keepends=True), 1):
        delim = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if not fence and line.startswith("|"):
            cells = re.sub(r"`[^`]*`", "", line)
            width = len(re.findall(r"(?<!\\)\|", cells))
            ensure(
                table_width in {None, width},
                f"Inconsistent table width at {name}:{number}",
            )
            table_width = width
        else:
            table_width = None
        if delim:
            if not fence:
                fence = delim[1]
            elif (
                delim[1][0] == fence[0]
                and len(delim[1]) >= len(fence)
                and line.strip() == delim[1]
            ):
                fence = None
            output.append(line)
        else:
            output.append(line if fence else LINK.sub(replace, line))
    ensure(fence is None, f"Unclosed fence in {name}")
    return "".join(output)


def build(check):
    chapters = [
        "SPEC_BASELINE.md",
        "CHANGELOG.md",
        *sorted(str(p.relative_to(ROOT)) for p in (ROOT / "docs").glob("*.md")),
        *sorted(str(p.relative_to(ROOT)) for p in (ROOT / "appendices").glob("*.md")),
    ]
    sources = {p: (ROOT / p).read_text() for p in ["README.md", *chapters]}
    counts = summaries(sources)
    toc, sections = [], []
    for i, name in enumerate(chapters):
        title, body = sources[name].split("\n", 1)
        ensure(title.startswith("# "), f"Missing chapter heading {name}")
        anchor = f"chapter-{i:02}"
        toc.append(f"- [{title[2:]}](#{anchor})")
        sections.append(
            f'<a id="{anchor}"></a>\n\n{title}\n\n*Модульный источник: [{name}]({name}).*\n\n'
            + rebase(body, name)
        )
    rebase(sources["README.md"], "README.md")
    header = (
        "# BlobBus — полное техническое задание\n\n**Версия 1.1.0 · 28 ноября 2026**\n\n"
        "Полный инженерный и учебный scope. Это единый снимок модульных требований будущей реализации, не готовое приложение или отчёт выполненных испытаний.\n\n## Навигация\n\n"
    )
    sources[FULL] = (
        header
        + "\n".join(toc)
        + "\n\n---\n\n"
        + "\n\n---\n\n".join(sections).rstrip("\n")
        + "\n"
    )
    manifest = [
        "# Контрольные суммы комплекта",
        "",
        "SHA-256 точных UTF-8 bytes. MANIFEST.md исключён из собственного перечня.",
        "",
        "| Файл | Bytes | SHA-256 |",
        "|---|---:|---|",
    ]
    for name, source in sorted(sources.items()):
        encoded = source.encode()
        manifest.append(f"| [{name}]({name}) | {len(encoded)} | `{sha(encoded)}` |")
    sources["MANIFEST.md"] = "\n".join(manifest) + "\n"
    changed = [
        p
        for p in (CATALOGUE, TRACE, QA, FULL, "MANIFEST.md")
        if (ROOT / p).read_bytes() != sources[p].encode()
    ]
    if check:
        ensure(not changed, "Stale generated files: " + ", ".join(changed))
    else:
        for name in changed:
            (ROOT / name).write_bytes(sources[name].encode())
    print("Requirements %d, test cases %d, backlog items %d" % counts)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    try:
        build(parser.parse_args().check)
    except (ValueError, OSError, KeyError) as err:
        sys.exit(str(err))

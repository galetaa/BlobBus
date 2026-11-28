"""Public metadata projection of the BB-1 synthetic signed cohort."""

import json


def require(condition, message):
    if not condition:
        raise ValueError(message)


def encoded(data):
    return (json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def json_lines(src):
    while line := src.readline(1024 * 1024 + 1):
        require(
            len(line) <= 1024 * 1024 and line.endswith(b"\n"), "invalid journal line"
        )
        yield json.loads(line)


def project_cohort(src, out, result):
    count = 0
    footer = None
    domain = None
    for row in json_lines(src):
        if row["kind"] == "manifest":
            require(
                domain is None and count == 0 and footer is None,
                "unexpected input header",
            )
            app = row["application"]
            domain = {
                k: app[k]
                for k in [
                    "protocolVersion",
                    "codecVersion",
                    "domainName",
                    "domainVersion",
                    "chainId",
                    "registry",
                    "appId",
                    "allowedProducerEpochs",
                    "schemas",
                ]
            }
        elif row["kind"] == "offered":
            require(domain and not footer, "unexpected offered row")
            e = row["envelope"]
            out.write(
                encoded(
                    {
                        **{k: row[k] for k in ("ordinal", "offeredAtMs", "cohort")},
                        **{
                            k: e[k]
                            for k in (
                                "producer",
                                "streamId",
                                "producerEpoch",
                                "sequence",
                                "previousEventId",
                                "eventType",
                                "schemaId",
                                "serviceClass",
                                "createdAtMs",
                            )
                        },
                        "eventId": e["expectedEventId"],
                        "payloadBytes": (len(e["payload"]) - 2) // 2,
                    }
                )
            )
            count += 1
        else:
            require(
                footer is None and row["kind"] in ("complete", "stopped"),
                "unexpected cohort record",
            )
            footer = row
    require(
        domain
        and footer
        and count == footer["offered"] == result["offered"]
        and footer["offeredRowsSha256"] == result["inputDigest"],
        "cohort count or digest mismatch",
    )
    return domain

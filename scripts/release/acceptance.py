"""Read the reviewer's signed release decision and its separately pinned evidence."""
import datetime
import re
import subprocess

from bundle import file_index, git, members, read, require, sha, trusted_node

DECISION = "acceptance.json"
SIGNATURE = "acceptance.sig"


def named(value):
    return isinstance(value, str) and value.strip() and value.strip().upper() not in {
        "TODO", "TBD", "UNKNOWN", "N/A", "PENDING", "-"
    }


def references(values, index):
    require(isinstance(values, list) and values and all(p in index for p in values),
            "absent or unindexed evidence reference")


def check_coverage(source, record, index, scope):
    source_files = set(members(source))
    requirement_map = {}
    for line in (source / "docs/21_TRACEABILITY.md").read_text().splitlines():
        match = re.match(r"^\| \[(REQ-[A-Z]+-\d+)\]\([^)]+\) \| (P[012]) \|", line)
        if match and match[2] in ({"P0", "P1"} if scope == "R1" else {"P0"}) and not match[1].startswith("REQ-COURSE-"):
            requirement_map[match[1]] = set(re.findall(r"T-[A-Z]+-\d+", line.split("|")[4]))
    tests = set(re.findall(r"^\| (T-[A-Z]+-\d+) \|", (source / "docs/12_TEST_STRATEGY.md").read_text(), re.M))
    require(requirement_map and tests, "empty baseline catalogue")
    expected_tests = tests if scope == "R1" else set.union(*requirement_map.values()) & tests
    require(set(record["requirements"]) == set(requirement_map), "technical requirement coverage mismatch")
    require(expected_tests <= set(record["tests"]) <= tests, "mandatory test coverage mismatch")
    require(set(record["gates"]) == {"G" + str(i) for i in range(9 if scope == "R1" else 5)},
            "gate coverage mismatch")
    for name, row in [*record["requirements"].items(), *record["tests"].items(), *record["gates"].items()]:
        require(row["status"] == "PASS" and named(row["assertion"]), "missing passing assertion for " + name)
        references(row["evidence"], index)
    for name, row in record["requirements"].items():
        require(isinstance(row["tests"], list) and row["tests"] and
                set(row["tests"]) <= set(record["tests"]) and
                requirement_map[name] & tests <= set(row["tests"]), "missing linked tests for " + name)
        require(isinstance(row["implementation"], list) and row["implementation"] and
                all(p in source_files for p in row["implementation"]), "missing implementation for " + name)


def check_capabilities(matrix, deployment, node):
    for key, field in [("chainId", "chainId"), ("genesisHash", "genesisHash"), ("activeFork", "activeFork"),
                       ("wrapper", "wrapper"), ("kzg", "kzgBinding"), ("setupSha256", "setupSha256")]:
        require(matrix[key] == deployment[field], "capability/deployment mismatch for " + key)
    require(matrix["node"] == "v" + node and all(named(matrix[k]) for k in
            ["executionClient", "consensusClient", "retrievalPath", "architecture", "viem"]),
            "missing qualified client or runtime")
    methods = {"eth_chainId", "eth_sendRawTransaction", "eth_getTransactionReceipt", "eth_getTransactionByHash",
               "eth_getBlockByNumber", "eth_getBlockByHash"}
    require(methods <= set(matrix["rpcMethodsVerified"]), "incomplete RPC qualification")
    successful = {tx["type"]: tx for tx in matrix["transactions"] if tx["receiptStatus"] == "success"
                  and all(re.fullmatch(r"0x[a-fA-F0-9]{64}", tx[k]) for k in ("hash", "blockHash"))}
    require({"eip1559", "eip4844"} <= set(successful), "missing transport receipts")
    retrieval = successful["eip4844"]["retrieval"]
    require(retrieval["bytes"] == 131072 and re.fullmatch(r"0x01[a-f0-9]{62}", retrieval["versionedHash"])
            and re.fullmatch(r"[a-f0-9]{64}", retrieval["blobSha256"])
            and all(re.fullmatch(r"0x[a-f0-9]{96}", retrieval[k]) for k in ["commitment", "proof"]),
            "incomplete independent blob retrieval")


def verify_chain(base, matrix_file, observation, original=None):
    deployment = read(base / "configuration/deployment.json")
    matrix = read(matrix_file)
    source = base / "source"
    toolchain = read(source / "infra/m0/package.json")["dependencies"]
    check_capabilities(matrix, deployment, read(base / "release.json")["node"])
    require(matrix["viem"] == toolchain["viem"] and matrix["kzg"] == toolchain["c-kzg"],
            "qualification dependency versions differ")
    # The devnet and dependency lock determine the qualified client and KZG combination.
    for name in ["devnet.yaml", "pnpm-lock.yaml"]:
        require(matrix["inputsSha256"][name] == sha(source / "infra/m0" / name), "network input mismatch: " + name)
    trusted_node("scripts/release/check-capabilities.mjs", matrix_file)
    trusted_node("scripts/release/check-deployment.mjs", base, observation, *([original] if original else []))
    return {"chainId": deployment["chainId"], "genesisHash": deployment["genesisHash"],
            "registry": deployment["registryAddress"], "deploymentTx": deployment["deploymentTx"],
            "activeFork": deployment["activeFork"], "capabilitiesSha256": sha(matrix_file),
            "observationSha256": sha(observation), "deploymentArtifactSha256": deployment["artifactSha256"]}


def check_acceptance(base, candidate, folder, pin, scope, signers):
    blockers = []
    fixture = read(base / "configuration/profile.json")["chain"]["mode"] == "fixture"
    if not folder:
        blockers.append("MISSING_ACCEPTANCE_DOSSIER")
    if not pin:
        blockers.append("MISSING_ACCEPTANCE_PIN")
    if not signers:
        blockers.append("MISSING_TRUSTED_REVIEWER_SIGNERS")
    if blockers:
        if fixture:
            blockers.insert(0, "FIXTURE_PROFILE_NO_LIVE_DEPLOYMENT")
        return {"state": "BLOCKED", "scope": scope, "blockers": blockers}
    files = members(folder)
    require(DECISION in files and SIGNATURE in files and sha(files[DECISION]) == pin, "acceptance pin mismatch")
    record = read(files[DECISION])
    require(record["format"] == "blobbus-release-review-v1" and record["scope"] == scope,
            "acceptance format or scope mismatch")
    require(named(record["reviewer"]) and named(record["owner"]) and record["decision"] in {"ACCEPT", "BLOCKED", "FAIL"},
            "missing signed acceptance decision")
    when = datetime.datetime.fromisoformat(record["reviewedAt"])
    require(when.utcoffset() is not None, "review timestamp lacks timezone")
    # Trust is supplied by the operator, independently of either bundle.
    require(signers.resolve() not in {p.resolve() for p in [*files.values(), *members(base).values()]},
            "reviewer trust file must be external")
    with files[DECISION].open("rb") as data:
        valid = subprocess.run(["ssh-keygen", "-Y", "verify", "-f", str(signers.absolute()), "-I", record["reviewer"],
                                "-n", "blobbus-release", "-s", files[SIGNATURE]], stdin=data, capture_output=True)
    require(valid.returncode == 0, "untrusted reviewer signature")
    index = file_index(folder, [DECISION, SIGNATURE])
    require(index and index == record["files"], "acceptance evidence checksum mismatch")
    require(record["candidateSha256"] == candidate["sha256"] and record["commit"] == candidate["commit"] and
            record["buildSha256"] == candidate["buildSha256"] and
            record["configSha256"] == candidate["configuration"]["sha256"], "review refers to another candidate")
    if record["decision"] in {"BLOCKED", "FAIL"}:
        allowed_gates = {"G" + str(i) for i in range(9 if scope == "R1" else 5)}
        gates = record["gates"]
        require(gates and set(gates) <= allowed_gates, "unknown or missing reviewed gate")
        for gate in gates.values():
            require(gate["status"] in {"PASS", "BLOCKED", "FAIL"} and named(gate["assertion"]),
                    "missing reviewed gate finding")
            references(gate["evidence"], index)
        findings = [name for name, gate in gates.items() if gate["status"] == record["decision"]]
        require(findings, "signed decision lacks a matching gate finding")
        return {"state": record["decision"], "scope": scope, "reviewer": record["reviewer"],
                "owner": record["owner"], "acceptanceSha256": pin, "affectedGates": sorted(findings)}
    if fixture:
        return {"state": "BLOCKED", "scope": scope, "blockers": ["FIXTURE_PROFILE_NO_LIVE_DEPLOYMENT"]}
    tag = record["tag"]
    require(named(tag) and git("check-ref-format", "refs/tags/" + tag) == b"" and
            git("rev-parse", "--verify", "refs/tags/" + tag + "^{commit}").decode().strip() == candidate["commit"],
            "release tag mismatch")
    require(isinstance(record["defects"], list), "missing defect register")
    for defect in record["defects"]:
        require(named(defect["id"]) and defect["severity"] in ["S0", "S1", "S2", "S3"] and
                defect["status"] in ["RESOLVED", "ACCEPTED"] and named(defect["disposition"]) and
                (defect["severity"] in ["S2", "S3"] or defect["status"] == "RESOLVED"), "unresolved defect")
        references(defect["evidence"], index)
    check_coverage(base / "source", record, index, scope)
    references([record["capabilities"], record["deployedRegistry"], record["targetMigrations"]], index)
    require(read(files[record["targetMigrations"]])["stores"] == read(base / "migrations.json")["stores"],
            "target migration ledger differs")
    original = None
    if "deploymentArtifact" in record:
        references([record["deploymentArtifact"]], index)
        original = files[record["deploymentArtifact"]]
    chain = verify_chain(base, files[record["capabilities"]], files[record["deployedRegistry"]], original)
    return {"state": "REVIEW_VERIFIED", "scope": scope, "reviewer": record["reviewer"],
            "acceptanceSha256": pin, "chainEvidence": chain, "tag": tag, "gates": sorted(record["gates"]),
            "requirements": len(record["requirements"]), "tests": len(record["tests"])}

"""Capture one public BB-1 blob publication from the disposable qualification network."""
import argparse
import gzip
import json
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from bundle import read, require


def endpoint(file):
    url = urlsplit(file.read_text().strip())
    require(url.scheme == "http" and url.hostname == "127.0.0.1" and url.port and
            not url.username and not url.password and url.path in ("", "/") and
            not url.query and not url.fragment, "expected local devnet")
    return "http://127.0.0.1:" + str(url.port)


def fetch(url, data=None):
    raw = json.dumps(data).encode() if data is not None else None
    with urlopen(Request(url, raw, {"Content-Type": "application/json"}), timeout=10) as response:
        body = response.read(16 * 1024 * 1024 + 1)
    require(len(body) <= 16 * 1024 * 1024, "response exceeds limit")
    return json.loads(body)


def fields(obj, *names):
    return {name: obj[name] for name in names}


def capture(run, txhash):
    el, cl = endpoint(run / "el"), endpoint(run / "cl")
    def rpc(method, *params):
        return fetch(el, {"jsonrpc": "2.0", "id": 1, "method": method, "params": params})["result"]

    deployment = read(run / "deployment.json")
    chain = rpc("eth_chainId")
    genesis = rpc("eth_getBlockByNumber", "0x0", False)["hash"]
    require(str(int(chain, 16)) == deployment["chainId"] and genesis == deployment["genesisHash"], "wrong network")
    receipt = rpc("eth_getTransactionReceipt", txhash)
    require(receipt["transactionHash"] == txhash and receipt["to"].lower() == deployment["registryAddress"].lower()
            and receipt["status"] == "0x1", "unexpected publication receipt")
    tx = rpc("eth_getTransactionByHash", txhash)
    block = rpc("eth_getBlockByHash", receipt["blockHash"], True)
    index = int(receipt["transactionIndex"], 16)
    require(block["transactions"][index]["hash"] == txhash and len(tx["blobVersionedHashes"]) == 1,
            "unbound publication transaction")
    position = sum(len(t.get("blobVersionedHashes", [])) for t in block["transactions"][:index])
    genesis_time = fetch(cl + "/eth/v1/beacon/genesis")["data"]["genesis_time"]
    slot_seconds = fetch(cl + "/eth/v1/config/spec")["data"]["SECONDS_PER_SLOT"]
    slot, remainder = divmod(int(block["timestamp"], 16) - int(genesis_time), int(slot_seconds))
    require(slot >= 0 and remainder == 0, "block timestamp outside slot")
    beacon = fetch(cl + "/eth/v2/beacon/blocks/" + str(slot))
    message = beacon["data"]["message"]
    require(beacon["version"] == "electra" and not beacon["execution_optimistic"]
            and message["body"]["execution_payload"]["block_hash"] == block["hash"], "unbound consensus block")
    sidecars = fetch(cl + f"/eth/v1/beacon/blob_sidecars/{slot}?indices={position}")["data"]
    matching = [s for s in sidecars if int(s["index"]) == position]
    require(len(matching) == 1, "missing or ambiguous sidecar")
    anchor = rpc("eth_getBlockByNumber", "finalized", False)
    first, last = int(block["number"], 16), int(anchor["number"], 16)
    require(first <= last, "publication above finalized head")
    report = run / "application.json"
    if report.is_file():
        occurrence = read(report)["publication"]["occurrence"]
        require(occurrence["transactionHash"] == txhash, "different application publication")
        observed = occurrence["finalityAnchor"]
        height = int(observed["blockNumber"])
        require(first <= height <= last, "reader anchor outside finalized history")
        anchor = rpc("eth_getBlockByNumber", hex(height), False)
        require(anchor["hash"] == observed["blockHash"], "reader anchor differs from canonical block")
        last = height
    headers = [fields(rpc("eth_getBlockByNumber", hex(n), False), "hash", "number", "parentHash") for n in range(first, last+1)]
    require(headers[0]["hash"] == block["hash"] and headers[-1]["hash"] == anchor["hash"]
            and all(b["parentHash"] == a["hash"] for a, b in zip(headers, headers[1:])), "canonical history changed")
    block_data = fields(block, "hash", "number", "parentHash", "timestamp")
    block_data["transactions"] = [fields(t, "hash", *(["blobVersionedHashes"] if "blobVersionedHashes" in t else []))
                                  for t in block["transactions"]]
    return {"format": "blobbus-private-electra-observation-v1", "chainId": chain, "genesisHash": genesis,
            "transaction": tx, "receipt": receipt, "block": block_data, "finalizedHeaders": headers,
            "genesisTime": genesis_time, "secondsPerSlot": slot_seconds, "slot": message["slot"],
            "payloadBlockHash": message["body"]["execution_payload"]["block_hash"],
            "commitments": message["body"]["blob_kzg_commitments"],
            "sidecar": fields(matching[0], "index", "blob", "kzg_commitment", "kzg_proof")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("transaction")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = capture(args.run, args.transaction)
    with args.output.open("xb") as out:
        out.write(gzip.compress(json.dumps(data, separators=(",", ":")).encode(), mtime=0))

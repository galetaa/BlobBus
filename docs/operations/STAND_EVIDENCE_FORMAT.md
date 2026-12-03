# Opaque artifact frames, version 1

The LOCAL_150GB stand needs an exact byte-preserving representation for files such as historical gzip containers, incomplete journals, compressed traces and snapshots. The reference codec processes one artifact, including arbitrary and empty streams. The store identifies this representation as `bb1-opaque-frames-v1`. Its science-facing identity is the SHA-256 and length of the original bytes. A new compression implementation can produce a different physical object with the same original identity. [LOCAL_150GB §24.3–4 and §24.12](../LOCAL_STAND_COMPLETION_TZ.md)

## Binary layout

Numbers are unsigned and big-endian. SHA-256 fields contain 32 digest bytes. Zero-length input consists of the header and trailer alone.

| Object | Byte fields in order |
|---|---|
| Header | ASCII `BB1OPAQUE`, a zero byte, version byte `01`, four-byte maximum decoded frame size |
| Data frame | one-byte method, four-byte decoded length, four-byte stored length, decoded SHA-256, stored SHA-256, exactly the declared number of stored bytes |
| Trailer | end marker `00`, eight-byte total original length, SHA-256 of concatenated decoded bytes, end of file |

Method `01` stores the original bytes verbatim. It requires equal, positive stored and decoded lengths. Method `02` stores one complete RFC 1950 zlib stream with a positive stored length strictly smaller than its decoded length. The encoder chooses raw storage when compression fails to reduce the frame. Unknown magic, version or method, trailing bytes, an extra zlib member, truncation, digest or length mismatches fail verification. A legacy gzip stream is treated as opaque bytes, preserving headers, trailers and any surviving partial tail.

The default frame size is 16 MiB. The profile permits at most 64 MiB decoded per frame. The decoder checks both lengths and the remaining **explicit total decoded budget** before reading the frame payload. Inflation stops after at most one byte beyond the declared length so an oversized expansion can be rejected. Memory scales with a bounded frame and zlib workspace. An artifact can contain many frames. [Stand profile](../LOCAL_STAND_PROFILE_150GB.json)

For an encoder input of `N` bytes and frame size `F`, the maximum encoded size is `56 + N + 73 × ceil(N/F)` bytes. A storage reservation must also account for the original, allocation granularity, staging, journals and required reserves. The byte limit supplied to the codec bounds the logical payload of that operation.

## Verification and publication

The CLI reads a regular file. Run the following in a private, already accounted staging directory. The explicit size in this example is an upper bound of 1,000,000 bytes for the individual input.

```bash
python3 scripts/stand/evidence_codec.py encode attempt.jsonl.gz attempt.frames --max-original-bytes 1000000
python3 scripts/stand/evidence_codec.py verify attempt.frames --compare-with attempt.jsonl.gz --max-original-bytes 1000000
python3 scripts/stand/evidence_codec.py decode attempt.frames recovered.jsonl.gz --max-original-bytes 1000000
```

`encode` stages a candidate in the destination directory, then decodes and explicitly compares every original byte while the source still exists. `decode` stages output until the trailer verifies. Both publish using a no-clobber hard link after flushing and syncing the file. The directory is synced before and after the staging name is removed. An encoding error retains the private candidate path for reconciliation. The original source is opened read-only. Source ownership and immutability during ingestion belong to the enclosing store.

The JSON result contains `original_length`, `original_sha256`, `frame_count` and `compared_with_source`. The latter is true for encoding and for verification with an explicit original. A plain verify checks the internal hashes. Cross-object completeness, authenticity and physical encoded-file identity require the outer authenticated manifest and its encoded SHA-256. A successful codec check is a component observation for BB-063 / LS-38. The enclosing controller supplies origin metadata, closure and decoder pins, durable reservations, no-clobber index commits, recovery, offline export and qualification.

The Python API accepts blocking binary streams. `decode(source, None, max_original_bytes=N, compare_with=original)` verifies without writing an extracted file. With an output stream, verified frames are written before the trailer arrives. A caller must keep these bytes in an unpublished candidate until the entire stream and expected external identity pass verification. [Reference implementation](../../scripts/stand/evidence_codec.py) · [Compatibility and failure cases](../../scripts/stand/test_evidence_codec.py)

## Local artifact store

The engineering store ingests immutable files from outside its private root. Ingestion requires a logical relative path and identifiers for the study, task, attempt, policy, artifact and kind. It pins the source bytes and encoding intent, publishes an encoded object by SHA-256, reads back that actual object, verifies it against the open source file and creates a content-addressed artifact manifest. A durable reference binds the caller's artifact ID to the first successful manifest. The same bytes can share one encoded object across several attempts while each attempt retains its own reference. [Store implementation](../../scripts/stand/evidence_store.py)

```bash
python3 scripts/stand/evidence_store.py ingest ./private-store ./attempt.jsonl.gz \
  --artifact-id trace-001 --logical-path runs/001/attempt.jsonl.gz --kind journal \
  --study-id engineering-01 --task-id LS-38 --attempt-id attempt-001 \
  --policy-id private-original --max-original-bytes 1000000
python3 scripts/stand/evidence_store.py verify ./private-store --artifact-id trace-001 \
  --expected-manifest-sha256 "$MANIFEST_SHA256" --max-original-bytes 1000000
python3 scripts/stand/evidence_store.py extract ./private-store ./recovered.jsonl.gz \
  --artifact-id trace-001 --expected-manifest-sha256 "$MANIFEST_SHA256" --max-original-bytes 1000000
```

Save the ingestion result field `manifest_sha256` in the trusted run index and supply it as `MANIFEST_SHA256` for independent verification. References, manifests, decoder sources and framed objects are verified by the reader. A caller that accepts an unpinned reference trusts the local store owner for the initial binding. The destination for extraction must be a new path outside the store.

| Directory | Contents |
|---|---|
| `intents/`, `verification-times/` | Durable operation parameters and the timestamp of the first published comparison receipt |
| `staging/` | At most one active compressed candidate. Retry the identified operation with the same raw file and frame size. |
| `objects/` | Immutable encoded files under their lowercase hexadecimal SHA-256 |
| `decoders/` | Exact Python source of the codec under its own SHA-256 |
| `manifests/` | Canonical JSON receipt indexed by SHA-256, including original length/hash, physical object length/hash, frame size, decoder pin, scope, comparison method and timestamp |
| `refs/` | One ASCII manifest digest and a newline per artifact ID |

Only one cooperating writer holds the operating-system lock. After interruption within a frame, a retry verifies the surviving prefix against the encoder output and appends the remaining bytes. A prefix mismatch, a changed source or an altered immutable object blocks publication. If the original and the staging candidate match the committed reference after a lost response, retry returns the original digest. Verified artifact references can be read offline while the writer is busy.

The store requires private, operator-owned directories and a local filesystem supporting hard links, file and directory fsync, and flock. It creates private files with mode 0600. The verification command checks the archived decoder against the trusted local reference implementation. The archived decoder can also decode its pinned object directly on a compatible Python 3 installation with stdlib zlib. Packaging that platform runtime, recursively verifying every artifact in a study, mapping schema-specific rows to chunks and enforcing allocation quotas belong to the full stand implementation. [Store verification cases](../../scripts/stand/test_evidence_store.py)

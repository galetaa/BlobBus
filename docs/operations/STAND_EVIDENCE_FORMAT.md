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

#!/usr/bin/env python3
"""Read-only bounded diagnostic: lossless token factoring of historical policy raw JSONL.
Does not create an accepted storage pack and does not qualify a complete campaign.
"""
import collections, gzip, hashlib, json, pathlib, re, sys
ROOT = pathlib.Path('/workspace/scratch/988189d51dc5/work/BlobBus')
OUT = pathlib.Path(__file__).parent
cases = ['infra/evidence/benchmark-core/W4-5-100/medium/1', 'infra/evidence/benchmark-fairness-windows/run']
results=[]
for case in cases:
    directory=ROOT/case
    files=sorted(p for p in directory.glob('*.jsonl.gz') if p.name!='cohort.jsonl.gz')
    dictionary=[];index={};source=[];encoded=[];raw_bytes=0;decoded_hash=hashlib.sha256();input_hash=hashlib.sha256()
    marker=b'$BBHEX$'
    pattern=re.compile(rb'"0x[0-9a-fA-F]+"')
    reverse=re.compile(rb'"\$BBHEX\$(\d+)\$"')
    def replace(m):
        token=m.group()
        if token not in index:
            index[token]=len(dictionary);dictionary.append(token)
        return b'"$BBHEX$'+str(index[token]).encode()+b'$"'
    for path in files:
        data=gzip.decompress(path.read_bytes())
        assert marker not in data
        transformed=pattern.sub(replace,data)
        restored=reverse.sub(lambda m: dictionary[int(m.group(1))], transformed)
        assert restored == data
        raw_bytes += len(data);input_hash.update(data);decoded_hash.update(restored)
        encoded.append(transformed)
        source.append({'file':str(path.relative_to(ROOT)), 'compressedBytes':path.stat().st_size, 'compressedSha256':hashlib.sha256(path.read_bytes()).hexdigest(), 'rawBytes':len(data), 'rawSha256':hashlib.sha256(data).hexdigest(), 'roundtripRawSha256':hashlib.sha256(restored).hexdigest()})
    dbytes=b'\n'.join(dictionary)+b'\n'
    joined=b''.join(encoded)
    results.append({'case':case,'inputFiles':source, 'sourcePolicyGzipBytes':sum(x['compressedBytes'] for x in source), 'rawBytes':raw_bytes,'rawRoundtripVerified':input_hash.digest()==decoded_hash.digest(),'dictionaryEntries':len(dictionary),'factoredSingleStreamGzipBytes':len(gzip.compress(joined,mtime=0)),'dictionaryGzipBytes':len(gzip.compress(dbytes,mtime=0)),'factoredTotalGzipBytes':len(gzip.compress(joined,mtime=0))+len(gzip.compress(dbytes,mtime=0)),'originalGzipByteRoundtripVerified':False})
report={'version':'bb1-storage-readonly-diagnostic-v1','scope':'Historical two runs only, raw JSONL lexical factoring; no production artifact mutation','full150GbCampaignQualified':False,'limitations':['Whole-policy streams held in RAM only in this small diagnostic; production must bound memory and chunk size.','Original gzip bytes not reconstructed; only uncompressed exact bytes roundtripped. Existing receipt file hashes must not be rewritten.','Storage for manifests, filename/boundary index, crash tails, stdout/stderr, reconstruction runtime, historical attempts and reservations not included in factored sizes.','Small historical runs do not establish full campaign compression ratio.'],'results':results}
(OUT/'storage-diagnostic.json').write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps({'file':str(OUT/'storage-diagnostic.json'),'cases':[{k:v for k,v in x.items() if k!='inputFiles'} for x in results]},indent=2))

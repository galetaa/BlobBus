#!/usr/bin/env python3
"""Exact OOXML cover-style comparison for the Cyrillic manual-review route.

This supplements, and never modifies, the packaged template fidelity gate.
That gate intentionally cannot resolve any non-Latin title. A human must also
compare source/output renders; this script does not claim PowerPoint validation.
"""
import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile
from lxml import etree

NS = {'p':'http://schemas.openxmlformats.org/presentationml/2006/main',
      'a':'http://schemas.openxmlformats.org/drawingml/2006/main'}
parser=argparse.ArgumentParser()
parser.add_argument('reference', type=Path)
parser.add_argument('output', type=Path)
parser.add_argument('title_json', type=Path)
parser.add_argument('receipt', type=Path)
args=parser.parse_args()
sha=lambda p: hashlib.sha256(p.read_bytes()).hexdigest()

def get_cover(file):
    with ZipFile(file) as z:
        tree=etree.fromstring(z.read('ppt/slides/slide1.xml'))
    shapes=tree.xpath('.//p:sp[p:nvSpPr/p:cNvPr[@id="3"]]', namespaces=NS)
    if len(shapes)!=1:
        raise ValueError('Expected exactly one original cover title shape id 3')
    sp=shapes[0]
    transform=sp.find('p:spPr/a:xfrm',NS)
    body=sp.find('p:txBody/a:bodyPr',NS)
    styles=[]
    paragraphs=[]
    texts=[]
    for para in sp.findall('p:txBody/a:p',NS):
        text=''.join(para.xpath('.//a:t/text()',namespaces=NS))
        if not text.strip():
            continue
        texts.append(text)
        pp=para.find('a:pPr',NS)
        paragraphs.append({
            'alignment':pp.get('algn'),
            'before':pp.find('a:spcBef/a:spcPts',NS).get('val'),
            'after':pp.find('a:spcAft/a:spcPts',NS).get('val')})
        for run in para.findall('a:r',NS):
            if not ''.join(run.xpath('a:t/text()',namespaces=NS)).strip():
                continue
            rp=run.find('a:rPr',NS)
            styles.append({'font':rp.find('a:latin',NS).get('typeface'),
                           'sizeHundredthsPt':rp.get('sz'),
                           'bold':rp.get('b','0'),
                           'color':rp.find('a:solidFill/a:srgbClr',NS).get('val')})
    return {'text':'\n'.join(texts),'lineCount':len(texts),
            'geometry':{etree.QName(e).localname:dict(e.attrib) for e in transform},
            'bodyAttributes':dict(body.attrib),
            'noAutofit':body.find('a:noAutofit',NS) is not None,
            'paragraphs':paragraphs,'styles':styles}

original=get_cover(args.reference)
result=get_cover(args.output)
intended=json.loads(args.title_json.read_text())['title']
checks={
    'entireIntendedTitle':result['text']==intended,
    'originalTitleShapeId':True,
    'exactGeometry':original['geometry']==result['geometry'],
    'exactBodyAttributes':original['bodyAttributes']==result['bodyAttributes'],
    'exactParagraphSpacingAlignment':original['paragraphs']==result['paragraphs'],
    'sameFiveLineStructure':original['lineCount']==result['lineCount']==5,
    'sameFontSizeWeightColorOnEveryRun':original['styles']==result['styles'],
    'noAutofitPreserved':original['noAutofit'] and result['noAutofit'],
}
receipt={'schema':'blobbus.cover-style-review.v1','status':'PASS_XML' if all(checks.values()) else 'FAIL',
    'sourceSha256':sha(args.reference),'outputSha256':sha(args.output),
    'sourceTitleShapeId':3,'checks':checks,'source':original,'output':result,
    'automaticGateLimitation':'Packaged _cover_run_styles returns unresolved for non-Latin letters, including Cyrillic.',
    'visualReviewRequired':True,'powerPointApplicationTested':False}
args.receipt.parent.mkdir(parents=True,exist_ok=True)
args.receipt.write_text(json.dumps(receipt,ensure_ascii=False,indent=2)+'\n')
if not all(checks.values()):
    raise SystemExit('Cover comparison failed: '+str(checks))
print(json.dumps({'status':receipt['status'],'outputSha256':receipt['outputSha256']}))

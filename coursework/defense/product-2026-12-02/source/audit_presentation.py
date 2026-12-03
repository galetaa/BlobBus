#!/usr/bin/env python3
"""Check final slide/notes content, original furniture, assets and PDF text."""
import hashlib
import json
import os
import posixpath
import re
from collections import Counter
from pathlib import Path
from zipfile import ZipFile

import fitz
from lxml import etree

ROOT = Path(__file__).resolve().parent.parent
NS = {'p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
      'a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
      'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'}
RNS = {'r': 'http://schemas.openxmlformats.org/package/2006/relationships'}
sha = lambda data: hashlib.sha256(data).hexdigest()
speech = json.loads((ROOT/'source/speech.json').read_text())
manifest = json.loads((ROOT/'build/build-manifest.json').read_text())
assets = json.loads((ROOT/'source/assets/manifest.json').read_text())
pptx = Path(os.environ.get('BLOBBUS_SLIDE_OUTPUT', str(ROOT/'BlobBus_Presentation.pptx'))).resolve()
pdf = pptx.with_suffix('.pdf')
reference = ROOT/'source/reference.pptx'
norm = lambda s: ' '.join(s.split())
tokens = lambda s: Counter(re.findall(r'\w+', s, re.UNICODE))
forbidden = re.compile(r'\bmain\b|\bpatch\w*\b|патч\w*|\bветк[аиу]\b|'
                       r'\b(?:2|две|двух)\s+машин\w*|fixture|local-demo|'
                       r'локальный стенд|HTTP без шифрования|\bHTR\b', re.I)

def xml(z, name):
    return etree.fromstring(z.read(name))

def text(el):
    return '\n'.join(el.xpath('.//a:t/text()', namespaces=NS))

def shapes_by_name(tree):
    result = {}
    for nv in tree.xpath('.//p:cNvPr', namespaces=NS):
        result[nv.get('name')] = nv.getparent().getparent()
    return result

def geometry(shape):
    xfrm = shape.find('.//a:xfrm', NS)
    if xfrm is None:
        return None
    return {'attrs': {k: v for k, v in xfrm.attrib.items() if v != '0'},
            'parts': {etree.QName(e).localname: dict(e.attrib) for e in xfrm}}

def font_styles(shape):
    styles = []
    for r in shape.findall('.//a:rPr', NS):
        latin = r.find('a:latin', NS)
        if latin is not None:
            styles.append((latin.get('typeface'), r.get('sz'), r.get('b', '0')))
    return set(styles)

def relationships(z, part):
    rel_path = posixpath.join(posixpath.dirname(part), '_rels', posixpath.basename(part)+'.rels')
    return xml(z, rel_path)

def resolve(part, target):
    return posixpath.normpath(posixpath.join(posixpath.dirname(part), target)).lstrip('/')

furniture_names = ['Rectangle 1', 'Picture 2', 'TextBox 3', 'Connector 4', 'Picture 5', 'TextBox 6']
slides = []
with ZipFile(reference) as src, ZipFile(pptx) as out, fitz.open(pdf) as doc:
    parts = sorted([x for x in out.namelist() if re.fullmatch(r'ppt/slides/slide\d+\.xml', x)],
                   key=lambda x: int(re.search(r'(\d+)\.xml', x).group(1)))
    assert len(parts) == len(doc) == len(speech['slides']) == 11
    original_size = xml(src, 'ppt/presentation.xml').find('p:sldSz', NS).attrib
    output_size = xml(out, 'ppt/presentation.xml').find('p:sldSz', NS).attrib
    assert dict(original_size) == dict(output_size)
    assert (output_size['cx'], output_size['cy']) == ('12192000', '6858000')
    original_fonts = sorted(sha(src.read(x)) for x in src.namelist() if x.startswith('ppt/fonts/'))
    output_fonts = sorted(sha(out.read(x)) for x in out.namelist() if x.startswith('ppt/fonts/'))
    assert original_fonts == output_fonts
    media_hashes = {sha(out.read(x)) for x in out.namelist() if x.startswith('ppt/media/')}
    for image in assets['images']:
        assert image['sha256'] in media_hashes, image['key']
    for i, part in enumerate(parts, 1):
        tree = xml(out, part)
        native = text(tree)
        shapes = shapes_by_name(tree)
        original = shapes_by_name(xml(src, part))
        title_shape = shapes['TextBox 2' if i == 1 else 'TextBox 3']
        assert norm(text(title_shape)) == norm(manifest['titles'][i-1])
        assert not forbidden.search(native), (i, forbidden.findall(native))
        assert '\u2014' not in native
        record = speech['slides'][i-1]
        rels = relationships(out, part)
        notes_rels = [x for x in rels if x.get('Type', '').endswith('/notesSlide')]
        assert len(notes_rels) == 1
        notes = norm(text(xml(out, resolve(part, notes_rels[0].get('Target')))))
        expected_notes = record['speech'] + record['cues'] + record['sources']
        assert all(norm(paragraph) in notes for paragraph in expected_notes), i
        assert f"Время: {record['durationSeconds']} с." in notes
        assert '\u2014' not in '\n'.join(record['speech']+record['cues'])
        assert not forbidden.search('\n'.join(record['speech']+record['cues']))
        checked_furniture = []
        if i > 1:
            for name in furniture_names:
                assert name in shapes and name in original
                assert geometry(shapes[name]) == geometry(original[name]), (i, name)
                if name in ['TextBox 3', 'TextBox 6']:
                    assert font_styles(shapes[name]) == font_styles(original[name]), (i, name)
                if name == 'TextBox 6':
                    assert text(shapes[name]) == text(original[name])
                checked_furniture.append(name)
        missing = tokens(native) - tokens(doc[i-1].get_text())
        assert not missing, (i, missing)
        slides.append({'slide': i, 'durationSeconds': record['durationSeconds'],
                       'fullSpeechCuesSourcesInNativeNotes': True,
                       'visibleTitleMatches': True, 'forbiddenAudienceText': [],
                       'pdfNativeTextPreserved': True,
                       'templateFurnitureGeometryAndHeadingFontsChecked': checked_furniture,
                       'nativeTextShapeCount': len(tree.findall('.//p:sp', NS)),
                       'nativeConnectorCount': len(tree.findall('.//p:cxnSp', NS)),
                       'pictureCount': len(tree.findall('.//p:pic', NS))})
    assert sum(x['durationSeconds'] for x in speech['slides']) == 540
    for i in [3, 4, 5, 6, 7]:
        assert slides[i-1]['nativeTextShapeCount'] >= 6
    for i in [4, 5, 6, 7]:
        assert slides[i-1]['nativeConnectorCount'] >= 3
    pdf_fonts = sorted({f[3] for page in doc for f in page.get_fonts()})

report = {'schema': 'blobbus.presentation-content-fidelity.v1', 'status': 'PASS',
          'pptxSha256': sha(pptx.read_bytes()), 'pdfSha256': sha(pdf.read_bytes()),
          'referenceSha256': sha(reference.read_bytes()),
          'speechSha256': sha((ROOT/'source/speech.json').read_bytes()),
          'slideCount': 11, 'totalDurationSeconds': 540, 'spokenWordCount': speech['spokenWordCount'],
          'slideDimensionsEmu': dict(output_size), 'embeddedFontFilesPreserved': len(original_fonts),
          'originalScreenshotBytesPreserved': [x['key'] for x in assets['images']],
          'pdfFonts': pdf_fonts, 'slides': slides,
          'claimBoundary': 'Automated content/OOXML comparison plus PDF text preservation. Separate visual review is required. Native PowerPoint execution and live demo rehearsal are not claimed.'}
(ROOT/'qa').mkdir(exist_ok=True)
(ROOT/'qa/presentation-content-fidelity.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n')
print(json.dumps({k: report[k] for k in ['status', 'slideCount', 'totalDurationSeconds', 'pptxSha256', 'pdfSha256']}))

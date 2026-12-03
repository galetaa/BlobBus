#!/usr/bin/env python3
"""Index the final dated documents after visual review; keep historical manifests intact."""
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile
import re

import fitz

ROOT = Path(__file__).resolve().parents[4]
REPORT = ROOT / 'coursework/report/2026-12-02'
SLIDES = ROOT / 'coursework/defense/2026-12-02'
OUT = ROOT / 'coursework/evidence/deliverables-2026-12-02.json'


def item(path):
    with path.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    return {'path': str(path.relative_to(ROOT)), 'sha256': digest, 'bytes': path.stat().st_size}


def main():
    report = REPORT / 'BlobBus_Coursework_Report.docx'
    report_pdf = REPORT / 'BlobBus_Coursework_Report.pdf'
    slides = SLIDES / 'BlobBus_Coursework_Presentation.pptx'
    slides_pdf = SLIDES / 'BlobBus_Coursework_Presentation.pdf'
    required = [report, report_pdf, slides, slides_pdf]
    assert all(p.is_file() for p in required), 'Final DOCX/PPTX/PDF files must exist'
    with ZipFile(slides) as archive:
        assert archive.testzip() is None
        slide_ids = {int(m[1]) for name in archive.namelist()
                     if (m := re.fullmatch(r'ppt/slides/slide(\d+)\.xml', name))}
        note_ids = {int(m[1]) for name in archive.namelist()
                    if (m := re.fullmatch(r'ppt/notesSlides/notesSlide(\d+)\.xml', name))}
        assert slide_ids == note_ids == set(range(1, 12)), (slide_ids, note_ids)
    with fitz.open(report_pdf) as pdf:
        pages = len(pdf)
    with fitz.open(slides_pdf) as pdf:
        assert len(pdf) == 11
    checks = json.loads((REPORT / 'source/document_checks.json').read_text())
    assert checks['pages'] == pages
    assert checks['docx_sha256'] == item(report)['sha256']
    assert checks['pdf_sha256'] == item(report_pdf)['sha256']
    for key in ['out_of_page_text', 'toc_mismatch', 'footer_errors', 'forbidden_fragments']:
        assert not checks[key], (key, checks[key])
    independent = json.loads((SLIDES / 'qa/independent-review.json').read_text())
    visual = json.loads((SLIDES / 'qa/visual-review.json').read_text())
    structural = json.loads((SLIDES / 'qa/complete-validation.json').read_text())
    assert independent['status'] == visual['status'] == 'PASS'
    assert not independent['openBlockingFindings']
    assert item(slides)['sha256'] == visual['pptxSha256'] == structural['finalSha256']
    assert item(slides_pdf)['sha256'] == visual['pdfSha256'] == structural['pdfSha256']
    artifacts = [item(p) for p in required]
    sources = [item(p) for folder in [REPORT, SLIDES] for p in sorted(folder.rglob('*'))
               if p.is_file() and p not in required and '__pycache__' not in p.parts
               and p.suffix not in {'.pyc', '.tmp'}]
    evidence = ROOT / 'infra/evidence/main-patch-review-2026-12-02'
    extra = [evidence / name for name in ['verification.json', 'source-provenance.json',
             'environment.json', 'audit.md', 'README.md', 'targeted/results.json']]
    extra += [ROOT / 'coursework/evidence/review-2026-12-02.md']
    sources += [item(p) for p in extra]
    meta = {
        'format': 'blobbus-coursework-deliverables-v1',
        'date': '2026-12-02', 'branch': 'main',
        'runtimeCommit': '5b06fb32988fbd71d775a267f1e06cb251fd9619',
        'regressionTestCommit': '9876ce84375af2b8395cf9133e2bdffa6cfe8072',
        'nextBuildId': (ROOT / 'apps/dashboard/web/.next/BUILD_ID').read_text().strip(),
        'artifacts': artifacts, 'sourceFiles': sources,
        'codeVerification': item(evidence / 'verification.json'),
        'report': {'path': str(report.relative_to(ROOT)), 'pdf': str(report_pdf.relative_to(ROOT)),
                   'pages': pages, 'figures': checks['figures'],
                   'numberedTables': checks['numbered_tables'],
                   'validation': str((REPORT / 'source/document_checks.json').relative_to(ROOT))},
        'presentation': {'path': str(slides.relative_to(ROOT)), 'pdf': str(slides_pdf.relative_to(ROOT)),
                         'slides': 11, 'speakerNotes': 11,
                         'templateStyle': 'Source PPTX fonts, page dimensions and composition preserved',
                         'cyrillicCoverGate': 'Automated MANUAL_REVIEW retained; independent visual/OOXML comparison completed',
                         'validation': str((SLIDES / 'qa/complete-validation.json').relative_to(ROOT)),
                         'independentReview': str((SLIDES / 'qa/independent-review.json').relative_to(ROOT)),
                         'nativePowerPointApplicationTested': False},
        'templates': {
            'report': 'ТП_Отчет_по_КР_fix3.docx',
            'presentation': 'prez.pptx',
            'authority': 'User-provided reference files; unknown names are not copied from the examples',
        },
        'readiness': {
            'documentContentPrepared': True,
            'formalR1Qualification': 'OPEN',
            'personalizationRequired': ['department', 'studentName', 'group', 'supervisor', 'approvedTopic'],
            'rehearsal': 'NOT_RUN', 'submission': 'NOT_DONE', 'defense': 'NOT_DONE',
            'physicalABTopology': 'USER_CONFIRMED; current browser checks used one execution host',
            'courseCriteriaReview': 'coursework/evidence/review-2026-12-02.md',
            'scope': 'Prepared technical and document materials; no grade or completed defense is asserted',
        },
    }
    OUT.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'manifest': str(OUT.relative_to(ROOT)), 'pages': pages,
                      'slides': 11, 'sources': len(sources)}, ensure_ascii=False))


if __name__ == '__main__':
    main()

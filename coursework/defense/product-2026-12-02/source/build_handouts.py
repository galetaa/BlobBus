#!/usr/bin/env python3
"""Build readable rehearsal handouts from the canonical Markdown scripts."""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor


def inline(paragraph, text, *, italic=False, size=None):
    # Keep emphasis and code as native runs; no interpretation of file content.
    for token in re.split(r'(\*\*[^*]+\*\*|`[^`]+`)', text):
        if not token:
            continue
        run = paragraph.add_run(token[2:-2] if token.startswith('**') else
                                token[1:-1] if token.startswith('`') else token)
        run.bold = True if token.startswith('**') else None
        run.italic = italic
        if token.startswith('`'):
            run.font.name = 'Courier New'
            run.font.size = Pt(size or 10)
        elif size:
            run.font.size = Pt(size)


def table(document, rows):
    count = len(rows[0])
    t = document.add_table(rows=0, cols=count)
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    t.autofit = False
    t.style = 'Table Grid'
    if count == 4:
        widths = [1.4, 8.8, 3.3, 3.5]
    elif count == 3:
        widths = [3.1, 8.6, 5.3]
    elif count == 2:
        widths = [5.0, 12.0]
    else:
        widths = [17.0 / count] * count
    for col, width in zip(t.columns, widths):
        col.width = Cm(width)
    for row_number, values in enumerate(rows):
        row = t.add_row()
        cant_split = OxmlElement('w:cantSplit')
        row._tr.get_or_add_trPr().append(cant_split)
        if row_number == 0:
            repeat = OxmlElement('w:tblHeader')
            row._tr.get_or_add_trPr().append(repeat)
        for i, (cell, value) in enumerate(zip(row.cells, values)):
            cell.width = Cm(widths[i])
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            margins = OxmlElement('w:tcMar')
            for name in ['top', 'left', 'bottom', 'right']:
                m = OxmlElement('w:' + name)
                m.set(qn('w:w'), '90')
                m.set(qn('w:type'), 'dxa')
                margins.append(m)
            cell._tc.get_or_add_tcPr().append(margins)
            p = cell.paragraphs[0]
            p.paragraph_format.space_before = Pt(0)
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.line_spacing = 1.05
            inline(p, value.strip(), size=10.5)
            if row_number == 0:
                for r in p.runs:
                    r.bold = True
                shade = OxmlElement('w:shd')
                shade.set(qn('w:fill'), 'FFF2B3')
                cell._tc.get_or_add_tcPr().append(shade)
    after = document.add_paragraph()
    after.paragraph_format.space_after = Pt(0)
    after.paragraph_format.line_spacing = 0.3
    after.add_run().font.size = Pt(3)


def build(source: Path, target: Path):
    doc = Document()
    section = doc.sections[0]
    section.page_width = Cm(21)
    section.page_height = Cm(29.7)
    section.top_margin = section.bottom_margin = Cm(2)
    section.left_margin = section.right_margin = Cm(2)
    section.header_distance = section.footer_distance = Cm(1)
    for style_name in ['Normal', 'Title', 'Heading 1', 'Heading 2', 'Heading 3',
                       'List Bullet', 'List Number', 'Caption', 'Footer']:
        style = doc.styles[style_name]
        style.font.name = 'Times New Roman'
        style.font.color.rgb = RGBColor.from_string('20252B')
        style.font.size = Pt(12)
        fonts = style.element.get_or_add_rPr().get_or_add_rFonts()
        for attribute in list(fonts.attrib):
            if attribute.lower().endswith('theme'):
                del fonts.attrib[attribute]
        for attribute in ['ascii', 'hAnsi', 'eastAsia', 'cs']:
            fonts.set(qn('w:' + attribute), 'Times New Roman')
    normal = doc.styles['Normal'].paragraph_format
    normal.line_spacing = 1.15
    normal.space_after = Pt(6)
    normal.widow_control = True
    for name, font_size in [('Title', 20), ('Heading 1', 15), ('Heading 2', 13), ('Heading 3', 12)]:
        style = doc.styles[name]
        style.font.size = Pt(font_size)
        style.font.bold = True
        style.paragraph_format.space_before = Pt(12 if name != 'Title' else 0)
        style.paragraph_format.space_after = Pt(6)
        style.paragraph_format.keep_with_next = True
        style.paragraph_format.keep_together = True
    for name in ['List Bullet', 'List Number']:
        doc.styles[name].paragraph_format.space_after = Pt(4)
    for border in doc.styles['Title'].element.xpath('./w:pPr/w:pBdr/w:bottom'):
        border.set(qn('w:val'), 'nil')
    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    doc.styles['Footer'].font.size = Pt(9)
    footer.add_run('BlobBus. Страница ').font.size = Pt(9)
    number = OxmlElement('w:fldSimple')
    number.set(qn('w:instr'), 'PAGE')
    footer._p.append(number)
    doc.core_properties.author = ''
    doc.core_properties.last_modified_by = ''
    doc.core_properties.title = source.read_text().splitlines()[0].lstrip('# ')
    doc.core_properties.subject = 'Материалы для выступления и демонстрации BlobBus'
    doc.core_properties.comments = ''
    lines = source.read_text().splitlines()
    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if not stripped:
            i += 1
            continue
        if stripped.startswith('```'):
            fence_indent = len(lines[i]) - len(lines[i].lstrip())
            i += 1
            while i < len(lines) and not lines[i].strip().startswith('```'):
                p = doc.add_paragraph()
                p.paragraph_format.space_before = Pt(0)
                p.paragraph_format.space_after = Pt(0)
                p.paragraph_format.line_spacing = 1.0
                p.paragraph_format.left_indent = Cm(0.3)
                run = p.add_run(lines[i][fence_indent:].rstrip())
                run.font.name = 'Courier New'
                run.font.size = Pt(9.5)
                i += 1
            i += 1
            continue
        if stripped.startswith('|'):
            rows = []
            while i < len(lines) and lines[i].strip().startswith('|'):
                cells = [x.strip() for x in lines[i].strip().strip('|').split('|')]
                if not all(re.fullmatch(r':?-+:?', x.replace(' ', '')) for x in cells):
                    rows.append(cells)
                i += 1
            table(doc, rows)
            continue
        heading = re.match(r'^(#{1,4})\s+(.+)$', stripped)
        if heading:
            level = len(heading[1])
            p = doc.add_paragraph(style='Title' if level == 1 else 'Heading ' + str(level-1))
            inline(p, heading[2])
            i += 1
            continue
        bullet = re.match(r'^[-*]\s+(.+)$', stripped)
        numbered = re.match(r'^\d+\.\s+(.+)$', stripped)
        if bullet or numbered:
            p = doc.add_paragraph(style='List Bullet' if bullet else 'List Number')
            inline(p, (bullet or numbered)[1])
            i += 1
            continue
        if stripped.startswith('> '):
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Cm(0.5)
            inline(p, stripped[2:], italic=True)
            i += 1
            continue
        if stripped.startswith('[') and stripped.endswith(']'):
            p = doc.add_paragraph()
            inline(p, stripped, italic=True, size=11)
            for run in p.runs:
                run.font.color.rgb = RGBColor.from_string('626A73')
            i += 1
            continue
        pieces = [stripped]
        i += 1
        while i < len(lines) and lines[i].strip() and not re.match(r'^(#|\||```|[-*] |\d+\. |\[|> )', lines[i].strip()):
            pieces.append(lines[i].strip())
            i += 1
        p = doc.add_paragraph()
        inline(p, ' '.join(pieces))
    target.parent.mkdir(parents=True, exist_ok=True)
    doc.save(target)
    print(json.dumps({'source': str(source), 'output': str(target),
                      'paragraphs': len(doc.paragraphs), 'tables': len(doc.tables)}, ensure_ascii=False))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    build(args.root/'speaker-script.md', args.root/'BlobBus_Speech.docx')
    build(args.root/'demo-runbook.md', args.root/'BlobBus_Demo_Guide.docx')

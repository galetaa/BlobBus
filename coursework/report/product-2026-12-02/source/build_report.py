from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK, WD_TAB_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, Twips
from PIL import Image

ROOT = Path(__file__).resolve().parent
def find_repository():
    if os.environ.get('BLOBBUS_REPORT_REPO'):
        return Path(os.environ['BLOBBUS_REPORT_REPO']).resolve()
    for candidate in [ROOT.parent / 'BlobBus-unlib', *ROOT.parents]:
        if (candidate/'pnpm-workspace.yaml').is_file() and (candidate/'apps/demo-producer').is_dir():
            return candidate
    raise FileNotFoundError('Set BLOBBUS_REPORT_REPO to the BlobBus repository root')
REPO = find_repository()
TEMPLATE = Path(os.environ.get('BLOBBUS_REPORT_TEMPLATE', str(ROOT/'reference.docx')))
WIDTH_CM = (11909 - 1701 - 851) * 2.54 / 1440


def element(tag, **attrs):
    e = OxmlElement(tag)
    for k, v in attrs.items():
        e.set(qn(k), str(v))
    return e


def set_text_preserving(paragraph, text):
    old = paragraph.runs[0]._r.rPr if paragraph.runs else None
    props = copy.deepcopy(old) if old is not None else None
    paragraph.clear()
    run = paragraph.add_run(text)
    if props is not None:
        run._r.insert(0, props)


class Report:
    def __init__(self, final=False):
        self.final = final
        self.doc = Document(TEMPLATE)
        self.meta = json.loads((ROOT/'release_metadata.json').read_text()) if (ROOT/'release_metadata.json').exists() else {}
        self.release = self.meta.get('release') or subprocess.check_output(['git','rev-parse','--short=12','HEAD'], cwd=REPO, text=True).strip()
        self.shots = json.loads((ROOT/'screenshots.json').read_text()) if (ROOT/'screenshots.json').exists() else {}
        self.pages = json.loads((ROOT/'heading_pages.json').read_text()) if (ROOT/'heading_pages.json').exists() else {}
        self.references = json.loads((ROOT/'references.json').read_text())
        self.references_used = []
        self.headings = []
        self.figures = []
        self.code_sources = []
        self.missing = []
        self.figure_numbers = {}
        self.table_number = 0
        self.equation_number = 0
        self.toc_element = None
        self.current_numbering = '3'
        self.cover()
        self.numbering()
        self.doc.core_properties.title = 'BlobBus. Пояснительная записка к курсовой работе'
        self.doc.core_properties.subject = 'Проектирование информационных систем'
        self.doc.core_properties.author = ''
        self.doc.core_properties.last_modified_by = ''
        self.doc.core_properties.comments = ''
        self.doc.core_properties.keywords = 'BlobBus; BB-1; курсовая работа'
        self.doc.core_properties.category = 'Учебный отчёт'
        edition_date = datetime.fromisoformat(self.meta.get('as_of', '2026-12-02')).replace(tzinfo=timezone.utc)
        self.doc.core_properties.created = edition_date
        self.doc.core_properties.modified = edition_date
        self.doc.core_properties.revision = 1
        for item in self.doc.core_properties._element.findall('{http://schemas.openxmlformats.org/package/2006/metadata/core-properties}lastPrinted'):
            item.getparent().remove(item)
        for p in self.doc.paragraphs:
            for x in p._p.xpath('.//w:lastRenderedPageBreak'):
                x.getparent().remove(x)
        settings = self.doc.settings.element
        for e in settings.findall(qn('w:updateFields')):
            settings.remove(e)
        settings.append(element('w:updateFields', **{'w:val':'false'}))
        math_pr = settings.find(qn('m:mathPr'))
        if math_pr is None:
            math_pr=element('m:mathPr');settings.append(math_pr)
        for font in math_pr.findall(qn('m:mathFont')):math_pr.remove(font)
        math_pr.insert(0,element('m:mathFont', **{'m:val':'Times New Roman'}))

    def cover(self):
        body = self.doc.element.body
        keep = list(body)[:13]
        section = body.sectPr
        for e in list(body):
            if e not in keep and e is not section:
                body.remove(e)
        # Original sample content must not survive as unused images/comments.
        for rid, rel in list(self.doc.part.rels.items()):
            if any(rel.reltype.endswith('/'+kind) for kind in ['image','hyperlink','comments','commentsExtended','commentsIds','people','customXml','footnotes','endnotes']):
                self.doc.part.drop_rel(rid)
        for p in self.doc.paragraphs:
            if 'КАФЕДРА' in p.text:
                set_text_preserving(p, 'КАФЕДРА __________')
            elif 'Санкт-Петербург' in p.text:
                set_text_preserving(p, 'Санкт-Петербург 2026')
        seen = set()
        for table in self.doc.tables:
            for row in table.rows:
                for cell in row.cells:
                    if cell._tc in seen: continue
                    seen.add(cell._tc)
                    for p in cell.paragraphs:
                        text = p.text
                        if 'доцент' in text:
                            set_text_preserving(p, ' ')
                        elif 'Чернышев' in text:
                            set_text_preserving(p, ' ')
                        elif '4314' in text:
                            set_text_preserving(p, text.replace('4314',' '))
                        elif 'Децентрализованная платформа' in text:
                            set_text_preserving(p, 'Информационная система BlobBus\nдля проверяемой доставки событий')
                            p._p.get_or_add_pPr().append(element('w:outlineLvl', **{'w:val':9}))
                        elif 'ТЕХНОЛОГИИ ПРОГРАММИРОВАНИЯ' in text:
                            set_text_preserving(p, text.replace('ТЕХНОЛОГИИ ПРОГРАММИРОВАНИЯ','ПРОЕКТИРОВАНИЕ ИНФОРМАЦИОННЫХ СИСТЕМ'))

    def numbering(self):
        # New instances retain the sample's number format and restart subsections.
        root = self.doc.part.numbering_part.element
        nums = [int(e.get(qn('w:numId'))) for e in root.findall(qn('w:num'))]
        base = max(nums)+1
        self.number_ids = {}
        for chapter in range(1,4):
            num = element('w:num', **{'w:numId':base+chapter-1})
            num.append(element('w:abstractNumId', **{'w:val':4}))
            for level, value in [(0,chapter),(1,1),(2,1)]:
                ov=element('w:lvlOverride', **{'w:ilvl':level})
                ov.append(element('w:startOverride', **{'w:val':value}))
                num.append(ov)
            root.append(num)
            self.number_ids[chapter] = str(base+chapter-1)

    def subst(self, text):
        text = text.replace('{{RELEASE}}',self.release)
        def citation(m):
            key=m.group(1)
            if key not in self.references: raise KeyError(key)
            if key not in self.references_used:self.references_used.append(key)
            return '['+str(self.references_used.index(key)+1)+']'
        text = re.sub(r'\[@([a-z_0-9]+)\]', citation, text)
        text = re.sub(r'@fig\(([^)]+)\)',lambda m:str(self.figure_numbers[m.group(1)]),text)
        return text

    def runs(self, p, text):
        # Simple inline emphasis; all report body remains in template fonts.
        for part in re.split(r'(\*\*.+?\*\*|`.+?`)',self.subst(text)):
            if not part: continue
            if part.startswith('**') and part.endswith('**'):
                p.add_run(part[2:-2]).bold=True
            elif part.startswith('`') and part.endswith('`'):
                r=p.add_run(part[1:-1]);r.font.name='Courier New'
            else:p.add_run(part)

    def paragraph(self,text='',style=None):
        p=self.doc.add_paragraph(style=style)
        resolved=self.subst(text)
        if not resolved.startswith('Таблица '):
            resolved=re.sub(r'([Рр]исун(?:ок|ке|ку|ка|ком)|[Тт]аблиц[аеуы]) (\d)',
                            lambda m:m.group(1)+'\u00a0'+m.group(2),resolved)
        self.runs(p,resolved)
        p.paragraph_format.widow_control=True
        return p

    def heading(self,level,title):
        displayed=title
        numbered=bool(re.match(r'^\d',title))
        if numbered:
            chapter=int(title.split('.')[0].split()[0])
            self.current_numbering=self.number_ids[chapter]
            clean=re.sub(r'^\d+(?:\.\d+)*\s+','',title)
        else:clean=title
        p=self.doc.add_paragraph(style=f'Heading {level}')
        self.runs(p,clean)
        pPr=p._p.get_or_add_pPr()
        numPr=pPr.get_or_add_numPr()
        numPr.get_or_add_numId().val=int(self.current_numbering) if numbered else 0
        numPr.get_or_add_ilvl().val=level-1
        p.paragraph_format.keep_with_next=True
        p.paragraph_format.keep_together=True
        if level==1:
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT if numbered else WD_ALIGN_PARAGRAPH.CENTER
            p.paragraph_format.first_line_indent=Twips(709 if numbered else 0)
            p.paragraph_format.left_indent=Twips(0)
            p.paragraph_format.page_break_before=True
            for r in p.runs:r.font.size=Pt(14)
        else:
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
            p.paragraph_format.first_line_indent=Twips(709)
            p.paragraph_format.left_indent=Twips(0)
            for r in p.runs:r.font.size=Pt(12)
        pPr.append(element('w:suppressAutoHyphens'))
        if title=='АННОТАЦИЯ':
            pPr.append(element('w:outlineLvl', **{'w:val':9}))
        else:
            bookmark=f'BBHeading{len(self.headings)+1}'
            b_id=1000+len(self.headings)
            start=element('w:bookmarkStart', **{'w:id':b_id,'w:name':bookmark})
            end=element('w:bookmarkEnd', **{'w:id':b_id})
            p._p.insert(1,start);p._p.append(end)
            self.headings.append({'level':level,'text':displayed,'bookmark':bookmark,'clean':clean})
        return p

    def toc(self):
        p=self.doc.add_paragraph('СОДЕРЖАНИЕ',style='TOC Heading')
        p.paragraph_format.page_break_before=True
        p.paragraph_format.first_line_indent=Twips(0)
        p.paragraph_format.space_after=Pt(12)
        sdt=element('w:sdt')
        pr=element('w:sdtPr')
        pr.append(element('w:id', **{'w:val':8227141}))
        obj=element('w:docPartObj')
        obj.append(element('w:docPartGallery', **{'w:val':'Table of Contents'}))
        obj.append(element('w:docPartUnique'))
        pr.append(obj);sdt.append(pr)
        sdt.append(element('w:sdtContent'))
        p._p.addnext(sdt)
        self.toc_element=sdt

    def populate_toc(self):
        content=self.toc_element.find(qn('w:sdtContent'))
        hs=[h for h in self.headings if h['level']<=2]
        for idx,h in enumerate(hs):
            p=element('w:p');pp=element('w:pPr')
            pp.append(element('w:pStyle', **{'w:val':'12' if h['level']==1 else '22'}))
            pp.append(element('w:ind', **{'w:left':0 if h['level']==1 else 240,'w:firstLine':0}))
            # Tab matches actual content width (sample's oversized tab is corrected).
            tabs=element('w:tabs');tabs.append(element('w:tab', **{'w:val':'right','w:leader':'dot','w:pos':9347}))
            pp.append(tabs);p.append(pp)
            if idx==0:
                r=element('w:r');r.append(element('w:fldChar', **{'w:fldCharType':'begin','w:dirty':'false'}));p.append(r)
                r=element('w:r');ins=element('w:instrText');ins.set(qn('xml:space'),'preserve');ins.text=' TOC \\o "1-2" \\h \\z \\u ';r.append(ins);p.append(r)
                r=element('w:r');r.append(element('w:fldChar', **{'w:fldCharType':'separate'}));p.append(r)
            link=element('w:hyperlink', **{'w:anchor':h['bookmark'],'w:history':'1'})
            r=element('w:r');t=element('w:t');t.text=h['text'];r.append(t);link.append(r)
            r=element('w:r');r.append(element('w:tab'));link.append(r)
            for typ in ['begin','instruction','separate','result','end']:
                r=element('w:r')
                if typ=='instruction':
                    e=element('w:instrText');e.set(qn('xml:space'),'preserve');e.text=f' PAGEREF {h["bookmark"]} \\h '
                elif typ=='result':
                    e=element('w:t');e.text=str(self.pages.get(h['text'],1))
                else:e=element('w:fldChar', **{'w:fldCharType':typ})
                r.append(e);link.append(r)
            p.append(link)
            if idx==len(hs)-1:
                r=element('w:r');r.append(element('w:fldChar', **{'w:fldCharType':'end'}));p.append(r)
            content.append(p)

    def figure(self,name,caption):
        path=ROOT/'figures'/f'{name}.png'
        meta=self.shots.get(name,{})
        if meta:
            stored = Path(meta['path'] if isinstance(meta,dict) else meta)
            packaged = REPO/meta['evidence_path'] if isinstance(meta,dict) and meta.get('evidence_path') else stored
            path = packaged if packaged.is_file() else stored
        p=self.doc.add_paragraph(style='Рисунок')
        p.alignment=WD_ALIGN_PARAGRAPH.CENTER
        p.paragraph_format.keep_with_next=True
        p.paragraph_format.keep_together=True
        p.paragraph_format.line_spacing=1
        p.paragraph_format.space_before=Pt(12)
        p.paragraph_format.space_after=Pt(0)
        if path.exists():
            with Image.open(path) as im:w,h=im.size
            crop=meta.get('crop_px',[0,0,w,h]) if isinstance(meta,dict) else [0,0,w,h]
            left,top,right,bottom=crop
            if not (0<=left<right<=w and 0<=top<bottom<=h):raise ValueError((name,crop,(w,h)))
            visible_w,visible_h=right-left,bottom-top
            width=min(float(meta.get('width_cm',16.0)) if isinstance(meta,dict) else 16.0,WIDTH_CM)
            max_h=18.9 if name=='local_sequence' else 17.0 if name=='architecture' else 15.0 if name=='local_classes' else 18.0 if name.endswith('classes') else 20.0 if meta else 11.0
            if isinstance(meta,dict):max_h=float(meta.get('max_height_cm',max_h))
            if width*visible_h/visible_w>max_h:width=max_h*visible_w/visible_h
            picture=p.add_run().add_picture(str(path),width=Cm(width),height=Cm(width*visible_h/visible_w))
            picture._inline.docPr.set('descr',caption)
            if crop!=[0,0,w,h]:
                fill=picture._inline.xpath('.//pic:blipFill')[0]
                rect=element('a:srcRect')
                for key,value in {'l':left/w,'t':top/h,'r':(w-right)/w,'b':(h-bottom)/h}.items():rect.set(key,str(round(value*100000)))
                fill.insert(1,rect)
            if self.final and isinstance(meta,dict) and meta.get('sha256'):
                if hashlib.sha256(path.read_bytes()).hexdigest()!=meta['sha256']:raise ValueError('Screenshot changed after manifest: '+name)
        else:
            self.missing.append(name)
            if self.final:raise FileNotFoundError(path)
            r=p.add_run('ЧЕРНОВИК: ожидается фактический кадр '+name)
            r.font.color.rgb=None
            p.paragraph_format.space_before=Pt(36);p.paragraph_format.space_after=Pt(36)
        c=self.doc.add_paragraph(style='Рисунок')
        c.alignment=WD_ALIGN_PARAGRAPH.CENTER
        c.paragraph_format.keep_together=True
        c.paragraph_format.keep_with_next=False
        c.paragraph_format.line_spacing=1
        c.paragraph_format.space_before=Pt(6)
        c.paragraph_format.space_after=Pt(12)
        c.paragraph_format.first_line_indent=Twips(0)
        c._p.get_or_add_pPr().append(element('w:suppressAutoHyphens'))
        self.runs(c,f'Рисунок {self.figure_numbers[name]} – {caption}')
        self.figures.append({'name':name,'number':self.figure_numbers[name],'caption':caption,'path':str(path),'metadata':meta})

    def table(self,title,rows):
        if title:
            self.table_number+=1
            p=self.paragraph(f'Таблица {self.table_number} – {title}')
            p.paragraph_format.first_line_indent=Twips(0)
            p.paragraph_format.keep_with_next=True
            p.paragraph_format.keep_together=True
            p.paragraph_format.line_spacing=1
            p.paragraph_format.space_before=Pt(6)
            p.paragraph_format.space_after=Pt(6)
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
        t=self.doc.add_table(rows=0,cols=len(rows[0]))
        t.style='Сетка таблицы1' if 'Сетка таблицы1' in self.doc.styles else 'Table Grid'
        t.alignment=WD_TABLE_ALIGNMENT.CENTER
        t.autofit=False
        n=len(rows[0])
        fractions={2:[.30,.70],3:[.24,.35,.41],4:[.19,.26,.25,.30]}.get(n,[1/n]*n)
        for col, frac in zip(t.columns,fractions):col.width=Cm(WIDTH_CM*frac)
        for i,row in enumerate(rows):
            cells=t.add_row().cells
            trPr=t.rows[-1]._tr.get_or_add_trPr()
            trPr.append(element('w:cantSplit'))
            if i==0:trPr.append(element('w:tblHeader'))
            for c,value,frac in zip(cells,row,fractions):
                c.width=Cm(WIDTH_CM*frac)
                c.vertical_alignment=WD_CELL_VERTICAL_ALIGNMENT.CENTER
                p=c.paragraphs[0]
                p.paragraph_format.first_line_indent=Twips(0)
                p.paragraph_format.left_indent=Twips(0)
                p.paragraph_format.right_indent=Twips(0)
                p.paragraph_format.space_before=Pt(0)
                p.paragraph_format.space_after=Pt(0)
                # All these compact tables fit on one page. Keeping their
                # rows together avoids unlabelled continuations and preserves
                # the caption, header and body as one readable block.
                p.paragraph_format.keep_with_next=(i<len(rows)-1)
                p.paragraph_format.line_spacing=1
                p.paragraph_format.widow_control=True
                p.alignment=WD_ALIGN_PARAGRAPH.CENTER if i==0 else WD_ALIGN_PARAGRAPH.LEFT
                # Prefer word boundaries inside these long technical names.
                value = value.replace('job_identity_reservations','job_identity_\u200breservations')
                value = value.replace('QUEUE_HIGH_WATERMARK','QUEUE_HIGH_\u200bWATERMARK')
                value = value.replace('PENDING_SIGNATURE','PENDING_\u200bSIGNATURE')
                self.runs(p,value)
                # The reference uses 9 pt in its comparison table and 10 pt
                # for the remaining compact tables.
                table_size = 9 if self.table_number == 1 else 10
                for r in p.runs:r.font.size=Pt(table_size);r.bold=(i==0)
        after=self.doc.add_paragraph()
        after.paragraph_format.space_after=Pt(0)
        after.paragraph_format.line_spacing=1
        after.paragraph_format.first_line_indent=Twips(0)
        after.add_run().font.size=Pt(3)

    def math(self, text):
        """Native editable OMML for the report's two elementary cost equations."""
        math = element('m:oMath')
        def mr(value, italic=False):
            run = element('m:r')
            props = element('m:rPr')
            props.append(element('m:sty', **{'m:val':'i' if italic else 'p'}))
            run.append(props)
            wp = element('w:rPr')
            wp.append(element('w:rFonts', **{'w:ascii':'Times New Roman','w:hAnsi':'Times New Roman'}))
            wp.append(element('w:sz', **{'w:val':24}))
            run.append(wp)
            t = element('m:t');t.text=value;run.append(t)
            return run
        for token in re.findall(r'[A-Za-z]+(?:_[A-Za-z]+)*|[^A-Za-z]+', text):
            if '_' in token:
                base, sub = token.split('_',1)
                term=element('m:sSub')
                e=element('m:e');e.append(mr(base,True));term.append(e)
                s=element('m:sub');s.append(mr(sub.replace('_',',')));term.append(s)
                math.append(term)
            else:
                math.append(mr(token, bool(re.fullmatch(r'[A-Za-z]+',token))))
        return math

    def equation(self, text):
        self.equation_number+=1
        p=self.doc.add_paragraph()
        p.alignment=WD_ALIGN_PARAGRAPH.LEFT
        f=p.paragraph_format
        f.first_line_indent=Twips(0)
        f.space_before=Pt(12);f.space_after=Pt(12)
        f.keep_with_next=True;f.keep_together=True
        f.tab_stops.add_tab_stop(Cm(WIDTH_CM/2),WD_TAB_ALIGNMENT.CENTER)
        f.tab_stops.add_tab_stop(Cm(WIDTH_CM),WD_TAB_ALIGNMENT.RIGHT)
        p.add_run('\t')
        p._p.append(self.math(text))
        p.add_run(',\t('+str(self.equation_number)+')')

    def math_definition(self, text):
        prefix, variable, definition = text.split('|',2)
        p=self.doc.add_paragraph()
        f=p.paragraph_format
        f.first_line_indent=Twips(0)
        f.left_indent=Twips(0 if prefix=='где' else 709)
        f.space_before=Pt(0);f.space_after=Pt(0)
        if prefix:p.add_run(prefix+' ')
        p._p.append(self.math(variable))
        p.add_run(' – '+definition)

    def code(self,text,path=None):
        for line in text.strip('\n').splitlines():
            p=self.doc.add_paragraph(style='Code')
            p.paragraph_format.first_line_indent=Twips(0)
            p.paragraph_format.keep_with_next=False
            p.paragraph_format.keep_together=True
            p.paragraph_format.widow_control=True
            # The sample uses Courier New 12pt. Left alignment avoids expanded
            # whitespace in a wrapped code line while preserving literal text.
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
            p.add_run(line)
        if path:
            data=(REPO/path).read_bytes()
            self.code_sources.append({'path':path,'sha256':hashlib.sha256(data).hexdigest()})

    def code_reference(self,args):
        path,tail=args.split('|',1)
        start,end=tail.rsplit('|',1)
        start=start.replace('\\n','\n');end=end.replace('\\n','\n')
        src=(REPO/path).read_text()
        a=src.index(start);b=src.index(end,a+len(start))
        # Include the closing brace when the terminator identifies it.
        text=src[a:b+2] if end=='\n}' else src[a:b]
        self.code(text,path)

    def validation(self):
        self.table('Результаты проверки реализации',self.meta['validation_table'])

    def parse(self,source):
        self.figure_numbers={name:i+1 for i,name in enumerate(re.findall(r'^\[\[FIG ([^|]+)\|',source,re.M))}
        lines=source.splitlines();i=0;pending_title=None
        while i<len(lines):
            line=lines[i].strip();i+=1
            if not line:continue
            if line.startswith('```'):
                code=[]
                while i<len(lines) and not lines[i].startswith('```'):
                    code.append(lines[i]);i+=1
                i+=1;self.code('\n'.join(code));continue
            if line.startswith('#'):
                m=re.match(r'^(#{1,3}) (.+)$',line)
                if m:self.heading(len(m.group(1)),m.group(2));continue
            if line=='[[TOC]]':self.toc();continue
            if line.startswith('[[APPENDIX_TITLE '):
                title=line[17:-2]
                p=self.doc.paragraphs[-1]
                p.add_run().add_break()
                r=p.add_run(title);r.font.size=Pt(14);r.bold=True;r.font.all_caps=False
                self.headings[-1]['text']+=' '+title
                self.headings[-1]['clean']+=' '+title
                continue
            if line.startswith('[[TABLE '):pending_title=line[8:-2];continue
            if line.startswith('|'):
                rows=[[c.strip() for c in line.strip('|').split('|')]]
                while i<len(lines) and lines[i].lstrip().startswith('|'):
                    row=[c.strip() for c in lines[i].strip().strip('|').split('|')];i+=1
                    if all(re.fullmatch(r':?-+:?',v) for v in row):continue
                    rows.append(row)
                self.table(pending_title,rows);pending_title=None;continue
            if line.startswith('[[FIG '):
                name,caption=line[6:-2].split('|',1);self.figure(name,caption);continue
            if line.startswith('[[EQUATION '):
                self.equation(line[11:-2])
                continue
            if line.startswith('[[MATHDEF '):
                self.math_definition(line[10:-2])
                continue
            if line.startswith('[[CODE '):self.code_reference(line[7:-2]);continue
            if line.startswith('[[FILE '):
                path=line[7:-2]
                self.code((REPO/path).read_text(),path);continue
            if line=='[[REFERENCES]]':
                for n,key in enumerate(self.references_used,1):self.paragraph(f'{n}. '+self.references[key])
                continue
            if line=='[[VALIDATION_TABLE]]':self.validation();continue
            if line=='{{VALIDATION_SUMMARY}}':
                line=self.meta.get('validation_summary','Итоговая сводка запусков добавляется после проверки окончательной редакции приложения. В данном рабочем черновике результаты будущего запуска не подменяются результатами прежних проверок.')
            self.paragraph(line)
        self.populate_toc()

    def save(self,path):
        self.doc.save(path)
        (ROOT/'headings.json').write_text(json.dumps(self.headings,ensure_ascii=False,indent=2))
        (ROOT/'figure_index.json').write_text(json.dumps(self.figures,ensure_ascii=False,indent=2))
        (ROOT/'code_sources.json').write_text(json.dumps(list({item['path']:item for item in self.code_sources}.values()),ensure_ascii=False,indent=2))
        (ROOT/'reference_map.json').write_text(json.dumps([{'number':i+1,'key':k,'entry':self.subst(self.references[k])} for i,k in enumerate(self.references_used)],ensure_ascii=False,indent=2))
        print(json.dumps({'file':str(path),'headings':len(self.headings),'figures':len(self.figures),'tables':self.table_number,'missing':self.missing},ensure_ascii=False))


if __name__=='__main__':
    args=argparse.ArgumentParser();args.add_argument('--final',action='store_true');args.add_argument('--out',default='BlobBus_Coursework_Report.docx');ns=args.parse_args()
    report=Report(ns.final)
    report.parse((ROOT/'report.md').read_text())
    report.save(ROOT/ns.out)

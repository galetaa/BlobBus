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
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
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
        self.runs(p,text)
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
            p.alignment=WD_ALIGN_PARAGRAPH.CENTER
            p.paragraph_format.first_line_indent=Twips(0)
            p.paragraph_format.left_indent=Twips(0)
            p.paragraph_format.page_break_before=True
            for r in p.runs:r.font.size=Pt(14)
        else:
            for r in p.runs:r.font.size=Pt(12)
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
        p.paragraph_format.keep_with_next=True
        p.paragraph_format.keep_together=True
        p.paragraph_format.line_spacing=1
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
        c.paragraph_format.keep_together=True
        self.runs(c,f'Рисунок {self.figure_numbers[name]} – {caption}')
        self.figures.append({'name':name,'number':self.figure_numbers[name],'caption':caption,'path':str(path),'metadata':meta})

    def table(self,title,rows):
        if title:
            self.table_number+=1
            p=self.paragraph(f'Таблица {self.table_number} – {title}')
            p.paragraph_format.first_line_indent=Twips(0)
            p.paragraph_format.keep_with_next=True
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
                p.paragraph_format.keep_with_next=(i==0)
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

    def evidence_map(self):
        rows=[['Материал','Расположение / идентификатор','Область подтверждения'],
              ['Исходная программа',f'Git {self.release}; main','Описываемая редакция кода и интерфейса'],
              ['Учебные критерии','docs/22_COURSEWORK_ALIGNMENT.md; docs/23_REPORT_AND_DEFENSE.md','Требования к структуре и полноте'],
              ['Локальная модель','apps/demo-producer/migrations; apps/demo-consumer/migrations','Поля, ограничения и транзакционные сущности'],
              ['Серверная модель','packages/db/migrations/{publisher,reader,control,cloud}','Схемы владельцев данных и RLS'],
              ['Состояние приёмки','R1_STATUS.md; coursework/evidence/gates.json','Самостоятельные инженерные и внешние учебные условия'],
              ['Повторная проверка main','infra/evidence/main-patch-review-2026-12-02','Текущие команды, журналы и реальные кадры; условия среды'],
              ['Приложенная интеграция','infra/evidence/main-integration-2026-12-02','Live Electra, оба транспорта, finality, ACK и stale-backup recovery'],
              ['Исследование main v4','infra/evidence/main-research-2026-11-30','25 core groups, 49 diagnostic groups; UNRESOLVED; отдельные scopes'],
              ['Полный такт планировщика','infra/evidence/main-scheduler-2026-11-30','100000 событий, 600 тактов; диагностический хост и исторический runtime'],
              ['Две машины','Подтверждение владельца; USER_CONFIRMED','Машина A: сервер/БД; машина B: клиент']]
        self.table('Карта источников реализации и результатов',rows)
        if self.meta.get('evidence_sha256'):
            p=self.paragraph('Текущая проверка — SHA-256: '+self.meta['evidence_sha256'])
            p.paragraph_format.first_line_indent=Twips(0)
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
            for r in p.runs:r.font.size=Pt(10)
        for item in {item['path']:item for item in self.code_sources}.values():
            p=self.paragraph(item['path'])
            p.paragraph_format.first_line_indent=Twips(0)
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
            p.paragraph_format.keep_with_next=True
            p=self.paragraph('SHA-256: '+item['sha256'])
            p.paragraph_format.first_line_indent=Twips(0)
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
            for r in p.runs:r.font.size=Pt(10)
        for name in ['checks.json','live-publication.json','recovery.json','transport.json']:
            source = REPO/'infra/evidence/main-integration-2026-12-02'/name
            p=self.paragraph('Приложенный '+name+' — SHA-256: '+hashlib.sha256(source.read_bytes()).hexdigest())
            p.paragraph_format.first_line_indent=Twips(0)
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
            for r in p.runs:r.font.size=Pt(10)
        chart=json.loads((ROOT/'benchmark_chart_evidence.json').read_text())
        for cell in chart['cells']:
            p=self.paragraph('Main v4 '+cell['cell']+' — SHA-256: '+cell['sha256'])
            p.paragraph_format.first_line_indent=Twips(0)
            p.alignment=WD_ALIGN_PARAGRAPH.LEFT
            for r in p.runs:r.font.size=Pt(10)

    def screenshots_index(self):
        rows=[['Рисунок','Сценарий','Маршрут / происхождение']]
        for f in self.figures:
            if f['name'] in ['architecture','local_classes','local_sequence','cloud_classes','benchmark_chart']:continue
            md=f['metadata'] if isinstance(f['metadata'],dict) else {}
            provenance = md.get('provenanceLabel', ((md.get('capturedAt') or '')[:10]+' / '+(md.get('releaseCommit') or '')[:7]).strip(' /'))
            rows.append([str(f['number']),f['caption'],md.get('route','Фактический интерфейс BlobBus') + ('; '+provenance if provenance else '')])
        self.table('Иллюстрации пользовательской инструкции',rows)

    def validation(self):
        rows=self.meta.get('validation_table',[
            ['Проверка','Фактический результат','Граница вывода'],
            ['Текущая сборка и регрессии','Ожидается сводка финального запуска','Черновик отчёта; не заявляется PASS'],
            ['Проверка кода и миграций','Изучены исходники приложений и схемы','Наличие реализации не равно полному сетевому испытанию'],
            ['Двухмашинная схема','USER_CONFIRMED','Подтверждение владельца, не новый инструментальный замер'],
            ['G6 / G7 полного R1','Не объявлены пройденными','Требуются завершённые соответствующие evidence'],
        ])
        self.table('Фактическая проверка и пределы подтверждения',rows)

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
                p=self.paragraph(line[11:-2]);p.alignment=WD_ALIGN_PARAGRAPH.CENTER
                p.paragraph_format.first_line_indent=Twips(0);continue
            if line.startswith('[[CODE '):self.code_reference(line[7:-2]);continue
            if line.startswith('[[FILE '):
                path=line[7:-2]
                self.code((REPO/path).read_text(),path);continue
            if line=='[[REFERENCES]]':
                for n,key in enumerate(self.references_used,1):self.paragraph(f'{n}. '+self.references[key])
                continue
            if line=='[[EVIDENCE_MAP]]':self.evidence_map();continue
            if line=='[[SCREENSHOT_INDEX]]':self.screenshots_index();continue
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

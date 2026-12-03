from pathlib import Path
from zipfile import ZipFile
from lxml import etree
from PIL import Image
import fitz,json,hashlib,re,argparse
ROOT=Path(__file__).resolve().parent
from build_report import REPO
parser=argparse.ArgumentParser()
parser.add_argument('--docx',type=Path,default=ROOT.parent/'BlobBus_Coursework_Report.docx')
parser.add_argument('--render-dir',type=Path,default=ROOT/'final_render')
args=parser.parse_args()
PDF=args.render_dir/'BlobBus_Coursework_Report.pdf'
DOC=args.docx
NS={'w':'http://schemas.openxmlformats.org/wordprocessingml/2006/main','a':'http://schemas.openxmlformats.org/drawingml/2006/main'}
with ZipFile(DOC) as z:
    tree=etree.fromstring(z.read('word/document.xml'))
    plain='\n'.join(tree.xpath('//w:t/text()',namespaces=NS))
    forbidden=[s for s in ['ЧЕРНОВИК:','Ожидается сводка финального запуска','{{','@fig(','Чернышев','Децентрализованная платформа','ТЕХНОЛОГИИ ПРОГРАММИРОВАНИЯ'] if s in plain]
    assert not forbidden,forbidden
    sect=tree.xpath('//w:sectPr',namespaces=NS)[-1]
    margins={etree.QName(k).localname:int(v) for k,v in sect.find('w:pgMar',NS).attrib.items()}
    size={etree.QName(k).localname:int(v) for k,v in sect.find('w:pgSz',NS).attrib.items()}
    crops=len(tree.xpath('//a:srcRect',namespaces=NS))
    figures=len(tree.xpath('//w:drawing',namespaces=NS))
    paragraph_texts=[''.join(p.xpath('.//w:t/text()',namespaces=NS)) for p in tree.xpath('//w:body/w:p',namespaces=NS)]
    figure_sequence=[int(re.match(r'^Рисунок (\d+) –',s).group(1)) for s in paragraph_texts if re.match(r'^Рисунок (\d+) –',s)]
    table_sequence=[int(re.match(r'^Таблица (\d+) –',s).group(1)) for s in paragraph_texts if re.match(r'^Таблица (\d+) –',s)]
    indexed_figures=json.loads((ROOT/'figure_index.json').read_text())
    assert len(indexed_figures)==42
    assert figure_sequence==list(range(1,len(indexed_figures)+1)),figure_sequence
    assert table_sequence==list(range(1,18)),table_sequence
    styles=etree.fromstring(z.read('word/styles.xml'))
    normal=styles.xpath('//w:style[@w:styleId="a0"]',namespaces=NS)[0]
    assert normal.find('w:rPr/w:rFonts',NS).get('{'+NS['w']+'}ascii')=='Times New Roman'
    assert normal.find('w:rPr/w:sz',NS).get('{'+NS['w']+'}val')=='24'
    assert normal.find('w:pPr/w:spacing',NS).get('{'+NS['w']+'}line')=='360'
    assert normal.find('w:pPr/w:ind',NS).get('{'+NS['w']+'}firstLine')=='709'
    links=tree.xpath('//w:hyperlink/@w:anchor',namespaces=NS)
    bookmarks=set(tree.xpath('//w:bookmarkStart/@w:name',namespaces=NS))
    assert set(links)<=bookmarks
    assert margins['top']==1134 and margins['bottom']==1134 and margins['left']==1701 and margins['right']==851
    assert size['w']==11909 and size['h']==16834
    assert figures==len(indexed_figures)
    embedded_images={hashlib.sha256(z.read(name)).hexdigest() for name in z.namelist() if name.startswith('word/media/')}
    source_image_checks=[]
    for item in indexed_figures:
        md=item['metadata']
        source=REPO/md['evidence_path'] if md.get('evidence_path') else ROOT/'figures'/f"{item['name']}.png"
        digest=hashlib.sha256(source.read_bytes()).hexdigest()
        assert digest in embedded_images,item['name']
        if md.get('sha256'):assert md['sha256']==digest,item['name']
        source_image_checks.append({'name':item['name'],'sha256':digest,'unchanged_original_embedded':True})
    for item in json.loads((ROOT/'code_sources.json').read_text()):
        assert hashlib.sha256((REPO/item['path']).read_bytes()).hexdigest()==item['sha256'],item['path']
    release=json.loads((ROOT/'release_metadata.json').read_text())
    core_metadata={etree.QName(child).localname:child.text for child in etree.fromstring(z.read('docProps/core.xml'))}
    assert not core_metadata.get('creator') and not core_metadata.get('lastModifiedBy')
    assert 'lastPrinted' not in core_metadata
    assert core_metadata['created'].startswith(release['as_of'])
    assert core_metadata['modified'].startswith(release['as_of'])
    assert release['runtime_commit']=='5b06fb32988fbd71d775a267f1e06cb251fd9619'
    assert release['status']=='FINAL_REVIEW'
    assert hashlib.sha256((REPO/release['evidence_path']).read_bytes()).hexdigest()==release['evidence_sha256']
    assert release['formal_r1_qualification']=='OPEN'
    expected=json.loads((ROOT/'heading_pages.json').read_text())
with fitz.open(PDF) as pdf:
    texts=[p.get_text() for p in pdf]
    alltext='\n'.join(texts)
    assert 'Итоговая сводка запусков добавляется' not in alltext
    assert all(not x in alltext for x in ['ЧЕРНОВИК:','{{RELEASE}}'])
    # Entire lines must lie inside the physical page; headings and tables
    # intentionally use different style indents within the specified margins.
    bounds=[]
    for n,p in enumerate(pdf,1):
        for block in p.get_text('dict')['blocks']:
            if block.get('type')!=0:continue
            for line in block['lines']:
                x0,y0,x1,y1=line['bbox']
                if x0 < -0.5 or y0 < -0.5 or x1 > p.rect.width+0.5 or y1 > p.rect.height+0.5:
                    bounds.append({'page':n,'bbox':[x0,y0,x1,y1],'text':''.join(s['text'] for s in line['spans'])})
    fonts=sorted({font[3] for p in pdf for font in p.get_fonts()})
    assert any('TimesNewRoman' in font for font in fonts),fonts
    assert any('CourierNew' in font for font in fonts),fonts
    assert not any('Liberation' in font for font in fonts),fonts
    entries=pdf.get_toc()
    actual={re.sub(r'\s+',' ',title).strip():page for level,title,page in entries}
    toc_error={key:{'cached':value,'actual':actual.get(key)} for key,value in expected.items() if actual.get(key)!=value}
    footer_errors=[]
    for n,p in enumerate(pdf,1):
        footer=p.get_text(clip=fitz.Rect(0,p.rect.height-35,p.rect.width,p.rect.height)).strip()
        if footer != ('' if n==1 else str(n)):
            footer_errors.append({'page':n,'footer':footer})
    pages=[{'page':n,'sha256':hashlib.sha256((args.render_dir/f'page-{n}.png').read_bytes()).hexdigest(),'text_chars':len(texts[n-1])} for n in range(1,len(pdf)+1)]
    result={'docx_sha256':hashlib.sha256(DOC.read_bytes()).hexdigest(),'pdf_sha256':hashlib.sha256(PDF.read_bytes()).hexdigest(),'pages':len(pdf),'figures':figures,'numbered_tables':len(table_sequence),'native_image_crops':crops,'headings':len(expected),'margins_twips':margins,'page_size_twips':size,'broken_internal_links':[],'forbidden_fragments':forbidden,'out_of_page_text':bounds,'toc_mismatch':toc_error,'footer_errors':footer_errors,'pdf_fonts':fonts,'source_images':source_image_checks,'page_images':pages}
    result['core_metadata']=core_metadata
    (ROOT/'document_checks.json').write_text(json.dumps(result,ensure_ascii=False,indent=2))
    print(json.dumps({k:v for k,v in result.items() if k not in ['page_images','source_images']},ensure_ascii=False,indent=2))
    assert not bounds,bounds
    assert not toc_error,toc_error
    assert not footer_errors,footer_errors

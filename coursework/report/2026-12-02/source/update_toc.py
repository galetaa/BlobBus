"""Update cached Word PAGEREF values from the rendered PDF's heading bookmarks."""
from pathlib import Path
import argparse
import json
import re
import fitz

ROOT=Path(__file__).resolve().parent
parser=argparse.ArgumentParser()
parser.add_argument('pdf',type=Path)
args=parser.parse_args()
headings=json.loads((ROOT/'headings.json').read_text())
def norm(s):return re.sub(r'\s+',' ',s).strip()
expected={norm(h['text']):h['text'] for h in headings}
with fitz.open(args.pdf) as pdf:
    entries=pdf.get_toc()
    found={expected[norm(title)]:page for level,title,page in entries if norm(title) in expected}
    missing=set(expected.values())-set(found)
    if missing:raise SystemExit('Missing PDF headings: '+repr(sorted(missing)))
    assert len(found)==len(headings)
    path=ROOT/'heading_pages.json'
    old=json.loads(path.read_text()) if path.exists() else {}
    path.write_text(json.dumps(found,ensure_ascii=False,indent=2))
    print(json.dumps({'pdf_pages':len(pdf),'headings':len(found),'changed':sum(old.get(k)!=v for k,v in found.items())},ensure_ascii=False))

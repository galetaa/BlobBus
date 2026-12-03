"""Render through the Documents helper with the report's genuine equation font.

LibreOffice imports native OMML into its formula engine. Its default equation
font is otherwise Liberation Serif, even when OMML run fonts name Times New
Roman. A temporary, document-specific profile sets the Math font explicitly.
The system profile and installed renderer are not modified.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path

ROOT=Path(__file__).resolve().parent
parser=argparse.ArgumentParser()
parser.add_argument('docx',type=Path)
parser.add_argument('--output-dir',type=Path,required=True)
parser.add_argument('--dpi',type=int,default=96)
parser.add_argument('--renderer',type=Path,default=Path(os.environ.get(
    'BLOBBUS_DOCX_RENDERER','/home/agent/.codex/skills/builtins/documents/render_docx.py')))
args=parser.parse_args()
spec=importlib.util.spec_from_file_location('documents_renderer',args.renderer)
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
original=module.convert_to_pdf

def configured(doc_path,user_profile,convert_tmp_dir,stem,verbose):
    user=Path(user_profile)/'user';user.mkdir(parents=True,exist_ok=True)
    (user/'registrymodifications.xcu').write_bytes((ROOT/'math-font-profile.xcu').read_bytes())
    return original(doc_path,user_profile,convert_tmp_dir,stem,verbose)

module.convert_to_pdf=configured
render_path,repair_dir=module.make_renderable_docx_copy(str(args.docx.resolve()),verbose=False)
try:
    pages=module.rasterize(render_path,str(args.output_dir.resolve()),args.dpi,False,True)
finally:
    if repair_dir:repair_dir.cleanup()
print(json.dumps({'pages':len(pages),'pdf':str(args.output_dir.resolve()/(args.docx.stem+'.pdf')),
                  'renderer':'Documents helper + temporary Math font profile',
                  'math_font':'Times New Roman','dpi':args.dpi}))

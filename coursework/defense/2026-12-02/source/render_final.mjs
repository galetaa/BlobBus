import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {PresentationFile,FileBlob} from '@oai/artifact-tool';
const root=path.resolve(import.meta.dirname,'..');
const pptx=process.env.BLOBBUS_SLIDE_OUTPUT || path.join(root,'output/BlobBus_Coursework_Presentation.pptx');
const pdf=pptx.replace(/\.pptx$/i,'.pdf');
const out=path.join(root,'build/final-render');
await fs.mkdir(out,{recursive:true});
const p=await PresentationFile.importPptx(await FileBlob.load(pptx));
for(let i=0;i<p.slides.items.length;i++) {
  const png=await p.export({slide:p.slides.items[i],format:'png',scale:1.25});
  await fs.writeFile(path.join(out,`slide-${i+1}.png`),new Uint8Array(await png.arrayBuffer()));
}
// Direct Artifact Tool PDF export was attempted first in this runtime. Its
// alpha-channel PNG path raises ReferenceError: Worker is not defined.
// Convert the exact saved PPTX with the bundled office renderer. Do not edit
// or flatten the editable PowerPoint in response to that export limitation.
const runtime=process.env.CODEX_PRIMARY_RUNTIME_ROOT;
if(!runtime) throw new Error('CODEX_PRIMARY_RUNTIME_ROOT is required.');
const office=process.env.BLOBBUS_SOFFICE || path.join(runtime,'dependencies/bin/override/soffice');
const profile=path.join(root,'build/lo-profile');
const converted=spawnSync(office,[`-env:UserInstallation=${pathToFileURL(profile).href}`,
  '--headless','--convert-to','pdf:impress_pdf_Export','--outdir',path.dirname(pdf),pptx],
  {encoding:'utf8',shell:false,timeout:60000});
await fs.writeFile(path.join(root,'build/pdf-conversion.log'),converted.stdout+'\n'+converted.stderr);
if(converted.status!==0) throw new Error(`PDF conversion failed: ${converted.stderr}`);
await fs.access(pdf);
const pdfRender=path.join(root,'build/pdf-render');
await fs.mkdir(pdfRender,{recursive:true});
const poppler=path.join(runtime,'dependencies/bin/override/pdftoppm');
const raster=spawnSync(poppler,['-png','-r','120',pdf,path.join(pdfRender,'slide')],
  {encoding:'utf8',shell:false,timeout:60000});
if(raster.status!==0) throw new Error(`PDF rendering failed: ${raster.stderr}`);
const manifest={pptx,pdf,slides:p.slides.items.length,render:out,pdfRender,
  pptxRenderEngine:'Artifact Tool: reimport of exact finalized PPTX',
  pdfRenderEngine:'Bundled LibreOffice Impress export, Poppler 120 dpi',
  primaryPdfExportIssue:'ReferenceError: Worker is not defined in PNG alpha decode (Artifact Tool Node runtime)',
  pptxSha256:createHash('sha256').update(await fs.readFile(pptx)).digest('hex'),
  pdfSha256:createHash('sha256').update(await fs.readFile(pdf)).digest('hex')};
await fs.writeFile(path.join(root,'build/render-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
console.log(JSON.stringify(manifest));

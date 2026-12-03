import fs from 'node:fs/promises';
import path from 'node:path';
import {FileBlob, PresentationFile} from '@oai/artifact-tool';
const root=path.resolve(import.meta.dirname,'..');
const p=await PresentationFile.importPptx(await FileBlob.load(path.join(import.meta.dirname,'reference.pptx')));
await fs.mkdir(path.join(root,'build','template-layouts'),{recursive:true});
const layouts=[];
for(let i=0;i<p.slides.items.length;i++) {
  const blob=await p.slides.items[i].export({format:'layout',detail:'full'});
  const text=await blob.text();
  await fs.writeFile(path.join(root,'build','template-layouts',`slide-${i+1}.json`),text);
  layouts.push(JSON.parse(text));
}
const choice=[];
for(const n of [2,4,5,6,9,10]) choice.push({slide:n,elements:layouts[n-1].elements.map(x=>({name:x.name,id:x.id,kind:x.kind,position:x.position,text:x.text,style:x.style}))});
await fs.writeFile(path.join(root,'build','template-elements.json'),JSON.stringify(choice,null,2));
await (await PresentationFile.exportPptx(p)).save(path.join(root,'build','template-roundtrip.pptx'));
console.log(JSON.stringify({slides:p.slides.items.length,selectedLayouts:choice.map(x=>({slide:x.slide,elements:x.elements.map(e=>({name:e.name,kind:e.kind,position:e.position}))}))},null,2));

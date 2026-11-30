import fs from 'node:fs/promises';
import path from 'node:path';
import {FileBlob, PresentationFile} from '@oai/artifact-tool';
import {copy, tables, notes} from './content.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const bundledReference=path.join(ROOT,'reference.pptx');
const REFERENCE = process.env.BLOBBUS_SLIDE_REFERENCE || await fs.access(bundledReference).then(()=>bundledReference).catch(()=>'/workspace/scratch/988189d51dc5/upload/prez.pptx');
const OUTPUT = process.env.BLOBBUS_SLIDE_CANDIDATE || path.join(ROOT,'build','blobbus-candidate.pptx');
const p = await PresentationFile.importPptx(await FileBlob.load(REFERENCE));
const layouts = await Promise.all(p.slides.items.map(async slide=>JSON.parse(await(await slide.export({format:'layout',detail:'full'})).text())));
const element = (n,name) => {
  const e=layouts[n-1].elements.find(e=>e.name===name);
  if (!e) throw new Error(`Missing reference element ${n}:${name}`);
  return {facade:p.resolve(e.id), source:e};
};
const replace = (n,name,text) => {
  const {facade,source}=element(n,name);
  facade.text.replace(source.text,text);
};
const remove = (n,name) => element(n,name).facade.delete();

// The whole imported slide/master/layout structure is retained. Only content
// objects are edited; font sizes, fills, box positions and margins come from
// the user's reference.
for (const [slide,map] of Object.entries(copy)) {
  for (const [name,text] of Object.entries(map)) replace(Number(slide),name,text);
}
for (const [slide,values] of Object.entries(tables)) {
  const n=Number(slide), e=layouts[n-1].elements.find(e=>e.kind==='table');
  const t=p.resolve(e.id);
  for (let r=0;r<values.length;r++) for(let c=0;c<values[r].length;c++) {
    const old=e.cells.find(x=>x.row===r+1&&x.column===c+1);
    t.getCell(r,c).text.replace(old.text,values[r][c]);
  }
}
for (const [n,txt] of Object.entries(notes)) p.slides.items[Number(n)-1].speakerNotes.text=txt;

// Replace unrelated formula objects with the actual two-machine topology.
// Text styles are copied from a body style already present in the template.
remove(5,'TextBox 8'); remove(5,'TextBox 21');
const greyBody={typeface:'Montserrat Light',fontSize:'18pt',color:'#595959',bold:false,
  alignment:'left',verticalAlignment:'middle',wrap:'square',autoFit:'none',insets:0};
p.slides.items[4].shapes.add({name:'Two-machine topology',geometry:'textbox',position:{left:120,top:165.8,width:1084.8,height:58.16},fill:'none',line:{fill:'none',width:0},text:{text:'Клиент на машине Б → сервер и обе БД на машине А',style:{...greyBody,alignment:'center'}}});

// Existing architecture boxes and connectors remain editable. The unrelated
// raster pipeline is replaced by an editable pipeline in the same lower band.
remove(6,'Picture 33'); remove(6,'Рисунок 37');
const s6=p.slides.items[5];
s6.shapes.add({name:'Machine B label',geometry:'textbox',position:{left:128.64,top:203.37,width:168,height:35},fill:'none',line:{fill:'none',width:0},text:{text:'Машина Б',style:{...greyBody,fontSize:'14.4pt',alignment:'center'}}});
const labels=['Подписанное\nсобытие','Пакет BB-1\nв Ethereum','Проверка\nReader','Применение\nConsumer'];
const xs=[120,399.36,678.72,958.08];
const nodes=[];
for(let i=0;i<labels.length;i++) {
  nodes.push(s6.shapes.add({name:`Delivery state ${i+1}`,geometry:'rect',position:{left:xs[i],top:508.8,width:245.76,height:94.08},fill:i===0?'#FFD700':'#FFF8D9',line:{fill:'none',width:0},text:{text:labels[i],style:{typeface:'Montserrat',fontSize:'18pt',color:'#171717',bold:false,alignment:'center',verticalAlignment:'middle',wrap:'square',autoFit:'none',insets:0}}}));
}
for(let i=0;i<3;i++) s6.shapes.add({name:`Delivery transition ${i+1}`,geometry:'connector',kind:'straight',position:{left:xs[i]+249.6,top:555.84,width:25.92,height:0},line:{fill:'#171717',width:2.13},tail:{type:'triangle',width:'med',length:'med'}});

// Literal historical benchmark values: median conditional accepted-to-RPC p95,
// seconds. The embedded source workbook must be replaced with this data.
const chart=p.resolve(layouts[8].elements.find(e=>e.kind==='chart').id);
const evidence=JSON.parse(await fs.readFile(path.join(ROOT,'benchmark_chart_evidence.json'),'utf8'));
if(evidence.costClaimPermitted!==false || evidence.cells.length!==3 || evidence.cells.some(c=>c.version!=='bb1-core-sender-v1'||c.seedCount!==20)) throw new Error('The authored claims require the specified historical W1-01 evidence.');
const categories=evidence.cells.map(cell=>cell.fee);
const series=[
  {name:'B5 EDF/DRR',values:evidence.cells.map(cell=>cell.medianP95Seconds.B5)},
  {name:'B7 BlobBus',values:evidence.cells.map(cell=>cell.medianP95Seconds.B7)},
];
chart.categories=categories;
// Replace the unrelated HTR series rather than keep their old Sheet1 formulas.
// The chart geometry, axes, legend and bar grouping remain from the reference.
chart.series.deleteAt(1); chart.series.deleteAt(0);
for(let i=0;i<2;i++) {
  const next=chart.series.add(series[i].name);
  next.apply({...series[i],categories,valuesFormatCode:'0.0',fill:i===0?'#B7B7B7':'#FFD700',line:{style:'solid',fill:'none',width:0},dataLabels:{numberFormatCode:'0.0',numberFormatSourceLinked:false,showValue:true,showPercent:false,position:'outEnd',textStyle:{typeface:'Montserrat',fontSize:'12.5pt',bold:true,color:'#666666'}}});
}
chart.yAxis={min:0,max:70,majorUnit:10,numberFormatCode:'0'};
chart.dataLabels={numberFormatCode:'0.0',numberFormatSourceLinked:false,showValue:true,showPercent:false};

// Only real screenshot files may populate these frames. Crop/placement is native
// PPTX geometry; screenshot pixels themselves are never redrawn or synthesized.
let screenshots={};
try { screenshots=JSON.parse(await fs.readFile(path.join(ROOT,'build','screenshots.json'),'utf8')); } catch(e) { if(e.code!=='ENOENT') throw e; }
const assignments=[
  [2,'Picture 10','prepared'],[2,'Picture 13','accepted'],
  [4,'Picture 24','draft'],[4,'Picture 25','confirmation'],[4,'Picture 26','stages'],
];
remove(4,'Picture 8'); remove(4,'Picture 10'); remove(4,'Picture 12');
let imageCount=0;
for(const [n,name,key] of assignments) {
  const {facade,source}=element(n,name), item=screenshots[key];
  if(!item) { facade.delete(); continue; }
  const rawFile=typeof item==='string'?item:item.path;
  const file=path.isAbsolute(rawFile)?rawFile:path.resolve(ROOT,rawFile);
  facade.replace({blob:new Uint8Array(await fs.readFile(file)),contentType:'image/png',alt:`BlobBus: ${key}`});
  facade.fit=typeof item==='string'?'contain':(item.fit||'contain');
  facade.frame=source.position;
  facade.crop=typeof item==='string'?{left:0,top:0,right:0,bottom:0}:(item.crop||{left:0,top:0,right:0,bottom:0});
  imageCount++;
}

let verified=false;
try {
  const v=JSON.parse(await fs.readFile(path.join(ROOT,'build','verification.json'),'utf8'));
  for (const [name,txt] of Object.entries(v.copy||{})) {
    const {facade}=element(8,name);
    facade.text.replace(copy[8][name],String(txt));
  }
  if (v.notes) p.slides.items[7].speakerNotes.text=v.notes;
  verified=v.complete===true;
} catch(e) { if(e.code!=='ENOENT') throw e; }
if(process.env.BLOBBUS_SLIDE_FINAL==='1' && (imageCount!==5||!verified)) throw new Error('Final build requires five real screenshots and verified final code results.');

await fs.mkdir(path.dirname(OUTPUT),{recursive:true});
await (await PresentationFile.exportPptx(p)).save(OUTPUT);
await fs.mkdir(path.join(ROOT,'build','candidate-layouts'),{recursive:true});
for(let i=0;i<p.slides.items.length;i++) {
  const out=await p.slides.items[i].export({format:'layout',detail:'full'});
  await fs.writeFile(path.join(ROOT,'build','candidate-layouts',`slide-${i+1}.json`),await out.text());
}
console.log(JSON.stringify({candidate:OUTPUT,slides:p.slides.items.length,images:imageCount,verified}));

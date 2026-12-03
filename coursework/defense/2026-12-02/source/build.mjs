import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {FileBlob, PresentationFile} from '@oai/artifact-tool';
import {copy,tables,notes} from './content.mjs';

const SOURCE=import.meta.dirname;
const ROOT=path.resolve(SOURCE,'..');
const BUILD=process.env.BLOBBUS_SLIDE_BUILD || path.join(ROOT,'build');
const SKILL=process.env.PRESENTATIONS_SKILL_DIR || '/home/agent/.codex/skills/builtins/presentations';
const REFERENCE=process.env.BLOBBUS_SLIDE_REFERENCE || path.join(SOURCE,'reference.pptx');
const candidate=process.env.BLOBBUS_SLIDE_CANDIDATE || path.join(BUILD,'blobbus-main-candidate.pptx');
const isFinal=process.env.BLOBBUS_SLIDE_FINAL==='1';
const {makeSpeakerNotesParagraphs}=await import(pathToFileURL(path.join(SKILL,'container_tools/artifact_tool_utils.mjs')).href);
const p=await PresentationFile.importPptx(await FileBlob.load(REFERENCE));
if(p.slides.items.length!==11) throw new Error('The approved original template must have eleven slides.');
const layouts=await Promise.all(p.slides.items.map(async s=>JSON.parse(await(await s.export({format:'layout',detail:'full'})).text())));
const get=(n,name)=>{
  const source=layouts[n-1].elements.find(e=>e.name===name);
  if(!source) throw new Error(`Missing template object ${n}:${name}`);
  return {source,shape:p.resolve(source.id)};
};
const replace=(n,name,text)=>{
  const {source,shape}=get(n,name);
  shape.text.replace(source.text,text);
};
const remove=(n,name)=>get(n,name).shape.delete();
const lineNone={style:'solid',fill:'none',width:0};
const baseText={typeface:'Montserrat',fontSize:'18pt',color:'#171717',bold:false,
  alignment:'left',verticalAlignment:'middle',wrap:'square',autoFit:'none',insets:0};
const textBox=(slide,name,text,position,style={})=>slide.shapes.add({name,geometry:'textbox',position,
  fill:'none',line:lineNone,text:{text,style:{...baseText,...style}}});

// Edit original objects in place: the template owns title/body font sizes,
// positions, table dimensions, colour blocks, backgrounds and page numbers.
for(const [n,map] of Object.entries(copy)) for(const [name,text] of Object.entries(map)) replace(Number(n),name,text);
for(const [n,values] of Object.entries(tables)) {
  const source=layouts[Number(n)-1].elements.find(e=>e.kind==='table');
  const table=p.resolve(source.id);
  for(let r=0;r<values.length;r++) for(let c=0;c<values[r].length;c++) {
    const old=source.cells.find(x=>x.row===r+1 && x.column===c+1);
    table.getCell(r,c).text.replace(old.text,values[r][c]);
  }
}
for(const [n,note] of Object.entries(notes)) p.slides.items[Number(n)-1].speakerNotes.text=makeSpeakerNotesParagraphs(note);

// Formula illustrations in the source are unrelated to BlobBus. Replace them
// with the authorised two-machine deployment explanation in the same band.
remove(5,'TextBox 8'); remove(5,'TextBox 21');
textBox(p.slides.items[4],'Two-machine topology',
  'Машина Б: браузер. Машина А: сервер, SQLite и PostgreSQL.',
  {left:120,top:165.8,width:1084.8,height:58.16},
  {typeface:'Montserrat Light',fontSize:'18pt',color:'#595959',alignment:'center'});

// Preserve the original editable architecture above. Replace its unrelated
// source raster pipeline with a native, editable UML class fragment.
remove(6,'Picture 33'); remove(6,'Рисунок 37');
const s6=p.slides.items[5];
textBox(s6,'Publication via BFF label','через BFF',
  {left:153,top:359,width:178,height:34},
  {typeface:'Montserrat Light',fontSize:'17.5pt',color:'#595959',alignment:'right'});
textBox(s6,'Client machine label','Машина Б',{left:128.64,top:203.37,width:168,height:35},
  {typeface:'Montserrat Light',fontSize:'17.5pt',color:'#595959',alignment:'center'});
textBox(s6,'UML caption','UML публикации: ссылки на неизменяемое событие',
  {left:120,top:461,width:1084.8,height:32},
  {typeface:'Montserrat Light',fontSize:'17.5pt',color:'#595959'});
const classData=[
  {name:'JobDraft',fields:'UUID draftId\nint revision',left:120},
  {name:'OutboxEntry',fields:'bytes32 eventId\nuint64 sequence',left:512},
  {name:'BusinessJob',fields:'UUID businessId\nbytes32 lastEventId',left:904},
];
const classShapes=[];
for(const item of classData) {
  const box=s6.shapes.add({name:`UML ${item.name}`,geometry:'rect',
    position:{left:item.left,top:510,width:300,height:112},
    fill:'#FFF8D9',line:{style:'solid',fill:'#171717',width:1.07}});
  classShapes.push(box);
  textBox(s6,`UML ${item.name} name`,item.name,{left:item.left+10,top:513,width:280,height:32},
    {fontSize:'18pt',bold:true,alignment:'center'});
  s6.shapes.add({name:`UML ${item.name} divider`,geometry:'connector',kind:'straight',
    position:{left:item.left,top:549,width:300,height:0},line:{style:'solid',fill:'#171717',width:1.07}});
  textBox(s6,`UML ${item.name} fields`,item.fields,{left:item.left+14,top:553,width:272,height:63},
    {fontSize:'18pt',verticalAlignment:'top'});
}
s6.shapes.connect(classShapes[0],classShapes[1],{name:'Draft publishedEventId',kind:'straight',fromSide:'right',toSide:'left',line:{style:'solid',fill:'#171717',width:1.5},tail:{type:'arrow',width:'sm',length:'sm'}});
s6.shapes.connect(classShapes[2],classShapes[1],{name:'Business lastEventId',kind:'straight',fromSide:'left',toSide:'right',line:{style:'solid',fill:'#171717',width:1.5},tail:{type:'arrow',width:'sm',length:'sm'}});
textBox(s6,'Draft event multiplicity','0..1',{left:459,top:534,width:50,height:28},{fontSize:'17.5pt',alignment:'right'});
textBox(s6,'Business event multiplicity','1',{left:814,top:534,width:36,height:28},{fontSize:'17.5pt'});

// Original chart remains a native chart. Replace both unrelated HTR series
// and their source workbook using literal, provenance-checked supplied rows.
const supplied=JSON.parse(await fs.readFile(path.join(SOURCE,'evidence/supplied-checks-2026-12-02.json'),'utf8'));
const rows=supplied.measuredDiscoveryRows;
if(rows.before!==4652 || rows.after!==376 || rows.limit!==4096) throw new Error('Discovery chart values differ from the inspected source evidence.');
if(supplied.suites['test:unit'].nodePassed!==232 || supplied.suites['test:integration'].nodePassed!==50 || supplied.suites['test:contracts'].foundryPassed!==6) throw new Error('Supplied test count source drifted.');
const chart=p.resolve(layouts[8].elements.find(e=>e.kind==='chart').id);
chart.categories=['Новый контекст'];
chart.series.deleteAt(1); chart.series.deleteAt(0);
for(const [name,value,fill] of [['До исправления',rows.before,'#B7B7B7'],['После исправления',rows.after,'#FFD700']]) {
  const series=chart.series.add(name);
  series.apply({name,categories:['Новый контекст'],values:[value],valuesFormatCode:'0',fill,
    line:lineNone,dataLabels:{numberFormatCode:'0',numberFormatSourceLinked:false,showValue:true,showPercent:false,
      position:'outEnd',textStyle:{typeface:'Montserrat',fontSize:'12.5pt',bold:true,color:'#666666'}}});
}
chart.yAxis={min:0,max:5000,majorUnit:1000,numberFormatCode:'0'};
chart.dataLabels={numberFormatCode:'0',numberFormatSourceLinked:false,showValue:true,showPercent:false,
  textStyle:{typeface:'Montserrat',fontSize:'12.5pt',bold:true,color:'#666666'}};

// Frames retain the reference geometry. Each replacement must point at a real
// screenshot with declared source hash, state, capture commit and crop.
let screenshots;
try { screenshots=JSON.parse(await fs.readFile(path.join(SOURCE,'evidence/screenshots.json'),'utf8')); }
catch(e) { if(e.code!=='ENOENT') throw e; screenshots={complete:false,images:{}}; }
const assignments=[[2,'Picture 10','prepared'],[2,'Picture 13','accepted'],
  [4,'Picture 24','draft'],[4,'Picture 25','confirmation'],[4,'Picture 26','stages']];
remove(4,'Picture 8'); remove(4,'Picture 10'); remove(4,'Picture 12');
let imageCount=0;
for(const [n,name,key] of assignments) {
  const {shape,source}=get(n,name),meta=screenshots.images?.[key];
  if(!meta) { shape.delete(); continue; }
  const file=path.isAbsolute(meta.path)?meta.path:path.resolve(SOURCE,meta.path);
  const data=await fs.readFile(file);
  const digest=createHash('sha256').update(data).digest('hex');
  if(meta.sha256 && digest!==meta.sha256) throw new Error(`Screenshot hash mismatch: ${key}`);
  shape.replace({blob:new Uint8Array(data),contentType:'image/png',alt:meta.alt||`BlobBus: ${key}`});
  shape.fit=meta.fit||'contain';
  shape.frame=source.position;
  shape.crop=meta.crop||{left:0,top:0,right:0,bottom:0};
  imageCount++;
}

let verified;
try { verified=JSON.parse(await fs.readFile(path.join(SOURCE,'evidence/final-verification.json'),'utf8')); }
catch(e) { if(e.code!=='ENOENT') throw e; verified={complete:false}; }
if(verified.notes) {
  const s8={cues:[...notes[8].cues,...verified.notes],sources:notes[8].sources};
  p.slides.items[7].speakerNotes.text=makeSpeakerNotesParagraphs(s8);
}
if(isFinal && (imageCount!==5 || screenshots.complete!==true || verified.complete!==true)) throw new Error('Final build needs five actual screenshots, complete provenance and final verification evidence.');

await fs.mkdir(BUILD,{recursive:true});
await (await PresentationFile.exportPptx(p)).save(candidate);
await fs.mkdir(path.join(BUILD,'candidate-layouts'),{recursive:true});
await fs.mkdir(path.join(BUILD,'candidate-render'),{recursive:true});
for(let i=0;i<p.slides.items.length;i++) {
  const slide=p.slides.items[i];
  await fs.writeFile(path.join(BUILD,'candidate-layouts',`slide-${i+1}.json`),await(await slide.export({format:'layout',detail:'full'})).text());
  const png=await p.export({slide,format:'png',scale:1.25});
  await fs.writeFile(path.join(BUILD,'candidate-render',`slide-${i+1}.png`),new Uint8Array(await png.arrayBuffer()));
}
const manifest={candidate,slideCount:p.slides.items.length,imageCount,isFinal,
  inputMainCommit:'5b06fb32988fbd71d775a267f1e06cb251fd9619',
  finalCodeCommit:verified.finalCodeCommit||null,templateSha256:createHash('sha256').update(await fs.readFile(REFERENCE)).digest('hex'),
  nativeChart:{slide:9,metric:'PostgreSQL tuples examined per producer discovery query',source:'evidence/supplied-checks-2026-12-02.json',values:rows},
  format:'Imported original template; text/table/chart/image content edited in place; native UML added in replaced raster pipeline band.'};
await fs.writeFile(path.join(BUILD,'build-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
console.log(JSON.stringify(manifest));

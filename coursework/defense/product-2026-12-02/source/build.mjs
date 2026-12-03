import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {FileBlob, PresentationFile} from '@oai/artifact-tool';

const SOURCE=import.meta.dirname;
const ROOT=path.resolve(SOURCE,'..');
const BUILD=process.env.BLOBBUS_SLIDE_BUILD || path.join(ROOT,'build');
const REFERENCE=path.join(SOURCE,'reference.pptx');
const SKILL='/home/agent/.codex/skills/builtins/presentations';
const {makeSpeakerNotesParagraphs}=await import(pathToFileURL(path.join(SKILL,'container_tools/artifact_tool_utils.mjs')).href);
const p=await PresentationFile.importPptx(await FileBlob.load(REFERENCE));
if(p.slides.items.length!==11) throw new Error('Expected the original eleven-slide template.');
const layouts=await Promise.all(p.slides.items.map(async s=>JSON.parse(await(await s.export({format:'layout',detail:'full'})).text())));
const titles=[
 'BlobBus\nПроверяемая\nпередача событий',
 'Когда важно доверять данным',
 'Событие сохраняет автора и содержание',
 'Путь задания',
 'Как устроен BlobBus',
 'Пакетная отправка с учётом сроков',
 'Сохранение истории при сбоях',
 'Работа в одной панели',
 'Демонстрация: от черновика к получению',
 'Где применять систему',
 'Ценность для интеграции',
];
const timings=[20,45,45,45,60,50,45,35,140,35,20];
const lineNone={style:'solid',fill:'none',width:0};
const DARK='#171717', MUTED='#595959', YELLOW='#FFD700', PALE='#FFF8D9';
const baseText={typeface:'Montserrat',fontSize:'20pt',color:DARK,bold:false,
 alignment:'left',verticalAlignment:'top',wrap:'square',autoFit:'none',insets:0};
const box=(n,name,text,x,y,w,h,style={})=>p.slides.items[n-1].shapes.add({
 name,geometry:'textbox',position:{left:x,top:y,width:w,height:h},fill:'none',line:lineNone,
 text:{text,style:{...baseText,...style}},
});
const rect=(n,name,x,y,w,h,fill=PALE)=>p.slides.items[n-1].shapes.add({
 name,geometry:'rect',position:{left:x,top:y,width:w,height:h},fill,line:lineNone,
});
const block=(n,name,text,x,y,w,h,fill=PALE,style={})=>p.slides.items[n-1].shapes.add({
 name,geometry:'rect',position:{left:x,top:y,width:w,height:h},fill,line:lineNone,
 text:{text,style:{...baseText,alignment:'center',verticalAlignment:'middle',insets:12,...style}},
});
const arrow=(n,from,to,fromSide='right',toSide='left',kind='straight')=>p.slides.items[n-1].shapes.connect(from,to,{
 kind,fromSide,toSide,line:{style:'solid',fill:DARK,width:1.75},tail:{type:'arrow',width:'sm',length:'sm'},
});
const note=(n,text,y=592)=>box(n,'Supporting statement',text,120,y,1084.8,50,{fontSize:'19pt',color:MUTED});
const panelHeading=(n,name,text,x,y,w)=>box(n,`Panel heading ${name}`,text,x,y,w,42,{fontSize:'23pt',bold:true});
const furniture=new Set(['Rectangle 1','Picture 2','TextBox 3','Connector 4','Picture 5','TextBox 6']);
for(let n=2;n<=11;n++) {
 for(const e of layouts[n-1].elements) if(e.scope==='slide' && e.editable && !furniture.has(e.name)) p.delete(e.id);
 const title=layouts[n-1].elements.find(e=>e.name==='TextBox 3');
 p.resolve(title.id).text.replace(title.text,titles[n-1]);
}
const get=(n,name)=>{const e=layouts[n-1].elements.find(x=>x.name===name);if(!e)throw new Error(name);return{e,shape:p.resolve(e.id)};};
get(1,'TextBox 2').shape.text.replace(get(1,'TextBox 2').e.text,titles[0]);
get(1,'TextBox 3').shape.text.replace(get(1,'TextBox 3').e.text,'Контроль пути события между системами');
get(1,'TextBox 4').shape.delete();

// 2. A concrete integration problem, written for a product audience.
box(2,'Opening question','Задание отправили.\nЧто произошло дальше?',120,185,550,132,{fontSize:'30pt',bold:true});
box(2,'Context','Участникам нужен понятный способ\nпроверить автора, содержимое\nи результат передачи.',120,352,550,140,{fontSize:'21pt',color:MUTED});
const questions=[['01','Кто создал сообщение?'],['02','Менялись ли данные?'],['03','Применил ли их получатель?']];
questions.forEach(([num,text],i)=>{rect(2,`Question accent ${i}`,748,194+i*115,8,66,YELLOW);box(2,`Question number ${i}`,num,776,196+i*115,62,55,{fontSize:'27pt',bold:true});box(2,`Question ${i}`,text,851,202+i*115,346,75,{fontSize:'21pt'});});
block(2,'Purpose','BlobBus даёт проверяемую историю обмена событиями',120,553,1084.8,70,YELLOW,{fontSize:'22pt'});

// 3. Native event model. These are semantic labels, not invented event bytes.
rect(3,'Event panel',120,178,500,398,PALE);
panelHeading(3,'Event','Подписанное событие',145,201,450);
const fields=[['Автор','цифровая подпись'],['Содержание','данные и их хеш'],['ID события','eventId'],['Позиция в потоке','номер и связь с предыдущим']];
fields.forEach(([label,value],i)=>{box(3,`Event label ${i}`,label,145,272+i*67,220,32,{fontSize:'18pt',bold:true});box(3,`Event value ${i}`,value,365,272+i*67,224,54,{fontSize:'17.5pt'});});
panelHeading(3,'Verify','Независимая проверка',676,199,525);
box(3,'Verification explanation','Подпись связывает автора\nс содержанием события.\n\neventId помогает распознать повтор.\n\nПоследовательность показывает\nпропуск или конфликт.',676,270,515,292,{fontSize:'21pt'});
note(3,'Проверяются также права автора и финальность включения');

// 4. Product stages mirror the actual four-stage JobDraft UI.
box(4,'Subtitle','Текущий этап и причина ожидания видны в карточке задания',120,156,1084.8,58,{fontSize:'21pt',color:MUTED});
const journey=[['Подготовка','Сохранить\nчерновик'],['Публикация','Отправить\nсобытие'],['Проверка','Проверить данные\nи финальность'],['Получение','Применить\nрезультат']];
const journeyNodes=[];
journey.forEach(([title,desc],i)=>{
 const x=120+i*282;
 box(4,`Stage number ${i}`,String(i+1),x,262,220,65,{fontSize:'40pt',bold:true});
 const s=block(4,`Stage ${i}`,title,x,343,236,70,i===3?YELLOW:PALE,{fontSize:'21pt',bold:true});journeyNodes.push(s);
 box(4,`Stage explanation ${i}`,desc,x,438,238,88,{fontSize:'20pt',color:MUTED});
});
for(let i=0;i<3;i++)arrow(4,journeyNodes[i],journeyNodes[i+1]);
block(4,'Immutable publication','После публикации сохранённые данные события неизменны',120,572,1084.8,62,YELLOW,{fontSize:'20pt'});

// 5. Separate services and persistence responsibilities without device topology.
block(5,'UI and API','Веб-панель и серверный API: управление и наблюдение',120,174,1084.8,66,PALE,{fontSize:'22pt'});
const services=[['Producer','Готовит\nсобытие'],['Publisher','Собирает\nи отправляет'],['Ethereum','blob / calldata'],['Reader','Независимо\nпроверяет'],['Consumer','Применяет\nсобытие']];
const serviceNodes=[];
services.forEach(([title,desc],i)=>{
 const x=120+i*226;
 const s=block(5,`Service ${title}`,title,x,326,180,66,i===2?YELLOW:PALE,{fontSize:'20pt',bold:true});serviceNodes.push(s);
 box(5,`Service duty ${title}`,desc,x,416,180,80,{fontSize:'18pt',alignment:'center'});
});
for(let i=0;i<4;i++)arrow(5,serviceNodes[i],serviceNodes[i+1]);
panelHeading(5,'Local data','SQLite',120,538,410);
box(5,'SQLite responsibilities','Черновики, исходящие события,\nлокальный результат и inbox',120,583,485,62,{fontSize:'18pt',color:MUTED});
panelHeading(5,'Server data','PostgreSQL',677,538,510);
box(5,'PostgreSQL responsibilities','Очереди, результаты проверок,\nдоступ и общие данные',677,583,510,62,{fontSize:'18pt',color:MUTED});

// 6. Explain the implemented constraints, without making an unmeasured cost claim.
box(6,'Subtitle','Планировщик выбирает состав пакета и момент отправки',120,155,1084.8,54,{fontSize:'21pt',color:MUTED});
const inputs=['Порядок в потоке','Срок и приоритет','Доля отправителя'].map((text,i)=>block(6,`Scheduling input ${i}`,text,120,244+i*106,291,76,PALE,{fontSize:'20pt'}));
const scheduler=block(6,'Scheduler','Планировщик',507,319,300,142,YELLOW,{fontSize:'25pt',bold:true});
inputs.forEach(s=>arrow(6,s,scheduler,'right','left','elbow'));
const batch=block(6,'Packet','Пакет событий',916,286,288,89,PALE,{fontSize:'22pt'});
arrow(6,scheduler,batch,'right','left','elbow');
const transport=block(6,'Transport','blob или calldata',916,411,288,80,PALE,{fontSize:'21pt'});
arrow(6,batch,transport,'bottom','top');
note(6,'Решение учитывает текущую цену и заданный бюджет',585);

// 7. A second delivery of one event has one committed business effect.
box(7,'Subtitle','Получатель распознаёт повтор по идентификатору события',120,155,1084.8,58,{fontSize:'21pt',color:MUTED});
const first=block(7,'Delivery first','Событие A\nПервая доставка',120,254,286,98,PALE,{fontSize:'21pt'});
const retry=block(7,'Delivery retry','То же событие A\nПовтор доставки',120,416,286,98,PALE,{fontSize:'21pt'});
const inbox=block(7,'Inbox','Inbox\nПроверка повтора',531,333,270,110,PALE,{fontSize:'22pt'});
arrow(7,first,inbox,'right','left','elbow');arrow(7,retry,inbox,'right','left','elbow');
const result=block(7,'One result','Один\nрезультат',950,333,254,110,YELLOW,{fontSize:'27pt',bold:true});
arrow(7,inbox,result);
box(7,'Persistence statement','Результат и запись о применении фиксируются одной транзакцией',120,568,1084.8,72,{fontSize:'21pt',color:MUTED});

// 8. Actual application screenshot, with unchanged pixels and a native crop.
box(8,'Subtitle','Задания, проверка событий и правила отправки доступны из одного интерфейса',120,146,1084.8,70,{fontSize:'20pt',color:MUTED});
const assetInfo=JSON.parse(await fs.readFile(path.join(SOURCE,'assets/manifest.json'),'utf8'));
async function addImage(n,key,position,crop={left:0,top:0,right:0,bottom:0}) {
 const entry=assetInfo.images.find(x=>x.key===key);if(!entry)throw new Error(key);
 const data=await fs.readFile(path.join(SOURCE,entry.path));
 if(createHash('sha256').update(data).digest('hex')!==entry.sha256)throw new Error(`Image changed: ${key}`);
 const im=p.slides.items[n-1].images.add({name:entry.key,blob:new Uint8Array(data),contentType:'image/png',alt:entry.alt,fit:'contain',position});
 im.crop=crop;im.frame=position;
 return im;
}
await addImage(8,'jobs-list',{left:120,top:219,width:1084.8,height:424},{left:0,top:0,right:0,bottom:0.285});

// 9. This slide is the handoff to the live application, not a simulated result.
const demoSteps=[['01','Создать задание'],['02','Опубликовать событие'],['03','Открыть проверку'],['04','Увидеть применение']];
demoSteps.forEach(([num,text],i)=>{box(9,`Demo step number ${i}`,num,120,218+i*95,70,62,{fontSize:'31pt',bold:true});box(9,`Demo step ${i}`,text,210,226+i*95,450,62,{fontSize:'23pt'});});
await addImage(9,'draft-form',{left:741,top:190,width:463,height:444},{left:0.19,top:0.17,right:0.25,bottom:0.30});

// 10. Scope and usefulness, without invented customers or market claims.
const uses=[
 ['01','Передача заданий','Проследить путь\nот отправителя до получателя'],
 ['02','Обмен статусами','Сверять историю\nмежду организациями'],
 ['03','Аудит изменений','Восстановить порядок\nи установить автора'],
];
uses.forEach(([num,title,desc],i)=>{
 const y=200+i*136;
 rect(10,`Use accent ${i}`,120,y,8,90,YELLOW);
 box(10,`Use number ${i}`,num,153,y+10,68,65,{fontSize:'32pt',bold:true});
 panelHeading(10,`Use ${i}`,title,248,y+18,390);
 box(10,`Use description ${i}`,desc,704,y+12,500,83,{fontSize:'21pt',color:MUTED});
});

// 11. Product value, not development history or qualification bookkeeping.
box(11,'Product name','BlobBus',120,191,1084.8,105,{fontSize:'48pt',bold:true});
box(11,'Closing message','Событие можно проследить\nдо применения у получателя',120,329,1084.8,124,{fontSize:'31pt'});
rect(11,'Closing accent',120,502,1084.8,7,YELLOW);
box(11,'Closing value','Разработчик получает проверяемую историю обмена.\nОператор видит состояние и причину ожидания.',120,545,1084.8,91,{fontSize:'21pt',color:MUTED});

let speech;
try {speech=JSON.parse(await fs.readFile(path.join(SOURCE,'speech.json'),'utf8'));}
catch(e){if(e.code!=='ENOENT')throw e;}
if(process.env.BLOBBUS_SLIDE_FINAL==='1'&&!speech)throw new Error('Full synchronized speech is required for final export.');
for(let n=1;n<=11;n++) {
 const s=speech?.slides.find(x=>x.number===n);
 if(s && s.durationSeconds!==timings[n-1])throw new Error(`Timing mismatch on slide ${n}`);
 const cues=s?[`Время: ${s.durationSeconds} с.`,...s.cues,...s.speech]:[`Время: ${timings[n-1]} с.`,titles[n-1]];
 const sources=s?.sources||['Описание BlobBus: подписанные события, планирование, независимая проверка и применение получателем.'];
 p.slides.items[n-1].speakerNotes.text=makeSpeakerNotesParagraphs({cues,sources});
}

await fs.mkdir(BUILD,{recursive:true});
const candidate=path.join(BUILD,'product-candidate.pptx');
await(await PresentationFile.exportPptx(p)).save(candidate);
const renderDir=path.join(BUILD,'candidate-render');await fs.mkdir(renderDir,{recursive:true});
const layoutDir=path.join(BUILD,'candidate-layouts');await fs.mkdir(layoutDir,{recursive:true});
for(let i=0;i<p.slides.items.length;i++) {
 const slide=p.slides.items[i];
 await fs.writeFile(path.join(layoutDir,`slide-${i+1}.json`),await(await slide.export({format:'layout',detail:'full'})).text());
 const png=await p.export({slide,format:'png',scale:1.25});
 await fs.writeFile(path.join(renderDir,`slide-${i+1}.png`),new Uint8Array(await png.arrayBuffer()));
}
const manifest={schema:'blobbus.product.presentation.v1',candidate,slideCount:11,durationSeconds:timings.reduce((a,b)=>a+b,0),
 titles,timings,templateSha256:createHash('sha256').update(await fs.readFile(REFERENCE)).digest('hex'),
 fonts:['Montserrat','Montserrat ExtraBold','Montserrat Light'],hasFullSpeech:Boolean(speech),
 templatePolicy:'Original slide identities, cover artwork, title typography, yellow side rail and footer furniture preserved. Body layouts simplified for the requested product narrative.',
 nativeDiagrams:[3,4,5,6,7],actualScreenshots:[8,9]};
await fs.writeFile(path.join(BUILD,'build-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
console.log(JSON.stringify(manifest));

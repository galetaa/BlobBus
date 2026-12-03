import fs from 'node:fs/promises';
import path from 'node:path';
import {copy,notes} from './content.mjs';
const root=path.resolve(import.meta.dirname,'..');
const verification=JSON.parse(await fs.readFile(path.join(import.meta.dirname,'evidence/final-verification.json'),'utf8'));
let md='# Заметки к защите BlobBus\n\n';
md+='Основная ветка после патча от 2 декабря 2026 года. Эти заметки также встроены в PPTX. Источники и пределы каждого вывода сохранены отдельно от текста слайдов.\n\n';
for(let n=1;n<=11;n++) {
  const title=n===1?'BlobBus: цель проекта':copy[n]['TextBox 3'];
  const cues=n===8?[...notes[n].cues,...verification.notes]:notes[n].cues;
  md+=`## ${n}. ${title}\n\n`+cues.join('\n\n')+'\n\n### Источники\n\n';
  md+=notes[n].sources.map(x=>'- '+x).join('\n')+'\n\n';
}
await fs.writeFile(process.env.BLOBBUS_NOTES_OUTPUT||path.join(root,'speaker-notes.md'),md);

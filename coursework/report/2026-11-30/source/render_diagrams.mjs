import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const modules = process.env.BLOBBUS_REPORT_NODE_MODULES || process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || path.join(process.cwd(),'node_modules');
const { chromium } = await import(pathToFileURL(path.join(modules,'playwright/index.mjs')).href);
const chunks = path.join(modules,'@oai/artifact-tool/dist/chunks');
const mermaidEntry = (await fs.readdir(chunks)).find(name=>/^mermaid\.core-.*\.mjs$/.test(name));
if (!mermaidEntry) throw new Error('Mermaid core module is unavailable');
const wrapper = 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);';
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/') {
      res.writeHead(200, {'Content-Type':'text/html'});
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:white"><div id="mount"></div><script type="module">import mermaid from "/chunks/${mermaidEntry}";window.mermaid=mermaid;</script></body></html>`);
    } else if (req.url.startsWith('/chunks/') && /^\/chunks\/[a-zA-Z0-9._-]+\.mjs$/.test(req.url)) {
      let code = await fs.readFile(path.join(chunks, path.basename(req.url)), 'utf8');
      code = code.replace(wrapper, '');
      res.writeHead(200, {'Content-Type':'text/javascript'}); res.end(code);
    } else { res.writeHead(404); res.end(); }
  } catch (error) {res.writeHead(500);res.end(String(error));}
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({executablePath:process.env.BLOBBUS_REPORT_CHROMIUM || '/tmp/chromium', headless:true, args:['--no-sandbox']});
try {
  const page = await browser.newPage({viewport:{width:1400,height:1800},deviceScaleFactor:2});
  page.on('pageerror', e=>console.error(e));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(()=>!!window.mermaid);
  await page.evaluate(()=>window.mermaid.initialize({startOnLoad:false,fontSize:20,securityLevel:'strict',theme:'neutral',fontFamily:'Times New Roman',themeVariables:{fontFamily:'Times New Roman',fontSize:'18px',primaryColor:'#ffffff',primaryTextColor:'#111111',primaryBorderColor:'#333333',lineColor:'#333333'},class:{hideEmptyMembersBox:true},sequence:{useMaxWidth:false,wrap:true,fontSize:20,width:100,height:42,actorMargin:30,messageMargin:25,boxMargin:8,boxTextMargin:4,mirrorActors:false,diagramMarginX:8,diagramMarginY:8}}));
  for (const name of process.argv.slice(2)) {
    const source = await fs.readFile(path.join(root,'figures',`${name}.mmd`),'utf8');
    const svg = await page.evaluate(async ({source,name})=>{
      const {svg} = await window.mermaid.render(`mermaid-${name}`,source);
      document.getElementById('mount').innerHTML=svg;
      return svg;
    },{source,name});
    await fs.writeFile(path.join(root,'figures',`${name}.svg`), svg);
    await page.locator('#mount svg').screenshot({path:path.join(root,'figures',`${name}.png`)});
    console.log(name);
  }
} finally {await browser.close();server.close();}

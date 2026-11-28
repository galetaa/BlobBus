// Supply the local mermaid@11.12.0 browser bundle as the only argument.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { createRequire } from 'node:module'
import process from 'node:process'
const require = createRequire(
  new URL('../../apps/dashboard/package.json', import.meta.url),
)
const { chromium } = require('playwright-core')
const browser = await chromium.launch({ args: ['--no-sandbox'] })
const bundle = resolve(process.argv[2])
try {
  for (const name of [
    'local-classes',
    'local-sequence',
    'cloud-classes',
    'cloud-sequence',
  ]) {
    const file = (ext) =>
      fileURLToPath(new URL(name + '.' + ext, import.meta.url))
    const page = await browser.newPage({
      viewport: { width: 1600, height: 1400 },
      deviceScaleFactor: 2,
    })
    await page.setContent(
      '<html lang="ru"><meta charset="utf-8"><body style="margin:0;background:white;"></body></html>',
    )
    await page.addScriptTag({ path: bundle })
    const svg = await page.evaluate(
      async ({ source, name }) => {
        const api = globalThis.mermaid
        api.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          deterministicIds: true,
          deterministicIDSeed: name,
          handDrawnSeed: 42,
          theme: 'base',
          fontFamily: 'Arial, sans-serif',
          htmlLabels: false,
          themeVariables: {
            fontFamily: 'Arial, sans-serif',
            fontSize: '16px',
            primaryColor: '#eef3f7',
            primaryTextColor: '#182c3a',
            primaryBorderColor: '#45687e',
            lineColor: '#3a5363',
            secondaryColor: '#ffffff',
            tertiaryColor: '#f4f6f7',
            noteBkgColor: '#f9f3df',
            noteBorderColor: '#968458',
            actorBkg: '#eef3f7',
            actorTextColor: '#182c3a',
            signalTextColor: '#182c3a',
            signalColor: '#3a5363',
          },
          class: { useMaxWidth: false, htmlLabels: false },
          sequence: {
            useMaxWidth: false,
            mirrorActors: false,
            wrap: true,
            width: 110,
            actorMargin: 30,
            diagramMarginX: 12,
            diagramMarginY: 12,
          },
        })
        const { svg } = await api.render(
          'uml_' + name.replaceAll('-', '_'),
          source,
        )
        document.body.innerHTML = svg
        const root = document.querySelector('svg'),
          box = root.viewBox.baseVal
        root.setAttribute('width', String(Math.ceil(box.width)))
        root.setAttribute('height', String(Math.ceil(box.height)))
        root.style.maxWidth = 'none'
        root.style.background = 'white'
        return new XMLSerializer().serializeToString(root)
      },
      { source: readFileSync(file('mmd'), 'utf8'), name },
    )
    writeFileSync(file('svg'), svg + '\n')
    await page.locator('svg').screenshot({ path: file('png') })
    await page.close()
  }
} finally {
  await browser.close()
}

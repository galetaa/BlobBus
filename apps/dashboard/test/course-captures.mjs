import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { URL } from 'node:url'
import process from 'node:process'

export function courseCaptures(scenario, browser, manifest) {
  const base = process.env.BB_COURSE_BROWSER_EVIDENCE
  const folder = base && join(base, scenario)
  const captures = []
  async function step(id, role, anchor, caption, observed = {}) {
    if (!folder) return
    await mkdir(folder, { recursive: true })
    await anchor.evaluate((element) =>
      element.scrollIntoView({ block: 'center' }),
    )
    const page = anchor.page()
    const bytes = await page.screenshot({
      path: join(folder, id + '.png'),
      animations: 'disabled',
    })
    const url = new URL(page.url())
    captures.push({
      id,
      file: id + '.png',
      capturedAt: new Date().toISOString(),
      role,
      route: url.pathname,
      viewport: page.viewportSize(),
      caption,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...observed,
    })
  }
  async function finish() {
    if (!folder) return
    const releaseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    const trackedChanges =
      execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
        encoding: 'utf8',
      }).trim() !== ''
    const metadata = {
      environment: {
        jobs: 'LOCAL_CHROMIUM_REAL_BFF_SQLITE_POSTGRES_SIMULATED_BENCHMARK',
        policy: 'LOCAL_PUBLISHER_POSTGRES_BFF_CHROMIUM',
        reader: 'LOCAL_POSTGRESQL_READER_BFF_CHROMIUM_FIXTURE_EL_CL_REAL_KZG',
      }[scenario],
      releaseCommit,
      trackedChanges,
      configHash: manifest.digest,
      browser: browser.version(),
      captures,
    }
    await writeFile(
      join(folder, 'manifest.json'),
      JSON.stringify(metadata, null, 2) + '\n',
    )
  }
  return { step, finish }
}

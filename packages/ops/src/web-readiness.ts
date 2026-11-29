import { Failure } from './failure.ts'

/** Check the real browser entrypoint, not only the JSON API readiness. */
export async function verifyDashboardAssets(origin: string) {
  try {
    const signal = AbortSignal.timeout(20000)
    const page = await fetch(new URL('/method', origin), {
      redirect: 'error',
      signal,
    })
    if (!page.ok || !page.headers.get('content-type')?.startsWith('text/html'))
      throw new Error('PAGE')
    const html = await page.text()
    const paths = [...new Set(
      [...html.matchAll(/\b(?:src|href)="(\/_next\/static\/[^"<>]+)"/g)]
        .map((match) => (match[1] ?? '').split('?', 1)[0] ?? '')
        .filter((path) => /\.(js|css)$/.test(path)),
    )]
    if (
      paths.length > 128 ||
      !paths.some((p) => p.endsWith('.js')) ||
      !paths.some((p) => p.endsWith('.css'))
    )
      throw new Error('MANIFEST')
    // Limit simultaneous requests; probe the same URLs the browser receives.
    for (let offset = 0; offset < paths.length; offset += 8) {
      await Promise.all(
        paths.slice(offset, offset + 8).map(async (path) => {
          const asset = await fetch(new URL(path, origin), {
            method: 'HEAD',
            redirect: 'error',
            signal,
          })
          const type = asset.headers.get('content-type')
            ?.split(';', 1)[0]?.trim().toLowerCase()
          const expected = path.endsWith('.css')
            ? ['text/css']
            : ['application/javascript', 'text/javascript']
          if (
            !asset.ok || !type || !expected.includes(type) ||
            asset.headers.get('content-length') === '0'
          )
            throw new Error('ASSET')
        }),
      )
    }
  } catch {
    // No local filesystem paths, credentials or arbitrary response bodies in CLI output.
    throw new Failure(4, 'DASHBOARD_ASSETS_UNAVAILABLE')
  }
}

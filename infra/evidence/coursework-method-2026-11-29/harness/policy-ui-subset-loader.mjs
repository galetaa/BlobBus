// Audit-only environment boundary. The original full policy-browser test stays
// unchanged and still requires its PostgreSQL recovery drill in a capable host.
import { load as tcpAdaptedLoad } from './cloud-ca-loader.mjs'

export async function load(url, context, nextLoad) {
  const result = await tcpAdaptedLoad(url, context, nextLoad)
  if (!url.endsWith('/apps/dashboard/test/policy-browser.mjs')) return result
  let source = String(result.source)
  const boundary = "  await migrateStore(owner, 'reader')\n"
  if (source.split(boundary).length !== 2) throw Error('POLICY_UI_SUBSET_BOUNDARY_CHANGED')
  source = source.replace(
    "test('Migrated policy, live admissions, scoped current-policy API and mobile browser',",
    "test('POLICY_UI_SUBSET: policy navigation, admissions and browser before reader migration; recovery drill excluded',",
  )
  source = source.replace(boundary,
    "  process.stdout.write('[POLICY_UI_SUBSET] Completed through publisher/UI checks; stopped before reader migration and native PostgreSQL recovery drill.\\n')\n  return\n" + boundary)
  return { ...result, source }
}

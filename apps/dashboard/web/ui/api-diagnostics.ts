export type SafeProblem = {
  code: string
  status: number
  summary: string
  occurredAt: string
  requestId?: string
  operationId?: string
  retryable: boolean
  retryAfterSeconds?: number
  method: string
  route: string
  details: Record<string, string | number | boolean | { field: string; code: string }[]>
}

// Legacy forms retain an error message in state. Keep only a bounded, sanitized
// diagnostic alongside that exact message, never a request body or credential.
const problems = new Map<string, SafeProblem>()
const identifier = /^(?:[a-f0-9-]{8,128}|0x[a-f0-9]{40,64})$/i
const detailKeys = new Set([
  'currentRevision', 'expectedRevision', 'revision', 'version', 'activeVersion',
  'operationId', 'resourceId', 'appId', 'eventId', 'laneId', 'sequence',
  'limit', 'maxBytes', 'retryAfterSeconds', 'reasonCode', 'state',
])
export function safeDetails(value: unknown): SafeProblem['details'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: SafeProblem['details'] = {}
  for (const [key, item] of Object.entries(value).slice(0, 32)) {
    if (key === 'fieldErrors' && Array.isArray(item)) {
      result.fieldErrors = item.slice(0, 12).flatMap((v) => {
        if (!v || typeof v !== 'object') return []
        const { field, code } = v as Record<string, unknown>
        return typeof field === 'string' && /^[a-zA-Z0-9_.[\]-]{1,120}$/.test(field)
          && typeof code === 'string' && /^[a-zA-Z_]{1,60}$/.test(code)
          ? [{ field, code }] : []
      })
    } else if (detailKeys.has(key)) {
      if (typeof item === 'boolean' || (typeof item === 'number' && Number.isSafeInteger(item))) result[key] = item
      else if (typeof item === 'string' && item.length <= 128 &&
        (identifier.test(item) || /^(?:[0-9]{1,78}|[A-Z][A-Z0-9_]{0,59})$/.test(item))) result[key] = item
    }
  }
  return result
}
export function safeReference(value: unknown) {
  return typeof value === 'string' && identifier.test(value) ? value : undefined
}
export function rememberProblem(message: string, problem: SafeProblem) {
  problems.set(message, problem)
  while (problems.size > 64) problems.delete(problems.keys().next().value!)
}
export function problemFor(message?: string) {
  return message ? problems.get(message) : undefined
}
export function clearProblems() { problems.clear() }
export function supportBundle(problem: SafeProblem) {
  return JSON.stringify({ format: 'blobbus-support-v1', ...problem }, null, 2)
}

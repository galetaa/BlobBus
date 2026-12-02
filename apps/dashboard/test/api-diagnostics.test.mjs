import assert from 'node:assert/strict'
import test from 'node:test'
import { clearProblems, problemFor, rememberProblem, safeDetails, safeReference, supportBundle } from '../web/ui/api-diagnostics.ts'

test('support diagnostics discard credentials, payloads and arbitrary upstream messages', () => {
  const details = safeDetails({
    currentRevision: '9007199254740993', operationId: '1d7b9282-9ce6-49ec-9d9d-e110985f70fb',
    password: 'SECRET_CANARY', token: 'SECRET_CANARY', rawTransaction: 'SECRET_CANARY',
    message: 'postgres://SECRET_CANARY', reasonCode: 'postgres://SECRET_CANARY',
    fieldErrors: [{ field: 'expectedRevision', code: 'invalid_type', input: 'SECRET_CANARY' },
      { field: '<script>SECRET_CANARY</script>', code: 'INVALID' }],
  })
  assert.deepEqual(details, { currentRevision: '9007199254740993',
    operationId: '1d7b9282-9ce6-49ec-9d9d-e110985f70fb',
    fieldErrors: [{ field: 'expectedRevision', code: 'invalid_type' }] })
  const problem = { code: 'REVISION_CONFLICT', status: 409, summary: 'Конфликт',
    occurredAt: '2026-11-29T00:00:00.000Z', requestId: '1d7b9282-9ce6-49ec-9d9d-e110985f70fb',
    retryable: false, method: 'PATCH', route: '/bff/v1/policy-versions/2', details }
  const json = supportBundle(problem)
  assert(!json.includes('SECRET_CANARY'))
  assert.equal(JSON.parse(json).details.currentRevision, '9007199254740993')
  assert.equal(safeReference('https://private.example/SECRET_CANARY'), undefined)
})

test('diagnostics memory is bounded and clears on session end', () => {
  clearProblems()
  for (let i = 0; i < 70; i++) rememberProblem('problem-' + i, { code: 'TEST', details: {} })
  assert.equal(problemFor('problem-0'), undefined)
  assert.equal(problemFor('problem-5'), undefined)
  assert.equal(problemFor('problem-6').code, 'TEST')
  assert.equal(problemFor('problem-69').code, 'TEST')
  clearProblems()
  assert.equal(problemFor('problem-69'), undefined)
})

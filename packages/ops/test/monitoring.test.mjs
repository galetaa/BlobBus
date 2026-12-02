import assert from 'node:assert/strict'
import test from 'node:test'
import { monitoringEnvironment, workerMonitoring } from '../src/monitoring.ts'

test('launcher enables explicit monitoring without leaking unrelated environment or colliding worker ports', () => {
  const env = { BB_METRICS_TOKEN_FILE: '/private/metrics.key', BB_RECOVERY_OBSERVATION_FILE: '/private/recovery.json', BB_PUBLISHER_METRICS_PORT: '9301', BB_READER_METRICS_PORT: '9302', BB_STRUCTURED_LOGS: '0', DATABASE_PASSWORD: 'do not forward' }
  assert.deepEqual(monitoringEnvironment('local-demo', 3000, env), { BB_METRICS_ENVIRONMENT: 'local-demo', BB_METRICS_TOKEN_FILE: '/private/metrics.key', BB_RECOVERY_OBSERVATION_FILE: '/private/recovery.json', BB_STRUCTURED_LOGS: '0' })
  assert.deepEqual(workerMonitoring('publisher', env), { BB_WORKER_METRICS_PORT: '9301' })
  assert.deepEqual(workerMonitoring('producer', env), {})
  assert.throws(() => monitoringEnvironment('local-demo', 3000, { ...env, BB_READER_METRICS_PORT: '9301' }), /INVALID_WORKER_METRICS_PORTS/)
  assert.throws(() => monitoringEnvironment('local-demo', 3000, { ...env, BB_PUBLISHER_METRICS_PORT: '3000' }), /INVALID_WORKER_METRICS_PORTS/)
  assert.throws(() => monitoringEnvironment('local-demo', 3000, { BB_PUBLISHER_METRICS_PORT: '9301' }), /INVALID_WORKER_METRICS_PORTS/)
  assert.throws(() => monitoringEnvironment('local-demo', 3000, { BB_METRICS_ENVIRONMENT: 'production' }), /METRICS_PROFILE_MISMATCH/)
})

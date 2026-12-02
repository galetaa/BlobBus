import { resolve } from 'node:path'
import { Failure } from './failure.ts'

const workers = { publisher: 'BB_PUBLISHER_METRICS_PORT', reader: 'BB_READER_METRICS_PORT', producer: 'BB_PRODUCER_METRICS_PORT', consumer: 'BB_CONSUMER_METRICS_PORT' } as const
export function monitoringEnvironment(profile: string, gatewayPort: number, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = { BB_METRICS_ENVIRONMENT: profile }
  if (env.BB_METRICS_ENVIRONMENT && env.BB_METRICS_ENVIRONMENT !== profile) throw new Failure(2, 'METRICS_PROFILE_MISMATCH')
  if (env.BB_STRUCTURED_LOGS !== undefined) {
    if (!['0', '1'].includes(env.BB_STRUCTURED_LOGS)) throw new Failure(2, 'INVALID_STRUCTURED_LOGS_SETTING')
    result.BB_STRUCTURED_LOGS = env.BB_STRUCTURED_LOGS
  }
  for (const name of ['BB_METRICS_TOKEN_FILE', 'BB_RECOVERY_OBSERVATION_FILE']) if (env[name]) result[name] = resolve(env[name])
  const used = new Set([gatewayPort])
  for (const name of Object.values(workers)) {
    const value = env[name]
    if (value === undefined) continue
    if (!result.BB_METRICS_TOKEN_FILE || !/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535 || used.has(Number(value))) throw new Failure(2, 'INVALID_WORKER_METRICS_PORTS')
    used.add(Number(value))
  }
  return result
}
export function workerMonitoring(worker: keyof typeof workers, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const value = env[workers[worker]]
  return value === undefined ? {} : { BB_WORKER_METRICS_PORT: value }
}

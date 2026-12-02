import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { Failure, root, run } from './profile.ts'
import { prepareStorage, storage, storageComposeFile } from './storage.ts'

const exec = promisify(execFile)
const action = process.argv.splice(2, 1)[0]
if (action !== 'up' && action !== 'down')
  throw new Error('INVALID_INFRA_ACTION')
await run('infra:' + action, async ({ config }) => {
  const state = storage(config.profile)
  const gid = process.getgid?.()
  if (gid === undefined) throw new Failure(5, 'LINUX_HOST_REQUIRED')
  const composeFile = storageComposeFile(state)
  const common = [
    'compose',
    '--env-file',
    '/dev/null',
    '--file',
    resolve(root, composeFile),
    '--project-name',
    state.project,
    '--profile',
    config.profile,
  ]
  async function compose(args: string[], code: string) {
    try {
      await exec('docker', [...common, ...args], {
        timeout: 180000,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env,
          BB_STORAGE_STATE: state.directory,
          BB_HOST_GID: String(gid),
        },
      })
    } catch {
      throw new Failure(4, code)
    }
  }
  if (action === 'down') {
    await compose(['down', '--timeout', '20'], 'COMPOSE_STOP_FAILED')
    return { status: 0, data: { project: state.project, volumes: 'PRESERVED' } }
  }
  await prepareStorage(state)
  try {
    await compose(
      ['up', '--detach', '--wait', '--wait-timeout', '100', 'postgres', 'minio'],
      'STORAGE_HEALTH_CHECK_FAILED',
    )
    await compose(
      ['run', '--rm', '--no-deps', '-T', 'postgres-bootstrap'],
      'POSTGRES_BOOTSTRAP_FAILED',
    )
    await compose(
      ['run', '--rm', '--no-deps', '-T', 'archive-bootstrap'],
      'ARCHIVE_BOOTSTRAP_FAILED',
    )
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    // Provide the actual selected manifest and project for debugging without
    // logging arbitrary Docker output, DSNs or credential file contents.
    return {
      status: error.status,
      data: {
        code: error.message,
        project: state.project,
        composeFile,
        transport: state.transport,
      },
    }
  }
  return {
    status: 0,
    data: {
      project: state.project,
      services: ['postgres', 'minio'],
      bucket: 'blobbus-archive',
      composeFile,
      transport: state.transport,
    },
  }
})

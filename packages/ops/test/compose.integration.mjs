import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import test from 'node:test'
import { root } from '../src/profile.ts'
import { storage, storageComposeFile } from '../src/storage.ts'

const exec = promisify(execFile)
test(
  'isolated Compose project retains SQL versions and exact archive content across down/up',
  { timeout: 420000 },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), 'bb-compose-'))
    process.env.BB_INFRA_STATE_DIR = base
    const profile = process.platform === 'darwin' ? 'local-demo' : 'ci'
    const state = storage(profile)
    const mac = state.transport === 'macos-loopback'
    const env = {
      ...process.env,
      BB_STORAGE_STATE: state.directory,
      BB_HOST_GID: String(process.getgid()),
    }
    delete env.BB_MIGRATION_DB_URL_FILE
    delete env.BB_CONFIG_FILE
    const options = { cwd: root, env, timeout: 190000 }
    const compose = [
      'compose',
      '--env-file',
      '/dev/null',
      '--file',
      storageComposeFile(state),
      '--project-name',
      state.project,
      '--profile',
      profile,
    ]
    t.after(async () => {
      await exec('docker', [...compose, 'down', '--volumes'], options)
      await rm(base, { recursive: true, force: true })
    })
    async function cli(action) {
      const { stdout } = await exec(
        'pnpm',
        ['--silent', 'run', action, '--', '--profile', profile, '--json'],
        options,
      )
      const report = JSON.parse(stdout)
      assert.equal(report.state, 'PASSED')
      return report
    }
    const first = await cli('infra:up')
    assert.equal(first.project, state.project)
    assert.equal(first.composeFile, storageComposeFile(state))
    assert.equal(first.transport, state.transport)
    await cli('infra:up')
    const versions = await cli('db:migrate')
    assert.ok(versions.stores.every((s) => s.applied > 0))
    const { stdout: ps } = await exec(
      'docker',
      [...compose, 'ps', '-q'],
      options,
    )
    const { stdout: details } = await exec(
      'docker',
      ['inspect', ...ps.trim().split('\n')],
      options,
    )
    const containers = JSON.parse(details)
    assert.equal(containers.length, 2)
    for (const container of containers) {
      assert.equal(container.HostConfig.ReadonlyRootfs, true)
      assert.equal(container.State.Health.Status, 'healthy')
      const service = container.Config.Labels['com.docker.compose.service']
      if (mac && service === 'postgres') {
        assert.deepEqual(container.HostConfig.PortBindings['5432/tcp'], [
          { HostIp: '127.0.0.1', HostPort: '15432' },
        ])
        assert.ok(container.HostConfig.Tmpfs['/tmp'])
        assert.ok(container.HostConfig.Tmpfs['/var/run/postgresql'])
        assert.ok(
          container.Config.Cmd.includes('unix_socket_directories=/tmp,/var/run/postgresql'),
        )
        assert.ok(
          !container.Mounts.some(
            (mount) => mount.Type === 'bind' &&
              ['/tmp', '/var/run/postgresql'].includes(mount.Destination),
          ),
        )
        const { stdout } = await exec(
          'docker',
          [
            ...compose, 'exec', '-T', 'postgres', 'sh', '-ec',
            'export PGPASSWORD="$(cat /run/secrets/db_admin)"; exec psql -XqtA -h 127.0.0.1 -U bb_admin -d blobbus -c "SHOW unix_socket_directories"',
          ],
          options,
        )
        assert.equal(stdout.trim(), '/tmp,/var/run/postgresql')
      } else {
        assert.deepEqual(
          Object.values(container.NetworkSettings.Ports).filter(Boolean),
          [],
        )
      }
      assert.notEqual(container.Config.User.split(':')[0], '0')
    }
    // Only the command literal reaches argv. The bucket owner's secret stays in the container.
    const prefix =
      'export MC_CONFIG_DIR=/tmp/mc MC_HOST_store="http://bb_archive_admin:$(cat /run/secrets/minio_admin)@localhost:9000"; '
    const object = 'store/blobbus-archive/qualification/restart'
    async function archive(command) {
      return (
        await exec(
          'docker',
          [...compose, 'exec', '-T', 'minio', 'sh', '-ec', prefix + command],
          options,
        )
      ).stdout
    }
    await archive("printf 'exact bytes for restart' | mc pipe " + object)
    const stopped = await cli('infra:down')
    assert.equal(stopped.volumes, 'PRESERVED')
    assert.equal(
      (await exec('docker', [...compose, 'ps', '-q'], options)).stdout.trim(),
      '',
    )
    await cli('infra:up')
    const reopened = await cli('db:migrate')
    assert.deepEqual(
      reopened.stores,
      versions.stores.map((s) => ({
        ...s,
        previousVersion: s.version,
        applied: 0,
      })),
    )
    assert.equal(await archive('mc cat ' + object), 'exact bytes for restart')
  },
)

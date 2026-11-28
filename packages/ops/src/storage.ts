import { createHash, randomBytes } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Failure, type Loaded } from './profile.ts'

const roles = [
  'migrator',
  'publisher',
  'reader',
  'control',
  'intake_auth',
  'job_auth',
] as const
export function storage(profile: Loaded['config']['profile']) {
  const base =
    process.env.BB_INFRA_STATE_DIR ||
    resolve(
      process.env.XDG_STATE_HOME || join(homedir(), '.local/state'),
      'blobbus',
    )
  const directory = resolve(base, profile)
  const hash = createHash('sha256').update(directory).digest('hex').slice(0, 16)
  return {
    directory,
    project: 'blobbus-' + profile + '-' + hash,
    credentials: join(directory, 'credentials'),
    socket: join(directory, 'socket'),
  }
}
type Storage = ReturnType<typeof storage>
async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw new Failure(5, 'UNSAFE_STORAGE_STATE_DIRECTORY')
}
function socketUrl(socket: string, role: string, password: string) {
  const url = new URL('postgresql://localhost/blobbus')
  url.username = 'bb_install_' + role
  url.password = password
  url.searchParams.set('host', socket)
  return url.href
}
export async function verifyRoleFile(
  state: Storage,
  role: (typeof roles)[number],
) {
  const file = join(state.credentials, role + '.url')
  const info = await lstat(file)
  const password = await readFile(
    join(state.credentials, 'roles', role),
    'utf8',
  )
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    info.size > 8192 ||
    !/^[a-f0-9]{64}$/.test(password) ||
    (await readFile(file, 'utf8')) !== socketUrl(state.socket, role, password)
  )
    throw new Failure(5, 'INVALID_STORAGE_CREDENTIAL')
  return file
}
async function verifyCredentials(state: Storage) {
  for (const name of [
    'db_admin',
    'minio_admin',
    ...roles.map((role) => 'roles/' + role),
  ]) {
    const file = join(state.credentials, name)
    const info = await lstat(file)
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.gid !== process.getgid?.() ||
      (info.mode & 0o337) !== 0 ||
      info.size !== 64 ||
      !/^[a-f0-9]{64}$/.test(await readFile(file, 'utf8'))
    )
      throw new Failure(5, 'INVALID_STORAGE_CREDENTIAL')
  }
}
// Publish the whole set atomically so a retry or concurrent start cannot
// replace one password while another container is initializing its volume.
export async function prepareStorage(state: Storage) {
  if (Buffer.byteLength(join(state.socket, '.s.PGSQL.5432')) >= 108)
    throw new Failure(2, 'POSTGRES_SOCKET_PATH_TOO_LONG')
  await privateDirectory(state.directory)
  await mkdir(state.socket, { recursive: true, mode: 0o770 })
  const socket = await lstat(state.socket)
  if (
    !socket.isDirectory() ||
    socket.uid !== process.getuid?.() ||
    socket.gid !== process.getgid?.()
  )
    throw new Failure(5, 'UNSAFE_SOCKET_DIRECTORY')
  await chmod(state.socket, 0o2770)
  try {
    const info = await lstat(state.credentials)
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0
    )
      throw new Failure(5, 'UNSAFE_CREDENTIAL_DIRECTORY')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const stage = await mkdtemp(join(state.directory, '.credentials-'))
    try {
      await mkdir(join(stage, 'roles'))
      await chmod(join(stage, 'roles'), 0o750)
      for (const name of [
        'db_admin',
        'minio_admin',
        ...roles.map((role) => 'roles/' + role),
      ]) {
        const password = randomBytes(32).toString('hex')
        const file = join(stage, name)
        await writeFile(file, password, { flag: 'wx', mode: 0o400 })
        await chmod(file, 0o440)
        if (name.startsWith('roles/')) {
          const role = name.slice(6)
          await writeFile(
            join(stage, role + '.url'),
            socketUrl(state.socket, role, password),
            {
              flag: 'wx',
              mode: 0o600,
            },
          )
        }
      }
      try {
        await rename(stage, state.credentials)
      } catch (error) {
        if (
          !['ENOTEMPTY', 'EEXIST'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw error
      }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
  await verifyCredentials(state)
  for (const role of roles) await verifyRoleFile(state, role)
}

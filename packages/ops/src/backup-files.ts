import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rename } from 'node:fs/promises'
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import process from 'node:process'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'

export const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
export const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/)
export const encryptedFile = z.strictObject({
  size: decimal,
  sha256,
  iv: z.string().regex(/^[a-f0-9]{24}$/),
  tag: z.string().regex(/^[a-f0-9]{32}$/),
})
export async function durable(path: string) {
  const fd = await open(path, 'r')
  try {
    await fd.sync()
  } finally {
    await fd.close()
  }
}
export async function backupKey(path: string) {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const stat = await fd.stat()
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 66
    )
      throw new Error('INVALID_BACKUP_KEY_FILE')
    const text = (await fd.readFile('utf8')).replace(/\r?\n$/, '')
    if (!/^[a-f0-9]{64}$/.test(text)) throw new Error('INVALID_BACKUP_KEY_FILE')
    return Buffer.from(text, 'hex')
  } finally {
    await fd.close()
  }
}
async function fileDigest(path: string) {
  const info = await lstat(path)
  if (!info.isFile()) throw new Error('INVALID_BACKUP_FILE')
  const h = createHash('sha256')
  for await (const bytes of createReadStream(path)) h.update(bytes)
  return { size: String(info.size), sha256: h.digest('hex') }
}

export async function staging(parent: string) {
  return mkdtemp(join(await realpath(parent), '.bb-private-'))
}
export async function publishDirectory(
  stage: string,
  parent: string,
  name: string,
) {
  await durable(stage)
  const path = join(await realpath(parent), name)
  await rename(stage, path)
  await durable(parent)
  return path
}
export async function writeManifest(stage: string, manifest: unknown) {
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
  const file = await open(join(stage, 'manifest.json'), 'wx', 0o600)
  try {
    await file.writeFile(bytes)
    await file.sync()
  } finally {
    await file.close()
  }
  return createHash('sha256').update(bytes).digest('hex')
}
export async function encryptFile(
  source: string,
  target: string,
  binding: string,
  key: Buffer,
) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(binding))
  await pipeline(
    createReadStream(source),
    cipher,
    createWriteStream(target, { mode: 0o600, flags: 'wx' }),
  )
  await durable(target)
  return {
    ...(await fileDigest(source)),
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
  }
}
export async function decryptFile(
  input: string,
  output: string,
  binding: string,
  key: Buffer,
  part: z.infer<typeof encryptedFile>,
) {
  const st = await lstat(input)
  if (!st.isFile() || String(st.size) !== part.size)
    throw new Error('BACKUP_MEMBER_MISMATCH')
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(part.iv, 'hex'),
  )
  decipher.setAAD(Buffer.from(binding))
  decipher.setAuthTag(Buffer.from(part.tag, 'hex'))
  await pipeline(
    createReadStream(input),
    decipher,
    createWriteStream(output, { mode: 0o600, flags: 'wx' }),
  )
  if ((await fileDigest(output)).sha256 !== part.sha256)
    throw new Error('BACKUP_MEMBER_MISMATCH')
  await durable(output)
}

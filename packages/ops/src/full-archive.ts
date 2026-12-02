import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rm, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { electraBlobMaterial, verifyElectraBlob } from '@blobbus/chain'
import { packBlob } from '@blobbus/protocol'
import { parseExactJson, sha256Hex } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { openArchive, type ArchiveContext } from '@blobbus/archive'
import { decimal, encryptedFile, encryptFile, decryptFile, durable, sha256 } from './backup-files.ts'

const versionedHash = z.string().regex(/^0x01[0-9a-f]{62}$/)
const proof = z.string().regex(/^0x[0-9a-f]{96}$/)
const rowSchema = z.strictObject({
  versionedHash, commitment: proof, proof, sha256,
  encrypted: encryptedFile,
})
export const archiveSummary = z.strictObject({ sha256, bytes: decimal, objects: decimal, publisherReferences: decimal, readerReferences: decimal })
type Summary = z.infer<typeof archiveSummary>

/** Reads the snapshot imported while the installation's writer barrier was held. */
export async function captureFullArchive(client: PoolClient, contextIds: { publisher: string[]; reader: string[] }, identity: ArchiveContext | undefined, directory: string, key: Buffer, binding: string): Promise<Summary> {
  await mkdir(directory, { mode: 0o700 })
  const inventory = await open(join(directory, 'inventory.jsonl'), 'wx', 0o600), digest = createHash('sha256')
  let size = 0, publisherReferences = 0, readerReferences = 0
  const saved = new Set<string>()
  const remote = identity && process.env.BB_ARCHIVE_CONFIG_FILE && process.env.BB_ARCHIVE_CREDENTIAL_FILE
    ? openArchive(process.env.BB_ARCHIVE_CONFIG_FILE, process.env.BB_ARCHIVE_CREDENTIAL_FILE, identity) : undefined
  async function save(bytes: Uint8Array, hash: string, commitment: string, proofValue: string) {
    if (!identity) throw new Error('LIVE_ARCHIVE_IDENTITY_REQUIRED')
    versionedHash.parse(hash); proof.parse(commitment); proof.parse(proofValue)
    verifyElectraBlob(bytes, Buffer.from(commitment.slice(2), 'hex'), Buffer.from(proofValue.slice(2), 'hex'), hash)
    if (saved.has(hash)) return
    if (saved.size >= 100000) throw new Error('BACKUP_ARCHIVE_OBJECT_LIMIT')
    const plaintext = join(directory, '.raw-blob')
    const file = await open(plaintext, 'wx', 0o600)
    try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
    try {
      const encrypted = await encryptFile(plaintext, join(directory, hash.slice(2) + '.gcm'), binding + '/' + hash, key)
      const line = Buffer.from(JSON.stringify(rowSchema.parse({ versionedHash: hash, commitment, proof: proofValue, sha256: sha256Hex(bytes), encrypted })) + '\n')
      await inventory.write(line); digest.update(line); size += line.length; saved.add(hash)
    } finally { await rm(plaintext, { force: true }) }
  }
  try {
    // Cursor fetches bound memory even when many old blobs remain protected.
    await client.query(`DECLARE full_backup_publisher NO SCROLL CURSOR FOR
      SELECT b.batch_bytes,f.blob_versioned_hash FROM publisher.batches b JOIN publisher.nonce_families f ON f.batch_id=b.id
      WHERE b.context_id=ANY($1::uuid[]) AND b.transport='BLOB' ORDER BY b.id`, [contextIds.publisher])
    for (;;) {
      const { rows } = await client.query('FETCH FORWARD 16 FROM full_backup_publisher')
      if (!rows.length) break
      for (const row of rows) {
        if (!Buffer.isBuffer(row.blob_versioned_hash)) throw new Error('PROTECTED_BLOB_UNVERIFIED')
        const bytes = packBlob(row.batch_bytes), material = electraBlobMaterial(bytes)
        if (material.versionedHash !== '0x' + row.blob_versioned_hash.toString('hex')) throw new Error('PROTECTED_BLOB_DIGEST_MISMATCH')
        await save(bytes, material.versionedHash, material.sidecar.commitment, material.sidecar.proof)
        publisherReferences++
      }
    }
    await client.query('CLOSE full_backup_publisher')
    await client.query(`DECLARE full_backup_reader NO SCROLL CURSOR FOR
      SELECT p.advertised->>'versionedHash' AS expected,c.retained_blob,c.verification_evidence
      FROM reader.publications p LEFT JOIN reader.publication_contents c ON c.publication_id=p.id
      WHERE p.context_id=ANY($1::uuid[]) AND p.transport='BLOB' ORDER BY p.id`, [contextIds.reader])
    for (;;) {
      const { rows } = await client.query('FETCH FORWARD 16 FROM full_backup_reader')
      if (!rows.length) break
      for (const row of rows) {
        const expected = versionedHash.parse(row.expected)
        if (saved.has(expected)) { readerReferences++; continue }
        if (Buffer.isBuffer(row.retained_blob)) {
          const material = z.object({ versionedHash, commitment: proof, proof }).parse(row.verification_evidence)
          if (material.versionedHash !== expected) throw new Error('PROTECTED_BLOB_DIGEST_MISMATCH')
          await save(row.retained_blob, expected, material.commitment, material.proof)
        } else {
          if (!remote) throw new Error('PROTECTED_BLOB_UNAVAILABLE')
          const copy = await remote.getBlob(expected)
          await save(copy.bytes, expected, copy.manifest.commitment, copy.manifest.proof)
        }
        readerReferences++
      }
    }
    await client.query('CLOSE full_backup_reader')
    await inventory.sync(); await durable(directory)
    return { sha256: digest.digest('hex'), bytes: String(size), objects: String(saved.size), publisherReferences: String(publisherReferences), readerReferences: String(readerReferences) }
  } finally { await inventory.close(); remote?.close() }
}

export async function verifyFullArchive(directory: string, expected: Summary, key: Buffer, binding: string, output?: string) {
  const file = await open(join(directory, 'inventory.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let scratch: string | undefined, completed = false
  try {
    const stat = await file.stat()
    if (!stat.isFile() || String(stat.size) !== expected.bytes || stat.size > 160000000) throw new Error('BACKUP_ARCHIVE_INVENTORY_MISMATCH')
    const digest = createHash('sha256'), seen = new Set<string>()
    if (output) { await mkdir(output, { mode: 0o700 }); scratch = output }
    else scratch = await mkdtemp(join(tmpdir(), 'bb-archive-verify-'))
    async function accept(line: Buffer) {
      if (line.length > 1600 || seen.size >= 100000) throw new Error('INVALID_BACKUP_ARCHIVE_ROW')
      const row = rowSchema.parse(parseExactJson(line, 1600))
      if (seen.has(row.versionedHash)) throw new Error('DUPLICATE_BACKUP_ARCHIVE_OBJECT')
      seen.add(row.versionedHash)
      const plain = join(scratch!, row.versionedHash.slice(2) + '.blob')
      await decryptFile(join(directory, row.versionedHash.slice(2) + '.gcm'), plain, binding + '/' + row.versionedHash, key, row.encrypted)
      const bytes = readBounded(plain, 131072)
      if (sha256Hex(bytes) !== row.sha256) throw new Error('BACKUP_ARCHIVE_CONTENT_MISMATCH')
      verifyElectraBlob(bytes, Buffer.from(row.commitment.slice(2), 'hex'), Buffer.from(row.proof.slice(2), 'hex'), row.versionedHash)
      if (!output) await rm(plain)
      else {
        const metadata = await open(join(scratch!, row.versionedHash.slice(2) + '.json'), 'wx', 0o600)
        try { await metadata.writeFile(JSON.stringify({ ...row, encrypted: undefined }) + '\n'); await metadata.sync() } finally { await metadata.close() }
      }
    }
    // Hash the exact bytes being parsed through one no-follow descriptor. A
    // second path-based read would permit an inventory swap after its hash check.
    const stream = file.createReadStream({ autoClose: false, highWaterMark: 65536 })
    let pending = Buffer.alloc(0), bytesRead = 0
    try {
      for await (const chunk of stream) {
        const bytes = Buffer.from(chunk); bytesRead += bytes.length
        if (bytesRead > stat.size) throw new Error('BACKUP_ARCHIVE_INVENTORY_MISMATCH')
        digest.update(bytes); pending = Buffer.concat([pending, bytes])
        let index: number
        while ((index = pending.indexOf(10)) !== -1) {
          await accept(pending.subarray(0, index)); pending = pending.subarray(index + 1)
        }
        if (pending.length > 1600) throw new Error('INVALID_BACKUP_ARCHIVE_ROW')
      }
    } finally { stream.destroy() }
    if (pending.length || bytesRead !== stat.size || digest.digest('hex') !== expected.sha256) throw new Error('BACKUP_ARCHIVE_INVENTORY_MISMATCH')
    if (String(seen.size) !== expected.objects || BigInt(expected.publisherReferences) + BigInt(expected.readerReferences) < BigInt(seen.size)) throw new Error('BACKUP_ARCHIVE_COVERAGE_MISMATCH')
    if (output) await durable(output)
    completed = true
  } finally { await file.close(); if (scratch && (!output || !completed)) await rm(scratch, { recursive: true, force: true }) }
}

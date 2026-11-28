import { MAX_BATCH_BYTES } from './batch.js'

export const BLOB_BYTES = 131072
export function packBlob(batch: Uint8Array): Uint8Array {
  if (batch.length === 0 || batch.length > MAX_BATCH_BYTES)
    throw new RangeError('Invalid frame length')
  const frame = new Uint8Array(4 + batch.length)
  new DataView(frame.buffer).setUint32(0, batch.length)
  frame.set(batch, 4)
  const blob = new Uint8Array(BLOB_BYTES)
  for (let i = 0; i * 31 < frame.length; i++) {
    blob.set(frame.subarray(i * 31, (i + 1) * 31), i * 32 + 1)
  }
  return blob
}

export function unpackBlob(blob: Uint8Array): Uint8Array {
  if (blob.length !== BLOB_BYTES) throw new RangeError('Invalid blob length')
  const size = new DataView(blob.buffer, blob.byteOffset + 1, 4).getUint32(0)
  if (size === 0 || size > MAX_BATCH_BYTES)
    throw new RangeError('Invalid frame length')
  const frame = new Uint8Array(31 * 4096)
  for (let i = 0; i < 4096; i++) {
    if (blob[i * 32] !== 0) throw new RangeError('Noncanonical field element')
    frame.set(blob.subarray(i * 32 + 1, (i + 1) * 32), i * 31)
  }
  if (frame.subarray(size + 4).some((b) => b !== 0))
    throw new RangeError('Nonzero frame padding')
  return frame.slice(4, size + 4)
}

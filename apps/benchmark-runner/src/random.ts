import { createHash } from 'node:crypto'

// Each component gets an independent byte stream. The profile, price trace
// and preset are deliberately absent from the stream key.
export function randomStream(
  version: string,
  seed: number,
  scenario: string,
  component: string,
  byteOffset?: string,
) {
  const key = createHash('sha256')
    .update(JSON.stringify([version, seed, scenario, component]))
    .digest()
  let counter = 0n,
    block: Buffer = Buffer.alloc(0),
    offset = 0
  function nextBlock() {
    const nonce = Buffer.alloc(8)
    nonce.writeBigUInt64BE(counter++)
    block = createHash('sha256').update(key).update(nonce).digest()
    offset = 0
  }
  if (byteOffset !== undefined) {
    if (typeof byteOffset !== 'string' || !/^(?:0|[1-9]\d{0,20})$/.test(byteOffset))
      throw Error('INVALID_PRNG_BYTE_OFFSET')
    const position = BigInt(byteOffset)
    if (position > (1n << 64n) * 32n) throw Error('INVALID_PRNG_BYTE_OFFSET')
    counter = position / 32n
    const partial = Number(position % 32n)
    if (partial) {
      nextBlock()
      offset = partial
    }
  }
  // The key is reconstructed from the pinned input. A partial block can be
  // regenerated directly without reading any preceding block.
  function position() {
    return (counter * 32n - BigInt(block.length - offset)).toString()
  }
  function fill(target: Uint8Array) {
    for (let at = 0; at < target.length; ) {
      if (offset === block.length) nextBlock()
      const size = Math.min(target.length - at, block.length - offset)
      target.set(block.subarray(offset, offset + size), at)
      at += size
      offset += size
    }
    return target
  }
  const word = Buffer.alloc(4)
  function uint32() {
    fill(word)
    return word.readUInt32BE()
  }
  function below(bound: number) {
    if (!Number.isSafeInteger(bound) || bound < 1 || bound > 0x100000000)
      throw Error('INVALID_PRNG_BOUND')
    const limit = Math.floor(0x100000000 / bound) * bound
    let v = uint32()
    while (v >= limit) v = uint32()
    return v % bound
  }
  return { fill, below, position, openUnit: () => (uint32() + 0.5) / 0x100000000 }
}

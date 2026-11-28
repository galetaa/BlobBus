import { visit } from 'jsonc-parser'

// JSON.parse keeps the last duplicate key. Inspect decoded property names first,
// including escaped spellings, then let JSON.parse enforce the JSON grammar.
export function parseExactJson(bytes: Uint8Array, limit: number): unknown {
  if (
    bytes.length > limit ||
    (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
  ) {
    throw new RangeError('Invalid JSON byte representation')
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const stack: (Set<string> | null)[] = []
  function enter(keys: Set<string> | null) {
    if (stack.length >= 64) throw new RangeError('JSON exceeds maximum depth')
    stack.push(keys)
  }
  visit(
    text,
    {
      onError() {
        throw new SyntaxError('Invalid JSON')
      },
      onObjectBegin() {
        enter(new Set())
      },
      onArrayBegin() {
        enter(null)
      },
      onObjectEnd() {
        stack.pop()
      },
      onArrayEnd() {
        stack.pop()
      },
      onObjectProperty(key) {
        const keys = stack.at(-1)
        if (!keys || keys.has(key))
          throw new SyntaxError('Duplicate JSON member')
        keys.add(key)
      },
      onLiteralValue(value) {
        if (typeof value === 'number' && !Number.isFinite(value))
          throw new RangeError('Nonfinite number')
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  )
  return JSON.parse(text)
}

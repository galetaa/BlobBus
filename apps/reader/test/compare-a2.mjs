// Offline cross-check of public publisher and reader evidence.
import { readFileSync } from 'node:fs'
import process from 'node:process'
import console from 'node:console'
import { compareA2 } from './a2-proof.mjs'
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const [publisher, direct, repeat] = process.argv.slice(2)
console.log(
  JSON.stringify(
    compareA2(read(publisher), read(direct), repeat ? read(repeat) : undefined),
  ),
)

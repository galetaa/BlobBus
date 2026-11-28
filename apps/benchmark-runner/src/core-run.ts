import { createHash } from 'node:crypto'
import {
  closeSync,
  openSync,
  writeSync,
  fsyncSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { calibration } from './calibration.js'
import { cohort } from './cohort.js'
import { coreModel } from './core-model.js'
import { CoreReplay } from './core-replay.js'
import { digest, study } from './plan.js'

export const json = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x))
function fingerprint() {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const sha = createHash('sha256')
  for (const dir of [
    'apps/benchmark-runner',
    'packages/chain',
    'packages/config',
    'packages/protocol',
    'packages/scheduler',
  ]) {
    const base = join(root, dir, 'dist')
    for (const name of readdirSync(base, { recursive: true, encoding: 'utf8' })
      .filter((n) => n.endsWith('.js'))
      .sort())
      sha.update(
        dir + '/' + name + '\0' + digest(readFileSync(join(base, name))) + '\n',
      )
  }
  return {
    runtimeSha256: sha.digest('hex'),
    lockfileSha256: digest(readFileSync(join(root, 'pnpm-lock.yaml'))),
    node: process.version,
  }
}
class Journal {
  private fd: number
  private pending: Buffer[] = []
  private length = 0
  private count = 0
  private readonly raw = createHash('sha256')
  private readonly zipped = createHash('sha256')
  constructor(
    private readonly file: string,
    dir: string,
  ) {
    this.fd = openSync(join(dir, file), 'wx', 0o600)
  }
  row(value: unknown) {
    const bytes = Buffer.from(json(value) + '\n')
    this.raw.update(bytes)
    this.count++
    this.pending.push(bytes)
    this.length += bytes.length
    if (this.length >= 131072) this.flush()
  }
  private flush() {
    if (!this.pending.length) return
    const bytes = gzipSync(Buffer.concat(this.pending, this.length))
    let pos = 0
    while (pos < bytes.length)
      pos += writeSync(this.fd, bytes, pos, bytes.length - pos)
    this.zipped.update(bytes)
    this.pending = []
    this.length = 0
  }
  close() {
    if (this.fd !== -1) {
      try {
        this.flush()
        fsyncSync(this.fd)
      } finally {
        closeSync(this.fd)
        this.fd = -1
      }
    }
  }
  finish() {
    this.close()
    return {
      file: this.file,
      lines: this.count,
      sha256: this.zipped.digest('hex'),
      rawSha256: this.raw.digest('hex'),
    }
  }
}
function publish(dir: string, file: string, body: unknown) {
  const temp = join(dir, file + '.tmp')
  writeFileSync(temp, json(body) + '\n', {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  })
  renameSync(temp, join(dir, file))
}
export async function runCore(args: string[]) {
  const [scenario, seedText, content, fee, preset, out] = args
  const plan = study(),
    model = coreModel()
  const row = plan.core.find((r) => r.id === scenario),
    seed = Number(seedText)
  const grid = preset === 'training-grid'
  const presets =
    grid || preset === 'paired'
      ? plan.presets
      : plan.presets.filter((p) => p === preset)
  if (
    args.length !== 6 ||
    !row ||
    (grid && !plan.seeds.training.includes(seed)) ||
    String(seed) !== seedText ||
    !Object.values(plan.seeds).flat().includes(seed) ||
    !['pseudorandom', 'zero80'].includes(content ?? '') ||
    !fee ||
    !out ||
    !presets.length
  )
    throw Error(
      'Usage: bench -- run core SCENARIO SEED pseudorandom|zero80 FEE_PROFILE paired|training-grid|PRESET NEW_DIRECTORY',
    )
  const trace = plan.trace(fee)
  const gas = await calibration(),
    fixed = BigInt(gas.blobExecutionGas)
  const configurations = presets.flatMap((preset) =>
    (grid
      ? plan.configurations(preset)
      : [{ timeoutMs: null, fillBasisPoints: null }]
    ).map(({ timeoutMs, fillBasisPoints }) => ({
      preset,
      timeoutMs,
      fillBasisPoints,
      journal: grid
        ? [preset, timeoutMs ?? 'fixed', fillBasisPoints ?? 'fixed'].join('.')
        : preset,
    })),
  )
  const manifest = {
    ...(grid ? { mode: 'training-grid', configurations } : {}),
    version: model.version,
    source: model.series,
    ...fingerprint(),
    modelSha256: model.sha256,
    designSha256: plan.freezeSha256,
    traceSha256: plan.traceHashes[fee],
    calibrationSha256: digest(json(gas)),
    blobExecutionGas: gas.blobExecutionGas,
    scenario,
    seed,
    content,
    fee,
    presets,
    resources: plan.resources,
    horizonMs: plan.censorAtMs,
  }
  const dir = resolve(out)
  mkdirSync(dir, { mode: 0o700 })
  const files: Journal[] = []
  try {
    publish(dir, 'manifest.json', manifest)
    const journal = (name: string) => {
      const j = new Journal(name + '.jsonl.gz', dir)
      files.push(j)
      return j
    }
    const input = journal('cohort')
    const engines = new Map<string, CoreReplay>()
    let inputDigest = '',
      offered = 0
    for await (const entry of cohort(
      row,
      seed,
      content as 'pseudorandom' | 'zero80',
      plan.version,
      plan.timeline.warmup + plan.timeline.steady,
      {
        onVerifiedOffer(e, t) {
          for (const engine of engines.values()) engine.offer(e, t)
        },
      },
    )) {
      input.row(entry)
      if (entry.kind === 'manifest') {
        const producers = entry.application.allowedProducerEpochs.map(
          (g) => g.producer,
        )
        for (const config of configurations) {
          const target = journal(config.journal)
          engines.set(
            config.journal,
            new CoreReplay(
              plan,
              model,
              trace,
              config.preset,
              producers,
              row.producerWeights ?? [1],
              fixed,
              (kind, item) => target.row({ kind, ...item }),
              {
                ...(config.timeoutMs !== null && {
                  timeoutMs: config.timeoutMs,
                }),
                ...(config.fillBasisPoints !== null && {
                  fillBasisPoints: config.fillBasisPoints,
                }),
              },
            ),
          )
        }
      }
      if (entry.kind === 'complete') {
        inputDigest = entry.offeredRowsSha256
        offered = entry.offered
      }
    }
    if (!inputDigest || engines.size !== configurations.length)
      throw Error('INCOMPLETE_SIMULATION_INPUT')
    const results = configurations.map((config) => ({
      preset: config.preset,
      ...(grid && { configuration: config }),
      ...engines.get(config.journal)!.finish(),
    }))
    for (const r of results)
      if (r.warmup.offered + r.steady.offered !== offered)
        throw Error('OFFER_COUNT_MISMATCH')
    const result = {
      status: 'COMPLETED',
      source: model.series,
      manifestSha256: digest(readFileSync(join(dir, 'manifest.json'))),
      inputDigest,
      offered,
      files: files.map((x) => x.finish()),
      results,
    }
    publish(dir, 'result.json', result)
    return {
      directory: dir,
      resultSha256: digest(readFileSync(join(dir, 'result.json'))),
      offered,
      results,
    }
  } catch (e) {
    for (const f of files) f.close()
    publish(dir, 'failure.json', { status: 'FAILED' })
    throw e
  }
}

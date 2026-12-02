import { readFileSync, statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { digest, study } from './plan.js'
import type { Preset } from './presets.js'

export interface SelectionSource { file: string; sha256: string }
export interface CoreConfiguration {
  preset: Preset
  timeoutMs: number | null
  fillBasisPoints: number | null
  journal: string
}
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const setting = z.strictObject({
  timeoutMs: z.number().int().positive().nullable(),
  fillBasisPoints: z.number().int().positive().max(10000).nullable(),
})
const selection = z.object({
  kind: z.literal('TRAINING_SELECTION'),
  cell: z.record(z.string(), z.unknown()),
  inputs: z.array(z.object({
    seed: z.number().int(), manifestSha256: hash,
    resultSha256: hash, offeredRowsSha256: hash,
  })),
  selectionCodeSha256: hash,
  policies: z.record(z.string(), z.object({ default: setting, selected: setting })),
})

// The independently verified training release is supplied with an external pin.
// Its exact bytes are copied into each held-out run, so replay needs no original
// filesystem location. A selected arm can never tune on its held-out seed.
export function selectedConfigurations(
  source: SelectionSource,
  manifest: Record<string, unknown>,
  plan: ReturnType<typeof study>,
) {
  if (!/^[a-f0-9]{64}$/.test(source.sha256)) throw Error('INVALID_SELECTION_PIN')
  const stat = statSync(source.file)
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024)
    throw Error('TRAINING_SELECTION_TOO_LARGE')
  const bytes = readFileSync(source.file)
  if (digest(bytes) !== source.sha256) throw Error('TRAINING_SELECTION_CHECKSUM_MISMATCH')
  const data = selection.parse(JSON.parse(bytes.toString('utf8')))
  const cell = { ...manifest }
  delete cell.seed
  if (!isDeepStrictEqual(cell, data.cell)) throw Error('TRAINING_SELECTION_CONTEXT_MISMATCH')
  if (!plan.seeds['held-out'].includes(Number(manifest.seed)) ||
      !isDeepStrictEqual(data.inputs.map((r) => r.seed), plan.seeds.training))
    throw Error('TRAINING_HELDOUT_SPLIT_MISMATCH')
  if (!isDeepStrictEqual(Object.keys(data.policies).sort(), [...plan.presets].sort()))
    throw Error('TRAINING_SELECTION_PRESETS_MISMATCH')
  const configurations: CoreConfiguration[] = []
  const arms: Record<string, { default: string; selected: string }> = {}
  for (const preset of plan.presets) {
    const policy = data.policies[preset]!
    const legal = plan.configurations(preset)
    const defaults = {
      timeoutMs: legal.some((s) => s.timeoutMs !== null) ? 60000 : null,
      fillBasisPoints: legal.some((s) => s.fillBasisPoints !== null) ? 7500 : null,
    }
    if (!isDeepStrictEqual(policy.default, defaults) ||
        !legal.some((s) => isDeepStrictEqual(s, policy.selected)))
      throw Error('TRAINING_SELECTION_OUTSIDE_FROZEN_GRID')
    configurations.push({ preset, ...defaults, journal: preset })
    const selectedJournal = isDeepStrictEqual(defaults, policy.selected)
      ? preset : preset + '.selected'
    if (selectedJournal !== preset)
      configurations.push({ preset, ...policy.selected, journal: selectedJournal })
    arms[preset] = { default: preset, selected: selectedJournal }
  }
  return {
    bytes, configurations, arms,
    binding: {
      selectionVersion: 'bb1-selected-settings-v1' as const,
      selectionSha256: source.sha256,
      selectionCodeSha256: data.selectionCodeSha256,
      trainingInputs: data.inputs,
    },
  }
}

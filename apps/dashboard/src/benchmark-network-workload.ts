import { prepareNetworkWorkload as generate } from '../../benchmark-runner/dist/network-workload.js'
import { researchNetworkWorkload } from './benchmark-network-config.js'

// Input generation lives with the pinned research tools. The private network
// boundary validates the resulting envelope before it can reach an adapter.
export async function prepareNetworkWorkload(scenario: string, seed: number, chainId: string, registry: string) {
  const result = await generate(scenario, seed, chainId, registry)
  return { ...result, workload: researchNetworkWorkload.parse(result.workload) }
}

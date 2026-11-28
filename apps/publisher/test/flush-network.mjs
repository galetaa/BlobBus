// Fixed execution-layer responses. The ordinary fee estimator, codec, queue
// selection, KZG and PostgreSQL reservation paths still run in these tests.
import assert from 'node:assert/strict'
export function flushNetwork(manifest) {
  const payer = '0x' + '34'.repeat(20)
  const head = {
    number: '0x1',
    hash: '0x' + '63'.repeat(32),
    baseFeePerGas: '0x2',
    gasLimit: '0x1c9c380',
  }
  return {
    payer,
    sourceId: 'flush-fixture',
    fees: {
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
      maxFeePerBlobGas: 10n,
      maxGasLimit: 30000000n,
      gasMarginBps: 11000n,
    },
    checkDeployment: async () => {},
    sign: () => assert.fail('Unexpected signing during flush qualification'),
    async rpc(method) {
      switch (method) {
        case 'eth_blockNumber':
          return head.number
        case 'eth_chainId':
          return '0x' + manifest.domain.chainId.toString(16)
        case 'eth_getTransactionCount':
          return '0x0'
        case 'eth_estimateGas':
          return '0xc350'
        case 'eth_getBalance':
          return '0x1000000000'
        case 'eth_getBlockByNumber':
          return head
        case 'eth_feeHistory':
          return { oldestBlock: head.number, baseFeePerBlobGas: ['0x1', '0x1'] }
        default:
          assert.fail('Unexpected RPC method ' + method)
      }
    },
  }
}

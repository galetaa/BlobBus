import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { readBounded } from '@blobbus/config/files'
import { study } from '../../benchmark-runner/dist/plan.js'

const sha = z.string().regex(/^[a-f0-9]{64}$/), hash = z.string().regex(/^0x[a-f0-9]{64}$/)
const quantity = z.string().regex(/^0x(?:0|[1-9a-f][a-f0-9]{0,63})$/)
const file = z.string().refine(isAbsolute), port = z.number().int().min(1024).max(65535)
const local = (value: string) => {
  const u = new URL(value)
  if (!['http:', 'https:'].includes(u.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
      || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw Error('FAULT_CONTROLLER_REQUIRES_LOOPBACK_ORIGIN')
  return u
}
export const networkFaultConfiguration = z.strictObject({
  version: z.literal('bb1-local-network-faults-v1'), scope: z.literal('LOCAL_DISPOSABLE_RESEARCH'),
  isolated: z.literal(true), disposable: z.literal(true), scenario: z.literal('W7-outages'),
  chainId: z.string().regex(/^[1-9][0-9]*$/).refine(v => v !== '1'), genesisHash: hash,
  consensusGenesisValidatorsRoot: hash, elUpstreamFile: file, clUpstreamFile: file, archiveUpstreamFile: file,
  elProxyPort: port, archiveProxyPort: port,
  reorg: z.strictObject({ executable: file, executableSha256: sha, args: z.array(z.string().max(4096)).max(32),
    timeoutMs: z.number().int().min(1000).max(90000).default(60000) }),
}).refine(c => c.elProxyPort !== c.archiveProxyPort)
export type NetworkFaultConfiguration = z.infer<typeof networkFaultConfiguration>
export interface NetworkFaultEvidence { required: boolean; verified: boolean; observations: unknown[] }
export interface NetworkFaultController {
  readonly elProxyOrigin: string
  readonly archiveProxyOrigin: string
  readonly configSha256: string
  activate(runId: string, createdAt: string): Promise<void>
  evidence(): Promise<NetworkFaultEvidence>
  close(): Promise<void>
}
const digest = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex')
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, value]) => [k, canonical(value)]))
  return v
}
const encode = (v: unknown) => JSON.stringify(canonical(v))
const blockSchema = z.object({ hash, parentHash: hash, number: quantity })
type Block = z.infer<typeof blockSchema>
interface Anchor { head: Block; finalized: Block; consensusFinalizedHash: string }
export interface ReorgProof { before: Anchor; after: Anchor; oldHeight: Block; oldParent: Block; oldFinalized: Block }

// Depth one is proved against canonical EL blocks and the CL finality anchor.
// A command's exit status alone is never accepted as evidence of a reorg.
export function verifyPreFinalReorg(proof: ReorgProof) {
  const { before, after, oldHeight, oldParent, oldFinalized } = proof
  for (const b of [before.head, before.finalized, after.head, after.finalized, oldHeight, oldParent, oldFinalized]) blockSchema.parse(b)
  if (BigInt(before.head.number) <= BigInt(before.finalized.number) ||
      oldHeight.number !== before.head.number || oldHeight.hash === before.head.hash ||
      oldParent.hash !== before.head.parentHash || BigInt(oldParent.number) + 1n !== BigInt(before.head.number) ||
      oldHeight.parentHash !== oldParent.hash || oldFinalized.hash !== before.finalized.hash ||
      oldFinalized.number !== before.finalized.number || BigInt(after.head.number) < BigInt(before.head.number) ||
      BigInt(after.finalized.number) < BigInt(before.finalized.number) ||
      before.consensusFinalizedHash !== before.finalized.hash || after.consensusFinalizedHash !== after.finalized.hash)
    throw Error('NETWORK_PRE_FINAL_REORG_NOT_PROVED')
  return true
}

export function auditNetworkFaultEvidence(evidence: NetworkFaultEvidence, run: { runId: string; createdAt: string }) {
  if (!evidence.required || !evidence.observations.length) return false
  const header = z.object({ controller: z.literal('bb1-local-network-faults-v1'), configSha256: sha,
    clock: z.enum(['WALL_CLOCK', 'TEST_CLOCK']), error: z.string().nullable() }).parse(evidence.observations[0])
  const facts = new Map<string, Record<string, unknown>>()
  let previous = '0'.repeat(64), next = 1
  for (const item of evidence.observations.slice(1)) {
    const row = z.object({ sequence: z.number().int().positive(), sha256: sha, evidence: z.record(z.string(), z.unknown()) }).parse(item)
    if (row.sequence !== next || row.sha256 !== digest(`${next}/${previous}/${encode(row.evidence)}`)) throw Error('NETWORK_FAULT_EVIDENCE_CHECKSUM_MISMATCH')
    const kind = z.string().parse(row.evidence.kind)
    if (kind !== 'SEND_RESPONSE_DROPPED' && facts.has(kind)) throw Error('NETWORK_FAULT_FACT_DUPLICATE')
    if (!facts.has(kind)) facts.set(kind, row.evidence)
    previous = row.sha256; next++
  }
  const required = ['ACTIVATED', 'RPC_UNAVAILABLE_OBSERVED', 'RPC_RECOVERED', 'ACCEPTED_SEND_RESPONSE_DROPPED',
    'SEND_RESPONSE_RECOVERED', 'ARCHIVE_UNAVAILABLE_OBSERVED', 'ARCHIVE_RECOVERED', 'REORG_STARTED', 'PRE_FINAL_REORG_VERIFIED']
  if (header.clock !== 'WALL_CLOCK' || header.error || !required.every(key => facts.has(key))) return false
  const activation = facts.get('ACTIVATED')!
  if (activation.runId !== run.runId || activation.startedAt !== run.createdAt || activation.clock !== 'WALL_CLOCK' ||
      activation.scheduleSha256 !== digest(encode(study().availability.faults))) throw Error('NETWORK_FAULT_ACTIVATION_MISMATCH')
  for (const [kind, lo, hi] of [
    ['RPC_UNAVAILABLE_OBSERVED', 240000, 300000], ['RPC_RECOVERED', 300000, 2520001],
    ['ACCEPTED_SEND_RESPONSE_DROPPED', 480000, 510000], ['SEND_RESPONSE_RECOVERED', 510000, 2520001],
    ['ARCHIVE_UNAVAILABLE_OBSERVED', 720000, 840000], ['ARCHIVE_RECOVERED', 840000, 2520001],
    ['REORG_STARTED', 960000, 962001], ['PRE_FINAL_REORG_VERIFIED', 960000, 2520001],
  ] as const) {
    const at = facts.get(kind)!.elapsedMs
    if (typeof at !== 'number' || at < lo || at >= hi) throw Error('NETWORK_FAULT_TIMING_MISMATCH')
  }
  const dropped = evidence.observations.slice(1).some(item => {
    const value = (item as { evidence: Record<string, unknown> }).evidence
    return value.kind === 'SEND_RESPONSE_DROPPED' && value.forwarded === true && value.upstreamStatus === 200 && value.upstreamAccepted === true && hash.safeParse(value.transactionHash).success
  })
  if (!dropped) return false
  verifyPreFinalReorg(facts.get('PRE_FINAL_REORG_VERIFIED')!.proof as ReorgProof)
  return true
}

class FaultJournal {
  private readonly db: DatabaseSync
  constructor(directory: string, configSha256: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, 'fault-evidence.sqlite')
    try { writeFileSync(path, '', { flag: 'wx', mode: 0o600 }) }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST')) throw e }
    this.db = new DatabaseSync(path)
    try {
    this.db.exec(`PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY CHECK(id=1), config_sha TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS binding(id INTEGER PRIMARY KEY CHECK(id=1), run_id TEXT NOT NULL, started_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS facts(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observations(id INTEGER PRIMARY KEY, previous_sha TEXT NOT NULL, value TEXT NOT NULL, sha TEXT NOT NULL);`)
    const old = this.db.prepare('SELECT config_sha FROM identity WHERE id=1').get()
    if (old && old.config_sha !== configSha256) throw Error('NETWORK_FAULT_CONFIGURATION_CHANGED')
    if (!old) this.db.prepare('INSERT INTO identity VALUES(1,?)').run(configSha256)
    this.observations() // Reject altered durable evidence before serving traffic.
    } catch (error) { this.db.close(); throw error }
  }
  binding() { return this.db.prepare('SELECT run_id, started_at FROM binding WHERE id=1').get() as { run_id: string; started_at: number } | undefined }
  bind(runId: string, startedAt: number) {
    const old = this.binding()
    if (old && (old.run_id !== runId || old.started_at !== startedAt)) throw Error('NETWORK_FAULT_RUN_CHANGED')
    if (!old) this.db.prepare('INSERT INTO binding VALUES(1,?,?)').run(runId, startedAt)
  }
  has(key: string) { return !!this.db.prepare('SELECT 1 FROM facts WHERE key=?').get(key) }
  fact(key: string, value: unknown) {
    if (this.has(key)) return
    this.append({ kind: key, ...(value && typeof value === 'object' ? value : { value }) }, key)
  }
  append(value: unknown, fact?: string) {
    const previous = this.db.prepare('SELECT id,sha FROM observations ORDER BY id DESC LIMIT 1').get()
    const id = Number(previous?.id ?? 0) + 1, previousSha = String(previous?.sha ?? '0'.repeat(64)), bytes = encode(value)
    if (id > 100000) throw Error('NETWORK_FAULT_EVIDENCE_LIMIT')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO observations VALUES(?,?,?,?)').run(id, previousSha, bytes, digest(`${id}/${previousSha}/${bytes}`))
      if (fact) this.db.prepare('INSERT INTO facts VALUES(?,?)').run(fact, bytes)
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  observations() {
    let previous = '0'.repeat(64), expected = 1
    const output: unknown[] = []
    for (const row of this.db.prepare('SELECT * FROM observations ORDER BY id').all()) {
      if (row.id !== expected || row.previous_sha !== previous || row.sha !== digest(`${expected}/${previous}/${row.value}`))
        throw Error('NETWORK_FAULT_EVIDENCE_CHECKSUM_MISMATCH')
      output.push({ sequence: expected++, sha256: row.sha, evidence: JSON.parse(String(row.value)) }); previous = String(row.sha)
    }
    const recorded = new Set(output.map(item => encode((item as { evidence: unknown }).evidence)))
    for (const fact of this.db.prepare('SELECT key,value FROM facts').all()) {
      const value = JSON.parse(String(fact.value)) as { kind?: unknown }
      if (value.kind !== fact.key || !recorded.has(encode(value))) throw Error('NETWORK_FAULT_FACT_MISMATCH')
    }
    return output
  }
  close() { this.db.close() }
}

function pinnedExecutable(c: NetworkFaultConfiguration) {
  if (!statSync(c.reorg.executable).isFile() || digest(readBounded(c.reorg.executable, 32 * 1024 * 1024)) !== c.reorg.executableSha256)
    throw Error('NETWORK_REORG_EXECUTABLE_PIN_MISMATCH')
}
export async function inspectNetworkFaultConfiguration(input: unknown) {
  const c = networkFaultConfiguration.parse(input)
  for (const f of [c.elUpstreamFile, c.clUpstreamFile, c.archiveUpstreamFile]) local(readBounded(f, 8192).toString('utf8').trim())
  pinnedExecutable(c)
  await access(c.reorg.executable, constants.X_OK)
  return c
}

// The only test seam is the clock. Production callers use Date.now; injected
// clocks are tagged TEST_CLOCK and cannot yield qualified network evidence.
export class DisposableNetworkFaultController implements NetworkFaultController {
  readonly elProxyOrigin: string
  readonly archiveProxyOrigin: string
  readonly configSha256: string
  private readonly journal: FaultJournal
  private readonly upstream: { el: URL; cl: URL; archive: URL }
  private readonly servers: Server[] = []
  private timer?: ReturnType<typeof setInterval>
  private reorgTask?: Promise<void>
  private closed = false
  private error: string | null = null
  private constructor(private readonly config: NetworkFaultConfiguration, directory: string,
    private readonly now: () => number, private readonly testClock: boolean) {
    this.elProxyOrigin = `http://127.0.0.1:${config.elProxyPort}`
    this.archiveProxyOrigin = `http://127.0.0.1:${config.archiveProxyPort}`
    this.upstream = { el: local(readBounded(config.elUpstreamFile, 8192).toString('utf8').trim()),
      cl: local(readBounded(config.clUpstreamFile, 8192).toString('utf8').trim()),
      archive: local(readBounded(config.archiveUpstreamFile, 8192).toString('utf8').trim()) }
    this.configSha256 = digest(encode({ config, upstreamOrigins: Object.fromEntries(Object.entries(this.upstream).map(([k, v]) => [k, v.origin])) }))
    if ([this.elProxyOrigin, this.archiveProxyOrigin].some(origin => Object.values(this.upstream).some(u => u.origin === origin))) throw Error('NETWORK_FAULT_PROXY_LOOP')
    this.journal = new FaultJournal(directory, this.configSha256)
  }
  static async open(input: unknown, directory: string, testOptions?: { now: () => number }) {
    const config = await inspectNetworkFaultConfiguration(input)
    const controller = new DisposableNetworkFaultController(config, directory, testOptions?.now ?? Date.now, !!testOptions)
    try {
      // Assert the checked-in schedule is unchanged before activating a hook.
      const expected = [
        { atMs: 240000, durationMs: 60000, kind: 'rpc-unavailable' },
        { atMs: 480000, durationMs: 30000, kind: 'lost-response' },
        { atMs: 720000, durationMs: 120000, kind: 'archive-unavailable' },
        { atMs: 960000, depth: 1, kind: 'pre-final-reorg' },
      ]
      if (encode(study().availability.faults) !== encode(expected)) throw Error('NETWORK_FAULT_SCHEDULE_DRIFT')
      for (const [kind, portNumber] of [['el', config.elProxyPort], ['archive', config.archiveProxyPort]] as const) {
        const server = createServer((request, response) => {
          void controller.proxy(kind, request, response).catch(() => {
            if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain' })
            response.end('NETWORK_RESEARCH_PROXY_UNAVAILABLE')
          })
        })
        server.requestTimeout = 30000
        server.headersTimeout = 10000
        controller.servers.push(server)
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(portNumber, '127.0.0.1', resolve) })
      }
      return controller
    } catch (e) { await controller.close(); throw e }
  }
  private elapsed() { const b = this.journal.binding(); return b ? this.now() - b.started_at : null }
  async activate(runId: string, createdAt: string) {
    z.uuid().parse(runId)
    const start = Date.parse(createdAt)
    if (!Number.isSafeInteger(start) || start > this.now() + 1000) throw Error('NETWORK_FAULT_START_INVALID')
    this.journal.bind(runId, start)
    this.journal.fact('ACTIVATED', { runId, startedAt: createdAt, clock: this.testClock ? 'TEST_CLOCK' : 'WALL_CLOCK', scheduleSha256: digest(encode(study().availability.faults)) })
    await this.tick()
    if (!this.timer) { this.timer = setInterval(() => { void this.tick().catch(() => { this.error = 'NETWORK_FAULT_TIMER_FAILED' }) }, 250); this.timer.unref() }
  }
  private async proxy(kind: 'el' | 'archive', request: IncomingMessage, response: ServerResponse) {
    const elapsed = this.elapsed(), at = this.now()
    if (this.closed || this.error) throw Error('NETWORK_FAULT_CONTROLLER_UNAVAILABLE')
    const unavailable = elapsed !== null && (kind === 'el' && elapsed >= 240000 && elapsed < 300000 || kind === 'archive' && elapsed >= 720000 && elapsed < 840000)
    if (unavailable) {
      request.resume()
      this.journal.fact(kind === 'el' ? 'RPC_UNAVAILABLE_OBSERVED' : 'ARCHIVE_UNAVAILABLE_OBSERVED', { elapsedMs: elapsed, at, status: 503 })
      response.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '1' }); response.end('PREREGISTERED_RESEARCH_OUTAGE'); return
    }
    const chunks: Buffer[] = []; let length = 0
    for await (const chunk of request) {
      const bytes = Buffer.from(chunk); length += bytes.length
      if (length > 4 * 1024 * 1024) { response.writeHead(413); response.end(); return }
      chunks.push(bytes)
    }
    const body = Buffer.concat(chunks)
    let send = false
    if (kind === 'el') {
      const rpc = z.object({ jsonrpc: z.literal('2.0'), method: z.string().max(128), params: z.array(z.unknown()), id: z.union([z.number(), z.string(), z.null()]) }).safeParse(JSON.parse(body.toString('utf8')))
      if (!rpc.success) { response.writeHead(400); response.end('SINGLE_JSON_RPC_REQUIRED'); return }
      send = rpc.data.method === 'eth_sendRawTransaction'
    }
    const drop = kind === 'el' && send && elapsed !== null && elapsed >= 480000 && elapsed < 510000
    const upstream = this.upstream[kind]
    const target = new URL(request.url ?? '/', upstream)
    if (target.origin !== upstream.origin) throw Error('NETWORK_FAULT_PROXY_TARGET_CHANGED')
    const headers = { ...request.headers, connection: 'close' }
    delete headers['transfer-encoding']
    const result = await new Promise<{ status: number; headers: IncomingMessage['headers']; bytes: Buffer }>((resolve, reject) => {
      const call = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, { method: request.method, headers, timeout: 10000 }, reply => {
        const parts: Buffer[] = []; let size = 0
        reply.on('data', chunk => { const part = Buffer.from(chunk); size += part.length; if (size > 32 * 1024 * 1024) call.destroy(Error('NETWORK_FAULT_PROXY_RESPONSE_LIMIT')); else parts.push(part) })
        reply.once('end', () => resolve({ status: reply.statusCode ?? 502, headers: reply.headers, bytes: Buffer.concat(parts) }))
        reply.once('error', reject)
      })
      call.once('timeout', () => call.destroy(Error('NETWORK_FAULT_PROXY_TIMEOUT')))
      call.once('error', reject); call.end(body)
    })
    if (drop) {
      const accepted = z.object({ jsonrpc: z.literal('2.0'), result: hash }).safeParse(JSON.parse(result.bytes.toString('utf8')))
      this.journal.append({ kind: 'SEND_RESPONSE_DROPPED', elapsedMs: elapsed, forwarded: true, upstreamStatus: result.status,
        upstreamAccepted: result.status === 200 && accepted.success, requestSha256: digest(body), responseSha256: digest(result.bytes),
        transactionHash: accepted.success ? accepted.data.result : null })
      if (accepted.success && result.status === 200) this.journal.fact('ACCEPTED_SEND_RESPONSE_DROPPED', { elapsedMs: elapsed, transactionHash: accepted.data.result })
      response.destroy(); return
    }
    if (elapsed !== null && result.status >= 200 && result.status < 300) {
      if (kind === 'el' && elapsed >= 300000) this.journal.fact('RPC_RECOVERED', { elapsedMs: elapsed, responseSha256: digest(result.bytes) })
      if (kind === 'el' && send && elapsed >= 510000) this.journal.fact('SEND_RESPONSE_RECOVERED', { elapsedMs: elapsed, responseSha256: digest(result.bytes) })
      if (kind === 'archive' && elapsed >= 840000) this.journal.fact('ARCHIVE_RECOVERED', { elapsedMs: elapsed, responseSha256: digest(result.bytes) })
    }
    response.writeHead(result.status, result.headers); response.end(result.bytes)
  }
  private async json(url: URL, body?: unknown): Promise<unknown> {
    const response = await fetch(url, { method: body ? 'POST' : 'GET', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(10000) })
    if (!response.ok) { await response.body?.cancel(); throw Error('NETWORK_FAULT_SOURCE_UNAVAILABLE') }
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength > 4 * 1024 * 1024) throw Error('NETWORK_FAULT_SOURCE_LIMIT')
    return JSON.parse(Buffer.from(bytes).toString('utf8'))
  }
  private async rpc(method: string, params: unknown[]) {
    const reply = z.object({ jsonrpc: z.literal('2.0'), id: z.literal(1), result: z.unknown() }).parse(await this.json(this.upstream.el, { jsonrpc: '2.0', id: 1, method, params }))
    return reply.result
  }
  private async anchor(): Promise<Anchor> {
    const [chain, genesis, head, finalized, consensus, clGenesis] = await Promise.all([
      this.rpc('eth_chainId', []), this.rpc('eth_getBlockByNumber', ['0x0', false]), this.rpc('eth_getBlockByNumber', ['latest', false]),
      this.rpc('eth_getBlockByNumber', ['finalized', false]), this.json(new URL('/eth/v2/beacon/blocks/finalized', this.upstream.cl)),
      this.json(new URL('/eth/v1/beacon/genesis', this.upstream.cl)),
    ])
    const cl = z.object({ version: z.literal('electra'), execution_optimistic: z.literal(false), data: z.object({ message: z.object({ body: z.object({ execution_payload: z.object({ block_hash: hash, block_number: z.string().regex(/^(0|[1-9][0-9]*)$/) }) }) }) }) }).parse(consensus).data.message.body.execution_payload
    const clRoot = z.object({ data: z.object({ genesis_validators_root: hash }) }).parse(clGenesis).data.genesis_validators_root
    const g = blockSchema.parse(genesis), h = blockSchema.parse(head), f = blockSchema.parse(finalized)
    if (String(BigInt(quantity.parse(chain))) !== this.config.chainId || g.hash !== this.config.genesisHash ||
      clRoot !== this.config.consensusGenesisValidatorsRoot || cl.block_hash !== f.hash || BigInt(cl.block_number) !== BigInt(f.number) || BigInt(f.number) > BigInt(h.number)) throw Error('NETWORK_FAULT_CHAIN_IDENTITY_MISMATCH')
    const canonical = blockSchema.parse(await this.rpc('eth_getBlockByNumber', [f.number, false]))
    if (canonical.hash !== f.hash) throw Error('NETWORK_FAULT_FINALITY_MISMATCH')
    return { head: h, finalized: f, consensusFinalizedHash: cl.block_hash }
  }
  private async tick() {
    const elapsed = this.elapsed()
    if (elapsed === null || elapsed < 960000 || this.reorgTask || this.journal.has('REORG_STARTED') || this.closed) return
    // A missed schedule is a negative result. Resume never creates a new window.
    if (elapsed > 962000) { this.journal.fact('REORG_SCHEDULE_MISSED', { elapsedMs: elapsed }); return }
    this.journal.fact('REORG_STARTED', { elapsedMs: elapsed })
    this.reorgTask = this.reorganize().catch(() => { this.journal.fact('REORG_NOT_VERIFIED', { elapsedMs: this.elapsed() }) })
  }
  private async reorganize() {
    const before = await this.anchor()
    if (BigInt(before.head.number) <= BigInt(before.finalized.number)) throw Error('NETWORK_NO_PREFINAL_HEAD')
    pinnedExecutable(this.config)
    const output = await new Promise<{ exitCode: number | null; outputSha256: string }>((resolve, reject) => {
      const hash = createHash('sha256')
      const child = spawn(this.config.reorg.executable, this.config.reorg.args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, NODE_ENV: 'production', BB_RESEARCH_SCOPE: 'LOCAL_DISPOSABLE_RESEARCH', BB_RESEARCH_CHAIN_ID: this.config.chainId,
          BB_RESEARCH_REORG_DEPTH: '1', BB_RESEARCH_REORG_HEAD: before.head.hash, BB_RESEARCH_REORG_HEAD_NUMBER: before.head.number,
          BB_RESEARCH_FINALIZED_HASH: before.finalized.hash } })
      // Hash command diagnostics; never persist credentials or raw stdout.
      child.stdout.on('data', b => hash.update(b)); child.stderr.on('data', b => hash.update(b))
      const timeout = setTimeout(() => { child.kill('SIGKILL') }, this.config.reorg.timeoutMs)
      child.once('error', e => { clearTimeout(timeout); reject(e) })
      child.once('exit', code => { clearTimeout(timeout); resolve({ exitCode: code, outputSha256: hash.digest('hex') }) })
    })
    this.journal.fact('REORG_COMMAND_FINISHED', output)
    if (output.exitCode !== 0) throw Error('NETWORK_REORG_COMMAND_FAILED')
    const after = await this.anchor()
    const [oldHeight, oldParent, oldFinalized] = await Promise.all([before.head.number, '0x' + (BigInt(before.head.number) - 1n).toString(16), before.finalized.number].map(n => this.rpc('eth_getBlockByNumber', [n, false]).then(blockSchema.parse)))
    const proof: ReorgProof = { before, after, oldHeight: oldHeight!, oldParent: oldParent!, oldFinalized: oldFinalized! }
    verifyPreFinalReorg(proof)
    this.journal.fact('PRE_FINAL_REORG_VERIFIED', { elapsedMs: this.elapsed(), proof })
  }
  async evidence(): Promise<NetworkFaultEvidence> {
    await this.reorgTask
    const required = ['RPC_UNAVAILABLE_OBSERVED', 'RPC_RECOVERED', 'ACCEPTED_SEND_RESPONSE_DROPPED', 'SEND_RESPONSE_RECOVERED',
      'ARCHIVE_UNAVAILABLE_OBSERVED', 'ARCHIVE_RECOVERED', 'PRE_FINAL_REORG_VERIFIED']
    const evidence: NetworkFaultEvidence = { required: true, verified: false,
      observations: [{ controller: 'bb1-local-network-faults-v1', configSha256: this.configSha256, clock: this.testClock ? 'TEST_CLOCK' : 'WALL_CLOCK',
        missing: required.filter(key => !this.journal.has(key)), error: this.error }, ...this.journal.observations()] }
    const binding = this.journal.binding()
    evidence.verified = !!binding && auditNetworkFaultEvidence(evidence, { runId: binding.run_id, createdAt: new Date(binding.started_at).toISOString() })
    return evidence
  }
  async close() {
    if (this.closed) return
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    await this.reorgTask
    await Promise.all(this.servers.map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })))
    this.journal.close()
  }
}

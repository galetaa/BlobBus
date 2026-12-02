import { randomBytes } from 'node:crypto'
import * as argon2 from 'argon2'
import { z } from 'zod'

export class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}
// Keep the exact UTF-8 bytes that Argon2 hashes, including an empty string.
export const password = z.string().refine(s => Buffer.from(s).toString() === s)
export const newPassword = password.refine(s => [...s].length >= 12 && Buffer.byteLength(s) <= 1024)
export const loginName = z
  .string()
  .regex(/^[a-zA-Z0-9._-]{3,64}$/)
  .transform((s) => s.toLowerCase())
export const passwordParameters = {
  algorithm: 'argon2id',
  version: 19,
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
}
const options = {
  type: argon2.argon2id,
  version: 19,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
  hashLength: 32,
} as const
// Only verify PHC strings with the parameters qualified on this installation.
const supported =
  /^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/
export class Passwords {
  private busy = 0
  private constructor(private readonly dummy: string) {}
  static async create() {
    return new Passwords(await argon2.hash(randomBytes(32), options))
  }
  private async limited<T>(run: () => Promise<T>) {
    if (this.busy >= 2) throw new AuthError(429, 'LOGIN_BUSY')
    this.busy++
    try {
      return await run()
    } finally {
      this.busy--
    }
  }
  hash(value: string) {
    password.parse(value)
    return this.limited(() => argon2.hash(value, options))
  }
  async verify(value: string, stored: unknown) {
    const hash =
      typeof stored === 'string' && supported.test(stored) ? stored : this.dummy
    const valid = await this.limited(() => argon2.verify(hash, value))
    return valid && hash !== this.dummy
  }
}

export type Exit = 0 | 2 | 3 | 4 | 5 | 6 | 7
export class Failure extends Error {
  readonly status: Exit
  constructor(status: Exit, code: string) {
    super(code)
    this.status = status
  }
}

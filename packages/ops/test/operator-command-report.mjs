// Successful and partial reports own stdout. On failure, Node may emit native
// module warnings either side of the CLI's single JSON record on stderr.
export function operatorCommandReport({ stdout, stderr }) {
  if (stdout) return JSON.parse(stdout)
  const records = stderr.split('\n').filter(line => line.startsWith('{'))
  if (records.length !== 1) throw Error('EXPECTED_ONE_OPERATOR_FAILURE_REPORT')
  return JSON.parse(records[0])
}

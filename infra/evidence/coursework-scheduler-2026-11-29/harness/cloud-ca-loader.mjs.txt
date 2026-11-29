// Audit environment adapter only. Product sources and assertions are unchanged.
// Original tests used PGHOST both for a Unix socket and its CA directory.
// The isolated audit cluster uses loopback TCP because this host disallows Unix sockets.
const root = 'file:///workspace/scratch/988189d51dc5/audit/project/BlobBus-unlib/';
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url.startsWith(root) && url.slice(root.length).includes('/test/') && url.endsWith('.mjs')) {
    const original = String(result.source);
    const source = original.replaceAll(
      'join(process.env.PGHOST,',
      'join(process.env.BB_AUDIT_PG_RUN_DIR,',
    ).replace(/'(postgresql:\/\/[^']*@localhost)\/postgres\?host='/g,
      "'$1:' + process.env.PGPORT + '/postgres?host='");
    return { ...result, source };
  }
  return result;
}

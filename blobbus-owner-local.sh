#!/bin/bash
# Local-demo first-owner helper. Uses the existing DashboardAuth.bootstrap.
set -euo pipefail
umask 077
if [ "$(node -v)" != "v22.21.1" ]; then
  printf 'NODE_VERSION_MISMATCH: required v22.21.1, current %s\n' "$(node -v)" >&2
  exit 2
fi
if [ ! -f packages/ops/src/storage.ts ] || [ ! -f infra/profiles/local-demo.json ] || [ ! -f apps/dashboard/dist/auth.js ]; then
  echo 'Run from the BlobBus-unlib root after a successful build.' >&2
  exit 2
fi
if [ -n "${BB_CONFIG_FILE:-}" ] || { [ -n "${BB_ENV:-}" ] && [ "$BB_ENV" != local-demo ]; }; then
  echo 'CUSTOM_PROFILE: this helper supports only the standard local-demo fixture. No writes.' >&2
  exit 2
fi
export BB_BOOT_ROOT="$PWD"
run_owner() (
  cd "$BB_BOOT_ROOT/apps/dashboard"
  node --input-type=module - "$1" <<'JS'
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
let pool;
let stage = 'storage';
try {
  const root = process.env.BB_BOOT_ROOT;
  const { storage, verifyRoleFile } = await import(pathToFileURL(join(root, 'packages/ops/src/storage.ts')).href);
  const state = storage('local-demo');
  const dsnFile = await verifyRoleFile(state, 'control');
  stage = 'postgres';
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: readFileSync(dsnFile, 'utf8').trim(), max: 1, connectionTimeoutMillis: 5000 });
  stage = 'schema';
  const { verifyStore } = await import('@blobbus/db/migrations');
  await verifyStore(pool, 'control');
  stage = 'existing-owner';
  const { rows } = await pool.query("SELECT login,status FROM control.users WHERE role='owner' ORDER BY login");
  if (rows.length) {
    console.log(JSON.stringify({ state: 'OWNER_EXISTS', owners: rows }));
    process.exitCode = 10;
  } else if (process.argv[2] === 'status') {
    console.log(JSON.stringify({ state: 'OWNER_NOT_FOUND' }));
  } else if (process.argv[2] === 'create') {
    stage = 'manifest';
    const profileDir = join(root, 'infra/profiles');
    const config = JSON.parse(readFileSync(join(profileDir, 'local-demo.json'), 'utf8'));
    if (config.profile !== 'local-demo' || config.chain.mode !== 'fixture') throw new Error('NOT_LOCAL_FIXTURE');
    const appFile = resolve(profileDir, config.application.manifest);
    const { readApplication } = await import('@blobbus/config/files');
    const manifest = readApplication(appFile, config.application.sha256, resolve(profileDir, config.application.schemas));
    const raw = JSON.parse(readFileSync(appFile, 'utf8'));
    if (raw.appId !== manifest.appId) throw new Error('APP_SCOPE_DENIED');
    stage = 'session-key';
    const key = readFileSync(join(state.directory, 'apps/session.key'), 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('INVALID_SESSION_KEY');
    stage = 'password-module';
    const { Passwords, newPassword } = await import('./dist/password.js');
    stage = 'password-validation';
    const password = readFileSync(process.env.BB_BOOT_PASSWORD_FILE, 'utf8');
    if (!newPassword.safeParse(password).success) throw new Error('INVALID_PASSWORD_LENGTH');
    stage = 'argon2';
    const passwords = await Passwords.create();
    stage = 'bootstrap';
    const { DashboardAuth } = await import('./dist/auth.js');
    const auth = new DashboardAuth(pool, passwords, Buffer.from(key, 'hex'), manifest);
    // Grants are limited to the verified local fixture; no external networks or credentials.
    const ownerId = await auth.bootstrap({
      login: 'local.owner',
      displayName: 'Владелец локального стенда',
      appIds: [manifest.appId],
      scopes: ['jobs:read','jobs:write','jobs:publish','events:read','events:publish','payload:read','deliveries:read','benchmarks:read','benchmarks:import','config:read','scheduler:operate','operations:read'],
      jobGrants: raw.allowedProducerEpochs.map(lane => ({ appId: manifest.appId, producer: lane.producer, producerEpoch: lane.producerEpoch, streamIds: [lane.streamId], serviceClasses: lane.serviceClasses }))
    }, password);
    console.log(JSON.stringify({ state: 'PASSED', login: 'local.owner', ownerId }));
  } else {
    throw new Error('INVALID_MODE');
  }
} catch (error) {
  const safeMessages = ['INVALID_STORAGE_CREDENTIAL','NOT_LOCAL_FIXTURE','APP_SCOPE_DENIED','INVALID_SESSION_KEY','INVALID_PASSWORD_LENGTH','MIGRATION_INCOMPATIBLE','MIGRATION_REQUIRED','MANIFEST_DIGEST_MISMATCH','INVALID_MODE'];
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : safeMessages.includes(error?.message) ? error.message : 'CHECK_FAILED';
  const name = typeof error?.name === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(error.name) ? error.name : 'Error';
  // Do not print error.message, stack, SQL, DSN, secret, or raw Zod input.
  console.error(JSON.stringify({ state: 'FAILED', stage, code, type: name }));
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
}
JS
)
if run_owner status; then
  :
else
  rc=$?
  if [ "$rc" -eq 10 ]; then
    echo 'An owner already exists. No account or password was changed.'
    exit 0
  fi
  exit "$rc"
fi
TMP_DIR="$(mktemp -d)"
trap 'rm -f "$TMP_DIR/password"; rmdir "$TMP_DIR"' EXIT
printf 'Придумай пароль (не менее 12 символов): ' >/dev/tty
IFS= read -rs PASSWORD </dev/tty
printf '\nПовтори пароль: ' >/dev/tty
IFS= read -rs PASSWORD_AGAIN </dev/tty
printf '\n' >/dev/tty
if [ "$PASSWORD" != "$PASSWORD_AGAIN" ]; then
  echo 'Пароли не совпадают. Аккаунт не создан.' >&2
  exit 2
fi
printf '%s' "$PASSWORD" > "$TMP_DIR/password"
unset PASSWORD PASSWORD_AGAIN
export BB_BOOT_PASSWORD_FILE="$TMP_DIR/password"
run_owner create

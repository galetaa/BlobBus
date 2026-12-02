# Native qualification операторских и recovery workflows

**Результат: 11/11 PASS.** Прогон выполнен 30 ноября 2026 года, 04:02:58–04:04:21 UTC. [result.json](qualification-1/result.json) содержит точные команды, длительность каждого процесса, SHA-256 логов и inventory 1 238 файлов исходников и исполняемого runtime. Состав и байты inventory совпали до и после всего прогона: `sourcesUnchangedDuringRun=true`, `changedSources=[]`.

`baseCommit=8405c0ad0c6cf6a053d24757bf0e02199e11b734` обозначает родительский Git commit рабочей копии. Испытуемые, ещё не закоммиченные изменения закреплены **отдельными фактическими файловыми SHA-256**; они не приписываются старому коммиту. Прогон не содержит subset-ветки policy browser и не использует audit loader для пропуска тестов.

## Что действительно проверено

| Проверка | Длительность harness | Основные assertions |
|---|---:|---|
| [Ops typecheck](qualification-1/ops-typecheck.log) | 3.057 s | Strict TypeScript новых операторских, recovery и rebuild модулей |
| [Identity transition](qualification-1/identity-transition.log) | 1.334 s | Offline plan блокирует queued work, SIGNED/UNKNOWN, неполный список account families, другой context и неподтверждённые checkpoint bounds; unit control-response fixture |
| [Producer history replay](qualification-1/producer-history-replay.log) | 0.850 s | Реальный SQLite/ProducerStore replay, signatures, payload/digest, contiguous history, business state и checkpoints; corrupt signatures/projections отклоняются |
| [Native release transition](qualification-1/native-release-transition.log) | 17.206 s | Реальные old/new publisher HTTP и dispatch-tick процессы, pause, encrypted snapshot/restore, additive upgrade, отказ несовместимого rollback, CLI reconcile/resume, alert firing→resolved |
| [Historical ledger restore](qualification-1/historical-ledger-restore.log) | 4.303 s | Publisher20/Reader22 восстанавливаются без изменения старого ledger; дополнительные миграции объявлены явно и применяются после integrity verification |
| [Full requested prefix recovery](qualification-1/full-requested-prefix-recovery.log) | 11.812 s | Полный retained bundle, checkpoint lane/identity/signature/canonical receipt, producer/consumer SQLite state, ACK/localCommitId reconciliation, CAS/idem, потерянная receipt и tamper/finality negatives |
| [Independent Reader rebuild](qualification-1/independent-reader-rebuild.log) | 11.423 s | Новый реальный Reader-only PG под ограниченной ролью, full finalized scan, selected signed prefixes, complete streaming index diff, stopped/deny-all target, role/receipt/integrity negatives |
| [Reader retrieval CAS](qualification-1/reader-retrieval-cas.log) | 0.968 s | Старый Reader22 ledger сохраняется после upgrade; generation precondition, replay/idempotence и stale request отказ |
| [Reader rescan/GAP](qualification-1/reader-finalized-rescan-gap.log) | 1.337 s | Пропущенная publication восстанавливается штатным scan/verify/project pipeline; lease fencing, stable ACK/cursor и finalized contradiction HALT |
| [Reader CLI/BFF auth](qualification-1/reader-cli-bff-auth.log) | 4.551 s | Настоящий CLI → HTTP BFF → Reader → PG, current session/role, CSRF, no-wait/PENDING, operation lookup/idempotence, stale session и viewer отказ |
| [Complete policy browser](qualification-1/policy-browser-complete.log) | 26.287 s | Полный browser сценарий политики с recovery/role-revocation tail и настоящими операторскими командами; без урезания прежнего теста |

Длительности в таблице — время regression-команд в данном окружении. Они не являются production RTO или измерением на нормативном reference host.

Independent Reader отдельно проверяет ошибку резервирования output (`EEXIST`): единственное соединение пула не утекает, следующий запрос проходит и пул завершается. Без `--checkpoint-set` результат имеет `verificationScope=CANONICAL_RANGE_ONLY`, `checkpointComplete=false` и `signedPrefixCompleteness=NOT_VERIFIED`. Проверка конкретных подписанных префиксов имеет отдельный scope `REQUESTED_SIGNED_PREFIXES`. Глобальная полнота producer history ни в одном из этих случаев не утверждается.

## Release rehearsal и конкретная цепочка alert → action

[native-release-transition.json](qualification-1/native-release-transition.json) хранит точные migration ledgers, checksums извлечённых исторических modules, фактические внешние зависимости, IDs операторских intent, неизменный network-bytes SHA и наблюдения alert. Использован сохранённый архив `78ee25a`; его compressed SHA и release manifest SHA проверены перед исполнением. Внешние библиотеки взяты из текущего исправленного dependency tree: изменения относительно старых объявлений — Fastify 5.6.2 → 5.12.8 и Ajv 8.17.1 → 8.18.0. Этот факт не скрывается под утверждением о новой квалификации полного старого выпуска.

Старый publisher сформировал реальный signed calldata attempt. Loopback HTTP peer получил bytes и оборвал ответ; persisted state стал UNKNOWN. Возраст observation 130 секунд задан **явно в disposable fixture** для проверки порога alert; тест не заявляет соответствующее прошедшее wall-clock время. После guarded pause выполнены шифрованный PG backup, самостоятельный isolated restore и additive upgrade. Старый binary отказался запускаться на новой схеме с `MIGRATION_INCOMPATIBLE`; SQL downgrade вернул `MIGRATION_DOWNGRADE_UNSUPPORTED`.

Новый process показал UNKNOWN_NONCE через защищённый production `/metrics` (анонимный запрос получил 401). Реальный CLI создал reconcile intent, обычный worker проверил canonical receipt, затем выполнил guarded resume. Alert перешёл в resolved. Сохранены family/event/transaction IDs, signed bytes, account nonce 0 и nextNonce 1, старые budget ledger entries и идемпотентные operation receipts. Всего observed `sendCalls=1`; actual fixture gas debit — 63 000 wei. Это единая конкретная native цепочка BB-055/059, а не полный production fault/alert campaign.

## Окружение и границы результата

Node 22.21.1, pnpm 10.18.3, PostgreSQL 17.12; private loopback TCP/SCRAM fixture для каждой интеграции. Chromium 143.0.7499.0 — фактически использованный browser, **не** pinned Playwright browser release gate. Restored/rebuilt PG targets остановлены, HBA запрещает доступ, временные credentials не сохраняются.

Chain observations в recovery/rebuild/release tests поступают из явно заданных HTTP fixtures. Docker deployment, remote provider/current two-device endpoint qualification, живой Ethereum cutover, MinIO fault campaign, reference-host RPO/RTO, production activation и независимая подписанная G0–G8 приёмка этим результатом не подтверждаются. Полные retained backup и prefix verification не разрешают автоматически активировать восстановленный sender; nonce/finality и внешние эффекты требуют своих проверок.

## Повторение

Сначала собрать workspace и production dashboard, затем остановить изменения source/runtime на время проверки:

```sh
BB_CHROMIUM_PATH=/path/to/chromium \
python3 -B scripts/test/ops-qualification.py \
  --transport tcp --output /new/private/qualification-directory
```

Для Unix fixture используйте `--transport unix`. Каталог результата должен быть новым. Исходники harness: [ops-qualification.py](../../../scripts/test/ops-qualification.py); подробные команды: [OPERATOR_CLI.md](../../../docs/operations/OPERATOR_CLI.md), [READER_RECOVERY.md](../../../docs/operations/READER_RECOVERY.md), [RELEASE_TRANSITION.md](../../../docs/operations/RELEASE_TRANSITION.md). [SHA256SUMS](SHA256SUMS) проверяет этот README и весь сохранённый набор qualification-1.

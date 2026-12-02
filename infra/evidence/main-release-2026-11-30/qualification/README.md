# Чистая сборка и установка кандидата c0f64e49

Дата наблюдений: 30 ноября 2026 UTC. Локальная автоматизированная квалификация завершена **PASS**. Техническая приёмка **R1 остаётся BLOCKED**. Это новая установка на том же хосте из точного Git-коммита и существующего offline pnpm store; независимая человеческая clean-room приёмка не заявляется.

## Идентичность кандидата

- Source commit: `c0f64e49fe51b77e957face29f78cdd66ce7a39c`.
- Кандидат: `/workspace/scratch/988189d51dc5/work/releases/r1-c0f64e49fe51`.
- SHA-256 `release.json`: `221d753bb5f97ba7268ec3bb954da3c14330433ef9fe5ca09ceb456a3cd24ba7`.
- Build SHA-256: `c43849313086116155562f2ee6b7ced16adb9fe6223421b6de266b7c206d8894`.
- 2151 members. Точный исходный manifest сохранён как `candidate-release.json`; его SHA совпадает с указанным пином.
- Последующие docs/evidence-only изменения основной рабочей копии не включены в этот candidate и не подменяют его source commit.

## Фактические проверки

| Проверка | Результат | Материал |
| --- | --- | --- |
| `prepare.py --offline` из чистого `git archive` | PREPARED, exit 0 | `prepare.json`, `prepare.log` |
| Точный source/tree, files, build, SBOM, configuration, ledgers | INTEGRITY_VERIFIED, exit 0 | `integrity.json`, `integrity.log` |
| Штатный `verify.py --scope R1` | BLOCKED, exit 6 | `r1.json`, `r1.log` |
| Новая установка source + build + frozen offline pnpm | PASS, 3.382 s | `installed-offline-install.log` |
| Настоящий установленный Next.js/BFF, desktop и mobile browser exercise | PASS, 1/1 test, 44.138 s | `installed-browser.log`, `installed-ui/` |
| Полный retained backup и native offline restore из установки | PASS, 2/2 tests, 10.414 s | `installed-full-backup.log` |
| Целостность 2138 установленных source/build файлов до install, после install и после обоих exercises | Все SHA совпали | `installed-result.json` |

`prepare` самостоятельно выполнил обязательные release-проверки: оба frozen offline install, новую сборку приложений и Solidity, native signature recovery, чтение всех pinned Benchmark Lab inputs и оба ZIP export, protocol vectors, Foundry contract tests (в том числе 256 fuzz случаев), inventory/notices, portable config и фактические fresh/repeated migration ledgers всех семи хранилищ. SQL-ledgers: publisher 23, reader 24, control 22, bb_cloud 4; SQLite: producer 3, consumer 3, direct 1.

Установленный browser exercise запускал production `.next` и BFF из нового каталога, проходил создание аккаунта, вход, права, редактирование/чтение/удаление и публикацию SQLite-черновиков, исследования и ZIP-экспорт, desktop/mobile состояния. Использован настоящий Chromium по явно заданному пути. Это один штатный тест `apps/dashboard/test/browser.test.mjs`, а не повтор всей browser campaign.

Установленный recovery exercise использовал отдельный PostgreSQL 17.12 с loopback TCP и SCRAM, реальные producer/consumer SQLite, portable configuration и cryptographic archive. Он проверил writer barrier против конкурентной записи, полное восстановление без source credentials, точный сохранённый черновик, `STOPPED` / `DENY_ALL`, отказ повторного overwrite, tamper/pin failures, KZG/coverage/raw-byte checks. Тестовые backup и restored target удалены штатным teardown; живые сервисы не переключались.

## Команды

Из доверенной рабочей копии:

```sh
PATH=/workspace/scratch/988189d51dc5/work/tools/bin:$PATH \
TMPDIR=/workspace/scratch/988189d51dc5/work/release-tmp \
BB_TEST_PG_TRANSPORT=tcp \
python3 -B scripts/release/prepare.py --offline \
  --commit c0f64e49fe51b77e957face29f78cdd66ce7a39c \
  --output /workspace/scratch/988189d51dc5/work/releases/r1-c0f64e49fe51

python3 -B scripts/release/verify.py --bundle "$CANDIDATE" \
  --sha256 221d753bb5f97ba7268ec3bb954da3c14330433ef9fe5ca09ceb456a3cd24ba7 --integrity-only
python3 -B scripts/release/verify.py --bundle "$CANDIDATE" \
  --sha256 221d753bb5f97ba7268ec3bb954da3c14330433ef9fe5ca09ceb456a3cd24ba7 --scope R1
```

Штатная установка — процедура из `scripts/release/README.md`: копирование `source/.` и `build/.` в новый private каталог, затем `pnpm install --frozen-lockfile --offline --store-dir /workspace/.pnpm-store`. Отдельного application `install.py` в проекте нет; одноимённый файл в `scripts/security` устанавливает сканер и не относится к установке приложения. Для зафиксированного запуска точные argv, cwd, время, exit code и SHA логов есть в `installed-result.json`; полный автоматизирующий script находится в `install-and-qualify.py`.

Из нового runtime:

```sh
BB_TEST_PG_TRANSPORT=tcp BB_CHROMIUM_PATH=/tmp/chromium \
BB_UI_EVIDENCE_DIR="$EXTERNAL_EVIDENCE/installed-ui" \
bash packages/db/test/postgres.sh ../../apps/dashboard/test/browser.test.mjs

BB_TEST_PG_TRANSPORT=tcp \
bash packages/db/test/postgres.sh ../ops/test/full-backup.integration.mjs
```

Runtime `/workspace/scratch/988189d51dc5/work/installed-r1-c0f64e49fe51` создан с mode 0700, не содержит Git history. Candidate/source/build bytes не менялись. Offline относится к pnpm package resolution; локальные runtime-проверки использовали loopback и локальные fixtures.

## Compiler и пределы наблюдения

`toolchain.json` содержит фактически наблюдавшиеся версии и SHA wrapper/driver/compiler/browser. Использованы Node 22.21.1, pnpm 10.18.3, Forge 1.7.1, PostgreSQL 17.12, Python 3.12.14. Solidity 0.8.30 компилировался через **solc-js/Emscripten** с явно записанным wrapper, не native ELF. Chromium 143.0.7499.0 — доступный executable, а не pinned Playwright browser download.

R1 вернул все четыре фактические блокировки: `FIXTURE_PROFILE_NO_LIVE_DEPLOYMENT`, `MISSING_ACCEPTANCE_DOSSIER`, `MISSING_ACCEPTANCE_PIN`, `MISSING_TRUSTED_REVIEWER_SIGNERS`. Docker/live Electra, внешний cloud provider, reference-host performance и RPO/RTO не проверялись этим запуском. Подписанного ACCEPT нет.

`qualification.json` сводит результаты; `SHA256SUMS` покрывает все файлы этого dossier, кроме самого checksum index. Здесь нет рабочих БД, паролей PostgreSQL, encryption keys либо source credential files: тестовые private clusters были удалены teardown. Скриншоты и JSON — синтетические локальные сценарии.

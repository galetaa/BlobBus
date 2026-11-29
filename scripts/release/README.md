# Сборка и проверка кандидата BlobBus

Из доверенной рабочей копии установите зависимости по lockfile. Для сборки нужны закреплённые Node.js/pnpm, нативная сборка c-kzg и инструменты PostgreSQL для временного кластера, как в интеграционных тестах. Для проверки нужны также Python 3.11+, Git с объектами проверяемого коммита, frozen install в `infra/m0` для KZG и собранные workspace-пакеты (`pnpm build`).

```sh
pnpm --silent release:prepare --commit HEAD --output /tmp/bb-candidate
pnpm --silent release:verify --bundle /tmp/bb-candidate --sha256 "$CANDIDATE_SHA256" --integrity-only
```

Первая команда архивирует выбранный Git-коммит, устанавливает оба frozen lockfile, собирает приложения, запускает реальный поток проверки подписей publisher из новой установки, проверяет protocol vectors и контракт, формирует CycloneDX и notices, запускает миграции в свежих PostgreSQL/SQLite и проверяет их повтор. Она публикует каталог только после успеха и печатает SHA-256 файла `release.json`. Передайте этот хеш проверяющему отдельно. С `--offline` требуется заполненный pnpm store. Флаг `--config` принимает профиль выпуска. По умолчанию используется fixture-профиль CI. Уже существующий каталог назначения вызывает ошибку.

Проверка читает файлы кандидата как данные. Она сверяет его исходники и исполняемые биты с Git, состав и хеши файлов с закреплённым manifest, runtime exports и Next.js с результатом сборки, ABI и Keccak-256 исходников Registry/OpenZeppelin с metadata Foundry, зависимости и обязательные связи обоих lockfile с SBOM, OCI pins с Compose/M0, семь migration ledgers с исходным SQL и portable configuration с точными schema bytes. После успеха режим `--integrity-only` возвращает `INTEGRITY_VERIFIED`. Отдельные сборки могут отличаться Next BUILD_ID и картами исходного кода Solidity. Для передачи используется digest конкретной сборки.

В переносимую сборку входят рабочие данные Benchmark Lab из `scripts/release/benchmark-inputs.txt` в выбранном Git-коммите. Это подписанные когорты и журналы контрольных прогонов, наблюдения для калибровки газа и файлы для повторной сборки экспортов. Перед публикацией сборщик читает все контрольные прогоны через модуль панели и заново создаёт обычный и содержащий payload ZIP в каталоге без истории Git. Верификатор сравнивает поставленные данные с Git вместе с исходниками.

## Запуск панели из проверенного архива

Укажите в `CANDIDATE` абсолютный путь к распакованному и проверенному каталогу с `release.json`. Следующие команды устанавливают зависимости по lockfile и запускают уже собранные приложения. Для браузерной проверки требуются локальные инструменты PostgreSQL и Chromium для версии Playwright из lockfile.

```sh
runtime=$(mktemp -d)
cp -a "$CANDIDATE/source/." "$runtime/"
cp -a "$CANDIDATE/build/." "$runtime/"
cd "$runtime"
pnpm install --frozen-lockfile
node --test scripts/release/benchmark-inputs.test.mjs
pnpm --filter @blobbus/dashboard exec playwright-core install chromium
TMPDIR=/tmp bash packages/db/test/postgres.sh ../../apps/dashboard/test/browser.test.mjs
```

При автономной установке передайте pnpm флаги `--offline --store-dir "$STORE_DIR"`, где `STORE_DIR` указывает на родительский каталог версии в выводе `pnpm store path`. Для автономной браузерной проверки Chromium должен быть установлен заранее. Сценарий создаёт временные базы данных и проходит вход, управление заданиями и Benchmark Lab.

## Проверка приватной Electra

Чтобы провести публикацию прямо из проверенного архива, запустите `pnpm release:test:electra` из доверенной рабочей копии. Нужны закреплённая версия Kurtosis, Docker, Chromium, установленные инструменты рабочей копии и локальные зависимости в `infra/m0`. Команда устанавливает кандидат во временный каталог, проверяет файлы по манифесту и запускает отдельные Geth, Lighthouse и валидатор с тестовыми средствами. Registry развёртывается из поставленного Foundry-артефакта. Панель, publisher, reader, producer и consumer запускаются из установки. Прогон ждёт естественной финальности и сверяет применение события, ACK и расходы. Перед завершением он повторно проверяет файлы установки и воспроизводит публикацию по сохранённым ответам EL/CL.

```sh
pnpm --silent release:test:electra --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" --offline
```

Флаг `--offline` относится к установке зависимостей pnpm. Kurtosis использует закреплённый ethereum-package и образы из конфигурации M0.

В результате указано расположение закрытого каталога прогона. Подкаталог `profile` содержит переносимый профиль новой сети. Публичные результаты включают `installed-application.json`, `publication.json.gz`, `publication-replay.json`, `capabilities.json`, `registry-observation.json` и снимок квитанции браузера. Рабочие базы sender и файлы подключения остаются в закрытом каталоге. Для отдельного манифеста той же сборки укажите переносимый профиль и свободное имя выходного каталога. Команда проверяет исходный пин, сверяет все файлы за пределами конфигурации и проверяет новую поставку перед её записью.

```sh
pnpm --silent release:configure --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" \
  --config "$RUN/profile/profile.json" --output "$NEW_CANDIDATE"
node apps/reader/test/replay-installed-publication.mjs "$RUN/profile" \
  "$RUN/publication.json.gz" "$RUN/installed-application.json"
```

`bash infra/m0/run.sh --release` запускает одноразовую приватную сеть с тестовыми средствами, развёртывает Registry, проверяет его адрес, код и domain, выполняет calldata/blob round-trip и независимо получает blob через CL. Команда печатает путь к `release-profile.json`. В каталоге прогона находятся `capabilities.json`, `registry-observation.json` с исходной квитанцией EL и кодом, а также `deployment-artifact.json`. Публиковать можно только поименованные публичные артефакты. Рабочий каталог также используется для локального состояния sender.

```sh
pnpm --silent release:prepare --config "$RUN/release-profile.json" --output "$CANDIDATE"
pnpm --silent release:verify --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" --integrity-only \
  --capabilities "$RUN/capabilities.json" --registry-observation "$RUN/registry-observation.json" \
  --deployment-artifact "$RUN/deployment-artifact.json"
```

Проверяющий сопоставляет genesis, fork, chainId, версии клиентов/bindings и setup из наблюдений и конфигурации, хеши сетевых входов, обе квитанции, commitment, versioned hash, KZG proof и точные bytes известной M0-пробы, deployment transaction, адрес, ABI, compiler settings, creation bytecode и on-chain runtime. При различии SHA-256 файлов Foundry предоставьте оригинал с пином из deployment manifest. Принимается совпадение metadata, ABI, обоих bytecode, link references и immutable references. После проверки хеша полученного runtime скомпилированный шаблон сравнивается с ним вне объявленных immutable slots. Верификация сохранённых наблюдений выполняется офлайн. Время наблюдения и актуальность для выпуска оценивает reviewer.

## Решение о технической приёмке

`pnpm release:verify` по умолчанию проверяет R1. Для MVP укажите `--scope MVP`. При отсутствии комплекта, отдельного пина, доверенного списка подписантов либо живого профиля команда возвращает `BLOCKED` и exit 6. Проверенное подписанное решение `BLOCKED` возвращает exit 6, а решение `FAIL` возвращает exit 7. В обоих случаях указываются ответственный и затронутые gates. При подмене или несовместимости материалов возвращается `INVALID` и exit 1. Успешно проверенная подпись и комплект дают `REVIEW_VERIFIED`. Производственное развёртывание и учебная защита требуют отдельных действий владельца.

Проверяющий формирует каталог из файлов доказательств, решения `acceptance.json` и detached SSH-подписи `acceptance.sig`. Публичные ключи с разрешёнными principals передаются через отдельный файл OpenSSH allowed signers. В `acceptance.json` указываются следующие поля.

| Поле | Содержание |
| --- | --- |
| `format`, `scope`, `decision` | `blobbus-release-review-v1`, `MVP` или `R1`, решение ответственного `ACCEPT`, `BLOCKED` или `FAIL`. |
| `candidateSha256`, `commit`, `buildSha256`, `configSha256`, `tag` | Пин release.json, полный коммит, digest сборки и конфигурации, Git tag на этот коммит. |
| `reviewedAt`, `reviewer`, `owner` | Дата и время с часовым поясом, principal проверяющего и ответственный за решение. |
| `files` | Объект с относительными POSIX-путями и SHA-256 всех файлов доказательств. Решение и его подпись находятся вне индекса. |
| `capabilities`, `deployedRegistry`, `deploymentArtifact`, `targetMigrations` | Пути к qualification report, исходным receipt/runtime и при необходимости исходному Foundry artifact, а также к фактически считанному после развёртывания объекту `stores` в формате `migrations.json`. Reviewer проверяет происхождение журнала целевой установки. |
| `requirements`, `tests`, `gates` | Три объекта с записями по ID. Каждая содержит `status`, конкретную `assertion` и массив `evidence` из индекса. Для requirement обязательны также массив путей `implementation` относительно `source/` и массив имён `tests`. |
| `defects` | Массив карточек `id`, `severity`, `status`, `disposition`, `evidence`. Пустой массив означает явное отсутствие известных дефектов. Для S0/S1 требуется `RESOLVED`. Для S2/S3 допускается документированное решение `ACCEPTED`. |

Чтобы подписать блокировку или отказ до завершения квалификации, укажите привязку к кандидату, scope, owner, reviewer, дату, индекс материалов и gates с конкретными наблюдениями. Хотя бы один gate должен иметь тот же статус, что и решение. Тег и полный комплект обязательны при `ACCEPT`.

Для R1 проверяются технические P0/P1 из главы 21, все тесты главы 12, включая APP и CLOUD, и gates G0–G8. Учебные C0–C5 и T-COURSE оцениваются по главам 22–23 через отдельный coursework record. Для MVP проверяются P0, связанные технические сценарии и G0–G4. Reviewer связывает конкретные assertions с логами и измерениями, проверяет происхождение, даты, применимость прежних измерений к сборке, ограничения и действительные результаты. Его подпись выражает это решение. Команда проверяет структуру ссылок, целостность, домен, подпись и полноту покрытия.

```sh
ssh-keygen -Y sign -f "$REVIEWER_KEY" -n blobbus-release "$DOSSIER/acceptance.json"
mv "$DOSSIER/acceptance.json.sig" "$DOSSIER/acceptance.sig"
pnpm --silent release:verify --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256" \
  --acceptance "$DOSSIER" --acceptance-sha256 "$ACCEPTANCE_SHA256" --allowed-signers "$TRUSTED_SIGNERS"
```

Для проверки регрессий выполните `python3 -B -m unittest discover -s scripts/release`. Команда `python3 -B scripts/release/qualify.py --bundle "$CANDIDATE" --sha256 "$CANDIDATE_SHA256"` дополнительно проверяет исходный комплект и намеренно изменённые временные копии.

# Панель BlobBus

Dashboard объединяет интерфейс Next.js и Fastify BFF на одном origin. Пользователь входит по паролю. Владелец создаёт учётные записи и выдаёт права. С экрана «Задания» можно открыть каталог SQLite, отредактировать или удалить черновик, проверить подписываемые поля и передать задание на подпись. Для публикации требуются `jobs:publish` и подходящий grant на конкретный поток и класс обслуживания. [Контракт каталога](../demo-producer/README.md)

## Запуск

Из корня выполните `pnpm install --frozen-lockfile` и `pnpm build`. Понадобятся локальная control PostgreSQL с применёнными миграциями до 007 и запущенный приватный API demo-producer. Один и тот же закреплённый application manifest используется в обоих процессах. Пользователь runtime PostgreSQL для BFF состоит в `bb_control`. Для обычных HTTP-запросов и bootstrap используется этот runtime login. SQL миграции выполняются отдельной ролью. [Миграция и запуск producer](../demo-producer/README.md)

| Переменная окружения | Содержимое |
|---|---|
| `BB_CONTROL_DB_URL_FILE` | Закрытый файл со строкой подключения к control DB |
| `BB_SESSION_KEY_FILE` | Закрытый файл с 32 случайными байтами в lowercase hex для привязки CSRF к сессии |
| `BB_CONTROL_DIGEST_KEY_FILE` | Отдельный постоянный 32-байтный ключ в lowercase hex для сверки повторных команд пользователей и курсоров |
| `BB_APP_MANIFEST_FILE`, `BB_APP_MANIFEST_SHA256`, `BB_SCHEMA_DIR` | Файл приложения, закреплённый SHA-256 и каталог схем |
| `BB_JOB_ORIGIN`, `BB_JOB_SERVICE_KEY_FILE` | Адрес приватного producer и файл его служебного токена |
| `BB_READER_ORIGIN`, `BB_READER_API_KEY_FILE` | Адрес reader и отдельный scoped metadata-read ключ для экрана событий. Эти параметры нужны для чтения chain evidence |
| `BB_PUBLIC_ORIGIN`, `BB_PROFILE` | Точный браузерный origin и профиль `local-demo`, `course-demo` или `prod-like` |
| `BB_BIND_HOST`, `BB_PORT`, `BB_DEPLOYMENT_NAME` | Адрес, порт и отображаемое имя установки |

В профилях с HTTPS браузер открывает gateway на `BB_PUBLIC_ORIGIN`. Проксируйте этот origin на порт BFF. Для разработки на одном компьютере `BB_PROFILE=local-demo`, `BB_PUBLIC_ORIGIN=http://127.0.0.1:8400`, `BB_BIND_HOST=127.0.0.1` и `BB_PORT=8400` включают локальный режим с отдельным cookie. В браузере открывайте этот же origin.

Для первой учётной записи подготовьте `BB_OWNER_PROFILE_FILE` с JSON полями `login`, `displayName`, `appIds`, `scopes` и `jobGrants`. Используйте appId и разрешённые потоки своей установки. Образец полей grant приведён в §24.4. Для первого входа выделите `BB_OWNER_PASSWORD_FILE`. CLI читает его точное UTF-8 содержимое, включая пробелы и переносы строк. Ключи и пароли передаются файлами с закрытыми правами. [Формат полномочий](../../docs/24_LOCAL_CRUD_AND_CLOUD.md)

```sh
node apps/dashboard/dist/cli.js bootstrap-owner
node apps/dashboard/dist/cli.js serve-ui
```

Первая команда создаёт владельца только при отсутствии существующего owner и записывает audit. Вторая поднимает UI и BFF. Для самостоятельного API-процесса есть `serve`. Выход и изменение пароля отзывают текущий доступ на сервере. Смена роли или grant отзывает прежние сессии. При ротации session key потребуется повторный вход. Храните постоянный ключ квитанций вместе с защищённой конфигурацией резервной копии.

## Работа в интерфейсе

1. Войдите как владелец, откройте «Пользователи» → «Создать пользователя». Задайте логин и начальный пароль, выберите роль и scopes. Для публикации отметьте конкретные классы в нужном потоке. Затем выйдите и войдите созданным пользователем.
2. В «Заданиях» создайте черновик и откройте его карточку. Обновление страницы читает сохранённые данные. Для изменения и удаления укажите причину. При конфликте редактор сохраняет ваш ввод и позволяет прочитать новую версию перед повтором.
3. На другом черновике нажмите «Опубликовать». Проверьте payload, поток, производителя, сеть и класс обслуживания, введите причину и подтвердите команду. Повтор после потери ответа использует тот же idempotency key. В карточке зафиксированного задания доступны eventId и текущий outbox state.
4. Пользователь с `events:read` открывает «Открыть событие в reader». Сведения о проверке, готовности к доставке, наличии данных и финальности каждого включения показываются раздельно. Пока reader не обнаружил событие, экран предлагает обновить данные. Источник reader проверяет свой app/producer/epoch/class scope на каждый запрос.
5. В «Профиле» доступны локальная identity и смена пароля. Cloud membership и удалённые profile/view/note требуют отдельного облачного контура.

## Автоматические проверки

```sh
pnpm --filter @blobbus/dashboard test:integration
pnpm --filter @blobbus/dashboard exec playwright-core install chromium
pnpm test:e2e
```

E2E запускает production-сборку, отдельный PostgreSQL, SQLite producer и Chromium. Можно указать квалифицированный бинарный файл в `BB_CHROMIUM_PATH`. Для сохранения изображений задайте `BB_UI_EVIDENCE_DIR` как каталог с контролируемым доступом. Пароли тест создаёт случайно. В течение проверки заполненные поля паролей не фотографируются.

Команда `node apps/dashboard/test/qualify-password.mjs` измеряет 12 проверок Argon2id на текущей машине и проверяет ограничение двух параллельных операций. [Результат для Linux x64](../../infra/m0/argon2id-linux.json)

## Сквозная проверка в приватной сети

Разверните Registry по инструкции для свежей Electra-сети. Из корня репозитория выполните следующие команды с активными `M0_EL`, `M0_CL` и `BB_DEVNET_DIR`. Каталог должен принадлежать этому запуску. Браузер создаёт исходное задание, publisher читает его outbox, затем два независимых reader сканируют историю сети из пустых БД. Вторая проверка открывает опубликованное задание и карточку события через BFF. [Развёртывание Registry](../../contracts/README.md)

```sh
export BB_QUALIFY_SCENARIO=JOB NEXT_TELEMETRY_DISABLED=1
BB_UI_EVIDENCE_DIR="$BB_DEVNET_DIR/screens" bash packages/db/test/postgres.sh ../../apps/dashboard/test/browser.test.mjs
bash apps/publisher/test/qualify-dispatch.sh
bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
BB_JOB_UI_READBACK=1 bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
node apps/dashboard/test/compare-job.mjs capture "$BB_DEVNET_DIR/job-proof.json"
node apps/dashboard/test/compare-job.mjs verify "$BB_DEVNET_DIR/job-proof.json"
```

Для сохранённого JSON команда `verify` выполняет сравнение без подключения к сети. Кнопка «Открыть событие в reader» требует `events:read`. Ответ API с метаданными содержит хеши payload и подписи. Чтение точных bytes через API reader требует дополнительного `payload:read`.

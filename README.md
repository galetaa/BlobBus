# BlobBus — полное техническое задание для реализации и курсовой

**Версия 1.1.0 · 28 ноября 2026 · Русский язык · Markdown**

Полный инженерный R1 адаптирован к предоставленным критериям курсовой ГУАП. Протокол BB-1, независимый reader, scheduler, восстановление и исследования сохранены. Добавлены полноценный localCRUD, настоящая remote PostgreSQL, расширенный UI, UML и весь процесс подготовки отчёта/защиты. Архив ТЗ фиксирует нормативный объём. В рабочем дереве уже реализованы и проверены отдельные пользовательские и сетевые сценарии.

## Текущая курсовая ветка · 29 ноября 2026

Работа ведётся в `coursework/operations-desk`. Главный экран `/method` объясняет выбор событий, срока отправки и транспорта BlobBus, показывает действующую политику и сравнивает B7 с B0–B6 по сохранённым результатам. Jobs служит прикладным входом в проверяемый поток событий. В `/benchmarks/research` доступны исполняемые W6/W7, 24 варианта экспериментов, независимый replay и закреплённый JSON-экспорт. Сетевые источники Benchmark Lab подключаются по отдельной серверной конфигурации; их результаты имеют собственное происхождение.

Принята двухмашинная топология: **A — сервер и настоящая PostgreSQL; B — физически другой клиент приложения**. Supabase, managed provider или третья машина необязательны. Подтверждение прежнего запуска владельцем сохранено отдельно от новых измерений. Схемы, роли, TLS/RLS и транзакционные границы продолжают действовать.

[Изменения кода, проверка и открытые условия приёмки](coursework/CODE_UPDATE_2026-11-29.md) · [Настройка сетевых прогонов](apps/dashboard/NETWORK_BENCHMARKS.md) · [Исследовательские команды](apps/benchmark-runner/README.md#исполняемые-w6w7-и-версия-исследовательского-расширения)

## Работающая реализация

Через панель владелец создаёт пользователя и выдаёт права, оператор управляет черновиками в SQLite и публикует задание. В приватной Electra проверен путь от браузера через подпись и blob-транзакцию до независимого reader и локального применения у consumer. [Запуск панели](apps/dashboard/README.md) · [Сетевой прогон и снимки](infra/evidence/dashboard.md) · [Повтор доставки через два транспорта](infra/evidence/a3-calldata.md)

[Восстановление из MinIO при недоступном sidecar](infra/evidence/a8-archive.md) · [Курсовая проверка локального CRUD и защиты опубликованного задания](coursework/evidence/local-crud-acceptance.json)

Резервная прямая отправка и опоздавший publisher проверены на одних подписанных событиях в приватной Electra. Сохранены оба расхода и 60 локальных применений для 120 включений. [Квитанции и сценарий](infra/evidence/direct-fallback.md)

Для курсовой доступны четыре UML-модели с воспроизводимым экспортом. Для исследования зафиксирована матрица W1–W8. Восемь алгоритмов прошли воспроизводимые парные симуляции на нагрузках W1 и W4. В Benchmark Lab можно открыть контрольную серию, сравнить показатели и скачать отчёт. [UML и пояснения](coursework/uml/README.md) · [Исследовательский протокол и команды](apps/benchmark-runner/README.md)

## С чего начать

Для проверки рабочей копии установите зависимости и запустите две команды из корня репозитория.

```bash
pnpm install --frozen-lockfile
pnpm run doctor -- --profile local-demo --json
pnpm config:validate -- --profile local-demo --json
```

У pnpm 10.18.3 есть собственная команда `doctor`, поэтому для диагностики BlobBus требуется слово `run`. Поставляемый профиль `local-demo` использует fixture. Отчёт содержит выбранный режим сети и хеш проверенной конфигурации. Команды `pnpm infra:up`, `pnpm db:migrate` и `pnpm infra:down` управляют локальными хранилищами. Порядок их запуска и параметры для проверки живой сети описаны в [руководстве по профилям](infra/profiles/README.md).

Для запуска панели с локальной SQLite и учётными записями из PostgreSQL предусмотрена команда `pnpm dev`. Первый вход и выбор HTTPS или loopback HTTP описаны в [руководстве по локальной панели](infra/profiles/README.md#локальная-панель).

Для сквозной проверки в новой частной Electra используйте `pnpm test:dev:electra`. Команда разворачивает Registry, запускает приложения и прослеживает одно задание от публикации до финальной квитанции, изменения в SQLite consumer и ACK. [Подготовка стенда](infra/m0/README.md#прогон-приложений-на-новом-genesis) · [Результат и расходы в wei](infra/evidence/local-finalized-delivery.json)

Резервные копии локальных БД создают команды `pnpm backup:sqlite` и `pnpm backup:postgres`. Обе проверяют восстановление перед публикацией комплекта. [Восстановление в изолированный каталог](infra/recovery/README.md)

Команда `pnpm test:property` запускает те же шесть коротких серий, что и CI. Они проверяют идентичность и кодирование BB-1, входные DTO, применение событий в SQLite, долю каждого producer и решения по наблюдаемым комиссиям. Команда печатает каталог отчётов с seed и хешами результатов. [Команды полных прогонов и результаты](infra/evidence/qa-properties/README.md)

На эталонном стенде команда `pnpm test:nfr` измеряет HTTP-приём через Fastify и полный такт планировщика на 100 000 подписанных событиях в двух отдельных кластерах PostgreSQL. Для одного профиля выберите `pnpm test:nfr admission` или `pnpm test:nfr scheduler`. В отчётах указаны длительность, профиль хоста и достигнутые значения для T-NFR-001/002. [Планировщик](infra/evidence/scheduler-full-tick/README.md) · [HTTP-приём](infra/evidence/admission-performance.md)

Кандидат `18224cb` проверен после установки из архива. В Chromium прошли управление черновиками и Benchmark Lab. Семь контрольных прогонов открылись, а два ZIP-экспорта воспроизвелись с исходными SHA-256. [Архив, пины и результаты установки](infra/evidence/release-electra-18224cb/README.md) · [Ранее выполненный сквозной прогон на приватной Electra](infra/evidence/release-electra-78ee25a/README.md)

Команды сборки кандидата, проверки SHA-256, сверки Registry с приватной Electra и проверки подписанного решения описаны в [руководстве по выпуску](scripts/release/README.md).

Для сборки перечня зависимостей выпуска выполните `pnpm release:inventory --with-m0 ./artifacts/release-inventory` после frozen install в корне и в `infra/m0`. Команда сверяет установленные lockfiles, записывает связи компонентов, хеши npm-архивов и образы, закреплённые в Compose и M0. Она собирает исходные лицензионные уведомления из установленных npm-пакетов. Список пакетов без отдельного файла уведомления находится в сводке. Внутренние пакеты слоёв OCI требуют отдельной описи образов. [SBOM CycloneDX](infra/evidence/release-inventory/bom.cdx.json) · [Уведомления](infra/evidence/release-inventory/third-party-notices.txt) · [Сводка с хешами](infra/evidence/release-inventory/inventory.json)

1. [BlobBus_TZ_FULL.md](BlobBus_TZ_FULL.md) — единый документ для последовательного чтения.
2. [AGENTS.md](AGENTS.md) — инструкция разработчикам и coding agents по всему проекту.
3. [CHANGELOG.md](CHANGELOG.md) — что изменено при адаптации, какие свойства сохранены.
4. [Матрица критериев](docs/22_COURSEWORK_ALIGNMENT.md) — 12 критериев, источники и доказательства.
5. [Отчёт и защита](docs/23_REPORT_AND_DEFENSE.md) — структура из 9 элементов, оформление, инструкция и защита.
6. [Local CRUD и cloud](docs/24_LOCAL_CRUD_AND_CLOUD.md) — подробные schemas/API/RBAC/transactions/error contracts.
7. [Общие инварианты](SPEC_BASELINE.md), [план](docs/17_IMPLEMENTATION_PLAN.md), [backlog](docs/18_BACKLOG.md), [трассировка](docs/21_TRACEABILITY.md) — основа реализации.

## Объём комплекта

- 25 глав и 6 приложений, плюс baseline, AGENTS, changelog, manifest и единый файл.
- 314 нормативных требований: 204 P0 и 110 P1; все 258 исходных сохранены.
- 137 плановых тестовых/проверочных сценариев; 88 основных задач и 9 отдельных P2.
- 9 инженерных gates G0–G8 и 6 учебных C0–C5; 14 сквозных acceptance scenarios.
- 8 benchmark presets, 14 эксплуатационных runbooks, 19 ADR.
- 4 UML-модели двух типов; 29 evidence IDs и 45 screenshot steps, из них последний относится только к optional AI.
- 39 групп первичных технических источников и отдельный COURSE-2026 с SHA-256 входного PDF.

В исходном архиве программные тесты и учебные доказательства имели начальный статус NOT_RUN/PLANNED. Фактические прогоны рабочего дерева хранятся в [infra/evidence](infra/evidence/). Mermaid source и планы screenshots не выдаются за готовый UI. Полный DOCX/PDF отчёт создаётся после реализации по главе 23. Инженерный R1, готовность к защите, загрузка отчёта и фактическая защита имеют отдельные статусы.

## Основные принятые решения

JobDraft хранится в SQLite producer. До публикации возможен полный CRUD; publish атомарно создаёт immutable outbox и business snapshot. Общая серверная PostgreSQL хранит workspace, profiles, views и notes за BFF/TLS/RLS; изменения читаются с двух физических машин в принятой топологии. Supabase — один из вариантов размещения. Cloud не является источником canonicality. Сохраняется owner-created account flow. Необязательный обученный AI analyst остаётся P2; EWMA не объявляется обученной моделью.

BB-1 сохраняет EIP-712/EOA ECDSA, общий canonical ABI, один registry, один appId на batch и один blob на tx. Consumer применяет finalized+available+valid+authorized+contiguous события с атомарной inbox/business/cursor transaction. Версии зависимостей, сеть и addresses квалифицируются M0. ТЗ не содержит фиктивных deployments, доказанной заранее экономии или полученной оценки.

## Главы

| Файл | Содержание |
|---|---|
| [00_SCOPE.md](docs/00_SCOPE.md) | 00. Назначение, границы и критерий результата |
| [01_REQUIREMENTS.md](docs/01_REQUIREMENTS.md) | 01. Каталог требований и правила чтения |
| [02_ARCHITECTURE.md](docs/02_ARCHITECTURE.md) | 02. Архитектура и границы компонентов |
| [03_PROTOCOL.md](docs/03_PROTOCOL.md) | 03. Прикладной протокол BB-1 |
| [04_SMART_CONTRACTS.md](docs/04_SMART_CONTRACTS.md) | 04. Контракт регистрации и интеграция с Ethereum |
| [05_SCHEDULER.md](docs/05_SCHEDULER.md) | 05. Scheduler: точный алгоритм и экономическая модель |
| [06_DELIVERY_AND_RECOVERY.md](docs/06_DELIVERY_AND_RECOVERY.md) | 06. Доставка, повторы, восстановление и полнота |
| [07_DATA_MODEL.md](docs/07_DATA_MODEL.md) | 07. Модель данных, транзакции и миграции |
| [08_API.md](docs/08_API.md) | 08. HTTP API, DTO, ошибки и административные операции |
| [09_SERVICES_AND_SDK.md](docs/09_SERVICES_AND_SDK.md) | 09. Сервисы, worker interfaces и SDK |
| [10_SECURITY.md](docs/10_SECURITY.md) | 10. Безопасность и модель доверия |
| [11_UI.md](docs/11_UI.md) | 11. Интерфейс управления и исследования |
| [12_TEST_STRATEGY.md](docs/12_TEST_STRATEGY.md) | 12. Стратегия тестирования и проверка надежности |
| [13_BENCHMARKS.md](docs/13_BENCHMARKS.md) | 13. Исследовательские эксперименты и воспроизводимость |
| [14_DEVOPS.md](docs/14_DEVOPS.md) | 14. Разработка, окружения, выпуск и эксплуатация |
| [15_RUNBOOKS.md](docs/15_RUNBOOKS.md) | 15. Runbooks: диагностика и восстановление |
| [16_ACCEPTANCE.md](docs/16_ACCEPTANCE.md) | 16. Приемка, доказательства готовности и выпуск |
| [17_IMPLEMENTATION_PLAN.md](docs/17_IMPLEMENTATION_PLAN.md) | 17. Процесс разработки от подготовки до передачи |
| [18_BACKLOG.md](docs/18_BACKLOG.md) | 18. Декомпозиция на задачи реализации |
| [19_ADR.md](docs/19_ADR.md) | 19. Реестр архитектурных решений |
| [20_SOURCES.md](docs/20_SOURCES.md) | 20. Источники, заимствования и границы утверждений |
| [21_TRACEABILITY.md](docs/21_TRACEABILITY.md) | 21. Матрица трассируемости |
| [22_COURSEWORK_ALIGNMENT.md](docs/22_COURSEWORK_ALIGNMENT.md) | 22. Адаптация к критериям курсовой работы ГУАП |
| [23_REPORT_AND_DEFENSE.md](docs/23_REPORT_AND_DEFENSE.md) | 23. Пояснительная записка, материалы и проведение защиты |
| [24_LOCAL_CRUD_AND_CLOUD.md](docs/24_LOCAL_CRUD_AND_CLOUD.md) | 24. Прикладной контур: задания, локальный CRUD и облачное рабочее пространство |

## Приложения

- [A_GLOSSARY.md](appendices/A_GLOSSARY.md) — Приложение A. Термины и инварианты
- [B_CONFIGURATION.md](appendices/B_CONFIGURATION.md) — Приложение B. Словарь конфигурации и исходные значения
- [C_REFERENCE_VECTORS.md](appendices/C_REFERENCE_VECTORS.md) — Приложение C. Reference vectors для BB-1
- [D_DOCUMENT_QA.md](appendices/D_DOCUMENT_QA.md) — Приложение D. Проверка комплекта ТЗ
- [E_UML_MODELS.md](appendices/E_UML_MODELS.md) — Приложение E. UML-модели прикладного контура
- [F_COURSEWORK_EVIDENCE.md](appendices/F_COURSEWORK_EVIDENCE.md) — Приложение F. Доказательства выполнения курсовой и рабочие чек-листы

## Целостность и обновление

[MANIFEST.md](MANIFEST.md) содержит SHA-256 всех других Markdown-файлов. Распаковать архив целиком: ссылки относительные. Канонические источники — SPEC_BASELINE, docs, appendices и AGENTS; FULL является снимком. После изменений пересобрать каталог, трассировку, общий файл и manifest. Исходные подписи и fixtures не перегенерировать ради оформления. Блоки SQL/TypeScript/CLI в тексте описывают контракты будущего кода; monorepo приложения не включён в архив.


## Пересборка спецификации

`pnpm docs:build` обновляет каталог требований, матрицу трассируемости, приложение D, единый снимок и манифест рабочей документации. `pnpm docs:check` выполняет те же проверки и сообщает о расхождениях без записи. Нормы, приоритет и метод проверки редактируются в профильной главе. Назначение задач, gate и T-ID хранится в [таблице связей](scripts/spec/trace-plan.tsv). Исходный ZIP версии 1.1.0 используется для проверки сохранности ранее утверждённых требований и тестов. Снимки работающей системы и результаты приёмки размещаются отдельно от комплекта ТЗ.

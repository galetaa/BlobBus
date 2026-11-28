# 01. Каталог требований и правила чтения

## 1. Приоритет и нормативность

Версия1.1.0 содержит **314 уникальных нормативных требований: 204 P0 и 110 P1**. Сохранены все258 исходных требований и их приоритеты; добавлены18APP,18CLOUD и20COURSE. Полный R1 включает P0+P1. Девять P2 tickets остаются отдельным будущим развитием, включая необязательный обученный AI analyst. Оценивание не сокращает инженерный scope.

Нормативные слова применяются ко всей спецификации: типам, таблицам, алгоритмам, ошибкам и acceptance procedures, включая детали без отдельного REQ-ID. ID объединяет проверяемую группу норм, не заменяет окружающие правила. Все требования и плановые тесты здесь ещё не являются результатом реализации.

| Область | Количество | Основной источник |
|---|---:|---|
| CORE | 7 | [00_SCOPE.md](00_SCOPE.md) |
| ARCH | 10 | [02_ARCHITECTURE.md](02_ARCHITECTURE.md) |
| NFR | 8 | [02_ARCHITECTURE.md](02_ARCHITECTURE.md) |
| PROTO | 14 | [03_PROTOCOL.md](03_PROTOCOL.md) |
| CHAIN | 12 | [04_SMART_CONTRACTS.md](04_SMART_CONTRACTS.md) |
| SCH | 16 | [05_SCHEDULER.md](05_SCHEDULER.md) |
| REL | 16 | [06_DELIVERY_AND_RECOVERY.md](06_DELIVERY_AND_RECOVERY.md) |
| DATA | 24 | [07_DATA_MODEL.md](07_DATA_MODEL.md) |
| API | 24 | [08_API.md](08_API.md) |
| SDK | 22 | [09_SERVICES_AND_SDK.md](09_SERVICES_AND_SDK.md) |
| SEC | 20 | [10_SECURITY.md](10_SECURITY.md) |
| UI | 22 | [11_UI.md](11_UI.md) |
| TEST | 10 | [12_TEST_STRATEGY.md](12_TEST_STRATEGY.md) |
| BENCH | 8 | [13_BENCHMARKS.md](13_BENCHMARKS.md) |
| OPS | 37 | [14_DEVOPS.md](14_DEVOPS.md), [15_RUNBOOKS.md](15_RUNBOOKS.md) |
| ACC | 8 | [16_ACCEPTANCE.md](16_ACCEPTANCE.md) |
| COURSE | 20 | [22_COURSEWORK_ALIGNMENT.md](22_COURSEWORK_ALIGNMENT.md) |
| APP | 18 | [24_LOCAL_CRUD_AND_CLOUD.md](24_LOCAL_CRUD_AND_CLOUD.md) |
| CLOUD | 18 | [24_LOCAL_CRUD_AND_CLOUD.md](24_LOCAL_CRUD_AND_CLOUD.md) |

## 2. Как разрешать вопросы реализации

Точная protocol identity/ABI описана в03/04; scheduler —05; crash/finality/ACK semantics —06; storage —07; публичный HTTP —08; service interfaces —09. Остальные главы определяют security, UX, проверки, эксплуатацию и процесс. [SPEC_BASELINE](../SPEC_BASELINE.md) — компактный набор общих решений. Единый файл BlobBus_TZ_FULL.md — снимок этих же источников, не альтернативная редакция.

При замеченном противоречии разработчик создает ADR/issue, указывает два конкретных положения и regression fixture. Он не выбирает удобный вариант молча и не меняет signed data/version ради обхода теста. Изменения должны быть внесены в модульные главы и затем в общий снимок.

## 3. Пользовательские сценарии и результаты

| Сценарий | Наблюдаемое поведение | Группы требований |
|---|---|---|
| Создать и отправить событие | Atomic outbox, stable digest, durable receipt, понятные ошибки | PROTO, DATA, API, SDK, REL |
| Сгруппировать несколько producer | Prefix, encoded bytes, normal share, urgent limits, объяснимое WAIT | SCH, NFR, BENCH |
| Сменить транспорт или повторить после timeout | EventId неизменен, UNKNOWN reconciled, paid duplicates учтены | CHAIN, REL, DATA |
| Независимо проверить историю | Canonicality + KZG/hash + ABI + подпись + authorization/schema | ARCH, PROTO, CHAIN |
| Восстановить consumer | Poll/lease, inbox+effect+cursor commit, ACK retry, gaps без skip | REL, DATA, API, SDK |
| Исследовать аномалию | Раздельные состояния, evidence, safe controls, RBAC, audit | UI, SEC, OPS |
| Проверить completeness | Finalized producer checkpoint и полный verified canonical prefix | PROTO, CHAIN, REL |
| Сравнить scheduler | Одинаковый offered cohort/resources, strong baselines, raw traces, uncertainty | BENCH, TEST, ACC |
| Выпустить и сопровождать | Pinned manifest, clean install, health, backups, runbooks, ownership | OPS, TEST, ACC |

## 4. Definition of product completion

MVP требует все P0 свойства и соответствующие gates G0–G4. Полный R1 требует все P0+P1, G0–G8, исследования и передачу, включая прикладные APP/CLOUD дополнения. Учебный комплект дополнительно проходит C0–C4; C5 фиксирует реальную подачу/защиту отдельно. NFR targets должны быть измерены на reference host, а не перенесены из чужой статьи. Невыполнение экономической гипотезы допустимо при корректном исследовании; нарушение signature/identity/nonce/durable delivery invariant блокирует релиз.

Полная связь каждой нормы с задачей и проверкой дана в [21_TRACEABILITY.md](21_TRACEABILITY.md). Законченная реализация обязана дополнить эту матрицу фактическими code/test/run/evidence ссылками.

## 5. Дополнительные прикладные и учебные сценарии

| Сценарий | Наблюдаемое поведение | Нормы |
|---|---|---|
| Управлять заданием | Полный persisted local CRUD, CAS, физический DELETE DRAFT, запрет изменения PUBLISHED | APP; глава24 |
| Опубликовать draft | Одна local transaction, stable eventId/outbox, same-key recovery | APP/REL/DATA |
| Совместно анализировать | Remote workspace/profile/view/note, TLS/RLS, два устройства,409/outage | CLOUD; глава24 |
| Подготовить курсовую | UML,9элементов отчёта, каждый UI шаг с screenshot, formatting/reference/code review | COURSE;22–23/E–F |
| Защитить работу | Презентация,живой стенд,репетиция,фактические подтверждения подачи/защиты | COURSE; C0–C5 |

[AGENTS.md](../AGENTS.md) определяет рабочий процесс разработчиков всего проекта. [CHANGELOG.md](../CHANGELOG.md) объясняет изменения версии.

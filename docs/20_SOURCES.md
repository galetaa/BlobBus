# 20. Источники, заимствования и границы утверждений

Срез исследования и ТЗ: **28 ноября 2026 года**. Ссылки ведут к первичным стандартам, официальной документации, исходному коду и авторским публикациям. Параметры BB-1, API, defaults, NFR targets и алгоритм раздела05 — проектные решения настоящего ТЗ, а не цитаты из источников. Наличие документации библиотеки не доказывает совместимость конкретной версии с выбранным fork: это устанавливает M0.

## 1. Нормативная техническая основа

| Код | Источник | Что используется в ТЗ |
|---|---|---|
| S01 | [EIP-712: Typed structured data hashing and signing](https://eips.ethereum.org/EIPS/eip-712) | Domain/type hashing. Собственные Event/Checkpoint/lane/replay правила заданы BB-1 |
| S02 | [EIP-4844: Shard Blob Transactions](https://eips.ethereum.org/EIPS/eip-4844) | Blob size, commitment/versioned hash, blob transactions и газовая модель |
| S03 | [EIP-7594: PeerDAS](https://eips.ethereum.org/EIPS/eip-7594) | Data availability sampling, network/proof compatibility; причина проверять текущий wrapper |
| S04 | [Ethereum Consensus Specs: Fulu P2P](https://ethereum.github.io/consensus-specs/specs/fulu/p2p-interface/) | Data columns, retrieval/custody и ограниченная длительность обслуживания данных |
| S05 | [EIP-7623: Increase calldata cost](https://eips.ethereum.org/EIPS/eip-7623) | Необходимость fork-aware gas estimate и учета calldata floor |
| S06 | [EIP-7892: Blob Parameter Only Hardforks](https://eips.ethereum.org/EIPS/eip-7892) | Параметры blob не следует навечно вшивать по исторической сети |
| S07 | [Solidity Contract ABI Specification](https://docs.soliditylang.org/en/latest/abi-spec.html) | Правила ABI encoding; конкретный tuple BB-1 и strictness заданы в03 |
| S08 | [OpenZeppelin Cryptography API](https://docs.openzeppelin.com/contracts/5.x/api/utils/cryptography) | Проверенные ECDSA/EIP712 primitives; точная dependency version закрепляется на M0 |
| S09 | [Ethereum c-kzg-4844](https://github.com/ethereum/c-kzg-4844) | KZG implementation/backend и поддерживаемые операции; не обещание любого bindings combination |
| S10 | [Viem Blob Transactions](https://viem.sh/docs/guides/blob-transactions) | Reference transaction integration, которую нужно квалифицировать на выбранном fork |
| S11 | [Viem hashTypedData](https://viem.sh/docs/utilities/hashTypedData) и [encodeAbiParameters](https://viem.sh/docs/abi/encodeAbiParameters) | SDK typed digest и ABI tools; independent Solidity vectors обязательны |
| S12 | [Grandine PeerDAS documentation](https://docs.grandine.io/peerdas.html) | Пример client-specific retrieval/custody ограничений; не endorsement единственного клиента |

R1 сознательно не использует point-evaluation precompile как доказательство включения произвольного business record. Полная проверка bytes и application structure описана в03/04. Протокольное время хранения данных у узлов не заменяет проектный архив90days и declared recoverable range.

## 2. Близкие реализации и стандартизация

| Код | Источник | Значение и ограничение |
|---|---|---|
| S13 | [ERC-8180: Blob Authenticated Messaging](https://ercs.ethereum.org/ERCS/erc-8180) | Прямой prior art регистрации и проверки blob messages; нельзя объявлять базовую идею новым изобретением |
| S14 | [ERC-8179: Blob Space Segments](https://ercs.ethereum.org/ERCS/erc-8179) | Разделение blob пространства уже описано; BB-1 R1 не реализует сегментацию |
| S15 | [Wonderland BAM](https://github.com/defi-wonderland/bam) | Основной программный аналог: SDK/poster/reader, archive/backfill/reorg |
| S16 | [BAM default policy, pinned commit](https://github.com/defi-wonderland/bam/blob/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-poster/src/policy/default.ts) | Проверенный срез size/age/count/FIFO; BB-1 comparator адаптация, не запуск официального BAM |
| S17 | [BAM poster README, тот же commit](https://github.com/defi-wonderland/bam/blob/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-poster/README.md) и [SDK sources](https://github.com/defi-wonderland/bam/tree/75f45d8e49316a308fc4bff9c307837b9acf72c0/packages/bam-sdk/src) | Packing/operational boundaries и различия подписей/nonce; не заявляется BB-1 wire compatibility |
| S18 | [Optimism: Configure the batcher](https://docs.optimism.io/chain-operators/guides/configuration/batcher) | Режим выбора blob/calldata уже существует; B4 не эмулирует всю OP Stack |
| S19 | [Blobscan](https://github.com/Blobscan/blobscan) | Существующий индексатор/explorer blob data; собственный Explorer — инженерная часть |
| S20 | [Waku protocols](https://docs.waku.org/learn/concepts/protocols) и [Ceramic protocol](https://developers.ceramic.network/docs/introduction/protocol-overview) | Более широкий контекст обмена/истории событий; архитектурные модели не тождественны BB-1 |

Код BAM изучался выборочно на commit `75f45d8e49316a308fc4bff9c307837b9acf72c0`. Подготовка концепции и настоящего ТЗ не включала запуск его test suite или проверку production reliability. Публичный статус проектов может меняться; реализация фиксирует проверенный commit и лицензию до заимствования кода.

## 3. Исследовательские работы

| Код | Публикация | Учитываемый результат |
|---|---|---|
| S21 | [Mamageishvili, Felten — Efficient Rollup Batch Posting Strategy on Base Layer](https://arxiv.org/abs/2212.10337) | Стоимость отправки и ожидание уже имеют формальные модели |
| S22 | [Crapis, Felten, Mamageishvili — EIP-4844 Economics and Rollup Strategies](https://arxiv.org/abs/2310.01155) | Экономика blob, выбор транспорта и совместная публикация |
| S23 | [Blob Aggregation: Step Towards More Efficient Blobs](https://ethresear.ch/t/blob-aggregation-step-towards-more-efficient-blobs/21624) | Подписанные части, deadlines, независимые агрегаторы и fallback ранее предложены |
| S24 | [Saif, Migliorini, Spoto — Adaptive Multi-Factor Scoring in Shared Blob](https://www.researchgate.net/publication/389905456_Adaptive_Multi-Factor_Scoring_in_Shared_Blob_for_Improving_Data_Availability_in_Layer_2_Blockchains), [DOI](https://doi.org/10.1109/ICBC64466.2025.11114451) | Близкий scoring/fairness подход AMFS; используется авторский текст, comparator явно адаптирован |
| S25 | [Wang, Crapis, Moallemi — Combined Transaction Posting and Pricing](https://arxiv.org/abs/2505.19556) | Пороговые price/queue решения также не являются новой идеей сами по себе |
| S26 | [Shreedhar, Varghese — Efficient Fair Queueing using Deficit Round Robin](https://repository.library.washu.edu/cse_research/339/) | Источник DRR; producer aggregation, reserve и attempt ledger — конкретизация BB-1 |

ТЗ не переносит численные выигрыши из чужих статей на BlobBus. AMFS/BAM comparators используют общий codec, admission и resources BB-1 с явно описанным mapping. Результаты адаптации нельзя называть независимым воспроизведением оригинальной статьи/продукта без полного совпадения методики.

## 4. Доставка, безопасность и эксплуатация

| Код | Источник | Использование |
|---|---|---|
| S27 | [Apache Kafka: Design / Delivery semantics](https://kafka.apache.org/41/design/design/) | Разграничение delivery и application side effects |
| S28 | [Transactional Outbox pattern](https://microservices.io/patterns/data/transactional-outbox.html) | Атомарный outbox и необходимость идемпотентного consumer |
| S29 | [RFC9162: Certificate Transparency v2](https://www.rfc-editor.org/rfc/rfc9162.html) | Контекст inclusion/consistency; BB-1 не объявляется реализацией CT |
| S30 | [OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) и [CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) | BFF session, cookies, CSRF, секреты |
| S31 | [W3C WCAG2.2](https://www.w3.org/TR/WCAG22/) | Accessibility критерии интерфейса |
| S32 | [Docker Compose startup order](https://docs.docker.com/compose/how-tos/startup-order/) | Health/readiness dependencies вместо «container started» |
| S33 | [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use) | Минимальные permissions, pinned actions, safe PR workflows |
| S34 | [Prometheus metric naming](https://prometheus.io/docs/practices/naming/) | Units, counters и bounded cardinality |
| S35 | [PostgreSQL continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html) | Base backup/WAL и restore; конкретный DR profile проверяется учением |
| S36 | [SQLite WAL](https://sqlite.org/wal.html) и [Online Backup API](https://sqlite.org/backup.html) | Durability и согласованные локальные backups |

## 5. Как пользоваться источниками при реализации

При M0 записать commit/version, URL и дату проверки критических зависимостей. Сохранить локальные license notices/SBOM, не копировать код без проверки лицензии. Если внешняя документация изменилась, применить qualification gate; внешний README не меняет молча BB-1 wire contract. Для научной работы отделять три вида утверждений: установленный prior art, собственное проектное решение, результат собственных измерений. Последний появляется только после выполнения benchmark/test campaign.

В этом архиве нет результатов реализации и нет заранее подтвержденной экономии. Приведенные формулы и тестовые ожидания задают то, что предстоит проверить; они не заменяют экспериментальные evidence packages.

## 6. Критерии курсовой и дополнительные первичные источники

| Код | Источник и дата проверки | Использование |
|---|---|---|
| COURSE-2026 | Предоставленный заказчиком PDF «Критерии выполнения и защиты курсовой работы», ГУАП, дисциплина «Проектирование информационных систем», преподаватель Мирошниченко Н.И., Санкт-Петербург2026;25страниц; проверен28.11.2026 | с.4–6 контекст/тема;7 UML;8 дизайн/экраны/localCRUD;9cloud/optionalAI;10–14структураотчёта;15–17оформление;18–19защита;20–21баллы |
| S37 | [ГУАП: нормативная документация для учебного процесса](https://guap.ru/c/regdocs/docs/uch), проверено28.11.2026 | Официальные бланки по подразделениям, правила оформления и ссылка на библиографический стандарт; выбор бланка по фактическому институту |
| S38 | [Supabase: Connecting to Postgres](https://supabase.com/docs/guides/database/connecting-to-postgres) и [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security), проверено28.11.2026 | Возможности remote SQL connections/TLS и принцип RLS; конкретные роли, гранты, limits и модель BFF в24 — наши проектные решения |
| S39 | [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) и [SSL Support](https://www.postgresql.org/docs/current/libpq-ssl.html), проверено28.11.2026 | Default-deny, owner/BYPASSRLS границы, verification сервера; версию фактической remote PG фиксирует deployment qualification |

SHA-256 точных bytes входного COURSE-2026: `5f1d91f929ec4462a6290321c0689f52f252ecf2dc44aa309c84229be17b9894`. Имя входного файла: `Критериивыполненияизащитыкурсовойработы.pdf`. В архиве MD сохранены требования/ссылки на страницы и матрица; оригинальный PDF остаётся предоставленным исходником. Этот источник не является публичной веб-страницей, его не следует цитировать как произвольный найденный в интернете учебный стандарт.

Официальный основной бланк: [kurs.docx](https://fs.guap.ru/regdocs/2023/uch/titl/kurs.docx); вариант института8: [kurs_8.docx](https://fs.guap.ru/regdocs/2023/uch/titl/kurs_8.docx). Ссылки подтверждены на официальной странице S37; соответствие конкретному подразделению и заполнение реквизитов проверяются при подготовке фактического отчёта. Не заменять бланк собственной похожей обложкой. Веб-страница S37 доступна и прочитана; двоичные DOCX на этой стадии не использовались для заполнения отчёта.

В учебном отчёте инженерные IDs S01–S39/COURSE-2026 служат рабочей картой. Финальная нумерация источников формируется по первому упоминанию в тексте по требованиям COURSE-2026, с.13,16; `reference-map` сохраняет соответствие. Наличие сохранённой ссылки не означает выполненную интеграцию, проверенную производительность или полученные учебные баллы.

# MyWorkspace 2.0.0 Foundation

Корпоративная рабочая среда с единым интерфейсом для инструментов, аналитики и данных.

- **Главная** — быстрый доступ к FBS Сканеру, FBS Конвертеру, рабочим Google Таблицам и калькулятору.
- **Калькулятор остатков** — расчёт по отчётам склада и заказов, сопоставление по баркодам или справочнику и экспорт в Excel. Файлы обрабатываются в браузере.
- **Библиотека** — импорт FBS Scanner JSON 1.2 и каталога номенклатуры XLSX, остатков зоны Scanner и заявленных остатков WB FBS (XLSX), проверка и скачивание оригиналов из локальной IndexedDB.
- **Beltanee Analytics** — складской обзор FBS по выбранной сохранённой выгрузке с повторной проверкой оригинала.
- **Приложения, Центр управления, Настройки** — информационные экраны о назначении разделов.

Навигация описана в `src/workspace.js`, общий интерфейс — в `index.html` и `src/workspace.css`. Калькулятор остаётся отдельным модулем. Сохранённые данные прежних разделов остаются в браузере.

## Запуск и проверка

Используйте pnpm 10, как в CI.

```bash
pnpm install --frozen-lockfile
pnpm dev
pnpm build
node tests/stock-calculator.mjs
node --test tests/data-library.mjs tests/fbs-snapshot.mjs tests/product-catalog.mjs tests/fbs-stock.mjs
```

Автоматическое развёртывание сайта через GitHub Pages привязано к ветке `main`.

## Проверка библиотеки в браузере

Выполните сборку и запустите `pnpm preview --port 4173 --strictPort`. При доступном
Node-модуле Playwright с установленным Chromium запустите
`node tests/data-library-browser.mjs`. При необходимости задайте путь к Chromium
через `MW_CHROMIUM`. Тест импортирует только синтетические файлы и использует
изолированный профиль браузера. Для проверки складского обзора запустите
`node tests/fbs-snapshot-browser.mjs` с теми же настройками.

Для проверки импорта каталога и поиска запустите `node tests/product-catalog-browser.mjs`.

Для браузерной проверки двух профилей остатков запустите `node tests/fbs-stock-browser.mjs`.

## MW-DEV-006 · локальный checkpoint

Настройка локального сценария, Scanner Bridge и проверки владельцем
описаны в [USER_GUIDE.txt](USER_GUIDE.txt). Фоновое расписание и автоматическая
публикация WB в браузере отсутствуют.

```bash
node --test tests/data-library.mjs tests/fbs-snapshot.mjs tests/product-catalog.mjs tests/fbs-stock.mjs tests/web-edition.mjs
node scripts/build-scanner-bridge.mjs
```

Сборка расширения создаёт `dist-extension/scanner-bridge` без операционных
данных. Новый браузерный сценарий выполняется командой
`node tests/web-edition-browser.mjs` на production preview.

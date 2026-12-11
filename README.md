# Tiger Database Studio

A desktop database client for macOS and Windows that supports PostgreSQL, MySQL, MariaDB, SQLite, SQL Server, Oracle, IBM i (AS400), Db2 for LUW, ClickHouse and MongoDB.

## Repository layout

| Path | Contents |
|---|---|
| `apps/web` | User interface (React, Vite, Tailwind CSS, CodeMirror) |
| `apps/local-service` | Local API service (NestJS): connections, queries, history |
| `apps/local-service/java` | Java bridge for IBM i and custom JDBC drivers |
| `apps/desktop` | Electron shell and packaging scripts |
| `packages/contracts` | Types shared by the UI and the service |
| `vendor/` | Bundled Java 21 runtime (`vendor/jre`), jt400 (`vendor/java`) and native npm packages (`vendor/npm`) |

## Features

- **Connections:** connection test before saving, SSL, SSH tunnels (password or private key), passwords stored in the OS keychain, environment labels (Development / Test / Staging / Production) and read-only connections enforced by the service.
- **SQL editor:** context-aware autocompletion, formatting, snippets, parameterized queries (`:name`, `?`), statement-by-statement script execution, error locations, configurable shortcuts, and opening or saving `.sql` files.
- **Safety:** confirmation for risky statements and a row-count preview before UPDATE/DELETE (always on production connections). Optional manual transaction mode with Commit and Rollback.
- **Results:** cell range selection with summary statistics, in-result search, a value viewer for JSON, XML and binary data, copying in several formats, multiple result sets, configurable date formats, and export to CSV, Excel, JSON, SQL and Markdown.
- **Editing query results:** when a SELECT reads from a single table and includes its primary key, rows can be edited in place (F2) or in a side panel without writing SQL. Changes are saved in a single transaction.
- **Data Viewer:** paging, sorting, filtering, inserting, updating and deleting rows, foreign-key navigation, CSV/Excel import, and streaming export of whole tables.
- **Schema tools:** structure, DDL, table designer, ER diagram, EXPLAIN plan tree, schema comparison with sync scripts, and an Activity Monitor for sessions and locks.

### Database support

| Feature | PostgreSQL | MySQL / MariaDB | SQLite | SQL Server | Oracle | IBM i | Db2 for LUW | ClickHouse |
|---|---|---|---|---|---|---|---|---|
| Row editing | ✓ | ✓ | ✓ | ✓ | ✓ | ✓¹ | ✓ | — |
| Query cancel / timeout | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ | ✓ |
| Functions / procedures | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ | — |
| EXPLAIN | ✓ | ✓ | ✓ | ✓ | ✓ | — | — | ✓ |
| SSL | ✓ | ✓ | — | ✓ | ✓ (TCPS) | ✓ | ✓ | ✓ (HTTPS) |
| SSH tunnel | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ | ✓ |
| Default port | 5432 | 3306 | — | 1433 | 1521 | 8471 | 50000 | 8123 |

¹ Uses commitment control; tables must be journaled.

PostgreSQL, MySQL and SQLite are tested against real servers. The SQL Server, Oracle, IBM i, Db2 for LUW and ClickHouse drivers are covered by unit tests only.

### Notes

- **JDBC drivers:** additional drivers can be added under **Drivers**, either downloaded from Maven Central with checksum verification or added from local `.jar` files. Each driver is loaded in its own class loader.
- **Default schema:** each query tab has a schema selector that resolves unqualified table names (`search_path`, `USE`, `CURRENT_SCHEMA` or JDBC `setSchema`, depending on the database).
- **IBM i:** uses JTOpen (jt400). SQL PL blocks end with a line containing only `/`. EXPLAIN is not supported.
- **Db2 for LUW:** uses the IBM Data Server Driver for JDBC (`com.ibm.db2:jcc`), which is licensed by IBM and not bundled. Add it under **Drivers** (download from Maven Central or add `db2jcc4.jar`); a Db2 connection without a selected driver uses the most recently changed Db2 driver. The explorer reads the SYSCAT catalog views, and table DDL is built from the catalog. SQL PL blocks end with a line containing only `/`. EXPLAIN is not supported yet.
- **DDL:** DDL from database generators (Oracle `DBMS_METADATA`, IBM i `GENERATE_SQL`, ClickHouse, SQLite) is re-indented: one column or constraint per line. Views, triggers and routines keep their source text.
- **Oracle:** uses the `oracledb` Thin driver, so Oracle Instant Client is not required (Oracle 12.1 or later). PL/SQL blocks end with a line containing only `/`.
- **MongoDB:** the query editor accepts mongosh syntax, for example `db.users.find({ age: { $gt: 30 } }).sort({ name: 1 }).limit(20)`, `db.orders.aggregate([...])`, `db.runCommand({ dbStats: 1 })` and `show collections`. Commands are parsed, not evaluated, so variables and JavaScript expressions are not supported. Arguments may use BSON helpers such as `ObjectId()`, `ISODate()` and `NumberLong()`. Databases appear as schemas and collections as tables; the structure view infers fields from sample documents. The Data Viewer pages, sorts and filters documents and edits them by `_id`: edited values keep the type the field already has (ObjectId, date, number…), a mongosh literal such as `NumberLong(5)` is taken as written, and changes run in one transaction on replica sets. The editor completes collections, methods, field names (from sample documents), `$` operators and `$field` paths. Format lays out commands with Prettier-style line breaks (objects, pipelines and long cursor chains). Explain shows the query planner's winning plan for find, aggregate, count, distinct, update and delete commands without running them. Running queries can be cancelled, and the Activity Monitor lists running operations and stops them with `killOp` (users without the `inprog` privilege see only their own). Read-only connections allow only read commands. Documents in the Data Viewer and in query results can be shown as a table or as a read-only tree (Key, Value, BSON type) with expand/collapse and copy. The result of a single `find()` / `findOne()` can also be edited in place when it returns `_id` and uses no projection beyond plain field inclusion or exclusion. Import, full-table export, ER diagram and schema comparison are not available for MongoDB yet. Atlas clusters connect through the DNS seed list (`mongodb+srv`) option.
- **Java:** end users do not need Java. The application bundles an Eclipse Temurin 21 JRE.

## Development

Requirements: Node.js, pnpm, and JDK 11 or later (needed only to build the Java bridge).

```bash
pnpm install
pnpm --filter local-service build:java   # build the Java bridge and unpack the bundled JRE (offline)
pnpm dev:desktop
```

The service listens on `http://127.0.0.1:4317` and the UI on `http://127.0.0.1:5173`. Without a JDK, everything except IBM i and custom JDBC drivers still works.

Application data (connections, history, saved queries) is stored in `studio.sqlite` in the platform's application data folder:

| Platform | Folder |
|---|---|
| macOS | `~/Library/Application Support/Tiger Database Studio/` |
| Windows | `%APPDATA%\Tiger Database Studio\` |
| Linux | `~/.local/share/tiger-database-studio/` |

Passwords are stored in the OS credential store, not in this file. Migrations run on startup (`apps/local-service/src/database/migrations.ts`).

Tests and checks:

```bash
pnpm --filter local-service test
pnpm --filter local-service test:e2e
pnpm --filter local-service lint
pnpm --filter web test
pnpm --filter web lint
```

### Bundled Java runtime

JRE archives for Windows x64 and macOS arm64 are stored in `vendor/jre/` and pinned with SHA-256 checksums in `vendor/jre/jre.lock.json`. Use `pnpm vendor:jre -- --platform <platform>` to add another platform and `pnpm vendor:jre -- --update` to move to a newer Java 21 release.

When packaging, the JDK tools in `bin/` (keytool, jwebserver, etc.) are removed; only the `java` launcher used by the JDBC bridge is kept.

### Vendored npm packages

`better-sqlite3`, `@napi-rs/keyring` (with its binaries for Windows, macOS and Linux on x64/arm64) and `node-addon-api` are installed from tarballs in `vendor/npm/`, because some private registries (e.g. Nexus mirrors) do not carry them. `apps/local-service/package.json` points to them with `file:` specifiers, and `pnpm-workspace.yaml` overrides the dependencies they pull in (keyring's platform packages, `node-addon-api`); keyring binaries for other platforms are dropped. Packaging unpacks the same tarballs into the app, so neither install nor packaging needs these packages from a registry.

To update, download the new versions with `npm pack <name>@<version> --pack-destination vendor/npm`, update the file names in both files, remove the old tarballs and run `pnpm install`.

### Icons

The icons come from [Lucide](https://lucide.dev) (ISC license) and are vendored in `apps/web/src/icons/`. To add an icon, put its SVG elements in `icon-data.ts` and export a component from `index.ts`.

## Packaging

```bash
pnpm package:all          # macOS dmg/zip and Windows installer, portable exe and zip
pnpm package:mac
pnpm package:win
pnpm package:desktop:dir  # unpacked app, for quick testing
```

Output goes to `apps/desktop/release/`. The version comes from the root `package.json`. Additional options for `apps/desktop/scripts/package.mjs` are `--mac`, `--win`, `--linux`, `--x64`, `--arm64`, `--dir`, `--skip-build`, `--clean`, `--offline` and `--no-jre`.

### Releases and updates

Installed apps check GitHub Releases for new versions (`apps/desktop/src/updater.cjs`): at startup, every six hours and from **Help → Check for Updates…** or the About dialog. The Windows installer and the Linux AppImage download the update in the background and install it on restart; macOS (unsigned), the Windows portable exe and the zip builds show the new version and open its download page.

To release a version:

1. Set `version` in the root `package.json` (e.g. `0.2.0`) and commit it.
2. Push a matching tag: `git tag v0.2.0` and `git push origin v0.2.0`.

The Release workflow (`.github/workflows/release.yml`) builds Windows, macOS and Linux packages, uploads them with `latest*.yml` to a draft release and publishes it once every platform succeeded. A local build can be uploaded with `pnpm package:desktop -- --publish` and a `GH_TOKEN` environment variable.

The app icon is a database cylinder whose rings are tiger stripes. Its artwork is defined in `apps/desktop/scripts/icon-artwork.mjs`; run `node apps/desktop/scripts/build-icons.mjs` (Chrome or Edge required, any OS) to regenerate the SVG, PNG, ICNS and ICO icons and the UI favicon.

The Windows portable build keeps its data in a `Tiger Database Studio Data` folder next to the executable. Passwords remain in the Windows Credential Manager of each machine, so they must be entered again on another computer.

### Environment variables

| Variable | Description |
|---|---|
| `TIGER_USER_DATA_DIR` | Data folder of the desktop app |
| `TIGER_DATA_DIR` | Folder containing the service's `studio.sqlite` |
| `TIGER_SESSION_TOKEN` | Service auth token. Electron generates it; without it, auth is disabled in development only |
| `TIGER_ALLOWED_ORIGINS` | Extra CORS origins, comma-separated |
| `LOCAL_SERVICE_PORT` | Service port (`0` picks a free port) |
| `TIGER_JAVA_HOME` | Java used by the JDBC bridge. Falls back to `<TIGER_JAVA_DIR>/jre`, then `JAVA_HOME` and `PATH` |
| `TIGER_JAVA_DIR` | Folder containing the bridge and driver jars (default: `apps/local-service/java`) |

### Code signing

The macOS build is signed ad hoc, so Gatekeeper warns on first launch. Distribution requires an Apple Developer ID with notarization on macOS and a code signing certificate on Windows (`CSC_LINK` / `CSC_KEY_PASSWORD`).

# Local Service

NestJS API used by the TUKAKA Database Studio UI. It owns the application database (`studio.sqlite`), database connections and query execution. In the packaged app it runs inside Electron; see the [root README](../../README.md) for the overall setup.

## Commands

```bash
pnpm --filter local-service start:dev   # http://127.0.0.1:4317, health check at /health
pnpm --filter local-service build
pnpm --filter local-service build:java  # Java bridge for IBM i and JDBC drivers (requires a JDK)
pnpm --filter local-service test
pnpm --filter local-service test:e2e
pnpm --filter local-service lint
```

## Layout

| Path | Contents |
|---|---|
| `src/connections` | Connection profiles, collections and database endpoints |
| `src/credentials` | Password storage in the OS credential store |
| `src/drivers` | Database drivers, script runner and transaction sessions |
| `src/jdbc-drivers` | Custom JDBC driver management |
| `src/queries` | Query history and saved queries |
| `src/database` | Application database and migrations |
| `java/` | JDBC bridge source (`java/src`) and build output |
| `scripts/build-java.mjs` | Builds the bridge and unpacks the bundled JRE |

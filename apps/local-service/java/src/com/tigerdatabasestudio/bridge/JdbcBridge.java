package com.tigerdatabasestudio.bridge;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Tiger Database Studio JDBC bridge.
 *
 * The Node.js service starts this process and talks to it over stdin/stdout,
 * one JSON message per line:
 *
 *   request:  {"id": 1, "op": "query", ...}
 *   response: {"id": 1, "ok": true, "result": {...}}
 *             {"id": 1, "ok": false, "error": {"message": "...", "sqlState": "...", "code": 0}}
 *
 * Operations: open, query, batch, cancel, close, ping. Requests are handled in
 * parallel. The process exits when stdin closes (the service has stopped).
 */
public final class JdbcBridge {
    static final String VERSION = "1";

    /** Maximum LOB length read per cell (characters/bytes). */
    private static final int MAX_LOB = 1_048_576;

    private static final Map<String, DataSource> SOURCES = new ConcurrentHashMap<>();
    private static final Map<String, Statement> RUNNING = new ConcurrentHashMap<>();
    /** Manual transaction sessions: dedicated connections with auto-commit off. */
    private static final Map<String, Session> SESSIONS = new ConcurrentHashMap<>();
    private static final AtomicLong HANDLES = new AtomicLong();
    private static final Object OUTPUT_LOCK = new Object();
    private static PrintStream out;

    private JdbcBridge() {}

    public static void main(String[] args) throws Exception {
        out = new PrintStream(System.out, true, "UTF-8");
        // Keep drivers that log to stdout from corrupting the protocol.
        System.setOut(System.err);

        ExecutorService workers = Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "tiger-jdbc");
            thread.setDaemon(true);
            return thread;
        });

        send(event("ready"));

        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.trim().isEmpty()) continue;
            final String request = line;
            workers.submit(() -> handle(request));
        }

        for (DataSource source : SOURCES.values()) source.close();
        System.exit(0);
    }

    private static Map<String, Object> event(String name) {
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("event", name);
        message.put("version", VERSION);
        message.put("java", System.getProperty("java.version"));
        return message;
    }

    @SuppressWarnings("unchecked")
    private static void handle(String line) {
        Object id = null;
        Map<String, Object> response = new LinkedHashMap<>();

        try {
            Map<String, Object> request = (Map<String, Object>) Json.parse(line);
            id = request.get("id");
            response.put("id", id);
            response.put("ok", true);
            response.put("result", dispatch(request));
        } catch (Throwable error) {
            response.clear();
            response.put("id", id);
            response.put("ok", false);
            response.put("error", describe(error));
        }

        send(response);
    }

    private static Map<String, Object> describe(Throwable error) {
        Map<String, Object> details = new LinkedHashMap<>();
        String message = error.getMessage();
        boolean expected = error instanceof SQLException
            || error instanceof IllegalStateException
            || error instanceof IllegalArgumentException
            || error instanceof java.io.IOException;
        if (expected && message != null && !message.isEmpty()) {
            details.put("message", message);
        } else {
            // For non-SQL errors (e.g. NegativeArraySizeException: "-186369") the message
            // alone is meaningless, so the type and location are sent as well.
            StringBuilder text = new StringBuilder(error.getClass().getName());
            if (message != null && !message.isEmpty()) text.append(": ").append(message);
            StackTraceElement[] frames = error.getStackTrace();
            for (int i = 0; i < Math.min(4, frames.length); i++) {
                text.append("\n    at ").append(frames[i]);
            }
            details.put("message", text.toString());
            // The full stack trace goes to the service log.
            System.err.println("[bridge] request failed:");
            error.printStackTrace(System.err);
        }
        if (error instanceof SQLException) {
            details.put("sqlState", ((SQLException) error).getSQLState());
            details.put("code", ((SQLException) error).getErrorCode());
        }
        return details;
    }

    private static void send(Object message) {
        String json = Json.stringify(message);
        synchronized (OUTPUT_LOCK) {
            out.println(json);
        }
    }

    // ------------------------------------------------------------------ ops

    @SuppressWarnings("unchecked")
    private static Object dispatch(Map<String, Object> request) throws Exception {
        String op = String.valueOf(request.get("op"));

        switch (op) {
            case "ping": {
                return event("pong");
            }
            case "open": {
                Properties properties = new Properties();
                Object props = request.get("properties");
                if (props instanceof Map) {
                    for (Map.Entry<String, Object> entry : ((Map<String, Object>) props).entrySet()) {
                        properties.setProperty(entry.getKey(), String.valueOf(entry.getValue()));
                    }
                }
                if (request.get("user") != null) properties.setProperty("user", String.valueOf(request.get("user")));
                if (request.get("password") != null) properties.setProperty("password", String.valueOf(request.get("password")));

                String driverClass = (String) request.get("driverClass");
                List<String> jars = stringList(request.get("jars"));
                Driver driver = null;

                if (!jars.isEmpty()) {
                    // User-defined driver: loaded from its own class loader.
                    driver = Drivers.load(jars, driverClass);
                } else if (driverClass != null) {
                    Class.forName(driverClass);
                }

                DataSource source = new DataSource(
                    String.valueOf(request.get("url")),
                    properties,
                    intValue(request.get("poolSize"), 5),
                    driver
                );

                // Validate the connection details right away.
                Connection connection = source.acquire();
                source.release(connection, false);

                String handle = "s" + HANDLES.incrementAndGet();
                SOURCES.put(handle, source);

                Map<String, Object> result = new LinkedHashMap<>();
                result.put("handle", handle);
                return result;
            }
            case "query": {
                return query(request);
            }
            case "drivers": {
                // JDBC driver classes in the jars (META-INF/services/java.sql.Driver).
                Map<String, Object> result = new LinkedHashMap<>();
                result.put("classes", Drivers.discover(stringList(request.get("jars"))));
                return result;
            }
            case "meta": {
                return Metadata.read(source(request), request);
            }
            case "batch": {
                return batch(request);
            }
            case "cancel": {
                Statement statement = RUNNING.get(String.valueOf(request.get("queryId")));
                Map<String, Object> result = new LinkedHashMap<>();
                if (statement != null) statement.cancel();
                result.put("cancelled", statement != null);
                return result;
            }
            case "begin": {
                DataSource source = source(request);
                Connection connection = source.acquire();
                try {
                    connection.setAutoCommit(false);
                } catch (SQLException error) {
                    source.release(connection, true);
                    throw error;
                }
                String id = "t" + HANDLES.incrementAndGet();
                SESSIONS.put(id, new Session(source, connection));
                Map<String, Object> result = new LinkedHashMap<>();
                result.put("session", id);
                return result;
            }
            case "commit": {
                Session session = session(request);
                try {
                    session.connection.commit();
                } catch (SQLException error) {
                    if (isConnectionError(error)) session.broken = true;
                    throw error;
                }
                return new LinkedHashMap<String, Object>();
            }
            case "rollback": {
                Session session = session(request);
                try {
                    session.connection.rollback();
                } catch (SQLException error) {
                    if (isConnectionError(error)) session.broken = true;
                    throw error;
                }
                return new LinkedHashMap<String, Object>();
            }
            case "end": {
                // Uncommitted changes are rolled back (release performs a rollback).
                Session session = SESSIONS.remove(String.valueOf(request.get("session")));
                if (session != null) session.source.release(session.connection, session.broken);
                return new LinkedHashMap<String, Object>();
            }
            case "changePassword": {
                return changeIbmiPassword(request);
            }
            case "close": {
                DataSource source = SOURCES.remove(String.valueOf(request.get("handle")));
                if (source != null) {
                    // Open transaction sessions of this pool are rolled back and closed.
                    SESSIONS.entrySet().removeIf(entry -> {
                        if (entry.getValue().source != source) return false;
                        entry.getValue().source.release(entry.getValue().connection, true);
                        return true;
                    });
                    source.close();
                }
                return new LinkedHashMap<String, Object>();
            }
            default:
                throw new IllegalArgumentException("Unknown operation: " + op);
        }
    }

    private static Session session(Map<String, Object> request) {
        Session session = SESSIONS.get(String.valueOf(request.get("session")));
        if (session == null) throw new IllegalStateException("The transaction session is closed.");
        if (session.broken) throw new SessionLostException("The connection of this transaction was lost.");
        return session;
    }

    /** A dedicated connection and the pool it belongs to. */
    static final class Session {
        final DataSource source;
        final Connection connection;
        volatile boolean broken;

        Session(DataSource source, Connection connection) {
            this.source = source;
            this.connection = connection;
        }
    }

    /** The session's connection was lost: the client should close the session. */
    static final class SessionLostException extends IllegalStateException {
        SessionLostException(String message) { super(message); }
    }

    private static DataSource source(Map<String, Object> request) {
        DataSource source = SOURCES.get(String.valueOf(request.get("handle")));
        if (source == null) throw new IllegalStateException("Connection handle is closed.");
        return source;
    }

    @SuppressWarnings("unchecked")
    /**
     * Changes an IBM i user profile password with jt400's AS400.changePassword,
     * which goes through the sign-on server and also works for an expired
     * password. jt400 is used through reflection, because a user-supplied
     * version lives in its own class loader.
     */
    private static Map<String, Object> changeIbmiPassword(Map<String, Object> request) throws Exception {
        String host = String.valueOf(request.get("host"));
        String user = String.valueOf(request.get("user"));
        char[] current = String.valueOf(request.get("currentPassword")).toCharArray();
        char[] next = String.valueOf(request.get("newPassword")).toCharArray();
        boolean secure = Boolean.TRUE.equals(request.get("secure"));
        List<String> jars = stringList(request.get("jars"));

        ClassLoader loader = jars.isEmpty() ? JdbcBridge.class.getClassLoader() : Drivers.classLoader(jars);
        Class<?> type = Class.forName(
            secure ? "com.ibm.as400.access.SecureAS400" : "com.ibm.as400.access.AS400", true, loader);
        Object system = type.getConstructor(String.class, String.class).newInstance(host, user);

        try {
            // Never show jt400's sign-on dialogs.
            type.getMethod("setGuiAvailable", boolean.class).invoke(system, false);
            try {
                type.getMethod("changePassword", char[].class, char[].class).invoke(system, current, next);
            } catch (NoSuchMethodException older) {
                type.getMethod("changePassword", String.class, String.class)
                    .invoke(system, new String(current), new String(next));
            }
        } catch (java.lang.reflect.InvocationTargetException failure) {
            Throwable cause = failure.getCause() != null ? failure.getCause() : failure;
            String message = cause.getMessage() != null ? cause.getMessage() : cause.getClass().getSimpleName();
            // AS400SecurityException carries a return code that identifies the reason.
            try {
                Object code = cause.getClass().getMethod("getReturnCode").invoke(cause);
                message = message + " (return code " + code + ")";
            } catch (NoSuchMethodException ignored) {
                // Not a security exception (e.g. a network error).
            }
            throw new IllegalStateException(message, cause);
        } finally {
            java.util.Arrays.fill(current, '\0');
            java.util.Arrays.fill(next, '\0');
            try {
                type.getMethod("disconnectAllServices").invoke(system);
            } catch (Exception ignored) {
                // Nothing to close.
            }
        }

        return new LinkedHashMap<>();
    }

    private static Map<String, Object> query(Map<String, Object> request) throws Exception {
        DataSource source = source(request);
        String sql = String.valueOf(request.get("sql"));
        List<Object> parameters = request.get("params") instanceof List
            ? (List<Object>) request.get("params")
            : new ArrayList<>();
        int maxRows = intValue(request.get("maxRows"), 1000);
        int timeoutSeconds = intValue(request.get("timeoutSeconds"), 0);
        String queryId = request.get("queryId") != null ? String.valueOf(request.get("queryId")) : null;

        String schema = request.get("schema") != null ? String.valueOf(request.get("schema")) : null;

        // Manual transaction: the session's connection is used and not returned to the pool.
        Session session = request.get("session") != null ? session(request) : null;
        Connection connection = session != null ? session.connection : source.acquire();
        boolean broken = false;
        Statement statement = null;
        // Restore the default schema before returning the connection to the pool.
        boolean schemaChanged = false;
        String originalSchema = null;
        // "catalog": schemas appear as catalogs (e.g. MySQL); "none": no schemas.
        String mode = null;

        try {
            if (schema != null && !schema.isEmpty()) {
                mode = source.metaMode(connection.getMetaData());
                if (!"none".equals(mode)) {
                    originalSchema = currentSchema(connection, mode);
                    schemaChanged = true;
                    applySchema(connection, mode, schema);
                }
            }

            boolean hasResultSet;

            if (parameters.isEmpty()) {
                statement = connection.createStatement();
                prepare(statement, maxRows, timeoutSeconds, queryId);
                hasResultSet = statement.execute(sql);
            } else {
                PreparedStatement prepared = connection.prepareStatement(sql);
                statement = prepared;
                bind(prepared, parameters);
                prepare(statement, maxRows, timeoutSeconds, queryId);
                hasResultSet = prepared.execute();
            }

            Map<String, Object> last = null;
            long affected = 0;
            int statementCount = 0;

            while (true) {
                if (hasResultSet) {
                    statementCount++;
                    try (ResultSet resultSet = statement.getResultSet()) {
                        last = readResultSet(resultSet, maxRows);
                    }
                } else {
                    int updateCount = statement.getUpdateCount();
                    if (updateCount == -1) break;
                    statementCount++;
                    affected += updateCount;
                }
                hasResultSet = statement.getMoreResults();
            }

            Map<String, Object> result = last != null ? last : new LinkedHashMap<>();
            if (last == null) {
                result.put("columns", new ArrayList<>());
                result.put("rows", new ArrayList<>());
                result.put("truncated", false);
            }
            result.put("affected", affected);
            result.put("statementCount", Math.max(statementCount, 1));
            return result;
        } catch (SQLException error) {
            broken = isConnectionError(error);
            throw error;
        } finally {
            if (queryId != null) RUNNING.remove(queryId);
            if (statement != null) {
                try { statement.close(); } catch (SQLException ignored) { /* while closing */ }
            }
            if (schemaChanged && !broken) {
                try {
                    if (originalSchema == null) throw new SQLException("Unknown original schema.");
                    applySchema(connection, mode, originalSchema);
                } catch (SQLException | RuntimeException error) {
                    // If it cannot be restored, the connection is closed instead of returned to the pool.
                    broken = true;
                }
            }
            if (session != null) {
                if (broken) session.broken = true;
            } else {
                source.release(connection, broken);
            }
        }
    }

    private static String currentSchema(Connection connection, String mode) {
        try {
            return "catalog".equals(mode) ? connection.getCatalog() : connection.getSchema();
        } catch (SQLException | AbstractMethodError | RuntimeException error) {
            return null;
        }
    }

    /** JDBC 4.1 setSchema; SET SCHEMA for drivers that do not support it. */
    private static void applySchema(Connection connection, String mode, String schema) throws SQLException {
        if ("catalog".equals(mode)) {
            connection.setCatalog(schema);
            return;
        }
        try {
            connection.setSchema(schema);
            return;
        } catch (SQLFeatureNotSupportedException | AbstractMethodError | UnsupportedOperationException error) {
            // Fall back to the SQL path below.
        }
        try (Statement statement = connection.createStatement()) {
            statement.execute("SET SCHEMA \"" + schema.replace("\"", "\"\"") + "\"");
        }
    }

    private static void prepare(Statement statement, int maxRows, int timeoutSeconds, String queryId) throws SQLException {
        // Rows beyond the limit are never fetched; one extra row detects truncation.
        statement.setMaxRows(maxRows + 1);
        if (timeoutSeconds > 0) statement.setQueryTimeout(timeoutSeconds);
        if (queryId != null) RUNNING.put(queryId, statement);
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> batch(Map<String, Object> request) throws Exception {
        DataSource source = source(request);
        List<Object> statements = (List<Object>) request.get("statements");

        Connection connection = source.acquire();
        boolean broken = false;

        try {
            connection.setAutoCommit(false);
            List<Object> affected = new ArrayList<>();

            for (int i = 0; i < statements.size(); i++) {
                Map<String, Object> item = (Map<String, Object>) statements.get(i);
                List<Object> parameters = item.get("params") instanceof List
                    ? (List<Object>) item.get("params")
                    : new ArrayList<>();

                try (PreparedStatement prepared = connection.prepareStatement(String.valueOf(item.get("sql")))) {
                    bind(prepared, parameters);
                    int count = prepared.executeUpdate();
                    Object expected = item.get("expectedRows");

                    if (expected != null && count != intValue(expected, count)) {
                        throw new SQLException(
                            "Statement " + (i + 1) + " affected " + count + " row(s) instead of " + expected
                                + ". The row may have been changed or deleted by someone else. No changes were saved."
                        );
                    }
                    affected.add(count);
                }
            }

            connection.commit();

            Map<String, Object> result = new LinkedHashMap<>();
            result.put("affected", affected);
            return result;
        } catch (SQLException error) {
            try { connection.rollback(); } catch (SQLException ignored) { broken = true; }
            broken = broken || isConnectionError(error);
            throw error;
        } finally {
            source.release(connection, broken);
        }
    }

    private static void bind(PreparedStatement statement, List<Object> parameters) throws SQLException {
        for (int i = 0; i < parameters.size(); i++) {
            Object value = parameters.get(i);
            if (value instanceof BigDecimal) statement.setBigDecimal(i + 1, (BigDecimal) value);
            else statement.setObject(i + 1, value);
        }
    }

    /**
     * Column label without delimiters. Some IBM i systems (e.g. with the Turkish
     * CCSID 1026, where the double quote is a variant character) return a
     * delimited alias such as AS "name" with its quotes; other drivers return
     * it without them.
     */
    static String columnLabel(ResultSetMetaData meta, int column) throws SQLException {
        return stripQuotes(meta.getColumnLabel(column));
    }

    /** Column type name (e.g. VARCHAR(50), DECIMAL(11,2)); null if the driver cannot report it. */
    static String columnTypeName(ResultSetMetaData meta, int column) {
        try {
            String name = meta.getColumnTypeName(column);
            if (name == null || name.isEmpty()) return null;
            String upper = name.toUpperCase();
            if (upper.contains("(")) return name;
            if (upper.matches(".*(CHAR|BINARY|GRAPHIC)$")) {
                int size = meta.getPrecision(column);
                return size > 0 ? name + "(" + size + ")" : name;
            }
            if (upper.matches("DECIMAL|NUMERIC|DEC")) {
                int precision = meta.getPrecision(column);
                return precision > 0 ? name + "(" + precision + "," + Math.max(0, meta.getScale(column)) + ")" : name;
            }
            return name;
        } catch (SQLException | RuntimeException error) {
            return null;
        }
    }

    static String stripQuotes(String label) {
        if (label != null && label.length() >= 2 && label.startsWith("\"") && label.endsWith("\"")) {
            return label.substring(1, label.length() - 1).replace("\"\"", "\"");
        }
        return label;
    }

    private static Map<String, Object> readResultSet(ResultSet resultSet, int maxRows) throws SQLException {
        ResultSetMetaData meta = resultSet.getMetaData();
        int count = meta.getColumnCount();
        List<Object> columns = new ArrayList<>();
        for (int i = 1; i <= count; i++) columns.add(columnLabel(meta, i));
        List<Object> columnTypes = new ArrayList<>();
        for (int i = 1; i <= count; i++) columnTypes.add(columnTypeName(meta, i));

        List<Object> rows = new ArrayList<>();
        boolean truncated = false;

        while (resultSet.next()) {
            if (rows.size() >= maxRows) { truncated = true; break; }
            Map<String, Object> row = new LinkedHashMap<>();
            for (int i = 1; i <= count; i++) {
                row.put(String.valueOf(columns.get(i - 1)), convert(resultSet.getObject(i)));
            }
            rows.add(row);
        }

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("columns", columns);
        result.put("columnTypes", columnTypes);
        result.put("rows", rows);
        result.put("truncated", truncated);
        return result;
    }

    /** Converts a JDBC value to a JSON-compatible type. */
    static Object convert(Object value) throws SQLException {
        if (value == null || value instanceof String || value instanceof Boolean) return value;
        if (value instanceof Integer || value instanceof Long || value instanceof Short || value instanceof Byte) return value;
        if (value instanceof Double || value instanceof Float) return value;
        if (value instanceof BigDecimal) {
            BigDecimal decimal = (BigDecimal) value;
            // Numbers JavaScript cannot represent exactly are sent as text.
            return decimal.precision() <= 15 ? decimal : decimal.toPlainString();
        }
        if (value instanceof BigInteger) return value.toString();
        if (value instanceof Timestamp) return ((Timestamp) value).toLocalDateTime().toString();
        if (value instanceof java.sql.Date || value instanceof java.sql.Time) return value.toString();
        if (value instanceof java.util.Date) return new Timestamp(((java.util.Date) value).getTime()).toLocalDateTime().toString();
        if (value instanceof byte[]) return hex((byte[]) value);
        if (value instanceof Clob) {
            Clob clob = (Clob) value;
            return clob.getSubString(1, (int) Math.min(clob.length(), MAX_LOB));
        }
        if (value instanceof Blob) {
            Blob blob = (Blob) value;
            return hex(blob.getBytes(1, (int) Math.min(blob.length(), MAX_LOB)));
        }
        return value.toString();
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2 + 2).append("0x");
        for (byte b : bytes) sb.append(String.format("%02X", b));
        return sb.toString();
    }

    private static boolean isConnectionError(SQLException error) {
        String state = error.getSQLState();
        return state != null && state.startsWith("08");
    }

    static List<String> stringList(Object value) {
        List<String> list = new ArrayList<>();
        if (value instanceof List) {
            for (Object item : (List<?>) value) {
                if (item != null) list.add(String.valueOf(item));
            }
        }
        return list;
    }

    static int intValue(Object value, int fallback) {
        if (value instanceof Number) return ((Number) value).intValue();
        if (value instanceof String) {
            try { return Integer.parseInt((String) value); } catch (NumberFormatException ignored) { return fallback; }
        }
        return fallback;
    }

    // ------------------------------------------------------------ data source

    /** Simple connection pool (at most `size` concurrent connections). */
    static final class DataSource {
        /** Maximum wait for a connection when the pool is full. */
        static final long ACQUIRE_TIMEOUT_SECONDS = 15;
        /** Connections idle longer than this are closed (same as the Node pools). */
        static final long IDLE_TIMEOUT_MS = 60_000;
        static final String BUSY_MESSAGE =
            "All connections to this database are busy (long-running queries or open transactions). "
                + "Try again when one finishes, or commit or roll back an open transaction.";

        private static final ScheduledExecutorService SWEEPER = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, "jdbc-idle-sweeper");
            thread.setDaemon(true);
            return thread;
        });

        /** An idle connection and when it was returned to the pool. */
        private static final class Idle {
            final Connection connection;
            final long since;
            Idle(Connection connection, long since) {
                this.connection = connection;
                this.since = since;
            }
        }

        private final String url;
        private final Properties properties;
        private final Semaphore permits;
        /** Most recently used first; oldest last. */
        private final Deque<Idle> idle = new ArrayDeque<>();
        /** Driver loaded from a separate class loader; null means DriverManager is used. */
        private final Driver driver;
        private final ScheduledFuture<?> sweep;

        DataSource(String url, Properties properties, int size, Driver driver) {
            this.url = url;
            this.properties = properties;
            this.permits = new Semaphore(Math.max(1, size));
            this.driver = driver;
            this.sweep = SWEEPER.scheduleWithFixedDelay(this::closeStale, 30, 30, TimeUnit.SECONDS);
        }

        /** Result of Metadata.detectMode (determined on first use). */
        private volatile String metaMode;

        String metaMode(java.sql.DatabaseMetaData md) throws SQLException {
            String mode = metaMode;
            if (mode == null) metaMode = mode = Metadata.detectMode(md);
            return mode;
        }

        private Connection connect() throws SQLException {
            if (driver == null) return DriverManager.getConnection(url, properties);

            Connection connection = driver.connect(url, properties);
            if (connection == null) {
                throw new SQLException(
                    "The driver " + driver.getClass().getName() + " does not accept the URL " + url + ".",
                    "08001"
                );
            }
            return connection;
        }

        Connection acquire() throws SQLException, InterruptedException {
            if (!permits.tryAcquire(ACQUIRE_TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
                throw new SQLException(BUSY_MESSAGE, "HYT00");
            }
            try {
                while (true) {
                    Idle entry;
                    synchronized (idle) { entry = idle.pollFirst(); }
                    if (entry == null) return connect();
                    if (isUsable(entry.connection)) return entry.connection;
                    closeQuietly(entry.connection);
                }
            } catch (SQLException | RuntimeException error) {
                permits.release();
                throw error;
            }
        }

        void release(Connection connection, boolean broken) {
            try {
                if (broken || connection.isClosed()) {
                    closeQuietly(connection);
                    return;
                }
                if (!connection.getAutoCommit()) {
                    connection.rollback();
                    connection.setAutoCommit(true);
                }
                synchronized (idle) { idle.addFirst(new Idle(connection, System.currentTimeMillis())); }
            } catch (SQLException error) {
                closeQuietly(connection);
            } finally {
                permits.release();
            }
        }

        /** Closes long-idle connections so they do not hold database sessions. */
        void closeStale() {
            long cutoff = System.currentTimeMillis() - IDLE_TIMEOUT_MS;
            List<Connection> stale = new ArrayList<>();
            synchronized (idle) {
                while (!idle.isEmpty() && idle.peekLast().since < cutoff) {
                    stale.add(idle.pollLast().connection);
                }
            }
            for (Connection connection : stale) closeQuietly(connection);
        }

        void close() {
            sweep.cancel(false);
            List<Connection> all = new ArrayList<>();
            synchronized (idle) {
                for (Idle entry : idle) all.add(entry.connection);
                idle.clear();
            }
            for (Connection connection : all) closeQuietly(connection);
        }

        private static boolean isUsable(Connection connection) {
            try {
                return !connection.isClosed() && connection.isValid(5);
            } catch (SQLException error) {
                return false;
            }
        }

        private static void closeQuietly(Connection connection) {
            try { connection.close(); } catch (SQLException ignored) { /* already closed */ }
        }
    }
}

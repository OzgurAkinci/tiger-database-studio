package com.tigerdatabasestudio.bridge;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * DatabaseMetaData-based explorer operations for generic JDBC drivers.
 *
 * Depending on the database, a "schema" is a JDBC schema (PostgreSQL, SQL
 * Server, Oracle) or a catalog (MySQL, MariaDB); when neither exists (SQLite)
 * a single "main" schema is shown.
 */
final class Metadata {
    static final String SCHEMA_MODE = "schema";
    static final String CATALOG_MODE = "catalog";
    static final String NONE_MODE = "none";
    static final String DEFAULT_SCHEMA = "main";

    /** Maximum number of tables whose foreign keys are read for a whole schema. */
    private static final int MAX_FK_TABLES = 500;

    private Metadata() {}

    static Map<String, Object> read(JdbcBridge.DataSource source, Map<String, Object> request) throws Exception {
        String kind = String.valueOf(request.get("kind"));
        String schema = request.get("schema") != null ? String.valueOf(request.get("schema")) : null;
        String table = request.get("table") != null ? String.valueOf(request.get("table")) : null;
        int maxRows = JdbcBridge.intValue(request.get("maxRows"), 100_000);

        Connection connection = source.acquire();
        boolean broken = false;

        try {
            DatabaseMetaData md = connection.getMetaData();
            String mode = source.metaMode(md);
            String catalog = CATALOG_MODE.equals(mode) ? schema : null;
            String schemaPattern = SCHEMA_MODE.equals(mode) ? schema : null;

            Map<String, Object> result = new LinkedHashMap<>();
            result.put("mode", mode);

            switch (kind) {
                case "info":
                    result.put("product", md.getDatabaseProductName());
                    result.put("version", md.getDatabaseProductVersion());
                    result.put("driver", md.getDriverName());
                    result.put("driverVersion", md.getDriverVersion());
                    result.put("currentSchema", currentSchema(connection, mode));
                    break;
                case "schemas":
                    result.put("rows", schemas(md, mode));
                    break;
                case "tables":
                    result.put("rows", tables(md, catalog, schemaPattern));
                    break;
                case "columns":
                    result.put("rows", columns(md, catalog, schemaPattern, table, maxRows));
                    break;
                case "indexes":
                    result.put("rows", indexes(md, catalog, schemaPattern, table));
                    break;
                case "foreignKeys":
                    result.put("rows", foreignKeys(md, catalog, schemaPattern, table));
                    break;
                case "routines":
                    result.put("rows", routines(md, catalog, schemaPattern));
                    break;
                default:
                    throw new IllegalArgumentException("Unknown metadata kind: " + kind);
            }

            return result;
        } catch (SQLException error) {
            String state = error.getSQLState();
            broken = state != null && state.startsWith("08");
            throw error;
        } finally {
            source.release(connection, broken);
        }
    }

    static String detectMode(DatabaseMetaData md) throws SQLException {
        try (ResultSet rs = md.getSchemas()) {
            if (rs.next()) return SCHEMA_MODE;
        } catch (SQLException ignored) {
            // Some drivers do not support schemas.
        }
        try (ResultSet rs = md.getCatalogs()) {
            if (rs.next()) return CATALOG_MODE;
        } catch (SQLException ignored) {
            // No catalogs either.
        }
        return NONE_MODE;
    }

    private static String currentSchema(Connection connection, String mode) {
        try {
            if (SCHEMA_MODE.equals(mode)) return connection.getSchema();
            if (CATALOG_MODE.equals(mode)) return connection.getCatalog();
        } catch (SQLException | AbstractMethodError ignored) {
            // Older drivers do not support getSchema().
        }
        return NONE_MODE.equals(mode) ? DEFAULT_SCHEMA : null;
    }

    private static List<Object> schemas(DatabaseMetaData md, String mode) throws SQLException {
        List<Object> names = new ArrayList<>();

        if (SCHEMA_MODE.equals(mode)) {
            try (ResultSet rs = md.getSchemas()) {
                while (rs.next()) names.add(rs.getString("TABLE_SCHEM"));
            }
        } else if (CATALOG_MODE.equals(mode)) {
            try (ResultSet rs = md.getCatalogs()) {
                while (rs.next()) names.add(rs.getString("TABLE_CAT"));
            }
        } else {
            names.add(DEFAULT_SCHEMA);
        }

        return names;
    }

    private static List<Object> tables(DatabaseMetaData md, String catalog, String schema) throws SQLException {
        List<Object> rows = new ArrayList<>();

        try (ResultSet rs = md.getTables(catalog, schema, "%", null)) {
            while (rs.next()) {
                String type = String.valueOf(rs.getString("TABLE_TYPE")).toUpperCase(Locale.ROOT);
                // System tables, synonyms, indexes etc. are not shown.
                boolean view = type.contains("VIEW");
                if (!view && !type.equals("TABLE") && !type.equals("BASE TABLE") && !type.equals("PARTITIONED TABLE")) {
                    continue;
                }

                Map<String, Object> row = new LinkedHashMap<>();
                row.put("name", rs.getString("TABLE_NAME"));
                row.put("type", view ? "view" : "table");
                rows.add(row);
            }
        }

        return rows;
    }

    private static List<Object> columns(
        DatabaseMetaData md, String catalog, String schema, String table, int maxRows
    ) throws SQLException {
        String tablePattern = table != null ? escape(md, table) : "%";
        List<Object> rows = new ArrayList<>();

        Set<String> primary = new HashSet<>();
        Set<String> foreign = new HashSet<>();
        if (table != null) {
            try (ResultSet rs = md.getPrimaryKeys(catalog, schema, table)) {
                while (rs.next()) primary.add(rs.getString("COLUMN_NAME"));
            } catch (SQLException ignored) {
                // No primary key information.
            }
            try (ResultSet rs = md.getImportedKeys(catalog, schema, table)) {
                while (rs.next()) foreign.add(rs.getString("FKCOLUMN_NAME"));
            } catch (SQLException ignored) {
                // No foreign key information.
            }
        }

        try (ResultSet rs = md.getColumns(catalog, schema, tablePattern, "%")) {
            while (rs.next()) {
                if (rows.size() >= maxRows) break;

                String name = rs.getString("COLUMN_NAME");
                String typeName = rs.getString("TYPE_NAME");
                int size = rs.getInt("COLUMN_SIZE");
                boolean sizeNull = rs.wasNull();
                int scale = rs.getInt("DECIMAL_DIGITS");
                boolean scaleNull = rs.wasNull();

                Map<String, Object> row = new LinkedHashMap<>();
                row.put("table", rs.getString("TABLE_NAME"));
                row.put("name", name);
                row.put("dataType", formatType(typeName, sizeNull ? null : size, scaleNull ? null : scale));
                row.put("nullable", rs.getInt("NULLABLE") != DatabaseMetaData.columnNoNulls);
                row.put("defaultValue", safeString(rs, "COLUMN_DEF"));
                row.put("position", rs.getInt("ORDINAL_POSITION"));
                row.put("isPrimaryKey", primary.contains(name));
                row.put("isForeignKey", foreign.contains(name));
                if (table != null) {
                    String remarks = safeString(rs, "REMARKS");
                    row.put("comment", remarks != null && !remarks.trim().isEmpty() ? remarks.trim() : null);
                }
                rows.add(row);
            }
        }

        return rows;
    }

    private static List<Object> indexes(DatabaseMetaData md, String catalog, String schema, String table) throws SQLException {
        // Primary key columns in KEY_SEQ order.
        Map<Integer, String> primaryBySeq = new java.util.TreeMap<>();
        String primaryName = null;
        try (ResultSet rs = md.getPrimaryKeys(catalog, schema, table)) {
            while (rs.next()) {
                primaryBySeq.put(rs.getInt("KEY_SEQ"), rs.getString("COLUMN_NAME"));
                String pkName = rs.getString("PK_NAME");
                if (primaryName == null && pkName != null && !pkName.isEmpty()) primaryName = pkName;
            }
        } catch (SQLException ignored) {
            // No primary key information.
        }
        Set<String> primary = new HashSet<>(primaryBySeq.values());

        Map<String, Map<String, Object>> byName = new LinkedHashMap<>();

        try (ResultSet rs = md.getIndexInfo(catalog, schema, table, false, true)) {
            while (rs.next()) {
                String name = rs.getString("INDEX_NAME");
                String column = rs.getString("COLUMN_NAME");
                if (name == null || column == null) continue; // tableIndexStatistic

                Map<String, Object> index = byName.get(name);
                if (index == null) {
                    index = new LinkedHashMap<>();
                    index.put("name", name);
                    index.put("columns", new ArrayList<Object>());
                    index.put("unique", !rs.getBoolean("NON_UNIQUE"));
                    byName.put(name, index);
                }
                @SuppressWarnings("unchecked")
                List<Object> columns = (List<Object>) index.get("columns");
                columns.add(column);
            }
        }

        List<Object> rows = new ArrayList<>();
        for (Map<String, Object> index : byName.values()) {
            @SuppressWarnings("unchecked")
            List<Object> columns = (List<Object>) index.get("columns");
            boolean isPrimary = primaryName != null
                ? name(index).equals(primaryName)
                : !primary.isEmpty() && Boolean.TRUE.equals(index.get("unique"))
                    && columns.size() == primary.size() && primary.containsAll(columns);
            index.put("primary", isPrimary);
            rows.add(index);
        }

        // Some databases (SQLite rowid) do not list the primary key index.
        boolean hasPrimary = false;
        for (Object row : rows) hasPrimary |= Boolean.TRUE.equals(((Map<?, ?>) row).get("primary"));
        if (!hasPrimary && !primary.isEmpty()) {
            Map<String, Object> index = new LinkedHashMap<>();
            index.put("name", primaryName != null ? primaryName : "PRIMARY");
            index.put("columns", new ArrayList<Object>(primaryBySeq.values()));
            index.put("unique", true);
            index.put("primary", true);
            rows.add(0, index);
        }

        return rows;
    }

    private static String name(Map<String, Object> index) {
        return String.valueOf(index.get("name"));
    }

    private static List<Object> foreignKeys(DatabaseMetaData md, String catalog, String schema, String table) throws SQLException {
        List<String> tableNames = new ArrayList<>();

        if (table != null) {
            tableNames.add(table);
        } else {
            try (ResultSet rs = md.getTables(catalog, schema, "%", new String[] {"TABLE"})) {
                while (rs.next() && tableNames.size() < MAX_FK_TABLES) tableNames.add(rs.getString("TABLE_NAME"));
            }
        }

        List<Object> rows = new ArrayList<>();

        for (String name : tableNames) {
            Map<String, Map<String, Object>> byKey = new LinkedHashMap<>();

            try (ResultSet rs = md.getImportedKeys(catalog, schema, name)) {
                while (rs.next()) {
                    String fkName = rs.getString("FK_NAME");
                    if (fkName != null && fkName.isEmpty()) fkName = null;
                    String referencedTable = rs.getString("PKTABLE_NAME");
                    String key = (fkName != null ? fkName : referencedTable + "#" + name);

                    Map<String, Object> fk = byKey.get(key);
                    if (fk == null) {
                        fk = new LinkedHashMap<>();
                        fk.put("name", fkName != null ? fkName : "fk_" + name + "_" + referencedTable);
                        fk.put("table", name);
                        fk.put("columns", new ArrayList<Object>());
                        String referencedSchema = rs.getString("PKTABLE_SCHEM");
                        if (referencedSchema == null) referencedSchema = rs.getString("PKTABLE_CAT");
                        fk.put("referencedSchema", referencedSchema != null ? referencedSchema : DEFAULT_SCHEMA);
                        fk.put("referencedTable", referencedTable);
                        fk.put("referencedColumns", new ArrayList<Object>());
                        byKey.put(key, fk);
                    }

                    @SuppressWarnings("unchecked")
                    List<Object> columns = (List<Object>) fk.get("columns");
                    @SuppressWarnings("unchecked")
                    List<Object> referenced = (List<Object>) fk.get("referencedColumns");
                    columns.add(rs.getString("FKCOLUMN_NAME"));
                    referenced.add(rs.getString("PKCOLUMN_NAME"));
                }
            } catch (SQLException error) {
                if (table != null) throw error;
                // An error in one table must not break the whole-schema diagram.
            }

            rows.addAll(byKey.values());
        }

        return rows;
    }

    private static List<Object> routines(DatabaseMetaData md, String catalog, String schema) throws SQLException {
        List<Object> rows = new ArrayList<>();
        Set<String> seen = new HashSet<>();

        try (ResultSet rs = md.getFunctions(catalog, schema, "%")) {
            while (rs.next()) {
                String specific = safeString(rs, "SPECIFIC_NAME");
                String name = rs.getString("FUNCTION_NAME");
                String id = "f:" + (specific != null ? specific : name);
                if (!seen.add(id)) continue;
                rows.add(routine(name, "function", id));
            }
        } catch (SQLException | AbstractMethodError ignored) {
            // Older drivers do not support getFunctions.
        }

        try (ResultSet rs = md.getProcedures(catalog, schema, "%")) {
            while (rs.next()) {
                String name = rs.getString("PROCEDURE_NAME");
                String specific = safeString(rs, "SPECIFIC_NAME");
                // Some drivers also return functions as procedures.
                if (seen.contains("f:" + (specific != null ? specific : name))) continue;
                int type = rs.getInt("PROCEDURE_TYPE");
                boolean function = type == DatabaseMetaData.procedureReturnsResult;
                String id = (function ? "f:" : "p:") + (specific != null ? specific : name);
                if (!seen.add(id)) continue;
                rows.add(routine(name, function ? "function" : "procedure", id));
            }
        }

        return rows;
    }

    private static Map<String, Object> routine(String name, String type, String id) {
        Map<String, Object> row = new LinkedHashMap<>();
        // SQL Server appends a version suffix such as ";1" to procedure names.
        int suffix = name != null ? name.indexOf(';') : -1;
        row.put("name", suffix > 0 ? name.substring(0, suffix) : name);
        row.put("type", type);
        row.put("id", id);
        return row;
    }

    private static String formatType(String typeName, Integer size, Integer scale) {
        if (typeName == null) return "unknown";
        String lower = typeName.toLowerCase(Locale.ROOT);
        boolean sized = lower.contains("char") || lower.contains("binary");
        boolean numeric = lower.equals("decimal") || lower.equals("numeric") || lower.equals("number");

        if (sized && size != null && size > 0 && size < 1_000_000) return typeName + "(" + size + ")";
        if (numeric && size != null && size > 0) {
            return typeName + "(" + size + (scale != null && scale > 0 ? "," + scale : "") + ")";
        }
        return typeName;
    }

    private static String safeString(ResultSet rs, String column) {
        try {
            return rs.getString(column);
        } catch (SQLException ignored) {
            return null;
        }
    }

    /** Escapes LIKE pattern characters (table names may contain _). */
    private static String escape(DatabaseMetaData md, String value) throws SQLException {
        String escape = md.getSearchStringEscape();
        if (escape == null || escape.isEmpty()) return value;
        return value.replace(escape, escape + escape).replace("_", escape + "_").replace("%", escape + "%");
    }
}

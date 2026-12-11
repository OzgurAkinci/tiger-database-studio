package com.tigerdatabasestudio.bridge;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.sql.Driver;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentHashMap;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Loads user-defined JDBC drivers (jar files).
 *
 * Each set of jars gets its own class loader, so different versions of the same
 * driver (e.g. the bundled jt400 and a user-added jt400) can be used side by
 * side. Classes are looked up in these jars first (child-first).
 */
final class Drivers {
    private static final String SERVICE = "META-INF/services/java.sql.Driver";
    private static final Map<String, ClassLoader> LOADERS = new ConcurrentHashMap<>();

    private Drivers() {}

    static Driver load(List<String> jars, String driverClass) throws Exception {
        ClassLoader loader = loader(jars);
        String className = driverClass;

        if (className == null || className.trim().isEmpty()) {
            List<String> found = discover(jars);
            if (found.isEmpty()) {
                throw new IllegalArgumentException(
                    "No JDBC driver class was found in the driver files. Set the driver class name."
                );
            }
            className = found.get(0);
        }

        Class<?> type;
        try {
            type = Class.forName(className.trim(), true, loader);
        } catch (ClassNotFoundException error) {
            throw new IllegalArgumentException(
                "Driver class " + className + " was not found in the driver files.", error
            );
        }

        if (!Driver.class.isAssignableFrom(type)) {
            throw new IllegalArgumentException(className + " is not a java.sql.Driver.");
        }

        return (Driver) type.getDeclaredConstructor().newInstance();
    }

    /** Driver classes declared by the jars (sorted, unique). */
    static List<String> discover(List<String> jars) throws IOException {
        TreeSet<String> classes = new TreeSet<>();

        for (String jar : jars) {
            try (ZipFile zip = new ZipFile(jar)) {
                ZipEntry entry = zip.getEntry(SERVICE);
                if (entry == null) continue;

                try (InputStream input = zip.getInputStream(entry);
                     BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = reader.readLine()) != null) {
                        int comment = line.indexOf('#');
                        String name = (comment >= 0 ? line.substring(0, comment) : line).trim();
                        if (!name.isEmpty()) classes.add(name);
                    }
                }
            }
        }

        return new ArrayList<>(classes);
    }

    /** Class loader of user-supplied driver jars (child-first). */
    static ClassLoader classLoader(List<String> jars) throws IOException {
        return loader(jars);
    }

    private static ClassLoader loader(List<String> jars) throws IOException {
        String key = String.join(File.pathSeparator, jars);
        ClassLoader existing = LOADERS.get(key);
        if (existing != null) return existing;

        URL[] urls = new URL[jars.size()];
        for (int i = 0; i < jars.size(); i++) {
            File file = new File(jars.get(i));
            if (!file.isFile()) throw new IOException("Driver file not found: " + file);
            urls[i] = file.toURI().toURL();
        }

        ClassLoader created = new ChildFirstLoader(urls, Drivers.class.getClassLoader());
        ClassLoader raced = LOADERS.putIfAbsent(key, created);
        return raced != null ? raced : created;
    }

    /** Looks in its own jars first, then in the parent class loader. */
    static final class ChildFirstLoader extends URLClassLoader {
        static {
            ClassLoader.registerAsParallelCapable();
        }

        ChildFirstLoader(URL[] urls, ClassLoader parent) {
            super(urls, parent);
        }

        @Override
        protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
            // JDK classes and the bridge's own classes are always shared.
            if (name.startsWith("java.") || name.startsWith("javax.") || name.startsWith("com.tigerdatabasestudio.bridge.")) {
                return super.loadClass(name, resolve);
            }

            synchronized (getClassLoadingLock(name)) {
                Class<?> type = findLoadedClass(name);
                if (type == null) {
                    try {
                        type = findClass(name);
                    } catch (ClassNotFoundException notInJars) {
                        return super.loadClass(name, resolve);
                    }
                }
                if (resolve) resolveClass(type);
                return type;
            }
        }

        @Override
        public URL getResource(String name) {
            URL url = findResource(name);
            return url != null ? url : super.getResource(name);
        }
    }
}

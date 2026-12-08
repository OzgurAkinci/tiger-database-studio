// Memory probe for the status bar RAM indicator (Windows only).
//
// Usage: memory-probe.exe <rootPid>
//
// Prints one line per process for the root and all of its descendants:
//   pid <TAB> parentPid <TAB> privateWorkingSetBytes <TAB> workingSetBytes <TAB> exeName
//
// The private working set is the physical memory that belongs to the process
// alone (Task Manager's "Memory" column). The full working set also contains
// pages shared with other processes (DLLs), so adding it up across processes
// counts the shared pages several times. privateWorkingSetBytes is -1 when it
// cannot be read (Windows 10 before 1809, or access denied).
//
// Built with the C# compiler of the .NET Framework that ships with Windows
// (apps/desktop/scripts/build-memory-probe.mjs); C# 5 syntax only.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

static class MemoryProbe
{
    const uint TH32CS_SNAPPROCESS = 0x2;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_MEMORY_COUNTERS_EX2
    {
        public uint cb;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
        public UIntPtr PrivateUsage;
        public UIntPtr PrivateWorkingSetSize;
        public ulong SharedCommitUsage;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32W entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32W entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool K32GetProcessMemoryInfo(IntPtr process, ref PROCESS_MEMORY_COUNTERS_EX2 counters, uint size);

    struct Entry
    {
        public uint Pid;
        public uint Parent;
        public string Name;
    }

    static int Main(string[] args)
    {
        uint root;
        if (args.Length != 1 || !uint.TryParse(args[0], out root))
        {
            Console.Error.WriteLine("Usage: memory-probe.exe <rootPid>");
            return 2;
        }

        var children = new Dictionary<uint, List<Entry>>();
        Entry? rootEntry = null;

        IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) return 1;
        try
        {
            var entry = new PROCESSENTRY32W();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            for (bool ok = Process32FirstW(snapshot, ref entry); ok; ok = Process32NextW(snapshot, ref entry))
            {
                var item = new Entry { Pid = entry.th32ProcessID, Parent = entry.th32ParentProcessID, Name = entry.szExeFile };
                if (item.Pid == root) rootEntry = item;
                // Pid 0 is its own parent; it is never part of the app's tree.
                if (item.Pid == 0) continue;
                List<Entry> list;
                if (!children.TryGetValue(item.Parent, out list))
                {
                    list = new List<Entry>();
                    children[item.Parent] = list;
                }
                list.Add(item);
            }
        }
        finally
        {
            CloseHandle(snapshot);
        }

        if (rootEntry == null) return 1;

        var output = new StringBuilder();
        var seen = new HashSet<uint>();
        // The probe is itself a child of the app; it is not part of its usage.
        seen.Add((uint)System.Diagnostics.Process.GetCurrentProcess().Id);
        var queue = new Queue<Entry>();
        queue.Enqueue(rootEntry.Value);
        while (queue.Count > 0)
        {
            Entry item = queue.Dequeue();
            if (!seen.Add(item.Pid)) continue;
            Write(output, item);

            List<Entry> list;
            if (children.TryGetValue(item.Pid, out list))
            {
                foreach (Entry child in list) queue.Enqueue(child);
            }
        }

        Console.Out.Write(output.ToString());
        return 0;
    }

    static void Write(StringBuilder output, Entry item)
    {
        long privateBytes = -1;
        long workingSet = -1;

        IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, item.Pid);
        if (handle != IntPtr.Zero)
        {
            try
            {
                var counters = new PROCESS_MEMORY_COUNTERS_EX2();
                counters.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX2));
                if (K32GetProcessMemoryInfo(handle, ref counters, counters.cb))
                {
                    workingSet = (long)counters.WorkingSetSize.ToUInt64();
                    // Older Windows versions fill only the shorter structure.
                    long privateSet = (long)counters.PrivateWorkingSetSize.ToUInt64();
                    if (privateSet > 0 || workingSet == 0) privateBytes = privateSet;
                }
            }
            finally
            {
                CloseHandle(handle);
            }
        }

        output.Append(item.Pid).Append('\t')
            .Append(item.Parent).Append('\t')
            .Append(privateBytes).Append('\t')
            .Append(workingSet).Append('\t')
            .Append(item.Name).Append('\n');
    }
}

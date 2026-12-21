// The Workbench is lifecycle-only. A fresh AppContainer has no network
// capabilities, no reused package ACL.
// The helper exits with its job. All native allocations live for this one launch.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

static class GrokClient {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfoEx {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, extra;
        public IntPtr reserved2, input, output, error, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr process, thread;
        public int pid, tid;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityCapabilities {
        public IntPtr sid, capabilities;
        public int count, reserved;
    }
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, int count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr bytes, IntPtr old, IntPtr length);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string file, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit,
        int flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int size, out int written);

    // Inspect the actual suspended child. A mismatch exits the wrapper and
    // kills the entire job without ever running client code.
    static bool IsIsolated(IntPtr process, SecurityIdentifier expected) {
        IntPtr token;
        Check(OpenProcessToken(process, 8, out token)); // TOKEN_QUERY
        var data = Marshal.AllocHGlobal(512);
        int written;
        Check(GetTokenInformation(token, 29, data, 512, out written)); // TokenIsAppContainer
        if (Marshal.ReadInt32(data) != 1) return false;
        Check(GetTokenInformation(token, 30, data, 512, out written)); // TokenCapabilities
        if (Marshal.ReadInt32(data) != 0) return false;
        Check(GetTokenInformation(token, 31, data, 512, out written)); // TokenAppContainerSid
        return expected.Equals(new SecurityIdentifier(Marshal.ReadIntPtr(data)));
    }

    static void Check(bool ok) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    static void Attribute(IntPtr list, int key, IntPtr data, int size) {
        Check(UpdateProcThreadAttribute(list, 0, (IntPtr)key, data, (IntPtr)size, IntPtr.Zero, IntPtr.Zero));
    }
    static void Grant(string path, SecurityIdentifier sid, FileSystemRights rights) {
        var dir = new DirectoryInfo(path);
        if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException();
        var acl = dir.GetAccessControl();
        acl.AddAccessRule(new FileSystemAccessRule(sid, rights, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        dir.SetAccessControl(acl);
    }

    public static int Run(string[] args) {
        var root = AppDomain.CurrentDomain.BaseDirectory;
        var bin = Path.Combine(root, "bin");
        var home = Path.Combine(root, "home");
#if DIAGNOSTIC
        var exe = Path.Combine(bin, "client.exe");
#else
        var exe = Path.Combine(bin, "grok.exe");
#endif
        var name = "AgentConnector.Grok." + Guid.ParseExact(args[0], "D").ToString("N");
        if (args.Length == 1) {
            var result = DeleteAppContainerProfile(name);
            return result >= 0 || result == unchecked((int)0x80070002) ? 0 : 74;
        }
#if DIAGNOSTIC
        if (args.Length != 4 || !String.Equals(args[1], exe, StringComparison.OrdinalIgnoreCase)) return 74;
        using (var image = File.Open(exe, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var sha = System.Security.Cryptography.SHA256.Create()) {
            if (BitConverter.ToString(sha.ComputeHash(image)).Replace("-", "").ToLowerInvariant() != args[3]) return 74;
            return Launch(name, bin, home, exe, args[2]);
        }
#else
        if (args.Length != 3 || !String.Equals(args[1], exe, StringComparison.OrdinalIgnoreCase)) return 74;
        return Launch(name, bin, home, exe, args[2]);
#endif
    }
    static int Launch(string name, string bin, string home, string exe, string command) {
        IntPtr package;
        Marshal.ThrowExceptionForHR(CreateAppContainerProfile(name, name, name, IntPtr.Zero, 0, out package));
        var sid = new SecurityIdentifier(package);
        Grant(bin, sid, FileSystemRights.ReadAndExecute);
        Grant(home, sid, FileSystemRights.Modify);

        var si = new StartupInfoEx {
            size = Marshal.SizeOf(typeof(StartupInfoEx)),
            flags = 0x100, // STARTF_USESTDHANDLES
            input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
        };
        IntPtr bytes = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
        si.attributes = Marshal.AllocHGlobal(bytes);
        Check(InitializeProcThreadAttributeList(si.attributes, 2, 0, ref bytes));
        var caps = new SecurityCapabilities { sid = package };
        var data = Marshal.AllocHGlobal(Marshal.SizeOf(caps));
        Marshal.StructureToPtr(caps, data, false);
        Attribute(si.attributes, 0x20009, data, Marshal.SizeOf(caps)); // SECURITY_CAPABILITIES
        var pipes = Marshal.AllocHGlobal(3 * IntPtr.Size);
        Marshal.Copy(new IntPtr[] { si.input, si.output, si.error }, 0, pipes, 3);
        Attribute(si.attributes, 0x20002, pipes, 3 * IntPtr.Size); // HANDLE_LIST
        ProcessInfo child;
        // EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED.
        // No ordinary-process retry.
        Check(CreateProcessW(exe, new StringBuilder("\"" + exe + "\" " + command), IntPtr.Zero, IntPtr.Zero, true,
            0x08080004, IntPtr.Zero, home, ref si, out child));
        if (!IsIsolated(child.process, sid) || ResumeThread(child.thread) != 1) return 74;
        if (WaitForSingleObject(child.process, UInt32.MaxValue) != 0) return 74;
#if DIAGNOSTIC
        int code;
        return GetExitCodeProcess(child.process, out code) ? code : 74;
#else
        return 0;
#endif
    }
}

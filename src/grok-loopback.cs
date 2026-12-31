// Trusted Local and the scripted fixture share this same-account client.
// Offline installation checks use grok-container.cs instead.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class GrokClient {
    // The job owner itself is hidden, with redirected handles. A normal
    // Process.Start would inherit that console. Give only the fixed login
    // command an interactive console, without breaking out of the job.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup {
        public int size;
        public string reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedData, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child {
        public IntPtr process, thread;
        public int processId, threadId;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string image, StringBuilder command, IntPtr processSecurity,
        IntPtr threadSecurity, bool inherit, int flags, IntPtr environment, string directory,
        ref Startup startup, out Child child);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static int Login(string image) {
        const int NewConsole = 0x10, UseShowWindow = 1, Normal = 1;
        // Keep a real console even in the synthetic cancellation and success tests.
        // Installed clients use an allowlisted environment without this fixture flag.
        bool hidden = Environment.GetEnvironmentVariable("AC_TEST_LOGIN_CONSOLE") == "hidden";
        var startup = new Startup { size = Marshal.SizeOf(typeof(Startup)), title = "Agent Connector - Sign in",
            flags = UseShowWindow, show = (short)(hidden ? 0 : Normal) };
        Child child;
        if (!CreateProcess(image, new StringBuilder("\"" + image + "\" login"), IntPtr.Zero, IntPtr.Zero,
                false, NewConsole, IntPtr.Zero, null, ref startup, out child)) return 74;
        CloseHandle(child.thread);
        try {
            int code;
            return WaitForSingleObject(child.process, uint.MaxValue) == 0 && GetExitCodeProcess(child.process, out code) ? code : 74;
        } finally { CloseHandle(child.process); }
    }

    public static int Run(string[] args) {
        const int NotStarted = 74;
        Process client;
        try {
            if (args[1] == "\"login\"") return Login(args[0]);
            // Redirect stderr so .NET explicitly passes our stdin/stdout handles even without
            // a console. Client diagnostics never enter the ACP stream.
            client = Process.Start(new ProcessStartInfo(args[0], args[1]) {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true
            });
        } catch (System.ComponentModel.Win32Exception) {
            return NotStarted;
        }
        client.StandardError.BaseStream.CopyToAsync(System.IO.Stream.Null);
        client.WaitForExit();
        // Exit closes the sole job handle, including when the client has left
        // a longer-lived descendant. Never wait on that descendant's lifetime.
        return 0;
    }
}

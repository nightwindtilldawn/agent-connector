// Win64 lifetime witness for one managed client. The job handle is private and
// non-inheritable. The client inherits the job membership and the original ACP pipes.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

static class GrokJob {
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);

    static int Main(string[] args) {
        const int NotStarted = 74;
        IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Win64. Kill on last handle close, no breakaway.
        byte[] limits = new byte[144];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
        if (IntPtr.Size != 8 || job == IntPtr.Zero ||
            !SetInformationJobObject(job, 9, limits, limits.Length) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) return NotStarted;

        Process client;
        try {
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

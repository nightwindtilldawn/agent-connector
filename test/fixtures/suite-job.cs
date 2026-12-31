// Windows test process boundary. Join before starting Node so even a detached
// grandchild is observed. Only this private job is closed, never a PID by name.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static class SuiteJob {
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int kind, byte[] data, int size, IntPtr returned);

    static int Main(string[] args) {
        // Win64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. The handle is not
        // inherited. Process exit closes it even on a failed test run.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        byte[] limits = new byte[144];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
        if (IntPtr.Size != 8 || job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length)
            || !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
            throw new Exception("Could not isolate the test process tree.");

        var start = new ProcessStartInfo(args[0], args[1]) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true
        };
        int status;
        using (var runner = Process.Start(start)) {
            // A leaked child may still hold the writer. Never wait for pipe EOF
            // before counting processes or a leak would hang its own detector.
            var errors = runner.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
            runner.WaitForExit();
            status = runner.ExitCode;
            errors.Wait(1000);
        }
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION. Allow normal async shutdown.
        var watch = Stopwatch.StartNew();
        byte[] info = new byte[48];
        for (;;) {
            if (!QueryInformationJobObject(job, 1, info, info.Length, IntPtr.Zero))
                throw new Exception("Could not count test descendants.");
            int remaining = BitConverter.ToInt32(info, 40) - 1; // this wrapper
            if (remaining == 0) return status;
            if (watch.ElapsedMilliseconds >= 3000) {
                Console.Error.WriteLine("[test cleanup] {0} live descendant(s) after runner exit", remaining);
                return 1;
            }
            Thread.Sleep(100);
        }
    }
}

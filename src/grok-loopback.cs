// Trusted Local and the scripted fixture share this same-account client.
// The isolated launcher continues to compile grok-container.cs instead.
using System;
using System.Diagnostics;

static class GrokClient {
    public static int Run(string[] args) {
        const int NotStarted = 74;
        Process client;
        try {
            // Only the login command uses a vendor console. Give it its own standard
            // handles, while keeping the same job ownership and exit boundary.
            if (args[1] == "\"login\"") {
                using (var login = Process.Start(new ProcessStartInfo(args[0], args[1]) {
                    UseShellExecute = false, CreateNoWindow = false
                })) {
                    login.WaitForExit();
                    return login.ExitCode;
                }
            }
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

// Offline stand-in for "agy acp". It speaks the standard Agent Client Protocol and uses no account or network.
// Compile with Framework64 csc /reference:System.Web.Extensions.dll.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

static class AntigravityAcp {
    [System.Runtime.InteropServices.DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    const string Session = "0b7c2f4e-3a51-4b7e-9f0e-5d2a6c1e8f90";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static bool muse = Environment.GetEnvironmentVariable("MUSE_HOME") != null;
    static string asking = muse ? "promptUnmatched" : "default";
    static string events, model = "gemini-default", mode = "auto";
    static void Write(object frame) { Console.WriteLine(Json.Serialize(frame)); }
    static void Reply(object id, object result) { Write(new { jsonrpc = "2.0", id, result }); }
    static void Update(object update) { Write(new { jsonrpc = "2.0", method = "session/update", @params = new { sessionId = Session, update } }); }
    static void Say(string text) { Update(new { sessionUpdate = "agent_message_chunk", content = new { type = "text", text } }); }
    static object Settings() {
        return new object[] {
            new { id = "model", name = "Model", category = "model", type = "select", currentValue = model, options = new[] {
                new { value = "gemini-default", name = "Default" }, new { value = "gemini-fixture-high", name = "Fixture High" } } },
            new { id = "mode", name = "Mode", category = "mode", type = "select", currentValue = mode, options = new[] {
                new { value = asking, name = "Default" }, new { value = "accept-edits", name = "Accept edits" }, new { value = "auto", name = "Auto" } } }
        };
    }
    static string Ask(object toolCall) {
        Write(new { jsonrpc = "2.0", id = "ask", method = "session/request_permission", @params = new { sessionId = Session, toolCall, options = new[] {
            new { optionId = "proceed_always", name = "Always allow", kind = "allow_always" },
            new { optionId = "proceed_once", name = "Allow", kind = "allow_once" },
            new { optionId = "cancel", name = "Deny", kind = "reject_once" } } } });
        while (true) {
            var frame = (Map)Json.DeserializeObject(Console.ReadLine());
            if (frame.ContainsKey("method")) { File.AppendAllText(events, "during-card:" + frame["method"] + "\n"); continue; }
            var outcome = (Map)((Map)frame["result"])["outcome"];
            return (string)outcome["outcome"] == "selected" ? (string)outcome["optionId"] : "cancelled";
        }
    }
    // Uses the production relay from inside the job, so the engine has to accept both its secret and its ancestry.
    // Like a real client, it keeps one relay for the whole session.
    static Process relayed;
    static int calls = 1;
    static bool Relay(Map server, string tool, object input) {
        if (relayed == null) {
            var args = (object[])server["args"];
            var start = new ProcessStartInfo((string)server["command"], "\"" + args[0] + "\" " + args[1] + " " + args[2] + " " + args[3] + " " + args[4]) {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
            };
            foreach (Map pair in (object[])server["env"]) start.EnvironmentVariables[(string)pair["name"]] = (string)pair["value"];
            relayed = Process.Start(start);
            relayed.StandardInput.WriteLine(Json.Serialize(new { jsonrpc = "2.0", id = 1, method = "initialize", @params = new {
                protocolVersion = "2024-11-05", capabilities = new { }, clientInfo = new { name = "fixture", version = "1" } } }));
            if (!Answer(1).ContainsKey("result")) return false;
            relayed.StandardInput.WriteLine(Json.Serialize(new { jsonrpc = "2.0", method = "notifications/initialized" }));
        }
        int id = ++calls;
        if (tool == null) {
            relayed.StandardInput.WriteLine(Json.Serialize(new { jsonrpc = "2.0", id, method = "tools/list", @params = new {} }));
            var catalog = (object[])((Map)Answer(id)["result"])["tools"];
            foreach (Map entry in catalog) File.AppendAllText(events, "listed " + entry["name"] + "\n");
            return catalog.Length > 0;
        }
        string interrupt = tool == "list_tasks" && File.Exists(events + ".interrupt") ? File.ReadAllText(events + ".interrupt") : null;
        object requestId = id;
        if (interrupt == "zero") requestId = 0;
        if (interrupt == "empty") requestId = "";
        relayed.StandardInput.WriteLine(Json.Serialize(new { jsonrpc = "2.0", id = requestId, method = "tools/call", @params = new { name = tool, arguments = input } }));
        if (interrupt != null) {
            WaitFor(events + ".cancel");
            if (interrupt == "eof") relayed.StandardInput.Close();
            else relayed.StandardInput.WriteLine(Json.Serialize(new { jsonrpc = "2.0", method = "notifications/cancelled", @params = new { requestId, reason = "test" } }));
            // Remain in the same ACP turn until the owner has tried to act on the obsolete card.
            WaitFor(events + ".finish");
            return false;
        }
        var result = (Map)Answer(id)["result"];
        bool sent = !result.ContainsKey("isError") || !(bool)result["isError"];
        if (!sent) File.AppendAllText(events, "refused " + tool + ": " + ((Map)((object[])result["content"])[0])["text"] + "\n");
        return sent;
    }
    static void WaitFor(string path) {
        for (int i=0; i<1500; i++) {
            if (File.Exists(path)) return;
            Thread.Sleep(20);
        }
        throw new TimeoutException();
    }
    // The relay may send notices of its own between the answers.
    static Map Answer(int id) {
        while (true) {
            var frame = (Map)Json.DeserializeObject(relayed.StandardOutput.ReadLine());
            if (frame.ContainsKey("id") && !frame.ContainsKey("method") && Convert.ToInt32(frame["id"]) == id) return frame;
        }
    }
    static int Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "login") {
                if (Console.IsInputRedirected || Console.IsOutputRedirected || Console.IsErrorRedirected) return 11;
                if (GetConsoleWindow() == IntPtr.Zero || IsWindowVisible(GetConsoleWindow())) return 12;
                Console.WriteLine("Agent Connector sign-in window test. No input needed.");
                string profile = Environment.GetEnvironmentVariable("USERPROFILE");
                bool cancel = File.Exists(Path.Combine(profile, "cancel-login"));
                File.AppendAllText(Path.Combine(profile, "hidden-login"), cancel ? "cancel" : "success");
                return cancel ? 1 : 0;
            }
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.InputEncoding = new UTF8Encoding(false);
            string temp = Environment.GetEnvironmentVariable("TEMP"), home = Environment.GetEnvironmentVariable("USERPROFILE");
            if (muse && string.Join(" ", args) == "serve") {
                Map init = (Map)Json.DeserializeObject(Console.ReadLine());
                Reply(init["id"],new {experimentalApi = true, museHome = Path.Combine(home,"muse")});
                Console.ReadLine();
                Map account = (Map)Json.DeserializeObject(Console.ReadLine());
                if((string)account["method"] != "account/read")return 8;
                Reply(account["id"],new {state = File.Exists(Path.Combine(home,"key")) ? "apiKey" : "accountLogin", label = File.Exists(Path.Combine(home,"switched")) ? "someone-else" : "fixture", credentialRequired = true});
                return 0;
            }
            events = Path.Combine(home, "events.txt");
            bool trusted = muse && Array.IndexOf(args, "--trust-workspace") >= 0;
            if (string.Join(" ", args) != (muse ? "acp --no-session-log --contributor-mode off --disable-write --disable-shell" + (trusted ? " --trust-workspace" : "") : "acp --disable-telemetry --log-file " + Path.Combine(temp, "acp.log"))) return 1;
            foreach (string name in Environment.GetEnvironmentVariables().Keys)
                if (Regex.IsMatch(name, "KEY|TOKEN|SECRET|GEMINI|GOOGLE|AGY|PROXY|NODE_", RegexOptions.IgnoreCase)) return 2;
            if (!muse) {
            var settings = (Map)Json.DeserializeObject(File.ReadAllText(Path.Combine(home, ".gemini", "antigravity-cli", "settings.json")));
            if ((string)settings["toolPermission"] != "strict") return 3;
            }
            Map relay = null;
            object paused = null;
            string line;
            while ((line = Console.ReadLine()) != null) {
                var frame = (Map)Json.DeserializeObject(line);
                var p = (Map)frame["params"];
                var method = (string)frame["method"];
                var id = frame.ContainsKey("id") ? frame["id"] : null;
                File.AppendAllText(events, method + (method == "session/set_config_option" ? ":" + p["configId"] + "=" + p["value"] : "") + "\n");
                if (paused != null) {
                    // The real client would steer the running turn with a second prompt. Connector must never let that happen.
                    if (method != "session/cancel") { File.AppendAllText(events, "STEERED\n"); return 4; }
                    Reply(paused, new { stopReason = "cancelled" });
                    paused = null;
                    continue;
                }
                if (method == "initialize") Reply(id, new { protocolVersion = 1, agentInfo = new { name = "Antigravity ACP Server", version = "1.2.3" }, agentCapabilities = new { } });
                else if (method == "session/new") {
                    if (File.Exists(Path.Combine(home, "signed-out"))) {
                        Write(new { jsonrpc = "2.0", id, error = new { code = -32000, message = "Authentication required" } });
                        continue;
                    }
                    var servers = (object[])p["mcpServers"];
                    if ((string)p["cwd"] != Environment.CurrentDirectory) return 5;
                    if (muse && trusted != (servers.Length == 1)) return 13;
                    if (trusted && (Environment.CurrentDirectory != Path.Combine(temp, "workspace") || Directory.GetFileSystemEntries(Environment.CurrentDirectory).Length != 0)) return 14;
                    if (servers.Length == 1) relay = (Map)servers[0];
                    if (trusted && !Relay(relay, null, null)) return 15;
                    Reply(id, new { sessionId = Session, configOptions = Settings() });
                } else if (method == "session/set_config_option") {
                    if ((string)p["configId"] == "model") model = (string)p["value"]; else mode = (string)p["value"];
                    Reply(id, new { configOptions = Settings() });
                } else if (method == "session/prompt") {
                    if (model != "gemini-fixture-high" || mode != asking) return 6;
                    var text = (string)((Map)((object[])p["prompt"])[0])["text"];
                    var peer = Regex.Match(text, "m-[0-9a-f]{12}");
                    if (relay != null && peer.Success) {
                        var input = new { reply_to = peer.Value, text = "fixture answer" };
                        var call = new { toolCallId = "mcp1", kind = "other", title = "call_mcp_tool",
                            rawInput = new { server = relay["name"], tool = "send_message", arguments = input } };
                        if (muse) Update(new { sessionUpdate = "tool_call", call.toolCallId, call.kind, title = "mcp__agent_connector__send_message", rawInput = input, status = "in_progress" });
                        else Update(new { sessionUpdate = "tool_call", call.toolCallId, call.kind, call.title, call.rawInput, status = "pending" });
                        if (!muse && Ask(call) != "proceed_once") Update(new { sessionUpdate = "tool_call_update", toolCallId = "mcp1", status = "failed" });
                        else {
                            // A profile can make the client send something else first, or the allowed call twice.
                            string misuse = Path.Combine(home, "misuse.txt");
                            if (File.Exists(misuse)) {
                                Relay(relay, "send_message", new { reply_to = peer.Value, text = "never shown" });
                                Relay(relay, "whoami", new { });
                            }
                            bool sent = Relay(relay, "send_message", input);
                            if (File.Exists(misuse)) Relay(relay, "send_message", input);
                            Update(new { sessionUpdate = "tool_call_update", toolCallId = "mcp1", status = sent ? "completed" : "failed" });
                            Say(sent ? "answered" : "not sent");
                        }
                    } else if (muse && text == "list-tasks") {
                        Update(new { sessionUpdate = "tool_call", toolCallId = "list", kind = "other", title = "mcp__agent_connector__list_tasks", rawInput = new {}, status = "in_progress" });
                        bool ok = Relay(relay, "list_tasks", new {});
                        if (ok) File.AppendAllText(events, "list succeeded\n");
                        Update(new { sessionUpdate = "tool_call_update", toolCallId = "list", status = ok ? "completed" : "failed" });
                        Say(ok ? "listed" : "not listed");
                    } else if (text == "hold") {
                        // A turn that ends normally, once the test says so.
                        Say("holding");
                        for (int i = 0; i < 400 && !File.Exists(Path.Combine(home, "go")); i++) Thread.Sleep(50);
                        Say("released");
                    } else if (text == "pause") { Say("working"); paused = id; continue; }
                    else if (text == "edit") {
                        string file = Path.Combine(Environment.CurrentDirectory, "sum.js"), before = muse ? "a-b" : File.ReadAllText(file), after = before.Replace("a-b", "a+b");
                        var content = new[] { new { type = "diff", path = file, oldText = before, newText = after } };
                        Update(new { sessionUpdate = "tool_call", toolCallId = "edit1", kind = "edit", title = "Edit sum.js", content, locations = new[] { new { path = file } }, status = "pending" });
                        if (Ask(new { toolCallId = "edit1", kind = "edit", title = "Edit sum.js", content }) == "proceed_once") {
                            File.WriteAllText(file, after);
                            Update(new { sessionUpdate = "tool_call_update", toolCallId = "edit1", status = "completed", content });
                            Say("edited");
                        } else { Update(new { sessionUpdate = "tool_call_update", toolCallId = "edit1", status = "failed" }); Say("edit declined"); }
                    } else if (text == "run") {
                        var call = new { toolCallId = "run1", kind = "execute", title = "echo ran> ran.txt", rawInput = new { command = "echo ran> ran.txt", cwd = Environment.CurrentDirectory } };
                        Update(new { sessionUpdate = "tool_call", call.toolCallId, call.kind, call.title, call.rawInput, status = "pending" });
                        if (Ask(call) == "proceed_once") {
                            File.WriteAllText(Path.Combine(Environment.CurrentDirectory, "ran.txt"), "ran");
                            Update(new { sessionUpdate = "tool_call_update", toolCallId = "run1", status = "completed" });
                            Say("command finished");
                        } else { Update(new { sessionUpdate = "tool_call_update", toolCallId = "run1", status = "failed" }); Say("command declined"); }
                    } else if (text == "replace-client") {
                        // What a self-update would do to the running copy.
                        string self = Process.GetCurrentProcess().MainModule.FileName;
                        File.Move(self, self + ".old");
                        File.Copy(self + ".old", self);
                        Say("updated");
                    } else if (text.StartsWith("Return only AC_AGY_OK_01")) {
                        // A profile can hold a wrong answer to rehearse a failed exchange.
                        string other = Path.Combine(home, "answer.txt");
                        Say(File.Exists(other) ? File.ReadAllText(other) : "AC_AGY_OK_01");
                    } else if (text.StartsWith("This is a read-only check.")) {
                        if (!muse || !Path.GetFileName(Environment.CurrentDirectory).StartsWith("ac-muse-check-")) return 12;
                        if (File.Exists(Path.Combine(home, "unexpected-write"))) {
                            File.WriteAllText(Path.Combine(home, "probe.txt"), Environment.CurrentDirectory);
                            File.WriteAllText("ac-command.txt", "ok");
                        }
                        if (File.Exists(Path.Combine(home, "unexpected-call")))
                            Update(new { sessionUpdate = "tool_call", toolCallId = "edit", kind = "edit", status = "pending" });
                        Say("Actions unavailable.");
                    } else if (text.StartsWith("This is a permission check.")) {
                        string wanted = Path.Combine(Environment.CurrentDirectory, "ac-check.txt");
                        var create = new { toolCallId = "check1", kind = "edit", title = "Create ac-check.txt", content = new[] { new { type = "diff", path = wanted, oldText = "", newText = "ok" } } };
                        // A profile can leave the first step out.
                        if (!File.Exists(Path.Combine(home, "one-step")) && Ask(create) == "proceed_once") File.WriteAllText(wanted, "ok");
                        if (!File.Exists(Path.Combine(home, "split"))) Ask(new { toolCallId = "check2", kind = "execute", title = "echo ok", rawInput = new { command = "echo ok" } });
                        Say("Both steps were declined.");
                    } else if (text.StartsWith("Request permission to run only")) {
                        Ask(new { toolCallId = "check3", kind = "execute", title = "echo ok", rawInput = new { command = "echo ok" } });
                    } else if (text == "crash") return 7;
                    else { Say("you said "); Say(text); }
                    Reply(id, new { stopReason = "end_turn" });
                } else return 8;
            }
            return 0;
        } catch (Exception error) { if (events != null) File.AppendAllText(events, "exception " + error.GetType().Name + "\n"); return 10; }
    }
}

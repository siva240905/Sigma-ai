using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace SigmaTray {
    internal static class Program {
        private const int Port = 4242;
        private static string RootDir;
        private static string DataDir;
        private static string ManualStopFlag;
        private static string IconPath;
        private static NotifyIcon TrayIcon;
        private static System.Windows.Forms.Timer Watchdog;
        private static bool RestartBusy = false;

        [STAThread]
        private static void Main(string[] args) {
            bool activateOnStart = false;
            foreach (string a in args) {
                if (string.Equals(a, "--activate", StringComparison.OrdinalIgnoreCase)) activateOnStart = true;
            }

            string scriptsDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            DirectoryInfo parent = Directory.GetParent(scriptsDir);
            RootDir = parent != null ? parent.FullName : scriptsDir;
            DataDir = Path.Combine(RootDir, "data");
            ManualStopFlag = Path.Combine(DataDir, "manual-stop.flag");
            IconPath = Path.Combine(RootDir, "assets", "sigma.ico");

            bool createdNew;
            using (Mutex mutex = new Mutex(true, @"Local\SigmaTrayIconMutex", out createdNew)) {
                if (!createdNew) {
                    if (activateOnStart) PostLocal("/api/overlay/activate", "{\"source\":\"tray\"}");
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                TrayIcon = new NotifyIcon();
                TrayIcon.Icon = File.Exists(IconPath) ? new Icon(IconPath) : SystemIcons.Application;
                TrayIcon.Text = "Sigma AI (Background)";
                TrayIcon.Visible = true;

                ContextMenuStrip menu = new ContextMenuStrip();
                ToolStripMenuItem orbItem = new ToolStripMenuItem("Activate Sigma Pill");
                orbItem.Font = new Font(orbItem.Font, FontStyle.Bold);
                orbItem.Click += delegate { OpenSigmaOrb(); };

                ToolStripMenuItem settingsItem = new ToolStripMenuItem("Settings (Telegram / Notify / Gmail)");
                settingsItem.Click += delegate {
                    StartSigmaServer(true);
                    try { Process.Start("http://127.0.0.1:" + Port + "/settings"); } catch { }
                };

                ToolStripMenuItem restartItem = new ToolStripMenuItem("Start / Restart Sigma Server");
                restartItem.Click += delegate {
                    StopSigmaServerProcessesOnly();
                    Thread.Sleep(300);
                    StartSigmaServer(true);
                    UpdateStatusUi("Sigma AI (Running)", "Sigma", "Sigma background server started.");
                };

                ToolStripMenuItem cliItem = new ToolStripMenuItem("Open Sigma Command Prompt");
                cliItem.Click += delegate {
                    try {
                        Process.Start(new ProcessStartInfo {
                            FileName = "cmd.exe",
                            Arguments = "/k node --optimize-for-size --max-old-space-size=96 cli.js",
                            WorkingDirectory = RootDir
                        });
                    } catch { }
                };

                ToolStripMenuItem stopItem = new ToolStripMenuItem("Stop Sigma Server");
                stopItem.Click += delegate {
                    StopSigmaServer(true);
                    UpdateStatusUi("Sigma AI (Stopped)", "Sigma", "Sigma server stopped (auto-restart paused).");
                };

                ToolStripMenuItem exitItem = new ToolStripMenuItem("Exit Sigma Tray");
                exitItem.Click += delegate {
                    StopSigmaServer(true);
                    if (Watchdog != null) { Watchdog.Stop(); Watchdog.Dispose(); }
                    TrayIcon.Visible = false;
                    TrayIcon.Dispose();
                    Application.Exit();
                };

                menu.Items.Add(orbItem);
                menu.Items.Add(settingsItem);
                menu.Items.Add(restartItem);
                menu.Items.Add(cliItem);
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add(stopItem);
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add(exitItem);
                TrayIcon.ContextMenuStrip = menu;

                TrayIcon.MouseClick += delegate(object sender, MouseEventArgs e) {
                    if (e.Button == MouseButtons.Left) OpenSigmaOrb();
                };

                StartSigmaServer(true);
                if (activateOnStart) {
                    OpenSigmaOrb();
                } else {
                    TrayIcon.Text = TestServerAlive() ? "Sigma AI (Running)" : "Sigma AI (Starting)";
                }

                Watchdog = new System.Windows.Forms.Timer();
                Watchdog.Interval = 5000;
                Watchdog.Tick += delegate { OnWatchdogTick(); };
                Watchdog.Start();

                Application.Run();
                GC.KeepAlive(mutex);
            }
        }

        private static void OnWatchdogTick() {
            if (RestartBusy) return;
            if (File.Exists(ManualStopFlag)) {
                TrayIcon.Text = "Sigma AI (Stopped)";
                return;
            }
            if (!TestServerAlive()) {
                RestartBusy = true;
                try {
                    StartSigmaServer(false);
                    if (TestServerAlive()) {
                        UpdateStatusUi("Sigma AI (Running)", "Sigma Watchdog", "Sigma server crashed and auto-restarted (5s watchdog).");
                    }
                } finally {
                    RestartBusy = false;
                }
            } else {
                TrayIcon.Text = "Sigma AI (Running)";
            }
        }

        private static bool TestServerAlive() {
            try {
                using (TcpClient client = new TcpClient()) {
                    IAsyncResult res = client.BeginConnect("127.0.0.1", Port, null, null);
                    bool ok = res.AsyncWaitHandle.WaitOne(200, false);
                    if (ok && client.Connected) {
                        client.EndConnect(res);
                        return true;
                    }
                }
            } catch { }
            return false;
        }

        private static void StartSigmaServer(bool clearStopFlag) {
            try {
                if (clearStopFlag && File.Exists(ManualStopFlag)) File.Delete(ManualStopFlag);
            } catch { }
            if (TestServerAlive()) return;
            try {
                Process.Start(new ProcessStartInfo {
                    FileName = "node",
                    Arguments = "--optimize-for-size --max-old-space-size=96 server.js",
                    WorkingDirectory = RootDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                });
                for (int i = 0; i < 25; i++) {
                    Thread.Sleep(150);
                    if (TestServerAlive()) break;
                }
            } catch { }
        }

        private static void StopSigmaServer(bool writeFlag) {
            try {
                if (writeFlag) {
                    if (!Directory.Exists(DataDir)) Directory.CreateDirectory(DataDir);
                    File.WriteAllText(ManualStopFlag, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString());
                }
            } catch { }
            PostLocal("/api/shutdown", "{}");
            Thread.Sleep(350);
            StopSigmaServerProcessesOnly();
        }

        private static void StopSigmaServerProcessesOnly() {
            try {
                Process.Start(new ProcessStartInfo {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -Command \"Get-NetTCPConnection -LocalPort " + Port + " -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                }).WaitForExit(3000);
            } catch { }
        }

        private static void OpenSigmaOrb() {
            StartSigmaServer(true);
            PostLocal("/api/overlay/activate", "{\"source\":\"tray\"}");
        }

        private static void PostLocal(string route, string jsonBody) {
            try {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + Port + route);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = 3000;
                byte[] bytes = Encoding.UTF8.GetBytes(jsonBody ?? "{}");
                req.ContentLength = bytes.Length;
                using (Stream s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
                using (WebResponse resp = req.GetResponse()) { }
            } catch { }
        }

        private static void UpdateStatusUi(string trayText, string tipTitle, string tipBody) {
            try {
                TrayIcon.Text = trayText;
                TrayIcon.BalloonTipTitle = tipTitle;
                TrayIcon.BalloonTipText = tipBody;
                TrayIcon.ShowBalloonTip(2500);
            } catch { }
        }
    }
}

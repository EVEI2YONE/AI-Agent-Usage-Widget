// UsageWidget: a standalone Windows front end for usage-engine.js.
// Built by app\build.cmd with the .NET Framework 4 C# compiler (C# 5, no other dependencies).
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace UsageWidget
{
    internal static class Consts
    {
        public const string DefaultNode = "node";
        public const string DefaultEngine = @"C:\Users\azva_\Documents\Repos\Usage Widget\usage-engine.js";
        public const int RefreshMs = 30000;
        public const int RunTimeoutMs = 120000;
        public const int Unset = -1;
        public const int DetailsDefaultW = 720;
        public const int DetailsDefaultH = 480;
        public const int DetailsMinW = 360;
        public const int DetailsMinH = 240;
        public const int DetailsInset = 40;
        public const int MiniWidth = 400;
        public const int MiniHeight = 104;
        public const int MiniRowTop = 8;
        public const int MiniRowStep = 24;
        public const int EdgeMargin = 16;
        public const int ErrorMaxChars = 300;
        public const string NotASnapshot = "the engine printed no usage snapshot";
        public const string MutexName = "UsageWidget.SingleInstance";
        public const string SelftestArg = "--selftest";
        public const string FolderName = "UsageWidget";
        public const string SettingsName = "settings.json";
        public const int WmExitSizeMove = 0x0232;
        public const int WmNcLButtonDown = 0x00A1;
        public const int HtCaption = 2;
        public const int DragThresholdPx = 4;
        public static readonly Font Mono = new Font("Consolas", 9f, FontStyle.Regular, GraphicsUnit.Point);
    }

    internal static class Native
    {
        [DllImport("kernel32.dll")]
        public static extern bool AttachConsole(int processId);

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    }

    internal sealed class Settings
    {
        public bool Pinned = true;
        public string NodePath = Consts.DefaultNode;
        public string EnginePath = Consts.DefaultEngine;
        public int MiniX = Consts.Unset;
        public int MiniY = Consts.Unset;
        public int DetailsX = Consts.Unset;
        public int DetailsY = Consts.Unset;
        public int DetailsW = Consts.DetailsDefaultW;
        public int DetailsH = Consts.DetailsDefaultH;

        public static string FilePath
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), Consts.FolderName, Consts.SettingsName); }
        }

        // create: write the defaults when the file is missing or unreadable (the app does this).
        // selftest passes false and never writes.
        public static Settings Load(bool create)
        {
            var s = new Settings();
            if (!File.Exists(FilePath))
            {
                if (create) s.Save();
                return s;
            }
            try
            {
                var d = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }
                    .Deserialize<Dictionary<string, object>>(File.ReadAllText(FilePath, Encoding.UTF8));
                object pinned = Views.Get(d, "pinned");
                if (pinned is bool) s.Pinned = (bool)pinned;
                s.NodePath = Views.Get(d, "nodePath") as string ?? s.NodePath;
                s.EnginePath = Views.Get(d, "enginePath") as string ?? s.EnginePath;
                if (string.IsNullOrEmpty(s.NodePath)) s.NodePath = Consts.DefaultNode;
                if (string.IsNullOrEmpty(s.EnginePath)) s.EnginePath = Consts.DefaultEngine;
                s.MiniX = Views.IntOr(d, "miniX", s.MiniX);
                s.MiniY = Views.IntOr(d, "miniY", s.MiniY);
                s.DetailsX = Views.IntOr(d, "detailsX", s.DetailsX);
                s.DetailsY = Views.IntOr(d, "detailsY", s.DetailsY);
                s.DetailsW = Views.IntOr(d, "detailsW", s.DetailsW);
                s.DetailsH = Views.IntOr(d, "detailsH", s.DetailsH);
            }
            catch (Exception)
            {
                s = new Settings();
                if (create) s.Save();
            }
            return s;
        }

        public void Save()
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(FilePath));
                var d = new Dictionary<string, object>();
                d["pinned"] = Pinned;
                d["nodePath"] = NodePath;
                d["enginePath"] = EnginePath;
                d["miniX"] = MiniX;
                d["miniY"] = MiniY;
                d["detailsX"] = DetailsX;
                d["detailsY"] = DetailsY;
                d["detailsW"] = DetailsW;
                d["detailsH"] = DetailsH;
                File.WriteAllText(FilePath, new JavaScriptSerializer().Serialize(d), Encoding.UTF8);
            }
            catch (Exception)
            {
                // Settings are best effort; the windows keep working without a saved file.
            }
        }
    }

    internal sealed class RunResult
    {
        public int ExitCode = -1;
        public byte[] Stdout = new byte[0];
        public string Error;

        public string Text { get { return Encoding.UTF8.GetString(Stdout); } }
    }

    internal sealed class RefreshResult
    {
        public Dictionary<string, object> Snapshot;
        public string Diagnostics;
        public string Error;
    }

    internal static class Engine
    {
        // Runs `<node> "<engine>" <mode>` with no shell and no window; stdout and stderr are read
        // asynchronously, and the process is killed after the timeout.
        public static RunResult Run(string node, string engine, string mode)
        {
            var result = new RunResult();
            System.Diagnostics.Process process;
            try
            {
                process = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
                {
                    FileName = node,
                    Arguments = "\"" + engine + "\" " + mode,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                });
            }
            catch (Exception ex)
            {
                result.Error = "could not start " + node + ": " + ex.Message;
                return result;
            }

            using (process)
            {
                var stdout = new MemoryStream();
                var stderr = new MemoryStream();
                Task copyOut = Task.Factory.StartNew(() => process.StandardOutput.BaseStream.CopyTo(stdout));
                Task copyErr = Task.Factory.StartNew(() => process.StandardError.BaseStream.CopyTo(stderr));
                bool finished = process.WaitForExit(Consts.RunTimeoutMs);
                if (!finished)
                {
                    try { process.Kill(); } catch (Exception) { }
                    process.WaitForExit(5000);
                }
                Task.WaitAll(new Task[] { copyOut, copyErr }, 5000);

                result.Stdout = stdout.ToArray();
                string stderrText = Encoding.UTF8.GetString(stderr.ToArray());
                if (!finished)
                {
                    result.Error = "the engine did not finish within " + (Consts.RunTimeoutMs / 1000) + " s and was stopped";
                }
                else
                {
                    result.ExitCode = process.ExitCode;
                    if (process.ExitCode != 0)
                        result.Error = "the engine exited with code " + process.ExitCode + FirstLine(stderrText);
                }
            }
            return result;
        }

        public static Dictionary<string, object> ParseSnapshot(string text)
        {
            var parser = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            var snapshot = parser.Deserialize<Dictionary<string, object>>(text);
            if (snapshot == null || !snapshot.ContainsKey("providers") || Views.Num(Views.Get(snapshot, "schema")) != 1)
                throw new InvalidDataException(Consts.NotASnapshot);
            return snapshot;
        }

        // The first non-empty line of stderr, for the error text.
        static string FirstLine(string text)
        {
            foreach (string line in text.Split('\n'))
            {
                string trimmed = line.Trim();
                if (trimmed.Length > 0)
                    return ": " + (trimmed.Length > Consts.ErrorMaxChars ? trimmed.Substring(0, Consts.ErrorMaxChars) : trimmed);
            }
            return "";
        }
    }

    internal static class Fetcher
    {
        // One refresh: the snapshot and the diagnostics text. A failed part leaves its field null.
        public static RefreshResult Fetch(string node, string engine)
        {
            var result = new RefreshResult();
            var errors = new List<string>();
            try
            {
                RunResult json = Engine.Run(node, engine, "--json");
                if (json.Error != null)
                {
                    errors.Add(json.Error);
                }
                else
                {
                    try { result.Snapshot = Engine.ParseSnapshot(json.Text); }
                    catch (Exception) { errors.Add(Consts.NotASnapshot); }
                }

                RunResult diagnostics = Engine.Run(node, engine, "--diagnostics");
                if (diagnostics.Error != null) errors.Add(diagnostics.Error);
                else result.Diagnostics = diagnostics.Text;
            }
            catch (Exception ex)
            {
                errors.Add(ex.Message);
            }
            result.Error = errors.Count == 0 ? null : string.Join("; ", errors.ToArray());
            return result;
        }
    }

    // Reads the snapshot's fields by their JSON names and builds the same text lines the mod shows.
    internal static class Views
    {
        const string Sep = " \u00B7 ";
        static readonly string[] Spark = { "\u2581", "\u2582", "\u2583", "\u2584", "\u2585", "\u2586", "\u2587", "\u2588" };
        static readonly string[] Days = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
        static readonly string[] Order = { "claude", "codex", "grok" };
        static readonly string[] MiniWindows = { "5m", "1h", "1d", "1w" };

        public static object Get(object o, string key)
        {
            var d = o as IDictionary<string, object>;
            object value;
            return d != null && d.TryGetValue(key, out value) ? value : null;
        }

        public static double Num(object o)
        {
            return o == null ? 0 : Convert.ToDouble(o, CultureInfo.InvariantCulture);
        }

        public static int IntOr(object o, string key, int fallback)
        {
            object v = Get(o, key);
            return v is int || v is long || v is decimal || v is double ? (int)Num(v) : fallback;
        }

        public static string Str(object o) { return o as string ?? ""; }

        public static bool Flag(object o) { return o is bool && (bool)o; }

        static object[] Items(object o)
        {
            // The typed Deserialize call returns arrays as ArrayList; object[] is accepted too.
            var array = o as object[];
            if (array != null) return array;
            var list = o as System.Collections.IList;
            if (list == null) return new object[0];
            var items = new object[list.Count];
            list.CopyTo(items, 0);
            return items;
        }

        // 1234 -> "1.2k", 1234567 -> "1.2M", 0 -> "0".
        public static string Count(double n)
        {
            if (n < 1000) return Plain(n);
            if (n < 999950) return Fixed1(n / 1000) + "k";
            if (n < 999950000) return Fixed1(n / 1000000) + "M";
            return Fixed1(n / 1000000000) + "B";
        }

        static string Plain(double n) { return n.ToString("0", CultureInfo.InvariantCulture); }

        static string Fixed1(double n) { return n.ToString("0.0", CultureInfo.InvariantCulture); }

        static string Pct(object o) { return Plain(Math.Floor(Num(o) + 0.5)); }

        static DateTime Local(string iso)
        {
            return DateTime.Parse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal).ToLocalTime();
        }

        // Local date and time, "2026-11-12 12:00".
        static string Stamp(string iso)
        {
            return iso == "" ? "unknown" : Local(iso).ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
        }

        // Local date only, "2026-11-09".
        static string Day(string iso)
        {
            return iso == "" ? "unknown" : Local(iso).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }

        // Local weekday and time, "Wed 09:30".
        static string When(string iso)
        {
            if (iso == "") return "unknown";
            DateTime d = Local(iso);
            return Days[(int)d.DayOfWeek] + " " + d.ToString("HH:mm", CultureInfo.InvariantCulture);
        }

        // One block per bucket, scaled to the largest; all zero gives a flat line.
        static string Sparkline(object buckets)
        {
            object[] items = Items(buckets);
            double largest = 0;
            foreach (object b in items) largest = Math.Max(largest, Num(Get(b, "excludingCacheReads")));
            var sb = new StringBuilder();
            foreach (object b in items)
            {
                double value = Num(Get(b, "excludingCacheReads"));
                int level = largest == 0 ? 0 : (int)Math.Floor(value / largest * (Spark.Length - 1) + 0.5);
                sb.Append(Spark[Math.Min(level, Spark.Length - 1)]);
            }
            return sb.ToString();
        }

        static string WindowLine(object w)
        {
            return Str(Get(w, "label")).PadRight(8)
                + Count(Num(Get(w, "excludingCacheReads"))) + " excl" + Sep
                + Count(Num(Get(w, "total"))) + " total" + Sep
                + Plain(Num(Get(w, "events"))) + " events  "
                + Sparkline(Get(w, "buckets"));
        }

        static string RollingLine(object r)
        {
            return "Rolling week: " + Count(Num(Get(r, "excludingCacheReads"))) + " excl" + Sep
                + Count(Num(Get(r, "total"))) + " total" + Sep
                + Plain(Num(Get(r, "events"))) + " events" + Sep + ResetText(r);
        }

        static string ResetText(object r)
        {
            if (Str(Get(r, "source")) == "inferred" && !Flag(Get(r, "active"))) return "next usage starts a new window";
            string reset = Str(Get(r, "resetAt"));
            if (reset == "") return "reset unknown";
            return Flag(Get(r, "stale")) ? "reset " + When(reset) + " (stale)" : "resets " + When(reset);
        }

        static string CalendarLine(object c)
        {
            return "Calendar week from " + Day(Str(Get(c, "startAt"))) + ": "
                + Count(Num(Get(c, "excludingCacheReads"))) + " excl" + Sep
                + Count(Num(Get(c, "total"))) + " total" + Sep
                + Plain(Num(Get(c, "events"))) + " events";
        }

        static IEnumerable<string> LimitLines(object limits)
        {
            string stale = Flag(Get(limits, "stale")) ? " (stale)" : "";
            string plan = Str(Get(limits, "planType"));
            var lines = new List<string>();
            lines.Add("Limits" + (plan == "" ? "" : " (plan " + plan + ")")
                + ", observed " + Stamp(Str(Get(limits, "observedAt"))) + stale);
            object primary = Get(limits, "primary");
            if (primary != null)
                lines.Add("5 h window: " + Pct(Get(primary, "usedPercent")) + "% used, resets "
                    + When(Str(Get(primary, "resetsAt"))) + stale);
            object secondary = Get(limits, "secondary");
            if (secondary != null)
                lines.Add("Weekly: " + Pct(Get(secondary, "usedPercent")) + "% used, resets "
                    + When(Str(Get(secondary, "resetsAt"))) + stale);
            return lines;
        }

        public static string Footer(Dictionary<string, object> snap)
        {
            double files = 0;
            double events = 0;
            object providers = Get(snap, "providers");
            foreach (string id in Order)
            {
                object diagnostics = Get(Get(providers, id), "diagnostics");
                files += Num(Get(diagnostics, "files"));
                events += Num(Get(diagnostics, "eventsKept"));
            }
            return "Generated " + Stamp(Str(Get(snap, "generatedAt"))) + Sep
                + Plain(files) + " files" + Sep + Plain(events) + " events" + Sep
                + Items(Get(snap, "errors")).Length + " errors";
        }

        // The three mini rows: 5m, 1h, 1d and 1w headline figures, plus Codex's weekly used %.
        public static string[] MiniRows(Dictionary<string, object> snap)
        {
            var rows = new string[Order.Length];
            for (int i = 0; i < Order.Length; i++)
            {
                string name = (char.ToUpperInvariant(Order[i][0]) + Order[i].Substring(1)).PadRight(8);
                if (snap == null)
                {
                    rows[i] = name + "loading...";
                    continue;
                }
                object p = Get(Get(snap, "providers"), Order[i]);
                if (!Flag(Get(p, "available")))
                {
                    rows[i] = name + "n/a";
                    continue;
                }
                var parts = new List<string>();
                foreach (string id in MiniWindows)
                {
                    object stat = Find(Get(p, "windows"), id);
                    parts.Add(id + " " + (stat == null ? "-" : Count(Num(Get(stat, "excludingCacheReads")))));
                }
                string row = name + string.Join("  ", parts.ToArray());
                object secondary = Get(Get(p, "limits"), "secondary");
                if (secondary != null) row += "  wk " + Pct(Get(secondary, "usedPercent")) + "%";
                rows[i] = row;
            }
            return rows;
        }

        static object Find(object windows, string id)
        {
            foreach (object w in Items(windows))
                if (Str(Get(w, "id")) == id) return w;
            return null;
        }

        // The full Usage tab text, the same content as the Claude pane.
        public static string Usage(Dictionary<string, object> snap)
        {
            var lines = new List<string>();
            object providers = Get(snap, "providers");
            foreach (string id in Order)
            {
                object p = Get(providers, id);
                if (p == null) continue;
                bool available = Flag(Get(p, "available"));
                string label = Str(Get(p, "label"));
                lines.Add(available ? label : label + " (not available on this machine)");
                if (available)
                {
                    foreach (object w in Items(Get(p, "windows"))) lines.Add(WindowLine(w));
                    lines.Add(RollingLine(Get(Get(p, "weekly"), "rolling")));
                    lines.Add(CalendarLine(Get(Get(p, "weekly"), "calendar")));
                }
                else
                {
                    foreach (object note in Items(Get(Get(p, "diagnostics"), "notes"))) lines.Add("  " + Str(note));
                }
                object limits = Get(p, "limits");
                if (limits != null) lines.AddRange(LimitLines(limits));
                lines.Add("");
            }
            lines.Add(Footer(snap));
            return string.Join("\r\n", lines.ToArray());
        }
    }

    // A window that stays on top when pinned and is moved by dragging it with the mouse.
    internal class MovableForm : Form
    {
        public event EventHandler MoveEnded;

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == Consts.WmExitSizeMove) Raise(MoveEnded);
        }

        protected void Raise(EventHandler handler)
        {
            if (handler != null) handler(this, EventArgs.Empty);
        }
    }

    internal sealed class MiniWindow : MovableForm
    {
        public event EventHandler OpenDetails;

        readonly Label[] rows = new Label[3];
        readonly Label footer;

        public MiniWindow()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            BackColor = SystemColors.Window;
            ClientSize = new Size(Consts.MiniWidth, Consts.MiniHeight);
            MouseDown += PressMouse;
            MouseMove += MoveMouse;
            MouseUp += ReleaseMouse;
            DoubleClick += (sender, e) => Raise(OpenDetails);
            for (int i = 0; i < rows.Length; i++)
                rows[i] = Line(Consts.MiniRowTop + i * Consts.MiniRowStep, SystemColors.WindowText);
            footer = Line(Consts.MiniRowTop + rows.Length * Consts.MiniRowStep + 4, SystemColors.GrayText);
            FormClosing += (sender, e) =>
            {
                if (e.CloseReason != CloseReason.UserClosing) return;
                e.Cancel = true;
                Hide();
            };
        }

        public void SetRows(string[] lines, string footerText)
        {
            for (int i = 0; i < rows.Length; i++) rows[i].Text = lines[i];
            footer.Text = footerText;
        }

        Label Line(int top, Color color)
        {
            var label = new Label
            {
                Left = Consts.EdgeMargin / 2,
                Top = top,
                Width = Consts.MiniWidth - Consts.EdgeMargin,
                Height = 20,
                AutoEllipsis = true,
                Font = Consts.Mono,
                ForeColor = color,
            };
            label.MouseDown += PressMouse;
            label.MouseMove += MoveMouse;
            label.MouseUp += ReleaseMouse;
            label.DoubleClick += (sender, e) => Raise(OpenDetails);
            Controls.Add(label);
            return label;
        }

        // The press point in screen coordinates, from MouseDown until the mouse moves past the drag
        // threshold or is released. Null when no press is pending.
        Point? pressedAt;

        // A press only records its point. The native move loop starts later, in MoveMouse, so a quick
        // second click still reaches DoubleClick.
        void PressMouse(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left)
            {
                pressedAt = null;
                return;
            }
            pressedAt = Cursor.Position;
        }

        void MoveMouse(object sender, MouseEventArgs e)
        {
            if (pressedAt == null) return;
            if (e.Button != MouseButtons.Left)
            {
                pressedAt = null;
                return;
            }
            Point now = Cursor.Position;
            int dx = now.X - pressedAt.Value.X;
            int dy = now.Y - pressedAt.Value.Y;
            if (dx * dx + dy * dy <= Consts.DragThresholdPx * Consts.DragThresholdPx) return;
            pressedAt = null;
            Native.ReleaseCapture();
            Native.SendMessage(Handle, Consts.WmNcLButtonDown, new IntPtr(Consts.HtCaption), IntPtr.Zero);
        }

        void ReleaseMouse(object sender, MouseEventArgs e)
        {
            pressedAt = null;
        }
    }

    internal sealed class DetailsWindow : MovableForm
    {
        public event EventHandler RefreshClicked;
        public event EventHandler PinClicked;
        public event EventHandler Hiding;

        readonly TabControl tabs = new TabControl();
        readonly TextBox usage = MakeBox();
        readonly TextBox diagnostics = MakeBox();
        readonly Button refresh = new Button { Text = "Refresh", Size = new Size(96, 26) };
        readonly Button pin = new Button { Text = "Pin on top", Size = new Size(150, 26) };
        readonly Label status = new Label { AutoEllipsis = true, Height = 20 };

        public DetailsWindow()
        {
            Text = "Usage Widget";
            StartPosition = FormStartPosition.Manual;
            MinimumSize = new Size(Consts.DetailsMinW, Consts.DetailsMinH);
            tabs.TabPages.Add(TabWith("Usage", usage));
            tabs.TabPages.Add(TabWith("Diagnostics", diagnostics));
            Controls.Add(tabs);
            Controls.Add(refresh);
            Controls.Add(pin);
            Controls.Add(status);
            refresh.Click += (sender, e) => Raise(RefreshClicked);
            pin.Click += (sender, e) => Raise(PinClicked);
            Resize += (sender, e) => LayoutChildren();
            FormClosing += (sender, e) =>
            {
                if (e.CloseReason != CloseReason.UserClosing) return;
                e.Cancel = true;
                Raise(Hiding);
                Hide();
            };
            LayoutChildren();
        }

        public void SetPinned(bool pinned)
        {
            pin.Text = pinned ? "Pin on top: on" : "Pin on top: off";
        }

        public void SetUsage(string text)
        {
            usage.Text = text;
        }

        public void SetDiagnostics(string text)
        {
            diagnostics.Text = text.Replace("\r\n", "\n").Replace("\n", "\r\n");
        }

        public void SetStatus(string text)
        {
            status.Text = text;
        }

        void LayoutChildren()
        {
            int w = ClientSize.Width;
            int h = ClientSize.Height;
            tabs.SetBounds(8, 8, Math.Max(0, w - 16), Math.Max(0, h - 82));
            refresh.Location = new Point(8, h - 68);
            pin.Location = new Point(112, h - 68);
            status.SetBounds(8, h - 34, Math.Max(0, w - 16), 20);
        }

        static TextBox MakeBox()
        {
            return new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Both,
                WordWrap = false,
                Dock = DockStyle.Fill,
                Font = Consts.Mono,
            };
        }

        static TabPage TabWith(string title, Control content)
        {
            var page = new TabPage(title);
            page.Controls.Add(content);
            return page;
        }
    }

    internal sealed class TrayApp : ApplicationContext
    {
        readonly Settings settings;
        readonly MiniWindow mini = new MiniWindow();
        readonly DetailsWindow details = new DetailsWindow();
        readonly ToolStripMenuItem pinItem;
        readonly NotifyIcon tray;
        readonly System.Windows.Forms.Timer timer;
        Dictionary<string, object> snapshot;
        string diagnostics = "";
        string error;
        DateTime? updated;
        bool refreshing;

        public TrayApp(Settings loaded)
        {
            settings = loaded;

            pinItem = new ToolStripMenuItem("Pin on top", null, (sender, e) => SetPinned(!settings.Pinned));
            var menu = new ContextMenuStrip();
            menu.Items.Add(new ToolStripMenuItem("Show mini", null, (sender, e) => ShowMini()));
            menu.Items.Add(new ToolStripMenuItem("Show details", null, (sender, e) => ShowDetails()));
            menu.Items.Add(pinItem);
            menu.Items.Add(new ToolStripMenuItem("Refresh now", null, (sender, e) => StartRefresh()));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Quit", null, (sender, e) => Quit()));
            tray = new NotifyIcon
            {
                Icon = SystemIcons.Application,
                Text = "Usage Widget",
                ContextMenuStrip = menu,
                Visible = true,
            };
            tray.DoubleClick += (sender, e) => ShowDetails();

            mini.OpenDetails += (sender, e) => ShowDetails();
            mini.MoveEnded += (sender, e) =>
            {
                settings.MiniX = mini.Location.X;
                settings.MiniY = mini.Location.Y;
                settings.Save();
            };
            details.RefreshClicked += (sender, e) => StartRefresh();
            details.PinClicked += (sender, e) => SetPinned(!settings.Pinned);
            details.MoveEnded += (sender, e) => SaveDetailsBounds();
            details.Hiding += (sender, e) => SaveDetailsBounds();

            mini.Location = Place(settings.MiniX, settings.MiniY, mini.Size, BottomRight(mini.Size));
            Size detailsSize = new Size(Math.Max(settings.DetailsW, Consts.DetailsMinW), Math.Max(settings.DetailsH, Consts.DetailsMinH));
            details.Bounds = new Rectangle(
                Place(settings.DetailsX, settings.DetailsY, detailsSize, TopLeft()), detailsSize);

            ApplyPin();
            mini.Show();

            timer = new System.Windows.Forms.Timer { Interval = Consts.RefreshMs };
            timer.Tick += (sender, e) => StartRefresh();
            timer.Start();

            RenderAll();
            StartRefresh();
        }

        // Starts one refresh unless one is already running. The engine runs on a worker thread.
        void StartRefresh()
        {
            if (refreshing) return;
            refreshing = true;
            RenderAll();
            string node = settings.NodePath;
            string engine = settings.EnginePath;
            Task.Factory.StartNew(() => Fetcher.Fetch(node, engine)).ContinueWith(t => Finish(t.Result));
        }

        void Finish(RefreshResult result)
        {
            if (mini.IsHandleCreated) mini.BeginInvoke(new Action(() => Apply(result)));
        }

        // Runs on the UI thread. A failed refresh keeps the last good data.
        void Apply(RefreshResult result)
        {
            if (result.Snapshot != null) snapshot = result.Snapshot;
            if (result.Diagnostics != null) diagnostics = result.Diagnostics;
            error = result.Error;
            if (error == null) updated = DateTime.Now;
            refreshing = false;
            RenderAll();
        }

        void RenderAll()
        {
            try
            {
                mini.SetRows(Views.MiniRows(snapshot), MiniFooter());
                details.SetUsage(snapshot == null ? "No usage data yet." : Views.Usage(snapshot));
            }
            catch (Exception ex)
            {
                details.SetUsage("Could not show the snapshot: " + ex.Message);
            }
            details.SetDiagnostics(diagnostics.Length == 0 ? "No diagnostics yet." : diagnostics);
            details.SetStatus(StatusLine());
        }

        string MiniFooter()
        {
            if (error != null) return "Refresh failed: " + error;
            if (snapshot != null) return Views.Footer(snapshot);
            return refreshing ? "Refreshing..." : "No usage data yet.";
        }

        string StatusLine()
        {
            var parts = new List<string>();
            if (refreshing) parts.Add("Refreshing...");
            if (error != null) parts.Add("Refresh failed: " + error);
            if (updated.HasValue) parts.Add("Updated " + updated.Value.ToString("HH:mm:ss", CultureInfo.InvariantCulture));
            return parts.Count == 0 ? "No usage data yet." : string.Join("  ", parts.ToArray());
        }

        void SetPinned(bool value)
        {
            settings.Pinned = value;
            ApplyPin();
            settings.Save();
        }

        void ApplyPin()
        {
            mini.TopMost = settings.Pinned;
            details.TopMost = settings.Pinned;
            details.SetPinned(settings.Pinned);
            pinItem.Checked = settings.Pinned;
        }

        void ShowMini()
        {
            mini.Show();
            mini.BringToFront();
        }

        void ShowDetails()
        {
            details.Show();
            details.Activate();
        }

        void SaveDetailsBounds()
        {
            Rectangle bounds = details.Bounds;
            settings.DetailsX = bounds.X;
            settings.DetailsY = bounds.Y;
            settings.DetailsW = bounds.Width;
            settings.DetailsH = bounds.Height;
            settings.Save();
        }

        void Quit()
        {
            timer.Stop();
            tray.Visible = false;
            tray.Dispose();
            settings.Save();
            ExitThread();
        }

        // A saved position is used when it still lies on a screen; otherwise the fallback is used.
        static Point Place(int x, int y, Size size, Point fallback)
        {
            if (x == Consts.Unset && y == Consts.Unset) return fallback;
            var rect = new Rectangle(x, y, size.Width, size.Height);
            foreach (Screen screen in Screen.AllScreens)
                if (screen.WorkingArea.IntersectsWith(rect)) return new Point(x, y);
            return fallback;
        }

        static Point BottomRight(Size size)
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            return new Point(area.Right - size.Width - Consts.EdgeMargin, area.Bottom - size.Height - Consts.EdgeMargin);
        }

        static Point TopLeft()
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            return new Point(area.Left + Consts.DetailsInset, area.Top + Consts.DetailsInset);
        }
    }

    internal static class SelfTest
    {
        // Runs one --json and one --diagnostics call. Shows no window.
        public static int Run()
        {
            Native.AttachConsole(-1);
            Settings settings = Settings.Load(false);
            int failures = Report("json", Engine.Run(settings.NodePath, settings.EnginePath, "--json"), true);
            failures += Report("diagnostics", Engine.Run(settings.NodePath, settings.EnginePath, "--diagnostics"), false);
            bool pinned = new Settings().Pinned;
            Console.WriteLine("TopMost mini=" + Flag(pinned) + " details=" + Flag(pinned));
            return failures == 0 ? 0 : 1;
        }

        static string Flag(bool value) { return value ? "true" : "false"; }

        static int Report(string name, RunResult run, bool checkSnapshot)
        {
            Console.WriteLine(name + " exit=" + run.ExitCode + " bytes=" + run.Stdout.Length);
            if (run.Error != null)
            {
                Console.Error.WriteLine(name + ": " + run.Error);
                return 1;
            }
            if (checkSnapshot)
            {
                try { Engine.ParseSnapshot(run.Text); }
                catch (Exception)
                {
                    Console.Error.WriteLine(name + ": " + Consts.NotASnapshot);
                    return 1;
                }
            }
            return 0;
        }
    }

    internal static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length > 0 && args[0] == Consts.SelftestArg)
            {
                try { return SelfTest.Run(); }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("selftest: " + ex.Message);
                    return 1;
                }
            }

            bool first;
            using (new Mutex(true, Consts.MutexName, out first))
            {
                if (!first) return 0;
                try
                {
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    Application.Run(new TrayApp(Settings.Load(true)));
                }
                catch (Exception ex)
                {
                    MessageBox.Show("Usage Widget could not start: " + ex.Message, "Usage Widget",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
                return 0;
            }
        }
    }
}

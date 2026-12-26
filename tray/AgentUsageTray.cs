// AgentUsageTray: a Windows tray icon and popup that show the same plan limits and token/cost
// estimates as the VS Code extension in vscode\. Built by tray\build.cmd with the .NET Framework 4
// C# compiler (C# 5 only). No NuGet packages, no installs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AgentUsageTray
{
    internal static class Consts
    {
        // Refresh and process handling.
        public const int RefreshMinutesDefault = 5;
        public const int RefreshMinutesMin = 1;
        public const int RefreshMinutesMax = 1440;
        public const int FetchTimeoutMs = 90000;
        public const int ProcessWaitMs = 5000;
        public const int PipeDrainMs = 5000;
        public const int TrayClickGuardMs = 500;
        public const int MaxErrorChars = 300;
        public const int TooltipMax = 63;

        // Popup sizes, in 96-dpi pixels (scaled with Dpi.S).
        public const int PopupWidth = 340;
        public const int PopupCorner = 10;
        public const int Pad = 12;
        public const int EdgeMargin = 12;
        public const double MaxHeightFraction = 0.85;
        public const int ScrollStep = 48;
        public const int ScrollbarW = 3;
        public const int ScrollbarMinThumb = 24;
        public const int DragThreshold = 4;
        public const int HeaderTop = 8;
        public const int HeaderBase = 44;
        public const int HeaderErrorGap = 6;
        public const int ButtonSize = 26;
        public const int ButtonGap = 4;
        public const int ButtonRadius = 4;
        public const int RowTopH = 18;
        public const int RowSubH = 16;
        public const int RowHeight = RowTopH + RowSubH;
        public const int RowGap = 4;
        public const int RowRadius = 6;
        public const int RowInset = 6;
        public const int RowNameX = 0;
        public const int RowNameW = 46;
        public const int RowBarX = 50;
        public const int RowBarW = 96;
        public const int RowPctX = 150;
        public const int RowPctW = 34;
        public const int RowResetX = 222;
        public const int RowResetW = 82;
        public const int RowLabelX = RowBarX;
        public const int RowLabelW = RowResetX + RowResetW - RowBarX;
        public const int CardPad = 8;
        public const int CardRadius = 8;
        public const int CardGap = 6;
        public const int CardHeadH = 20;
        public const int WindowRowH = 18;
        public const int WindowBarH = 7;
        public const int WindowMetaH = 16;
        public const int TokenHeaderH = 40;
        public const int TokenRowH = 17;
        public const int TokenModelH = 15;
        public const int TokenValueW = 56;
        public const int TokenCostW = 64;
        public const int TokenIndent = 8;
        public const int BadgeRadius = 4;

        // Levels.
        public const int WarnPercent = 75;
        public const int CritPercent = 90;

        // Names and identifiers.
        public const string MutexName = "AgentUsageTray.SingleInstance";
        public const string ShowEventName = "AgentUsageTray.Show";
        public const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public const string RunValue = "AgentUsageTray";
        public const string ThemeKey = @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
        public const string ThemeValue = "AppsUseLightTheme";
        public const string SettingsFolder = "AgentUsageTray";
        public const string SettingsFile = "settings.json";
        public const string SnapshotFolder = ".agent-usage";
        public const string SnapshotFile = "usage.json";
        public const string DefaultScriptPath = @"..\vscode\scripts\usage.ps1";
        public const string FontFamily = "Segoe UI";

        // Text.
        public const string RefreshFailed = "Refresh failed: ";
        public const string NoDataText = "No usage data yet.";
        public const string RefreshingText = "Refreshing\u2026";
        public const string NotUpdatedText = "Not yet updated";
        public const string ScanningText = "Scanning\u2026";
        public const string Ellipsis = "\u2026";
        public const string Dash = "\u2014";
        public const string Sep = " \u00B7 ";
        public const string StaleText = "stale";
        public const string UnavailableText = "Unavailable";
        public const string ErrorLoadingText = "Error loading limits";
        public const string NoWindowsText = "No active limit windows.";
        public const string NoTokensText = "No token usage data yet.";
        public const string ScanningTokensText = "Scanning local token logs\u2026";
        public const string TokensTitle = "Tokens & estimated cost";
        public const string NoUsageText = "No usage recorded";
        public const string NoTokenDataText = "No token data available";
        public const string TokenErrorText = "Error reading token logs";
        public const string CostNote = "Costs are API list-price estimates with assumed cache rates";
        public const string CostNoteUnverified = "; unverified).";
        public const string UnpricedNote = " Blank = unpriced model; * = excludes unpriced model(s).";

        // Win32 messages used for dragging the popup by its background.
        public const int WmNcLButtonDown = 0x00A1;
        public const int WmExitSizeMove = 0x0232;
        public const int HtCaption = 2;
    }

    internal static class Statuses
    {
        public const string Ok = "ok";
        public const string Unavailable = "unavailable";
        public const string Error = "error";
    }

    internal static class Providers
    {
        public const string Claude = "claude";
        public const string Codex = "codex";
        public const string Antigravity = "antigravity";
        public const string Grok = "grok";

        // Row, tooltip and token order.
        public static readonly string[] Order = { Claude, Codex, Antigravity, Grok };

        public static string Short(string id, string fallback)
        {
            switch (id)
            {
                case Claude: return "Claude";
                case Codex: return "Codex";
                case Antigravity: return "AG";
                case Grok: return "Grok";
            }
            return string.IsNullOrEmpty(fallback) ? id : fallback;
        }

        public static int Rank(string id)
        {
            int index = Array.IndexOf(Order, id);
            return index < 0 ? Order.Length : index;
        }
    }

    internal static class Native
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("kernel32.dll")]
        public static extern bool AttachConsole(int processId);
    }

    // Sizes are multiplied by the screen scale (96 dpi = 1.0). The process is DPI aware, so the
    // scale is the real one; the PNG renderer uses the same scale, so both look the same.
    internal static class Dpi
    {
        public static float Scale = 1f;

        public static void Init()
        {
            using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
            {
                Scale = g.DpiX / 96f;
            }
        }

        public static int S(int px)
        {
            return (int)Math.Round(px * Scale);
        }

        public static float F(float px)
        {
            return px * Scale;
        }
    }

    // Font sizes are points at 96 dpi, drawn as pixel sizes, so text lines up with the layout.
    internal static class Fonts
    {
        static readonly Dictionary<string, Font> Cache = new Dictionary<string, Font>();

        public static Font Get(float pt, FontStyle style)
        {
            float px = Dpi.F(pt * 96f / 72f);
            string key = pt.ToString(CultureInfo.InvariantCulture) + "/" + (int)style + "/" + px.ToString(CultureInfo.InvariantCulture);
            Font font;
            if (!Cache.TryGetValue(key, out font))
            {
                font = new Font(Consts.FontFamily, px, style, GraphicsUnit.Pixel);
                Cache[key] = font;
            }
            return font;
        }
    }

    internal enum BarLevel { Ok, Warn, Crit }

    internal sealed class Palette
    {
        public Color Back, Card, Border, Text, Muted, Track, Hover, Separator, Accent, Ok, Warn, Crit, Stale;

        public static Palette Light()
        {
            return new Palette
            {
                Back = Hex(0xF3F3F3), Card = Hex(0xFFFFFF), Border = Hex(0xD9D9D9), Text = Hex(0x1B1B1B),
                Muted = Hex(0x5F5F5F), Track = Hex(0xE2E2E2), Hover = Hex(0xE6E6E6), Separator = Hex(0xD6D6D6),
                Accent = Hex(0x0067C0), Ok = Hex(0x0F7B0F), Warn = Hex(0x9D5D00), Crit = Hex(0xC42B1C),
                Stale = Hex(0x9D5D00),
            };
        }

        public static Palette Dark()
        {
            return new Palette
            {
                Back = Hex(0x202020), Card = Hex(0x2B2B2B), Border = Hex(0x3C3C3C), Text = Hex(0xFFFFFF),
                Muted = Hex(0xAFAFAF), Track = Hex(0x444444), Hover = Hex(0x363636), Separator = Hex(0x3A3A3A),
                Accent = Hex(0x60CDFF), Ok = Hex(0x6CCB5F), Warn = Hex(0xFFB900), Crit = Hex(0xFF8A80),
                Stale = Hex(0xFFB900),
            };
        }

        public static Palette For(bool light)
        {
            return light ? Light() : Dark();
        }

        public Color Level(BarLevel level)
        {
            switch (level)
            {
                case BarLevel.Warn: return Warn;
                case BarLevel.Crit: return Crit;
            }
            return Ok;
        }

        static Color Hex(int rgb)
        {
            return Color.FromArgb((rgb >> 16) & 0xFF, (rgb >> 8) & 0xFF, rgb & 0xFF);
        }
    }

    internal static class Theme
    {
        // AppsUseLightTheme: 1 is light, 0 is dark. Missing or unreadable means light.
        public static bool IsLight()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Consts.ThemeKey, false))
                {
                    if (key == null) return true;
                    object value = key.GetValue(Consts.ThemeValue);
                    return !(value is int) || (int)value != 0;
                }
            }
            catch (Exception)
            {
                return true;
            }
        }
    }

    internal static class Shapes
    {
        public static GraphicsPath RoundRect(RectangleF r, float radius)
        {
            var path = new GraphicsPath();
            float d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
            if (d <= 0)
            {
                path.AddRectangle(r);
                return path;
            }
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    internal static class Json
    {
        public static Dictionary<string, object> ParseObject(string text)
        {
            var parser = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            return parser.Deserialize<Dictionary<string, object>>(text);
        }

        public static object Get(object o, string key)
        {
            var d = o as IDictionary<string, object>;
            object value;
            return d != null && d.TryGetValue(key, out value) ? value : null;
        }

        public static string Str(object o, string key)
        {
            return Get(o, key) as string;
        }

        public static double? Num(object o, string key)
        {
            object v = Get(o, key);
            if (v is int) return (double)(int)v;
            if (v is long) return (double)(long)v;
            if (v is decimal) return (double)(decimal)v;
            if (v is double) return (double)v;
            return null;
        }

        public static bool Flag(object o, string key)
        {
            object v = Get(o, key);
            return v is bool && (bool)v;
        }

        // The typed Deserialize call returns arrays as ArrayList; any IList is accepted.
        public static List<object> List(object o, string key)
        {
            var result = new List<object>();
            var list = Get(o, key) as System.Collections.IList;
            if (list == null) return result;
            foreach (object item in list) result.Add(item);
            return result;
        }
    }

    // Plain data classes filled from the snapshot JSON. Every field tolerates null or missing.
    internal sealed class LimitWindow
    {
        public string Id, Label, ResetText, ResetAt, Detail;
        public double UsedPercent;
        public bool Stale;
    }

    internal sealed class ProviderLimits
    {
        public string Provider, Label, Status, Plan, Error;
        public double? SourceAgeSec;
        public readonly List<LimitWindow> Windows = new List<LimitWindow>();

        public bool IsOk
        {
            get { return Status == Statuses.Ok; }
        }
    }

    internal sealed class TokenTotals
    {
        public double Input, CacheRead, CacheWrite, Output, Total;
        public double? Cost;
        public bool HasUnpriced;
    }

    internal sealed class ModelUsage
    {
        public string Model;
        public TokenTotals Totals = new TokenTotals();
    }

    internal sealed class ProviderTokens
    {
        public string Provider, Label, Status, Note, Error;
        public TokenTotals Totals = new TokenTotals();
        public readonly List<ModelUsage> ByModel = new List<ModelUsage>();
    }

    internal sealed class TokenWindow
    {
        public readonly List<ProviderTokens> Providers = new List<ProviderTokens>();
        public TokenTotals Totals = new TokenTotals();
    }

    internal sealed class Snapshot
    {
        public readonly List<ProviderLimits> Limits = new List<ProviderLimits>();
        public TokenWindow Today;
        public TokenWindow Last7d;
        public double CacheReadRate = 0.1;
        public double CacheWriteRate = 1.25;
        public DateTime? LimitsUpdated;

        public bool HasTokens
        {
            get { return Today != null || Last7d != null; }
        }

        public ProviderLimits Find(string id)
        {
            foreach (ProviderLimits p in Limits)
                if (p.Provider == id) return p;
            return null;
        }
    }

    internal static class SnapshotReader
    {
        // Returns null when the object is not a usage snapshot (it has neither limits nor tokens).
        public static Snapshot Read(Dictionary<string, object> root)
        {
            if (root == null) return null;
            if (!root.ContainsKey("limits") && !root.ContainsKey("tokens")) return null;

            var snap = new Snapshot();
            snap.LimitsUpdated = Format.Local(Json.Str(root, "limitsUpdatedAt")) ?? Format.Local(Json.Str(root, "updatedAt"));

            foreach (object item in Json.List(root, "limits"))
            {
                if (!(item is IDictionary<string, object>)) continue;
                var p = new ProviderLimits();
                p.Provider = Json.Str(item, "provider") ?? "";
                p.Label = Json.Str(item, "label");
                p.Status = Json.Str(item, "status") ?? Statuses.Unavailable;
                p.Plan = Json.Str(item, "plan");
                p.Error = Json.Str(item, "error");
                p.SourceAgeSec = Json.Num(item, "sourceAgeSec");
                foreach (object w in Json.List(item, "windows"))
                {
                    if (!(w is IDictionary<string, object>)) continue;
                    var win = new LimitWindow();
                    win.Id = Json.Str(w, "id");
                    win.Label = Json.Str(w, "label") ?? win.Id ?? "Window";
                    win.UsedPercent = Format.Clamp(Json.Num(w, "usedPercent") ?? 0);
                    win.ResetText = Json.Str(w, "resetText");
                    win.ResetAt = Json.Str(w, "resetAt");
                    win.Detail = Json.Str(w, "detail");
                    win.Stale = Json.Flag(w, "stale");
                    p.Windows.Add(win);
                }
                snap.Limits.Add(p);
            }

            object tokens = Json.Get(root, "tokens");
            if (tokens != null)
            {
                object rates = Json.Get(tokens, "cacheRateAssumptions");
                double? read = Json.Num(rates, "read");
                double? write = Json.Num(rates, "write");
                if (read.HasValue) snap.CacheReadRate = read.Value;
                if (write.HasValue) snap.CacheWriteRate = write.Value;
                object windows = Json.Get(tokens, "windows");
                snap.Today = ReadWindow(Json.Get(windows, "today"));
                snap.Last7d = ReadWindow(Json.Get(windows, "last7d"));
            }
            return snap;
        }

        public static Snapshot Parse(string text)
        {
            return Read(Json.ParseObject(text));
        }

        static TokenWindow ReadWindow(object o)
        {
            if (!(o is IDictionary<string, object>)) return null;
            var win = new TokenWindow();
            win.Totals = ReadTotals(Json.Get(o, "totals"));
            foreach (object item in Json.List(o, "providers"))
            {
                if (!(item is IDictionary<string, object>)) continue;
                var p = new ProviderTokens();
                p.Provider = Json.Str(item, "provider") ?? "";
                p.Label = Json.Str(item, "label");
                p.Status = Json.Str(item, "status") ?? Statuses.Unavailable;
                p.Note = Json.Str(item, "note");
                p.Error = Json.Str(item, "error");
                p.Totals = ReadTotals(Json.Get(item, "totals"));
                foreach (object m in Json.List(item, "byModel"))
                {
                    if (!(m is IDictionary<string, object>)) continue;
                    var usage = new ModelUsage();
                    usage.Model = Json.Str(m, "model") ?? "unknown";
                    usage.Totals = ReadTotals(m);
                    p.ByModel.Add(usage);
                }
                win.Providers.Add(p);
            }
            return win;
        }

        static TokenTotals ReadTotals(object o)
        {
            var t = new TokenTotals();
            t.Input = Json.Num(o, "inputTokens") ?? 0;
            t.CacheRead = Json.Num(o, "cacheReadTokens") ?? 0;
            t.CacheWrite = Json.Num(o, "cacheWriteTokens") ?? 0;
            t.Output = Json.Num(o, "outputTokens") ?? 0;
            t.Total = Json.Num(o, "totalTokens") ?? 0;
            t.Cost = Json.Num(o, "costUsd");
            t.HasUnpriced = Json.Flag(o, "hasUnpriced");
            return t;
        }
    }

    // The formatting rules of vscode\src\webview.js, so the popup reads the same as the extension.
    internal static class Format
    {
        static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
        static readonly Regex TrailingParen = new Regex(@"\s*\([^()]*\)\s*$");
        static readonly Regex ParenContent = new Regex(@"\(([^()]*)\)\s*$");

        public static double Clamp(double value)
        {
            if (double.IsNaN(value) || double.IsInfinity(value)) return 0;
            return Math.Min(100, Math.Max(0, value));
        }

        public static string Percent(double value)
        {
            double rounded = Math.Round(Clamp(value) * 10, MidpointRounding.AwayFromZero) / 10;
            if (rounded == Math.Floor(rounded)) return ((long)rounded).ToString(Inv) + "%";
            return rounded.ToString("0.0", Inv) + "%";
        }

        public static BarLevel Level(double value)
        {
            double pct = Clamp(value);
            if (pct >= Consts.CritPercent) return BarLevel.Crit;
            if (pct >= Consts.WarnPercent) return BarLevel.Warn;
            return BarLevel.Ok;
        }

        // 2.4M, 38.5k, 912. Zero and below read "0".
        public static string Tokens(double value)
        {
            if (double.IsNaN(value) || double.IsInfinity(value) || value <= 0) return "0";
            if (value >= 1000000) return Scaled(value, 1000000, "M");
            if (value >= 1000) return Scaled(value, 1000, "k");
            return Math.Round(value, MidpointRounding.AwayFromZero).ToString("0", Inv);
        }

        static string Scaled(double value, double unit, string suffix)
        {
            double n = value / unit;
            string text = n >= 10
                ? Math.Round(n, MidpointRounding.AwayFromZero).ToString("0", Inv)
                : Math.Round(n, 1, MidpointRounding.AwayFromZero).ToString("0.#", Inv);
            return text + suffix;
        }

        // $0.2345, $1.23; blank when unknown.
        public static string Cost(double? value)
        {
            if (!value.HasValue) return "";
            double c = value.Value;
            if (double.IsNaN(c) || c < 0) return "";
            if (c > 0 && c < 0.01) return "$" + c.ToString("0.0000", Inv);
            return "$" + c.ToString("0.00", Inv);
        }

        // "just now", "42s ago", "7m ago", "2h 5m ago", "3d ago"; null when unknown.
        public static string Age(double? seconds)
        {
            if (!seconds.HasValue || double.IsNaN(seconds.Value) || seconds.Value < 0) return null;
            long sec = (long)Math.Floor(seconds.Value);
            if (sec < 60) return sec <= 1 ? "just now" : sec.ToString(Inv) + "s ago";
            long min = sec / 60;
            if (min < 60) return min.ToString(Inv) + "m ago";
            long hr = min / 60;
            long rem = min % 60;
            if (hr < 24) return rem > 0 ? hr.ToString(Inv) + "h " + rem.ToString(Inv) + "m ago" : hr.ToString(Inv) + "h ago";
            return (hr / 24).ToString(Inv) + "d ago";
        }

        // ISO-8601 UTC text to local time; null when it is not a real date.
        public static DateTime? Local(string iso)
        {
            if (string.IsNullOrEmpty(iso)) return null;
            DateTime d;
            if (!DateTime.TryParse(iso.Trim(), Inv, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out d)) return null;
            if (d.Year <= 1970) return null;
            return d.ToLocalTime();
        }

        // resetAt in local time, "Dec 26, 8:00 PM"; otherwise resetText without its trailing " (Area/City)".
        public static string Reset(string resetAt, string resetText)
        {
            DateTime? local = Local(resetAt);
            if (local.HasValue) return local.Value.ToString("MMM d, h:mm tt", Inv);
            if (string.IsNullOrEmpty(resetText)) return null;
            string text = TrailingParen.Replace(resetText.Trim(), "").Trim();
            return text.Length == 0 ? null : text;
        }

        // "5-hour (session)" -> "5-hour"; "Primary (5h)" -> "5h"; "Secondary (Weekly)" -> "Weekly".
        public static string ShortLabel(string label)
        {
            if (string.IsNullOrEmpty(label)) return "";
            string text = TrailingParen.Replace(label, "").Trim();
            Match m = ParenContent.Match(label);
            bool generic = text.Length == 0
                || string.Equals(text, "Primary", StringComparison.OrdinalIgnoreCase)
                || string.Equals(text, "Secondary", StringComparison.OrdinalIgnoreCase);
            if (generic && m.Success) return m.Groups[1].Value.Trim();
            return text.Length == 0 ? label.Trim() : text;
        }

        public static string Updated(DateTime local)
        {
            return local.ToString("h:mm tt", Inv);
        }

        public static string Plain(double value)
        {
            return value.ToString("0.##", Inv);
        }
    }
    // Settings in %APPDATA%\AgentUsageTray\settings.json. Corrupt or missing means the defaults.
    internal sealed class Settings
    {
        public bool Pinned;
        public bool Expanded;
        public bool TokensOpen;
        public int RefreshMinutes = Consts.RefreshMinutesDefault;
        public string ScriptPath = Consts.DefaultScriptPath;
        public int? X;
        public int? Y;
        public readonly List<string> ExpandedProviders = new List<string>();

        public static string FilePath
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), Consts.SettingsFolder, Consts.SettingsFile); }
        }

        // Loading never writes, so the selftest and the renderer leave no trace.
        public static Settings Load()
        {
            var s = new Settings();
            try
            {
                if (!File.Exists(FilePath)) return s;
                Dictionary<string, object> d = Json.ParseObject(File.ReadAllText(FilePath, Encoding.UTF8));
                if (d == null) return new Settings();
                s.Pinned = Json.Flag(d, "pinned");
                s.Expanded = Json.Flag(d, "expanded");
                s.TokensOpen = Json.Flag(d, "tokensOpen");
                foreach (object item in Json.List(d, "expandedProviders"))
                {
                    string id = item as string;
                    if (!string.IsNullOrEmpty(id) && !s.ExpandedProviders.Contains(id)) s.ExpandedProviders.Add(id);
                }
                double? minutes = Json.Num(d, "refreshMinutes");
                if (minutes.HasValue) s.RefreshMinutes = ClampInt((int)minutes.Value, Consts.RefreshMinutesMin, Consts.RefreshMinutesMax);
                string script = Json.Str(d, "scriptPath");
                if (!string.IsNullOrEmpty(script)) s.ScriptPath = script;
                double? x = Json.Num(d, "x");
                double? y = Json.Num(d, "y");
                if (x.HasValue && y.HasValue)
                {
                    s.X = (int)x.Value;
                    s.Y = (int)y.Value;
                }
                return s;
            }
            catch (Exception)
            {
                return new Settings();
            }
        }

        public void Save()
        {
            try
            {
                string path = FilePath;
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                var d = new Dictionary<string, object>();
                d["pinned"] = Pinned;
                d["expanded"] = Expanded;
                d["tokensOpen"] = TokensOpen;
                d["expandedProviders"] = ExpandedProviders.ToArray();
                d["refreshMinutes"] = RefreshMinutes;
                d["scriptPath"] = ScriptPath;
                d["x"] = X;
                d["y"] = Y;
                File.WriteAllText(path, new JavaScriptSerializer().Serialize(d), Encoding.UTF8);
            }
            catch (Exception)
            {
                // Best effort: the popup works without a saved file.
            }
        }

        // The configured script path; a relative one is taken from the folder of the exe.
        public string ResolvedScriptPath()
        {
            string configured = string.IsNullOrEmpty(ScriptPath) ? Consts.DefaultScriptPath : ScriptPath;
            if (Path.IsPathRooted(configured)) return configured;
            return Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, configured));
        }

        public bool IsExpanded(string id)
        {
            return Expanded || ExpandedProviders.Contains(id);
        }

        public bool AllExpanded(IList<string> all)
        {
            foreach (string id in all)
                if (!IsExpanded(id)) return false;
            return true;
        }

        // One row toggles. While every provider is expanded through the header, the list is filled first.
        public void ToggleProvider(string id, IList<string> all)
        {
            bool wasExpanded = IsExpanded(id);
            if (Expanded)
            {
                ExpandedProviders.Clear();
                ExpandedProviders.AddRange(all);
                Expanded = false;
            }
            if (wasExpanded) ExpandedProviders.Remove(id);
            else if (!ExpandedProviders.Contains(id)) ExpandedProviders.Add(id);
        }

        // Expands every provider, or collapses them all when they are all expanded already.
        public void ToggleAll(IList<string> all)
        {
            Expanded = !AllExpanded(all);
            ExpandedProviders.Clear();
        }

        static int ClampInt(int value, int min, int max)
        {
            return Math.Max(min, Math.Min(max, value));
        }
    }

    internal sealed class FetchResult
    {
        public Dictionary<string, object> Root;
        public int ExitCode = -1;
        public string Error;
    }

    // Runs usage.ps1 hidden and parses its JSON from stdout. Call it from a worker thread.
    // Only one process runs at a time; the fetch is killed with its tree after the timeout.
    internal static class UsageRunner
    {
        static readonly object Gate = new object();
        static Process running;

        public static FetchResult Run(string scriptPath, bool withTokens)
        {
            var result = new FetchResult();
            if (!File.Exists(scriptPath))
            {
                result.Error = "usage script not found: " + scriptPath;
                return result;
            }

            var info = new ProcessStartInfo
            {
                FileName = PowerShellPath(),
                Arguments = "-NoProfile -ExecutionPolicy Bypass -File " + Quote(scriptPath) + " --full" + (withTokens ? " --tokens" : ""),
                WorkingDirectory = Path.GetDirectoryName(scriptPath),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };

            Process process;
            try
            {
                process = Process.Start(info);
            }
            catch (Exception ex)
            {
                result.Error = "could not start PowerShell: " + ex.Message;
                return result;
            }
            if (process == null)
            {
                result.Error = "could not start PowerShell";
                return result;
            }

            var stdout = new MemoryStream();
            var stderr = new MemoryStream();
            using (process)
            {
                lock (Gate) running = process;
                try
                {
                    Task copyOut = Task.Factory.StartNew(() => process.StandardOutput.BaseStream.CopyTo(stdout), TaskCreationOptions.LongRunning);
                    Task copyErr = Task.Factory.StartNew(() => process.StandardError.BaseStream.CopyTo(stderr), TaskCreationOptions.LongRunning);
                    if (process.WaitForExit(Consts.FetchTimeoutMs))
                    {
                        result.ExitCode = process.ExitCode;
                    }
                    else
                    {
                        KillTree(process);
                        result.Error = "the usage script did not finish within " + (Consts.FetchTimeoutMs / 1000) + " s and was stopped";
                    }
                    try
                    {
                        Task.WaitAll(new Task[] { copyOut, copyErr }, Consts.PipeDrainMs);
                    }
                    catch (AggregateException)
                    {
                    }
                }
                finally
                {
                    lock (Gate) running = null;
                }
            }

            string outText = Decode(stdout.ToArray());
            string errText = Decode(stderr.ToArray());
            if (result.Error != null) return result;

            // Exit code 1 means no provider succeeded; the JSON is still there and is used.
            Dictionary<string, object> root = ParseRoot(outText);
            if (root == null || (!root.ContainsKey("limits") && !root.ContainsKey("tokens")))
            {
                result.Error = FirstLine(errText, "the script printed no usage data (exit code " + result.ExitCode + ")");
                return result;
            }
            result.Root = root;
            return result;
        }

        // Stops a fetch that is still running (used on Quit).
        public static void StopRunning()
        {
            Process p;
            lock (Gate) p = running;
            if (p != null) KillTree(p);
        }

        static Dictionary<string, object> ParseRoot(string text)
        {
            int start = text.IndexOf('{');
            int end = text.LastIndexOf('}');
            if (start < 0 || end <= start) return null;
            try
            {
                return Json.ParseObject(text.Substring(start, end - start + 1));
            }
            catch (Exception)
            {
                return null;
            }
        }

        static string Decode(byte[] bytes)
        {
            return Encoding.UTF8.GetString(bytes).TrimStart('\uFEFF');
        }

        static string FirstLine(string text, string fallback)
        {
            foreach (string raw in text.Split('\n'))
            {
                string line = raw.Trim();
                if (line.Length == 0) continue;
                return line.Length > Consts.MaxErrorChars ? line.Substring(0, Consts.MaxErrorChars) : line;
            }
            return fallback;
        }

        static string PowerShellPath()
        {
            string path = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            return File.Exists(path) ? path : "powershell.exe";
        }

        static string Quote(string value)
        {
            return "\"" + value + "\"";
        }

        // Kills the script and everything it started (node, for instance).
        static void KillTree(Process process)
        {
            try
            {
                var info = new ProcessStartInfo
                {
                    FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                    Arguments = "/PID " + process.Id + " /T /F",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                };
                using (Process killer = Process.Start(info))
                {
                    if (killer != null) killer.WaitForExit(Consts.ProcessWaitMs);
                }
            }
            catch (Exception)
            {
            }
            try
            {
                if (!process.HasExited) process.Kill();
                process.WaitForExit(Consts.ProcessWaitMs);
            }
            catch (Exception)
            {
            }
        }
    }

    // Start with Windows: the Run key, off by default.
    internal static class Startup
    {
        public static bool IsEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Consts.RunKey, false))
                {
                    return key != null && key.GetValue(Consts.RunValue) != null;
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        public static void SetEnabled(bool enabled)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Consts.RunKey, true))
                {
                    if (key == null) return;
                    if (enabled) key.SetValue(Consts.RunValue, "\"" + Application.ExecutablePath + "\"");
                    else if (key.GetValue(Consts.RunValue) != null) key.DeleteValue(Consts.RunValue, false);
                }
            }
            catch (Exception)
            {
            }
        }
    }

    // The tray icon is drawn at runtime: a small rounded badge with the highest used percent,
    // coloured by level, or a grey dash when there is no fresh data.
    internal static class TrayIcon
    {
        static readonly Color NeutralColor = Color.FromArgb(0x8A, 0x8A, 0x8A);

        // The caller owns the handle and must DestroyIcon it when the icon is replaced.
        public static Icon Create(double? percent, out IntPtr handle)
        {
            Size small = SystemInformation.SmallIconSize;
            int side = Math.Min(small.Width, small.Height);
            using (var bitmap = new Bitmap(side, side, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bitmap))
                {
                    g.Clear(Color.Transparent);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    Color fill = percent.HasValue ? LevelColor(Format.Level(percent.Value)) : NeutralColor;
                    string text = percent.HasValue
                        ? Math.Round(Format.Clamp(percent.Value), MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture)
                        : "-";
                    using (GraphicsPath path = Shapes.RoundRect(new RectangleF(0, 0, side, side), side / 4f))
                    using (var brush = new SolidBrush(fill))
                    {
                        g.FillPath(brush, path);
                    }
                    using (Font font = FitFont(g, text, side))
                    using (var format = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                    {
                        g.DrawString(text, font, Brushes.White, new RectangleF(0, 0, side, side), format);
                    }
                }
                handle = bitmap.GetHicon();
                return Icon.FromHandle(handle);
            }
        }

        static Font FitFont(Graphics g, string text, int side)
        {
            float px = side * 0.8f;
            while (true)
            {
                Font font = new Font(Consts.FontFamily, px, FontStyle.Bold, GraphicsUnit.Pixel);
                if (g.MeasureString(text, font).Width <= side - 1 || px <= 6f) return font;
                font.Dispose();
                px -= 0.5f;
            }
        }

        static Color LevelColor(BarLevel level)
        {
            switch (level)
            {
                case BarLevel.Warn: return Color.FromArgb(0xE6, 0x77, 0x00);
                case BarLevel.Crit: return Color.FromArgb(0xD0, 0x3A, 0x3A);
            }
            return Color.FromArgb(0x2F, 0x9E, 0x44);
        }
    }

    // The tray tooltip text, built from the same numbers as the icon.
    internal static class TooltipText
    {
        // Highest used percent across a provider's fresh windows; null when it has none.
        public static double? HighestFresh(ProviderLimits p)
        {
            if (p == null || !p.IsOk) return null;
            double? best = null;
            foreach (LimitWindow w in p.Windows)
            {
                if (w.Stale) continue;
                if (!best.HasValue || w.UsedPercent > best.Value) best = w.UsedPercent;
            }
            return best;
        }

        public static double? Highest(Snapshot snap)
        {
            if (snap == null) return null;
            double? best = null;
            foreach (ProviderLimits p in snap.Limits)
            {
                double? v = HighestFresh(p);
                if (v.HasValue && (!best.HasValue || v.Value > best.Value)) best = v;
            }
            return best;
        }

        // "Claude 15% · Codex 92% · AG 95% · Grok —", cut to the 63 characters the tray allows.
        public static string Build(Snapshot snap)
        {
            var parts = new List<string>();
            foreach (string id in Providers.Order)
            {
                double? v = HighestFresh(snap == null ? null : snap.Find(id));
                string value = v.HasValue
                    ? Math.Round(v.Value, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture) + "%"
                    : Consts.Dash;
                parts.Add(Providers.Short(id, null) + " " + value);
            }
            string text = string.Join(Consts.Sep, parts.ToArray());
            return text.Length > Consts.TooltipMax ? text.Substring(0, Consts.TooltipMax) : text;
        }
    }

    internal enum HitKind { Refresh, Pin, ToggleAll, Close, Provider, Tokens }

    internal sealed class Hit
    {
        public Rectangle Rect;
        public HitKind Kind;
        public string Key;
    }

    // Lays out and paints the popup. The live popup and the PNG renders both use this class.
    // The header uses client coordinates. The body uses its own coordinates (origin at the body top)
    // and is painted at HeaderHeight minus the scroll offset. Hits are kept in the same coordinates.
    internal sealed class PopupRenderer
    {
        const TextFormatFlags Line = TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis | TextFormatFlags.VerticalCenter;
        const TextFormatFlags LineRight = Line | TextFormatFlags.Right;
        const TextFormatFlags LineCenter = Line | TextFormatFlags.HorizontalCenter;

        public Settings Options = new Settings();
        public Palette Pal = Palette.Light();
        public Snapshot Snap;
        public string Error;
        public bool Refreshing;
        public HitKind? HoverKind;
        public string HoverKey;
        public int HeaderHeight;
        public int BodyHeight;
        public readonly List<Hit> Header = new List<Hit>();
        public readonly List<Hit> Body = new List<Hit>();

        Graphics g;
        bool paint;
        int offsetY;
        int width;
        int scroll;

        // Lays out for a client width. Returns the full content height (header plus body).
        // With doPaint the content is drawn into graphics. viewportHeight is the visible body height,
        // used for the scroll indicator.
        public int Draw(Graphics graphics, bool doPaint, int popupWidth, int scrollOffset, int viewportHeight)
        {
            g = graphics;
            // Grayscale antialiasing: ClearType fringes on the bitmap made light-theme text look smeared.
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            width = popupWidth;
            scroll = Math.Max(0, scrollOffset);

            // The header is measured first, so the body can start below it.
            Header.Clear();
            paint = false;
            offsetY = 0;
            HeaderHeight = DrawHeader();

            Body.Clear();
            paint = doPaint;
            offsetY = HeaderHeight - scroll;
            BodyHeight = DrawBody();

            offsetY = 0;
            if (doPaint) DrawScrollbar(viewportHeight);

            // Painted last, so its background covers the scrolled body.
            Header.Clear();
            HeaderHeight = DrawHeader();
            return HeaderHeight + BodyHeight;
        }

        // The full content height for a width, without painting.
        public int Measure(int popupWidth)
        {
            using (var probe = new Bitmap(1, 1))
            using (Graphics pg = Graphics.FromImage(probe))
            {
                return Draw(pg, false, popupWidth, 0, int.MaxValue);
            }
        }

        public Hit HitTest(Point p, int scrollOffset)
        {
            if (p.Y < HeaderHeight)
            {
                foreach (Hit h in Header)
                    if (h.Rect.Contains(p)) return h;
                return null;
            }
            var local = new Point(p.X, p.Y - HeaderHeight + scrollOffset);
            foreach (Hit h in Body)
                if (h.Rect.Contains(local)) return h;
            return null;
        }

        int DrawHeader()
        {
            int pad = Dpi.S(Consts.Pad);
            int size = Dpi.S(Consts.ButtonSize);
            int gap = Dpi.S(Consts.ButtonGap);
            int top = Dpi.S(Consts.HeaderTop);
            int contentW = width - 2 * pad;
            int buttonsW = 4 * size + 3 * gap;
            int titleW = Math.Max(0, contentW - buttonsW - Dpi.S(8));
            Font errorFont = Fonts.Get(8.5f, FontStyle.Regular);

            int errorH = Error == null ? 0 : WrappedHeight(Error, errorFont, contentW, 2);
            int height = Dpi.S(Consts.HeaderBase) + (errorH > 0 ? errorH + Dpi.S(Consts.HeaderErrorGap) : 0);
            FillRect(new Rectangle(0, 0, width, height), Pal.Back);

            Text("Agent Usage", Fonts.Get(10, FontStyle.Bold), Pal.Text, new Rectangle(pad, Dpi.S(6), titleW, Dpi.S(18)), Line);
            Text(StatusText(), Fonts.Get(8.5f, FontStyle.Regular), Pal.Muted, new Rectangle(pad, Dpi.S(24), titleW, Dpi.S(16)), Line);
            if (errorH > 0)
                DrawWrapped(Error, errorFont, Pal.Crit, new Rectangle(pad, Dpi.S(Consts.HeaderBase), contentW, errorH));

            int x = width - pad - size;
            Button(HitKind.Close, new Rectangle(x, top, size, size), false);
            x -= size + gap;
            List<string> ids = ProviderIds();
            Button(HitKind.ToggleAll, new Rectangle(x, top, size, size), ids.Count > 0 && Options.AllExpanded(ids));
            x -= size + gap;
            Button(HitKind.Pin, new Rectangle(x, top, size, size), Options.Pinned);
            x -= size + gap;
            Button(HitKind.Refresh, new Rectangle(x, top, size, size), false);
            return height;
        }

        string StatusText()
        {
            if (Refreshing) return Consts.RefreshingText;
            if (Snap != null && Snap.LimitsUpdated.HasValue) return "Updated " + Format.Updated(Snap.LimitsUpdated.Value);
            return Snap == null ? Consts.NoDataText : Consts.NotUpdatedText;
        }

        void Button(HitKind kind, Rectangle rect, bool state)
        {
            Header.Add(new Hit { Rect = rect, Kind = kind, Key = kind.ToString() });
            if (Hovered(kind, kind.ToString())) FillRound(rect, Dpi.S(Consts.ButtonRadius), Pal.Hover);
            DrawGlyph(kind, rect, state);
        }

        // Glyphs are drawn with lines, so they look the same on every Windows version.
        void DrawGlyph(HitKind kind, Rectangle rect, bool state)
        {
            if (!paint) return;
            float cx = rect.X + rect.Width / 2f;
            float cy = rect.Y + rect.Height / 2f;
            float s = Dpi.F(4.5f);
            Color ink = kind == HitKind.Pin && state ? Pal.Accent : Pal.Text;
            using (var pen = new Pen(ink, Dpi.F(1.4f)))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                pen.LineJoin = LineJoin.Round;
                switch (kind)
                {
                    case HitKind.Refresh:
                        g.DrawArc(pen, cx - s, cy - s, 2 * s, 2 * s, -30f, 300f);
                        g.DrawLines(pen, new[] { new PointF(cx, cy - s * 1.6f), new PointF(cx + s * 0.55f, cy - s), new PointF(cx, cy - s * 0.4f) });
                        break;
                    case HitKind.Pin:
                        var head = new RectangleF(cx - s * 0.9f, cy - s, s * 1.8f, s * 0.8f);
                        if (state)
                        {
                            using (var fill = new SolidBrush(ink)) g.FillRectangle(fill, head);
                        }
                        g.DrawRectangle(pen, head.X, head.Y, head.Width, head.Height);
                        g.DrawLine(pen, cx, cy - s * 0.2f, cx, cy + s);
                        break;
                    case HitKind.ToggleAll:
                        float up = cy - s * 0.5f;
                        float down = cy + s * 0.5f;
                        if (state) g.DrawLines(pen, new[] { new PointF(cx - s, down), new PointF(cx, up), new PointF(cx + s, down) });
                        else g.DrawLines(pen, new[] { new PointF(cx - s, up), new PointF(cx, down), new PointF(cx + s, up) });
                        break;
                    case HitKind.Close:
                        g.DrawLine(pen, cx - s, cy - s, cx + s, cy + s);
                        g.DrawLine(pen, cx - s, cy + s, cx + s, cy - s);
                        break;
                }
            }
        }

        int DrawBody()
        {
            int pad = Dpi.S(Consts.Pad);
            int y = Dpi.S(Consts.HeaderTop);
            int rowH = Dpi.S(Consts.RowHeight);
            if (Snap == null)
            {
                Text(Refreshing ? Consts.RefreshingText : Consts.NoDataText, Fonts.Get(9, FontStyle.Regular), Pal.Muted, new Rectangle(pad, y, width - 2 * pad, rowH), Line);
                y += rowH;
            }
            else
            {
                foreach (ProviderLimits p in Ordered())
                {
                    int h = Options.IsExpanded(p.Provider) ? DrawCard(p, y) : DrawRow(p, y);
                    y += h + Dpi.S(Consts.RowGap);
                }
            }
            y += DrawTokens(y);
            return y + Dpi.S(Consts.HeaderTop);
        }

        List<ProviderLimits> Ordered()
        {
            var list = new List<ProviderLimits>(Snap.Limits);
            list.Sort((a, b) => Providers.Rank(a.Provider).CompareTo(Providers.Rank(b.Provider)));
            return list;
        }

        List<string> ProviderIds()
        {
            var ids = new List<string>();
            if (Snap == null) return ids;
            foreach (ProviderLimits p in Ordered()) ids.Add(p.Provider);
            return ids;
        }

        // One compact row: name, bar and percent for the highest fresh window, its label and reset.
        int DrawRow(ProviderLimits p, int top)
        {
            int pad = Dpi.S(Consts.Pad);
            int h = Dpi.S(Consts.RowHeight);
            int lineH = Dpi.S(Consts.RowTopH);
            int inset = Dpi.S(Consts.RowInset);
            var row = new Rectangle(pad, top, width - 2 * pad, h);
            Body.Add(new Hit { Rect = row, Kind = HitKind.Provider, Key = p.Provider });
            if (Hovered(HitKind.Provider, p.Provider)) FillRound(row, Dpi.S(Consts.RowRadius), Pal.Hover);

            int x = row.X + inset;
            Font body = Fonts.Get(9, FontStyle.Regular);
            Font small = Fonts.Get(8, FontStyle.Regular);
            Font bold = Fonts.Get(9, FontStyle.Bold);
            Text(Providers.Short(p.Provider, p.Label), body, Pal.Text, Cell(x, row.Y, Consts.RowNameX, Consts.RowNameW, lineH), Line);

            LimitWindow win = BestWindow(p);
            if (!p.IsOk || win == null)
            {
                Text(Consts.Dash, body, Pal.Muted, Cell(x, row.Y, Consts.RowBarX, Consts.RowBarW, lineH), Line);
                return h;
            }

            int barH = Dpi.S(Consts.WindowBarH);
            Rectangle barCell = Cell(x, row.Y, Consts.RowBarX, Consts.RowBarW, lineH);
            var bar = new Rectangle(barCell.X, row.Y + (lineH - barH) / 2, barCell.Width, barH);
            if (win.Stale)
            {
                Bar(bar, 0, BarLevel.Ok);
                Text(Consts.StaleText, small, Pal.Stale, Cell(x, row.Y, Consts.RowPctX, Consts.RowPctW, lineH), LineRight);
            }
            else
            {
                BarLevel level = Format.Level(win.UsedPercent);
                Bar(bar, win.UsedPercent, level);
                Text(Format.Percent(win.UsedPercent), bold, Pal.Level(level), Cell(x, row.Y, Consts.RowPctX, Consts.RowPctW, lineH), LineRight);
            }
            Text(Format.Reset(win.ResetAt, win.ResetText) ?? "", small, Pal.Muted, Cell(x, row.Y, Consts.RowResetX, Consts.RowResetW, lineH), Line);
            // The window label sits on the second line, under the bar, so long labels are not cut.
            Text(Format.ShortLabel(win.Label), small, Pal.Muted, Cell(x, row.Y + lineH, Consts.RowLabelX, Consts.RowLabelW, h - lineH), Line);
            return h;
        }

        // Expanded provider: a card with its header (click to collapse), every window and any error.
        int DrawCard(ProviderLimits p, int top)
        {
            int pad = Dpi.S(Consts.Pad);
            int cardW = width - 2 * pad;
            int cardH = MeasureHeight(() => CardContent(p, top, cardW));
            var card = new Rectangle(pad, top, cardW, cardH);
            FillRound(card, Dpi.S(Consts.CardRadius), Pal.Card);
            StrokeRound(card, Dpi.S(Consts.CardRadius), Pal.Border);
            return CardContent(p, top, cardW);
        }

        int CardContent(ProviderLimits p, int top, int cardW)
        {
            int pad = Dpi.S(Consts.Pad);
            int inner = Dpi.S(Consts.CardPad);
            int left = pad + inner;
            int cw = cardW - 2 * inner;
            int headH = Dpi.S(Consts.CardHeadH);
            int y = top + inner;
            Font bold = Fonts.Get(9.5f, FontStyle.Bold);
            Font small = Fonts.Get(8, FontStyle.Regular);

            Body.Add(new Hit { Rect = new Rectangle(pad, top, cardW, inner + headH), Kind = HitKind.Provider, Key = p.Provider });
            string name = string.IsNullOrEmpty(p.Label) ? Providers.Short(p.Provider, p.Provider) : p.Label;
            int nameW = TextSize(name, bold).Width;
            Text(name, bold, Pal.Text, new Rectangle(left, y, nameW + Dpi.S(4), headH), Line);
            int bx = left + nameW + Dpi.S(8);
            if (!string.IsNullOrEmpty(p.Plan))
            {
                int badgeW = TextSize(p.Plan, small).Width + Dpi.S(12);
                var badge = new Rectangle(bx, y + Dpi.S(2), badgeW, Dpi.S(16));
                FillRound(badge, Dpi.S(Consts.BadgeRadius), Pal.Hover);
                Text(p.Plan, small, Pal.Muted, badge, LineCenter);
            }
            string age = Format.Age(p.SourceAgeSec);
            if (age != null) Text("Data " + age, small, Pal.Muted, new Rectangle(left, y, cw, headH), LineRight);
            y += headH + Dpi.S(4);

            string message = null;
            if (!string.IsNullOrEmpty(p.Error)) message = p.Error;
            else if (!p.IsOk) message = p.Status == Statuses.Unavailable ? Consts.UnavailableText : Consts.ErrorLoadingText;
            else if (p.Windows.Count == 0) message = Consts.NoWindowsText;
            if (message != null)
            {
                Color color = p.Status == Statuses.Error ? Pal.Crit : Pal.Muted;
                int h = WrappedHeight(message, small, cw, 3);
                DrawWrapped(message, small, color, new Rectangle(left, y, cw, h));
                y += h + Dpi.S(4);
            }

            foreach (LimitWindow w in p.Windows) y += WindowBlock(w, left, y, cw);
            return (y + inner) - top;
        }

        // One window: label and percent, bar, then detail and reset. Stale windows show "stale", not 0%.
        int WindowBlock(LimitWindow w, int left, int top, int cw)
        {
            int y = top;
            Font body = Fonts.Get(9, FontStyle.Regular);
            Font bold = Fonts.Get(9, FontStyle.Bold);
            Font small = Fonts.Get(8, FontStyle.Regular);
            int rowH = Dpi.S(Consts.WindowRowH);
            int barH = Dpi.S(Consts.WindowBarH);
            int metaH = Dpi.S(Consts.WindowMetaH);
            string label = string.IsNullOrEmpty(w.Label) ? (w.Id ?? "Window") : w.Label;
            BarLevel level = Format.Level(w.UsedPercent);
            string value = w.Stale ? Consts.StaleText : Format.Percent(w.UsedPercent);
            Color valueColor = w.Stale ? Pal.Stale : Pal.Level(level);
            int valueW = TextSize(value, bold).Width + Dpi.S(4);
            Text(label, body, Pal.Text, new Rectangle(left, y, Math.Max(0, cw - valueW - Dpi.S(6)), rowH), Line);
            Text(value, bold, valueColor, new Rectangle(left + cw - valueW, y, valueW, rowH), LineRight);
            y += rowH;

            Bar(new Rectangle(left, y + Dpi.S(2), cw, barH), w.Stale ? 0 : w.UsedPercent, level);
            y += barH + Dpi.S(7);

            string reset = Format.Reset(w.ResetAt, w.ResetText);
            string resetText = reset == null ? "" : "Resets " + reset;
            int resetW = reset == null ? 0 : TextSize(resetText, small).Width + Dpi.S(4);
            Text(w.Detail ?? "", small, Pal.Muted, new Rectangle(left, y, Math.Max(0, cw - resetW - Dpi.S(6)), metaH), Line);
            Text(resetText, small, Pal.Muted, new Rectangle(left + cw - resetW, y, resetW, metaH), LineRight);
            y += metaH + Dpi.S(6);
            return y - top;
        }

        // The "Tokens & estimated cost" section: collapsible, closed by default.
        int DrawTokens(int top)
        {
            int pad = Dpi.S(Consts.Pad);
            int headH = Dpi.S(Consts.TokenHeaderH);
            var head = new Rectangle(pad, top, width - 2 * pad, headH);
            Body.Add(new Hit { Rect = head, Kind = HitKind.Tokens, Key = "tokens" });
            if (Hovered(HitKind.Tokens, "tokens")) FillRound(head, Dpi.S(Consts.RowRadius), Pal.Hover);

            // Two lines: the title, then the summary (today's tokens and cost) in muted text.
            bool open = Options.TokensOpen;
            int titleH = Dpi.S(20);
            int titleY = head.Y + Dpi.S(3);
            int textX = head.X + Dpi.S(24);
            int textW = Math.Max(0, head.Width - Dpi.S(32));
            DrawChevron(new Rectangle(head.X + Dpi.S(8), titleY + (titleH - Dpi.S(8)) / 2, Dpi.S(9), Dpi.S(8)), open);
            Text(Consts.TokensTitle, Fonts.Get(9, FontStyle.Bold), Pal.Text, new Rectangle(textX, titleY, textW, titleH), Line);
            Text(TokensMeta(), Fonts.Get(8, FontStyle.Regular), Pal.Muted, new Rectangle(textX, titleY + titleH, textW, Dpi.S(16)), Line);

            int height = headH;
            if (open)
            {
                int cardTop = top + headH + Dpi.S(3);
                int cardW = width - 2 * pad;
                int cardH = MeasureHeight(() => TokensContent(cardTop, cardW));
                var card = new Rectangle(pad, cardTop, cardW, cardH);
                FillRound(card, Dpi.S(Consts.CardRadius), Pal.Card);
                StrokeRound(card, Dpi.S(Consts.CardRadius), Pal.Border);
                TokensContent(cardTop, cardW);
                height += Dpi.S(3) + cardH;
            }
            return height + Dpi.S(4);
        }

        int TokensContent(int top, int cardW)
        {
            int pad = Dpi.S(Consts.Pad);
            int inner = Dpi.S(Consts.CardPad);
            int left = pad + inner;
            int cw = cardW - 2 * inner;
            int y = top + inner;
            Font small = Fonts.Get(8, FontStyle.Regular);
            Font tiny = Fonts.Get(7.5f, FontStyle.Regular);

            if (Snap == null || !Snap.HasTokens)
            {
                string text = Refreshing ? Consts.ScanningTokensText : Consts.NoTokensText;
                int h = WrappedHeight(text, small, cw, 2);
                DrawWrapped(text, small, Pal.Muted, new Rectangle(left, y, cw, h));
                return (y + h + inner) - top;
            }

            bool anyUnpriced = (Snap.Today != null && Snap.Today.Totals.HasUnpriced)
                || (Snap.Last7d != null && Snap.Last7d.Totals.HasUnpriced);
            string note = Consts.CostNote + " (read " + Format.Plain(Snap.CacheReadRate) + "\u00D7, write "
                + Format.Plain(Snap.CacheWriteRate) + "\u00D7" + Consts.CostNoteUnverified;
            if (anyUnpriced) note += Consts.UnpricedNote;
            int noteH = WrappedHeight(note, tiny, cw, 6);
            DrawWrapped(note, tiny, Pal.Muted, new Rectangle(left, y, cw, noteH));
            y += noteH + Dpi.S(6);

            y += TokenWindowBlock("Today", Snap.Today, left, y, cw);
            y += TokenWindowBlock("Last 7 days", Snap.Last7d, left, y + Dpi.S(6), cw);
            return (y + inner) - top;
        }

        int TokenWindowBlock(string title, TokenWindow win, int left, int top, int cw)
        {
            if (win == null) return 0;
            int y = top;
            int rowH = Dpi.S(Consts.TokenRowH);
            int modelH = Dpi.S(Consts.TokenModelH);
            int valueW = Dpi.S(Consts.TokenValueW);
            int costW = Dpi.S(Consts.TokenCostW);
            int nameW = Math.Max(0, cw - valueW - costW);
            int valueX = left + nameW;
            int costX = valueX + valueW;
            Font bold = Fonts.Get(8.5f, FontStyle.Bold);
            Font regular = Fonts.Get(8.5f, FontStyle.Regular);
            Font small = Fonts.Get(8, FontStyle.Regular);
            Font tiny = Fonts.Get(7.5f, FontStyle.Regular);

            Text(title, bold, Pal.Text, new Rectangle(left, y, nameW, rowH), Line);
            Text("Tokens", tiny, Pal.Muted, new Rectangle(valueX, y, valueW, rowH), LineRight);
            Text("Est.", tiny, Pal.Muted, new Rectangle(costX, y, costW, rowH), LineRight);
            y += rowH;

            foreach (ProviderTokens p in win.Providers)
            {
                bool ok = p.Status == Statuses.Ok;
                Text(string.IsNullOrEmpty(p.Label) ? p.Provider : p.Label, regular, Pal.Text, new Rectangle(left, y, nameW, rowH), Line);
                if (ok)
                {
                    Text(Format.Tokens(p.Totals.Total), small, Pal.Text, new Rectangle(valueX, y, valueW, rowH), LineRight);
                    Text(CostCell(p.Totals), small, Pal.Text, new Rectangle(costX, y, costW, rowH), LineRight);
                }
                y += rowH;

                if (!ok)
                {
                    string reason = p.Note ?? p.Error
                        ?? (p.Status == Statuses.Unavailable ? Consts.NoTokenDataText : Consts.TokenErrorText);
                    y += NoteLine(reason, left, y, cw, tiny);
                }
                else if (p.ByModel.Count == 0)
                {
                    y += NoteLine(p.Note ?? Consts.NoUsageText, left, y, cw, tiny);
                }
                else
                {
                    int indent = Dpi.S(Consts.TokenIndent);
                    foreach (ModelUsage m in p.ByModel)
                    {
                        Text(m.Model, small, Pal.Muted, new Rectangle(left + indent, y, Math.Max(0, nameW - indent), modelH), Line);
                        Text(Format.Tokens(m.Totals.Total), small, Pal.Muted, new Rectangle(valueX, y, valueW, modelH), LineRight);
                        Text(Format.Cost(m.Totals.Cost), small, Pal.Muted, new Rectangle(costX, y, costW, modelH), LineRight);
                        y += modelH;
                    }
                    if (p.Note != null) y += NoteLine(p.Note, left, y, cw, tiny);
                }
            }

            string completeness = Completeness(win);
            string totalLabel = completeness == "unavailable" ? "Total (unavailable)"
                : completeness == "incomplete" ? "Total (incomplete)" : "Total";
            string totalTokens = completeness == "unavailable" ? Consts.Dash : Format.Tokens(win.Totals.Total);
            string totalCost = completeness == "unavailable" ? "" : CostCell(win.Totals);
            y += Dpi.S(2);
            FillRect(new Rectangle(left, y, cw, 1), Pal.Separator);
            y += Dpi.S(3);
            Text(totalLabel, bold, Pal.Text, new Rectangle(left, y, nameW, rowH), Line);
            Text(totalTokens, bold, Pal.Text, new Rectangle(valueX, y, valueW, rowH), LineRight);
            Text(totalCost, bold, Pal.Text, new Rectangle(costX, y, costW, rowH), LineRight);
            y += rowH;
            return y - top;
        }

        // A wrapped note under a provider or window, indented.
        int NoteLine(string text, int left, int top, int cw, Font font)
        {
            int indent = Dpi.S(Consts.TokenIndent);
            int w = Math.Max(0, cw - indent);
            int h = WrappedHeight(text, font, w, 3);
            DrawWrapped(text, font, Pal.Muted, new Rectangle(left + indent, top, w, h));
            return h;
        }

        string TokensMeta()
        {
            if (Snap == null || Snap.Today == null) return Refreshing ? Consts.ScanningText : "";
            TokenWindow today = Snap.Today;
            string completeness = Completeness(today);
            if (completeness == "unavailable") return "Today: unavailable";
            string tokens = Format.Tokens(today.Totals.Total);
            string cost = CostCell(today.Totals);
            string suffix = completeness == "incomplete" ? " (incomplete)" : "";
            return cost.Length > 0 ? "Today: " + tokens + Consts.Sep + cost + suffix : "Today: " + tokens + suffix;
        }

        // "complete", "incomplete" (a provider is missing) or "unavailable" (none is ok), as the webview.
        static string Completeness(TokenWindow win)
        {
            bool hasOk = false;
            bool hasMissing = false;
            foreach (ProviderTokens p in win.Providers)
            {
                if (p.Status == Statuses.Ok) hasOk = true;
                else if (!(p.Provider == Providers.Antigravity && p.Status == Statuses.Unavailable)) hasMissing = true;
            }
            if (!hasOk) return "unavailable";
            return hasMissing ? "incomplete" : "complete";
        }

        static string CostCell(TokenTotals t)
        {
            if (t == null) return "";
            string text = Format.Cost(t.Cost);
            if (text.Length == 0) return "";
            return t.HasUnpriced ? text + "*" : text;
        }

        void DrawScrollbar(int viewportHeight)
        {
            if (!paint || viewportHeight <= 0 || BodyHeight <= viewportHeight) return;
            int barW = Dpi.S(Consts.ScrollbarW);
            int x = width - barW - Dpi.S(4);
            int maxScroll = BodyHeight - viewportHeight;
            int thumb = Math.Max(Dpi.S(Consts.ScrollbarMinThumb), (int)((long)viewportHeight * viewportHeight / BodyHeight));
            int travel = Math.Max(0, viewportHeight - thumb);
            int shown = Math.Min(scroll, maxScroll);
            int thumbY = HeaderHeight + (maxScroll > 0 ? (int)((long)shown * travel / maxScroll) : 0);
            using (GraphicsPath path = Shapes.RoundRect(new RectangleF(x, thumbY, barW, thumb), barW / 2f))
            using (var brush = new SolidBrush(Pal.Muted))
            {
                g.FillPath(brush, path);
            }
        }

        void DrawChevron(Rectangle rect, bool down)
        {
            if (!paint) return;
            Rectangle a = Abs(rect);
            float cx = a.X + a.Width / 2f;
            float cy = a.Y + a.Height / 2f;
            float s = a.Width / 2f;
            float t = a.Height / 2f;
            PointF[] points = down
                ? new[] { new PointF(cx - s, cy - t / 2), new PointF(cx + s, cy - t / 2), new PointF(cx, cy + t / 2) }
                : new[] { new PointF(cx - s / 2, cy - t), new PointF(cx + s / 2, cy), new PointF(cx - s / 2, cy + t) };
            using (var brush = new SolidBrush(Pal.Muted))
            {
                g.FillPolygon(brush, points);
            }
        }

        void Bar(Rectangle rect, double percent, BarLevel level)
        {
            FillRound(rect, rect.Height / 2, Pal.Track);
            int fill = (int)Math.Round(rect.Width * Format.Clamp(percent) / 100.0);
            if (fill > 0) FillRound(new Rectangle(rect.X, rect.Y, Math.Min(fill, rect.Width), rect.Height), rect.Height / 2, Pal.Level(level));
        }

        static Rectangle Cell(int x, int y, int dx, int w, int h)
        {
            return new Rectangle(x + Dpi.S(dx), y, Dpi.S(w), h);
        }

        static LimitWindow BestWindow(ProviderLimits p)
        {
            LimitWindow best = null;
            LimitWindow stale = null;
            foreach (LimitWindow w in p.Windows)
            {
                if (w.Stale)
                {
                    if (stale == null) stale = w;
                    continue;
                }
                if (best == null || w.UsedPercent > best.UsedPercent) best = w;
            }
            return best ?? stale;
        }

        // Runs a drawing step with painting off to learn its height, and drops the hits it recorded.
        int MeasureHeight(Func<int> step)
        {
            bool saved = paint;
            int mark = Body.Count;
            paint = false;
            int h = step();
            paint = saved;
            Body.RemoveRange(mark, Body.Count - mark);
            return h;
        }

        bool Hovered(HitKind kind, string key)
        {
            return HoverKind.HasValue && HoverKind.Value == kind && HoverKey == key;
        }

        Rectangle Abs(Rectangle r)
        {
            return new Rectangle(r.X, r.Y + offsetY, r.Width, r.Height);
        }

        void Text(string text, Font font, Color color, Rectangle rect, TextFormatFlags flags)
        {
            if (!paint || string.IsNullOrEmpty(text) || rect.Width <= 0 || rect.Height <= 0) return;
            TextRenderer.DrawText(g, text, font, Abs(rect), color, flags);
        }

        static Size TextSize(string text, Font font)
        {
            return TextRenderer.MeasureText(text ?? "", font, new Size(int.MaxValue, int.MaxValue), Line);
        }

        static StringFormat WrapFormat()
        {
            var format = new StringFormat();
            format.Trimming = StringTrimming.EllipsisWord;
            return format;
        }

        int WrappedHeight(string text, Font font, int w, int maxLines)
        {
            if (string.IsNullOrEmpty(text) || w <= 0) return 0;
            using (StringFormat format = WrapFormat())
            {
                SizeF size = g.MeasureString(text, font, w, format);
                int lineH = (int)Math.Ceiling(font.GetHeight(g));
                return Math.Min((int)Math.Ceiling(size.Height), lineH * maxLines);
            }
        }

        void DrawWrapped(string text, Font font, Color color, Rectangle rect)
        {
            if (!paint || string.IsNullOrEmpty(text) || rect.Width <= 0 || rect.Height <= 0) return;
            Rectangle a = Abs(rect);
            using (StringFormat format = WrapFormat())
            using (var brush = new SolidBrush(color))
            {
                g.DrawString(text, font, brush, new RectangleF(a.X, a.Y, rect.Width, rect.Height), format);
            }
        }

        void FillRect(Rectangle rect, Color color)
        {
            if (!paint || rect.Width <= 0 || rect.Height <= 0) return;
            using (var brush = new SolidBrush(color))
            {
                g.FillRectangle(brush, Abs(rect));
            }
        }

        void FillRound(Rectangle rect, int radius, Color color)
        {
            if (!paint || rect.Width <= 0 || rect.Height <= 0) return;
            using (GraphicsPath path = Shapes.RoundRect(Abs(rect), radius))
            using (var brush = new SolidBrush(color))
            {
                g.FillPath(brush, path);
            }
        }

        void StrokeRound(Rectangle rect, int radius, Color color)
        {
            if (!paint || rect.Width <= 1 || rect.Height <= 1) return;
            Rectangle a = Abs(rect);
            var box = new RectangleF(a.X + 0.5f, a.Y + 0.5f, rect.Width - 1, rect.Height - 1);
            using (GraphicsPath path = Shapes.RoundRect(box, radius))
            using (var pen = new Pen(color, 1f))
            {
                g.DrawPath(pen, path);
            }
        }
    }

    // A form that reports when a user move has finished (the move loop ends with WM_EXITSIZEMOVE).
    internal class MovableForm : Form
    {
        public event EventHandler MoveEnded;

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == Consts.WmExitSizeMove && MoveEnded != null) MoveEnded(this, EventArgs.Empty);
        }
    }

    // The popup's only child: paints the renderer and handles hover, click, wheel and drag.
    internal sealed class PopupCanvas : Control
    {
        public PopupRenderer Renderer;
        public int Scroll;
        public event Action<Hit> Activated;

        Point downPoint;
        Hit downHit;
        bool pressed;
        bool dragging;
        readonly ToolTip tips = new ToolTip { InitialDelay = 400, ReshowDelay = 100, AutoPopDelay = 8000, ShowAlways = true };

        public PopupCanvas()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint
                | ControlStyles.ResizeRedraw | ControlStyles.Selectable, true);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) tips.Dispose();
            base.Dispose(disposing);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.Clear(Renderer.Pal.Back);
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            int viewport = Math.Max(0, ClientSize.Height - Renderer.HeaderHeight);
            Renderer.Draw(e.Graphics, true, ClientSize.Width, Scroll, viewport);
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            base.OnMouseEnter(e);
            Focus();
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            SetHover(null);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Left) return;
            pressed = true;
            dragging = false;
            downPoint = e.Location;
            downHit = Renderer.HitTest(e.Location, Scroll);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (pressed && !dragging && e.Button == MouseButtons.Left && PastDragThreshold(e.Location) && !IsButton(downHit))
            {
                // Buttons do not drag; the header and the background move the popup natively.
                dragging = true;
                StartWindowDrag();
                dragging = false;
                pressed = false;
                return;
            }
            Hit hit = Renderer.HitTest(e.Location, Scroll);
            Cursor = hit != null ? Cursors.Hand : Cursors.Default;
            SetHover(hit);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (e.Button != MouseButtons.Left) return;
            bool clicked = pressed && !dragging;
            pressed = false;
            if (!clicked) return;
            Hit hit = Renderer.HitTest(e.Location, Scroll);
            if (hit != null && downHit != null && hit.Kind == downHit.Kind && hit.Key == downHit.Key && Activated != null)
                Activated(hit);
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            base.OnMouseWheel(e);
            int total = Renderer.HeaderHeight + Renderer.BodyHeight;
            int maxScroll = Math.Max(0, total - ClientSize.Height);
            int next = Scroll - e.Delta * Dpi.S(Consts.ScrollStep) / 120;
            next = Math.Max(0, Math.Min(next, maxScroll));
            if (next != Scroll)
            {
                Scroll = next;
                Invalidate();
            }
        }

        bool PastDragThreshold(Point now)
        {
            int dx = now.X - downPoint.X;
            int dy = now.Y - downPoint.Y;
            int limit = Dpi.S(Consts.DragThreshold);
            return dx * dx + dy * dy > limit * limit;
        }

        static bool IsButton(Hit hit)
        {
            return hit != null && (hit.Kind == HitKind.Refresh || hit.Kind == HitKind.Pin
                || hit.Kind == HitKind.ToggleAll || hit.Kind == HitKind.Close);
        }

        void StartWindowDrag()
        {
            Form form = FindForm();
            if (form == null) return;
            Native.ReleaseCapture();
            Native.SendMessage(form.Handle, Consts.WmNcLButtonDown, new IntPtr(Consts.HtCaption), IntPtr.Zero);
        }

        void SetHover(Hit hit)
        {
            HitKind? kind = hit == null ? (HitKind?)null : hit.Kind;
            string key = hit == null ? null : hit.Key;
            if (Renderer.HoverKind == kind && Renderer.HoverKey == key) return;
            Renderer.HoverKind = kind;
            Renderer.HoverKey = key;
            tips.SetToolTip(this, TipFor(hit));
            Invalidate();
        }

        string TipFor(Hit hit)
        {
            if (hit == null) return null;
            switch (hit.Kind)
            {
                case HitKind.Refresh: return "Refresh now";
                case HitKind.Pin: return Renderer.Options.Pinned ? "Unpin (hide when focus is lost)" : "Pin on screen";
                case HitKind.ToggleAll: return "Expand or collapse all";
                case HitKind.Close: return "Close";
                case HitKind.Provider: return "Expand or collapse this provider";
                case HitKind.Tokens: return "Show or hide token details";
            }
            return null;
        }
    }

    // The popup window: borderless, rounded, topmost, no taskbar button. Unpinned, it hides when it
    // loses focus and on Escape. Pinned, it stays until its Close button or the tray menu hides it.
    internal sealed class PopupForm : MovableForm
    {
        readonly Settings options;
        public readonly PopupCanvas Canvas = new PopupCanvas();
        public readonly PopupRenderer Renderer = new PopupRenderer();

        // When an unpinned popup last hid itself on losing focus (the tray click guard reads this).
        public int LastHiddenTick;

        public event EventHandler PositionChanged;

        public PopupForm(Settings settings)
        {
            options = settings;
            Renderer.Options = settings;
            Canvas.Renderer = Renderer;
            Canvas.Dock = DockStyle.Fill;
            Text = "Agent Usage";
            FormBorderStyle = FormBorderStyle.None;
            ControlBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            KeyPreview = true;
            Controls.Add(Canvas);
            MoveEnded += delegate { RaisePositionChanged(); };
        }

        // Fresh content from the fetch (or the cached file): repaint and resize.
        public void SetData(Snapshot snap, string error, bool refreshing)
        {
            Renderer.Snap = snap;
            Renderer.Error = error;
            Renderer.Refreshing = refreshing;
            Renderer.Pal = Palette.For(Theme.IsLight());
            BackColor = Renderer.Pal.Back;
            Relayout();
        }

        public void ShowPopup()
        {
            Relayout();
            if (!Visible) Show();
            Activate();
            Canvas.Focus();
        }

        public void HidePopup()
        {
            if (Visible) Hide();
        }

        // Sizes the window to its content, up to 85% of the working area. When the height changes,
        // the edge nearest the screen edge stays put, so the popup grows inward.
        public void Relayout()
        {
            int width = Dpi.S(Consts.PopupWidth);
            int total = Renderer.Measure(width);
            Rectangle area = Visible ? Screen.FromRectangle(Bounds).WorkingArea : Screen.PrimaryScreen.WorkingArea;
            int maxHeight = (int)Math.Floor(area.Height * Consts.MaxHeightFraction);
            int height = Math.Max(1, Math.Min(total, maxHeight));
            Canvas.Scroll = Math.Max(0, Math.Min(Canvas.Scroll, total - height));

            Point place;
            if (Visible)
            {
                Rectangle current = Bounds;
                bool anchorBottom = (area.Bottom - current.Bottom) <= (current.Top - area.Top);
                place = new Point(current.X, anchorBottom ? current.Bottom - height : current.Top);
            }
            else if (options.Pinned && options.X.HasValue && options.Y.HasValue)
            {
                Rectangle saved = ClampToScreen(new Rectangle(options.X.Value, options.Y.Value, width, height));
                place = saved.Location;
                area = Screen.FromRectangle(saved).WorkingArea;
            }
            else
            {
                // Above the tray: the bottom-right corner of the working area.
                int margin = Dpi.S(Consts.EdgeMargin);
                place = new Point(area.Right - width - margin, area.Bottom - height - margin);
            }
            place.Y = Math.Max(area.Top, Math.Min(place.Y, area.Bottom - height));

            bool moved = Visible && (Bounds.Location != place || Bounds.Height != height);
            SetBounds(place.X, place.Y, width, height);
            ApplyRegion(width, height);
            Canvas.Invalidate();
            if (moved) RaisePositionChanged();
        }

        protected override void OnDeactivate(EventArgs e)
        {
            base.OnDeactivate(e);
            if (!options.Pinned && Visible)
            {
                LastHiddenTick = Environment.TickCount;
                Hide();
            }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (e.KeyCode == Keys.Escape && !options.Pinned)
            {
                Hide();
                e.Handled = true;
            }
        }

        void ApplyRegion(int w, int h)
        {
            using (GraphicsPath path = Shapes.RoundRect(new RectangleF(0, 0, w, h), Dpi.F(Consts.PopupCorner)))
            {
                System.Drawing.Region old = Region;
                Region = new System.Drawing.Region(path);
                if (old != null) old.Dispose();
            }
        }

        void RaisePositionChanged()
        {
            EventHandler handler = PositionChanged;
            if (handler != null) handler(this, EventArgs.Empty);
        }

        // The rectangle moved onto the screen it overlaps most (or the nearest one).
        static Rectangle ClampToScreen(Rectangle r)
        {
            Rectangle area = Screen.FromRectangle(r).WorkingArea;
            int x = Math.Max(area.Left, Math.Min(r.X, area.Right - r.Width));
            int y = Math.Max(area.Top, Math.Min(r.Y, area.Bottom - r.Height));
            return new Rectangle(x, y, r.Width, r.Height);
        }
    }

    // The tray icon, its menu and the refresh cycle. The fetch runs on a worker thread and posts its
    // results back to the UI thread; nothing else blocks.
    internal sealed class TrayApp : ApplicationContext
    {
        readonly Settings settings;
        readonly PopupForm popup;
        readonly NotifyIcon tray;
        readonly ContextMenuStrip menu;
        readonly ToolStripMenuItem pinItem;
        readonly ToolStripMenuItem expandItem;
        readonly ToolStripMenuItem startupItem;
        readonly System.Windows.Forms.Timer timer;
        Snapshot snapshot;
        string limitsError;
        string tokensError;
        bool refreshing;
        IntPtr iconHandle = IntPtr.Zero;

        public TrayApp(Settings loaded)
        {
            settings = loaded;
            popup = new PopupForm(settings);
            IntPtr handle = popup.Handle; // creates the handle, so worker threads can post to the UI thread
            popup.Canvas.Activated += OnActivated;
            popup.PositionChanged += delegate { SavePosition(); };

            menu = new ContextMenuStrip();
            pinItem = new ToolStripMenuItem("Pin on screen", null, delegate { SetPinned(!settings.Pinned); });
            expandItem = new ToolStripMenuItem("Expand details", null, delegate { ToggleAll(); });
            startupItem = new ToolStripMenuItem("Start with Windows", null, delegate { Startup.SetEnabled(!Startup.IsEnabled()); UpdateMenu(); });
            menu.Items.AddRange(new ToolStripItem[]
            {
                new ToolStripMenuItem("Show/Hide", null, delegate { TogglePopup(); }),
                pinItem,
                expandItem,
                new ToolStripMenuItem("Refresh now", null, delegate { StartRefresh(); }),
                startupItem,
                new ToolStripSeparator(),
                new ToolStripMenuItem("Quit", null, delegate { Quit(); }),
            });
            menu.Opening += delegate { UpdateMenu(); };

            LoadCached();
            tray = new NotifyIcon();
            tray.ContextMenuStrip = menu;
            tray.MouseClick += OnTrayClick;
            UpdateIcon();
            UpdateTooltip();
            tray.Visible = true;

            timer = new System.Windows.Forms.Timer();
            timer.Tick += delegate { StartRefresh(); };
            ApplyTimer();

            UpdateMenu();
            RenderPopup();
            if (settings.Pinned) popup.ShowPopup(); // a pinned popup is shown again at start
            StartRefresh();
        }

        // Called by the listener thread when the program is started a second time.
        public void RequestShow()
        {
            Post(delegate { ShowFromSignal(); });
        }

        // The last snapshot on disk, shown at once while the first fetch runs.
        void LoadCached()
        {
            try
            {
                string path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), Consts.SnapshotFolder, Consts.SnapshotFile);
                if (!File.Exists(path)) return;
                Snapshot cached = SnapshotReader.Parse(File.ReadAllText(path, Encoding.UTF8));
                if (cached != null) snapshot = cached;
            }
            catch (Exception)
            {
            }
        }

        void ApplyTimer()
        {
            timer.Stop();
            timer.Interval = settings.RefreshMinutes * 60 * 1000;
            timer.Start();
        }

        // One refresh at a time: the limits (fast), then the limits with the token scan.
        void StartRefresh()
        {
            if (refreshing) return;
            refreshing = true;
            limitsError = null;
            tokensError = null;
            RenderPopup();
            string script = settings.ResolvedScriptPath();
            ThreadPool.QueueUserWorkItem(delegate { RunSteps(script); });
        }

        void RunSteps(string script)
        {
            FetchResult limits = SafeRun(script, false);
            Post(delegate { ApplyStep(limits, false); });
            FetchResult tokens = SafeRun(script, true);
            Post(delegate { ApplyStep(tokens, true); });
            Post(delegate { FinishRefresh(); });
        }

        // An unexpected exception becomes a failed step, so the refresh always finishes.
        static FetchResult SafeRun(string script, bool withTokens)
        {
            try
            {
                return UsageRunner.Run(script, withTokens);
            }
            catch (Exception ex)
            {
                return new FetchResult { Error = ex.Message };
            }
        }

        // A failed step keeps the last good data and shows its reason.
        void ApplyStep(FetchResult result, bool tokensStep)
        {
            string failure = null;
            if (result.Root == null)
            {
                failure = Consts.RefreshFailed + (result.Error ?? "no usage data");
            }
            else
            {
                Snapshot fresh = SnapshotReader.Read(result.Root);
                if (fresh == null)
                {
                    failure = Consts.RefreshFailed + "the script printed no usage data";
                }
                else
                {
                    // A step without tokens keeps the tokens already shown.
                    if (snapshot != null && !fresh.HasTokens)
                    {
                        fresh.Today = snapshot.Today;
                        fresh.Last7d = snapshot.Last7d;
                    }
                    snapshot = fresh;
                }
            }
            if (tokensStep) tokensError = failure;
            else limitsError = failure;
            UpdateIcon();
            UpdateTooltip();
            RenderPopup();
        }

        void FinishRefresh()
        {
            refreshing = false;
            RenderPopup();
        }

        void RenderPopup()
        {
            popup.SetData(snapshot, limitsError ?? tokensError, refreshing);
        }

        // Ids of the providers in the popup, in order (the defaults before the first snapshot).
        IList<string> ProviderIds()
        {
            var ids = new List<string>();
            if (snapshot == null)
            {
                ids.AddRange(Providers.Order);
                return ids;
            }
            foreach (ProviderLimits p in snapshot.Limits) ids.Add(p.Provider);
            return ids;
        }

        void OnActivated(Hit hit)
        {
            switch (hit.Kind)
            {
                case HitKind.Refresh:
                    StartRefresh();
                    break;
                case HitKind.Pin:
                    SetPinned(!settings.Pinned);
                    break;
                case HitKind.ToggleAll:
                    ToggleAll();
                    break;
                case HitKind.Close:
                    popup.HidePopup();
                    break;
                case HitKind.Provider:
                    settings.ToggleProvider(hit.Key, ProviderIds());
                    settings.Save();
                    RenderPopup();
                    UpdateMenu();
                    break;
                case HitKind.Tokens:
                    settings.TokensOpen = !settings.TokensOpen;
                    settings.Save();
                    RenderPopup();
                    break;
            }
        }

        void ToggleAll()
        {
            settings.ToggleAll(ProviderIds());
            settings.Save();
            RenderPopup();
            UpdateMenu();
        }

        void SetPinned(bool value)
        {
            settings.Pinned = value;
            SavePosition();
            settings.Save();
            RenderPopup();
            UpdateMenu();
        }

        // A pinned popup remembers where it is. Called when it moves, changes height or gets pinned.
        void SavePosition()
        {
            if (!settings.Pinned || !popup.Visible) return;
            settings.X = popup.Location.X;
            settings.Y = popup.Location.Y;
            settings.Save();
        }

        void OnTrayClick(object sender, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left) TogglePopup();
        }

        void TogglePopup()
        {
            if (popup.Visible)
            {
                popup.HidePopup();
                return;
            }
            // The click that hid an unpinned popup (focus moved to the tray) must not show it again.
            if (Environment.TickCount - popup.LastHiddenTick < Consts.TrayClickGuardMs) return;
            popup.ShowPopup();
        }

        void ShowFromSignal()
        {
            if (popup.Visible) popup.Activate();
            else popup.ShowPopup();
        }

        void UpdateMenu()
        {
            pinItem.Checked = settings.Pinned;
            expandItem.Checked = settings.AllExpanded(ProviderIds());
            startupItem.Checked = Startup.IsEnabled();
        }

        void UpdateIcon()
        {
            IntPtr handle;
            Icon icon = TrayIcon.Create(TooltipText.Highest(snapshot), out handle);
            tray.Icon = icon;
            if (iconHandle != IntPtr.Zero) Native.DestroyIcon(iconHandle);
            iconHandle = handle;
        }

        void UpdateTooltip()
        {
            tray.Text = TooltipText.Build(snapshot);
        }

        // Runs an action on the UI thread. Nothing happens after the popup has been disposed.
        void Post(Action action)
        {
            try
            {
                if (!popup.IsDisposed && popup.IsHandleCreated) popup.BeginInvoke(action);
            }
            catch (Exception)
            {
            }
        }

        void Quit()
        {
            timer.Stop();
            UsageRunner.StopRunning();
            if (settings.Pinned) SavePosition();
            settings.Save();
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
            popup.Dispose();
            if (iconHandle != IntPtr.Zero)
            {
                Native.DestroyIcon(iconHandle);
                iconHandle = IntPtr.Zero;
            }
            ExitThread();
        }
    }

    // --selftest: one --full fetch. Prints the script's exit code and the provider count. Shows nothing.
    internal static class SelfTest
    {
        public static int Run()
        {
            Native.AttachConsole(-1);
            Settings settings = Settings.Load();
            FetchResult result = UsageRunner.Run(settings.ResolvedScriptPath(), false);
            Snapshot snap = result.Root == null ? null : SnapshotReader.Read(result.Root);
            int providers = snap == null ? 0 : snap.Limits.Count;
            Console.WriteLine("selftest exit=" + result.ExitCode + " providers=" + providers);
            if (result.Error != null) Console.Error.WriteLine("selftest: " + result.Error);
            return snap != null && result.Error == null ? 0 : 1;
        }
    }

    // --render <out.png> --from <snapshot.json> [--expanded] [--tokens-open] [--light|--dark]
    // Paints the popup at full height with the same code as the window. No window, tray or settings.
    internal static class RenderTool
    {
        public static int Run(string[] args)
        {
            Native.AttachConsole(-1);
            string output = null;
            string from = null;
            bool expanded = false;
            bool tokensOpen = false;
            bool? light = null;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--render" && i + 1 < args.Length) output = args[++i];
                else if (a == "--from" && i + 1 < args.Length) from = args[++i];
                else if (a == "--expanded") expanded = true;
                else if (a == "--tokens-open") tokensOpen = true;
                else if (a == "--light") light = true;
                else if (a == "--dark") light = false;
            }
            if (output == null || from == null)
            {
                Console.Error.WriteLine("usage: --render <out.png> --from <snapshot.json> [--expanded] [--tokens-open] [--light|--dark]");
                return 2;
            }

            try
            {
                Snapshot snap = SnapshotReader.Parse(File.ReadAllText(from, Encoding.UTF8));
                if (snap == null)
                {
                    Console.Error.WriteLine("render: not a usage snapshot: " + from);
                    return 1;
                }
                var renderer = new PopupRenderer();
                renderer.Options = new Settings { Expanded = expanded, TokensOpen = tokensOpen };
                renderer.Snap = snap;
                renderer.Pal = Palette.For(light ?? Theme.IsLight());
                int width = Dpi.S(Consts.PopupWidth);
                int total = renderer.Measure(width);
                // An opaque bitmap: GDI text on an alpha bitmap comes out fringed.
                using (var bitmap = new Bitmap(width, total, PixelFormat.Format32bppRgb))
                using (Graphics g = Graphics.FromImage(bitmap))
                {
                    g.Clear(renderer.Pal.Back);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    renderer.Draw(g, true, width, 0, renderer.BodyHeight);
                    bitmap.Save(output, ImageFormat.Png);
                }
                Console.WriteLine(Path.GetFullPath(output));
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("render: " + ex.Message);
                return 1;
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            Native.SetProcessDPIAware();
            Dpi.Init();
            if (args.Length > 0 && args[0] == "--selftest") return SelfTest.Run();
            if (Array.IndexOf(args, "--render") >= 0) return RenderTool.Run(args);
            return RunTray();
        }

        static int RunTray()
        {
            bool created;
            using (var mutex = new Mutex(true, Consts.MutexName, out created))
            {
                if (!created)
                {
                    SignalRunning();
                    return 0;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                try
                {
                    var tray = new TrayApp(Settings.Load());
                    using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, Consts.ShowEventName))
                    {
                        StartShowListener(show, tray);
                        Application.Run(tray);
                    }
                }
                catch (Exception ex)
                {
                    MessageBox.Show("Agent Usage could not start: " + ex.Message, "Agent Usage",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
                return 0;
            }
        }

        // A second start only signals the running instance, which shows its popup.
        static void SignalRunning()
        {
            try
            {
                using (EventWaitHandle show = EventWaitHandle.OpenExisting(Consts.ShowEventName))
                {
                    show.Set();
                }
            }
            catch (Exception)
            {
            }
        }

        static void StartShowListener(EventWaitHandle show, TrayApp tray)
        {
            var listener = new Thread(delegate()
            {
                try
                {
                    while (true)
                    {
                        show.WaitOne();
                        tray.RequestShow();
                    }
                }
                catch (Exception)
                {
                    // The event is closed when the program exits; nothing else to do.
                }
            });
            listener.IsBackground = true;
            listener.Start();
        }
    }
}


using System;
using System.IO;
using System.Reflection;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
using Microsoft.Win32;

// 轻记 安装程序（自包含，无需联网/外部工具集）
// 界面风格与软件一致：暖灰底 + 白色纸面卡片 + 单一陶土红强调色 + 幽灵按钮
// 用法：
//   双击运行                 = 图形安装向导（选路径 / 桌面快捷方式 / 开机自启 / 装完是否打开）
//   QingJiSetup /uninstall   = 卸载（保留 %APPDATA% 数据）
//   QingJiSetup /uninstall /purge = 卸载并删除数据
//   QingJiSetup /silent      = 静默安装（默认路径、不自启、装完不打开）
//   QingJiSetup /dryrun      = 仅校验资源与流程，不改动系统
namespace QingJiInstaller
{
    static class Theme
    {
        public static readonly Color Bg = ColorTranslator.FromHtml("#F5F3EF");
        public static readonly Color Paper = ColorTranslator.FromHtml("#FFFFFF");
        public static readonly Color Ink = ColorTranslator.FromHtml("#26241F");
        public static readonly Color Ink2 = ColorTranslator.FromHtml("#5A564E");
        public static readonly Color Ink3 = ColorTranslator.FromHtml("#918D85");
        public static readonly Color Line = ColorTranslator.FromHtml("#E0DDD6");
        public static readonly Color Hover = ColorTranslator.FromHtml("#EFEDE8");
        public static readonly Color Accent = ColorTranslator.FromHtml("#B2563A");
        public static readonly Color AccentHover = ColorTranslator.FromHtml("#9C4A32");
    }

    /* 圆角纸面容器 */
    class RoundPanel : Panel
    {
        public int Radius = 6;
        public Color Fill = Theme.Paper;
        public Color Border = Theme.Line;

        public RoundPanel()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw | ControlStyles.UserPaint, true);
            BackColor = Theme.Bg;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle r = new Rectangle(0, 0, Width - 1, Height - 1);
            using (GraphicsPath p = RoundPath(r, Radius))
            using (SolidBrush b = new SolidBrush(Fill))
            using (Pen pen = new Pen(Border))
            {
                e.Graphics.FillPath(b, p);
                e.Graphics.DrawPath(pen, p);
            }
        }

        public static GraphicsPath RoundPath(Rectangle r, int radius)
        {
            GraphicsPath p = new GraphicsPath();
            int d = radius * 2;
            if (d > r.Width) d = r.Width;
            if (d > r.Height) d = r.Height;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }

    /* 输入框外框：白底 + 细描边，聚焦时底部出现陶土红细线（与软件一致） */
    class InputFrame : RoundPanel
    {
        public TextBox Box;
        public InputFrame()
        {
            Radius = 4;
            Border = Theme.Line;
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            if (Box != null && Box.Focused)
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using (SolidBrush b = new SolidBrush(Theme.Accent))
                    e.Graphics.FillRectangle(b, 8, Height - 1, Width - 16, 1);
            }
        }
    }

    /* 完全自绘按钮：不用系统 Button，避免原生立体边框破坏风格 */
    class SoftButton : Control, IButtonControl
    {
        public bool Primary = false;
        public int TextOffsetY = 0;
        bool hover = false, down = false;

        public DialogResult DialogResult { get; set; }

        public SoftButton()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw | ControlStyles.UserPaint, true);
            BackColor = Theme.Bg;
            Cursor = Cursors.Hand;
            TabStop = true;
            Font = new Font("Microsoft YaHei UI", 9f);
        }

        protected override void OnMouseEnter(EventArgs e) { hover = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { hover = false; down = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs e) { down = true; Invalidate(); base.OnMouseDown(e); }
        protected override void OnMouseUp(MouseEventArgs e)
        {
            bool wasDown = down;
            down = false;
            Invalidate();
            base.OnMouseUp(e);
            if (wasDown && ClientRectangle.Contains(PointToClient(e.Location))) PerformClick();
        }
        protected override bool IsInputKey(Keys keyData)
        {
            return keyData == Keys.Space || keyData == Keys.Enter || base.IsInputKey(keyData);
        }
        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Space || e.KeyCode == Keys.Enter) { PerformClick(); e.Handled = true; }
            base.OnKeyDown(e);
        }

        public void PerformClick() { OnClick(EventArgs.Empty); }
        public void NotifyDefault(bool value) { }
        public bool PerformClickStub() { return false; }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            e.Graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            Color fill = Primary ? (hover ? Theme.AccentHover : Theme.Accent) : (hover ? Theme.Hover : Color.Transparent);
            Rectangle r = new Rectangle(0, 0, Width - 1, Height - 1);
            using (GraphicsPath p = RoundPanel.RoundPath(r, 4))
            {
                if (fill != Color.Transparent)
                {
                    using (SolidBrush b = new SolidBrush(fill)) e.Graphics.FillPath(b, p);
                }
                if (Focused)
                {
                    using (Pen pen = new Pen(Theme.Accent, 1f)) e.Graphics.DrawPath(pen, p);
                }
                TextRenderer.DrawText(e.Graphics, Text, Font,
                    new Rectangle(r.X, r.Y + TextOffsetY, r.Width, r.Height),
                    Primary ? Color.White : Theme.Ink2,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            }
        }
    }

    /* 完全自绘复选框：方框为陶土红勾选，文字为墨色（与软件一致） */
    class SoftCheck : Control
    {
        public event EventHandler CheckedChanged;
        public bool Checked = false;
        bool hover = false;

        public SoftCheck()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw | ControlStyles.UserPaint, true);
            BackColor = Theme.Paper;
            Cursor = Cursors.Hand;
            Font = new Font("Microsoft YaHei UI", 9f);
            Height = 22;
        }

        protected override void OnMouseEnter(EventArgs e) { hover = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { hover = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnClick(EventArgs e)
        {
            Checked = !Checked;
            Invalidate();
            if (CheckedChanged != null) CheckedChanged(this, EventArgs.Empty);
            base.OnClick(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            e.Graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            int s = 14;
            int y = (Height - s) / 2;
            Rectangle box = new Rectangle(0, y, s, s);
            using (GraphicsPath p = RoundPanel.RoundPath(box, 3))
            {
                if (Checked)
                {
                    using (SolidBrush b = new SolidBrush(Theme.Accent)) e.Graphics.FillPath(b, p);
                    using (Pen pen = new Pen(Color.White, 1.8f))
                    {
                        pen.StartCap = LineCap.Round; pen.EndCap = LineCap.Round;
                        e.Graphics.DrawLines(pen, new Point[] {
                            new Point(box.X + 3, box.Y + 7),
                            new Point(box.X + 6, box.Y + 10),
                            new Point(box.X + 11, box.Y + 4) });
                    }
                }
                else
                {
                    using (SolidBrush b = new SolidBrush(Theme.Paper)) e.Graphics.FillPath(b, p);
                    using (Pen pen = new Pen(hover ? Theme.Ink3 : Theme.Line, 1f)) e.Graphics.DrawPath(pen, p);
                }
            }
            TextRenderer.DrawText(e.Graphics, Text, Font,
                new Rectangle(s + 8, 0, Width - s - 8, Height),
                Theme.Ink, TextFormatFlags.Left | TextFormatFlags.VerticalCenter);
        }
    }

    class Opts
    {
        public string Dir;
        public bool Desktop = true;
        public bool AutoStart = false;
        public bool RunAfter = true;
        public bool Silent = false;
    }

    static class Program
    {
        internal const string AppName = "轻记";
        internal const string Version = "1.4.5-alpha8";
        const string Ident = "com.qingji.desktop";
        const string ExeName = "QingJi.exe";
        const string ResExe = "qingji.exe";
        const string ResIco = "app.ico";
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        static string DefaultDir
        {
            get
            {
                string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
                return Path.Combine(Path.Combine(local, "Programs"), AppName);
            }
        }

        static string UninstallKeyPath
        {
            get { return @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + Ident; }
        }

        [STAThread]
        static void Main(string[] args)
        {
            bool uninstall = false, dryrun = false, purge = false, silent = false, selftest = false;
            bool render = false, shot = false;
            string outPath = null;
            for (int i = 0; i < args.Length; i++)
            {
                string l = args[i].ToLowerInvariant();
                if (l == "/uninstall" || l == "--uninstall" || l == "-u") uninstall = true;
                if (l == "/dryrun" || l == "--dryrun") dryrun = true;
                if (l == "/purge" || l == "--purge") purge = true;
                if (l == "/silent" || l == "--silent" || l == "/s") silent = true;
                if (l == "/selftest" || l == "--selftest") selftest = true;
                if (l == "/render" || l == "--render") { render = true; if (i + 1 < args.Length) outPath = args[i + 1]; }
                if (l == "/shot" || l == "--shot") { shot = true; if (i + 1 < args.Length) outPath = args[i + 1]; }
            }
            try
            {
                if (uninstall) { DoUninstall(dryrun, purge); return; }
                if (dryrun) { DoDryrun(); return; }
                if (render || shot)
                {
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    string p = outPath != null ? outPath : Path.Combine(Path.GetTempPath(), shot ? "qingji-shot.png" : "qingji-wizard.png");
                    using (InstallForm f = new InstallForm(new Opts { Dir = DefaultDir }, "0.9"))
                    {
                        if (shot)
                        {
                            /* 真实屏幕截图：所见即所得 */
                            f.NoActivate = true;
                            f.ShowInTaskbar = false;
                            f.StartPosition = FormStartPosition.Manual;
                            f.Location = new Point(60, 60);
                            f.TopMost = true;
                            f.Show();
                            Application.DoEvents();
                            System.Threading.Thread.Sleep(500);
                            Application.DoEvents();
                            using (Bitmap bmp = new Bitmap(f.Width, f.Height))
                            {
                                using (Graphics g = Graphics.FromImage(bmp))
                                    g.CopyFromScreen(f.Location, Point.Empty, f.Size);
                                bmp.Save(p, System.Drawing.Imaging.ImageFormat.Png);
                            }
                            f.Close();
                        }
                        else
                        {
                            f.NoActivate = true;
                            f.ShowInTaskbar = false;
                            f.StartPosition = FormStartPosition.Manual;
                            f.Location = new Point(-4000, -4000);
                            f.Show();
                            Application.DoEvents();
                            using (Bitmap bmp = new Bitmap(f.Width, f.Height))
                            {
                                f.DrawToBitmap(bmp, new Rectangle(0, 0, f.Width, f.Height));
                                bmp.Save(p, System.Drawing.Imaging.ImageFormat.Png);
                            }
                            f.Close();
                        }
                    }
                    Log((shot ? "SHOT" : "RENDER") + " written: " + p);
                    return;
                }
                if (selftest)
                {
                    Application.EnableVisualStyles();
                    using (InstallForm f = new InstallForm(new Opts { Dir = DefaultDir }, "0.9"))
                    { Log("SELFTEST ok controls=" + f.Controls.Count); }
                    return;
                }

                Opts o = new Opts();
                o.Dir = DefaultDir;
                string prev = ReadPrevVersion();

                if (silent)
                {
                    o.Desktop = true; o.AutoStart = false; o.RunAfter = false; o.Silent = true;
                    DoInstall(o, prev);
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (InstallForm f = new InstallForm(o, prev))
                {
                    if (f.ShowDialog() == DialogResult.OK) DoInstall(f.Opts, prev);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        static string ReadPrevVersion()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(UninstallKeyPath))
                    if (k != null) return (string)k.GetValue("DisplayVersion");
            }
            catch { }
            return null;
        }

        static void DoDryrun()
        {
            string dir = Path.Combine(Path.GetTempPath(), "qingji-dryrun-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            string exePath = Path.Combine(dir, ExeName);
            ExtractResource(ResExe, exePath);
            long sz = new FileInfo(exePath).Length;
            Log("DRYRUN extracted " + ExeName + " bytes=" + sz);
            Log("DRYRUN would install to default: " + DefaultDir);
            try { Directory.Delete(dir, true); } catch { }
        }

        static void DoInstall(Opts o, string prev)
        {
            string dir = o.Dir;
            string exePath = Path.Combine(dir, ExeName);
            string icoPath = Path.Combine(dir, "app.ico");

            // 覆盖安装前先结束正在运行的实例，否则 QingJi.exe 被占用无法替换
            // （在线更新场景下安装程序是由延迟脚本在本程序退出后启动的，这里再兜一次底）
            try
            {
                foreach (System.Diagnostics.Process p in System.Diagnostics.Process.GetProcessesByName("QingJi"))
                { p.Kill(); p.WaitForExit(4000); }
                System.Threading.Thread.Sleep(400);
            }
            catch { }

            Directory.CreateDirectory(dir);
            ExtractResource(ResExe, exePath);
            ExtractResource(ResIco, icoPath);

            string uninstaller = Path.Combine(dir, "卸载轻记.exe");
            try
            {
                string self = Assembly.GetExecutingAssembly().Location;
                if (!string.Equals(self, uninstaller, StringComparison.OrdinalIgnoreCase))
                    File.Copy(self, uninstaller, true);
            }
            catch { }

            string startMenu = Path.Combine(
                Environment.GetEnvironmentVariable("APPDATA"),
                @"Microsoft\Windows\Start Menu\Programs\轻记");
            Directory.CreateDirectory(startMenu);
            CreateShortcut(Path.Combine(startMenu, AppName + ".lnk"), exePath, icoPath);
            if (o.Desktop)
            {
                string desktop = Environment.GetEnvironmentVariable("USERPROFILE") + @"\Desktop";
                CreateShortcut(Path.Combine(desktop, AppName + ".lnk"), exePath, icoPath);
            }

            SetAutoStart(o.AutoStart, exePath);
            WriteUninstallReg(exePath, icoPath, dir, uninstaller);

            if (o.RunAfter)
            {
                System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo(exePath);
                psi.WorkingDirectory = dir;
                psi.UseShellExecute = true;
                try { System.Diagnostics.Process.Start(psi); } catch { }
            }
            else
            {
                // 静默安装不弹任何窗（在线更新由 .bat 负责拉起新版本）
                if (!o.Silent)
                {
                    string msg = prev == null
                        ? AppName + " v" + Version + " 安装完成，可在开始菜单/桌面找到图标。"
                        : "检测到旧版本 v" + prev + "，已覆盖更新到 v" + Version + "，备忘数据不受影响。";
                    MessageBox.Show(msg, AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            }
        }

        static void DoUninstall(bool dryrun, bool purge)
        {
            string dir = DefaultDir;
            if (dryrun) { Log("DRYRUN uninstall would remove: " + dir + " + shortcuts + registry + runkey"); return; }

            try
            {
                foreach (System.Diagnostics.Process p in System.Diagnostics.Process.GetProcessesByName("QingJi"))
                { p.Kill(); p.WaitForExit(3000); }
            }
            catch { }

            string startMenu = Path.Combine(
                Environment.GetEnvironmentVariable("APPDATA"),
                @"Microsoft\Windows\Start Menu\Programs\轻记");
            TryDelete(Path.Combine(startMenu, AppName + ".lnk"));
            TryDelete(Environment.GetEnvironmentVariable("USERPROFILE") + @"\Desktop\" + AppName + ".lnk");
            try { if (Directory.Exists(startMenu) && Directory.GetFileSystemEntries(startMenu).Length == 0) Directory.Delete(startMenu, false); } catch { }

            SetAutoStart(false, null);

            TryDelete(Path.Combine(dir, ExeName));
            TryDelete(Path.Combine(dir, "app.ico"));

            try { Registry.CurrentUser.DeleteSubKeyTree(UninstallKeyPath, false); } catch { }

            if (purge)
            {
                string data = Path.Combine(Environment.GetEnvironmentVariable("APPDATA"), Ident);
                try { if (Directory.Exists(data)) Directory.Delete(data, true); } catch { }
            }

            ScheduleDirDelete(dir);

            MessageBox.Show(purge ? (AppName + " 已卸载，数据已一并删除。")
                                  : (AppName + " 已卸载。备忘数据仍保留在应用数据目录中，重装可继续使用。"),
                AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        static void SetAutoStart(bool on, string exePath)
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey, true))
                {
                    if (k == null) return;
                    if (on && !string.IsNullOrEmpty(exePath)) k.SetValue(AppName, "\"" + exePath + "\"");
                    else k.DeleteValue(AppName, false);
                }
            }
            catch { }
        }

        static void WriteUninstallReg(string exePath, string icoPath, string dir, string uninstaller)
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(UninstallKeyPath))
            {
                if (k == null) return;
                string un = File.Exists(uninstaller) ? uninstaller : Assembly.GetExecutingAssembly().Location;
                k.SetValue("DisplayName", AppName);
                k.SetValue("DisplayVersion", Version);
                k.SetValue("Publisher", "轻记 QingJi");
                k.SetValue("DisplayIcon", icoPath);
                k.SetValue("InstallLocation", dir);
                k.SetValue("UninstallString", "\"" + un + "\" /uninstall");
                k.SetValue("QuietUninstallString", "\"" + un + "\" /uninstall");
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                k.SetValue("WindowsInstaller", 0, RegistryValueKind.DWord);
                try
                {
                    long bytes = 0;
                    foreach (string f in Directory.GetFiles(dir)) bytes += new FileInfo(f).Length;
                    k.SetValue("EstimatedSize", (int)(bytes / 1024), RegistryValueKind.DWord);
                }
                catch { }
            }
        }

        static void ExtractResource(string logicalName, string destPath)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream s = asm.GetManifestResourceStream(logicalName))
            {
                if (s == null) throw new Exception("安装资源缺失：" + logicalName);
                using (FileStream fs = new FileStream(destPath, FileMode.Create, FileAccess.Write))
                {
                    byte[] buf = new byte[1 << 16];
                    int read;
                    while ((read = s.Read(buf, 0, buf.Length)) > 0) fs.Write(buf, 0, read);
                }
            }
        }

        static void CreateShortcut(string lnkPath, string target, string icon)
        {
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            if (t == null) return;
            object shell = Activator.CreateInstance(t);
            object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type st = sc.GetType();
            st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { target });
            st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { Path.GetDirectoryName(target) });
            st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { icon + ",0" });
            st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { AppName });
            st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
        }

        static void ScheduleDirDelete(string dir)
        {
            try
            {
                System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo(
                    "cmd.exe", "/C ping -n 3 127.0.0.1 >nul & rd /s /q \"" + dir + "\"");
                psi.UseShellExecute = true;
                psi.WindowStyle = System.Diagnostics.ProcessWindowStyle.Hidden;
                System.Diagnostics.Process.Start(psi);
            }
            catch { }
        }

        static void TryDelete(string path)
        {
            try { if (File.Exists(path)) File.Delete(path); } catch { }
        }

        static void Log(string msg)
        {
            try { File.AppendAllText(Path.Combine(Path.GetTempPath(), "qingji-installer-dryrun.log"), DateTime.Now + "  " + msg + Environment.NewLine); }
            catch { }
        }
    }

    /* 安装向导：暖灰底 + 白色纸面卡片 + 单一陶土红强调 */
    class InstallForm : Form
    {
        public Opts Opts = new Opts();
        public bool NoActivate = false;
        InputFrame frame;
        TextBox pathBox;

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                if (NoActivate) cp.ExStyle |= 0x08000000; /* WS_EX_NOACTIVATE：预览渲染时不抢焦点 */
                return cp;
            }
        }

        public InstallForm(Opts initial, string prev)
        {
            Text = "轻记 安装向导";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false; MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(540, 432);
            BackColor = Theme.Bg;
            Font = new Font("Microsoft YaHei UI", 9f);
            ForeColor = Theme.Ink;

            Controls.Add(MakeLabel("轻记 QingJi", 30, 24, new Font("Microsoft YaHei UI", 17f, FontStyle.Bold), Theme.Ink));
            Controls.Add(MakeLabel("v" + Program.Version + "  ·  安装向导", 30, 56, new Font("Microsoft YaHei UI", 9f), Theme.Ink3));

            int top = 86;
            if (!string.IsNullOrEmpty(prev))
            {
                Controls.Add(MakeLabel("检测到已安装 v" + prev + "，将继续覆盖更新（数据保留）", 30, 78,
                    new Font("Microsoft YaHei UI", 9f), Theme.Accent));
                top = 100;
            }

            /* 纸面卡片 */
            RoundPanel card = new RoundPanel();
            card.Location = new Point(30, top);
            card.Size = new Size(480, 246);
            card.Fill = Theme.Paper;
            card.Border = Theme.Line;
            Controls.Add(card);

            card.Controls.Add(MakeLabel("安装位置", 24, 20, new Font("Microsoft YaHei UI", 9f), Theme.Ink2));

            frame = new InputFrame();
            frame.Location = new Point(24, 44);
            frame.Size = new Size(344, 34);
            frame.Fill = Theme.Paper;
            card.Controls.Add(frame);

            pathBox = new TextBox();
            pathBox.Text = initial.Dir;
            pathBox.BorderStyle = BorderStyle.None;
            pathBox.Font = new Font("Microsoft YaHei UI", 9f);
            pathBox.ForeColor = Theme.Ink;
            pathBox.BackColor = Theme.Paper;
            pathBox.Location = new Point(10, 9);
            pathBox.Width = 324;
            pathBox.Height = 20;
            frame.Controls.Add(pathBox);
            frame.Box = pathBox;
            pathBox.GotFocus += delegate { frame.Invalidate(); };
            pathBox.LostFocus += delegate { frame.Invalidate(); };
            pathBox.TextChanged += delegate { Opts.Dir = pathBox.Text.Trim(); };

            SoftButton browse = new SoftButton();
            browse.Text = "浏览…";
            browse.Location = new Point(378, 44);
            browse.Size = new Size(78, 34);
            browse.TextOffsetY = 2;   /* 与输入框内文字基线对齐 */
            browse.Click += delegate
            {
                using (FolderBrowserDialog fd = new FolderBrowserDialog())
                {
                    fd.Description = "选择安装文件夹";
                    try { fd.SelectedPath = pathBox.Text; } catch { }
                    if (fd.ShowDialog(this) == DialogResult.OK) pathBox.Text = fd.SelectedPath;
                }
            };
            card.Controls.Add(browse);

            card.Controls.Add(MakeLabel("选项", 24, 98, new Font("Microsoft YaHei UI", 9f), Theme.Ink2));

            SoftCheck chkDesktop = MakeCheck("创建桌面快捷方式", 24, 124, initial.Desktop);
            chkDesktop.CheckedChanged += delegate { Opts.Desktop = chkDesktop.Checked; };
            card.Controls.Add(chkDesktop);

            SoftCheck chkAuto = MakeCheck("开机自动启动", 24, 152, initial.AutoStart);
            chkAuto.CheckedChanged += delegate { Opts.AutoStart = chkAuto.Checked; };
            card.Controls.Add(chkAuto);

            SoftCheck chkRun = MakeCheck("安装完成后立即启动轻记", 24, 180, initial.RunAfter);
            chkRun.CheckedChanged += delegate { Opts.RunAfter = chkRun.Checked; };
            card.Controls.Add(chkRun);

            /* 数据说明：作为卡片脚注，放进卡片内部，避免浮在卡片上形成色块 */
            card.Controls.Add(MakeLabel("备忘数据保存在本机应用数据目录，升级与重装都不会丢失。", 24, 214,
                new Font("Microsoft YaHei UI", 9f), Theme.Ink3));

            /* 按钮独立成行，与卡片之间留出呼吸区 */
            int btnY = top + 246 + 20;
            SoftButton cancel = new SoftButton();
            cancel.Text = "取消";
            cancel.Location = new Point(322, btnY);
            cancel.Size = new Size(86, 38);
            cancel.DialogResult = DialogResult.Cancel;
            cancel.Click += delegate { Close(); };
            Controls.Add(cancel);

            SoftButton install = new SoftButton();
            install.Text = "安装";
            install.Primary = true;
            install.Location = new Point(424, btnY);
            install.Size = new Size(86, 38);
            install.Click += delegate
            {
                string p = pathBox.Text.Trim();
                if (p.Length == 0)
                {
                    MessageBox.Show(this, "请选择安装位置。", "轻记", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                Opts.Dir = p;
                DialogResult = DialogResult.OK;
                Close();
            };
            Controls.Add(install);

            AcceptButton = install;
            CancelButton = cancel;
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            /* 光标落在路径末尾，不整段选中（避免系统蓝底高亮，与软件风格不一致） */
            if (pathBox != null)
            {
                pathBox.SelectionStart = pathBox.TextLength;
                pathBox.SelectionLength = 0;
            }
        }

        static Label MakeLabel(string text, int x, int y, Font font, Color color)
        {
            Label l = new Label();
            l.Text = text;
            l.Location = new Point(x, y);
            l.Font = font;
            l.ForeColor = color;
            l.BackColor = Color.Transparent;
            l.AutoSize = true;
            return l;
        }

        static SoftCheck MakeCheck(string text, int x, int y, bool value)
        {
            SoftCheck c = new SoftCheck();
            c.Text = text;
            c.Location = new Point(x, y);
            c.Checked = value;
            c.Width = 240;
            return c;
        }
    }
}

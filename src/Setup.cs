using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Setup
{
    private const string AppName = "Калькулятор каркасного дома";
    private const string Publisher = "Каркас · Смета";
    private const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\KarkasCalc";
    private const string Version = "1.0.0";
    private static bool Silent = false;

    [STAThread]
    private static void Main(string[] args)
    {
        bool uninstall = false;
        foreach (string a in args)
        {
            if (a == "/uninstall" || a == "-uninstall") uninstall = true;
            if (a == "/silent" || a == "-silent") Silent = true;
        }

        if (uninstall)
        {
            try
            {
                DoUninstall();
                if (!Silent) MessageBox.Show("Приложение удалено с компьютера.", AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex) { MessageBox.Show("Ошибка удаления:\n" + ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error); }
            return;
        }

        if (Silent)
        {
            DoInstall(null, null);
            return;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        Label status = new Label();
        status.AutoSize = false;
        status.Dock = DockStyle.Bottom;
        status.Height = 58;
        status.Padding = new Padding(24, 8, 24, 8);
        status.TextAlign = ContentAlignment.MiddleLeft;
        status.Text = "Подготовка…";
        status.Font = new Font("Segoe UI", 9.5f);

        ProgressBar bar = new ProgressBar();
        bar.Dock = DockStyle.Bottom;
        bar.Height = 12;
        bar.Style = ProgressBarStyle.Continuous;

        Panel body = new Panel();
        body.Dock = DockStyle.Fill;
        body.BackColor = Color.FromArgb(12, 16, 24);
        Label title = new Label();
        title.Text = AppName;
        title.ForeColor = Color.White;
        title.Font = new Font("Segoe UI", 20f, FontStyle.Bold);
        title.Dock = DockStyle.Top;
        title.Height = 62;
        title.Padding = new Padding(26, 16, 26, 0);
        Label sub = new Label();
        sub.Text = "Локальная установка · версия " + Version;
        sub.ForeColor = Color.FromArgb(150, 163, 190);
        sub.Font = new Font("Segoe UI", 10f);
        sub.Dock = DockStyle.Top;
        sub.Height = 34;
        sub.Padding = new Padding(27, 0, 0, 0);
        body.Controls.Add(sub);
        body.Controls.Add(title);

        Form form = new Form();
        form.Text = "Установка · " + AppName;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.Size = new Size(620, 330);
        form.FormBorderStyle = FormBorderStyle.FixedDialog;
        form.MaximizeBox = false;
        form.BackColor = Color.FromArgb(9, 12, 18);
        form.Controls.Add(body);
        form.Controls.Add(status);
        form.Controls.Add(bar);
        form.Shown += delegate(object sender, EventArgs e)
        {
            form.BeginInvoke(new Action(delegate()
            {
                try
                {
                    DoInstall(bar, status);
                    bar.Value = 100;
                    status.Text = "Готово. Программа установлена.";
                    DialogResult r = MessageBox.Show(form, "Приложение установлено.\nЗапустить сейчас?", AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                    if (r == DialogResult.Yes) StartApp();
                    form.Close();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(form, "Ошибка установки:\n" + ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    form.Close();
                }
            }));
        };
        Application.Run(form);
    }

    private static string InstallDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "KarkasCalc"); }
    }

    private static void DoInstall(ProgressBar bar, Label status)
    {
        string dir = InstallDir;
        Directory.CreateDirectory(dir);

        Assembly asm = Assembly.GetExecutingAssembly();
        string[] files = new string[] { "index.html", "styles.css", "app.js", "data.js", "xlsx.js", "app.ico", "KarkasCalc.exe" };
        for (int i = 0; i < files.Length; i++)
        {
            if (status != null) status.Text = "Устанавливаем: " + files[i];
            Application.DoEvents();
            Extract(asm, "app." + files[i], Path.Combine(dir, files[i]));
            if (bar != null) bar.Value = 10 + (i * 7);
            Application.DoEvents();
        }

        if (Silent) return;

        if (status != null) status.Text = "Создаём ярлыки…";
        Application.DoEvents();

        string launcher = Path.Combine(dir, "KarkasCalc.exe");
        string icon = Path.Combine(dir, "app.ico");
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        string programs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Microsoft", "Windows", "Start Menu", "Programs");
        string menuDir = Path.Combine(programs, AppName);
        Directory.CreateDirectory(menuDir);

        CreateShortcut(Path.Combine(desktop, AppName + ".lnk"), launcher, "", icon, "Калькулятор стоимости каркасного дома", dir);
        CreateShortcut(Path.Combine(menuDir, AppName + ".lnk"), launcher, "", icon, "Калькулятор стоимости каркасного дома", dir);

        string sourceSetup = Process.GetCurrentProcess().MainModule.FileName;
        string uninstallExe = Path.Combine(dir, "Uninstall.exe");
        if (!string.Equals(sourceSetup, uninstallExe, StringComparison.OrdinalIgnoreCase))
        {
            try { File.Copy(sourceSetup, uninstallExe, true); }
            catch { }
        }
        CreateShortcut(Path.Combine(menuDir, "Удалить.lnk"), uninstallExe, "/uninstall", icon, "Удалить приложение", dir);

        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallKey))
        {
            key.SetValue("DisplayName", AppName);
            key.SetValue("DisplayVersion", Version);
            key.SetValue("Publisher", Publisher);
            key.SetValue("DisplayIcon", icon);
            key.SetValue("InstallLocation", dir);
            key.SetValue("UninstallString", "\"" + uninstallExe + "\" /uninstall");
            key.SetValue("NoModify", 1, RegistryValueKind.DWord);
            key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
        if (bar != null) bar.Value = 92;
    }

    private static void Extract(Assembly asm, string resourceName, string dest)
    {
        using (Stream s = asm.GetManifestResourceStream(resourceName))
        {
            if (s == null) throw new Exception("Не найден ресурс: " + resourceName);
            using (FileStream fs = File.Create(dest))
            {
                byte[] buffer = new byte[8192];
                int n;
                while ((n = s.Read(buffer, 0, buffer.Length)) > 0) fs.Write(buffer, 0, n);
            }
        }
    }

    private static void CreateShortcut(string link, string target, string args, string icon, string description, string workDir)
    {
        try
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            object shell = Activator.CreateInstance(shellType);
            object sc = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { link });
            Type scType = sc.GetType();
            SetProp(scType, sc, "TargetPath", target);
            SetProp(scType, sc, "Arguments", args);
            SetProp(scType, sc, "IconLocation", icon + ",0");
            SetProp(scType, sc, "Description", description);
            SetProp(scType, sc, "WorkingDirectory", workDir);
            scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
            Marshal.ReleaseComObject(sc);
            Marshal.ReleaseComObject(shell);
        }
        catch { }
    }

    private static void SetProp(Type t, object obj, string name, string value)
    {
        t.InvokeMember(name, BindingFlags.SetProperty, null, obj, new object[] { value });
    }

    private static void StartApp()
    {
        try { Process.Start(Path.Combine(InstallDir, "KarkasCalc.exe")); }
        catch { }
    }

    private static void DoUninstall()
    {
        string dir = InstallDir;
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        string programs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Microsoft", "Windows", "Start Menu", "Programs");
        string menuDir = Path.Combine(programs, AppName);

        DeleteIfExists(Path.Combine(desktop, AppName + ".lnk"));
        if (Directory.Exists(menuDir)) Directory.Delete(menuDir, true);
        try { Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false); } catch { }

        if (Directory.Exists(dir))
        {
            string cmd = "/c timeout /t 2 >nul & rmdir /s /q \"" + dir + "\"";
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", cmd);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            Process.Start(psi);
        }
    }

    private static void DeleteIfExists(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }
}

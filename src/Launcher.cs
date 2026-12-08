using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Launcher
{
    [STAThread]
    private static void Main()
    {
        try
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string html = Path.Combine(baseDir, "index.html");
            if (!File.Exists(html))
            {
                MessageBox.Show("Не найден файл приложения index.html.\nПереустановите программу.", "Калькулятор каркасного дома", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string edge = FindEdge();
            if (string.IsNullOrEmpty(edge))
            {
                Process.Start(html);
                return;
            }

            string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "KarkasCalc", "edge-profile");
            Directory.CreateDirectory(profile);

            string uri = new Uri(html).AbsoluteUri;
            string args = "--app=\"" + uri + "\""
                + " --user-data-dir=\"" + profile + "\""
                + " --window-size=1480,940"
                + " --window-position=80,60"
                + " --no-first-run"
                + " --disable-features=Translate,OverlayScrollbar";

            ProcessStartInfo psi = new ProcessStartInfo(edge, args);
            psi.UseShellExecute = false;
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            MessageBox.Show("Не удалось запустить приложение:\n" + ex.Message, "Калькулятор каркасного дома", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static string FindEdge()
    {
        string[] paths = new string[] {
            @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            @"C:\Program Files\Microsoft\Edge\Application\msedge.exe"
        };
        foreach (string p in paths) if (File.Exists(p)) return p;
        try
        {
            using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"))
            {
                if (key != null)
                {
                    object v = key.GetValue("");
                    if (v != null && File.Exists(v.ToString())) return v.ToString();
                }
            }
        }
        catch { }
        return "";
    }
}

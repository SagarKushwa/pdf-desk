# Types a path into the open "Save As" window of PDF Desk and presses Save, with plain Windows messages.
param([string]$File)
Add-Type @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class Win {
  public delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, Each f, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, string l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, int m, IntPtr w, IntPtr l);
  static string Of(IntPtr h, bool c) { var s = new StringBuilder(300); if (c) GetClassName(h, s, 300); else GetWindowText(h, s, 300); return s.ToString(); }
  public static string Save(string file) {
    IntPtr box = IntPtr.Zero, edit = IntPtr.Zero, ok = IntPtr.Zero; var seen = new List<string>();
    EnumWindows((h, l) => { if (IsWindowVisible(h) && Of(h, true) == "#32770" && Of(h, false) == "Save As") box = h; return true; }, IntPtr.Zero);
    if (box == IntPtr.Zero) return "no Save As window";
    EnumChildWindows(box, (h, l) => { string c = Of(h, true); int id = GetDlgCtrlID(h); seen.Add(c + ":" + id); if (c == "Edit" && id == 1001 && IsWindowVisible(h)) edit = h; if (c == "Button" && id == 1) ok = h; return true; }, IntPtr.Zero);
    if (edit == IntPtr.Zero || ok == IntPtr.Zero) return "parts missing: " + string.Join(" ", seen);
    SendMessage(edit, 0x000C, IntPtr.Zero, file);
    var now = new StringBuilder(500); SendMessage(edit, 0x000D, (IntPtr)500, now); if (now.ToString() != file) return "the name stayed " + now;
    System.Threading.Thread.Sleep(500); PostMessage(ok, 0x00F5, IntPtr.Zero, IntPtr.Zero); return "done";
  }
}
'@
[Win]::Save($File)

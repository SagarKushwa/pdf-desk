# Presses Save in the open "Save As" window of PDF Desk, with a plain Windows message: typed keys and UI Automation
# do nothing in that window on GitHub's computers. The name stays the one PDF Desk suggests.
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
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, int m, IntPtr w, IntPtr l);
  static string Of(IntPtr h, bool c) { var s = new StringBuilder(300); if (c) GetClassName(h, s, 300); else GetWindowText(h, s, 300); return s.ToString(); }
  public static string Save() {
    IntPtr box = IntPtr.Zero, ok = IntPtr.Zero; var seen = new List<string>();
    EnumWindows((h, l) => { if (IsWindowVisible(h) && Of(h, true) == "#32770" && Of(h, false) == "Save As") box = h; return true; }, IntPtr.Zero);
    if (box == IntPtr.Zero) return "no Save As window";
    EnumChildWindows(box, (h, l) => { string c = Of(h, true); int id = GetDlgCtrlID(h); seen.Add(c + ":" + id); if (c == "Button" && id == 1) ok = h; return true; }, IntPtr.Zero);
    if (ok == IntPtr.Zero) return "parts missing: " + string.Join(" ", seen);
    PostMessage(ok, 0x00F5, IntPtr.Zero, IntPtr.Zero); return "done";
  }
}
'@
[Win]::Save()

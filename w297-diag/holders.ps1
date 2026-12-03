param([string]$file)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class W297Rm {
  [StructLayout(LayoutKind.Sequential)] struct UNIQUE_PROCESS { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME start; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESS_INFO {
    public UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string AppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string ServiceName;
    public int AppType; public int AppStatus; public int TSSessionId; [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint n, string[] files, uint a, IntPtr b, uint c, string[] d);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint n, [In, Out] PROCESS_INFO[] info, ref uint reasons);
  public static string Holders(string path) {
    uint h; var res = new List<string>();
    if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) return "rm-start-failed";
    try {
      if (RmRegisterResources(h, 1, new[] { path }, 0, IntPtr.Zero, 0, null) != 0) return "rm-register-failed";
      uint needed = 0, n = 0, reasons = 0;
      int r = RmGetList(h, out needed, ref n, null, ref reasons);
      if (needed == 0) return "none";
      var info = new PROCESS_INFO[needed]; n = needed;
      r = RmGetList(h, out needed, ref n, info, ref reasons);
      if (r != 0) return "rm-list-failed " + r;
      for (int i = 0; i < n; i++) res.Add(info[i].Process.pid + ":" + info[i].AppName + "/" + info[i].ServiceName);
      return string.Join(", ", res);
    } finally { RmEndSession(h); }
  }
}
'@
[W297Rm]::Holders($file)

// Shared read-only metadata walk. PowerShell's FileSystem provider and LinkType
// resolve extended properties per entry; on a prepared runtime that costs minutes.
// Query each entry directly, including its hard-link count, without reading data.
export const WINDOWS_FILE_INSPECTION = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
public static class QpServiceFiles {
  [StructLayout(LayoutKind.Sequential)] struct Information {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)] static extern bool GetFileInformationByHandle(SafeFileHandle file, out Information info);
  public sealed class Entry {
    public bool Directory, Linked;
  }
  public sealed class ScanResult {
    public int Count;
    public string[] Problems;
  }
  public static Entry Inspect(string path) {
    // Access=0, OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
    // The final reparse point is inspected itself, never followed.
    using (SafeFileHandle file = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      Information info;
      if (!GetFileInformationByHandle(file, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
      bool directory = (info.Attributes & (uint)FileAttributes.Directory) != 0;
      return new Entry { Directory=directory, Linked=(info.Attributes & (uint)FileAttributes.ReparsePoint) != 0 || (!directory && info.Links != 1) };
    }
  }
  public static FileSystemSecurity ReadAcl(string path, bool directory) {
    const AccessControlSections sections = AccessControlSections.Owner | AccessControlSections.Access;
    return directory ? (FileSystemSecurity)Directory.GetAccessControl(path, sections) : File.GetAccessControl(path, sections);
  }
  static bool Trusted(string sid) { return sid == "S-1-5-18" || sid == "S-1-5-32-544"; }
  public static void CheckAcl(FileSystemSecurity acl, bool writable, bool root, HashSet<string> problems) {
    string owner = acl.GetOwner(typeof(SecurityIdentifier)).Value;
    if (!Trusted(owner) && !(writable && !root && owner == "S-1-5-19")) problems.Add("untrusted-owner");
    long allowed = 0;
    foreach (FileSystemAccessRule ace in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
      if ((ace.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
      string sid = ace.IdentityReference.Value;
      if (ace.AccessControlType == AccessControlType.Deny) {
        if (sid == "S-1-5-19" || sid == "S-1-1-0" || sid == "S-1-5-11" || sid == "S-1-5-32-545") problems.Add("service-access-denied");
        continue;
      }
      if (sid == "S-1-5-19") allowed |= (uint)ace.FileSystemRights;
      if (!Trusted(sid) && !(writable && sid == "S-1-5-19") && (((uint)ace.FileSystemRights & 852310U) != 0)) problems.Add("unsafe-write-grant");
    }
    long required = (long)(writable ? FileSystemRights.Modify : FileSystemRights.ReadAndExecute);
    if ((allowed & required) != required) problems.Add("localservice-rights-missing");
  }
  public static ScanResult Scan(string root, bool permissions, bool writable, int limit) {
    var pending = new Stack<string>(); pending.Push(root);
    var problems = new HashSet<string>(); int count = 0;
    while (pending.Count != 0) {
      string path = pending.Pop();
      if (++count > limit) throw new IOException("Service tree too large.");
      Entry entry = Inspect(path);
      if (entry.Linked) { problems.Add(permissions ? "tree-linked-entry" : "tree-link"); continue; }
      if (permissions) CheckAcl(ReadAcl(path, entry.Directory), writable, String.Equals(path, root, StringComparison.OrdinalIgnoreCase), problems);
      if (entry.Directory) foreach (string child in Directory.EnumerateFileSystemEntries(path)) {
        if (count + pending.Count >= limit) throw new IOException("Service tree too large.");
        pending.Push(child);
      }
    }
    var result = new string[problems.Count]; problems.CopyTo(result);
    return new ScanResult { Count=count, Problems=result };
  }
}
'@
`;

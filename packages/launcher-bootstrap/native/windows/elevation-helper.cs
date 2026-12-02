using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

[assembly: AssemblyTitle("QP Tunnel")]
[assembly: AssemblyDescription("QP Tunnel installation authorization")]
[assembly: AssemblyProduct("QP Tunnel")]
[assembly: AssemblyCompany("QP Tunnel")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

// No executable, script, shell command, or Node option is accepted from the caller.
internal static class ElevationHelper
{
    private const string Worker = "packages/launcher-bootstrap/src/windows-elevation-worker.mjs";
    private static readonly Regex Digest = new Regex("^[a-f0-9]{64}$", RegexOptions.CultureInvariant);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024, RecursionLimit = 32 };
    private static readonly List<FileStream> Locks = new List<FileStream>();
    private static readonly Dictionary<string, SafeFileHandle> Directories = new Dictionary<string, SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
    private static long EnumerationMs, HashMs;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [STAThread]
    private static int Main(string[] args)
    {
        bool verify = args.Length == 5 && args[0] == "--verify";
        int offset = verify ? 1 : 0;
        if (args.Length != offset + 4 || args[offset] != "--descriptor" || args[offset + 2] != "--digest" || !Digest.IsMatch(args[offset + 3])) return 2;
        try
        {
            WindowsIdentity identity = WindowsIdentity.GetCurrent();
            if (!verify && !new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return 5;
            string root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), "..", ".."));
            // The parent holds this fixed CLR configuration across UAC and startup;
            // take our own read lock before it releases its authenticated ready guard.
            Locks.Add(OpenRegular(Assembly.GetExecutingAssembly().Location + ".config"));
            Dictionary<string, object> descriptor = ValidateDescriptor(args[offset + 1], args[offset + 3], root, identity.User.Value);
            VerifyPackage(root, Text(descriptor, "packageManifestDigest"));
            if (verify) { Console.Out.WriteLine("{\"verified\":true,\"enumerationMs\":" + EnumerationMs + ",\"hashMs\":" + HashMs + "}"); return 0; }

            ProcessStartInfo start = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"));
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WorkingDirectory = root;
            start.Arguments = Quote(Path.Combine(root, Worker.Replace('/', Path.DirectorySeparatorChar))) + " --descriptor " + Quote(Path.GetFullPath(args[offset + 1])) + " --digest " + Quote(args[offset + 3]);
            foreach (string name in new string[] { "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE" }) start.EnvironmentVariables.Remove(name);
            // Keep the helper PID alive for the parent's startup watchdog. Do not kill a
            // worker if its UI disappears: the existing authenticated worker drains tasks.
            using (Process child = Process.Start(start)) { if (child == null) return 6; child.WaitForExit(); return child.ExitCode; }
        }
        catch { return 3; }
        finally { foreach (FileStream file in Locks) file.Dispose(); Locks.Clear(); foreach (SafeFileHandle directory in Directories.Values) directory.Dispose(); Directories.Clear(); }
    }

    private static Dictionary<string, object> ValidateDescriptor(string path, string expected, string root, string sid)
    {
        path = Path.GetFullPath(path);
        byte[] bytes;
        using (FileStream file = OpenRegular(path))
        {
            if (file.Length > 32768) throw new InvalidDataException();
            bytes = Read(file);
        }
        if (Hash(bytes) != expected) throw new InvalidDataException();
        Dictionary<string, object> value = Object(Json.DeserializeObject(Encoding.UTF8.GetString(bytes)));
        string[] fields = { "schemaVersion", "id", "pipe", "sid", "createdAt", "parentPid", "stateDir", "packageRoot", "packageManifestDigest", "developmentMode", "expectedRevision", "ciphertext" };
        if (value.Count != fields.Length) throw new InvalidDataException();
        foreach (string name in fields) if (!value.ContainsKey(name)) throw new InvalidDataException();
        long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds, created = Integer(value, "createdAt");
        if (Integer(value, "schemaVersion") != 1 || Integer(value, "parentPid") < 1 || Integer(value, "expectedRevision") < 1
            || now - created > 180000 || now < created - 1000 || Text(value, "sid") != sid
            || !Same(Text(value, "packageRoot"), root) || !Same(Text(value, "stateDir"), Path.GetDirectoryName(path))
            || !Digest.IsMatch(Text(value, "packageManifestDigest"))
            || !Regex.IsMatch(Text(value, "id"), "^[a-f0-9]{32}$")
            || !Regex.IsMatch(Text(value, "pipe"), @"^\\\\\.\\pipe\\qp-tunnel-elevation-[a-f0-9-]{36}$")
            || !Regex.IsMatch(Path.GetFileName(path), @"^\.elevation-[a-f0-9-]{36}\.json$")
            || (value["developmentMode"] != null && Text(value, "developmentMode") != "bundle")
            || !Regex.IsMatch(Text(value, "ciphertext"), "^[A-Za-z0-9+/]+={0,2}$")) throw new InvalidDataException();
        return value;
    }

    private static void VerifyPackage(string root, string manifestDigest)
    {
        LockDirectory(root);
        FileStream manifestFile = OpenRegular(Path.Combine(root, "package-manifest.json")); Locks.Add(manifestFile);
        if (manifestFile.Length > 16 * 1024 * 1024) throw new InvalidDataException();
        byte[] bytes = Read(manifestFile);
        if (Hash(bytes) != manifestDigest) throw new InvalidDataException();
        Dictionary<string, object> manifest = Object(Json.DeserializeObject(Encoding.UTF8.GetString(bytes)));
        if (Integer(manifest, "schemaVersion") != 1 || Text(manifest, "stage") != "native-runtime"
            || Text(manifest, "platform") != "win32" || Text(manifest, "arch") != "x64") throw new InvalidDataException();
        object listValue; if (!manifest.TryGetValue("files", out listValue)) throw new InvalidDataException();
        object[] records = listValue as object[];
        if (records == null || records.Length == 0 || records.Length > 50000) throw new InvalidDataException();
        Dictionary<string, string> expected = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (object record in records)
        {
            Dictionary<string, object> entry = Object(record); string relative = Text(entry, "path"), sha = Text(entry, "sha256");
            if (!RelativePath(relative) || relative.Equals("package-manifest.json", StringComparison.OrdinalIgnoreCase) || !Digest.IsMatch(sha)) throw new InvalidDataException();
            expected.Add(relative, sha);
        }
        foreach (string required in new string[] { "runtime-bundle.json", "runtime/node.exe", Worker, "payload/elevation/QP Tunnel.exe", "payload/elevation/QP Tunnel.exe.config", "payload/elevation/helper-manifest.json" })
            if (!expected.ContainsKey(required)) throw new InvalidDataException();
        HashSet<string> found = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        List<KeyValuePair<string, string>> pending = new List<KeyValuePair<string, string>>();
        Stopwatch timer = Stopwatch.StartNew();
        VerifyDirectory(root, root, expected, found, pending);
        if (found.Count != expected.Count) throw new InvalidDataException();
        EnumerationMs = timer.ElapsedMilliseconds; timer.Restart();
        // Independent reads overlap Windows filesystem/antivirus latency. Directory
        // handles are already held, so this phase never mutates the directory cache.
        Parallel.ForEach(pending, new ParallelOptions { MaxDegreeOfParallelism = 8 }, delegate(KeyValuePair<string, string> entry)
        {
            FileStream file = OpenRegular(entry.Key); lock (Locks) Locks.Add(file);
            using (SHA256 algorithm = SHA256.Create()) if (Hex(algorithm.ComputeHash(file)) != entry.Value) throw new InvalidDataException();
        });
        HashMs = timer.ElapsedMilliseconds;
    }

    private static void VerifyDirectory(string root, string directory, Dictionary<string, string> expected, HashSet<string> found, List<KeyValuePair<string, string>> pending)
    {
        LockDirectory(directory);
        foreach (string path in Directory.EnumerateFileSystemEntries(directory))
        {
            FileAttributes attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
            if ((attributes & FileAttributes.Directory) != 0) { VerifyDirectory(root, path, expected, found, pending); continue; }
            string relative = path.Substring(root.TrimEnd(Path.DirectorySeparatorChar).Length + 1).Replace(Path.DirectorySeparatorChar, '/');
            if (relative.Equals("package-manifest.json", StringComparison.OrdinalIgnoreCase)) continue;
            string sha; if (!RelativePath(relative) || !expected.TryGetValue(relative, out sha) || !found.Add(relative)) throw new InvalidDataException();
            pending.Add(new KeyValuePair<string, string>(path, sha));
            // Deny writes/deletes until the worker exits. Verification must not leave
            // replaceable Node/modules between the hash check and execution.
        }
    }

    private static FileStream OpenRegular(string path)
    {
        path = LocalPath(path); LockDirectory(Path.GetDirectoryName(path));
        // OPEN_REPARSE_POINT prevents following a link inserted between enumeration
        // and opening. FileShare.Read denies replacing any verified executable/module.
        SafeFileHandle handle = CreateFile(path, 0x80000000, 1, IntPtr.Zero, 3, 0x00200000 | 0x08000000, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); throw new IOException(); }
        FileInformation information;
        if (!GetFileInformationByHandle(handle, out information) || information.Links != 1
            || (information.Attributes & (uint)(FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
        { handle.Dispose(); throw new InvalidDataException(); }
        return new FileStream(handle, FileAccess.Read, 4096, false);
    }

    private static string LocalPath(string path)
    {
        path = Path.GetFullPath(path);
        if (path.StartsWith(@"\\", StringComparison.Ordinal) || path.Length < 3 || path[1] != ':') throw new InvalidDataException();
        return path;
    }
    private static void LockDirectory(string path)
    {
        path = LocalPath(path); if (Directories.ContainsKey(path)) return;
        string parent = Path.GetDirectoryName(path); if (!String.IsNullOrEmpty(parent)) LockDirectory(parent);
        // Directory handles allow reads/writes by other software, but never deletion
        // or renaming while validated descendants are used. Cache only held handles.
        SafeFileHandle handle = CreateFile(path, 1, 3, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);
        FileInformation information;
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out information)
            || (information.Attributes & (uint)FileAttributes.Directory) == 0 || (information.Attributes & (uint)FileAttributes.ReparsePoint) != 0)
        { handle.Dispose(); throw new InvalidDataException(); }
        Directories.Add(path, handle);
    }

    private static bool RelativePath(string value)
    {
        if (String.IsNullOrEmpty(value) || value.StartsWith("/", StringComparison.Ordinal) || Regex.IsMatch(value, "[\\\\:\\x00-\\x1f\\x7f<>\"|?*]")) return false;
        foreach (string part in value.Split('/')) if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal)) return false;
        return true;
    }
    private static bool Same(string a, string b) { return Path.IsPathRooted(a) && String.Equals(Path.GetFullPath(a).TrimEnd('\\'), Path.GetFullPath(b).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase); }
    private static Dictionary<string, object> Object(object value) { Dictionary<string, object> result = value as Dictionary<string, object>; if (result == null) throw new InvalidDataException(); return result; }
    private static string Text(Dictionary<string, object> value, string name) { object result; if (!value.TryGetValue(name, out result) || !(result is string)) throw new InvalidDataException(); return (string)result; }
    private static long Integer(Dictionary<string, object> value, string name) { object result; if (!value.TryGetValue(name, out result) || !(result is int || result is long)) throw new InvalidDataException(); return Convert.ToInt64(result); }
    private static byte[] Read(FileStream stream) { using (MemoryStream output = new MemoryStream()) { stream.CopyTo(output); return output.ToArray(); } }
    private static string Hash(byte[] bytes) { using (SHA256 algorithm = SHA256.Create()) return Hex(algorithm.ComputeHash(bytes)); }
    private static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant(); }
    private static string Quote(string value) { return "\"" + Regex.Replace(Regex.Replace(value, "(\\\\*)\"", "$1$1\\\""), "(\\\\+)$", "$1$1") + "\""; }
}

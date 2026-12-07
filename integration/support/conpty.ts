import { windowsArgumentQuoter } from "./windows-program.js";

/** Compiled into the test's scratch folder. A Windows pseudo-console needs its output pipe drained while it exits. */
export const conptySource = String.raw`using System;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

internal static class Terminal
{
    const int ExtendedStartupInfo = 0x00080000;
    const int UseStandardHandles = 0x00000100;
    static readonly IntPtr PseudoConsoleAttribute = new IntPtr(0x00020016);

    [StructLayout(LayoutKind.Sequential)]
    struct Size { public short Columns, Rows; }

    [StructLayout(LayoutKind.Sequential)]
    struct Startup
    {
        public int Count;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public short Show, ReservedCount;
        public IntPtr ReservedBytes, In, Out, Error, Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Child { public IntPtr Process, Thread; public int ProcessId, ThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct Security { public int Count; public IntPtr Descriptor; public int Inherit; }

    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string name, uint access, int share, ref Security security,
        int disposition, int attributes, IntPtr template);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, int size);
    [DllImport("kernel32")]
    static extern int CreatePseudoConsole(Size size, SafeFileHandle input, SafeFileHandle output, int flags, out IntPtr console);
    [DllImport("kernel32")]
    static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr bytes, IntPtr previous, IntPtr returned);
    [DllImport("kernel32")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string program, StringBuilder command, IntPtr process, IntPtr thread,
        bool inherit, int flags, IntPtr env, string cwd, ref Startup startup, out Child child);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int exit);
    [DllImport("kernel32", SetLastError = true)]
    static extern int WaitForSingleObject(IntPtr handle, int milliseconds);
    [DllImport("kernel32")]
    static extern bool TerminateProcess(IntPtr handle, int exit);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    ${windowsArgumentQuoter}

    static Child Start(string[] args, IntPtr console)
    {
        IntPtr bytes = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
        var list = Marshal.AllocHGlobal(bytes);
        try
        {
            Check(InitializeProcThreadAttributeList(list, 1, 0, ref bytes));
            try
            {
                Check(UpdateProcThreadAttribute(list, 0, PseudoConsoleAttribute, console, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
                var startup = new Startup { Count = Marshal.SizeOf(typeof(Startup)), Attributes = list };
                var line = new StringBuilder(string.Join(" ", args.Select(Quote)));
                Child child;
                Check(CreateProcess(args[0], line, IntPtr.Zero, IntPtr.Zero, false, ExtendedStartupInfo,
                    IntPtr.Zero, null, ref startup, out child));
                return child;
            }
            finally { DeleteProcThreadAttributeList(list); }
        }
        finally { Marshal.FreeHGlobal(list); }
    }

    static int Wait(Child child)
    {
        try
        {
            if (WaitForSingleObject(child.Process, 30000) != 0)
            {
                TerminateProcess(child.Process, 1);
                throw new TimeoutException("The terminal command did not exit");
            }
            int exit;
            Check(GetExitCodeProcess(child.Process, out exit));
            return exit;
        }
        finally
        {
            CloseHandle(child.Thread);
            CloseHandle(child.Process);
        }
    }

    static SafeFileHandle ConsoleHandle(string name, uint access)
    {
        var security = new Security { Count = Marshal.SizeOf(typeof(Security)), Inherit = 1 };
        var handle = CreateFile(name, access, 3, ref security, 3, 0, IntPtr.Zero);
        Check(!handle.IsInvalid);
        return handle;
    }

    // Run inside the pseudo-console. Give the command actual console handles, not the runner's redirected streams.
    static int RunAttached(string[] args)
    {
        using (var input = ConsoleHandle("CONIN$", 0x80000000))
        using (var output = ConsoleHandle("CONOUT$", 0xc0000000))
        {
            var startup = new Startup {
                Count = Marshal.OffsetOf(typeof(Startup), "Attributes").ToInt32(), Flags = UseStandardHandles,
                In = input.DangerousGetHandle(), Out = output.DangerousGetHandle(), Error = output.DangerousGetHandle()
            };
            var line = new StringBuilder(string.Join(" ", args.Select(Quote)));
            Child child;
            Check(CreateProcess(args[0], line, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref startup, out child));
            return Wait(child);
        }
    }

    static int Main(string[] args)
    {
        if (args[0] == "--attached") return RunAttached(args.Skip(1).ToArray());
        var wrapped = new[] { Environment.GetCommandLineArgs()[0], "--attached" }.Concat(args).ToArray();
        SafeFileHandle input, writer, output, reader;
        Check(CreatePipe(out input, out writer, IntPtr.Zero, 0));
        using (input) using (writer)
        {
            Check(CreatePipe(out output, out reader, IntPtr.Zero, 0));
            using (output) using (reader)
            {
                IntPtr console;
                Marshal.ThrowExceptionForHR(CreatePseudoConsole(new Size { Columns = 120, Rows = 40 }, input, reader, 0, out console));
                using (var stream = new FileStream(output, FileAccess.Read))
                {
                    var drain = Task.Factory.StartNew(() => stream.CopyTo(Console.OpenStandardOutput()));
                    try
                    {
                        var child = Start(wrapped, console);
                        input.Dispose();
                        reader.Dispose();
                        return Wait(child);
                    }
                    finally
                    {
                        reader.Dispose();
                        ClosePseudoConsole(console);
                        drain.GetAwaiter().GetResult();
                    }
                }
            }
        }
    }
}
`;

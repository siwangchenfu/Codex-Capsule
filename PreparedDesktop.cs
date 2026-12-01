using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace Capsule {
    // Owns only the newly created process. Until Resume succeeds, disposal
    // cancels this launch without letting it open a window or take the app lock.
    public sealed class PreparedDesktop : IDisposable {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo {
            public int size;
            public string reserved, desktop, title;
            public int x, y, width, height, columns, rows, fill, flags;
            public short showWindow, reservedSize;
            public IntPtr reservedBytes, input, output, error;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo {
            public IntPtr process, thread;
            public int pid, tid;
        }
        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(string exe, StringBuilder command,
            IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags,
            IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo info);
        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags,
            StringBuilder name, ref int length);
        [DllImport("kernel32", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32")]
        private static extern bool TerminateProcess(IntPtr process, uint status);
        [DllImport("kernel32")]
        private static extern bool CloseHandle(IntPtr handle);

        private ProcessInfo info;
        private bool resumed;
        public int Id { get { return info.pid; } }

        public static PreparedDesktop Create(string entry, string expectedExe, string arguments) {
            var launch = new PreparedDesktop();
            var startup = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfo)) };
            // Windows resolves the registered alias, while GPT uses argv[0]
            // to select the same Chromium profile as a normal desktop launch.
            var command = new StringBuilder("\"" + expectedExe + "\" " + arguments);
            const uint createSuspended = 4;
            if (!CreateProcessW(entry, command, IntPtr.Zero, IntPtr.Zero, false,
                    createSuspended, IntPtr.Zero, Path.GetDirectoryName(expectedExe),
                    ref startup, out launch.info))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                int length = 32768;
                var image = new StringBuilder(length);
                if (!QueryFullProcessImageNameW(launch.info.process, 0, image, ref length))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if (!String.Equals(expectedExe, image.ToString(), StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Windows resolved a different executable.");
                return launch;
            } catch {
                launch.Dispose();
                throw;
            }
        }
        public void Resume() {
            if (info.thread == IntPtr.Zero || resumed) throw new InvalidOperationException();
            if (ResumeThread(info.thread) == UInt32.MaxValue)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            resumed = true;
        }
        public void Dispose() {
            if (info.process == IntPtr.Zero) return;
            if (!resumed) TerminateProcess(info.process, 1);
            CloseHandle(info.thread);
            CloseHandle(info.process);
            info = new ProcessInfo();
        }
    }
}

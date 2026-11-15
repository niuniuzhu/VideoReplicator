"""Read identity, write time and NTFS change time together during directory enumeration."""
import ctypes
from ctypes import wintypes
import os
import struct


_kernel = ctypes.WinDLL("kernel32", use_last_error=True)
_open = _kernel.CreateFileW
_open.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                  wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
_open.restype = wintypes.HANDLE
_query = _kernel.GetFileInformationByHandleEx
_query.argtypes = (wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD)
_query.restype = wintypes.BOOL
_close = _kernel.CloseHandle
_close.argtypes = (wintypes.HANDLE,)
_close.restype = wintypes.BOOL

# FILE_ID_EXTD_DIR_INFO, through the 128-bit file ID preceding the UTF-16 name.
# https://learn.microsoft.com/windows/win32/api/winbase/ns-winbase-file_id_extd_dir_info
_entry = struct.Struct(
    "<I4x"       # Next offset, then skip the file index.
    "16xqqq8x"   # Skip creation/access times; read write time, change time and EOF.
    "II8x16s"    # Attributes and name length; skip EA size and reparse tag before the ID.
)


def file_versions(directory):
    # FILE_LIST_DIRECTORY, share read/write/delete, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS.
    handle = _open(os.fspath(directory), 1, 7, None, 3, 0x02000000, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    buffer = ctypes.create_string_buffer(64 * 1024)
    files = {}
    try:
        while _query(handle, 0x13, buffer, len(buffer)):  # FileIdExtdDirectoryInfo
            offset = 0
            while True:
                step, written, changed, size, flags, length, identity = _entry.unpack_from(buffer, offset)
                start = offset + _entry.size
                name = buffer[start:start + length].decode("utf-16-le", "surrogatepass")
                if name.lower().endswith(".json"):
                    if flags & (0x400 | 0x10) or not changed or not any(identity):
                        raise OSError("File has no reliable local version")
                    files[name] = (written, changed, size, identity)
                if not step:
                    break
                offset += step
        error = ctypes.get_last_error()
        if error != 18:  # ERROR_NO_MORE_FILES
            raise ctypes.WinError(error)
    finally:
        _close(handle)
    return files

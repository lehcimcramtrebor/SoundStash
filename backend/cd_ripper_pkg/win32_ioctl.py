"""Win32 IOCTL transport layer for optical CD-ROM drives.

Provides ctypes structures aligned for Windows x64, an injectable
``CdDriveTransport`` protocol for hardware-free unit testing, and the
``Win32CdDriveTransport`` implementation using ``GENERIC_READ`` only
(zero administrator privileges / zero UAC required).
"""

from __future__ import annotations

import ctypes
import sys
import threading
import time
from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable

# ---------------------------------------------------------------------------
# Win32 IOCTL & API Constants
# ---------------------------------------------------------------------------

FILE_DEVICE_CD_ROM = 0x00000002
FILE_DEVICE_MASS_STORAGE = 0x0000002D

METHOD_BUFFERED = 0
METHOD_IN_DIRECT = 1
METHOD_OUT_DIRECT = 2
METHOD_NEITHER = 3

FILE_ANY_ACCESS = 0
FILE_READ_ACCESS = 1
FILE_WRITE_ACCESS = 2


def ctl_code(device_type: int, function: int, method: int, access: int) -> int:
    """Compute a Win32 CTL_CODE value."""
    return (device_type << 16) | (access << 14) | (function << 2) | method


IOCTL_CDROM_READ_TOC = ctl_code(
    FILE_DEVICE_CD_ROM, 0x0000, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_CDROM_RAW_READ = ctl_code(
    FILE_DEVICE_CD_ROM, 0x000F, METHOD_OUT_DIRECT, FILE_READ_ACCESS
)
IOCTL_CDROM_READ_TOC_EX = ctl_code(
    FILE_DEVICE_CD_ROM, 0x0015, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_CDROM_SET_SPEED = ctl_code(
    FILE_DEVICE_CD_ROM, 0x0018, METHOD_BUFFERED, FILE_READ_ACCESS
)

CDROM_SPEED_REQUEST_SET = 0
CDROM_DEFAULT_ROTATION = 0
CDROM_MAX_SPEED_KBPS = 0xFFFF
CDDA_1X_KBPS = 176.4

IOCTL_STORAGE_CHECK_VERIFY = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0200, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_STORAGE_CHECK_VERIFY2 = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0200, METHOD_BUFFERED, FILE_ANY_ACCESS
)
IOCTL_STORAGE_EJECT_MEDIA = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0202, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_STORAGE_LOAD_MEDIA = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0203, METHOD_BUFFERED, FILE_READ_ACCESS
)

# CDROM_READ_TOC_EX formats
CDROM_READ_TOC_EX_FORMAT_TOC = 0x00
CDROM_READ_TOC_EX_FORMAT_SESSION = 0x01
CDROM_READ_TOC_EX_FORMAT_FULL_TOC = 0x02
CDROM_READ_TOC_EX_FORMAT_PMA = 0x03
CDROM_READ_TOC_EX_FORMAT_ATIP = 0x04
CDROM_READ_TOC_EX_FORMAT_CDTEXT = 0x05

# TRACK_MODE_TYPE enum (ntddcdrm.h)
TRACK_MODE_YELLOW_MODE2 = 0
TRACK_MODE_XA_FORM2 = 1
TRACK_MODE_CDDA = 2
TRACK_MODE_RAW_WITH_C2_AND_SUBCODE = 3
TRACK_MODE_RAW_WITH_C2 = 4
TRACK_MODE_RAW_WITH_SUBCODE = 5

# Sector geometry and transfer caps
DISK_OFFSET_SECTOR_SIZE = 2048
SECTOR_SIZE_CDDA = 2352
SECTOR_SIZE_RAW_WITH_C2 = 2646

MAX_SECTORS_CDDA = 20
MAX_SECTORS_RAW_WITH_C2 = 16

MODE_SECTOR_CONFIG: dict[int, tuple[int, int]] = {
    TRACK_MODE_CDDA: (SECTOR_SIZE_CDDA, MAX_SECTORS_CDDA),
    TRACK_MODE_RAW_WITH_C2: (SECTOR_SIZE_RAW_WITH_C2, MAX_SECTORS_RAW_WITH_C2),
}

# Win32 file / drive / sync constants
DRIVE_CDROM = 5
SEM_FAILCRITICALERRORS = 0x0001
SEM_NOOPENFILEERRORBOX = 0x8000

GENERIC_READ = 0x80000000
FILE_SHARE_READ = 0x00000001
FILE_SHARE_WRITE = 0x00000002
OPEN_EXISTING = 3
FILE_FLAG_OVERLAPPED = 0x40000000
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

ERROR_INVALID_HANDLE = 6
ERROR_NOT_READY = 21
ERROR_NO_SUCH_DEVICE = 433
ERROR_OPERATION_ABORTED = 995
ERROR_IO_PENDING = 997
ERROR_NO_MEDIA_IN_DRIVE = 1112
ERROR_MEDIA_CHANGED = 1110

WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
WAIT_FAILED = 0xFFFFFFFF

MAXIMUM_NUMBER_TRACKS = 100
MAXIMUM_FULL_TOC_DESCRIPTORS = 256


# ---------------------------------------------------------------------------
# ctypes Structures (Windows SDK ntddcdrm.h / minwinbase.h)
# ---------------------------------------------------------------------------


class TRACK_DATA(ctypes.Structure):
    """8-byte TRACK_DATA structure from ntddcdrm.h."""

    _fields_ = [
        ("Reserved", ctypes.c_ubyte),
        ("ControlAdr", ctypes.c_ubyte),
        ("TrackNumber", ctypes.c_ubyte),
        ("Reserved1", ctypes.c_ubyte),
        ("Address", ctypes.c_ubyte * 4),
    ]

    @property
    def control(self) -> int:
        return int(self.ControlAdr) & 0x0F

    @property
    def adr(self) -> int:
        return (int(self.ControlAdr) >> 4) & 0x0F


class CDROM_TOC(ctypes.Structure):
    """804-byte CDROM_TOC structure from ntddcdrm.h."""

    _fields_ = [
        ("Length", ctypes.c_ubyte * 2),
        ("FirstTrack", ctypes.c_ubyte),
        ("LastTrack", ctypes.c_ubyte),
        ("TrackData", TRACK_DATA * MAXIMUM_NUMBER_TRACKS),
    ]

    @property
    def data_length(self) -> int:
        return (int(self.Length[0]) << 8) | int(self.Length[1])


class CDROM_READ_TOC_EX(ctypes.Structure):
    """4-byte CDROM_READ_TOC_EX input structure from ntddcdrm.h."""

    _fields_ = [
        ("FormatAndFlags", ctypes.c_ubyte),
        ("SessionTrack", ctypes.c_ubyte),
        ("Reserved2", ctypes.c_ubyte),
        ("Reserved3", ctypes.c_ubyte),
    ]

    @classmethod
    def create(
        cls,
        format_code: int,
        msf: bool = True,
        session_track: int = 0,
    ) -> "CDROM_READ_TOC_EX":
        flags = (format_code & 0x0F) | (0x80 if msf else 0x00)
        return cls(flags, session_track & 0xFF, 0, 0)

    @property
    def format_code(self) -> int:
        return int(self.FormatAndFlags) & 0x0F

    @property
    def msf(self) -> bool:
        return bool(int(self.FormatAndFlags) & 0x80)


class CDROM_TOC_FULL_TOC_DATA_BLOCK(ctypes.Structure):
    """11-byte packed descriptor inside CDROM_TOC_FULL_TOC_DATA."""

    _pack_ = 1
    _fields_ = [
        ("SessionNumber", ctypes.c_ubyte),
        ("ControlAdr", ctypes.c_ubyte),
        ("Reserved1", ctypes.c_ubyte),
        ("Point", ctypes.c_ubyte),
        ("MsfExtra", ctypes.c_ubyte * 3),
        ("Zero", ctypes.c_ubyte),
        ("Msf", ctypes.c_ubyte * 3),
    ]

    @property
    def control(self) -> int:
        return int(self.ControlAdr) & 0x0F

    @property
    def adr(self) -> int:
        return (int(self.ControlAdr) >> 4) & 0x0F


class CDROM_TOC_FULL_TOC_DATA(ctypes.Structure):
    """CDROM_TOC_FULL_TOC_DATA header + fixed descriptor buffer."""

    _pack_ = 1
    _fields_ = [
        ("Length", ctypes.c_ubyte * 2),
        ("FirstCompleteSession", ctypes.c_ubyte),
        ("LastCompleteSession", ctypes.c_ubyte),
        ("Descriptors", CDROM_TOC_FULL_TOC_DATA_BLOCK * MAXIMUM_FULL_TOC_DESCRIPTORS),
    ]

    @property
    def data_length(self) -> int:
        return (int(self.Length[0]) << 8) | int(self.Length[1])


class RAW_READ_INFO(ctypes.Structure):
    """16-byte x64-aligned RAW_READ_INFO structure from ntddcdrm.h."""

    _fields_ = [
        ("DiskOffset", ctypes.c_int64),
        ("SectorCount", ctypes.c_uint32),
        ("TrackMode", ctypes.c_uint32),
    ]


class CDROM_SET_SPEED(ctypes.Structure):
    """12-byte CDROM_SET_SPEED structure from ntddcdrm.h."""

    _fields_ = [
        ("RequestType", ctypes.c_uint32),
        ("ReadSpeed", ctypes.c_uint16),
        ("WriteSpeed", ctypes.c_uint16),
        ("RotationControl", ctypes.c_uint32),
    ]


class OVERLAPPED(ctypes.Structure):
    """Win32 OVERLAPPED structure for asynchronous DeviceIoControl."""

    _fields_ = [
        ("Internal", ctypes.c_void_p),
        ("InternalHigh", ctypes.c_void_p),
        ("Offset", ctypes.c_uint32),
        ("OffsetHigh", ctypes.c_uint32),
        ("hEvent", ctypes.c_void_p),
    ]


# ---------------------------------------------------------------------------
# Exceptions & Domain DTOs
# ---------------------------------------------------------------------------


class CdDriveError(OSError):
    """Base error raised by optical drive transport operations."""

    def __init__(self, message: str, winerror: int | None = None) -> None:
        super().__init__(message)
        self.winerror = winerror


class CdMediaNotReadyError(CdDriveError):
    """Raised when no disc is present or the drive is not ready."""


class CdReadTimeoutError(CdDriveError):
    """Raised when an overlapped IOCTL exceeds its timeout."""


class CdReadCancelledError(CdDriveError):
    """Raised when an overlapped IOCTL is cancelled via cancel_event."""


@dataclass(frozen=True)
class DriveInfo:
    """Represents a detected optical drive on Windows."""

    letter: str
    device_path: str
    root_path: str


@dataclass(frozen=True)
class RawTocTrack:
    """Single entry decoded from CDROM_TOC.TrackData."""

    track_number: int
    control: int
    adr: int
    minutes: int
    seconds: int
    frames: int


@dataclass(frozen=True)
class RawToc:
    """Decoded standard CDROM_TOC payload."""

    first_track: int
    last_track: int
    tracks: tuple[RawTocTrack, ...]


@dataclass(frozen=True)
class FullTocEntry:
    """Single descriptor decoded from CDROM_TOC_FULL_TOC_DATA."""

    session_number: int
    control: int
    adr: int
    point: int
    msf_extra: tuple[int, int, int]
    msf: tuple[int, int, int]


@dataclass(frozen=True)
class FullToc:
    """Decoded FULL_TOC (format 0x02) payload."""

    first_session: int
    last_session: int
    entries: tuple[FullTocEntry, ...]


# ---------------------------------------------------------------------------
# Injectable Transport Protocol
# ---------------------------------------------------------------------------


@runtime_checkable
class CdDriveTransport(Protocol):
    """Injectable transport protocol for optical drive I/O."""

    def list_drives(self) -> list[DriveInfo]:
        """Enumerate available optical drives."""
        ...

    def open_drive(self, drive_letter: str) -> Any:
        """Open a read-only handle to the optical drive."""
        ...

    def close_drive(self, handle: Any) -> None:
        """Close a previously opened drive handle."""
        ...

    def check_media(self, handle: Any) -> bool:
        """Return True if a disc is present and ready in the drive."""
        ...

    def eject(self, handle: Any) -> None:
        """Eject the disc tray."""
        ...

    def read_toc(self, handle: Any) -> RawToc:
        """Read standard TOC via IOCTL_CDROM_READ_TOC."""
        ...

    def read_full_toc(self, handle: Any) -> FullToc:
        """Read full multi-session TOC via IOCTL_CDROM_READ_TOC_EX (0x02)."""
        ...

    def read_cdtext(self, handle: Any) -> bytes:
        """Read raw CD-Text pack bytes via IOCTL_CDROM_READ_TOC_EX (0x05)."""
        ...

    def set_drive_speed(
        self,
        handle: Any,
        speed_x: int | None = None,
        timeout_ms: int = 3000,
    ) -> bool:
        """Best-effort drive read speed configuration via IOCTL_CDROM_SET_SPEED."""
        ...

    def read_raw_sectors(
        self,
        handle: Any,
        lba: int,
        count: int,
        mode: int = TRACK_MODE_CDDA,
        timeout_ms: int = 10000,
        cancel_event: threading.Event | None = None,
    ) -> bytes:
        """Read raw audio/C2 sectors via IOCTL_CDROM_RAW_READ."""
        ...


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def normalize_drive_letter(drive_letter: str) -> tuple[str, str, str]:
    """Normalize drive input ('E', 'E:', 'E:\\', '\\\\.\\E:') to (letter, device_path, root_path)."""
    cleaned = drive_letter.strip()
    if cleaned.startswith("\\\\.\\"):
        cleaned = cleaned[4:]
    if cleaned.endswith("\\") or cleaned.endswith("/"):
        cleaned = cleaned[:-1]
    if cleaned.endswith(":"):
        cleaned = cleaned[:-1]
    if len(cleaned) != 1 or not cleaned.isalpha():
        raise ValueError(f"Invalid Windows drive letter: {drive_letter!r}")
    upper = cleaned.upper()
    return f"{upper}:", f"\\\\.\\{upper}:", f"{upper}:\\"


def speed_x_to_kbps(speed_x: int | None) -> int:
    """Convert audio CD read speed multiplier (e.g. 8 -> 1411 KB/s, None/0 -> 0xFFFF max)."""
    if speed_x is None or int(speed_x) <= 0:
        return CDROM_MAX_SPEED_KBPS
    kbps = int(round(int(speed_x) * CDDA_1X_KBPS))
    return max(176, min(CDROM_MAX_SPEED_KBPS, kbps))


def validate_raw_read_params(lba: int, count: int, mode: int) -> tuple[int, int]:
    """Validate raw sector read parameters and return (sector_size, disk_offset)."""
    if lba < 0:
        raise ValueError(f"LBA must be non-negative, got {lba}")
    if count < 1:
        raise ValueError(f"Sector count must be >= 1, got {count}")
    if mode not in MODE_SECTOR_CONFIG:
        raise ValueError(
            f"Unsupported raw read mode {mode}; expected CDDA ({TRACK_MODE_CDDA}) "
            f"or RawWithC2 ({TRACK_MODE_RAW_WITH_C2})"
        )
    sector_size, max_sectors = MODE_SECTOR_CONFIG[mode]
    if count > max_sectors:
        raise ValueError(
            f"Sector count {count} exceeds maximum {max_sectors} for mode {mode}"
        )
    disk_offset = lba * DISK_OFFSET_SECTOR_SIZE
    return sector_size, disk_offset


# ---------------------------------------------------------------------------
# Win32 Implementation
# ---------------------------------------------------------------------------


class Win32CdDriveTransport:
    """Windows ctypes implementation of ``CdDriveTransport``.

    Opens drives exclusively with ``GENERIC_READ`` (no administrator rights).
    Uses ``FILE_FLAG_OVERLAPPED`` + ``WaitForSingleObject`` + ``CancelIoEx``
    for timeout-safe and cancellable IOCTLs.
    """

    def __init__(self, poll_interval_ms: int = 50) -> None:
        self._poll_interval_ms = max(5, int(poll_interval_ms))
        self._kernel32 = self._load_kernel32()

    @staticmethod
    def _load_kernel32() -> Any:
        if sys.platform != "win32":
            return None
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        kernel32.SetErrorMode.argtypes = [ctypes.c_uint32]
        kernel32.SetErrorMode.restype = ctypes.c_uint32

        kernel32.GetLogicalDrives.argtypes = []
        kernel32.GetLogicalDrives.restype = ctypes.c_uint32

        kernel32.GetDriveTypeW.argtypes = [ctypes.c_wchar_p]
        kernel32.GetDriveTypeW.restype = ctypes.c_uint32

        kernel32.CreateFileW.argtypes = [
            ctypes.c_wchar_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
        ]
        kernel32.CreateFileW.restype = ctypes.c_void_p

        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int

        kernel32.DeviceIoControl.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(ctypes.c_uint32),
            ctypes.POINTER(OVERLAPPED),
        ]
        kernel32.DeviceIoControl.restype = ctypes.c_int

        kernel32.CreateEventW.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_wchar_p,
        ]
        kernel32.CreateEventW.restype = ctypes.c_void_p

        kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.WaitForSingleObject.restype = ctypes.c_uint32

        kernel32.GetOverlappedResult.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(OVERLAPPED),
            ctypes.POINTER(ctypes.c_uint32),
            ctypes.c_int,
        ]
        kernel32.GetOverlappedResult.restype = ctypes.c_int

        kernel32.CancelIoEx.argtypes = [ctypes.c_void_p, ctypes.POINTER(OVERLAPPED)]
        kernel32.CancelIoEx.restype = ctypes.c_int

        return kernel32

    def _require_kernel32(self) -> Any:
        if self._kernel32 is None:
            raise CdDriveError("Win32CdDriveTransport is only supported on Windows")
        return self._kernel32

    def list_drives(self) -> list[DriveInfo]:
        """Return all Windows logical drives with type DRIVE_CDROM (5)."""
        if self._kernel32 is None:
            return []

        k32 = self._kernel32
        drives: list[DriveInfo] = []
        prev_mode = k32.SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX)
        try:
            bitmask = int(k32.GetLogicalDrives())
            for idx in range(26):
                if not (bitmask & (1 << idx)):
                    continue
                char = chr(ord("A") + idx)
                root_path = f"{char}:\\"
                drive_type = int(k32.GetDriveTypeW(root_path))
                if drive_type == DRIVE_CDROM:
                    drives.append(
                        DriveInfo(
                            letter=f"{char}:",
                            device_path=f"\\\\.\\{char}:",
                            root_path=root_path,
                        )
                    )
        finally:
            k32.SetErrorMode(prev_mode)
        return drives

    def open_drive(self, drive_letter: str) -> int:
        """Open optical drive with GENERIC_READ only and FILE_FLAG_OVERLAPPED."""
        k32 = self._require_kernel32()
        _, device_path, _ = normalize_drive_letter(drive_letter)

        handle = k32.CreateFileW(
            device_path,
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            None,
        )
        if not handle or handle == INVALID_HANDLE_VALUE:
            err = ctypes.get_last_error()
            raise CdDriveError(
                f"Failed to open optical drive {device_path} (winerror={err})",
                winerror=err,
            )
        return int(handle)

    def close_drive(self, handle: Any) -> None:
        """Close a Win32 drive handle safely."""
        if not handle or handle == INVALID_HANDLE_VALUE or self._kernel32 is None:
            return
        self._kernel32.CloseHandle(ctypes.c_void_p(int(handle)))

    def _ioctl_overlapped(
        self,
        handle: Any,
        ioctl_code: int,
        in_buf: Any | None,
        in_size: int,
        out_buf: Any | None,
        out_size: int,
        timeout_ms: int = 10000,
        cancel_event: threading.Event | None = None,
    ) -> int:
        """Execute an overlapped DeviceIoControl with timeout and cancellation."""
        k32 = self._require_kernel32()
        if cancel_event is not None and cancel_event.is_set():
            raise CdReadCancelledError("IOCTL cancelled before submission")

        h_event = k32.CreateEventW(None, 1, 0, None)
        if not h_event:
            err = ctypes.get_last_error()
            raise CdDriveError(
                f"CreateEventW failed for IOCTL 0x{ioctl_code:08X} (winerror={err})",
                winerror=err,
            )

        overlapped = OVERLAPPED()
        overlapped.hEvent = h_event
        bytes_returned = ctypes.c_uint32(0)

        in_ptr = ctypes.byref(in_buf) if in_buf is not None else None
        out_ptr = ctypes.byref(out_buf) if out_buf is not None else None

        try:
            ok = k32.DeviceIoControl(
                ctypes.c_void_p(int(handle)),
                ioctl_code,
                in_ptr,
                in_size,
                out_ptr,
                out_size,
                ctypes.byref(bytes_returned),
                ctypes.byref(overlapped),
            )
            if ok:
                return int(bytes_returned.value)

            err = ctypes.get_last_error()
            if err != ERROR_IO_PENDING:
                self._raise_winerror(ioctl_code, err)

            deadline = time.monotonic() + (max(1, int(timeout_ms)) / 1000.0)
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    self._cancel_io(handle, overlapped, h_event)
                    raise CdReadCancelledError(
                        f"IOCTL 0x{ioctl_code:08X} cancelled by caller"
                    )

                remaining_ms = int((deadline - time.monotonic()) * 1000.0)
                if remaining_ms <= 0:
                    self._cancel_io(handle, overlapped, h_event)
                    raise CdReadTimeoutError(
                        f"IOCTL 0x{ioctl_code:08X} timed out after {timeout_ms} ms"
                    )

                wait_slice = min(self._poll_interval_ms, remaining_ms)
                wait_res = int(k32.WaitForSingleObject(h_event, wait_slice))
                if wait_res == WAIT_OBJECT_0:
                    break
                if wait_res == WAIT_TIMEOUT:
                    continue
                wait_err = ctypes.get_last_error()
                self._cancel_io(handle, overlapped, h_event)
                raise CdDriveError(
                    f"WaitForSingleObject failed for IOCTL 0x{ioctl_code:08X} (winerror={wait_err})",
                    winerror=wait_err,
                )

            got = k32.GetOverlappedResult(
                ctypes.c_void_p(int(handle)),
                ctypes.byref(overlapped),
                ctypes.byref(bytes_returned),
                0,
            )
            if not got:
                err = ctypes.get_last_error()
                if err == ERROR_OPERATION_ABORTED:
                    raise CdReadCancelledError(
                        f"IOCTL 0x{ioctl_code:08X} aborted", winerror=err
                    )
                self._raise_winerror(ioctl_code, err)

            return int(bytes_returned.value)
        finally:
            k32.CloseHandle(h_event)

    def _cancel_io(self, handle: Any, overlapped: OVERLAPPED, h_event: Any) -> None:
        """Issue CancelIoEx with a strictly bounded 300 ms wait so USB hangs never block."""
        k32 = self._kernel32
        if k32 is None:
            return
        k32.CancelIoEx(ctypes.c_void_p(int(handle)), ctypes.byref(overlapped))
        k32.WaitForSingleObject(h_event, 300)

    @staticmethod
    def _raise_winerror(ioctl_code: int, err: int) -> None:
        if err in (ERROR_NOT_READY, ERROR_NO_MEDIA_IN_DRIVE):
            raise CdMediaNotReadyError(
                f"Drive not ready or no media present for IOCTL 0x{ioctl_code:08X} (winerror={err})",
                winerror=err,
            )
        raise CdDriveError(
            f"DeviceIoControl failed for IOCTL 0x{ioctl_code:08X} (winerror={err})",
            winerror=err,
        )

    def check_media(self, handle: Any) -> bool:
        """Check whether media is loaded and ready using IOCTL_STORAGE_CHECK_VERIFY2."""
        for ioctl in (IOCTL_STORAGE_CHECK_VERIFY2, IOCTL_STORAGE_CHECK_VERIFY):
            try:
                self._ioctl_overlapped(handle, ioctl, None, 0, None, 0, timeout_ms=5000)
                return True
            except CdMediaNotReadyError:
                return False
            except CdDriveError as exc:
                if exc.winerror == ERROR_MEDIA_CHANGED:
                    return True
                if ioctl == IOCTL_STORAGE_CHECK_VERIFY:
                    return False
        return False

    def eject(self, handle: Any) -> None:
        """Eject optical media using IOCTL_STORAGE_EJECT_MEDIA."""
        self._ioctl_overlapped(
            handle,
            IOCTL_STORAGE_EJECT_MEDIA,
            None,
            0,
            None,
            0,
            timeout_ms=10000,
        )

    def read_toc(self, handle: Any) -> RawToc:
        """Read standard CDROM_TOC using IOCTL_CDROM_READ_TOC."""
        toc = CDROM_TOC()
        returned = self._ioctl_overlapped(
            handle,
            IOCTL_CDROM_READ_TOC,
            None,
            0,
            toc,
            ctypes.sizeof(toc),
            timeout_ms=10000,
        )
        if returned < 4:
            raise CdDriveError(f"Short CDROM_TOC response: {returned} bytes")

        track_bytes = max(0, min(returned - 4, toc.data_length - 2))
        track_count = min(MAXIMUM_NUMBER_TRACKS, track_bytes // ctypes.sizeof(TRACK_DATA))

        tracks: list[RawTocTrack] = []
        for idx in range(track_count):
            td = toc.TrackData[idx]
            tracks.append(
                RawTocTrack(
                    track_number=int(td.TrackNumber),
                    control=td.control,
                    adr=td.adr,
                    minutes=int(td.Address[1]),
                    seconds=int(td.Address[2]),
                    frames=int(td.Address[3]),
                )
            )

        return RawToc(
            first_track=int(toc.FirstTrack),
            last_track=int(toc.LastTrack),
            tracks=tuple(tracks),
        )

    def read_full_toc(self, handle: Any) -> FullToc:
        """Read multi-session FULL_TOC using IOCTL_CDROM_READ_TOC_EX (format 0x02)."""
        req = CDROM_READ_TOC_EX.create(
            format_code=CDROM_READ_TOC_EX_FORMAT_FULL_TOC,
            msf=True,
            session_track=1,
        )
        full_toc = CDROM_TOC_FULL_TOC_DATA()
        returned = self._ioctl_overlapped(
            handle,
            IOCTL_CDROM_READ_TOC_EX,
            req,
            ctypes.sizeof(req),
            full_toc,
            ctypes.sizeof(full_toc),
            timeout_ms=10000,
        )
        if returned < 4:
            raise CdDriveError(f"Short FULL_TOC response: {returned} bytes")

        desc_size = ctypes.sizeof(CDROM_TOC_FULL_TOC_DATA_BLOCK)
        payload_bytes = max(0, min(returned - 4, full_toc.data_length - 2))
        desc_count = min(MAXIMUM_FULL_TOC_DESCRIPTORS, payload_bytes // desc_size)

        entries: list[FullTocEntry] = []
        for idx in range(desc_count):
            blk = full_toc.Descriptors[idx]
            entries.append(
                FullTocEntry(
                    session_number=int(blk.SessionNumber),
                    control=blk.control,
                    adr=blk.adr,
                    point=int(blk.Point),
                    msf_extra=(
                        int(blk.MsfExtra[0]),
                        int(blk.MsfExtra[1]),
                        int(blk.MsfExtra[2]),
                    ),
                    msf=(
                        int(blk.Msf[0]),
                        int(blk.Msf[1]),
                        int(blk.Msf[2]),
                    ),
                )
            )

        return FullToc(
            first_session=int(full_toc.FirstCompleteSession),
            last_session=int(full_toc.LastCompleteSession),
            entries=tuple(entries),
        )

    def read_cdtext(self, handle: Any) -> bytes:
        """Read raw CD-Text pack bytes using IOCTL_CDROM_READ_TOC_EX (format 0x05)."""
        req = CDROM_READ_TOC_EX.create(
            format_code=CDROM_READ_TOC_EX_FORMAT_CDTEXT,
            msf=False,
            session_track=0,
        )
        # Standard CD-Text buffer: 4-byte header + up to 256 packs * 18 bytes = 4612 bytes
        buf_size = 4 + (256 * 18)
        out_buf = (ctypes.c_ubyte * buf_size)()
        try:
            returned = self._ioctl_overlapped(
                handle,
                IOCTL_CDROM_READ_TOC_EX,
                req,
                ctypes.sizeof(req),
                out_buf,
                buf_size,
                timeout_ms=10000,
            )
        except CdDriveError:
            return b""

        if returned <= 4:
            return b""

        declared_len = (int(out_buf[0]) << 8) | int(out_buf[1])
        payload_len = max(0, min(returned - 4, declared_len - 2))
        if payload_len == 0:
            return b""
        return bytes(out_buf[4 : 4 + payload_len])

    def set_drive_speed(
        self,
        handle: Any,
        speed_x: int | None = None,
        timeout_ms: int = 3000,
    ) -> bool:
        """Best-effort IOCTL_CDROM_SET_SPEED (0xFFFF for max, or N*176.4 KB/s).

        Never raises or blocks on USB slim bridges that reject or ignore the IOCTL.
        """
        req = CDROM_SET_SPEED()
        req.RequestType = CDROM_SPEED_REQUEST_SET
        req.ReadSpeed = speed_x_to_kbps(speed_x)
        req.WriteSpeed = 0
        req.RotationControl = CDROM_DEFAULT_ROTATION
        try:
            self._ioctl_overlapped(
                handle,
                IOCTL_CDROM_SET_SPEED,
                req,
                ctypes.sizeof(req),
                None,
                0,
                timeout_ms=min(3000, max(500, int(timeout_ms))),
            )
            return True
        except Exception as exc:
            import logging

            logging.getLogger("soundstash.cd_ripper_pkg.win32_ioctl").warning(
                f"IOCTL_CDROM_SET_SPEED (speed_x={speed_x}, kbps={req.ReadSpeed}) ignored/rejected by drive: {exc}"
            )
            return False

    def read_raw_sectors(
        self,
        handle: Any,
        lba: int,
        count: int,
        mode: int = TRACK_MODE_CDDA,
        timeout_ms: int = 10000,
        cancel_event: threading.Event | None = None,
    ) -> bytes:
        """Read raw CD sectors via IOCTL_CDROM_RAW_READ.

        Transfer count is capped at <= 20 sectors for CDDA (2352 B/sector)
        and <= 16 sectors for RawWithC2 (2646 B/sector).
        """
        sector_size, disk_offset = validate_raw_read_params(lba, count, mode)

        req = RAW_READ_INFO()
        req.DiskOffset = disk_offset
        req.SectorCount = count
        req.TrackMode = mode

        out_size = count * sector_size
        out_buf = (ctypes.c_ubyte * out_size)()

        returned = self._ioctl_overlapped(
            handle,
            IOCTL_CDROM_RAW_READ,
            req,
            ctypes.sizeof(req),
            out_buf,
            out_size,
            timeout_ms=timeout_ms,
            cancel_event=cancel_event,
        )
        return bytes(out_buf[:returned])

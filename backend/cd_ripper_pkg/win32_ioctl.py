"""Win32 IOCTL transport layer for optical CD-ROM drives.

Provides ctypes structures aligned for Windows x64, an injectable
``CdDriveTransport`` protocol for hardware-free unit testing, and the
``Win32CdDriveTransport`` implementation using ``GENERIC_READ`` only
(zero administrator privileges / zero UAC required).
"""

from __future__ import annotations

import ctypes
import logging
import math
import struct
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Protocol, runtime_checkable

logger = logging.getLogger("soundstash.cd_ripper_pkg.win32_ioctl")

# ---------------------------------------------------------------------------
# Win32 IOCTL & API Constants
# ---------------------------------------------------------------------------

FILE_DEVICE_CD_ROM = 0x00000002
FILE_DEVICE_CONTROLLER = 0x00000004
FILE_DEVICE_FILE_SYSTEM = 0x00000009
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
IOCTL_SCSI_PASS_THROUGH_DIRECT = ctl_code(
    FILE_DEVICE_CONTROLLER,
    0x0405,
    METHOD_BUFFERED,
    FILE_READ_ACCESS | FILE_WRITE_ACCESS,
)

CDROM_SPEED_REQUEST_SET = 0
CDROM_SPEED_REQUEST_STREAMING = 1
CDROM_DEFAULT_ROTATION = 0
CDROM_CAV_ROTATION = 1
CDROM_MAX_SPEED_KBPS = 0xFFFF
CDDA_1X_KBPS = 176.4
STREAMING_TIME_MS = 1000
STREAMING_DEFAULT_END_LBA = 0xFFFFFFFF

# SCSI Pass-Through constants (ntddscsi.h)
SCSI_IOCTL_DATA_OUT = 0
SCSI_IOCTL_DATA_IN = 1
SCSI_IOCTL_DATA_UNSPECIFIED = 2
SCSI_SENSE_BUFFER_SIZE = 32
SCSI_STATUS_GOOD = 0x00
SCSI_STATUS_CHECK_CONDITION = 0x02

SCSI_CMD_SET_STREAMING = 0xB6
SCSI_CMD_SET_CD_SPEED = 0xBB
SCSI_CMD_READ_CD = 0xBE
SCSI_TIMEOUT_MIN_SEC = 1
SCSI_TIMEOUT_MAX_SEC = 15
DEFAULT_READ_TIMEOUT_MS = 12000

IOCTL_STORAGE_CHECK_VERIFY = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0200, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_STORAGE_CHECK_VERIFY2 = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0200, METHOD_BUFFERED, FILE_ANY_ACCESS
)
IOCTL_STORAGE_MEDIA_REMOVAL = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0201, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_STORAGE_EJECT_MEDIA = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0202, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_STORAGE_LOAD_MEDIA = ctl_code(
    FILE_DEVICE_MASS_STORAGE, 0x0203, METHOD_BUFFERED, FILE_READ_ACCESS
)
FSCTL_LOCK_VOLUME = ctl_code(
    FILE_DEVICE_FILE_SYSTEM, 0x0006, METHOD_BUFFERED, FILE_ANY_ACCESS
)
FSCTL_DISMOUNT_VOLUME = ctl_code(
    FILE_DEVICE_FILE_SYSTEM, 0x0008, METHOD_BUFFERED, FILE_ANY_ACCESS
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

MAX_SECTORS_CDDA = 26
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
GENERIC_WRITE = 0x40000000
FILE_SHARE_READ = 0x00000001
FILE_SHARE_WRITE = 0x00000002
OPEN_EXISTING = 3
FILE_FLAG_OVERLAPPED = 0x40000000
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

ERROR_INVALID_FUNCTION = 1
ERROR_ACCESS_DENIED = 5
ERROR_INVALID_HANDLE = 6
ERROR_NOT_READY = 21
ERROR_CRC = 23
ERROR_NOT_SUPPORTED = 50
ERROR_INVALID_PARAMETER = 87
ERROR_SEM_TIMEOUT = 121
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


class CDROM_SET_STREAMING(ctypes.Structure):
    """36-byte CDROM_SET_STREAMING structure from ntddcdrm.h (MMC 0xB6)."""

    _fields_ = [
        ("RequestType", ctypes.c_uint32),
        ("ReadSize", ctypes.c_uint32),
        ("ReadTime", ctypes.c_uint32),
        ("WriteSize", ctypes.c_uint32),
        ("WriteTime", ctypes.c_uint32),
        ("StartLba", ctypes.c_uint32),
        ("EndLba", ctypes.c_uint32),
        ("RotationControl", ctypes.c_uint32),
        ("RestoreDefaults", ctypes.c_ubyte),
        ("SetExact", ctypes.c_ubyte),
        ("RandomAccess", ctypes.c_ubyte),
        ("Persistent", ctypes.c_ubyte),
    ]


class SCSI_PASS_THROUGH_DIRECT(ctypes.Structure):
    """Native x64/x86 SCSI_PASS_THROUGH_DIRECT structure from ntddscsi.h."""

    _fields_ = [
        ("Length", ctypes.c_uint16),
        ("ScsiStatus", ctypes.c_ubyte),
        ("PathId", ctypes.c_ubyte),
        ("TargetId", ctypes.c_ubyte),
        ("Lun", ctypes.c_ubyte),
        ("CdbLength", ctypes.c_ubyte),
        ("SenseInfoLength", ctypes.c_ubyte),
        ("DataIn", ctypes.c_ubyte),
        ("DataTransferLength", ctypes.c_uint32),
        ("TimeOutValue", ctypes.c_uint32),
        ("DataBuffer", ctypes.c_void_p),
        ("SenseInfoOffset", ctypes.c_uint32),
        ("Cdb", ctypes.c_ubyte * 16),
    ]


class SCSI_PASS_THROUGH_DIRECT_WITH_SENSE(ctypes.Structure):
    """SCSI_PASS_THROUGH_DIRECT followed by a 32-byte sense buffer."""

    _fields_ = [
        ("sptd", SCSI_PASS_THROUGH_DIRECT),
        ("sense", ctypes.c_ubyte * SCSI_SENSE_BUFFER_SIZE),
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


class PREVENT_MEDIA_REMOVAL(ctypes.Structure):
    """Win32 PREVENT_MEDIA_REMOVAL structure for IOCTL_STORAGE_MEDIA_REMOVAL."""

    _fields_ = [("PreventMediaRemoval", ctypes.c_ubyte)]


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


@dataclass(frozen=True)
class SpeedSetResult:
    """Structured result of an optical drive speed configuration attempt."""

    requested_speed_x: int | None
    target_kbps: int
    restore_defaults: bool
    method: str
    success: bool
    winerror: int
    scsi_status: int | None = None
    attempts: tuple[dict[str, Any], ...] = ()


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


def build_cdrom_set_speed_request(speed_x: int | None) -> CDROM_SET_SPEED:
    """Build a CDROM_SET_SPEED payload (SCSI SET CD SPEED 0xBB via cdrom.sys)."""
    req = CDROM_SET_SPEED()
    req.RequestType = CDROM_SPEED_REQUEST_SET
    req.ReadSpeed = speed_x_to_kbps(speed_x)
    req.WriteSpeed = CDROM_MAX_SPEED_KBPS
    req.RotationControl = CDROM_DEFAULT_ROTATION
    return req


def build_cdrom_set_streaming_request(
    speed_x: int | None,
    end_lba: int = STREAMING_DEFAULT_END_LBA,
) -> CDROM_SET_STREAMING:
    """Build a CDROM_SET_STREAMING payload (MMC SET STREAMING 0xB6 via cdrom.sys).

    Sets ``RestoreDefaults=1`` when Max speed (``None`` / ``0``) is requested so
    drives release any prior streaming cap or riplock.
    """
    is_max = speed_x is None or int(speed_x) <= 0
    kbps = speed_x_to_kbps(speed_x)
    req = CDROM_SET_STREAMING()
    req.RequestType = CDROM_SPEED_REQUEST_STREAMING
    req.ReadSize = kbps
    req.ReadTime = STREAMING_TIME_MS
    req.WriteSize = CDROM_MAX_SPEED_KBPS
    req.WriteTime = STREAMING_TIME_MS
    req.StartLba = 0
    req.EndLba = max(1, int(end_lba)) & 0xFFFFFFFF
    req.RotationControl = CDROM_DEFAULT_ROTATION
    req.RestoreDefaults = 1 if is_max else 0
    req.SetExact = 0
    req.RandomAccess = 0
    req.Persistent = 0
    return req


def build_scsi_set_cd_speed_cdb(speed_x: int | None) -> bytes:
    """Build a 12-byte SCSI SET CD SPEED (0xBB) CDB."""
    kbps = speed_x_to_kbps(speed_x)
    return struct.pack(
        ">BBHH6x",
        SCSI_CMD_SET_CD_SPEED,
        CDROM_DEFAULT_ROTATION,
        kbps,
        CDROM_MAX_SPEED_KBPS,
    )


def build_scsi_set_streaming_payload(
    speed_x: int | None,
    end_lba: int = STREAMING_DEFAULT_END_LBA,
) -> tuple[bytes, bytes]:
    """Build a 12-byte MMC SET STREAMING (0xB6) CDB and 28-byte Performance Descriptor."""
    is_max = speed_x is None or int(speed_x) <= 0
    kbps = speed_x_to_kbps(speed_x)
    flags = 0x04 if is_max else 0x00  # RDD (Restore Drive Defaults) bit 2
    perf_desc = struct.pack(
        ">B3xIIIIII",
        flags,
        0,
        max(1, int(end_lba)) & 0xFFFFFFFF,
        kbps,
        STREAMING_TIME_MS,
        CDROM_MAX_SPEED_KBPS,
        STREAMING_TIME_MS,
    )
    cdb = struct.pack(">B8xHB", SCSI_CMD_SET_STREAMING, len(perf_desc), 0)
    return cdb, perf_desc


def build_scsi_read_cd_cdb(lba: int, count: int, mode: int = TRACK_MODE_CDDA) -> bytes:
    """Build a 12-byte SCSI READ CD (0xBE) CDB for CD-DA or CD-DA+C2 sectors."""
    validate_raw_read_params(lba, count, mode)
    flags = 0x12 if mode == TRACK_MODE_RAW_WITH_C2 else 0x10
    return struct.pack(
        ">BBIBBBBB",
        SCSI_CMD_READ_CD,
        0x04,  # Expected Sector Type = CD-DA (001b << 2)
        int(lba) & 0xFFFFFFFF,
        (count >> 16) & 0xFF,
        (count >> 8) & 0xFF,
        count & 0xFF,
        flags,
        0x00,
    ) + b"\x00"


def clamp_scsi_timeout_seconds(timeout_ms: int) -> int:
    """Convert milliseconds to a strictly bounded SCSI TimeOutValue (1..15 s)."""
    sec = int(math.ceil(max(1, int(timeout_ms)) / 1000.0))
    return max(SCSI_TIMEOUT_MIN_SEC, min(SCSI_TIMEOUT_MAX_SEC, sec))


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
        self._state_lock = threading.Lock()
        self._handle_has_write: dict[int, bool] = {}
        self._handle_sptd_read_disabled: set[int] = set()
        self._retired_irps: list[tuple[Any, Any, Any, Any, Any]] = []
        self._last_speed_result: SpeedSetResult | None = None
        self._handle: int | None = None

    @property
    def last_speed_result(self) -> SpeedSetResult | None:
        return self._last_speed_result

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
        """Open optical drive with FILE_FLAG_OVERLAPPED.

        Attempts ``GENERIC_READ | GENERIC_WRITE`` first so SCSI Pass-Through Direct
        (bounded ``TimeOutValue`` and direct MMC speed fallback) is available when
        permitted by the OS without UAC, and transparently falls back to
        ``GENERIC_READ`` only when write access is denied.
        """
        k32 = self._require_kernel32()
        _, device_path, _ = normalize_drive_letter(drive_letter)

        has_write = False
        handle = k32.CreateFileW(
            device_path,
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            None,
        )
        if handle and handle != INVALID_HANDLE_VALUE:
            has_write = True
        else:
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
        int_handle = int(handle)
        with self._state_lock:
            self._handle_has_write[int_handle] = has_write
            self._handle_sptd_read_disabled.discard(int_handle)
            self._handle = int_handle
        logger.debug(
            f"Opened optical drive {device_path} (access={'RW+SPTD' if has_write else 'RO'})"
        )
        return int_handle

    def cancel_pending_io(self, handle: Any) -> None:
        """Cancel all pending overlapped IOCTLs on a drive handle from any thread."""
        if not handle or handle == INVALID_HANDLE_VALUE or self._kernel32 is None:
            return
        try:
            self._kernel32.CancelIoEx(ctypes.c_void_p(int(handle)), None)
        except Exception:
            pass

    def _reap_retired_irps(self) -> None:
        """Release buffers and event handles for previously timed-out IRPs once completed."""
        k32 = self._kernel32
        if k32 is None:
            return
        with self._state_lock:
            if not self._retired_irps:
                return
            still_pending: list[tuple[Any, Any, Any, Any, Any]] = []
            completed_events: list[Any] = []
            for entry in self._retired_irps:
                h_ev = entry[0]
                if int(k32.WaitForSingleObject(h_ev, 0)) == WAIT_OBJECT_0:
                    completed_events.append(h_ev)
                else:
                    still_pending.append(entry)
            self._retired_irps = still_pending
        for h_ev in completed_events:
            k32.CloseHandle(h_ev)

    def close_drive(self, handle: Any) -> None:
        """Cancel any pending I/O and close a Win32 drive handle safely."""
        if not handle or handle == INVALID_HANDLE_VALUE or self._kernel32 is None:
            with self._state_lock:
                self._handle = None
            return
        int_handle = int(handle)
        self.cancel_pending_io(int_handle)
        self._kernel32.CloseHandle(ctypes.c_void_p(int_handle))
        with self._state_lock:
            self._handle_has_write.pop(int_handle, None)
            self._handle_sptd_read_disabled.discard(int_handle)
            if self._handle == int_handle:
                self._handle = None
        self._reap_retired_irps()

    def reopen(self, drive_letter: str, handle: Any = None) -> int:
        """Close any residual handle and open a fresh Win32 handle on the drive."""
        to_close = handle if handle is not None else self._handle
        if to_close is not None:
            try:
                self.close_drive(to_close)
            except Exception:
                with self._state_lock:
                    self._handle = None
        return self.open_drive(drive_letter)

    def _ioctl_overlapped(
        self,
        handle: Any,
        ioctl_code: int,
        in_buf: Any | None,
        in_size: int,
        out_buf: Any | None,
        out_size: int,
        timeout_ms: int = DEFAULT_READ_TIMEOUT_MS,
        cancel_event: threading.Event | None = None,
    ) -> int:
        """Execute an overlapped DeviceIoControl with timeout, cancellation, and safe buffer retention."""
        k32 = self._require_kernel32()
        self._reap_retired_irps()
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
        irp_still_pending = False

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
                    irp_still_pending = not self._cancel_io(handle, overlapped, h_event)
                    raise CdReadCancelledError(
                        f"IOCTL 0x{ioctl_code:08X} cancelled by caller"
                    )

                remaining_ms = int((deadline - time.monotonic()) * 1000.0)
                if remaining_ms <= 0:
                    irp_still_pending = not self._cancel_io(handle, overlapped, h_event)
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
                irp_still_pending = not self._cancel_io(handle, overlapped, h_event)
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
            if irp_still_pending:
                # Retain ctypes buffers and event handle until the kernel completes the IRP
                # so Python GC cannot free memory still referenced by a stalled USB/SCSI driver.
                with self._state_lock:
                    self._retired_irps.append(
                        (h_event, overlapped, in_buf, out_buf, bytes_returned)
                    )
            else:
                k32.CloseHandle(h_event)

    def _cancel_io(self, handle: Any, overlapped: OVERLAPPED, h_event: Any) -> bool:
        """Issue CancelIoEx with a strictly bounded 300 ms wait; returns True if IRP completed."""
        k32 = self._kernel32
        if k32 is None:
            return True
        k32.CancelIoEx(ctypes.c_void_p(int(handle)), ctypes.byref(overlapped))
        return int(k32.WaitForSingleObject(h_event, 300)) == WAIT_OBJECT_0

    def _scsi_pass_through_direct(
        self,
        handle: Any,
        cdb: bytes,
        data_buf: Any | None = None,
        data_len: int = 0,
        data_direction: int = SCSI_IOCTL_DATA_UNSPECIFIED,
        timeout_ms: int = DEFAULT_READ_TIMEOUT_MS,
        cancel_event: threading.Event | None = None,
    ) -> tuple[int, bytes]:
        """Execute a SCSI command via IOCTL_SCSI_PASS_THROUGH_DIRECT with bounded TimeOutValue."""
        if not cdb or len(cdb) > 16:
            raise ValueError(f"Invalid SCSI CDB length: {len(cdb)}")
        pkt = SCSI_PASS_THROUGH_DIRECT_WITH_SENSE()
        pkt.sptd.Length = ctypes.sizeof(SCSI_PASS_THROUGH_DIRECT)
        pkt.sptd.CdbLength = len(cdb)
        pkt.sptd.SenseInfoLength = SCSI_SENSE_BUFFER_SIZE
        pkt.sptd.DataIn = int(data_direction)
        pkt.sptd.DataTransferLength = int(data_len)
        pkt.sptd.TimeOutValue = clamp_scsi_timeout_seconds(timeout_ms)
        pkt.sptd.SenseInfoOffset = SCSI_PASS_THROUGH_DIRECT_WITH_SENSE.sense.offset
        if data_buf is not None and data_len > 0:
            pkt.sptd.DataBuffer = ctypes.addressof(data_buf)
            pkt._pinned_data_buf = data_buf  # keep buffer alive if IRP is retired
        else:
            pkt.sptd.DataBuffer = None
        for idx, b in enumerate(cdb):
            pkt.sptd.Cdb[idx] = b

        self._ioctl_overlapped(
            handle,
            IOCTL_SCSI_PASS_THROUGH_DIRECT,
            pkt,
            ctypes.sizeof(pkt),
            pkt,
            ctypes.sizeof(pkt),
            timeout_ms=timeout_ms,
            cancel_event=cancel_event,
        )
        return int(pkt.sptd.ScsiStatus), bytes(pkt.sense)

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

    def eject(self, handle: Any, timeout_ms: int = 8000) -> None:
        """Eject optical media: unlock tray, dismount volume, then IOCTL_STORAGE_EJECT_MEDIA."""
        eff_timeout = max(1000, int(timeout_ms))
        short_timeout = min(1500, eff_timeout)

        # 1. Best-effort unlock media removal (in case another app/driver locked the tray)
        prevent = PREVENT_MEDIA_REMOVAL(0)
        try:
            self._ioctl_overlapped(
                handle,
                IOCTL_STORAGE_MEDIA_REMOVAL,
                prevent,
                ctypes.sizeof(prevent),
                None,
                0,
                timeout_ms=short_timeout,
            )
        except Exception as exc:
            logger.debug(f"IOCTL_STORAGE_MEDIA_REMOVAL unlock skipped: {exc}")

        # 2. Best-effort lock & dismount volume so Windows releases cached filesystem handles
        for fsctl in (FSCTL_LOCK_VOLUME, FSCTL_DISMOUNT_VOLUME):
            try:
                self._ioctl_overlapped(
                    handle,
                    fsctl,
                    None,
                    0,
                    None,
                    0,
                    timeout_ms=short_timeout,
                )
            except Exception as exc:
                logger.debug(f"FSCTL 0x{fsctl:08X} before eject skipped: {exc}")

        # 3. Eject media (authoritative call; propagates CdDriveError / CdReadTimeoutError)
        self._ioctl_overlapped(
            handle,
            IOCTL_STORAGE_EJECT_MEDIA,
            None,
            0,
            None,
            0,
            timeout_ms=eff_timeout,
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

    def apply_drive_speed(
        self,
        handle: Any,
        speed_x: int | None = None,
        timeout_ms: int = 3000,
        end_lba: int = STREAMING_DEFAULT_END_LBA,
        log_result: bool = True,
    ) -> SpeedSetResult:
        """Apply optical drive speed using IOCTL_CDROM_SET_SPEED (0xBB) + MMC SET STREAMING (0xB6).

        Many modern SATA/USB optical drives silently accept legacy ``CdromSetSpeed`` (0xBB)
        as a no-op and only honor ``CdromSetStreaming`` (0xB6, with ``RestoreDefaults=1``
        for Max). Both commands are therefore attempted consistently, with an optional
        SCSI Pass-Through Direct fallback when the handle has write access.
        """
        is_max = speed_x is None or int(speed_x) <= 0
        norm_speed: int | None = None if is_max else int(speed_x)
        target_kbps = speed_x_to_kbps(norm_speed)
        eff_timeout = min(3000, max(500, int(timeout_ms)))
        attempts: list[dict[str, Any]] = []
        last_winerror = 0
        last_scsi_status: int | None = None

        # 1. IOCTL_CDROM_SET_SPEED with CdromSetSpeed (SCSI 0xBB)
        req_speed = build_cdrom_set_speed_request(norm_speed)
        ioctl_speed_ok = False
        try:
            self._ioctl_overlapped(
                handle,
                IOCTL_CDROM_SET_SPEED,
                req_speed,
                ctypes.sizeof(req_speed),
                None,
                0,
                timeout_ms=eff_timeout,
            )
            ioctl_speed_ok = True
            attempts.append({"method": "ioctl_set_speed", "ok": True, "winerror": 0, "scsi_status": None})
        except Exception as exc:
            err_code = int(getattr(exc, "winerror", None) or -1)
            last_winerror = err_code
            attempts.append(
                {
                    "method": "ioctl_set_speed",
                    "ok": False,
                    "winerror": err_code,
                    "scsi_status": None,
                    "detail": str(exc),
                }
            )

        # 2. IOCTL_CDROM_SET_SPEED with CdromSetStreaming (MMC 0xB6, RestoreDefaults for Max)
        req_stream = build_cdrom_set_streaming_request(norm_speed, end_lba=end_lba)
        ioctl_stream_ok = False
        try:
            self._ioctl_overlapped(
                handle,
                IOCTL_CDROM_SET_SPEED,
                req_stream,
                ctypes.sizeof(req_stream),
                None,
                0,
                timeout_ms=eff_timeout,
            )
            ioctl_stream_ok = True
            attempts.append({"method": "ioctl_set_streaming", "ok": True, "winerror": 0, "scsi_status": None})
        except Exception as exc:
            err_code = int(getattr(exc, "winerror", None) or -1)
            last_winerror = err_code
            attempts.append(
                {
                    "method": "ioctl_set_streaming",
                    "ok": False,
                    "winerror": err_code,
                    "scsi_status": None,
                    "detail": str(exc),
                }
            )

        # 3. Direct SCSI Pass-Through fallback when RW handle is available and an IOCTL failed
        with self._state_lock:
            has_write = self._handle_has_write.get(int(handle), False) if handle is not None else False

        if has_write and not ioctl_speed_ok:
            cdb_bb = build_scsi_set_cd_speed_cdb(norm_speed)
            try:
                scsi_st, _ = self._scsi_pass_through_direct(
                    handle,
                    cdb=cdb_bb,
                    data_buf=None,
                    data_len=0,
                    data_direction=SCSI_IOCTL_DATA_UNSPECIFIED,
                    timeout_ms=eff_timeout,
                )
                last_scsi_status = scsi_st
                ok = scsi_st == SCSI_STATUS_GOOD
                attempts.append(
                    {"method": "scsi_set_cd_speed", "ok": ok, "winerror": 0, "scsi_status": scsi_st}
                )
            except Exception as exc:
                err_code = int(getattr(exc, "winerror", None) or -1)
                last_winerror = err_code
                attempts.append(
                    {
                        "method": "scsi_set_cd_speed",
                        "ok": False,
                        "winerror": err_code,
                        "scsi_status": None,
                        "detail": str(exc),
                    }
                )

        if has_write and not ioctl_stream_ok:
            cdb_b6, perf_desc = build_scsi_set_streaming_payload(norm_speed, end_lba=end_lba)
            desc_buf = (ctypes.c_ubyte * len(perf_desc))(*perf_desc)
            try:
                scsi_st, _ = self._scsi_pass_through_direct(
                    handle,
                    cdb=cdb_b6,
                    data_buf=desc_buf,
                    data_len=len(perf_desc),
                    data_direction=SCSI_IOCTL_DATA_OUT,
                    timeout_ms=eff_timeout,
                )
                last_scsi_status = scsi_st
                ok = scsi_st == SCSI_STATUS_GOOD
                attempts.append(
                    {"method": "scsi_set_streaming", "ok": ok, "winerror": 0, "scsi_status": scsi_st}
                )
            except Exception as exc:
                err_code = int(getattr(exc, "winerror", None) or -1)
                last_winerror = err_code
                attempts.append(
                    {
                        "method": "scsi_set_streaming",
                        "ok": False,
                        "winerror": err_code,
                        "scsi_status": None,
                        "detail": str(exc),
                    }
                )

        succeeded_methods = [str(a["method"]) for a in attempts if a["ok"]]
        success = len(succeeded_methods) > 0
        selected_method = "+".join(succeeded_methods) if success else "none"
        result = SpeedSetResult(
            requested_speed_x=norm_speed,
            target_kbps=target_kbps,
            restore_defaults=is_max,
            method=selected_method,
            success=success,
            winerror=0 if success else last_winerror,
            scsi_status=last_scsi_status,
            attempts=tuple(attempts),
        )
        self._last_speed_result = result

        if log_result:
            req_label = "Max" if is_max else f"{norm_speed}x"
            attempts_str = ", ".join(
                f"{a['method']}:{'ok' if a['ok'] else 'err'}(winerror={a['winerror']}"
                + (
                    f",scsi=0x{a['scsi_status']:02X}"
                    if a.get("scsi_status") is not None
                    else ""
                )
                + ")"
                for a in attempts
            )
            log_msg = (
                f"CD drive speed: requested={req_label} target_kbps={target_kbps} "
                f"restore_defaults={is_max} method={selected_method} "
                f"winerror={result.winerror} attempts=[{attempts_str}]"
            )
            if success:
                logger.info(log_msg)
            else:
                logger.warning(log_msg)

        return result

    def set_drive_speed(
        self,
        handle: Any,
        speed_x: int | None = None,
        timeout_ms: int = 3000,
        end_lba: int = STREAMING_DEFAULT_END_LBA,
        log_result: bool = True,
    ) -> bool:
        """Best-effort optical drive speed configuration returning True if any method succeeded."""
        return self.apply_drive_speed(
            handle,
            speed_x=speed_x,
            timeout_ms=timeout_ms,
            end_lba=end_lba,
            log_result=log_result,
        ).success

    @staticmethod
    def _raise_scsi_sense_error(lba: int, scsi_status: int, sense: bytes) -> None:
        sense_key = (sense[2] & 0x0F) if len(sense) > 2 else 0
        asc = sense[12] if len(sense) > 12 else 0
        ascq = sense[13] if len(sense) > 13 else 0
        if sense_key == 0x02:  # NOT READY (no disc / tray open)
            raise CdMediaNotReadyError(
                f"SCSI READ CD not ready at LBA {lba} (status=0x{scsi_status:02X}, sense={sense_key:02X}/{asc:02X}/{ascq:02X})",
                winerror=ERROR_NOT_READY,
            )
        if sense_key == 0x06 and asc == 0x28:  # UNIT ATTENTION: media changed
            raise CdDriveError(
                f"SCSI READ CD media changed at LBA {lba} (sense={sense_key:02X}/{asc:02X}/{ascq:02X})",
                winerror=ERROR_MEDIA_CHANGED,
            )
        winerr = ERROR_CRC if sense_key == 0x03 else None
        raise CdDriveError(
            f"SCSI READ CD failed at LBA {lba} (status=0x{scsi_status:02X}, sense={sense_key:02X}/{asc:02X}/{ascq:02X})",
            winerror=winerr,
        )

    def read_raw_sectors(
        self,
        handle: Any,
        lba: int,
        count: int,
        mode: int = TRACK_MODE_CDDA,
        timeout_ms: int = DEFAULT_READ_TIMEOUT_MS,
        cancel_event: threading.Event | None = None,
    ) -> bytes:
        """Read raw CD sectors via bounded-timeout SCSI READ CD (0xBE) or IOCTL_CDROM_RAW_READ.

        Transfer count is capped at <= 26 sectors for CDDA (2352 B/sector)
        and <= 16 sectors for RawWithC2 (2646 B/sector).
        """
        sector_size, disk_offset = validate_raw_read_params(lba, count, mode)
        out_size = count * sector_size

        int_handle = int(handle) if handle is not None else -1
        with self._state_lock:
            use_sptd = (
                self._handle_has_write.get(int_handle, False)
                and int_handle not in self._handle_sptd_read_disabled
            )

        if use_sptd:
            cdb = build_scsi_read_cd_cdb(lba, count, mode)
            out_buf = (ctypes.c_ubyte * out_size)()
            try:
                scsi_st, sense = self._scsi_pass_through_direct(
                    handle,
                    cdb=cdb,
                    data_buf=out_buf,
                    data_len=out_size,
                    data_direction=SCSI_IOCTL_DATA_IN,
                    timeout_ms=timeout_ms,
                    cancel_event=cancel_event,
                )
                if scsi_st == SCSI_STATUS_GOOD:
                    return bytes(out_buf)
                self._raise_scsi_sense_error(lba, scsi_st, sense)
            except CdDriveError as exc:
                if exc.winerror in (
                    ERROR_ACCESS_DENIED,
                    ERROR_INVALID_FUNCTION,
                    ERROR_NOT_SUPPORTED,
                    ERROR_INVALID_PARAMETER,
                ):
                    with self._state_lock:
                        self._handle_sptd_read_disabled.add(int_handle)
                    logger.debug(
                        f"SPTD READ CD unsupported on drive handle (winerror={exc.winerror}); falling back to IOCTL_CDROM_RAW_READ"
                    )
                else:
                    raise

        req = RAW_READ_INFO()
        req.DiskOffset = disk_offset
        req.SectorCount = count
        req.TrackMode = mode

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


# ---------------------------------------------------------------------------
# Bounded Windows Optical Eject Helper (DeviceIoControl + MCI + Shell fallback)
# ---------------------------------------------------------------------------

DEFAULT_EJECT_TIMEOUT_SEC = 8.0


def _run_bounded_call(fn: Callable[[], Any], timeout_sec: float, label: str) -> Any:
    """Execute a potentially blocking Win32 call in a daemon thread with a strict timeout."""
    result_box: dict[str, Any] = {}
    done = threading.Event()

    def _runner() -> None:
        try:
            result_box["value"] = fn()
        except BaseException as exc:
            result_box["error"] = exc
        finally:
            done.set()

    thr = threading.Thread(target=_runner, name=f"cd-eject-{uuid.uuid4().hex[:6]}", daemon=True)
    thr.start()
    if not done.wait(timeout=max(0.05, float(timeout_sec))):
        raise CdReadTimeoutError(
            f"{label} timed out after {timeout_sec:.1f}s",
            winerror=ERROR_SEM_TIMEOUT,
        )
    if "error" in result_box:
        raise result_box["error"]
    return result_box.get("value")


def _eject_via_mci(letter: str, timeout_sec: float = 4.0) -> None:
    """Fallback Windows tray eject using winmm.dll mciSendStringW."""
    if sys.platform != "win32":
        raise CdDriveError("MCI eject is only supported on Windows")

    def _mci_call() -> None:
        winmm = ctypes.WinDLL("winmm", use_last_error=True)
        winmm.mciSendStringW.argtypes = [
            ctypes.c_wchar_p,
            ctypes.c_wchar_p,
            ctypes.c_uint32,
            ctypes.c_void_p,
        ]
        winmm.mciSendStringW.restype = ctypes.c_uint32
        winmm.mciGetErrorStringW.argtypes = [
            ctypes.c_uint32,
            ctypes.c_wchar_p,
            ctypes.c_uint32,
        ]
        winmm.mciGetErrorStringW.restype = ctypes.c_int

        def _mci_err_text(code: int) -> str:
            buf = ctypes.create_unicode_buffer(256)
            if winmm.mciGetErrorStringW(code, buf, len(buf)):
                return buf.value.strip()
            return f"MCI error {code}"

        alias = f"cd_ej_{uuid.uuid4().hex[:8]}"
        opened = False
        try:
            rc = int(winmm.mciSendStringW(f"open {letter} type cdaudio alias {alias} shareable", None, 0, None))
            if rc != 0:
                rc = int(winmm.mciSendStringW(f"open {letter} type cdaudio alias {alias}", None, 0, None))
            if rc != 0:
                raise CdDriveError(f"mciSendStringW open failed on {letter}: {_mci_err_text(rc)} (mci={rc})")
            opened = True
            rc_eject = int(winmm.mciSendStringW(f"set {alias} door open", None, 0, None))
            if rc_eject != 0:
                raise CdDriveError(
                    f"mciSendStringW door open failed on {letter}: {_mci_err_text(rc_eject)} (mci={rc_eject})"
                )
        finally:
            if opened:
                try:
                    winmm.mciSendStringW(f"close {alias}", None, 0, None)
                except Exception:
                    pass

    _run_bounded_call(_mci_call, timeout_sec=timeout_sec, label=f"mciSendStringW eject on {letter}")


def _eject_via_powershell(letter: str, timeout_sec: float = 8.0) -> None:
    """Fallback Windows tray eject using Shell.Application via PowerShell (CREATE_NO_WINDOW)."""
    if sys.platform != "win32":
        raise CdDriveError("PowerShell Shell.Application eject is only supported on Windows")

    root_path = f"{letter}\\"
    ps_script = (
        "$ErrorActionPreference = 'Stop'; "
        "$shell = New-Object -ComObject Shell.Application; "
        f"$drive = $shell.NameSpace(17).ParseName('{root_path}'); "
        "if ($null -eq $drive) { [Console]::Error.WriteLine('Drive not found in Shell.Application'); exit 2 }; "
        "$verb = $drive.Verbs() | Where-Object { $_.Name -match 'Eject|Éjecter|éjecter' } | Select-Object -First 1; "
        "if ($null -ne $verb) { $verb.DoIt(); exit 0 }; "
        "$drive.InvokeVerb('Eject'); exit 0"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=max(0.5, float(timeout_sec)),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired as exc:
        raise CdReadTimeoutError(
            f"PowerShell eject timed out on {letter} after {timeout_sec:.1f}s",
            winerror=ERROR_SEM_TIMEOUT,
        ) from exc
    except OSError as exc:
        raise CdDriveError(
            f"PowerShell eject failed to launch on {letter}: {exc}",
            winerror=getattr(exc, "winerror", None),
        ) from exc

    if proc.returncode != 0:
        stderr_txt = (proc.stderr or "").strip()
        raise CdDriveError(
            f"PowerShell eject failed on {letter} (returncode={proc.returncode}, stderr={stderr_txt or 'none'})"
        )


def eject_optical_drive_windows(
    drive_letter: str,
    transport: CdDriveTransport | None = None,
    timeout_sec: float = DEFAULT_EJECT_TIMEOUT_SEC,
    mci_fallback: Callable[[str, float], None] | None = None,
    powershell_fallback: Callable[[str, float], None] | None = None,
) -> dict[str, Any]:
    """Eject an optical drive reliably with bounded timeout and verified fallbacks.

    Order:
    1. Direct Win32 IOCTL via ``transport.open_drive`` + ``transport.eject`` (always closes handle).
    2. Fallback ``mciSendStringW`` (winmm.dll) if primary fails.
    3. Fallback PowerShell ``Shell.Application`` (CREATE_NO_WINDOW, strict timeout) if MCI fails.

    Never returns a false success: logs WARNING with the exact cause and raises ``CdDriveError``
    when all attempted methods fail.
    """
    letter, _, _ = normalize_drive_letter(drive_letter)
    eff_timeout = max(0.2, float(timeout_sec))
    errors: list[str] = []
    last_winerror: int | None = None

    # 1. Primary: direct DeviceIoControl via transport
    if transport is not None:
        def _primary_ioctl() -> None:
            handle = None
            try:
                handle = transport.open_drive(letter)
                transport.eject(handle)
            finally:
                if handle is not None:
                    try:
                        transport.close_drive(handle)
                    except Exception:
                        pass

        try:
            _run_bounded_call(_primary_ioctl, timeout_sec=eff_timeout, label=f"DeviceIoControl eject on {letter}")
            return {"success": True, "drive_letter": letter, "method": "ioctl"}
        except Exception as exc:
            last_winerror = getattr(exc, "winerror", last_winerror)
            errors.append(f"ioctl: {exc}")
            logger.warning(f"Primary IOCTL eject failed on {letter} (winerror={last_winerror}): {exc}")

    # Only invoke real OS fallbacks when using Win32CdDriveTransport on Windows,
    # or when explicit fallback callables are injected (e.g. unit tests).
    use_os_fallbacks = isinstance(transport, Win32CdDriveTransport) and sys.platform == "win32"
    eff_mci = mci_fallback if mci_fallback is not None else (_eject_via_mci if use_os_fallbacks else None)
    eff_ps = (
        powershell_fallback
        if powershell_fallback is not None
        else (_eject_via_powershell if use_os_fallbacks else None)
    )

    # 2. Fallback 1: mciSendStringW
    if eff_mci is not None:
        try:
            eff_mci(letter, min(4.0, eff_timeout))
            logger.info(f"Optical drive {letter} ejected via MCI fallback")
            return {"success": True, "drive_letter": letter, "method": "mci"}
        except Exception as exc:
            last_winerror = getattr(exc, "winerror", last_winerror)
            errors.append(f"mci: {exc}")
            logger.warning(f"MCI eject fallback failed on {letter}: {exc}")

    # 3. Fallback 2: PowerShell Shell.Application
    if eff_ps is not None:
        try:
            eff_ps(letter, eff_timeout)
            logger.info(f"Optical drive {letter} ejected via PowerShell Shell.Application fallback")
            return {"success": True, "drive_letter": letter, "method": "powershell"}
        except Exception as exc:
            last_winerror = getattr(exc, "winerror", last_winerror)
            errors.append(f"powershell: {exc}")
            logger.warning(f"PowerShell eject fallback failed on {letter}: {exc}")

    detail = "; ".join(errors) if errors else "no eject method available"
    logger.warning(f"All optical eject methods failed on {letter} (winerror={last_winerror}): {detail}")
    raise CdDriveError(f"Éjection impossible sur {letter} ({detail})", winerror=last_winerror)

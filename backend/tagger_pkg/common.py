"""Constantes et logger partagés du package tagger (logger nommé `tagger`, AUDIO_EXTENSIONS)."""
from backend.logger import get_logger


logger = get_logger("backend.tagger")

AUDIO_EXTENSIONS = {".m4a", ".ogg", ".mp3", ".flac", ".opus", ".aac", ".wav", ".wma", ".mp4", ".mkv", ".webm"}

from fastapi import APIRouter
from backend.logger import get_logger
import urllib.error
import urllib.parse
import urllib.request
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from backend.config import config, save_config, APP_VERSION
from backend.radio_manager import radio_manager, parse_playlist_url
from backend.schemas import AddCustomRadioRequest, PlayRadioRequest, SetRadioCountriesRequest, ToggleFavoriteRadioRequest
from backend.deps import _validate_public_http_url, _SafePublicRedirectHandler

logger = get_logger(__name__)
router = APIRouter()


@router.get("/api/radio/list")
def get_radios_list():
    """Retourne la liste des stations favorites et personnalisées."""
    return radio_manager.load_radios()


@router.post("/api/radio/favorite/toggle")
def toggle_radio_favorite(req: ToggleFavoriteRadioRequest):
    """Ajoute ou retire une station des favoris."""
    is_fav = radio_manager.toggle_favorite(req.station)
    return {"success": True, "is_favorite": is_fav}


@router.post("/api/radio/custom/add")
def add_custom_radio_endpoint(req: AddCustomRadioRequest):
    """Ajoute une station manuelle entrée par l'utilisateur."""
    station = radio_manager.add_custom_radio(
        name=req.name,
        url=req.url,
        tags=req.tags,
        favicon=req.favicon,
        country=req.country
    )
    return {"success": True, "station": station}


@router.delete("/api/radio/custom/{radio_id}")
def delete_custom_radio_endpoint(radio_id: str):
    """Supprime une station manuelle."""
    ok = radio_manager.delete_custom_radio(radio_id)
    return {"success": ok}


@router.get("/api/radio/browser/search")
def search_radio_browser_endpoint(
    name: str = "",
    countrycode: str = "",
    tag: str = "",
    limit: int = 40,
    offset: int = 0,
    group: bool = True
):
    """Recherche des stations de radio dans l'annuaire mondial Radio Browser avec bouquets et cache pays."""
    stations = radio_manager.search_stations(
        name=name,
        countrycode=countrycode,
        tag=tag,
        limit=limit,
        offset=offset,
        group=group
    )
    return {"stations": stations, "count": len(stations)}


@router.get("/api/radio/pills-counts")
def get_radio_pills_counts_endpoint(name: str = "", codes: str = ""):
    """Retourne les décomptes de correspondances de recherche pour chaque pilule de filtre (Favoris, Top, Pays)."""
    country_codes = [c.strip().upper() for c in codes.split(",") if c.strip()] if codes else []
    return {"counts": radio_manager.get_filter_pills_counts(name=name, country_codes=country_codes)}


@router.get("/api/radio/bouquet")
def get_radio_bouquet_endpoint(brand: str = "", station_id: str = "", station_name: str = ""):
    """Retourne le bouquet complet de déclinaisons d'une station ou d'un réseau."""
    bouquet = radio_manager.get_station_bouquet(brand=brand, station_id=station_id, station_name=station_name)
    if bouquet:
        return {"success": True, "bouquet": bouquet, "variants": bouquet.get("variants", [])}
    return {"success": False, "bouquet": None, "variants": []}


@router.post("/api/radio/test")
def test_radio_stream_endpoint(url: str):
    """Teste la joignabilité d'un flux audio distant."""
    real_url = parse_playlist_url(url.strip())
    headers = {"User-Agent": f"SoundStash/{APP_VERSION}"}
    try:
        _validate_public_http_url(real_url)
        req = urllib.request.Request(real_url, headers=headers)
        opener = urllib.request.build_opener(_SafePublicRedirectHandler())
        with opener.open(req, timeout=5.0) as resp:
            content_type = resp.headers.get("Content-Type", "")
            return {
                "success": True,
                "resolved_url": real_url,
                "content_type": content_type
            }
    except Exception as e:
        return {"success": False, "error": str(e)}


@router.post("/api/radio/play")
def play_radio_endpoint(req: PlayRadioRequest):
    """Démarre la capture et le streaming d'une radio avec contrôle du direct."""
    try:
        radio_manager.stream_manager.start(req.station)
        return {"success": True, "status": radio_manager.stream_manager.get_status()}
    except Exception as e:
        logger.warning(f"[RadioManager] Échec du démarrage de la radio: {e}")
        return {"success": False, "error": str(e)}


@router.post("/api/radio/stop")
def stop_radio_endpoint():
    """Arrête la radio et purge le tampon de Timeshifting."""
    radio_manager.stream_manager.stop()
    return {"success": True}


@router.get("/api/radio/status")
def get_radio_status_endpoint():
    """Retourne les métadonnées en direct (Now Playing) et l'état du tampon Timeshift."""
    return radio_manager.stream_manager.get_status()


@router.get("/api/radio/stream")
def stream_radio_endpoint(offset: float = 0.0):
    """
    Diffuse le flux audio en direct ou en différé (Timeshifting).
    - offset = 0.0 : Direct
    - offset < 0.0 (ex: -120) : Différé de 2 minutes en arrière
    """
    status = radio_manager.stream_manager.get_status()
    if not status.get("is_active"):
        raise HTTPException(status_code=400, detail="Aucune radio n'est active.")

    content_type = status.get("content_type") or "audio/mpeg"
    return StreamingResponse(
        radio_manager.stream_manager.iter_audio(offset_seconds=offset),
        media_type=content_type,
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
            "Accept-Ranges": "none",
            "Access-Control-Allow-Origin": "*"
        }
    )


@router.get("/api/radio/countries")
def get_radio_countries_endpoint():
    """Retourne la liste des codes pays configurés pour l'accès direct aux Radios Web."""
    return {
        "codes": getattr(config, "radio_country_codes", ["FR", "BE", "CH", "CA", "GB", "US"])
    }


@router.post("/api/radio/countries")
def set_radio_countries_endpoint(req: SetRadioCountriesRequest):
    """Enregistre les codes pays choisis par l'utilisateur pour la barre de filtres."""
    valid_codes = [c.strip().upper() for c in req.codes if c and c.strip()]
    if valid_codes:
        config.radio_country_codes = valid_codes
        save_config(config)
    return {"success": True, "codes": config.radio_country_codes}

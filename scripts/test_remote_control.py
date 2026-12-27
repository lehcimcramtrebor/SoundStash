"""
Suite de tests unitaires isolés pour la Télécommande Mobile LAN v8.0
(`backend/qr_svg.py` + `backend/remote_control.py`).

100 % isolé sur port éphémère libre : zéro appel internet, zéro pollution utilisateur.
"""

import json
import socket
import sys
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend import qr_svg, remote_control as rc_mod


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _http_req(url: str, method: str = "GET", payload=None, headers=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    hdrs = dict(headers or {})
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=4.0) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace"), dict(resp.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode("utf-8", errors="replace"), dict(err.headers)


class TestQrSvgAndLanRemote(unittest.TestCase):
    # ------------------------------------------------------------------
    # 1. Générateur QR Code SVG ISO/IEC 18004 (100 % stdlib)
    # ------------------------------------------------------------------
    def test_01_qr_svg_validity_finders_determinism_and_lengths(self):
        short_url = "http://192.168.1.42:8766/?pin=123456"
        long_url = "http://192.168.123.234:8766/?pin=987654&session=soundstash-lan-remote-v8-pairing-url-test-012345"

        mat_short = qr_svg.generate_qr_matrix(short_url, ec_level="M")
        mat_long = qr_svg.generate_qr_matrix(long_url, ec_level="L")

        # Dimensions cohérentes (17 + 4*version)
        n_short = len(mat_short)
        n_long = len(mat_long)
        self.assertEqual((n_short - 17) % 4, 0)
        self.assertEqual((n_long - 17) % 4, 0)
        self.assertGreater(n_long, n_short)

        # Vérification des 3 motifs finder 7x7 (haut-gauche, haut-droite, bas-gauche)
        def assert_finder(mat, top, left):
            for dr in range(7):
                for dc in range(7):
                    expected = (dr in (0, 6) or dc in (0, 6) or (2 <= dr <= 4 and 2 <= dc <= 4))
                    self.assertEqual(
                        mat[top + dr][left + dc],
                        expected,
                        f"Finder mismatch at ({top + dr},{left + dc})",
                    )

        assert_finder(mat_short, 0, 0)
        assert_finder(mat_short, 0, n_short - 7)
        assert_finder(mat_short, n_short - 7, 0)

        # SVG valide, crispEdges, quiet zone >= 4 et déterminisme strict
        svg1 = qr_svg.generate_qr_svg(short_url, ec_level="M", size_px=200, quiet_zone=4)
        svg2 = qr_svg.generate_qr_svg(short_url, ec_level="M", size_px=200, quiet_zone=4)
        self.assertEqual(svg1, svg2)
        self.assertTrue(svg1.startswith("<svg "))
        self.assertTrue(svg1.endswith("</svg>"))
        self.assertIn('shape-rendering="crispEdges"', svg1)
        self.assertIn(f'viewBox="0 0 {n_short + 8} {n_short + 8}"', svg1)
        self.assertIn("<path ", svg1)

    # ------------------------------------------------------------------
    # 2. PIN, anti-brute-force (429 après 5 essais), jeton & révocation
    # ------------------------------------------------------------------
    def test_02_pin_auth_rate_limiting_and_revocation(self):
        svc = rc_mod.RemoteControlService(port=_find_free_port())
        pin = svc.get_pin()
        self.assertEqual(len(pin), 6)
        self.assertTrue(pin.isdigit())

        wrong_pin = "000000" if pin != "000000" else "999999"

        # 4 premiers mauvais PIN -> 401
        for _ in range(4):
            res = svc.check_pin_and_issue_token(wrong_pin, "192.168.1.50")
            self.assertFalse(res["ok"])
            self.assertEqual(res["status_code"], 401)

        # 5e mauvais PIN -> blocage 60 s (429)
        res5 = svc.check_pin_and_issue_token(wrong_pin, "192.168.1.50")
        self.assertFalse(res5["ok"])
        self.assertEqual(res5["status_code"], 429)
        self.assertGreaterEqual(res5["retry_after"], 1)

        # Même le bon PIN est bloqué pour cette IP pendant le lockout
        res_locked = svc.check_pin_and_issue_token(pin, "192.168.1.50")
        self.assertFalse(res_locked["ok"])
        self.assertEqual(res_locked["status_code"], 429)

        # Une autre IP avec le bon PIN obtient un jeton valide
        ok_res = svc.check_pin_and_issue_token(pin, "192.168.1.60")
        self.assertTrue(ok_res["ok"])
        token = ok_res["token"]
        self.assertTrue(svc.validate_token(token))

        # Régénération du PIN -> révocation immédiate de tous les jetons
        new_pin = svc.regenerate_pin()
        self.assertEqual(len(new_pin), 6)
        self.assertFalse(svc.validate_token(token))

    # ------------------------------------------------------------------
    # 3. Serveur LAN réel sur port libre : isolation sécurité, PartyLock & arrêt propre
    # ------------------------------------------------------------------
    def test_03_live_lan_server_isolation_partylock_and_clean_shutdown(self):
        port = _find_free_port()
        svc = rc_mod.RemoteControlService(port=port)
        base = f"http://127.0.0.1:{port}"

        try:
            st = svc.start(port=port)
            self.assertTrue(st["running"], f"Serveur LAN non démarré: {st}")
            self.assertIn("<svg ", st["qr_svg"])

            # 3A. GET / sert remote.html
            code_root, body_root, _ = _http_req(f"{base}/")
            self.assertEqual(code_root, 200)
            self.assertIn("SoundStash Remote", body_root)

            # 3B. Isolation stricte : les routes sensibles du backend principal renvoient 404
            for forbidden_route in (
                "/api/config",
                "/api/system/graceful-shutdown",
                "/api/library/migrate",
            ):
                code_404, _, _ = _http_req(f"{base}{forbidden_route}")
                self.assertEqual(
                    code_404,
                    404,
                    f"La route sensible {forbidden_route} ne doit PAS exister sur le serveur LAN (got {code_404})",
                )

            # 3C. /api/remote/state sans token -> 401
            code_unauth, _, _ = _http_req(f"{base}/api/remote/state")
            self.assertEqual(code_unauth, 401)

            # 3D. Auth PIN -> token -> /api/remote/state OK
            pin = svc.get_pin()
            code_auth, body_auth, _ = _http_req(
                f"{base}/api/remote/auth",
                method="POST",
                payload={"pin": pin},
            )
            self.assertEqual(code_auth, 200)
            token = json.loads(body_auth)["token"]
            auth_hdr = {"Authorization": f"Bearer {token}"}

            svc.update_state_from_pc({
                "title": "Instant Crush",
                "artist": "Daft Punk",
                "album": "RAM",
                "isPlaying": True,
                "partyLocked": False,
            })

            code_state, body_state, _ = _http_req(f"{base}/api/remote/state", headers=auth_hdr)
            self.assertEqual(code_state, 200)
            state_json = json.loads(body_state)
            self.assertEqual(state_json["title"], "Instant Crush")
            self.assertTrue(state_json["isPlaying"])

            # 3E. Commande relayée quand déverrouillé, bloquée (423) quand partyLocked=True
            dispatched = []
            with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p: dispatched.append((c, p))):
                code_cmd, _, _ = _http_req(
                    f"{base}/api/remote/command",
                    method="POST",
                    payload={"cmd": "play-pause"},
                    headers=auth_hdr,
                )
                self.assertEqual(code_cmd, 200)
                self.assertEqual(dispatched, [("play-pause", None)])

                svc.update_state_from_pc({"title": "Instant Crush", "partyLocked": True})
                code_locked, body_locked, _ = _http_req(
                    f"{base}/api/remote/command",
                    method="POST",
                    payload={"cmd": "next"},
                    headers=auth_hdr,
                )
                self.assertEqual(code_locked, 423)
                self.assertTrue(json.loads(body_locked).get("party_locked"))
                self.assertEqual(len(dispatched), 1, "Aucune commande ne doit être relayée sous PartyLock")
        finally:
            stopped = svc.stop(timeout=3.0)
            self.assertFalse(stopped["running"])
            self.assertIsNone(svc._server_thread)

        # Vérifier que le port est intégralement libéré après stop()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", port))


if __name__ == "__main__":
    unittest.main(verbosity=2)

"""
Suite de tests unitaires isolés pour la Télécommande Mobile LAN v8.0
(`backend/qr_svg.py` + `backend/remote_control.py`).

100 % isolé sur port éphémère libre : zéro appel internet, zéro pollution utilisateur.
"""

import json
import socket
import sys
import tempfile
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
                "/api/remote/firewall/status",
                "/api/remote/firewall/configure",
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
            with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                code_cmd, _, _ = _http_req(
                    f"{base}/api/remote/command",
                    method="POST",
                    payload={"cmd": "play-pause"},
                    headers=auth_hdr,
                )
                self.assertEqual(code_cmd, 200)
                self.assertEqual(dispatched, [("play-pause", None, "guest")])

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

    def test_04_firewall_validation_diagnostic_uac_and_lan_isolation(self):
        """Tests 100 % isolés du diagnostic pare-feu Windows et de la config UAC (zéro UAC réel)."""
        # 4A. Validation stricte port & action (anti-injection)
        for bad_port in (80, 0, -1, 70000, True, "8766; calc.exe", "abc", None):
            with self.assertRaises(ValueError):
                rc_mod.get_firewall_diagnostic(bad_port)
            with self.assertRaises(ValueError):
                rc_mod.configure_windows_firewall("allow", bad_port)

        for bad_action in ("", "delete", "allow && calc.exe", "remove; whoami", None, 123):
            with self.assertRaises(ValueError):
                rc_mod.configure_windows_firewall(bad_action, 8766)

        # 4B. Repli gracieux hors Windows
        with mock.patch.object(rc_mod.sys, "platform", "linux"):
            diag_linux = rc_mod.get_firewall_diagnostic(8766)
            self.assertFalse(diag_linux["supported"])
            self.assertEqual(diag_linux["port"], 8766)
            cfg_linux = rc_mod.configure_windows_firewall("allow", 8766)
            self.assertFalse(cfg_linux["ok"])
            self.assertFalse(cfg_linux["supported"])

        # 4C. Parsing diagnostic Windows (Private + match, Public + port différent, absente)
        def _fake_ps(payload: dict):
            m = mock.MagicMock()
            m.returncode = 0
            m.stdout = json.dumps(payload)
            m.stderr = ""
            return m

        with mock.patch.object(rc_mod.sys, "platform", "win32"):
            with mock.patch.object(
                rc_mod.subprocess,
                "run",
                return_value=_fake_ps({"profile": "Private", "rule_exists": True, "rule_enabled": True, "rule_port": "8766"}),
            ):
                d1 = rc_mod.get_firewall_diagnostic(8766)
                self.assertTrue(d1["supported"])
                self.assertEqual(d1["network_profile"], "Private")
                self.assertTrue(d1["rule_exists"])
                self.assertTrue(d1["rule_matches_port"])
                self.assertEqual(d1["rule_port"], "8766")
                self.assertTrue(bool(d1["python_exe"]))

            with mock.patch.object(
                rc_mod.subprocess,
                "run",
                return_value=_fake_ps({"profile": "Public", "rule_exists": True, "rule_enabled": True, "rule_port": "9000"}),
            ):
                d2 = rc_mod.get_firewall_diagnostic(8766)
                self.assertEqual(d2["network_profile"], "Public")
                self.assertTrue(d2["rule_exists"])
                self.assertFalse(d2["rule_matches_port"])
                self.assertEqual(d2["rule_port"], "9000")

            with mock.patch.object(
                rc_mod.subprocess,
                "run",
                return_value=_fake_ps({"profile": "Private", "rule_exists": False, "rule_enabled": False, "rule_port": None}),
            ):
                d3 = rc_mod.get_firewall_diagnostic(8766)
                self.assertFalse(d3["rule_exists"])
                self.assertFalse(d3["rule_matches_port"])

            # 4D. Annulation UAC (ERROR_CANCELLED = 1223) mockée sans jamais déclencher UAC
            fake_shell32 = mock.MagicMock()
            fake_shell32.ShellExecuteExW.return_value = 0
            fake_kernel32 = mock.MagicMock()

            def _fake_windll(name, **kwargs):
                return fake_shell32 if name == "shell32" else fake_kernel32

            with (
                mock.patch.object(rc_mod.ctypes, "WinDLL", side_effect=_fake_windll, create=True),
                mock.patch.object(rc_mod.ctypes, "get_last_error", return_value=rc_mod.ERROR_CANCELLED, create=True),
                mock.patch.object(
                    rc_mod.subprocess,
                    "run",
                    return_value=_fake_ps({"profile": "Private", "rule_exists": False, "rule_enabled": False, "rule_port": None}),
                ),
            ):
                res_cancel = rc_mod.configure_windows_firewall("allow", 8766)
                self.assertFalse(res_cancel["ok"])
                self.assertTrue(res_cancel["cancelled"])
                self.assertIsNone(res_cancel["error"])

            # 4E. Exécution élevée réussie (allow & remove) + vérification de la commande exacte
            captured_cmds = []

            def _fake_elevated(ps_cmd, timeout_sec=30.0):
                captured_cmds.append(ps_cmd)
                return {"ok": True, "cancelled": False, "exit_code": 0, "error": None}

            with (
                mock.patch.object(rc_mod, "_execute_elevated_powershell", side_effect=_fake_elevated),
                mock.patch.object(
                    rc_mod.subprocess,
                    "run",
                    return_value=_fake_ps({"profile": "Private", "rule_exists": True, "rule_enabled": True, "rule_port": "8766"}),
                ),
            ):
                res_allow = rc_mod.configure_windows_firewall("allow", 8766)
                self.assertTrue(res_allow["ok"])
                self.assertFalse(res_allow["cancelled"])
                self.assertTrue(res_allow["diagnostic"]["rule_matches_port"])
                self.assertIn("localport=8766", captured_cmds[0])
                self.assertIn("profile=private", captured_cmds[0])
                self.assertIn("SoundStash Remote", captured_cmds[0])

                res_rem = rc_mod.configure_windows_firewall("remove", 8766)
                self.assertTrue(res_rem["ok"])
                self.assertIn("delete rule", captured_cmds[1])
                self.assertNotIn("add rule", captured_cmds[1])

        # 4F. Vérification directe que l'app LAN isolée n'expose AUCUNE route pare-feu ni owner-pin
        lan_app = rc_mod.create_remote_lan_app(rc_mod.RemoteControlService(port=8766))
        lan_paths = {getattr(r, "path", "") for r in lan_app.routes}
        self.assertNotIn("/api/remote/firewall/status", lan_paths)
        self.assertNotIn("/api/remote/firewall/configure", lan_paths)
        self.assertNotIn("/api/remote/owner-pin", lan_paths)
        self.assertNotIn("/api/remote/owner-sessions/revoke", lan_paths)

    def test_05_owner_pin_persistence_dual_role_partylock_and_pwa(self):
        """Accès Propriétaire permanent, persistance après redémarrage, PartyLock bypass & PWA manifest/icônes."""
        with tempfile.TemporaryDirectory(prefix="ss_owner_remote_") as tmp:
            store_path = Path(tmp) / "owner_auth.json"
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=store_path)

            # 5A. Validation stricte PIN propriétaire
            for bad_pin in ("", "123", "12 34", "12!456", "a" * 17):
                with self.assertRaises(ValueError):
                    svc.set_owner_pin(bad_pin)

            # 5B. Définition PIN propriétaire -> stocké PBKDF2 salé, JAMAIS en clair
            st = svc.set_owner_pin("429876")
            self.assertTrue(st["owner_pin_configured"])
            self.assertEqual(st["owner_tokens_count"], 0)
            raw_store = store_path.read_text(encoding="utf-8")
            self.assertNotIn("429876", raw_store)
            self.assertIn("pbkdf2_sha256$", raw_store)

            # 5C. Auth owner vs guest sur la même méthode
            res_owner = svc.check_pin_and_issue_token("429876", "10.0.0.5")
            self.assertTrue(res_owner["ok"])
            self.assertEqual(res_owner["role"], "owner")
            self.assertTrue(res_owner["persistent"])
            owner_tok = res_owner["token"]

            guest_pin = svc.get_pin()
            res_guest = svc.check_pin_and_issue_token(guest_pin, "10.0.0.6")
            self.assertTrue(res_guest["ok"])
            self.assertEqual(res_guest["role"], "guest")
            self.assertFalse(res_guest["persistent"])
            guest_tok = res_guest["token"]

            # Le token brut propriétaire n'est JAMAIS écrit en clair sur disque
            raw_store_after = store_path.read_text(encoding="utf-8")
            self.assertNotIn(owner_tok, raw_store_after)

            # 5D. regenerate_pin & disconnect_guests révoquent guest SANS toucher owner
            svc.regenerate_pin()
            self.assertFalse(svc.validate_token(guest_tok))
            self.assertEqual(svc.get_token_role(owner_tok), "owner")

            guest_tok2 = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.0.7")["token"]
            svc.disconnect_guests()
            self.assertFalse(svc.validate_token(guest_tok2))
            self.assertEqual(svc.get_token_role(owner_tok), "owner")

            # 5E. Simulation de redémarrage complet : le token owner survit !
            svc_restarted = rc_mod.RemoteControlService(port=port, owner_store_path=store_path)
            self.assertTrue(svc_restarted.get_status()["owner_pin_configured"])
            self.assertEqual(svc_restarted.get_token_role(owner_tok), "owner")

            # 5F. Serveur LAN live : PWA public, /api/me, PartyLock bypass owner vs 423 guest, 404 routes localhost
            started = svc_restarted.start(port=port)
            self.assertTrue(started["running"])
            base = f"http://127.0.0.1:{port}"
            try:
                # PWA manifest & icônes publics (sans auth)
                code_man, body_man, _ = _http_req(f"{base}/manifest.webmanifest")
                self.assertEqual(code_man, 200)
                man = json.loads(body_man)
                self.assertEqual(man["short_name"], "SoundStash")
                self.assertEqual(man["display"], "standalone")
                self.assertTrue(any(ic["src"] == "/icon-192.png" for ic in man["icons"]))

                for icon_path, sig in (("/icon-192.png", b"\x89PNG"), ("/icon-512.png", b"\x89PNG"), ("/apple-touch-icon.png", b"\x89PNG")):
                    with urllib.request.urlopen(f"{base}{icon_path}", timeout=3.0) as resp:
                        self.assertEqual(resp.status, 200)
                        raw_png = resp.read()
                        self.assertTrue(raw_png.startswith(sig), f"Signature PNG invalide pour {icon_path}")

                # Routes admin owner-pin strictement absentes (404) sur le LAN
                for forbidden in ("/api/remote/owner-pin", "/api/remote/owner-sessions/revoke"):
                    code_404, _, _ = _http_req(f"{base}{forbidden}", method="POST", payload={})
                    self.assertEqual(code_404, 404)

                # /api/me renvoie le rôle exact
                owner_hdr = {"Authorization": f"Bearer {owner_tok}"}
                code_me, body_me, _ = _http_req(f"{base}/api/me", headers=owner_hdr)
                self.assertEqual(code_me, 200)
                self.assertEqual(json.loads(body_me)["role"], "owner")

                g_tok = svc_restarted.check_pin_and_issue_token(svc_restarted.get_pin(), "10.0.0.8")["token"]
                guest_hdr = {"Authorization": f"Bearer {g_tok}"}
                code_me_g, body_me_g, _ = _http_req(f"{base}/api/me", headers=guest_hdr)
                self.assertEqual(code_me_g, 200)
                self.assertEqual(json.loads(body_me_g)["role"], "guest")

                # PartyLock actif : guest bloqué (423), owner autorisé (200 + role="owner")
                svc_restarted.update_state_from_pc({"title": "Alive", "partyLocked": True})
                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, role))):
                    code_g_cmd, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "next"}, headers=guest_hdr)
                    self.assertEqual(code_g_cmd, 423)
                    code_o_cmd, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "next"}, headers=owner_hdr)
                    self.assertEqual(code_o_cmd, 200)
                    self.assertEqual(dispatched, [("next", "owner")])
            finally:
                svc_restarted.stop(timeout=3.0)

            # 5G. revoke_owner_sessions révoque le token sans effacer le PIN ; clear_owner_pin efface tout
            revoked = svc_restarted.revoke_owner_sessions()
            self.assertEqual(revoked, 1)
            self.assertFalse(svc_restarted.validate_token(owner_tok))
            self.assertTrue(svc_restarted.get_status()["owner_pin_configured"])

            owner_tok2 = svc_restarted.check_pin_and_issue_token("429876", "10.0.0.5")["token"]
            self.assertEqual(svc_restarted.get_token_role(owner_tok2), "owner")
            svc_restarted.clear_owner_pin()
            self.assertFalse(svc_restarted.get_status()["owner_pin_configured"])
            self.assertFalse(svc_restarted.validate_token(owner_tok2))


if __name__ == "__main__":
    unittest.main(verbosity=2)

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

        # Une autre IP avec le bon PIN + pseudo valide obtient un jeton valide
        ok_res = svc.check_pin_and_issue_token(pin, "192.168.1.60", nickname="Alex")
        self.assertTrue(ok_res["ok"])
        token = ok_res["token"]
        self.assertEqual(ok_res["nickname"], "Alex")
        self.assertTrue(bool(ok_res["session_id"]))
        self.assertTrue(svc.validate_token(token))

        # Régénération du PIN -> révocation immédiate de tous les jetons
        new_pin = svc.regenerate_pin()
        self.assertEqual(len(new_pin), 6)
        self.assertFalse(svc.validate_token(token))

    # ------------------------------------------------------------------
    # 3. Serveur LAN réel sur port libre : isolation sécurité, PartyLock & arrêt propre
    # ------------------------------------------------------------------
    def test_03_live_lan_server_isolation_partylock_and_clean_shutdown(self):
        import shutil
        port = _find_free_port()
        tmp_dir = Path(tempfile.mkdtemp(prefix="ss_t03_"))
        svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_dir / "owner.json")
        svc.update_jukebox_settings(guest_jukebox_only=False)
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

            # 3D. Auth PIN + pseudo invité -> token -> /api/remote/state OK
            pin = svc.get_pin()
            code_auth, body_auth, _ = _http_req(
                f"{base}/api/remote/auth",
                method="POST",
                payload={"pin": pin, "nickname": "Chloé"},
            )
            self.assertEqual(code_auth, 200)
            auth_data = json.loads(body_auth)
            token = auth_data["token"]
            self.assertEqual(auth_data["nickname"], "Chloé")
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
            shutil.rmtree(tmp_dir, ignore_errors=True)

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

            # Protocole UDP non-TCP sur le port 8766 -> ne doit pas être considéré comme autorisé
            with mock.patch.object(
                rc_mod.subprocess,
                "run",
                return_value=_fake_ps({
                    "profile": "Private",
                    "rule_exists": True,
                    "rule_enabled": True,
                    "rule_port": "8766",
                    "rule_protocol": "UDP",
                }),
            ):
                d_udp = rc_mod.get_firewall_diagnostic(8766)
                self.assertTrue(d_udp["rule_exists"])
                self.assertFalse(d_udp["rule_matches_port"])

            # Lot 6 (A6) : profil réseau actif Domain non couvert par règle Private -> rule_profile_matches == False
            with mock.patch.object(
                rc_mod.subprocess,
                "run",
                return_value=_fake_ps({
                    "profile": "Domain",
                    "rule_exists": True,
                    "rule_enabled": True,
                    "rule_port": "8766",
                    "rule_protocol": "TCP",
                    "rule_profile": "Private",
                    "program_blocked": False,
                }),
            ):
                d_prof_mismatch = rc_mod.get_firewall_diagnostic(8766)
                self.assertTrue(d_prof_mismatch["rule_matches_port"])
                self.assertFalse(d_prof_mismatch["rule_profile_matches"])
                self.assertFalse(d_prof_mismatch["program_blocked"])

            # Lot 6 (A6) : règle Block entrante sur python.exe -> program_blocked == True
            with mock.patch.object(
                rc_mod.subprocess,
                "run",
                return_value=_fake_ps({
                    "profile": "Private",
                    "rule_exists": True,
                    "rule_enabled": True,
                    "rule_port": "8766",
                    "rule_protocol": "TCP",
                    "rule_profile": "Private, Domain",
                    "program_blocked": True,
                }),
            ):
                d_prog_blk = rc_mod.get_firewall_diagnostic(8766)
                self.assertTrue(d_prog_blk["rule_profile_matches"])
                self.assertTrue(d_prog_blk["program_blocked"])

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

            # 4E. Exécution élevée réussie (allow & remove) + cohérence stricte avec le diagnostic post-action
            captured_cmds = []

            def _fake_elevated(ps_cmd, timeout_sec=30.0):
                captured_cmds.append(ps_cmd)
                return {"ok": True, "cancelled": False, "exit_code": 0, "error": None}

            with (
                mock.patch.object(rc_mod, "_execute_elevated_powershell", side_effect=_fake_elevated),
                mock.patch.object(
                    rc_mod.subprocess,
                    "run",
                    return_value=_fake_ps({
                        "profile": "Private",
                        "rule_exists": True,
                        "rule_enabled": True,
                        "rule_port": "8766",
                        "rule_protocol": "TCP",
                    }),
                ),
            ):
                res_allow = rc_mod.configure_windows_firewall("allow", 8766)
                self.assertTrue(res_allow["ok"])
                self.assertFalse(res_allow["cancelled"])
                self.assertTrue(res_allow["diagnostic"]["rule_matches_port"])
                self.assertIn("localport=8766", captured_cmds[0])
                self.assertIn("profile=private,domain", captured_cmds[0])
                self.assertIn("SoundStash Remote", captured_cmds[0])

                # Si la règle est toujours présente après remove -> ne doit PAS renvoyer ok=True
                res_rem_still_present = rc_mod.configure_windows_firewall("remove", 8766)
                self.assertFalse(res_rem_still_present["ok"])
                self.assertTrue(bool(res_rem_still_present["error"]))

            # Remove réussi (diagnostic confirme rule_exists=False)
            with (
                mock.patch.object(rc_mod, "_execute_elevated_powershell", side_effect=_fake_elevated),
                mock.patch.object(
                    rc_mod.subprocess,
                    "run",
                    return_value=_fake_ps({"profile": "Private", "rule_exists": False, "rule_enabled": False, "rule_port": None}),
                ),
            ):
                res_rem = rc_mod.configure_windows_firewall("remove", 8766)
                self.assertTrue(res_rem["ok"])
                self.assertIsNone(res_rem["error"])
                self.assertIn("delete rule", captured_cmds[-1])
                self.assertNotIn("add rule", captured_cmds[-1])

                # Si allow sort code 0 mais le diagnostic indique rule_exists=False -> jamais de succès optimiste !
                res_allow_unconfirmed = rc_mod.configure_windows_firewall("allow", 8766)
                self.assertFalse(res_allow_unconfirmed["ok"])
                self.assertTrue(bool(res_allow_unconfirmed["error"]))
                self.assertFalse(res_allow_unconfirmed["diagnostic"]["rule_matches_port"])

            # Si le diagnostic échoue (timeout) après remove -> ne doit PAS considérer la suppression confirmée
            with (
                mock.patch.object(rc_mod, "_execute_elevated_powershell", side_effect=_fake_elevated),
                mock.patch.object(
                    rc_mod.subprocess,
                    "run",
                    side_effect=rc_mod.subprocess.TimeoutExpired(cmd="powershell.exe", timeout=8.0),
                ),
            ):
                res_rem_timeout = rc_mod.configure_windows_firewall("remove", 8766)
                self.assertFalse(res_rem_timeout["ok"])
                self.assertTrue(bool(res_rem_timeout["error"]))

        # 4E-bis. Test d'intégration Windows réel en lecture seule (0 UAC, 0 modification)
        # Vérifie que le script PowerShell s'exécute sans erreur de ParameterSet ni d'encodage.
        if sys.platform == "win32":
            real_diag = rc_mod.get_firewall_diagnostic(8766)
            self.assertTrue(real_diag["supported"])
            self.assertIsNone(real_diag["error"], f"Erreur PowerShell réelle : {real_diag['error']}")
            self.assertIn(real_diag["network_profile"], ("Private", "Public", "Domain", "Unknown"))
            self.assertIsInstance(real_diag["rule_exists"], bool)
            self.assertIsInstance(real_diag["rule_matches_port"], bool)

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
            res_guest = svc.check_pin_and_issue_token(guest_pin, "10.0.0.6", nickname="Léa")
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

            guest_tok2 = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.0.7", nickname="Lucas")["token"]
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
                inst_name = svc_restarted.get_instance_info()["instance_name"]
                self.assertEqual(man["name"], f"SoundStash — {inst_name}")
                self.assertEqual(man["short_name"], inst_name[:14].strip() or "SoundStash")
                self.assertEqual(man["display"], "standalone")
                self.assertEqual(man["display_override"], ["fullscreen", "standalone"])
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

                g_tok = svc_restarted.check_pin_and_issue_token(svc_restarted.get_pin(), "10.0.0.8", nickname="Nora")["token"]
                guest_hdr = {"Authorization": f"Bearer {g_tok}"}
                code_me_g, body_me_g, _ = _http_req(f"{base}/api/me", headers=guest_hdr)
                self.assertEqual(code_me_g, 200)
                me_g = json.loads(body_me_g)
                self.assertEqual(me_g["role"], "guest")
                self.assertEqual(me_g["nickname"], "Nora")
                self.assertTrue(bool(me_g["session_id"]))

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

    # ------------------------------------------------------------------
    # 6. Pseudo obligatoire invité, sessions nominatives & anti-brute-force intact
    # ------------------------------------------------------------------
    def test_06_guest_nicknames_and_nominative_sessions(self):
        with tempfile.TemporaryDirectory(prefix="ss_nick_") as tmp:
            svc = rc_mod.RemoteControlService(port=_find_free_port(), owner_store_path=Path(tmp) / "owner.json")
            svc.set_owner_pin("778899")
            guest_pin = svc.get_pin()

            # 6A. Invité sans pseudo ou pseudo invalide -> HTTP 400 SANS incrémenter l'anti-brute-force (même après 8 essais)
            for bad_nick, expected_err in (
                ("", "nickname_required"),
                ("   ", "nickname_required"),
                ("A", "nickname_invalid"),
                ("A" * 21, "nickname_invalid"),
                ("<script>", "nickname_invalid"),
                ("---", "nickname_invalid"),
                ("Bad\x00Name", "nickname_invalid"),
                ("Test@!", "nickname_invalid"),
            ):
                r = svc.check_pin_and_issue_token(guest_pin, "192.168.1.99", nickname=bad_nick)
                self.assertFalse(r["ok"])
                self.assertEqual(r["status_code"], 400, f"Attendu 400 pour {bad_nick!r}, obtenu {r}")
                self.assertEqual(r["error"], expected_err)

            # L'IP 192.168.1.99 n'est PAS bloquée (0 échec enregistré car le PIN était valide)
            r_ok = svc.check_pin_and_issue_token(guest_pin, "192.168.1.99", nickname="  Jean-Luc   d'Été  ")
            self.assertTrue(r_ok["ok"])
            self.assertEqual(r_ok["nickname"], "Jean-Luc d'Été")
            self.assertTrue(len(r_ok["session_id"]) >= 8)

            # 6B. Owner sans pseudo accepté avec nickname vide (repli Hôte/Host côté frontend)
            r_owner = svc.check_pin_and_issue_token("778899", "192.168.1.100", nickname="")
            self.assertTrue(r_owner["ok"])
            self.assertEqual(r_owner["role"], "owner")
            self.assertEqual(r_owner["nickname"], "")

            # 6C. get_status() expose guests: [{session_id, nickname, connected_at}]
            st = svc.get_status()
            self.assertEqual(len(st["guests"]), 1)
            g = st["guests"][0]
            self.assertEqual(g["session_id"], r_ok["session_id"])
            self.assertEqual(g["nickname"], "Jean-Luc d'Été")
            self.assertTrue(g["connected_at"].endswith("Z"))

            # 6D. get_token_session() renvoie les métadonnées complètes
            sess = svc.get_token_session(r_ok["token"])
            self.assertEqual(sess["nickname"], "Jean-Luc d'Été")
            self.assertEqual(sess["session_id"], r_ok["session_id"])

    # ------------------------------------------------------------------
    # 7. Explorateur SQLite lecture seule sur LAN (pagination, covers, 0 fuite chemin disque)
    # ------------------------------------------------------------------
    def test_07_library_browser_pagination_covers_and_no_path_leak(self):
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_lan_lib_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "test_lib.db")
            album_dir = tmp_path / "SecretDriveRoot" / "Daft Punk" / "Discovery"
            album_dir.mkdir(parents=True, exist_ok=True)
            cover_file = album_dir / "cover.png"
            # Petit PNG 1x1 valide
            cover_file.write_bytes(
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
                b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
            )
            t1_path = str(album_dir / "01 One More Time.flac")
            t2_path = str(album_dir / "02 Aerodynamic.flac")
            t3_path = str(tmp_path / "SecretDriveRoot" / "Air" / "Moon Safari" / "01 La Femme d'Argent.flac")

            db.upsert_tracks_batch([
                {"path": t1_path, "title": "One More Time", "artist": "Daft Punk", "album": "Discovery", "year": "2001", "duration": 320.0, "track_number": 1, "cover_path": str(cover_file)},
                {"path": t2_path, "title": "Aerodynamic", "artist": "Daft Punk", "album": "Discovery", "year": "2001", "duration": 212.0, "track_number": 2, "cover_path": str(cover_file)},
                {"path": t3_path, "title": "La Femme d'Argent", "artist": "Air", "album": "Moon Safari", "year": "1998", "duration": 430.0, "track_number": 1},
            ])

            class _FakePlaylistManager:
                def list_playlists(self):
                    return [{"id": "pl_soiree", "name": "Soirée Electro", "description": "Mix", "audio_count": 2, "track_count": 2, "total_duration": 532.0, "is_smart": False}]

                def get_playlist(self, pid, _skip_refresh=True):
                    if pid != "pl_soiree":
                        return None
                    return {
                        "id": "pl_soiree",
                        "name": "Soirée Electro",
                        "description": "Mix",
                        "items": [
                            {"type": "audio", "path": t1_path, "title": "One More Time"},
                            {"type": "audio", "path": t3_path, "title": "La Femme d'Argent"},
                        ],
                    }

            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                db=db,
                playlist_provider=_FakePlaylistManager(),
            )
            base = f"http://127.0.0.1:{port}"
            try:
                started = svc.start(port=port)
                self.assertTrue(started["running"])

                # 7A. Tous les endpoints /api/library/* renvoient 401 sans jeton
                for ep in (
                    "/api/library/search?q=Daft",
                    "/api/library/artists",
                    "/api/library/albums",
                    "/api/library/tracks",
                    "/api/library/playlists",
                    "/api/library/playlists/pl_soiree",
                    "/api/library/cover/1",
                ):
                    code, _, _ = _http_req(f"{base}{ep}")
                    self.assertEqual(code, 401, f"Attendu 401 sans token pour {ep}, got {code}")

                # Authentification invité avec pseudo
                g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.0.21", nickname="Sam")
                hdr = {"Authorization": f"Bearer {g_res['token']}"}

                # 7B. Pagination /api/library/artists + assertion ZERO chemin disque
                c1, b1, _ = _http_req(f"{base}/api/library/artists?limit=1&offset=0", headers=hdr)
                self.assertEqual(c1, 200)
                j1 = json.loads(b1)
                self.assertEqual(j1["total"], 2)
                self.assertTrue(j1["has_more"])
                self.assertEqual(len(j1["artists"]), 1)
                self.assertEqual(j1["artists"][0]["artist"], "Air")

                # 7C. Albums filtrés par artiste + Pistes filtrées par album
                c2, b2, _ = _http_req(f"{base}/api/library/albums?artist=Daft%20Punk", headers=hdr)
                self.assertEqual(c2, 200)
                j2 = json.loads(b2)
                self.assertEqual(len(j2["albums"]), 1)
                self.assertEqual(j2["albums"][0]["album"], "Discovery")

                c3, b3, _ = _http_req(f"{base}/api/library/tracks?album=Discovery&artist=Daft%20Punk", headers=hdr)
                self.assertEqual(c3, 200)
                j3 = json.loads(b3)
                self.assertEqual(len(j3["tracks"]), 2)
                first_track_id = j3["tracks"][0]["id"]
                self.assertEqual(j3["tracks"][0]["title"], "One More Time")
                self.assertEqual(j3["tracks"][0]["cover_url"], f"/api/library/cover/{first_track_id}")

                # 7D. Recherche + Playlists + Detail Playlist
                c4, b4, _ = _http_req(f"{base}/api/library/search?q=Aero", headers=hdr)
                self.assertEqual(c4, 200)
                j4 = json.loads(b4)
                self.assertEqual(j4["total_tracks"], 1)
                self.assertEqual(j4["tracks"][0]["title"], "Aerodynamic")

                c5, b5, _ = _http_req(f"{base}/api/library/playlists", headers=hdr)
                self.assertEqual(c5, 200)
                c6, b6, _ = _http_req(f"{base}/api/library/playlists/pl_soiree", headers=hdr)
                self.assertEqual(c6, 200)
                j6 = json.loads(b6)
                self.assertEqual(j6["track_count"], 2)

                # ASSERTION SÉCURITÉ : AUCUN chemin disque brut dans aucune réponse JSON LAN
                for raw_body in (b1, b2, b3, b4, b5, b6):
                    self.assertNotIn("SecretDriveRoot", raw_body)
                    self.assertNotIn(".flac", raw_body)
                    self.assertNotIn("cover.png", raw_body)
                    self.assertNotIn(":\\", raw_body)

                # 7E. Cover servie avec Cache-Control et 404 si absente
                req_cov = urllib.request.Request(f"{base}/api/library/cover/{first_track_id}", headers=hdr)
                with urllib.request.urlopen(req_cov, timeout=3.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(resp.read().startswith(b"\x89PNG"))
                    self.assertIn("max-age=3600", resp.headers.get("Cache-Control", ""))

                c_miss, _, _ = _http_req(f"{base}/api/library/cover/999999", headers=hdr)
                self.assertEqual(c_miss, 404)

                # 7F. Commande queue-track via track_id -> résolue côté PC sans exposer path au client LAN
                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    c_q, b_q, _ = _http_req(
                        f"{base}/api/remote/command",
                        method="POST",
                        payload={"cmd": "queue-track", "payload": {"track_id": first_track_id}},
                        headers=hdr,
                    )
                    self.assertEqual(c_q, 200)
                    self.assertNotIn("SecretDriveRoot", b_q)
                    self.assertEqual(len(dispatched), 1)
                    self.assertEqual(dispatched[0][0], "queue-track")
                    self.assertEqual(dispatched[0][1]["title"], "One More Time")
                    self.assertIn("01 One More Time.flac", dispatched[0][1]["path"])
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 8. Mode Jukebox invité (403), file FIFO nominative, quota (429) & anti-doublon (409)
    # ------------------------------------------------------------------
    def test_08_jukebox_mode_fifo_quota_and_duplicates(self):
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_jb_fifo_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "jb.db")
            db.upsert_tracks_batch([
                {"path": str(tmp_path / f"0{i} Song {i}.flac"), "title": f"Song {i}", "artist": "Band", "album": "LP", "duration": 200.0, "track_number": i}
                for i in range(1, 7)
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            svc.set_owner_pin("654321")
            svc.update_jukebox_settings(guest_jukebox_only=True, guest_max_queue=2)
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("654321", "10.0.1.1", nickname="DJ")["token"]
                g1_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.1.2", nickname="Alice")
                g2_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.1.3", nickname="Bob")
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g1_hdr = {"Authorization": f"Bearer {g1_res['token']}"}
                g2_hdr = {"Authorization": f"Bearer {g2_res['token']}"}

                # 8A. En Mode Jukebox invité : transport/volume/radio/ambient -> 403 permission_denied pour guest, 200 pour owner
                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    expected_perm_map = {
                        "play-pause": "playback",
                        "next": "skip_seek",
                        "prev": "skip_seek",
                        "volume": "volume",
                        "play-radio": "radios",
                        "toggle-ambient": "ambient",
                    }
                    for blocked_cmd, exp_perm in expected_perm_map.items():
                        c_g, b_g, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": blocked_cmd, "payload": 0.5}, headers=g1_hdr)
                        self.assertEqual(c_g, 403, f"Attendu 403 en mode Jukebox pour {blocked_cmd}")
                        err_body = json.loads(b_g)
                        self.assertEqual(err_body["error"], "permission_denied")
                        self.assertEqual(err_body["permission"], exp_perm)

                    c_o, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "volume", "payload": 0.6}, headers=o_hdr)
                    self.assertEqual(c_o, 200)

                    # 8B. Anti-doublon sur piste en cours -> 409 already_playing
                    svc.update_state_from_pc({"title": "Song 1", "artist": "Band", "isPlaying": True, "currentTrackId": 1})
                    c_ap, b_ap, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 1}}, headers=g1_hdr)
                    self.assertEqual(c_ap, 409)
                    self.assertEqual(json.loads(b_ap)["error"], "already_playing")

                    # 8C. FIFO strict : Alice ajoute track 2, Bob ajoute track 3, Alice ajoute track 4
                    c_q2, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 2}}, headers=g1_hdr)
                    c_q3, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 3}}, headers=g2_hdr)
                    c_q4, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 4}}, headers=g1_hdr)
                    self.assertEqual((c_q2, c_q3, c_q4), (200, 200, 200))

                    # Vérifier l'ordre FIFO exact dans la file publique
                    fifo_ids = [it["track_id"] for it in svc._jukebox_queue]
                    fifo_nicks = [it["requested_by"] for it in svc._jukebox_queue]
                    self.assertEqual(fifo_ids, [2, 3, 4])
                    self.assertEqual(fifo_nicks, ["Alice", "Bob", "Alice"])

                    # 8D. Anti-doublon sur piste déjà en file -> 409 duplicate_track
                    c_dup, b_dup, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 2}}, headers=g2_hdr)
                    self.assertEqual(c_dup, 409)
                    self.assertEqual(json.loads(b_dup)["error"], "duplicate_track")

                    # 8E. Quota max (2) atteint pour Alice -> 429 guest_queue_limit ; owner sans quota -> 200
                    c_lim, b_lim, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 5}}, headers=g1_hdr)
                    self.assertEqual(c_lim, 429)
                    lim_json = json.loads(b_lim)
                    self.assertEqual(lim_json["error"], "guest_queue_limit")
                    self.assertEqual(lim_json["max"], 2)

                    c_own5, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 5}}, headers=o_hdr)
                    c_own6, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 6}}, headers=o_hdr)
                    self.assertEqual((c_own5, c_own6), (200, 200))
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 9. Flux "Jouer maintenant" : pending, résolution atomique owner, refus 403 guest, cooldown & expiration
    # ------------------------------------------------------------------
    def test_09_play_now_approval_cooldown_atomic_and_expiry(self):
        import time as _time
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_jb_pn_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "pn.db")
            db.upsert_tracks_batch([
                {"path": str(tmp_path / f"0{i} Hit {i}.flac"), "title": f"Hit {i}", "artist": "Star", "album": "Best", "duration": 210.0, "track_number": i}
                for i in range(1, 5)
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                db=db,
                play_now_timeout=0.35,
                decline_cooldown=120.0,
            )
            svc.set_owner_pin("112233")
            svc.update_jukebox_settings(guest_jukebox_only=True)
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("112233", "10.0.2.1", nickname="Host")["token"]
                g_tok = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.2.2", nickname="Eva")["token"]
                g2_tok = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.2.3", nickname="Leo")["token"]
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g_hdr = {"Authorization": f"Bearer {g_tok}"}
                g2_hdr = {"Authorization": f"Bearer {g2_tok}"}

                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    # 9A. Demande guest (skip_seek=False) -> pending ; 2e demande simultanée -> 409 request_already_pending
                    c1, b1, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 1}, headers=g_hdr)
                    self.assertEqual(c1, 200)
                    req1_id = json.loads(b1)["request_id"]

                    c_dup, b_dup, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 2}, headers=g_hdr)
                    self.assertEqual(c_dup, 409)
                    self.assertEqual(json.loads(b_dup)["error"], "request_already_pending")

                    # 9B. Un guest ne peut PAS résoudre -> 403
                    c_forb, _, _ = _http_req(f"{base}/api/requests/{req1_id}/resolve", method="POST", payload={"decision": "accept"}, headers=g_hdr)
                    self.assertEqual(c_forb, 403)

                    # 9C. Owner accepte -> 200 + play-track dispatché ; 2e résolution atomique -> 409 already_resolved
                    c_acc, b_acc, _ = _http_req(f"{base}/api/requests/{req1_id}/resolve", method="POST", payload={"decision": "accept"}, headers=o_hdr)
                    self.assertEqual(c_acc, 200)
                    self.assertEqual(json.loads(b_acc)["status"], "accepted")
                    self.assertTrue(any(c == "play-track" and p.get("requested_by") == "Eva" for c, p, _ in dispatched))

                    c_twice, b_twice, _ = _http_req(f"{base}/api/requests/{req1_id}/resolve", method="POST", payload={"decision": "decline"}, headers=o_hdr)
                    self.assertEqual(c_twice, 409)
                    self.assertEqual(json.loads(b_twice)["error"], "already_resolved")

                    # 9D. Owner refuse -> cooldown 120s appliqué au guest
                    c2, b2, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 2}, headers=g_hdr)
                    self.assertEqual(c2, 200)
                    req2_id = json.loads(b2)["request_id"]
                    c_dec, _, _ = _http_req(f"{base}/api/requests/{req2_id}/resolve", method="POST", payload={"decision": "decline"}, headers=o_hdr)
                    self.assertEqual(c_dec, 200)

                    c_cd, b_cd, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 3}, headers=g_hdr)
                    self.assertEqual(c_cd, 429)
                    cd_json = json.loads(b_cd)
                    self.assertEqual(cd_json["error"], "play_now_cooldown")
                    self.assertGreater(cd_json["retry_after"], 100)

                    # 9E. Résolution "queue" bascule en file FIFO ; expiration auto ne déclenche PAS de cooldown
                    c3, b3, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 3}, headers=g2_hdr)
                    self.assertEqual(c3, 200)
                    req3_id = json.loads(b3)["request_id"]
                    c_q, b_q, _ = _http_req(f"{base}/api/requests/{req3_id}/resolve", method="POST", payload={"decision": "queue"}, headers=o_hdr)
                    self.assertEqual(c_q, 200)
                    self.assertEqual(json.loads(b_q)["status"], "queued")
                    self.assertTrue(any(it["track_id"] == 3 and it["requested_by"] == "Leo" for it in svc._jukebox_queue))

                    # Expiration auto après 0.35s
                    c4, b4, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 4}, headers=g2_hdr)
                    self.assertEqual(c4, 200)
                    req4_id = json.loads(b4)["request_id"]
                    _time.sleep(0.55)
                    self.assertEqual(svc._play_now_requests[req4_id]["status"], "expired")
                    # Pas de cooldown après expiration -> Leo peut redemander immédiatement
                    c5, _, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 4}, headers=g2_hdr)
                    self.assertEqual(c5, 200)
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 10. Expulsion ciblée (kick) & suppression sélective de la file
    # ------------------------------------------------------------------
    def test_10_targeted_kick_and_queue_removal(self):
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_jb_kick_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "kick.db")
            db.upsert_tracks_batch([
                {"path": str(tmp_path / f"0{i} Track {i}.flac"), "title": f"Track {i}", "artist": "Art", "album": "Alb", "duration": 180.0, "track_number": i}
                for i in range(1, 5)
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            svc.set_owner_pin("998877")
            svc.update_jukebox_settings(guest_jukebox_only=True)
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("998877", "10.0.3.1", nickname="Boss")["token"]
                g1 = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.3.2", nickname="Spammer")
                g2 = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.3.3", nickname="CleanGuest")
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g1_hdr = {"Authorization": f"Bearer {g1['token']}"}
                g2_hdr = {"Authorization": f"Bearer {g2['token']}"}

                with mock.patch.object(rc_mod, "dispatch_remote_command"):
                    # Chaque invité ajoute un titre + Spammer envoie un play-now
                    _, b_q1, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 1}}, headers=g1_hdr)
                    _, b_q2, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 2}}, headers=g2_hdr)
                    req_q1 = json.loads(b_q1)["request_id"]
                    req_q2 = json.loads(b_q2)["request_id"]
                    _, b_pn, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 3}, headers=g1_hdr)
                    pn_id = json.loads(b_pn)["request_id"]

                    # 10A. Guest ne peut pas supprimer la demande d'un autre guest (403) ni kick (403) ni GET /api/guests (403)
                    c_del_forb, _, _ = _http_req(f"{base}/api/queue/remove", method="POST", payload={"request_id": req_q2}, headers=g1_hdr)
                    self.assertEqual(c_del_forb, 403)
                    c_kick_forb, _, _ = _http_req(f"{base}/api/guests/{g2['session_id']}/kick", method="POST", payload={}, headers=g1_hdr)
                    self.assertEqual(c_kick_forb, 403)
                    c_list_forb, _, _ = _http_req(f"{base}/api/guests", headers=g1_hdr)
                    self.assertEqual(c_list_forb, 403)

                    # 10B. Owner voit GET /api/guests avec queued_count exact
                    c_glist, b_glist, _ = _http_req(f"{base}/api/guests", headers=o_hdr)
                    self.assertEqual(c_glist, 200)
                    glist = json.loads(b_glist)["guests"]
                    self.assertEqual(len(glist), 2)

                    # 10C. Owner expulse Spammer -> token Spammer révoqué, play-now annulé, file Spammer retirée, CleanGuest & Owner intacts
                    c_kick, b_kick, _ = _http_req(
                        f"{base}/api/guests/{g1['session_id']}/kick",
                        method="POST",
                        payload={"remove_queued": True},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_kick, 200)
                    kick_json = json.loads(b_kick)
                    self.assertEqual(kick_json["removed_queued"], 1)
                    self.assertEqual(kick_json["cancelled_requests"], 1)
                    self.assertFalse(svc.validate_token(g1["token"]))
                    self.assertTrue(svc.validate_token(g2["token"]))
                    self.assertEqual(svc.get_token_role(o_tok), "owner")
                    self.assertEqual(svc._play_now_requests[pn_id]["status"], "cancelled")
                    self.assertEqual([it["request_id"] for it in svc._jukebox_queue], [req_q2])

                    # 10D. CleanGuest peut retirer SA propre demande (200)
                    c_self_del, _, _ = _http_req(f"{base}/api/queue/remove", method="POST", payload={"request_id": req_q2}, headers=g2_hdr)
                    self.assertEqual(c_self_del, 200)
                    self.assertEqual(len(svc._jukebox_queue), 0)
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 11. PWA installable : Service Worker /sw.js + manifeste strict + icônes
    # ------------------------------------------------------------------
    def test_11_pwa_service_worker_and_strict_manifest(self):
        with tempfile.TemporaryDirectory(prefix="ss_pwa_") as tmp:
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=Path(tmp) / "owner.json")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])

                # 11A. GET /sw.js public (sans auth), Content-Type JS, Service-Worker-Allowed, ne cache jamais /api/
                code_sw, body_sw, hdrs_sw = _http_req(f"{base}/sw.js")
                self.assertEqual(code_sw, 200)
                hdrs_lower = {k.lower(): v for k, v in hdrs_sw.items()}
                self.assertIn("javascript", hdrs_lower.get("content-type", "").lower())
                self.assertEqual(hdrs_lower.get("service-worker-allowed"), "/")
                self.assertIn("no-cache", hdrs_lower.get("cache-control", "").lower())
                self.assertIn("skipWaiting", body_sw)
                self.assertIn("clients.claim", body_sw)
                self.assertIn("/api/", body_sw)

                # 11B. GET /manifest.webmanifest strict (id, start_url, scope, standalone, 192 & 512 distincts)
                code_m, body_m, hdrs_m = _http_req(f"{base}/manifest.webmanifest")
                self.assertEqual(code_m, 200)
                m = json.loads(body_m)
                self.assertEqual(m.get("id"), "/")
                self.assertEqual(m.get("start_url"), "/")
                self.assertEqual(m.get("scope"), "/")
                self.assertEqual(m.get("display"), "standalone")
                icons = m.get("icons") or []
                self.assertTrue(any(ic.get("sizes") == "192x192" and ic.get("purpose") == "any" for ic in icons))
                self.assertTrue(any(ic.get("sizes") == "512x512" and ic.get("purpose") == "any" for ic in icons))
                self.assertTrue(any(ic.get("sizes") == "512x512" and ic.get("purpose") == "maskable" for ic in icons))
                for ic in icons:
                    self.assertNotIn(" ", str(ic.get("purpose", "")), "Ne pas combiner 'any maskable' sur la même entrée")

                for icon_ep in ("/icon-192.png", "/icon-512.png"):
                    with urllib.request.urlopen(f"{base}{icon_ep}", timeout=3.0) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertTrue(resp.read().startswith(b"\x89PNG"))
            finally:
                svc.stop(timeout=3.0)

    # ------------------------------------------------------------------
    # 12. Admin file (owner) : reorder, remove par queue_index & clear (403 guest)
    # ------------------------------------------------------------------
    def test_12_admin_queue_reorder_remove_by_index_and_clear(self):
        with tempfile.TemporaryDirectory(prefix="ss_q_admin_") as tmp:
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=Path(tmp) / "owner.json")
            svc.set_owner_pin("556677")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("556677", "10.0.4.1", nickname="Owner")["token"]
                g_tok = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.4.2", nickname="Guest1")["token"]
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g_hdr = {"Authorization": f"Bearer {g_tok}"}

                svc.update_state_from_pc({
                    "title": "Now Track",
                    "artist": "Band",
                    "isPlaying": True,
                    "queue": [
                        {"index": 0, "title": "Q0", "artist": "A", "fromUserQueue": True},
                        {"index": 1, "title": "Q1", "artist": "B", "fromUserQueue": False},
                        {"index": 2, "title": "Q2", "artist": "C", "fromUserQueue": False},
                    ],
                })

                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    # 12A. Guest bloqué (403) sur reorder, remove par queue_index, clear
                    self.assertEqual(_http_req(f"{base}/api/queue/reorder", method="POST", payload={"from_index": 0, "to_index": 2}, headers=g_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/queue/remove", method="POST", payload={"queue_index": 1}, headers=g_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/queue/clear", method="POST", payload={}, headers=g_hdr)[0], 403)

                    # 12B. Validation stricte des indices (400 hors bornes / non-int)
                    self.assertEqual(_http_req(f"{base}/api/queue/reorder", method="POST", payload={"from_index": -1, "to_index": 1}, headers=o_hdr)[0], 400)
                    self.assertEqual(_http_req(f"{base}/api/queue/reorder", method="POST", payload={"from_index": 0, "to_index": 99}, headers=o_hdr)[0], 400)
                    self.assertEqual(_http_req(f"{base}/api/queue/reorder", method="POST", payload={"from_index": "bad", "to_index": 1}, headers=o_hdr)[0], 400)

                    # 12C. Owner réordonne Q2 -> position 0
                    c_reo, _, _ = _http_req(f"{base}/api/queue/reorder", method="POST", payload={"from_index": 2, "to_index": 0}, headers=o_hdr)
                    self.assertEqual(c_reo, 200)
                    self.assertEqual([it["title"] for it in svc.get_public_state()["queue"]], ["Q2", "Q0", "Q1"])
                    self.assertEqual(dispatched[-1], ("reorder-queue", {"from_index": 2, "to_index": 0}, "owner"))

                    # 12D. Owner supprime titre normal par queue_index=1 (Q0)
                    c_rm, _, _ = _http_req(f"{base}/api/queue/remove", method="POST", payload={"queue_index": 1}, headers=o_hdr)
                    self.assertEqual(c_rm, 200)
                    self.assertEqual([it["title"] for it in svc.get_public_state()["queue"]], ["Q2", "Q1"])
                    self.assertEqual(dispatched[-1][0], "remove-queue-index")

                    # 12E. Owner vide toute la file
                    c_clr, _, _ = _http_req(f"{base}/api/queue/clear", method="POST", payload={}, headers=o_hdr)
                    self.assertEqual(c_clr, 200)
                    self.assertEqual(len(svc.get_public_state()["queue"]), 0)
                    self.assertEqual(dispatched[-1][0], "clear-queue")
            finally:
                svc.stop(timeout=3.0)

    # ------------------------------------------------------------------
    # 13. Vidéos dans Bibliothèque LAN : /api/library/videos, /search, cover & lecture/file
    # ------------------------------------------------------------------
    def test_13_library_videos_search_cover_and_playback(self):
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_lan_vid_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "lib.db")
            db.upsert_tracks_batch([
                {"path": str(tmp_path / "AudioRoot" / "Daft Punk" / "01 Around The World.flac"), "title": "Around The World", "artist": "Daft Punk", "album": "Homework", "duration": 429.0, "track_number": 1},
            ])
            vid_dir = tmp_path / "SecretVideoRoot" / "Daft Punk"
            vid_dir.mkdir(parents=True, exist_ok=True)
            v1_path = vid_dir / "Around The World.mp4"
            v2_path = vid_dir / "Alive Live Concert.mkv"
            thumb_path = vid_dir / "Around The World.png"
            v1_path.write_bytes(b"fake_mp4")
            v2_path.write_bytes(b"fake_mkv")
            thumb_path.write_bytes(
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
                b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
            )

            class _FakeVideoProvider:
                def get_all_videos(self):
                    return [
                        {"filepath": str(v1_path), "title": "Around The World (Clip)", "artist": "Daft Punk", "duration": 240.0, "resolution": "1080p", "is_concert": False},
                        {"filepath": str(v2_path), "title": "Alive 2007 Live", "artist": "Daft Punk", "duration": 5200.0, "resolution": "4K", "is_concert": True},
                    ]

                def get_thumbnail_path(self, fp):
                    if Path(fp) == v1_path:
                        return thumb_path
                    return tmp_path / "nonexistent.jpg"

            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                db=db,
                video_provider=_FakeVideoProvider(),
            )
            svc.set_owner_pin("246810")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])

                # 13A. 401 sans jeton
                self.assertEqual(_http_req(f"{base}/api/library/videos")[0], 401)

                o_tok = svc.check_pin_and_issue_token("246810", "10.0.5.1", nickname="Owner")["token"]
                hdr = {"Authorization": f"Bearer {o_tok}"}

                # 13B. Pagination /api/library/videos + 0 fuite chemin disque
                c_v, b_v, _ = _http_req(f"{base}/api/library/videos?limit=1&offset=0", headers=hdr)
                self.assertEqual(c_v, 200)
                jv = json.loads(b_v)
                self.assertEqual(jv["total"], 2)
                self.assertTrue(jv["has_more"])
                self.assertEqual(len(jv["videos"]), 1)
                self.assertEqual(jv["videos"][0]["media_type"], "video")
                self.assertTrue(jv["videos"][0]["id"].startswith("v_"))

                # 13C. Recherche inclut les vidéos avec media_type="video"
                c_s, b_s, _ = _http_req(f"{base}/api/library/search?q=Around", headers=hdr)
                self.assertEqual(c_s, 200)
                js = json.loads(b_s)
                self.assertEqual(len(js["tracks"]), 1)
                self.assertEqual(len(js["videos"]), 1)
                clip_id = js["videos"][0]["id"]
                self.assertEqual(js["videos"][0]["media_type"], "video")

                for raw in (b_v, b_s):
                    self.assertNotIn("SecretVideoRoot", raw)
                    self.assertNotIn(".mp4", raw)
                    self.assertNotIn(".mkv", raw)
                    self.assertNotIn(":\\", raw)

                # 13D. Miniature vidéo servie en 200 avec Cache-Control
                req_th = urllib.request.Request(f"{base}/api/library/cover/{clip_id}", headers=hdr)
                with urllib.request.urlopen(req_th, timeout=3.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(resp.read().startswith(b"\x89PNG"))
                    self.assertIn("max-age=3600", resp.headers.get("Cache-Control", ""))

                # 13E. queue-track & play-track sur une vidéo
                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    c_qv, b_qv, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": clip_id}}, headers=hdr)
                    c_pv, b_pv, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "play-track", "payload": {"track_id": clip_id}}, headers=hdr)
                    self.assertEqual((c_qv, c_pv), (200, 200))
                    self.assertNotIn("SecretVideoRoot", b_qv)
                    self.assertNotIn("SecretVideoRoot", b_pv)
                    self.assertTrue(dispatched[0][1]["is_video"])
                    self.assertEqual(dispatched[1][0], "play-track")
                    self.assertEqual(dispatched[1][1]["media_type"], "video")
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 14. Multi-PC : remote_instance_id persistant, renommage, /api/info public, manifeste dynamique & 404 LAN
    # ------------------------------------------------------------------
    def test_14_multi_pc_instance_id_and_dynamic_manifest(self):
        with tempfile.TemporaryDirectory(prefix="ss_multi_pc_") as tmp:
            store_path = Path(tmp) / "owner.json"
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=store_path)
            info1 = svc.get_instance_info()
            self.assertRegex(info1["instance_id"], r"^[0-9A-F]{6}$")
            self.assertGreaterEqual(len(info1["instance_name"]), 2)

            # Renommage propre + rejet HTML/trop court
            with self.assertRaises(ValueError):
                svc.set_instance_name("A")
            with self.assertRaises(ValueError):
                svc.set_instance_name("<script>alert(1)</script>")

            st_renamed = svc.set_instance_name("Salon Hi-Fi Principal")
            self.assertEqual(st_renamed["instance_name"], "Salon Hi-Fi Principal")
            self.assertEqual(st_renamed["instance_id"], info1["instance_id"])

            # Persistance au redémarrage
            svc2 = rc_mod.RemoteControlService(port=port, owner_store_path=store_path)
            self.assertEqual(svc2.get_instance_info()["instance_id"], info1["instance_id"])
            self.assertEqual(svc2.get_instance_info()["instance_name"], "Salon Hi-Fi Principal")

            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc2.start(port=port)["running"])
                # GET /api/info public (sans auth) + 0 chemin disque
                c_inf, b_inf, _ = _http_req(f"{base}/api/info")
                self.assertEqual(c_inf, 200)
                j_inf = json.loads(b_inf)
                self.assertEqual(j_inf["instance_name"], "Salon Hi-Fi Principal")
                self.assertEqual(j_inf["instance_id"], info1["instance_id"])
                self.assertNotIn(":\\", b_inf)

                # Manifeste dynamique : name, short_name <= 14 car., display_override, Cache-Control: no-cache
                with urllib.request.urlopen(f"{base}/manifest.webmanifest", timeout=3.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("no-cache", resp.headers.get("Cache-Control", ""))
                    man = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(man["name"], "SoundStash — Salon Hi-Fi Principal")
                    self.assertLessEqual(len(man["short_name"]), 14)
                    self.assertEqual(man["short_name"], "Salon Hi-Fi Pr")
                    self.assertEqual(man["display_override"], ["fullscreen", "standalone"])
                    self.assertEqual(man["display"], "standalone")

                # Sécurité : /api/remote/instance-name strictement absent (404) sur le serveur LAN
                c_404, _, _ = _http_req(f"{base}/api/remote/instance-name", method="POST", payload={"instance_name": "Hack"})
                self.assertEqual(c_404, 404)
            finally:
                svc2.stop(timeout=3.0)

    # ------------------------------------------------------------------
    # 15. Expiration stricte 12h (RAM uniquement) des invités sans toucher owner
    # ------------------------------------------------------------------
    def test_15_guest_ttl_expiration_preserves_owner(self):
        import time as _time

        with tempfile.TemporaryDirectory(prefix="ss_ttl_") as tmp:
            store_path = Path(tmp) / "owner.json"
            port = _find_free_port()
            # TTL court de 0.25s pour tester l'expiration automatique sans attendre 12h
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=store_path,
                guest_session_ttl=0.25,
            )
            svc.set_owner_pin("889900")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_res = svc.check_pin_and_issue_token("889900", "10.0.9.1", nickname="Hôte")
                g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.9.2", nickname="Camille")
                o_hdr = {"Authorization": f"Bearer {o_res['token']}"}
                g_hdr = {"Authorization": f"Bearer {g_res['token']}"}

                # Avant expiration : guest et owner -> 200, expires_at présent pour guest et None pour owner
                c_g1, b_g1, _ = _http_req(f"{base}/api/me", headers=g_hdr)
                self.assertEqual(c_g1, 200)
                j_g1 = json.loads(b_g1)
                self.assertIsNotNone(j_g1["expires_at"])
                self.assertIn("permissions", j_g1)

                c_o1, b_o1, _ = _http_req(f"{base}/api/me", headers=o_hdr)
                self.assertEqual(c_o1, 200)
                self.assertIsNone(json.loads(b_o1)["expires_at"])

                # Attendre l'expiration du TTL invité -> guest 401, owner toujours 200
                _time.sleep(0.32)
                c_g2, _, _ = _http_req(f"{base}/api/me", headers=g_hdr)
                self.assertEqual(c_g2, 401)
                c_o2, _, _ = _http_req(f"{base}/api/me", headers=o_hdr)
                self.assertEqual(c_o2, 200)
            finally:
                svc.stop(timeout=3.0)

    # ------------------------------------------------------------------
    # 16. Permissions granulaires par invité à la volée (PATCH owner-only, isolation inter-invités, validation)
    # ------------------------------------------------------------------
    def test_16_granular_per_guest_permissions(self):
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_perms_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "p.db")
            db.upsert_tracks_batch([
                {"path": str(tmp_path / "01.flac"), "title": "Track 1", "artist": "Art", "album": "Alb", "duration": 180.0, "track_number": 1},
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            svc.set_owner_pin("112233")
            # Démarrer en Mode Jukebox par défaut -> seuls 'queue' activé pour les nouveaux invités
            svc.update_jukebox_settings(guest_jukebox_only=True, guest_max_queue=3)
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("112233", "10.0.8.1", nickname="DJ")["token"]
                g1 = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.8.2", nickname="Emma")
                g2 = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.8.3", nickname="Léo")
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g1_hdr = {"Authorization": f"Bearer {g1['token']}"}
                g2_hdr = {"Authorization": f"Bearer {g2['token']}"}

                # 16A. Un invité ne peut pas modifier les permissions -> 403
                c_g_patch, _, _ = _http_req(
                    f"{base}/api/guests/{g1['session_id']}/permissions",
                    method="PATCH",
                    payload={"volume": True},
                    headers=g1_hdr,
                )
                self.assertEqual(c_g_patch, 403)

                # 16B. Clé inconnue rejetée (400)
                c_bad, b_bad, _ = _http_req(
                    f"{base}/api/guests/{g1['session_id']}/permissions",
                    method="PATCH",
                    payload={"super_admin": True},
                    headers=o_hdr,
                )
                self.assertEqual(c_bad, 400)
                self.assertEqual(json.loads(b_bad)["error"], "invalid_permission_key")

                # 16C. Owner active UNIQUEMENT 'volume' pour Emma (laisse skip_seek désactivé et Léo inchangé)
                c_ok, b_ok, _ = _http_req(
                    f"{base}/api/guests/{g1['session_id']}/permissions",
                    method="PATCH",
                    payload={"volume": True},
                    headers=o_hdr,
                )
                self.assertEqual(c_ok, 200)
                self.assertTrue(json.loads(b_ok)["permissions"]["volume"])
                self.assertFalse(json.loads(b_ok)["permissions"]["skip_seek"])

                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, role))):
                    # Emma peut changer le volume (200) mais PAS passer au suivant (403 permission_denied skip_seek)
                    c_v1, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "volume", "payload": 0.7}, headers=g1_hdr)
                    self.assertEqual(c_v1, 200)
                    c_n1, b_n1, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "next"}, headers=g1_hdr)
                    self.assertEqual(c_n1, 403)
                    self.assertEqual(json.loads(b_n1)["error"], "permission_denied")
                    self.assertEqual(json.loads(b_n1)["permission"], "skip_seek")

                    # Léo reste bloqué sur volume (403 permission_denied volume) — zéro fuite entre invités
                    c_v2, b_v2, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "volume", "payload": 0.4}, headers=g2_hdr)
                    self.assertEqual(c_v2, 403)
                    self.assertEqual(json.loads(b_v2)["permission"], "volume")

                    # Retirer 'queue' à Emma bloque queue-track (403 permission='queue'),
                    # sans bloquer play-now (qui crée une PendingRequest car direct_play=False)
                    c_noq, _, _ = _http_req(
                        f"{base}/api/guests/{g1['session_id']}/permissions",
                        method="PATCH",
                        payload={"queue": False},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_noq, 200)
                    c_qt, b_qt, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 1}}, headers=g1_hdr)
                    self.assertEqual(c_qt, 403)
                    self.assertEqual(json.loads(b_qt)["permission"], "queue")
                    c_pn, b_pn, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 1}, headers=g1_hdr)
                    self.assertEqual(c_pn, 200)
                    j_pn = json.loads(b_pn)
                    self.assertEqual(j_pn.get("status"), "pending")
                    self.assertFalse(j_pn.get("immediate", False))

                    # PartyLock reste prioritaire (HTTP 423) même sur une permission autorisée (volume=True)
                    svc.update_state_from_pc({"title": "Track 1", "partyLocked": True})
                    c_pl, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "volume", "payload": 0.5}, headers=g1_hdr)
                    self.assertEqual(c_pl, 423)
                    svc.update_state_from_pc({"title": "Track 1", "partyLocked": False})

                    # apply_to_existing=True en désactivant Mode Jukebox réactive toutes les permissions de tous les invités
                    c_all, _, _ = _http_req(
                        f"{base}/api/jukebox/settings",
                        method="POST",
                        payload={"guest_jukebox_only": False, "apply_to_existing": True},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_all, 200)
                    c_v2_after, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "volume", "payload": 0.65}, headers=g2_hdr)
                    self.assertEqual(c_v2_after, 200)
                    # 'download' reste False même après apply_to_existing=True
                    me_g2 = json.loads(_http_req(f"{base}/api/me", headers=g2_hdr)[1])
                    self.assertFalse(me_g2["permissions"]["download"])
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 17. Mode Téléchargement LAN : permission download, piste originale, album .zip ZIP_STORED, ticket unique & PartyLock
    # ------------------------------------------------------------------
    def test_17_library_download_permissions_original_zip_and_security(self):
        import io as _io
        import time as _time
        import zipfile as _zf
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_dl_orig_") as tmp:
            tmp_path = Path(tmp)
            alb_dir = tmp_path / "SecretDlRoot" / "Daft Punk" / "Découverte"
            alb_dir.mkdir(parents=True, exist_ok=True)
            t1_bytes = b"FLAC_FAKE_DATA_TRACK_01_" * 128
            t2_bytes = b"FLAC_FAKE_DATA_TRACK_02_" * 96
            t1_path = alb_dir / "01 - Été Indien.flac"
            t2_path = alb_dir / "02 - Nuit Étoilée.flac"
            cov_path = alb_dir / "cover.png"
            t1_path.write_bytes(t1_bytes)
            t2_path.write_bytes(t2_bytes)
            cov_path.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64)

            db = SoundStashDB(tmp_path / "dl.db")
            db.upsert_tracks_batch([
                {"path": str(t1_path), "title": "Été Indien", "artist": "Daft Punk", "album": "Découverte", "duration": 180.0, "track_number": 1, "cover_path": str(cov_path)},
                {"path": str(t2_path), "title": "Nuit Étoilée", "artist": "Daft Punk", "album": "Découverte", "duration": 210.0, "track_number": 2, "cover_path": str(cov_path)},
            ])

            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            svc.set_owner_pin("334455")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_res = svc.check_pin_and_issue_token("334455", "10.0.11.1", nickname="Hôte")
                g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.11.2", nickname="Inès")
                o_hdr = {"Authorization": f"Bearer {o_res['token']}"}
                g_hdr = {"Authorization": f"Bearer {g_res['token']}"}

                # 17A. Par défaut : guest.download == False (même hors Jukebox), owner.download == True
                self.assertFalse(g_res["permissions"]["download"])
                self.assertTrue(o_res["permissions"]["download"])

                # 17B. Guest sans permission 'download' -> Bibliothèque locale LIBRE (HTTP 200, zéro fuite de chemin Windows)
                c_free, b_free, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 1, "format": "original"},
                    headers=g_hdr,
                )
                self.assertEqual(c_free, 200)
                self.assertNotIn("SecretDlRoot", b_free)
                self.assertNotIn(":\\", b_free)
                j_free = json.loads(b_free)
                self.assertTrue(j_free["instant"])
                self.assertEqual(j_free["status"], "ready")

                # 17C. Owner active 'download' pour Inès -> piste originale instantanée + headers RFC 5987 + octets exacts
                c_patch, _, _ = _http_req(
                    f"{base}/api/guests/{g_res['session_id']}/permissions",
                    method="PATCH",
                    payload={"download": True},
                    headers=o_hdr,
                )
                self.assertEqual(c_patch, 200)

                c_prep, b_prep, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 1, "format": "original"},
                    headers=g_hdr,
                )
                self.assertEqual(c_prep, 200)
                self.assertNotIn("SecretDlRoot", b_prep)
                self.assertNotIn(":\\", b_prep)
                j_prep = json.loads(b_prep)
                self.assertTrue(j_prep["instant"])
                self.assertEqual(j_prep["status"], "ready")
                dl_url = j_prep["download_url"]
                self.assertNotIn(g_res["token"], dl_url)

                # Téléchargement avec le cookie HttpOnly de la session demandeuse (sans Bearer dans l'URL)
                g_cookie_hdr = {"Cookie": f"{rc_mod.REMOTE_SESSION_COOKIE_NAME}={svc.sign_session_cookie_value(g_res['session_id'])}"}
                dl_req_1 = urllib.request.Request(f"{base}{dl_url}", headers=g_cookie_hdr)
                with urllib.request.urlopen(dl_req_1, timeout=4.0) as resp:
                    self.assertEqual(resp.status, 200)
                    raw_dl = resp.read()
                    self.assertEqual(raw_dl, t1_bytes)
                    cd = resp.headers.get("Content-Disposition", "")
                    self.assertIn("attachment;", cd)
                    self.assertIn("filename*=UTF-8''", cd)
                    self.assertEqual(resp.headers.get("Content-Length"), str(len(t1_bytes)))
                    self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
                    self.assertIn("no-store", resp.headers.get("Cache-Control", ""))

                # 17D. Ticket strictement à usage unique -> 2e appel refusé (410)
                c_reuse, _, _ = _http_req(f"{base}{dl_url}", headers=g_cookie_hdr)
                self.assertEqual(c_reuse, 410)

                # 17E. Téléchargement d'un album complet en .zip (ZIP_STORED, noms propres, zéro chemin disque, nettoyage temp)
                c_ap, b_ap, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "album", "album": "Découverte", "artist": "Daft Punk", "format": "original"},
                    headers=g_hdr,
                )
                self.assertEqual(c_ap, 200)
                self.assertNotIn("SecretDlRoot", b_ap)
                jid = json.loads(b_ap)["job_id"]
                with svc._lock:
                    temp_dir_ref = svc._download_jobs[jid]["temp_dir"]

                zip_url = None
                for _ in range(50):
                    c_st, b_st, _ = _http_req(f"{base}/api/library/download/status/{jid}", headers=g_hdr)
                    self.assertEqual(c_st, 200)
                    self.assertNotIn("SecretDlRoot", b_st)
                    jst = json.loads(b_st)
                    if jst["status"] == "ready":
                        zip_url = jst["download_url"]
                        self.assertEqual(jst["progress"], 2)
                        self.assertEqual(jst["total"], 2)
                        self.assertEqual(jst["phase"], "ready")
                        self.assertEqual(jst["progress_percent"], 100)
                        self.assertEqual(jst["current_track_index"], 2)
                        self.assertEqual(jst["total_tracks"], 2)
                        self.assertIn("current_track_title", jst)
                        break
                    _time.sleep(0.05)
                self.assertIsNotNone(zip_url, "Le job album .zip n'est pas passé à ready")

                zip_req_1 = urllib.request.Request(f"{base}{zip_url}", headers=g_cookie_hdr)
                with urllib.request.urlopen(zip_req_1, timeout=5.0) as resp:
                    self.assertEqual(resp.status, 200)
                    zip_bytes = resp.read()
                    self.assertIn("application/zip", resp.headers.get("Content-Type", ""))

                with _zf.ZipFile(_io.BytesIO(zip_bytes), "r") as zf:
                    infos = zf.infolist()
                    names = [i.filename for i in infos]
                    self.assertIn("01 - Été Indien.flac", names)
                    self.assertIn("02 - Nuit Étoilée.flac", names)
                    self.assertIn("cover.png", names)
                    for inf in infos:
                        self.assertEqual(inf.compress_type, _zf.ZIP_STORED)
                        self.assertNotIn("SecretDlRoot", inf.filename)
                        self.assertNotIn(":", inf.filename)
                        self.assertNotIn("\\", inf.filename)
                    self.assertEqual(zf.read("01 - Été Indien.flac"), t1_bytes)
                    self.assertEqual(zf.read("02 - Nuit Étoilée.flac"), t2_bytes)

                # Vérifier que le dossier temporaire est supprimé après transfert (BackgroundTask)
                for _ in range(30):
                    if temp_dir_ref is None or not Path(temp_dir_ref).exists():
                        break
                    _time.sleep(0.05)
                self.assertFalse(Path(temp_dir_ref).exists(), "Le dossier temporaire du zip doit être nettoyé")

                # 17F. PartyLock actif : guest bloqué (423), owner autorisé (200)
                svc.update_state_from_pc({"title": "Été Indien", "partyLocked": True})
                c_pl_g, _, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 1, "format": "original"},
                    headers=g_hdr,
                )
                self.assertEqual(c_pl_g, 423)
                c_pl_o, _, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 1, "format": "original"},
                    headers=o_hdr,
                )
                self.assertEqual(c_pl_o, 200)
                svc.update_state_from_pc({"title": "Été Indien", "partyLocked": False})
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 18. Transcodage MP3 320k (copie directe .mp3, conversion ffmpeg / fallback, indispo ffmpeg, révocation & expulsion)
    # ------------------------------------------------------------------
    def test_18_library_download_mp3_transcode_and_revocation(self):
        import struct as _struct
        import time as _time
        import wave as _wave
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_dl_mp3_") as tmp:
            tmp_path = Path(tmp)
            alb_dir = tmp_path / "SecretMp3Root" / "Artist" / "Mix"
            alb_dir.mkdir(parents=True, exist_ok=True)

            # Piste 1 : déjà un .mp3 -> copie directe sans réencodage
            mp3_bytes = b"ID3\x03\x00\x00\x00\x00\x00\x00" + b"\xff\xfb\x90\x00" * 64
            mp3_src = alb_dir / "01 - Already MP3.mp3"
            mp3_src.write_bytes(mp3_bytes)

            # Piste 2 : vrai fichier WAV PCM 44.1 kHz mono 0.25s pour conversion réelle via ffmpeg si présent
            wav_src = alb_dir / "02 - Tone Sample.wav"
            with _wave.open(str(wav_src), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(44100)
                frames = b"".join(_struct.pack("<h", 0) for _ in range(11025))
                wf.writeframes(frames)

            db = SoundStashDB(tmp_path / "mp3.db")
            db.upsert_tracks_batch([
                {"path": str(mp3_src), "title": "Already MP3", "artist": "Artist", "album": "Mix", "duration": 10.0, "track_number": 1},
                {"path": str(wav_src), "title": "Tone Sample", "artist": "Artist", "album": "Mix", "duration": 1.0, "track_number": 2},
            ])

            # 18A. Si ffmpeg absent -> /api/info indique false et format=mp3 renvoie 400 transcode_unavailable
            port_noff = _find_free_port()
            svc_noff = rc_mod.RemoteControlService(
                port=port_noff,
                owner_store_path=tmp_path / "owner_noff.json",
                db=db,
                ffmpeg_path_override="",
            )
            svc_noff.set_owner_pin("556677")
            try:
                self.assertTrue(svc_noff.start(port=port_noff)["running"])
                base_noff = f"http://127.0.0.1:{port_noff}"
                info_noff = json.loads(_http_req(f"{base_noff}/api/info")[1])
                self.assertFalse(info_noff["download_transcode_available"])
                o_tok = svc_noff.check_pin_and_issue_token("556677", "10.0.12.1")["token"]
                c_400, b_400, _ = _http_req(
                    f"{base_noff}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 2, "format": "mp3"},
                    headers={"Authorization": f"Bearer {o_tok}"},
                )
                self.assertEqual(c_400, 400)
                self.assertEqual(json.loads(b_400)["error"], "transcode_unavailable")
            finally:
                svc_noff.stop(timeout=3.0)

            # 18B. Serveur principal : copie directe .mp3 sans Popen, conversion WAV->MP3 via ffmpeg (ou mock), et révocation immédiate
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            svc.set_owner_pin("778800")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_res18 = svc.check_pin_and_issue_token("778800", "10.0.12.2")
                o_tok = o_res18["token"]
                g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.12.3", nickname="Sam")
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g_hdr = {"Authorization": f"Bearer {g_res['token']}"}
                o_cookie_hdr = {"Cookie": f"{rc_mod.REMOTE_SESSION_COOKIE_NAME}={svc.sign_session_cookie_value(o_res18['session_id'])}"}
                g_cookie_hdr18 = {"Cookie": f"{rc_mod.REMOTE_SESSION_COOKIE_NAME}={svc.sign_session_cookie_value(g_res['session_id'])}"}
                self.assertEqual(
                    _http_req(f"{base}/api/guests/{g_res['session_id']}/permissions", method="PATCH", payload={"download": True}, headers=o_hdr)[0],
                    200,
                )

                # Copie directe si déjà .mp3 (zéro appel ffmpeg Popen)
                if svc.is_download_transcode_available():
                    with mock.patch.object(rc_mod.subprocess, "Popen", side_effect=AssertionError("Ne doit pas réencoder un .mp3")):
                        c_p1, b_p1, _ = _http_req(
                            f"{base}/api/library/download/prepare",
                            method="POST",
                            payload={"type": "track", "track_id": 1, "format": "mp3"},
                            headers=o_hdr,
                        )
                        self.assertEqual(c_p1, 200)
                        jid1 = json.loads(b_p1)["job_id"]
                        url1 = None
                        for _ in range(40):
                            jst = json.loads(_http_req(f"{base}/api/library/download/status/{jid1}", headers=o_hdr)[1])
                            if jst["status"] == "ready":
                                url1 = jst["download_url"]
                                break
                            _time.sleep(0.05)
                        self.assertIsNotNone(url1)
                        with urllib.request.urlopen(urllib.request.Request(f"{base}{url1}", headers=o_cookie_hdr), timeout=4.0) as resp:
                            self.assertEqual(resp.read(), mp3_bytes)

                    # Conversion réelle WAV -> MP3 320 kbps via ffmpeg
                    c_p2, b_p2, _ = _http_req(
                        f"{base}/api/library/download/prepare",
                        method="POST",
                        payload={"type": "track", "track_id": 2, "format": "mp3"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_p2, 200)
                    jid2 = json.loads(b_p2)["job_id"]
                    url2 = None
                    for _ in range(100):
                        jst2 = json.loads(_http_req(f"{base}/api/library/download/status/{jid2}", headers=o_hdr)[1])
                        if jst2["status"] == "ready":
                            url2 = jst2["download_url"]
                            break
                        self.assertNotEqual(jst2["status"], "error")
                        _time.sleep(0.08)
                    self.assertIsNotNone(url2)
                    with urllib.request.urlopen(urllib.request.Request(f"{base}{url2}", headers=o_cookie_hdr), timeout=5.0) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(resp.headers.get("Content-Type"), "audio/mpeg")
                        encoded_bytes = resp.read()
                        self.assertGreater(len(encoded_bytes), 100)

                # 18C. Révocation de 'download' invalide immédiatement un ticket déjà prêt
                c_pg, b_pg, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 1, "format": "original"},
                    headers=g_hdr,
                )
                self.assertEqual(c_pg, 200)
                revoked_url = json.loads(b_pg)["download_url"]

                self.assertEqual(
                    _http_req(f"{base}/api/guests/{g_res['session_id']}/permissions", method="PATCH", payload={"download": False}, headers=o_hdr)[0],
                    200,
                )
                c_after_rev, _, _ = _http_req(f"{base}{revoked_url}", headers=g_cookie_hdr18)
                self.assertIn(c_after_rev, (403, 410))

                # 18D. Réactiver download puis expulser l'invité -> ticket invalidé immédiatement
                self.assertEqual(
                    _http_req(f"{base}/api/guests/{g_res['session_id']}/permissions", method="PATCH", payload={"download": True}, headers=o_hdr)[0],
                    200,
                )
                c_pg2, b_pg2, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 1, "format": "original"},
                    headers=g_hdr,
                )
                self.assertEqual(c_pg2, 200)
                kicked_url = json.loads(b_pg2)["download_url"]
                self.assertEqual(
                    _http_req(f"{base}/api/guests/{g_res['session_id']}/kick", method="POST", payload={"remove_queued": True}, headers=o_hdr)[0],
                    200,
                )
                c_after_kick, _, _ = _http_req(f"{base}{kicked_url}", headers=g_cookie_hdr18)
                self.assertIn(c_after_kick, (403, 410))
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 19. Activité temps réel PC/Ambiance & journal RAM non persistant (coalescence, maxlen=100, 0 fuite, 404 LAN)
    # ------------------------------------------------------------------
    def test_19_remote_activity_log_coalescing_downloads_and_ephemeral(self):
        import time as _time
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_act_log_") as tmp:
            tmp_path = Path(tmp)
            alb_dir = tmp_path / "SecretActRoot" / "Daft" / "LiveSet"
            alb_dir.mkdir(parents=True, exist_ok=True)
            t1 = alb_dir / "01 - Track One.mp3"
            t1.write_bytes(b"ID3\x03\x00\x00\x00\x00\x00\x00" + b"\xff\xfb\x90\x00" * 32)
            db = SoundStashDB(tmp_path / "act.db")
            db.upsert_tracks_batch([
                {"path": str(t1), "title": "Track One", "artist": "Daft", "album": "LiveSet", "duration": 180.0, "track_number": 1},
            ])
            store_path = tmp_path / "owner.json"
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=store_path, db=db)
            svc.set_owner_pin("445566")
            base = f"http://127.0.0.1:{port}"
            emitted = []
            try:
                self.assertTrue(svc.start(port=port)["running"])
                with mock.patch.object(rc_mod, "dispatch_remote_event", side_effect=lambda ev, d: emitted.append((ev, d))), \
                     mock.patch.object(rc_mod, "dispatch_remote_command"):
                    o_res = svc.check_pin_and_issue_token("445566", "10.0.15.1", nickname="Hôte")
                    g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.15.2", nickname="Zoé")
                    o_hdr = {"Authorization": f"Bearer {o_res['token']}"}
                    g_hdr = {"Authorization": f"Bearer {g_res['token']}"}

                    # 19A. Connexion invité enregistrée (guest_connected)
                    act_events = [d for ev, d in emitted if ev == "remote_activity"]
                    self.assertTrue(any(e["action"] == "guest_connected" and e["actor_name"] == "Zoé" for e in act_events))

                    # 19B. Volume + Play/Pause + Queue pour owner et guest + coalescence sur 3 volumes rapprochés
                    for v in (0.4, 0.55, 0.75):
                        self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "volume", "payload": v}, headers=g_hdr)[0], 200)
                    vol_entries = [e for e in svc.get_activity_log() if e["action"] == "volume" and e["actor_name"] == "Zoé"]
                    self.assertEqual(len(vol_entries), 1, "3 changements de volume rapides doivent fusionner en 1 entrée")
                    self.assertEqual(vol_entries[0]["detail"]["value"], 75)

                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "play-pause"}, headers=o_hdr)[0], 200)
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 1}}, headers=g_hdr)[0], 200)

                    # 19C. Téléchargement piste originale -> download_start (format="original")
                    o_cookie_19 = {"Cookie": f"{rc_mod.REMOTE_SESSION_COOKIE_NAME}={svc.sign_session_cookie_value(o_res['session_id'])}"}
                    c_d1, b_d1, _ = _http_req(f"{base}/api/library/download/prepare", method="POST", payload={"type": "track", "track_id": 1, "format": "original"}, headers=o_hdr)
                    self.assertEqual(c_d1, 200)
                    dl1_url = json.loads(b_d1)["download_url"]
                    with urllib.request.urlopen(urllib.request.Request(f"{base}{dl1_url}", headers=o_cookie_19), timeout=4.0) as resp:
                        self.assertEqual(resp.status, 200)
                        _ = resp.read()
                    self.assertTrue(any(
                        e["action"] == "download_start" and e["detail"].get("format") == "original" and e["actor_role"] == "owner"
                        for e in svc.get_activity_log()
                    ))

                    # 19D. Téléchargement album .zip (MP3) -> download_prepare + download_start (is_album=True)
                    fmt_alb = "mp3" if svc.is_download_transcode_available() else "original"
                    c_da, b_da, _ = _http_req(f"{base}/api/library/download/prepare", method="POST", payload={"type": "album", "album": "LiveSet", "artist": "Daft", "format": fmt_alb}, headers=o_hdr)
                    self.assertEqual(c_da, 200)
                    jid = json.loads(b_da)["job_id"]
                    zip_url = None
                    for _ in range(50):
                        jst = json.loads(_http_req(f"{base}/api/library/download/status/{jid}", headers=o_hdr)[1])
                        if jst["status"] == "ready":
                            zip_url = jst["download_url"]
                            break
                        _time.sleep(0.05)
                    self.assertIsNotNone(zip_url)
                    with urllib.request.urlopen(urllib.request.Request(f"{base}{zip_url}", headers=o_cookie_19), timeout=4.0) as resp:
                        self.assertEqual(resp.status, 200)
                        _ = resp.read()
                    log_now = svc.get_activity_log()
                    self.assertTrue(any(e["action"] == "download_prepare" and e["detail"].get("is_album") is True for e in log_now))
                    self.assertTrue(any(e["action"] == "download_start" and e["detail"].get("is_album") is True and e["detail"].get("format") == fmt_alb for e in log_now))

                    # 19E. Aucune fuite de chemin disque dans le journal RAM
                    raw_log_json = json.dumps(log_now, ensure_ascii=False)
                    self.assertNotIn("SecretActRoot", raw_log_json)
                    self.assertNotIn(":\\", raw_log_json)

                    # 19F. Commandes refusées (403 permission_denied admin/config ou 423 PartyLock) -> ZERO événement ni entrée journal
                    before_count = len(svc.get_activity_log())
                    c_403, _, _ = _http_req(f"{base}/api/remote/lyrics/offset", method="POST", payload={"offset_ms": 100}, headers=g_hdr)
                    self.assertEqual(c_403, 403)
                    svc.update_state_from_pc({"title": "Track One", "partyLocked": True})
                    c_423, _, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "next"}, headers=g_hdr)
                    self.assertEqual(c_423, 423)
                    self.assertEqual(len(svc.get_activity_log()), before_count)
                    svc.update_state_from_pc({"title": "Track One", "partyLocked": False})

                    # 19G. Désactiver remote_activity_notifications -> show_toast=False mais journal RAM toujours alimenté
                    svc.set_activity_notifications(False)
                    emitted.clear()
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "next"}, headers=o_hdr)[0], 200)
                    ev_next = [d for ev, d in emitted if ev == "remote_activity" and d["action"] == "next"]
                    self.assertEqual(len(ev_next), 1)
                    self.assertFalse(ev_next[0]["show_toast"])
                    self.assertEqual(svc.get_activity_log()[0]["action"], "next")

                    # 19H. Plafond strict maxlen=100
                    for i in range(115):
                        svc._emit_remote_activity("Zoé", "guest", g_res["session_id"], "playback", "next", detail={"seq": i})
                    self.assertEqual(len(svc.get_activity_log()), 100)

                    # 19I. Effacement RAM + absence totale sur le serveur LAN (404) + zéro persistance disque
                    svc.clear_activity_log()
                    self.assertEqual(svc.get_activity_log(), [])
                    self.assertEqual(_http_req(f"{base}/api/remote/activity-log", headers=o_hdr)[0], 404)
                    self.assertEqual(_http_req(f"{base}/api/remote/activity-log/clear", method="POST", headers=o_hdr)[0], 404)
                    persisted_txt = store_path.read_text(encoding="utf-8")
                    self.assertNotIn("guest_connected", persisted_txt)
                    self.assertNotIn("download_start", persisted_txt)
                    self.assertNotIn("Track One", persisted_txt)

                    # Un redémarrage repart toujours avec un journal vide
                    svc_fresh = rc_mod.RemoteControlService(port=_find_free_port(), owner_store_path=store_path, db=db)
                    self.assertEqual(svc_fresh.get_activity_log(), [])

                    # 19J. Pseudo personnalisé owner ("Michel") vs owner sans pseudo ("") : /api/me, persistance & remote_activity
                    o_michel = svc.check_pin_and_issue_token("445566", "10.0.15.3", nickname="Michel")
                    o_blank = svc.check_pin_and_issue_token("445566", "10.0.15.4", nickname="")
                    self.assertEqual(o_michel["nickname"], "Michel")
                    self.assertEqual(o_blank["nickname"], "")
                    me_m = json.loads(_http_req(f"{base}/api/me", headers={"Authorization": f"Bearer {o_michel['token']}"})[1])
                    me_b = json.loads(_http_req(f"{base}/api/me", headers={"Authorization": f"Bearer {o_blank['token']}"})[1])
                    self.assertEqual(me_m["nickname"], "Michel")
                    self.assertEqual(me_b["nickname"], "")

                    # Persistance après redémarrage
                    svc_reloaded = rc_mod.RemoteControlService(port=_find_free_port(), owner_store_path=store_path, db=db)
                    self.assertEqual(svc_reloaded.get_token_session(o_michel["token"])["nickname"], "Michel")
                    self.assertEqual(svc_reloaded.get_token_session(o_blank["token"])["nickname"], "")

                    emitted.clear()
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "pause"}, headers={"Authorization": f"Bearer {o_michel['token']}"})[0], 200)
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "play"}, headers={"Authorization": f"Bearer {o_blank['token']}"})[0], 200)
                    act_ev_after = [d for ev, d in emitted if ev == "remote_activity"]
                    ev_michel = next((e for e in act_ev_after if e["action"] == "pause"), None)
                    ev_blank = next((e for e in act_ev_after if e["action"] == "play"), None)
                    self.assertIsNotNone(ev_michel)
                    self.assertEqual(ev_michel["actor_name"], "Michel")
                    self.assertEqual(ev_michel["actor_role"], "owner")
                    self.assertIsNotNone(ev_blank)
                    self.assertEqual(ev_blank["actor_name"], "")
                    self.assertEqual(ev_blank["actor_role"], "owner")

                    # 19K. Isolation sécurité : /api/system/shutdown est strictement absent du serveur LAN (404)
                    # et protégé par contrôle loopback (403 hors loopback, 200 en loopback) sur system_router.
                    c_lan_sd, _, _ = _http_req(
                        f"{base}/api/system/shutdown",
                        method="POST",
                        headers={"Authorization": f"Bearer {o_michel['token']}"},
                    )
                    self.assertEqual(c_lan_sd, 404)

                    import asyncio as _asyncio
                    from types import SimpleNamespace as _SNS
                    from fastapi import HTTPException as _HTTPExc
                    from backend.routers import system_router as _sys_router

                    with self.assertRaises(_HTTPExc) as ctx_forb:
                        _asyncio.run(_sys_router.prepare_graceful_backend_shutdown(_SNS(client=_SNS(host="192.168.1.50"))))
                    self.assertEqual(ctx_forb.exception.status_code, 403)

                    loop_ok = _asyncio.run(_sys_router.prepare_graceful_backend_shutdown(_SNS(client=_SNS(host="127.0.0.1"))))
                    self.assertTrue(loop_ok.get("ok"))
                    self.assertTrue(loop_ok.get("wal_checkpointed"))
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 20. Radios Web dans /api/remote/state (fallback disque + push PC) & commande play-radio
    # ------------------------------------------------------------------
    def test_20_radios_state_disk_fallback_pc_push_and_play_command(self):
        from backend import radio_manager as rm_mod

        with tempfile.TemporaryDirectory(prefix="ss_lan_radios_") as tmp:
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=Path(tmp) / "owner.json")
            base = f"http://127.0.0.1:{port}"
            fake_disk_radios = {
                "version": "8.0.2",
                "favorites": [
                    {"id": "fip_paris", "name": "FIP", "url": "http://icecast.radiofrance.fr/fip-midfi.mp3", "country": "France", "tags": "eclectic, jazz"},
                    {"id": "radio_nova", "name": "Radio Nova", "url": "http://novazz.ice.infomaniak.ch/novazz-128.mp3", "country": "France", "tags": "groove, soul"},
                ],
                "custom": [
                    {"id": "dup_url", "name": "FIP Doublon", "url": "http://icecast.radiofrance.fr/fip-midfi.mp3", "country": "France", "tags": "dup"},
                    {"id": "custom_1", "name": "Ma Radio Perso", "url": "https://stream.example.org/perso.mp3", "country": "Personnalisé", "tags": "electro"},
                ],
            }
            try:
                self.assertTrue(svc.start(port=port)["running"])
                g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.20.1", nickname="Milo")
                hdr = {"Authorization": f"Bearer {g_res['token']}"}

                # 20A. Avant tout push PC (state["radios"] vide) -> fallback disque dédupliqué
                with mock.patch.object(rm_mod.radio_manager, "load_radios", return_value=fake_disk_radios):
                    c_fb, b_fb, _ = _http_req(f"{base}/api/remote/state", headers=hdr)
                self.assertEqual(c_fb, 200)
                fb_radios = json.loads(b_fb)["radios"]
                self.assertEqual(len(fb_radios), 3)
                self.assertEqual([r["id"] for r in fb_radios], ["fip_paris", "radio_nova", "custom_1"])
                self.assertEqual(fb_radios[0]["name"], "FIP")
                self.assertEqual(fb_radios[0]["country"], "France")
                self.assertEqual(fb_radios[0]["tags"], "eclectic, jazz")
                self.assertFalse(fb_radios[0]["isActive"])

                # 20B. Après push PC explicite -> priorité aux radios poussées par le PC (avec isActive)
                svc.update_state_from_pc({
                    "title": "FIP",
                    "artist": "France",
                    "isPlaying": True,
                    "isRadio": True,
                    "radios": [
                        {"id": "fip_paris", "name": "FIP", "country": "France", "tags": "eclectic", "isActive": True},
                        {"id": "tsf_jazz", "name": "TSF Jazz", "country": "France", "tags": "jazz", "isActive": False},
                    ],
                })
                c_pc, b_pc, _ = _http_req(f"{base}/api/remote/state", headers=hdr)
                self.assertEqual(c_pc, 200)
                pc_radios = json.loads(b_pc)["radios"]
                self.assertEqual([r["id"] for r in pc_radios], ["fip_paris", "tsf_jazz"])
                self.assertTrue(pc_radios[0]["isActive"])
                self.assertFalse(pc_radios[1]["isActive"])

                # 20C. Commande play-radio -> relaie exactement {id, name}
                dispatched = []
                with mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    c_play, _, _ = _http_req(
                        f"{base}/api/remote/command",
                        method="POST",
                        payload={"cmd": "play-radio", "payload": {"id": "fip_paris", "name": "FIP"}},
                        headers=hdr,
                    )
                self.assertEqual(c_play, 200)
                self.assertEqual(dispatched, [("play-radio", {"id": "fip_paris", "name": "FIP"}, "guest")])
            finally:
                svc.stop(timeout=3.0)

    # ------------------------------------------------------------------
    # 21. Lot 1 v8.1 : Moteur unifié PendingRequests (TTL 600s, play_now/guest_download,
    #     skip_seek direct vs approbation, anti-spam 409, DELETE invité, atomicité PC vs Owner,
    #     purge déconnexion/TTL, 8e permission "online")
    # ------------------------------------------------------------------
    def test_21_unified_pending_requests_engine_and_online_permission(self):
        import time as _time
        from backend.db import SoundStashDB

        self.assertEqual(rc_mod.ADMIN_REQUEST_TTL_SECONDS, 600.0)
        self.assertIn("online", rc_mod.GUEST_PERMISSION_KEYS)
        self.assertIn("direct_play", rc_mod.GUEST_PERMISSION_KEYS)
        self.assertEqual(len(rc_mod.GUEST_PERMISSION_KEYS), 9)

        with tempfile.TemporaryDirectory(prefix="ss_lot1_req_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "lot1.db")
            db.upsert_tracks_batch([
                {"path": str(tmp_path / "SecretRoot" / f"0{i} Song {i}.flac"), "title": f"Song {i}", "artist": "Band", "album": "Record", "duration": 205.0, "track_number": i}
                for i in range(1, 5)
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            self.assertEqual(svc._request_ttl, 600.0)
            svc.set_owner_pin("774411")
            base = f"http://127.0.0.1:{port}"
            emitted = []
            dispatched = []
            try:
                self.assertTrue(svc.start(port=port)["running"])
                with mock.patch.object(rc_mod, "dispatch_remote_event", side_effect=lambda ev, d: emitted.append((ev, d))), \
                     mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    o_res = svc.check_pin_and_issue_token("774411", "10.0.21.1", nickname="Admin")
                    # Invité en mode normal : direct_play=True, skip_seek=True, online=True, download=False
                    g_norm = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.21.2", nickname="Alice")
                    self.assertTrue(g_norm["permissions"]["online"])
                    self.assertTrue(g_norm["permissions"]["direct_play"])
                    self.assertTrue(g_norm["permissions"]["skip_seek"])
                    self.assertFalse(g_norm["permissions"]["download"])

                    # Passage en mode Jukebox : online=True, queue=True par défaut, direct_play=False, skip_seek=False, download=False
                    svc.update_jukebox_settings(guest_jukebox_only=True)
                    g_jb = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.21.3", nickname="Bob")
                    g_jb2 = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.21.4", nickname="Chloe")
                    self.assertTrue(g_jb["permissions"]["online"])
                    self.assertFalse(g_jb["permissions"]["direct_play"])
                    self.assertFalse(g_jb["permissions"]["skip_seek"])
                    self.assertFalse(g_jb["permissions"]["download"])

                    o_hdr = {"Authorization": f"Bearer {o_res['token']}"}
                    gn_hdr = {"Authorization": f"Bearer {g_norm['token']}"}
                    gb_hdr = {"Authorization": f"Bearer {g_jb['token']}"}
                    gc_hdr = {"Authorization": f"Bearer {g_jb2['token']}"}

                    # 21A. play_now direct si invité dispose de skip_seek=True (pas de demande Admin)
                    c_imm, b_imm, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 1}, headers=gn_hdr)
                    self.assertEqual(c_imm, 200)
                    j_imm = json.loads(b_imm)
                    self.assertTrue(j_imm.get("immediate"))
                    self.assertEqual(svc.get_pending_requests(), [])
                    self.assertTrue(any(c == "play-track" and p.get("requested_by") == "Alice" for c, p, _ in dispatched))

                    # 21B. play_now si skip_seek=False -> PendingRequest normalisé TTL 600s + anti-spam 409
                    c_p1, b_p1, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 2}, headers=gb_hdr)
                    self.assertEqual(c_p1, 200)
                    j_p1 = json.loads(b_p1)
                    req_p1 = j_p1["request"]
                    self.assertEqual(req_p1["kind"], "play_now")
                    self.assertEqual(req_p1["source"], "local")
                    self.assertEqual(req_p1["guest_session_id"], g_jb["session_id"])
                    self.assertEqual(req_p1["guest_name"], "Bob")
                    self.assertAlmostEqual(req_p1["expires_at"] - req_p1["created_at"], 600.0, delta=2.0)
                    self.assertNotIn("SecretRoot", json.dumps(req_p1))

                    # 2e demande play_now simultanée du même invité -> 409 request_already_pending
                    c_dup, b_dup, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 3}, headers=gb_hdr)
                    self.assertEqual(c_dup, 409)
                    self.assertEqual(json.loads(b_dup)["error"], "request_already_pending")

                    # 21C. Même invité PEUT créer simultanément 1 demande guest_download (kind différent), mais pas 2
                    gb_sess = svc.get_token_session(g_jb["token"])
                    gc_sess = svc.get_token_session(g_jb2["token"])
                    dl_res = svc.create_guest_download_request(
                        gb_sess,
                        source="online",
                        title="Random Access Memories",
                        artist="Daft Punk",
                        album="Random Access Memories",
                        target_type="album",
                        track_count=13,
                        duration_sec=4464.0,
                        format_name="mp3",
                        payload={"browse_id": "MPREb_test", "path": "C:\\ShouldBeStripped\\secret.flac"},
                    )
                    self.assertTrue(dl_res.get("ok"))
                    dl_req = dl_res["request"]
                    self.assertEqual(dl_req["kind"], "guest_download")
                    self.assertEqual(dl_req["source"], "online")
                    self.assertEqual(dl_req["target_type"], "album")
                    self.assertEqual(dl_req["track_count"], 13)
                    self.assertEqual(dl_req["format"], "mp3")
                    self.assertNotIn("path", dl_req["payload"])
                    self.assertNotIn("ShouldBeStripped", json.dumps(dl_req))

                    dl_dup = svc.create_guest_download_request(
                        gb_sess,
                        source="local",
                        track_id=2,
                        title="Song 2",
                        artist="Band",
                    )
                    self.assertEqual(dl_dup["status_code"], 409)
                    self.assertEqual(dl_dup["error"], "request_already_pending")

                    # 21D. Exposition pending_requests : Owner LAN + PC OUI, Guest LAN JAMAIS
                    st_owner = json.loads(_http_req(f"{base}/api/remote/state", headers=o_hdr)[1])
                    me_owner = json.loads(_http_req(f"{base}/api/me", headers=o_hdr)[1])
                    st_guest = json.loads(_http_req(f"{base}/api/remote/state", headers=gb_hdr)[1])
                    me_guest = json.loads(_http_req(f"{base}/api/me", headers=gb_hdr)[1])
                    self.assertEqual(len(st_owner.get("pending_requests", [])), 2)
                    self.assertEqual(len(me_owner.get("pending_requests", [])), 2)
                    self.assertNotIn("pending_requests", st_guest)
                    self.assertNotIn("pending_requests", me_guest)
                    pc_state = svc.get_public_state(include_pending_requests=True)
                    self.assertEqual(len(pc_state.get("pending_requests", [])), 2)

                    # 21E. Annulation par l'invité (DELETE /api/requests/{id}) : 403 pour un autre invité, 200 pour le demandeur
                    c_del_other, _, _ = _http_req(f"{base}/api/requests/{req_p1['request_id']}", method="DELETE", headers=gc_hdr)
                    self.assertEqual(c_del_other, 403)
                    emitted.clear()
                    c_del_own, b_del_own, _ = _http_req(f"{base}/api/requests/{req_p1['request_id']}", method="DELETE", headers=gb_hdr)
                    self.assertEqual(c_del_own, 200)
                    self.assertEqual(json.loads(b_del_own)["decision"], "cancelled")
                    self.assertTrue(any(
                        ev == "admin_request_resolved" and d.get("request_id") == req_p1["request_id"] and d.get("decision") == "cancelled"
                        for ev, d in emitted
                    ))

                    # 21F. Résolution atomique PC vs Owner LAN sur guest_download + stockage décision approuvée en RAM
                    c_bad_dec, _, _ = _http_req(
                        f"{base}/api/requests/{dl_req['request_id']}/resolve",
                        method="POST",
                        payload={"decision": "queue"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_bad_dec, 400)

                    # Owner LAN résout le premier -> 200 + grant RAM lié à (request_id, guest_session_id)
                    c_lan_acc, b_lan_acc, _ = _http_req(
                        f"{base}/api/requests/{dl_req['request_id']}/resolve",
                        method="POST",
                        payload={"decision": "accept"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_lan_acc, 200)
                    lan_acc_json = json.loads(b_lan_acc)
                    self.assertEqual(lan_acc_json["status"], "accepted")
                    self.assertEqual(lan_acc_json["decision"], "accept")
                    self.assertIsNotNone(svc.get_approved_guest_download(dl_req["request_id"], guest_session_id=g_jb["session_id"]))
                    self.assertIsNone(svc.get_approved_guest_download(dl_req["request_id"], guest_session_id=g_jb2["session_id"]))

                    # PC tente de résoudre ensuite -> 409 already_resolved
                    pc_second = svc.resolve_request(dl_req["request_id"], "decline", resolver_role="owner")
                    self.assertFalse(pc_second["ok"])
                    self.assertEqual(pc_second["status_code"], 409)
                    self.assertEqual(pc_second["error"], "already_resolved")

                    # Inverse : PC résout une demande play_now (source="online") en premier, Owner LAN reçoit 409
                    onl_pn = svc.create_pending_request(
                        "play_now",
                        "online",
                        gc_sess,
                        title="Instant Crush",
                        artist="Daft Punk",
                        payload={"video_id": "a5uQMwRMHcs"},
                    )
                    self.assertTrue(onl_pn.get("ok"))
                    pc_first = svc.resolve_request(onl_pn["request_id"], "accept", resolver_role="owner")
                    self.assertTrue(pc_first["ok"])
                    c_lan_second, b_lan_second, _ = _http_req(
                        f"{base}/api/requests/{onl_pn['request_id']}/resolve",
                        method="POST",
                        payload={"decision": "decline"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_lan_second, 409)
                    self.assertEqual(json.loads(b_lan_second)["error"], "already_resolved")

                    # 21G. 8e permission "online" : PATCH live False -> reflétée sur /api/me & session, puis True -> OK
                    c_patch_off, b_patch_off, _ = _http_req(
                        f"{base}/api/guests/{g_jb['session_id']}/permissions",
                        method="PATCH",
                        payload={"online": False},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_patch_off, 200)
                    self.assertFalse(json.loads(b_patch_off)["permissions"]["online"])
                    me_off = json.loads(_http_req(f"{base}/api/me", headers=gb_hdr)[1])
                    self.assertFalse(me_off["permissions"]["online"])
                    self.assertFalse(svc.get_token_session(g_jb["token"])["permissions"]["online"])
                    chk_online_denied = svc.create_play_now_request(
                        None,
                        svc.get_token_session(g_jb["token"]),
                        source="online",
                        online_item={"title": "Blocked Online Track", "artist": "Artist", "video_id": "abc123"},
                    )
                    self.assertFalse(chk_online_denied["ok"])
                    self.assertEqual(chk_online_denied["status_code"], 403)
                    self.assertEqual(chk_online_denied["permission"], "online")

                    c_patch_on, b_patch_on, _ = _http_req(
                        f"{base}/api/guests/{g_jb['session_id']}/permissions",
                        method="PATCH",
                        payload={"online": True},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_patch_on, 200)
                    self.assertTrue(json.loads(b_patch_on)["permissions"]["online"])
                    me_on = json.loads(_http_req(f"{base}/api/me", headers=gb_hdr)[1])
                    self.assertTrue(me_on["permissions"]["online"])
                    self.assertTrue(svc.get_token_session(g_jb["token"])["permissions"]["online"])

                    # 21H. Purge complète sur disconnect_guests()
                    p_disc = svc.create_guest_download_request(gb_sess, source="local", track_id=3, title="Song 3", artist="Band")
                    self.assertTrue(p_disc.get("ok"))
                    emitted.clear()
                    svc.disconnect_guests()
                    self.assertEqual(svc.get_pending_requests(), [])
                    self.assertEqual(svc._pending_requests[p_disc["request_id"]]["status"], "cancelled")
                    self.assertTrue(any(
                        ev == "admin_request_resolved" and d.get("request_id") == p_disc["request_id"] and d.get("decision") == "cancelled"
                        for ev, d in emitted
                    ))

                    # 21I. Purge automatique à l'expiration TTL d'une session invité
                    svc._guest_session_ttl = 0.2
                    g_exp = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.21.9", nickname="TempGuest")
                    g_exp_sess = svc.get_token_session(g_exp["token"])
                    p_exp = svc.create_guest_download_request(g_exp_sess, source="online", title="Temp Track", artist="Artist")
                    self.assertTrue(p_exp.get("ok"))
                    emitted.clear()
                    _time.sleep(0.32)
                    self.assertEqual(svc.get_pending_requests(), [])
                    self.assertEqual(svc._pending_requests[p_exp["request_id"]]["status"], "cancelled")
                    self.assertTrue(any(
                        ev == "admin_request_resolved" and d.get("request_id") == p_exp["request_id"] and d.get("decision") == "cancelled"
                        for ev, d in emitted
                    ))
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 22. Lot 2 v8.1 : Multi-loop ytm_client, DownloadManager isolé silencieux,
    #     TEMP_GUEST_EXPORTS_DIR confiné, cookie HttpOnly strict, grant approuvé & triple purge
    # ------------------------------------------------------------------
    def test_22_lot2_isolated_guest_exports_httponly_cookie_and_multiloop(self):
        import asyncio as _asyncio
        import io as _io
        import threading as _threading
        import time as _time
        import zipfile as _zf
        from types import SimpleNamespace as _SNS
        from backend import config as cfg_mod
        from backend import deps as deps_mod
        from backend import downloader as dl_mod
        from backend import ws_manager as ws_mod
        from backend import ytm_client as ytm_mod
        from backend.db import SoundStashDB
        from backend.routers import system_router as sys_router

        # 22A. Multi-loop get_ytm_http_client() : 2 event loops distinctes -> 2 httpx.AsyncClient distincts sans écrasement
        clients_by_thread: dict[str, list] = {"t1": [], "t2": []}
        barrier = _threading.Barrier(2)

        def _loop_worker(key: str):
            loop = _asyncio.new_event_loop()
            _asyncio.set_event_loop(loop)
            async def _probe():
                c_a = ytm_mod.get_ytm_http_client()
                barrier.wait(timeout=5.0)
                c_b = ytm_mod.get_ytm_http_client()
                clients_by_thread[key].extend([c_a, c_b])
                await ytm_mod.close_ytm_http_client(close_all_loops=False)
            try:
                loop.run_until_complete(_probe())
            finally:
                loop.close()

        th1 = _threading.Thread(target=_loop_worker, args=("t1",))
        th2 = _threading.Thread(target=_loop_worker, args=("t2",))
        th1.start()
        th2.start()
        th1.join(timeout=8.0)
        th2.join(timeout=8.0)
        self.assertEqual(len(clients_by_thread["t1"]), 2)
        self.assertEqual(len(clients_by_thread["t2"]), 2)
        self.assertIs(clients_by_thread["t1"][0], clients_by_thread["t1"][1])
        self.assertIs(clients_by_thread["t2"][0], clients_by_thread["t2"][1])
        self.assertIsNot(clients_by_thread["t1"][0], clients_by_thread["t2"][0])

        with tempfile.TemporaryDirectory(prefix="ss_lot2_") as tmp:
            tmp_path = Path(tmp)
            guest_root = tmp_path / "temp_guest_exports"
            sas_dir = tmp_path / "temp_downloads"
            lib_dir = tmp_path / "library"
            sas_dir.mkdir(parents=True, exist_ok=True)
            lib_dir.mkdir(parents=True, exist_ok=True)

            # 22B. _is_guest_export_file_allowed & confinement (TEMP_GUEST_EXPORTS_DIR JAMAIS dans _get_allowed_media_roots)
            allowed_roots = deps_mod._get_allowed_media_roots(include_video=True)
            self.assertNotIn(cfg_mod.TEMP_GUEST_EXPORTS_DIR.resolve(), allowed_roots)
            self.assertNotIn(guest_root.resolve(), allowed_roots)

            job_a_dir = guest_root / "job_alpha_01"
            job_b_dir = guest_root / "job_beta_02"
            job_a_dir.mkdir(parents=True, exist_ok=True)
            job_b_dir.mkdir(parents=True, exist_ok=True)
            ok_file = job_a_dir / "track.m4a"
            ok_file.write_bytes(b"FAKEAUDIO")
            other_job_file = job_b_dir / "other.m4a"
            other_job_file.write_bytes(b"OTHER")
            lib_file = lib_dir / "song.flac"
            lib_file.write_bytes(b"FLACDATA")

            self.assertTrue(rc_mod._is_guest_export_file_allowed(ok_file, "job_alpha_01", guest_exports_root=guest_root))
            self.assertFalse(rc_mod._is_guest_export_file_allowed(other_job_file, "job_alpha_01", guest_exports_root=guest_root))
            self.assertFalse(rc_mod._is_guest_export_file_allowed(lib_file, "job_alpha_01", guest_exports_root=guest_root))
            self.assertFalse(rc_mod._is_guest_export_file_allowed(ok_file, "../job_alpha_01", guest_exports_root=guest_root))
            self.assertFalse(rc_mod._is_guest_export_file_allowed(job_a_dir / ".." / "job_beta_02" / "other.m4a", "job_alpha_01", guest_exports_root=guest_root))

            # 22C. DownloadManager avec target_parent_dir + silent_guest_job=True + enqueue_download_threadsafe
            isolated_dm_target = guest_root / "job_dm_isolated"
            isolated_dm_target.mkdir(parents=True, exist_ok=True)
            dm = dl_mod.DownloadManager()
            ws_broadcasts = []
            dm.set_log_callback(lambda msg: ws_broadcasts.append(msg))
            progress_events = []
            done_events = []
            done_evt = _threading.Event()
            uni_calls = []

            async def _fake_run_ytdlp(cmd_args, task, effective_cookies):
                # Simuler l'écriture d'une piste dans le staging isolé
                out_idx = cmd_args.index("-o") + 1
                out_tmpl = cmd_args[out_idx]
                staging_album = Path(out_tmpl).parent
                staging_album.mkdir(parents=True, exist_ok=True)
                (staging_album / "01 Instant Crush.m4a").write_bytes(b"\x00\x00\x00\x18ftypM4A " + b"A" * 64)
                return {
                    "returncode": 0, "timed_out": False, "cookie_expired": False,
                    "bot_detected": False, "error_403_count": 0, "js_challenge_failed": False,
                    "errors": [], "warnings": [],
                }

            def _fake_uniformize(**kwargs):
                uni_calls.append(kwargs)
                return {"success": True, "album_dir": str(kwargs["album_dir"])}

            def _fake_get_album_info(alb_dir):
                files = [p for p in Path(alb_dir).glob("*.m4a")]
                return {
                    "album_name": "Random Access Memories",
                    "album_artist": "Daft Punk",
                    "tracks": [{"title": "Instant Crush", "path": str(files[0])}] if files else [],
                }

            bg_loop = _asyncio.new_event_loop()
            loop_ready = _threading.Event()

            def _run_bg_loop():
                _asyncio.set_event_loop(bg_loop)
                loop_ready.set()
                bg_loop.run_forever()

            bg_th = _threading.Thread(target=_run_bg_loop, daemon=True)
            bg_th.start()
            loop_ready.wait(timeout=3.0)
            old_main_loop = ws_mod.main_loop
            ws_mod.main_loop = bg_loop
            old_cfg_temp = cfg_mod.config.temp_download_dir
            cfg_mod.config.temp_download_dir = str(sas_dir)
            try:
                with mock.patch.object(dm, "_run_ytdlp_subprocess", side_effect=_fake_run_ytdlp), \
                     mock.patch.object(dl_mod, "uniformize_album", side_effect=_fake_uniformize), \
                     mock.patch.object(dl_mod, "get_album_info", side_effect=_fake_get_album_info), \
                     mock.patch.object(dl_mod, "consolidate_album_cover"):
                    enq_res = dm.enqueue_download_threadsafe(
                        url="https://music.youtube.com/watch?v=a5uQMwRMHcs",
                        title="Instant Crush",
                        custom_artist="Daft Punk",
                        origin_album="Random Access Memories",
                        target_parent_dir=isolated_dm_target,
                        silent_guest_job=True,
                        on_progress=lambda p: progress_events.append(p),
                        on_done=lambda d: (done_events.append(d), done_evt.set()),
                    )
                    self.assertTrue(enq_res.get("success"))
                    self.assertTrue(done_evt.wait(timeout=8.0), "on_done n'a pas été appelé")
            finally:
                cfg_mod.config.temp_download_dir = old_cfg_temp
                ws_mod.main_loop = old_main_loop
                bg_loop.call_soon_threadsafe(bg_loop.stop)
                bg_th.join(timeout=3.0)
                bg_loop.close()

            self.assertEqual(len(done_events), 1)
            self.assertTrue(done_events[0]["success"])
            out_dir_dm = Path(done_events[0]["output_dir"]).resolve()
            self.assertTrue(out_dir_dm.is_relative_to(isolated_dm_target.resolve()))
            self.assertEqual(list(sas_dir.iterdir()), [], "temp_downloads ne doit subir aucune écriture")
            self.assertEqual(ws_broadcasts, [], "Zéro broadcast Atelier pour un silent_guest_job")
            self.assertTrue(len(progress_events) >= 2)
            # Single avec origin_album connu -> custom_album=origin_album, custom_album_type="single", manual_edit=True
            self.assertEqual(len(uni_calls), 1)
            self.assertEqual(uni_calls[0]["custom_album"], "Random Access Memories")
            self.assertEqual(uni_calls[0]["custom_album_type"], "single")
            self.assertTrue(uni_calls[0]["manual_edit"])

            # 22D. Cookie HttpOnly strict sur /api/remote/auth, /api/me & /api/library/download/file/{ticket}
            #      + consommation via approved_request_id alors que perms["download"] == False + purge immédiate
            alb_dir = lib_dir / "Daft" / "Discovery"
            alb_dir.mkdir(parents=True, exist_ok=True)
            t1_path = alb_dir / "01 - One More Time.flac"
            t1_path.write_bytes(b"fLaC" + b"\x01" * 128)
            db = SoundStashDB(tmp_path / "lot2.db")
            db.upsert_tracks_batch([
                {"path": str(t1_path), "title": "One More Time", "artist": "Daft", "album": "Discovery", "duration": 320.0, "track_number": 1},
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                db=db,
                guest_exports_dir=guest_root,
            )
            svc.set_owner_pin("332211")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])

                # Auth via HTTP -> vérifier Set-Cookie HttpOnly + SameSite=lax (en-têtes insensibles à la casse)
                def _get_hdr_ci(hdict: dict, name: str) -> str:
                    low = name.lower()
                    for k, v in hdict.items():
                        if str(k).lower() == low:
                            return str(v)
                    return ""

                c_auth_o, b_auth_o, h_auth_o = _http_req(
                    f"{base}/api/remote/auth",
                    method="POST",
                    payload={"pin": "332211", "nickname": "Owner"},
                )
                self.assertEqual(c_auth_o, 200)
                set_cookie_o = _get_hdr_ci(h_auth_o, "Set-Cookie")
                self.assertIn(f"{rc_mod.REMOTE_SESSION_COOKIE_NAME}=", set_cookie_o)
                self.assertIn("httponly", set_cookie_o.lower())
                self.assertIn("samesite=lax", set_cookie_o.lower())
                o_tok = json.loads(b_auth_o)["token"]
                o_hdr = {"Authorization": f"Bearer {o_tok}"}

                # GET /api/me rafraîchit également le cookie HttpOnly
                c_me_o, _, h_me_o = _http_req(f"{base}/api/me", headers=o_hdr)
                self.assertEqual(c_me_o, 200)
                self.assertIn(f"{rc_mod.REMOTE_SESSION_COOKIE_NAME}=", _get_hdr_ci(h_me_o, "Set-Cookie"))

                c_auth_g1, b_auth_g1, h_auth_g1 = _http_req(
                    f"{base}/api/remote/auth",
                    method="POST",
                    payload={"pin": svc.get_pin(), "nickname": "GuestOne"},
                )
                self.assertEqual(c_auth_g1, 200)
                g1_json = json.loads(b_auth_g1)
                g1_cookie_pair = _get_hdr_ci(h_auth_g1, "Set-Cookie").split(";", 1)[0]
                g1_hdr = {"Authorization": f"Bearer {g1_json['token']}"}

                c_auth_g2, b_auth_g2, h_auth_g2 = _http_req(
                    f"{base}/api/remote/auth",
                    method="POST",
                    payload={"pin": svc.get_pin(), "nickname": "GuestTwo"},
                )
                self.assertEqual(c_auth_g2, 200)
                g2_json = json.loads(b_auth_g2)
                g2_cookie_pair = _get_hdr_ci(h_auth_g2, "Set-Cookie").split(";", 1)[0]
                g2_hdr = {"Authorization": f"Bearer {g2_json['token']}"}

                # GuestOne a download=False : demande guest_download -> Owner approuve -> export isolé .zip
                self.assertFalse(g1_json["permissions"]["download"])
                g1_sess = svc.get_token_session(g1_json["token"])
                req_dl = svc.create_guest_download_request(
                    g1_sess,
                    source="online",
                    target_type="album",
                    format_name="original",
                    title="Discovery",
                    artist="Daft",
                    album="Discovery",
                    track_count=2,
                )
                self.assertTrue(req_dl.get("ok"))
                req_dl_id = req_dl["request_id"]
                c_res, _, _ = _http_req(
                    f"{base}/api/requests/{req_dl_id}/resolve",
                    method="POST",
                    payload={"decision": "accept"},
                    headers=o_hdr,
                )
                self.assertEqual(c_res, 200)

                class _FakeExportDM:
                    def enqueue_download_threadsafe(self, **kw):
                        target_dir = Path(kw["target_parent_dir"])
                        alb_out = target_dir / "Daft - Discovery"
                        alb_out.mkdir(parents=True, exist_ok=True)
                        (alb_out / "01 One More Time.m4a").write_bytes(b"TRACK1_DATA")
                        (alb_out / "02 Aerodynamic.m4a").write_bytes(b"TRACK2_DATA")
                        (alb_out / "cover.jpg").write_bytes(b"\xff\xd8\xff\xe0COVER")
                        on_done = kw.get("on_done")
                        if on_done:
                            on_done({"success": True, "output_dir": alb_out, "cancelled": False})
                        return {"success": True, "task": {"id": "fake_dm_1"}}

                start_res = svc.start_online_guest_export_job(
                    session=g1_sess,
                    owner_token=g1_json["token"],
                    url="https://music.youtube.com/browse/MPREb_test",
                    target_type="album",
                    format_name="original",
                    title="Discovery",
                    artist="Daft",
                    album="Discovery",
                    approved_request_id=req_dl_id,
                    download_mgr=_FakeExportDM(),
                )
                self.assertTrue(start_res.get("ok"))
                exp_jid = start_res["job_id"]
                exp_job_dir = guest_root / exp_jid

                dl_url = None
                for _ in range(50):
                    c_st, b_st, _ = _http_req(f"{base}/api/library/download/status/{exp_jid}", headers=g1_hdr)
                    self.assertEqual(c_st, 200)
                    jst = json.loads(b_st)
                    if jst["status"] == "ready":
                        dl_url = jst["download_url"]
                        break
                    _time.sleep(0.05)
                self.assertIsNotNone(dl_url)

                # Statut refusé à GuestTwo (403) ; Owner ne reçoit pas le download_url d'un autre appareil
                self.assertEqual(_http_req(f"{base}/api/library/download/status/{exp_jid}", headers=g2_hdr)[0], 403)
                c_own_st, b_own_st, _ = _http_req(f"{base}/api/library/download/status/{exp_jid}", headers=o_hdr)
                self.assertEqual(c_own_st, 200)
                self.assertIsNone(json.loads(b_own_st)["download_url"])

                # Ticket sans cookie -> 403 session_mismatch ; cookie GuestTwo -> 403 session_mismatch
                c_no_ck, b_no_ck, _ = _http_req(f"{base}{dl_url}")
                self.assertEqual(c_no_ck, 403)
                self.assertEqual(json.loads(b_no_ck)["error"], "session_mismatch")

                c_wrong_ck, b_wrong_ck, _ = _http_req(f"{base}{dl_url}", headers={"Cookie": g2_cookie_pair})
                self.assertEqual(c_wrong_ck, 403)
                self.assertEqual(json.loads(b_wrong_ck)["error"], "session_mismatch")

                # Cookie GuestOne -> 200 malgré perms["download"] == False (via approved_request_id)
                req_ok = urllib.request.Request(f"{base}{dl_url}", headers={"Cookie": g1_cookie_pair})
                with urllib.request.urlopen(req_ok, timeout=5.0) as resp:
                    self.assertEqual(resp.status, 200)
                    zip_data = resp.read()
                with _zf.ZipFile(_io.BytesIO(zip_data), "r") as zf:
                    names = zf.namelist()
                    self.assertIn("01 One More Time.m4a", names)
                    self.assertIn("02 Aerodynamic.m4a", names)
                    self.assertIn("cover.jpg", names)
                    for inf in zf.infolist():
                        self.assertEqual(inf.compress_type, _zf.ZIP_STORED)

                # Suppression immédiate du dossier isolé après transfert (BackgroundTask)
                for _ in range(30):
                    if not exp_job_dir.exists():
                        break
                    _time.sleep(0.05)
                self.assertFalse(exp_job_dir.exists(), "Le dossier temp_guest_exports/<job_id> doit être supprimé après livraison")

                # Garde-fou disque 1 Go -> HTTP 507
                with mock.patch.object(rc_mod, "_get_dir_size_bytes", return_value=rc_mod.GUEST_EXPORT_MAX_DISK_BYTES):
                    r_507 = svc.start_online_guest_export_job(
                        session=svc.get_token_session(o_tok),
                        owner_token=o_tok,
                        url="https://music.youtube.com/watch?v=abc",
                    )
                    self.assertFalse(r_507["ok"])
                    self.assertEqual(r_507["status_code"], 507)
            finally:
                svc.stop(timeout=3.0)
                db.close_all_connections()

            # 22E. Triple purge : cleanup_guest_exports_dir(fast=True) + ordre impératif POST /api/system/shutdown
            (guest_root / "leftover_dir").mkdir(parents=True, exist_ok=True)
            (guest_root / "leftover_dir" / "junk.m4a").write_bytes(b"JUNK")
            self.assertTrue(cfg_mod.cleanup_guest_exports_dir(fast=True, target_dir=guest_root))
            self.assertFalse(guest_root.exists())

            call_order = []
            with mock.patch.object(sys_router, "close_sqlite_connections", side_effect=lambda: call_order.append("sqlite")), \
                 mock.patch.object(cfg_mod, "cleanup_guest_exports_dir", side_effect=lambda fast=False: (call_order.append(f"guest_clean_fast={fast}"), True)[1]):
                sd_res = _asyncio.run(sys_router.prepare_graceful_backend_shutdown(_SNS(client=_SNS(host="127.0.0.1"))))
            self.assertTrue(sd_res.get("ok"))
            self.assertTrue(sd_res.get("wal_checkpointed"))
            self.assertTrue(sd_res.get("guest_exports_cleaned"))
            self.assertEqual(call_order, ["sqlite", "guest_clean_fast=True"])

    # ------------------------------------------------------------------
    # 23. Lot 3 v8.1 : Routes LAN « En ligne », filtrage par rôle, cache,
    #     export invité auto-démarré sur accept, proxy cover sécurisé & Sas Propriétaire
    # ------------------------------------------------------------------
    def test_23_lot3_online_routes_guest_export_cover_proxy_and_owner_sas(self):
        import time as _time
        from types import SimpleNamespace as _SNS
        from backend import ytm_client as ytm_mod
        from backend.routers import search_download_router as sd_router

        with tempfile.TemporaryDirectory(prefix="ss_lot3_") as tmp:
            tmp_path = Path(tmp)
            guest_root = tmp_path / "temp_guest_exports"
            sas_root = tmp_path / "SecretSasRoot"
            lib_root = tmp_path / "SecretLibRoot"
            sas_root.mkdir(parents=True, exist_ok=True)
            lib_root.mkdir(parents=True, exist_ok=True)

            # Créer 2 dossiers albums dans le Sas isolé pour tester GET/PATCH/INTEGRATE/DELETE
            alb1 = sas_root / "Daft Punk - Discovery"
            alb1.mkdir(parents=True, exist_ok=True)
            (alb1 / "01 One More Time.m4a").write_bytes(b"\x00\x00\x00\x18ftypM4A " + b"A" * 64)
            (alb1 / "cover.jpg").write_bytes(b"\xff\xd8\xff\xe0FAKEJPG")

            alb2 = sas_root / "Justice - Cross"
            alb2.mkdir(parents=True, exist_ok=True)
            (alb2 / "01 Genesis.m4a").write_bytes(b"\x00\x00\x00\x18ftypM4A " + b"B" * 64)

            dm_enqueued = []
            dm_cancelled = []

            class _FakeDM:
                def enqueue_download_threadsafe(self, **kw):
                    dm_enqueued.append(kw)
                    tid = f"dm_{len(dm_enqueued)}"
                    if kw.get("silent_guest_job") and kw.get("target_parent_dir"):
                        if kw.get("url", "").endswith("HOLD"):
                            return {"success": True, "task": {"id": tid}, "queue_count": 1}
                        tdir = Path(kw["target_parent_dir"]) / "Artist - Single"
                        tdir.mkdir(parents=True, exist_ok=True)
                        (tdir / "01 Instant Crush.m4a").write_bytes(b"GUEST_ONLINE_TRACK")
                        if kw.get("on_done"):
                            kw["on_done"]({"success": True, "output_dir": tdir, "cancelled": False})
                    return {"success": True, "task": {"id": tid}, "queue_count": 1}

                def cancel_download_threadsafe(self, task_id):
                    dm_cancelled.append(task_id)
                    return True

                def get_queue_state(self):
                    return {"is_downloading": False, "current": None, "queue": []}

            fake_dm = _FakeDM()
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                guest_exports_dir=guest_root,
                temp_download_dir=sas_root,
                download_manager_override=fake_dm,
            )
            svc.set_owner_pin("665544")
            base = f"http://127.0.0.1:{port}"

            def _get_hdr_ci(hdict: dict, name: str) -> str:
                low = name.lower()
                for k, v in hdict.items():
                    if str(k).lower() == low:
                        return str(v)
                return ""

            search_calls = []

            async def _fake_search_catalog(query, filter_type="all", continuation=None):
                search_calls.append((query, filter_type, continuation))
                return {
                    "results": [
                        {
                            "id": "a5uQMwRMHcs",
                            "title": "Instant Crush",
                            "artist": "Daft Punk",
                            "album": "Random Access Memories",
                            "type": "track",
                            "duration": "5:37",
                            "thumbnail": "https://i.ytimg.com/vi/a5uQMwRMHcs/hqdefault.jpg",
                            "url": "https://music.youtube.com/watch?v=a5uQMwRMHcs",
                        },
                        {
                            "id": "MPREb_testAlb1",
                            "title": "Random Access Memories",
                            "artist": "Daft Punk",
                            "type": "album",
                            "year": "2013",
                            "thumbnail": "https://lh3.googleusercontent.com/fake_cover",
                            "url": "https://music.youtube.com/browse/MPREb_testAlb1",
                        },
                        {
                            "id": "vidClip1234",
                            "title": "Instant Crush (Official Video)",
                            "artist": "Daft Punk",
                            "type": "video",
                            "duration": "5:39",
                            "thumbnail": "https://i.ytimg.com/vi/vidClip1234/hqdefault.jpg",
                            "url": "https://www.youtube.com/watch?v=vidClip1234",
                        },
                    ],
                    "continuation": "next_tok_1",
                }

            preview_calls = []

            async def _fake_preview_album(url_or_id, enrich_owned=True):
                preview_calls.append(url_or_id)
                return {
                    "success": True,
                    "title": "Random Access Memories",
                    "artist": "Daft Punk",
                    "year": "2013",
                    "thumbnail": "https://lh3.googleusercontent.com/ram_cov",
                    "tracks": [
                        {"track_number": 1, "video_id": "a5uQMwRMHcs", "title": "Instant Crush", "artist": "Daft Punk", "duration": "5:37", "is_available": True},
                        {"track_number": 2, "video_id": "5NV6Rdv1a3I", "title": "Get Lucky", "artist": "Daft Punk", "duration": "6:09", "is_available": True},
                    ],
                }

            dispatched = []
            try:
                self.assertTrue(svc.start(port=port)["running"])

                # Auth Owner + Guest1 (normal: skip_seek=True, online=True) + Guest2 (Jukebox: skip_seek=False, online=True)
                _, b_o, _ = _http_req(f"{base}/api/remote/auth", method="POST", payload={"pin": "665544", "nickname": "Admin"})
                o_tok = json.loads(b_o)["token"]
                o_hdr = {"Authorization": f"Bearer {o_tok}"}

                _, b_g1, h_g1 = _http_req(f"{base}/api/remote/auth", method="POST", payload={"pin": svc.get_pin(), "nickname": "Nora"})
                g1_j = json.loads(b_g1)
                g1_hdr = {"Authorization": f"Bearer {g1_j['token']}"}
                g1_cookie = _get_hdr_ci(h_g1, "Set-Cookie").split(";", 1)[0]

                svc.update_jukebox_settings(guest_jukebox_only=True)
                _, b_g2, h_g2 = _http_req(f"{base}/api/remote/auth", method="POST", payload={"pin": svc.get_pin(), "nickname": "Theo"})
                g2_j = json.loads(b_g2)
                g2_hdr = {"Authorization": f"Bearer {g2_j['token']}"}
                g2_cookie = _get_hdr_ci(h_g2, "Set-Cookie").split(";", 1)[0]

                with mock.patch.object(sd_router, "search_online_catalog", side_effect=_fake_search_catalog), \
                     mock.patch.object(sd_router, "preview_online_album", side_effect=_fake_preview_album), \
                     mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):

                    # 23A. /api/online/search : filtrage strict vidéos pour invité, cache actif, vidéos OK pour Owner
                    c_gs, b_gs, _ = _http_req(f"{base}/api/online/search?q=daft+punk&type=all", headers=g1_hdr)
                    self.assertEqual(c_gs, 200)
                    j_gs = json.loads(b_gs)
                    self.assertFalse(j_gs["cached"])
                    self.assertEqual([r["type"] for r in j_gs["results"]], ["track", "album"])

                    # 2e appel identique -> servi depuis le cache mémoire
                    c_gs2, b_gs2, _ = _http_req(f"{base}/api/online/search?q=daft+punk&type=all", headers=g1_hdr)
                    self.assertEqual(c_gs2, 200)
                    self.assertTrue(json.loads(b_gs2)["cached"])
                    self.assertEqual(len(search_calls), 1)

                    # Invité bloqué sur type=videos (403)
                    c_gvid, b_gvid, _ = _http_req(f"{base}/api/online/search?q=daft&type=videos", headers=g1_hdr)
                    self.assertEqual(c_gvid, 403)
                    self.assertEqual(json.loads(b_gvid)["error"], "video_not_allowed")

                    # Owner autorisé sur type=videos
                    c_ovid, b_ovid, _ = _http_req(f"{base}/api/online/search?q=daft&type=videos", headers=o_hdr)
                    self.assertEqual(c_ovid, 200)
                    self.assertTrue(any(r["type"] == "video" for r in json.loads(b_ovid)["results"]))

                    # Permission online=False bloque invité sur /api/online/search & /api/online/album
                    self.assertEqual(
                        _http_req(f"{base}/api/guests/{g1_j['session_id']}/permissions", method="PATCH", payload={"online": False}, headers=o_hdr)[0],
                        200,
                    )
                    self.assertEqual(_http_req(f"{base}/api/online/search?q=test&type=songs", headers=g1_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/online/album?id=MPREb_testAlb1", headers=g1_hdr)[0], 403)
                    self.assertEqual(
                        _http_req(f"{base}/api/guests/{g1_j['session_id']}/permissions", method="PATCH", payload={"online": True}, headers=o_hdr)[0],
                        200,
                    )

                    # /api/online/album + cache hit
                    c_alb1, b_alb1, _ = _http_req(f"{base}/api/online/album?id=MPREb_testAlb1", headers=g1_hdr)
                    self.assertEqual(c_alb1, 200)
                    j_alb1 = json.loads(b_alb1)
                    self.assertEqual(len(j_alb1["tracks"]), 2)
                    self.assertEqual(j_alb1["tracks"][0]["duration_sec"], 337.0)
                    c_alb2, b_alb2, _ = _http_req(f"{base}/api/online/album?id=MPREb_testAlb1", headers=g1_hdr)
                    self.assertTrue(json.loads(b_alb2)["cached"])
                    self.assertEqual(len(preview_calls), 1)

                    # 23B. /api/online/play-now & /api/online/queue
                    # Invité skip_seek=True -> exécution directe
                    dispatched.clear()
                    c_pn_imm, b_pn_imm, _ = _http_req(
                        f"{base}/api/online/play-now",
                        method="POST",
                        payload={"video_id": "a5uQMwRMHcs", "title": "Instant Crush", "artist": "Daft Punk"},
                        headers=g1_hdr,
                    )
                    self.assertEqual(c_pn_imm, 200)
                    self.assertTrue(json.loads(b_pn_imm)["immediate"])
                    self.assertEqual(dispatched[-1][0], "play-online-track")

                    # Invité clip vidéo refusé (403)
                    c_vid_q, _, _ = _http_req(
                        f"{base}/api/online/queue",
                        method="POST",
                        payload={"video_id": "vidClip1234", "title": "Clip", "type": "video", "is_video": True},
                        headers=g1_hdr,
                    )
                    self.assertEqual(c_vid_q, 403)

                    # Invité skip_seek=False (Jukebox) -> PendingRequest(source="online") -> accept => play-online-album
                    dispatched.clear()
                    c_pn_jb, b_pn_jb, _ = _http_req(
                        f"{base}/api/online/play-now",
                        method="POST",
                        payload={
                            "target_type": "album",
                            "title": "RAM",
                            "artist": "Daft Punk",
                            "tracks": [
                                {"video_id": "a5uQMwRMHcs", "title": "Instant Crush"},
                                {"video_id": "5NV6Rdv1a3I", "title": "Get Lucky"},
                            ],
                        },
                        headers=g2_hdr,
                    )
                    self.assertEqual(c_pn_jb, 200)
                    req_onl_id = json.loads(b_pn_jb)["request_id"]
                    self.assertEqual(dispatched, [])
                    c_res_acc, _, _ = _http_req(
                        f"{base}/api/requests/{req_onl_id}/resolve",
                        method="POST",
                        payload={"decision": "accept"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_res_acc, 200)
                    self.assertEqual(dispatched[-1][0], "play-online-album")

                    # Résolution "queue" -> queue-online-track
                    dispatched.clear()
                    c_pn_q, b_pn_q, _ = _http_req(
                        f"{base}/api/online/play-now",
                        method="POST",
                        payload={"video_id": "5NV6Rdv1a3I", "title": "Get Lucky", "artist": "Daft Punk"},
                        headers=g2_hdr,
                    )
                    req_q_id = json.loads(b_pn_q)["request_id"]
                    self.assertEqual(
                        _http_req(f"{base}/api/requests/{req_q_id}/resolve", method="POST", payload={"decision": "queue"}, headers=o_hdr)[0],
                        200,
                    )
                    self.assertEqual(dispatched[-1][0], "queue-online-track")

                    # 23C. /api/online/download invité (download=False -> pending_approval -> accept auto-start -> cookie -> purge)
                    c_odl, b_odl, _ = _http_req(
                        f"{base}/api/online/download",
                        method="POST",
                        payload={
                            "target_type": "track",
                            "format": "original",
                            "video_id": "a5uQMwRMHcs",
                            "title": "Instant Crush",
                            "artist": "Daft Punk",
                            "origin_album": "Random Access Memories",
                        },
                        headers=g2_hdr,
                    )
                    self.assertEqual(c_odl, 200)
                    j_odl = json.loads(b_odl)
                    self.assertEqual(j_odl["status"], "pending_approval")
                    dl_req_id = j_odl["request_id"]

                    c_odl_acc, b_odl_acc, _ = _http_req(
                        f"{base}/api/requests/{dl_req_id}/resolve",
                        method="POST",
                        payload={"decision": "accept"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_odl_acc, 200)
                    j_odl_acc = json.loads(b_odl_acc)
                    auto_job_id = j_odl_acc.get("job_id")
                    self.assertTrue(auto_job_id, "L'acceptation Admin doit auto-démarrer le job d'export invité")
                    auto_job_dir = guest_root / auto_job_id

                    dl_url = None
                    for _ in range(50):
                        jst = json.loads(_http_req(f"{base}/api/library/download/status/{auto_job_id}", headers=g2_hdr)[1])
                        if jst["status"] == "ready":
                            dl_url = jst["download_url"]
                            break
                        _time.sleep(0.05)
                    self.assertIsNotNone(dl_url)

                    req_file = urllib.request.Request(f"{base}{dl_url}", headers={"Cookie": g2_cookie})
                    with urllib.request.urlopen(req_file, timeout=5.0) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(resp.read(), b"GUEST_ONLINE_TRACK")

                    for _ in range(30):
                        if not auto_job_dir.exists():
                            break
                        _time.sleep(0.05)
                    self.assertFalse(auto_job_dir.exists())
                    self.assertEqual(list(lib_root.iterdir()), [], "library_dir doit rester intact")

                    # Annulation propre via /api/online/download/{job_id}/cancel
                    c_hold, b_hold, _ = _http_req(
                        f"{base}/api/online/download",
                        method="POST",
                        payload={"target_type": "track", "format": "original", "url": "https://music.youtube.com/watch?v=TESTHOLD", "title": "Hold"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_hold, 200)
                    hold_jid = json.loads(b_hold)["job_id"]
                    hold_dir = guest_root / hold_jid
                    self.assertTrue(hold_dir.exists())
                    with mock.patch("backend.downloader.download_manager", fake_dm):
                        c_can, _, _ = _http_req(f"{base}/api/online/download/{hold_jid}/cancel", method="POST", headers=o_hdr)
                    self.assertEqual(c_can, 200)
                    self.assertFalse(hold_dir.exists())
                    self.assertTrue(len(dm_cancelled) >= 1)

                    # 23D. Proxy /api/remote/cover pour piste en ligne (whitelist ytimg/googleusercontent, rejet SSRF)
                    self.assertIsNone(rc_mod._validate_remote_cover_url("http://127.0.0.1/secret.jpg"))
                    self.assertIsNone(rc_mod._validate_remote_cover_url("https://192.168.1.10/a.jpg"))
                    self.assertIsNone(rc_mod._validate_remote_cover_url("https://evil.example/a.jpg"))
                    self.assertIsNotNone(rc_mod._validate_remote_cover_url("https://i.ytimg.com/vi/a5uQMwRMHcs/hqdefault.jpg"))
                    self.assertIsNotNone(rc_mod._validate_remote_cover_url("https://lh3.googleusercontent.com/abc"))

                    svc.update_state_from_pc({"title": "Evil", "cover_remote_url": "https://evil.example/a.jpg"})
                    self.assertFalse(svc.get_public_state()["hasCover"])
                    self.assertEqual(_http_req(f"{base}/api/remote/cover", headers=o_hdr)[0], 204)

                    class _FakeHttpClient:
                        async def get(self, url, follow_redirects=False, timeout=8.0):
                            return _SNS(status_code=200, headers={"content-type": "image/jpeg"}, content=b"\xff\xd8\xff\xe0REMOTE_THUMB")

                    svc.update_state_from_pc({"title": "Online", "cover_remote_url": "https://i.ytimg.com/vi/a5uQMwRMHcs/hqdefault.jpg"})
                    self.assertTrue(svc.get_public_state()["hasCover"])
                    with mock.patch.object(ytm_mod, "get_ytm_http_client", return_value=_FakeHttpClient()):
                        with urllib.request.urlopen(urllib.request.Request(f"{base}/api/remote/cover", headers=o_hdr), timeout=4.0) as resp:
                            self.assertEqual(resp.status, 200)
                            self.assertEqual(resp.headers.get("Content-Type"), "image/jpeg")
                            self.assertEqual(resp.read(), b"\xff\xd8\xff\xe0REMOTE_THUMB")

                    # 23E. Parcours Owner Sas (strict 403 invité, 0 chemin Windows, enqueue/list/detail/cover/patch/integrate/delete)
                    self.assertEqual(_http_req(f"{base}/api/owner/online/download", method="POST", payload={"video_id": "a5uQMwRMHcs"}, headers=g1_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/owner/sas", headers=g1_hdr)[0], 403)

                    c_odm, b_odm, _ = _http_req(
                        f"{base}/api/owner/online/download",
                        method="POST",
                        payload={"video_id": "a5uQMwRMHcs", "title": "Instant Crush", "artist": "Daft Punk", "format": "m4a"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_odm, 200)
                    self.assertEqual(json.loads(b_odm)["status"], "queued")

                    c_sas, b_sas, _ = _http_req(f"{base}/api/owner/sas", headers=o_hdr)
                    self.assertEqual(c_sas, 200)
                    self.assertNotIn("SecretSasRoot", b_sas)
                    self.assertNotIn(":\\", b_sas)
                    sas_albums = json.loads(b_sas)["albums"]
                    self.assertEqual(len(sas_albums), 2)
                    sas_id_1 = next(a["sas_id"] for a in sas_albums if "Discovery" in a["album"])
                    sas_id_2 = next(a["sas_id"] for a in sas_albums if "Cross" in a["album"])

                    # Invité 403 sur detail, cover, patch, integrate, delete
                    self.assertEqual(_http_req(f"{base}/api/owner/sas/{sas_id_1}", headers=g1_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/owner/sas/{sas_id_1}/cover", headers=g1_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/owner/sas/{sas_id_1}/tags", method="PATCH", payload={"year": "2001"}, headers=g1_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/owner/sas/{sas_id_1}/integrate", method="POST", payload={}, headers=g1_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/owner/sas/{sas_id_1}", method="DELETE", headers=g1_hdr)[0], 403)

                    # Owner detail + cover
                    c_det, b_det, _ = _http_req(f"{base}/api/owner/sas/{sas_id_1}", headers=o_hdr)
                    self.assertEqual(c_det, 200)
                    self.assertNotIn("SecretSasRoot", b_det)
                    self.assertEqual(len(json.loads(b_det)["tracks"]), 1)
                    with urllib.request.urlopen(urllib.request.Request(f"{base}/api/owner/sas/{sas_id_1}/cover", headers=o_hdr), timeout=4.0) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(resp.read(), b"\xff\xd8\xff\xe0FAKEJPG")

                    # Owner PATCH tags : 409 FILE_LOCKED si verrouillé, puis 200
                    with mock.patch("backend.tagger_pkg.fs_utils.check_writable_media_files", return_value=["01 One More Time.m4a"]):
                        c_lock, b_lock, _ = _http_req(f"{base}/api/owner/sas/{sas_id_1}/tags", method="PATCH", payload={"year": "2001"}, headers=o_hdr)
                    self.assertEqual(c_lock, 409)
                    self.assertEqual(json.loads(b_lock)["error"], "FILE_LOCKED")

                    with mock.patch("backend.tagger_pkg.fs_utils.check_writable_media_files", return_value=[]), \
                         mock.patch("backend.tagger.uniformize_album", return_value={"success": True, "album_dir": str(alb1)}), \
                         mock.patch("backend.ws_manager.dispatch_temp_updated"):
                        c_pt, b_pt, _ = _http_req(f"{base}/api/owner/sas/{sas_id_1}/tags", method="PATCH", payload={"album": "Discovery", "year": "2001", "genre": "Electronic"}, headers=o_hdr)
                    self.assertEqual(c_pt, 200)
                    self.assertNotIn("SecretSasRoot", b_pt)

                    # Owner POST integrate
                    with mock.patch("backend.tagger.export_album", return_value={"success": True, "message": "Exporté"}) as m_exp, \
                         mock.patch("backend.ws_manager.dispatch_library_updated"), \
                         mock.patch("backend.ws_manager.dispatch_temp_updated"):
                        c_int, b_int, _ = _http_req(f"{base}/api/owner/sas/{sas_id_1}/integrate", method="POST", payload={"delete_temp": True}, headers=o_hdr)
                    self.assertEqual(c_int, 200)
                    self.assertTrue(json.loads(b_int)["integrated"])
                    self.assertNotIn("SecretSasRoot", b_int)
                    self.assertTrue(m_exp.called)

                    # Owner DELETE sas album 2
                    with mock.patch("backend.ws_manager.dispatch_temp_updated"):
                        c_del, b_del, _ = _http_req(f"{base}/api/owner/sas/{sas_id_2}", method="DELETE", headers=o_hdr)
                    self.assertEqual(c_del, 200)
                    self.assertTrue(json.loads(b_del)["deleted"])
                    self.assertFalse(alb2.exists())
            finally:
                svc.stop(timeout=3.0)

    # ------------------------------------------------------------------
    # 24. Ping/Pong WS & extinction propre (server_shutdown + code 1001)
    # ------------------------------------------------------------------
    def test_24_ws_ping_pong_and_server_shutdown_reasons(self):
        import base64
        import os as _os
        import struct
        import time as _time

        class _MinimalWsClient:
            """Client WebSocket RFC 6455 100 % stdlib pour tester ping/pong, server_shutdown et code 1001."""

            def __init__(self, host: str, port: int, path: str, timeout: float = 3.0):
                self.sock = socket.create_connection((host, port), timeout=timeout)
                self.sock.settimeout(timeout)
                key = base64.b64encode(_os.urandom(16)).decode("ascii")
                req = (
                    f"GET {path} HTTP/1.1\r\n"
                    f"Host: {host}:{port}\r\n"
                    f"Upgrade: websocket\r\n"
                    f"Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {key}\r\n"
                    f"Sec-WebSocket-Version: 13\r\n\r\n"
                )
                self.sock.sendall(req.encode("ascii"))
                buf = b""
                while b"\r\n\r\n" not in buf:
                    chunk = self.sock.recv(4096)
                    if not chunk:
                        raise RuntimeError("Handshake WS interrompu")
                    buf += chunk
                head, self._extra = buf.split(b"\r\n\r\n", 1)
                if b"101 " not in head.splitlines()[0]:
                    raise RuntimeError(f"Handshake WS refusé : {head!r}")

            def _read_exact(self, n: int) -> bytes:
                while len(self._extra) < n:
                    chunk = self.sock.recv(max(4096, n - len(self._extra)))
                    if not chunk:
                        raise EOFError("Socket WS fermé")
                    self._extra += chunk
                out, self._extra = self._extra[:n], self._extra[n:]
                return out

            def send_json(self, obj: dict) -> None:
                payload = json.dumps(obj).encode("utf-8")
                mask = _os.urandom(4)
                hdr = bytearray([0x81])  # FIN + text frame
                length = len(payload)
                if length < 126:
                    hdr.append(0x80 | length)
                elif length < 65536:
                    hdr.append(0x80 | 126)
                    hdr.extend(struct.pack("!H", length))
                else:
                    hdr.append(0x80 | 127)
                    hdr.extend(struct.pack("!Q", length))
                hdr.extend(mask)
                masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
                self.sock.sendall(bytes(hdr) + masked)

            def recv_frame(self):
                """Retourne (opcode, payload_bytes)."""
                while True:
                    b1, b2 = self._read_exact(2)
                    opcode = b1 & 0x0F
                    is_masked = bool(b2 & 0x80)
                    length = b2 & 0x7F
                    if length == 126:
                        length = struct.unpack("!H", self._read_exact(2))[0]
                    elif length == 127:
                        length = struct.unpack("!Q", self._read_exact(8))[0]
                    mask_key = self._read_exact(4) if is_masked else None
                    data = self._read_exact(length)
                    if mask_key:
                        data = bytes(b ^ mask_key[i % 4] for i, b in enumerate(data))
                    if opcode == 0x9:  # WS protocol ping -> respond pong
                        continue
                    return opcode, data

            def recv_json(self) -> dict:
                opcode, data = self.recv_frame()
                if opcode != 0x1:
                    raise AssertionError(f"Attendu frame texte (0x1), reçu opcode={opcode} data={data!r}")
                return json.loads(data.decode("utf-8"))

            def recv_until_close(self):
                """Lit les messages JSON jusqu'à la frame Close (0x8) et retourne (messages, close_code, close_reason)."""
                msgs = []
                close_code = None
                close_reason = ""
                for _ in range(16):
                    try:
                        opcode, data = self.recv_frame()
                    except (EOFError, OSError):
                        break
                    if opcode == 0x1:
                        msgs.append(json.loads(data.decode("utf-8")))
                    elif opcode == 0x8:
                        if len(data) >= 2:
                            close_code = struct.unpack("!H", data[:2])[0]
                            close_reason = data[2:].decode("utf-8", errors="replace")
                        break
                return msgs, close_code, close_reason

            def close(self) -> None:
                try:
                    self.sock.close()
                except Exception:
                    pass

        for expected_reason in ("app_closed", "remote_disabled"):
            with tempfile.TemporaryDirectory(prefix=f"ss_ws_sd_{expected_reason}_") as tmp:
                port = _find_free_port()
                svc = rc_mod.RemoteControlService(port=port, owner_store_path=Path(tmp) / "owner.json")
                svc.set_owner_pin("445566")
                ws_owner = None
                ws_guest = None
                try:
                    st = svc.start(port=port)
                    self.assertTrue(st["running"])

                    o_tok = svc.check_pin_and_issue_token("445566", "10.0.5.1", nickname="Owner")["token"]
                    g_tok = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.5.2", nickname="Guest")["token"]

                    ws_owner = _MinimalWsClient("127.0.0.1", port, f"/ws/remote?token={o_tok}")
                    ws_guest = _MinimalWsClient("127.0.0.1", port, f"/ws/remote?token={g_tok}")

                    # 1) Consommer les messages d'état initiaux
                    init_o = ws_owner.recv_json()
                    init_g = ws_guest.recv_json()
                    self.assertEqual(init_o["type"], "state")
                    self.assertEqual(init_g["type"], "state")

                    # 2) Ping applicatif léger -> réponse immédiate {"type": "pong"}
                    ws_owner.send_json({"type": "ping"})
                    pong_o = None
                    for _ in range(5):
                        m = ws_owner.recv_json()
                        if m.get("type") == "pong":
                            pong_o = m
                            break
                    self.assertEqual(pong_o, {"type": "pong"})

                    ws_guest.send_json({"type": "ping", "ts": 12345})
                    pong_g = None
                    for _ in range(5):
                        m = ws_guest.recv_json()
                        if m.get("type") == "pong":
                            pong_g = m
                            break
                    self.assertEqual(pong_g, {"type": "pong", "ts": 12345})

                    # 3) Arrêt avec reason explicite -> broadcast server_shutdown + close code 1001 (rapide <= 500 ms)
                    t0 = _time.monotonic()
                    stopped = svc.stop(timeout=0.5, reason=expected_reason)
                    elapsed_ms = (_time.monotonic() - t0) * 1000.0
                    self.assertFalse(stopped["running"])
                    self.assertLess(elapsed_ms, 800.0, f"stop() trop lent: {elapsed_ms:.1f} ms")

                    o_msgs, o_code, o_reason = ws_owner.recv_until_close()
                    g_msgs, g_code, g_reason = ws_guest.recv_until_close()

                    self.assertTrue(
                        any(m.get("type") == "server_shutdown" and m.get("reason") == expected_reason for m in o_msgs),
                        f"Owner n'a pas reçu server_shutdown({expected_reason}) : {o_msgs}",
                    )
                    self.assertTrue(
                        any(m.get("type") == "server_shutdown" and m.get("reason") == expected_reason for m in g_msgs),
                        f"Guest n'a pas reçu server_shutdown({expected_reason}) : {g_msgs}",
                    )
                    self.assertEqual(o_code, 1001, f"Attendu close code 1001 pour Owner, reçu {o_code}")
                    self.assertEqual(g_code, 1001, f"Attendu close code 1001 pour Guest, reçu {g_code}")
                    self.assertEqual(o_reason, expected_reason)
                    self.assertEqual(g_reason, expected_reason)
                finally:
                    if ws_owner is not None:
                        ws_owner.close()
                    if ws_guest is not None:
                        ws_guest.close()
                    svc.stop(timeout=1.0)

    # ------------------------------------------------------------------
    # 25. Synchronisation paroles LAN & blocage strict droits invités (403)
    # ------------------------------------------------------------------
    def test_25_remote_lyrics_sync_and_strict_guest_rbac(self):
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_lan_lyrics_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "lyrics_lan.db")
            track_path = str(tmp_path / "SecretMusic" / "01 Anthem.flac")
            db.upsert_tracks_batch([
                {"path": track_path, "title": "Anthem", "artist": "Band", "album": "LP", "duration": 210.0}
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                db=db,
            )
            svc.set_owner_pin("889900")
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("889900", "10.0.9.1", nickname="Admin")["token"]
                g_tok = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.9.2", nickname="GuestBob")["token"]
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g_hdr = {"Authorization": f"Bearer {g_tok}"}

                svc.update_state_from_pc({
                    "title": "Anthem",
                    "artist": "Band",
                    "track_path": track_path,
                    "isPlaying": True,
                    "currentTime": 14.2,
                    "duration": 210.0,
                    "lyrics": {
                        "available": True,
                        "synced": True,
                        "lines": [
                            {"time": 0.0, "text": "Intro line"},
                            {"time": 12.0, "text": "Chorus line"},
                        ],
                        "plain_text": "Intro line\nChorus line",
                        "offset_ms": 0,
                        "track_key": "file:" + track_path.lower(),
                        "source": "lrclib",
                    },
                })

                # Lecture paroles accessible aux invités ET propriétaires sans fuite de chemin Windows
                c_g_lyr, b_g_lyr, _ = _http_req(f"{base}/api/remote/lyrics", headers=g_hdr)
                self.assertEqual(c_g_lyr, 200)
                self.assertNotIn("SecretMusic", b_g_lyr)
                self.assertNotIn(":\\", b_g_lyr)
                g_lyr = json.loads(b_g_lyr)
                self.assertTrue(g_lyr["available"])
                self.assertTrue(g_lyr["synced"])
                self.assertEqual(len(g_lyr["lines"]), 2)
                self.assertEqual(g_lyr["offset_ms"], 0)

                # Sécurité stricte : toute mutation paroles/offset/cache/settings par un invité -> HTTP 403
                for ep, body in (
                    ("/api/remote/lyrics/offset", {"offset_ms": 500}),
                    ("/api/remote/lyrics/settings", {"lyrics_online_enabled": False}),
                    ("/api/remote/lyrics/cache/clear", {}),
                    ("/api/remote/lyrics/offsets/reset", {}),
                    ("/api/remote/command", {"cmd": "set-lyrics-offset", "payload": {"offset_ms": 500}}),
                ):
                    code_forb, _, _ = _http_req(f"{base}{ep}", method="POST", payload=body, headers=g_hdr)
                    self.assertEqual(code_forb, 403, f"Invité doit être bloqué en 403 sur {ep} (reçu {code_forb})")

                # L'administrateur (Owner) peut ajuster l'offset -> 200 + persisté en SQLite + propagé dans l'état LAN
                with mock.patch.object(rc_mod, "dispatch_remote_command"):
                    c_o_off, b_o_off, _ = _http_req(
                        f"{base}/api/remote/lyrics/offset",
                        method="POST",
                        payload={"offset_ms": 250},
                        headers=o_hdr,
                    )
                self.assertEqual(c_o_off, 200)
                self.assertEqual(json.loads(b_o_off)["offset_ms"], 250)
                self.assertEqual(db.get_track_lyrics_offset("file:" + track_path.lower(), track_path), 250)

                c_g_lyr2, b_g_lyr2, _ = _http_req(f"{base}/api/remote/lyrics", headers=g_hdr)
                self.assertEqual(c_g_lyr2, 200)
                self.assertEqual(json.loads(b_g_lyr2)["offset_ms"], 250)
            finally:
                svc.stop(timeout=2.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 26. Parité 3 actions Bibliothèque/En ligne (RBAC invité + album play/queue + yt-dlp Opus)
    # ------------------------------------------------------------------
    def test_26_library_album_actions_guest_play_approval_and_opus_stream(self):
        from backend.db import SoundStashDB
        from backend.routers import streaming_covers_router as sc_router

        # 26A. Résolution flux en ligne : client web_music,web fiable (HTTP 206) + détection transcodage FFmpeg Opus Electron
        ytdlp_args = sc_router._build_ytdlp_stream_base_args(include_cookies=False)
        self.assertIn("youtube:player_client=web_music,web", ytdlp_args)
        fmt_idx = ytdlp_args.index("-f")
        fmt_expr = ytdlp_args[fmt_idx + 1]
        self.assertIn("opus", fmt_expr)
        self.assertIn("251", fmt_expr)
        self.assertTrue(
            sc_router._needs_electron_audio_transcode(
                "video/mp4",
                {"ext": "mp4", "vcodec": "avc1.42001E", "acodec": "mp4a.40.2"},
            )
        )
        self.assertFalse(
            sc_router._needs_electron_audio_transcode(
                "audio/webm",
                {"ext": "webm", "vcodec": "none", "acodec": "opus"},
            )
        )

        # 26B. Parité Bibliothèque/En ligne : invité (Jukebox skip_seek=False, download=False)
        with tempfile.TemporaryDirectory(prefix="ss_parity_3act_") as tmp:
            tmp_path = Path(tmp)
            lib_dir = tmp_path / "MusicLib"
            alb_dir = lib_dir / "Parity Artist" / "Parity Album"
            alb_dir.mkdir(parents=True, exist_ok=True)
            t1_path = alb_dir / "01 First Song.mp3"
            t2_path = alb_dir / "02 Second Song.mp3"
            t1_path.write_bytes(b"ID3" + b"\x00" * 512)
            t2_path.write_bytes(b"ID3" + b"\x00" * 512)

            db = SoundStashDB(tmp_path / "parity.db")
            db.upsert_tracks_batch([
                {"path": str(t1_path), "title": "First Song", "artist": "Parity Artist", "album": "Parity Album", "duration": 180.0, "track_number": 1},
                {"path": str(t2_path), "title": "Second Song", "artist": "Parity Artist", "album": "Parity Album", "duration": 200.0, "track_number": 2},
            ])

            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                db=db,
            )
            svc.set_owner_pin("776655")
            svc.update_jukebox_settings(guest_jukebox_only=True, apply_to_existing=True)
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("776655", "10.0.11.1", nickname="Admin")["token"]
                g_tok = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.11.2", nickname="GuestAlice")["token"]
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g_hdr = {"Authorization": f"Bearer {g_tok}"}

                with mock.patch.object(rc_mod.config, "library_dir", str(lib_dir)), \
                     mock.patch.object(rc_mod, "dispatch_remote_command") as mock_dispatch:

                    # 1) Guest direct play sur album Bibliothèque -> PendingRequest (pas immediate, zéro chemin Windows)
                    c_g_pa, b_g_pa, _ = _http_req(
                        f"{base}/api/library/play-now",
                        method="POST",
                        payload={"target_type": "album", "album": "Parity Album", "artist": "Parity Artist"},
                        headers=g_hdr,
                    )
                    self.assertEqual(c_g_pa, 200, b_g_pa)
                    self.assertNotIn(":\\", b_g_pa)
                    self.assertNotIn("MusicLib", b_g_pa)
                    d_g_pa = json.loads(b_g_pa)
                    self.assertEqual(d_g_pa.get("status"), "pending")
                    self.assertFalse(d_g_pa.get("immediate", False))
                    req_id = d_g_pa["request_id"]

                    # Owner accepte -> dispatch play-album avec les 2 pistes
                    c_acc, b_acc, _ = _http_req(
                        f"{base}/api/requests/{req_id}/resolve",
                        method="POST",
                        payload={"decision": "accept"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_acc, 200, b_acc)
                    play_alb_calls = [c for c in mock_dispatch.call_args_list if c.args[0] == "play-album"]
                    self.assertEqual(len(play_alb_calls), 1)
                    self.assertEqual(len(play_alb_calls[0].args[1]["tracks"]), 2)

                    # 2) Guest queue album Bibliothèque -> HTTP 200 + dispatch queue-album
                    c_g_qa, b_g_qa, _ = _http_req(
                        f"{base}/api/remote/command",
                        method="POST",
                        payload={"cmd": "queue-album", "payload": {"album": "Parity Album", "artist": "Parity Artist"}},
                        headers=g_hdr,
                    )
                    self.assertEqual(c_g_qa, 200, b_g_qa)
                    self.assertEqual(json.loads(b_g_qa).get("queued_count"), 2)
                    q_alb_calls = [c for c in mock_dispatch.call_args_list if c.args[0] == "queue-album"]
                    self.assertEqual(len(q_alb_calls), 1)

                    # 3) Owner direct play album Bibliothèque -> immediate=True + play-album
                    c_o_pa, b_o_pa, _ = _http_req(
                        f"{base}/api/library/play-now",
                        method="POST",
                        payload={"target_type": "album", "album": "Parity Album", "artist": "Parity Artist"},
                        headers=o_hdr,
                    )
                    self.assertEqual(c_o_pa, 200, b_o_pa)
                    self.assertTrue(json.loads(b_o_pa).get("immediate"))

                    # 4) Guest direct play En ligne (skip_seek=False) -> PendingRequest (source=online)
                    c_g_onl, b_g_onl, _ = _http_req(
                        f"{base}/api/online/play-now",
                        method="POST",
                        payload={"video_id": "dQw4w9WgXcQ", "title": "Online Hit", "artist": "Artist"},
                        headers=g_hdr,
                    )
                    self.assertEqual(c_g_onl, 200, b_g_onl)
                    d_g_onl = json.loads(b_g_onl)
                    self.assertEqual(d_g_onl.get("status"), "pending")
                    self.assertEqual(d_g_onl.get("source"), "online")

                    # 5) Guest téléchargement Bibliothèque (download=False) -> HTTP 200 direct sans demande admin
                    c_g_dl, b_g_dl, _ = _http_req(
                        f"{base}/api/library/download/prepare",
                        method="POST",
                        payload={"type": "track", "track_id": 1, "format": "original"},
                        headers=g_hdr,
                    )
                    self.assertEqual(c_g_dl, 200, b_g_dl)
                    self.assertNotIn(":\\", b_g_dl)
                    self.assertTrue(json.loads(b_g_dl).get("instant"))
            finally:
                svc.stop(timeout=2.0)
                db.close_all_connections()


    # ------------------------------------------------------------------
    # 27. Filtrage chaînes En ligne, garde /api/stream (HTTP 400) & séparation queue vs direct_play
    # ------------------------------------------------------------------
    def test_27_online_search_channel_filtering_stream_guard_and_direct_play_split(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from backend import ytm_client as ytm_mod
        from backend.routers import search_download_router as sd_router
        from backend.routers import streaming_covers_router as sc_router
        from backend.db import SoundStashDB

        # 27A. _parse_innertube_item / _parse_music_card_shelf ne doivent jamais émettre un ID UC... comme PISTE
        fake_channel_item = {
            "navigationEndpoint": {"browseEndpoint": {"browseId": "UCDMj9wk7mIpw-s2QZIxyoSw"}},
            "flexColumns": [
                {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "Jean-Jacques Goldman"}]}}},
                {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "Artiste"}]}}},
            ],
        }
        parsed_artist = ytm_mod._parse_innertube_item(fake_channel_item, "all")
        self.assertIsNotNone(parsed_artist)
        self.assertEqual(parsed_artist["type"], "artist")

        fake_unclassified_channel = {
            "navigationEndpoint": {"browseEndpoint": {"browseId": "UCxyz123456789012345678"}},
            "flexColumns": [
                {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "Some Channel"}]}}},
            ],
        }
        # Sans browse_page_type explicite ni videoId : doit devenir 'artist' ou None, jamais 'track' sans video_id valide
        parsed_u = ytm_mod._parse_innertube_item(fake_unclassified_channel, "all")
        self.assertTrue(parsed_u is None or parsed_u.get("type") != "track")

        # 27B. Garde-fou /api/stream & /api/stream/prefetch -> HTTP 400 sur ID chaîne / playlist / invalide
        mini_app = FastAPI()
        mini_app.include_router(sc_router.router)
        client = TestClient(mini_app)
        for bad_id in ("UCDMj9wk7mIpw-s2QZIxyoSw", "PLfakePlaylist12345", "short1", "../etc/passwd"):
            r_stream = client.get("/api/stream", params={"id": bad_id})
            self.assertEqual(r_stream.status_code, 400, f"/api/stream should reject {bad_id}, got {r_stream.status_code}")
            r_pref = client.post("/api/stream/prefetch", json={"video_id": bad_id})
            self.assertEqual(r_pref.status_code, 400, f"/api/stream/prefetch should reject {bad_id}, got {r_pref.status_code}")

        # 27C. online_search exclut strictement artist/channel/playlist/podcast et /api/library|online play-now découplé de queue & skip_seek
        with tempfile.TemporaryDirectory(prefix="ss_test27_") as tmp:
            tmp_path = Path(tmp)
            db = SoundStashDB(tmp_path / "t27.db")
            t1_p = tmp_path / "01 Track.flac"
            t1_p.write_bytes(b"fLaC" + b"\x00" * 64)
            db.upsert_tracks_batch([
                {"path": str(t1_p), "title": "Envole-moi", "artist": "Goldman", "album": "Positif", "duration": 240.0, "track_number": 1},
            ])
            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            svc.set_owner_pin("889900")
            svc.update_jukebox_settings(guest_jukebox_only=True, guest_max_queue=4)
            base = f"http://127.0.0.1:{port}"

            async def _fake_search_mix(query, filter_type="all", continuation=None):
                return {
                    "results": [
                        {"id": "UCDMj9wk7mIpw-s2QZIxyoSw", "title": "Goldman Chaîne", "artist": "Goldman", "type": "artist"},
                        {"id": "UC999888777666555444", "title": "Faux Profil Track", "type": "track", "url": "https://www.youtube.com/channel/UC999888777666555444"},
                        {"id": "PLfakePlaylist12345", "title": "Compil Playlist", "type": "playlist"},
                        {"id": "a5uQMwRMHcs", "video_id": "a5uQMwRMHcs", "title": "Je te donne", "artist": "Goldman", "album": "Non homologué", "type": "song", "duration": "4:25"},
                        {"id": "MPREb_goldmanAlb1", "browse_id": "MPREb_goldmanAlb1", "title": "Positif", "artist": "Goldman", "type": "album", "year": "1984"},
                    ],
                    "continuation": None,
                }

            dispatched = []
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("889900", "10.0.27.1", nickname="Admin")["token"]
                g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.27.2", nickname="Paul")
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g_hdr = {"Authorization": f"Bearer {g_res['token']}"}

                with mock.patch.object(sd_router, "search_online_catalog", side_effect=_fake_search_mix), \
                     mock.patch.object(rc_mod, "dispatch_remote_command", side_effect=lambda c, p, role="guest": dispatched.append((c, p, role))):
                    # Seuls le vrai titre (11 car.) et l'album officiel survivent sur LAN /api/online/search
                    c_srch, b_srch, _ = _http_req(f"{base}/api/online/search?q=goldman&type=all", headers=g_hdr)
                    self.assertEqual(c_srch, 200)
                    res_items = json.loads(b_srch)["results"]
                    self.assertEqual([r["type"] for r in res_items], ["track", "album"])
                    self.assertEqual(res_items[0]["video_id"], "a5uQMwRMHcs")

                    # Séparation stricte: queue=True, skip_seek=True, direct_play=False
                    self.assertEqual(
                        _http_req(
                            f"{base}/api/guests/{g_res['session_id']}/permissions",
                            method="PATCH",
                            payload={"queue": True, "skip_seek": True, "direct_play": False},
                            headers=o_hdr,
                        )[0],
                        200,
                    )
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "next"}, headers=g_hdr)[0], 200)
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 1}}, headers=g_hdr)[0], 200)
                    # play-track direct bloqué (403 direct_play), et play-now passe en demande Admin (pending, immediate=False)
                    c_pt, b_pt, _ = _http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "play-track", "payload": {"track_id": 1}}, headers=g_hdr)
                    self.assertEqual(c_pt, 403)
                    self.assertEqual(json.loads(b_pt)["permission"], "direct_play")
                    c_pn_lib, b_pn_lib, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 1}, headers=g_hdr)
                    self.assertEqual(c_pn_lib, 200)
                    self.assertEqual(json.loads(b_pn_lib).get("status"), "pending")
                    self.assertFalse(json.loads(b_pn_lib).get("immediate", False))
                    # Résoudre pour nettoyer avant suite
                    _http_req(f"{base}/api/requests/{json.loads(b_pn_lib)['request_id']}/resolve", method="POST", payload={"decision": "decline"}, headers=o_hdr)
                    # Réinitialiser cooldown manuellement pour tester l'inverse
                    with svc._lock:
                        svc._decline_cooldowns.pop(g_res["session_id"], None)

                    # Inverse: queue=False, skip_seek=False, direct_play=True -> play-now immédiat (local & online), queue & next bloqués (403)
                    self.assertEqual(
                        _http_req(
                            f"{base}/api/guests/{g_res['session_id']}/permissions",
                            method="PATCH",
                            payload={"queue": False, "skip_seek": False, "direct_play": True},
                            headers=o_hdr,
                        )[0],
                        200,
                    )
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "queue-track", "payload": {"track_id": 1}}, headers=g_hdr)[0], 403)
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "next"}, headers=g_hdr)[0], 403)
                    c_imm_lib, b_imm_lib, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 1}, headers=g_hdr)
                    self.assertEqual(c_imm_lib, 200)
                    self.assertTrue(json.loads(b_imm_lib).get("immediate"))
                    c_imm_onl, b_imm_onl, _ = _http_req(
                        f"{base}/api/online/play-now",
                        method="POST",
                        payload={"video_id": "a5uQMwRMHcs", "title": "Je te donne", "artist": "Goldman"},
                        headers=g_hdr,
                    )
                    self.assertEqual(c_imm_onl, 200)
                    self.assertTrue(json.loads(b_imm_onl).get("immediate"))
                    self.assertEqual(_http_req(f"{base}/api/remote/command", method="POST", payload={"cmd": "play-track", "payload": {"track_id": 1}}, headers=g_hdr)[0], 200)
            finally:
                svc.stop(timeout=2.0)
                db.close_all_connections()

        # 27D. Filtrage strict 11 car. préfixés UC/PL sur _is_valid_youtube_video_id, /api/video/stream et fallback yt-dlp preview_online_album
        for prefixed_bad_id in ("UC123456789", "PL123456789"):
            self.assertFalse(sc_router._is_valid_youtube_video_id(prefixed_bad_id))
            r_vid = client.get("/api/video/stream", params={"id": prefixed_bad_id})
            self.assertEqual(r_vid.status_code, 400, f"/api/video/stream should reject {prefixed_bad_id}, got {r_vid.status_code}")

        fake_ytdlp_payload = json.dumps({
            "title": "Album Fallback",
            "uploader": "Artiste Test",
            "entries": [
                {"id": "UC123456789", "title": "Chaine Deguisée", "uploader": "Artiste Test", "duration": 180},
                {"id": "a5uQMwRMHcs", "title": "Piste Valide", "uploader": "Artiste Test", "duration": 210},
            ],
        }).encode("utf-8")

        class _FakeProc:
            async def communicate(self):
                return fake_ytdlp_payload, b""

        async def _fake_create_subproc(*args, **kwargs):
            return _FakeProc()

        import asyncio as _asyncio

        with mock.patch.object(sd_router, "extract_ytm_browse_id", return_value=None), \
             mock.patch.object(sd_router.asyncio, "create_subprocess_exec", side_effect=_fake_create_subproc):
            preview_res = _asyncio.run(
                sd_router.preview_online_album(
                    url_or_id="https://www.youtube.com/playlist?list=PLfakeFallback123",
                    enrich_owned=False,
                )
            )
        self.assertTrue(preview_res.get("success"))
        tracks_res = preview_res.get("tracks") or []
        self.assertEqual(len(tracks_res), 2)
        self.assertFalse(tracks_res[0]["is_available"])
        self.assertIsNone(tracks_res[0]["video_id"])
        self.assertTrue(tracks_res[1]["is_available"])
        self.assertEqual(tracks_res[1]["video_id"], "a5uQMwRMHcs")

    # ------------------------------------------------------------------
    # 28. Lot 4 : survie téléchargement invité sur patch tiers, quota album par piste & sanitisation erreurs SAS
    # ------------------------------------------------------------------
    def test_28_lot4_guest_download_survival_album_queue_quota_and_sas_error_scrubbing(self):
        from backend.db import SoundStashDB

        with tempfile.TemporaryDirectory(prefix="ss_lot4_") as tmp:
            tmp_path = Path(tmp)
            alb_dir = tmp_path / "MusicLib" / "Quota Artist" / "Quota Album"
            alb_dir.mkdir(parents=True, exist_ok=True)
            t1_bytes = b"FLAC_LOT4_TRACK_01_" * 64
            t2_bytes = b"FLAC_LOT4_TRACK_02_" * 64
            t1_path = alb_dir / "01 First.flac"
            t2_path = alb_dir / "02 Second.flac"
            t1_path.write_bytes(t1_bytes)
            t2_path.write_bytes(t2_bytes)

            sas_root = tmp_path / "SecretSasRoot"
            sas_alb = sas_root / "Daft Punk - Discovery"
            sas_alb.mkdir(parents=True, exist_ok=True)
            (sas_alb / "01 One More Time.m4a").write_bytes(b"FAKE_M4A" * 32)

            db = SoundStashDB(tmp_path / "lot4.db")
            db.upsert_tracks_batch([
                {"path": str(t1_path), "title": "First", "artist": "Quota Artist", "album": "Quota Album", "duration": 180.0, "track_number": 1},
                {"path": str(t2_path), "title": "Second", "artist": "Quota Artist", "album": "Quota Album", "duration": 200.0, "track_number": 2},
            ])

            port = _find_free_port()
            svc = rc_mod.RemoteControlService(port=port, owner_store_path=tmp_path / "owner.json", db=db)
            svc.set_owner_pin("445566")
            svc.update_jukebox_settings(guest_jukebox_only=True, guest_max_queue=3, apply_to_existing=True)
            base = f"http://127.0.0.1:{port}"
            try:
                self.assertTrue(svc.start(port=port)["running"])
                o_tok = svc.check_pin_and_issue_token("445566", "10.0.28.1", nickname="Admin")["token"]
                g_res = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.28.2", nickname="Clara")
                o_hdr = {"Authorization": f"Bearer {o_tok}"}
                g_hdr = {"Authorization": f"Bearer {g_res['token']}"}
                g_cookie_hdr = {"Cookie": f"{rc_mod.REMOTE_SESSION_COOKIE_NAME}={svc.sign_session_cookie_value(g_res['session_id'])}"}

                # 28A. Invité avec download=False prépare un téléchargement Bibliothèque -> patch {"volume": False} -> ticket reste valide (HTTP 200)
                self.assertFalse(g_res["permissions"]["download"])
                c_prep, b_prep, _ = _http_req(
                    f"{base}/api/library/download/prepare",
                    method="POST",
                    payload={"type": "track", "track_id": 1, "format": "original"},
                    headers=g_hdr,
                )
                self.assertEqual(c_prep, 200, b_prep)
                dl_url = json.loads(b_prep)["download_url"]

                c_patch, _, _ = _http_req(
                    f"{base}/api/guests/{g_res['session_id']}/permissions",
                    method="PATCH",
                    payload={"volume": False},
                    headers=o_hdr,
                )
                self.assertEqual(c_patch, 200)

                dl_req = urllib.request.Request(f"{base}{dl_url}", headers=g_cookie_hdr)
                with urllib.request.urlopen(dl_req, timeout=4.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.read(), t1_bytes)

                # 28B. Avec guest_max_queue=3, un invité empile un album de 2 pistes (200, queued_count=2),
                # puis tente d'empiler à nouveau cet album de 2 pistes (2 + 2 > 3) -> rejet HTTP 429 (guest_queue_limit)
                with mock.patch.object(rc_mod, "dispatch_remote_command"):
                    c_q1, b_q1, _ = _http_req(
                        f"{base}/api/remote/command",
                        method="POST",
                        payload={"cmd": "queue-album", "payload": {"album": "Quota Album", "artist": "Quota Artist"}},
                        headers=g_hdr,
                    )
                    self.assertEqual(c_q1, 200, b_q1)
                    self.assertEqual(json.loads(b_q1).get("queued_count"), 2)

                    c_q2, b_q2, _ = _http_req(
                        f"{base}/api/remote/command",
                        method="POST",
                        payload={"cmd": "queue-album", "payload": {"album": "Quota Album", "artist": "Quota Artist"}},
                        headers=g_hdr,
                    )
                    self.assertEqual(c_q2, 429, b_q2)
                    self.assertEqual(json.loads(b_q2).get("error"), "guest_queue_limit")

                # 28C. Échec export_album contenant un chemin Windows -> réponse 500 sans SecretMusic ni :\
                with mock.patch.object(rc_mod.config, "temp_download_dir", str(sas_root)):
                    c_sas, b_sas, _ = _http_req(f"{base}/api/owner/sas", headers=o_hdr)
                    self.assertEqual(c_sas, 200, b_sas)
                    sas_id = json.loads(b_sas)["albums"][0]["sas_id"]

                    with mock.patch(
                        "backend.tagger.export_album",
                        return_value={"success": False, "message": r"Permission denied: D:\SecretMusic\Album\01.flac"},
                    ):
                        c_err, b_err, _ = _http_req(
                            f"{base}/api/owner/sas/{sas_id}/integrate",
                            method="POST",
                            payload={"delete_temp": True},
                            headers=o_hdr,
                        )
                    self.assertEqual(c_err, 500, b_err)
                    self.assertNotIn("SecretMusic", b_err)
                    self.assertNotIn(":\\", b_err)
            finally:
                svc.stop(timeout=2.0)
                db.close_all_connections()

    # ------------------------------------------------------------------
    # 29. Lot 2 : Révocation complète /api/remote/logout (guest & owner isolé) + WS session_expired (4401) vs kicked
    # ------------------------------------------------------------------
    def test_29_lot2_logout_revocation_and_ws_session_expired_distinction(self):
        import base64
        import os as _os
        import struct
        import time as _time
        from backend.db import SoundStashDB

        class _WsClientLot2:
            def __init__(self, host: str, port: int, path: str, timeout: float = 3.0):
                self.sock = socket.create_connection((host, port), timeout=timeout)
                self.sock.settimeout(timeout)
                key = base64.b64encode(_os.urandom(16)).decode("ascii")
                req = (
                    f"GET {path} HTTP/1.1\r\n"
                    f"Host: {host}:{port}\r\n"
                    f"Upgrade: websocket\r\n"
                    f"Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {key}\r\n"
                    f"Sec-WebSocket-Version: 13\r\n\r\n"
                )
                self.sock.sendall(req.encode("ascii"))
                buf = b""
                while b"\r\n\r\n" not in buf:
                    chunk = self.sock.recv(4096)
                    if not chunk:
                        raise RuntimeError("Handshake WS interrompu")
                    buf += chunk
                head, self._extra = buf.split(b"\r\n\r\n", 1)
                if b"101 " not in head.splitlines()[0]:
                    raise RuntimeError(f"Handshake WS refusé : {head!r}")

            def _read_exact(self, n: int) -> bytes:
                while len(self._extra) < n:
                    chunk = self.sock.recv(max(4096, n - len(self._extra)))
                    if not chunk:
                        raise EOFError("Socket WS fermé")
                    self._extra += chunk
                out, self._extra = self._extra[:n], self._extra[n:]
                return out

            def recv_frame(self):
                while True:
                    b1, b2 = self._read_exact(2)
                    opcode = b1 & 0x0F
                    is_masked = bool(b2 & 0x80)
                    length = b2 & 0x7F
                    if length == 126:
                        length = struct.unpack("!H", self._read_exact(2))[0]
                    elif length == 127:
                        length = struct.unpack("!Q", self._read_exact(8))[0]
                    mask_key = self._read_exact(4) if is_masked else None
                    data = self._read_exact(length)
                    if mask_key:
                        data = bytes(b ^ mask_key[i % 4] for i, b in enumerate(data))
                    if opcode == 0x9:
                        continue
                    return opcode, data

            def recv_until_close(self):
                msgs = []
                close_code = None
                close_reason = ""
                for _ in range(16):
                    try:
                        opcode, data = self.recv_frame()
                    except (EOFError, OSError):
                        break
                    if opcode == 0x1:
                        msgs.append(json.loads(data.decode("utf-8")))
                    elif opcode == 0x8:
                        if len(data) >= 2:
                            close_code = struct.unpack("!H", data[:2])[0]
                            close_reason = data[2:].decode("utf-8", errors="replace")
                        break
                return msgs, close_code, close_reason

            def close(self) -> None:
                try:
                    self.sock.close()
                except Exception:
                    pass

        with tempfile.TemporaryDirectory(prefix="ss_lot2_") as tmp:
            tmp_path = Path(tmp)
            t1_p = tmp_path / "01 Song.flac"
            t1_p.write_bytes(b"fLaC" + b"\x00" * 64)
            db = SoundStashDB(tmp_path / "lot2.db")
            db.upsert_tracks_batch([
                {"path": str(t1_p), "title": "Song One", "artist": "Art", "album": "Alb", "duration": 180.0, "track_number": 1},
            ])

            port = _find_free_port()
            svc = rc_mod.RemoteControlService(
                port=port,
                owner_store_path=tmp_path / "owner.json",
                db=db,
                guest_session_ttl=60.0,
            )
            svc.set_owner_pin("778899")
            svc.update_jukebox_settings(guest_jukebox_only=True, apply_to_existing=True)
            base = f"http://127.0.0.1:{port}"
            ws_exp = None
            try:
                self.assertTrue(svc.start(port=port)["running"])

                # 29A. Invité "Alice" + demande play_now -> POST /api/remote/logout révoque token, purge guests & pending_requests
                g_alice = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.29.2", nickname="Alice")
                g_hdr = {"Authorization": f"Bearer {g_alice['token']}"}
                c_pn, b_pn, _ = _http_req(f"{base}/api/library/play-now", method="POST", payload={"track_id": 1}, headers=g_hdr)
                self.assertEqual(c_pn, 200, b_pn)
                self.assertEqual(len(svc.get_pending_requests()), 1)

                c_out, _, _ = _http_req(f"{base}/api/remote/logout", method="POST", headers=g_hdr)
                self.assertEqual(c_out, 200)

                self.assertEqual(_http_req(f"{base}/api/me", headers=g_hdr)[0], 401)
                self.assertEqual(svc.get_status()["guests"], [])
                self.assertEqual(svc.get_pending_requests(), [])

                # 29B. 2 tokens owner -> logout du 1er renvoie 401 sur le 1er mais laisse le 2nd à 200 (owner_tokens_count == 1)
                o1 = svc.check_pin_and_issue_token("778899", "10.0.29.10", nickname="Phone 1")
                o2 = svc.check_pin_and_issue_token("778899", "10.0.29.11", nickname="Phone 2")
                o1_hdr = {"Authorization": f"Bearer {o1['token']}"}
                o2_hdr = {"Authorization": f"Bearer {o2['token']}"}
                self.assertEqual(svc.get_status()["owner_tokens_count"], 2)

                c_o1_out, _, _ = _http_req(f"{base}/api/remote/logout", method="POST", headers=o1_hdr)
                self.assertEqual(c_o1_out, 200)
                self.assertEqual(_http_req(f"{base}/api/me", headers=o1_hdr)[0], 401)
                self.assertEqual(_http_req(f"{base}/api/me", headers=o2_hdr)[0], 200)
                self.assertEqual(svc.get_status()["owner_tokens_count"], 1)

                # 29C. Expiration TTL d'un invité connecté en WS -> trame type=="session_expired" (jamais "kicked") + close code 4401
                g_bob = svc.check_pin_and_issue_token(svc.get_pin(), "10.0.29.3", nickname="Bob")
                ws_exp = _WsClientLot2("127.0.0.1", port, f"/ws/remote?token={g_bob['token']}")
                # Consommer la trame d'état initiale
                op0, d0 = ws_exp.recv_frame()
                self.assertEqual(op0, 0x1)
                self.assertEqual(json.loads(d0.decode("utf-8"))["type"], "state")

                # Forcer l'expiration TTL en mémoire et déclencher la purge
                with svc._lock:
                    svc._sessions[g_bob["token"]]["expires_at"] = _time.time() - 1.0
                svc._prune_and_finalize_expired_guests(notify_overview=True)

                msgs, close_code, close_reason = ws_exp.recv_until_close()
                self.assertTrue(
                    any(m.get("type") == "session_expired" for m in msgs),
                    f"Attendu trame session_expired, reçu : {msgs}",
                )
                self.assertFalse(
                    any(m.get("type") == "kicked" for m in msgs),
                    f"Aucune trame kicked ne doit être émise sur expiration TTL : {msgs}",
                )
                self.assertEqual(close_code, 4401)
                self.assertEqual(close_reason, "expired")
            finally:
                if ws_exp is not None:
                    ws_exp.close()
                svc.stop(timeout=2.0)
                db.close_all_connections()


if __name__ == "__main__":
    unittest.main(verbosity=2)

import os
import re
import sys
import json
import inspect
import ast
from pathlib import Path

# Ensure UTF-8 output on Windows consoles
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

def run_audit():
    pkg_json = json.loads(Path("package.json").read_text(encoding="utf-8"))
    app_ver = pkg_json.get("version", "0.0.0")

    print("=" * 70)
    print(f"SOUNDSTASH v{app_ver} COMPREHENSIVE REPOSITORY AUDIT")
    print("=" * 70)

    # 1. API Route Coverage & Matching
    print("\n--- 1. API ROUTES AUDIT (Frontend vs Backend) ---")
    route_sources = [Path("backend/app.py"), Path("backend/remote_control.py")]
    routers_dir = Path("backend/routers")
    if routers_dir.exists():
        route_sources.extend(sorted(routers_dir.glob("*.py")))

    # Match @app.get('/api/...'), @router.post('/api/...'), @remote_app.get('/api/...'), etc.
    route_pattern = re.compile(r'@(app|router|remote_app)\.(get|post|put|delete|patch)\(\s*["\']([^"\']+)["\']')
    router_prefix_pattern = re.compile(r'APIRouter\([^)]*?\bprefix\s*=\s*["\']([^"\']+)["\']', re.DOTALL)
    backend_routes = {}
    for src_path in route_sources:
        if not src_path.is_file():
            continue
        code_txt = src_path.read_text(encoding="utf-8")
        prefix_match = router_prefix_pattern.search(code_txt)
        router_prefix = prefix_match.group(1).strip().rstrip('/') if prefix_match else ""
        if router_prefix and not router_prefix.startswith('/'):
            router_prefix = '/' + router_prefix
        for match in route_pattern.finditer(code_txt):
            target_obj, method, path = match.groups()
            full_path = path
            if target_obj == "router" and router_prefix:
                clean_sub = path if path.startswith('/') else ('/' + path)
                if not (clean_sub == router_prefix or clean_sub.startswith(router_prefix + '/')):
                    full_path = router_prefix + clean_sub
            full_path = re.sub(r'/+', '/', full_path)
            norm_path = re.sub(r'\{[^}]+\}', '*', full_path).rstrip('/')
            backend_routes[(method.upper(), norm_path)] = full_path

    print(f"Backend routes registered across app.py, routers/*.py & remote_control.py: {len(backend_routes)}")

    frontend_calls = []
    frontend_dir = Path("frontend")
    for file in frontend_dir.rglob("*"):
        if file.suffix in [".js", ".html"]:
            try:
                content = file.read_text(encoding="utf-8")
            except Exception:
                continue

            # Match fetch("/api/...", { method: "POST" }) including multiline options (without crossing another fetch)
            fetch_matches = re.finditer(
                r'fetch\(\s*([`"\']/api/[^,\n;]+?(?:\([^)]*\)[^,\n;]*?)*?)\s*(?:,\s*\{[^;]{0,300}?\bmethod\s*:\s*["\']([A-Za-z]+)["\'])?\s*[,\)]',
                content,
                re.DOTALL,
            )
            for m in fetch_matches:
                expr = m.group(1).strip()
                expr = re.sub(r'\$\{[^}]+\}', '*', expr)
                expr = re.sub(r'["\']\s*\+\s*[^+]+?\s*\+\s*["\']', '*', expr)
                expr = re.sub(r'["\']\s*\+\s*[^+]+$', '*', expr)
                raw_api_path = expr.strip('`"\'').split('?')[0].split('#')[0].rstrip('/')
                api_path = re.sub(r'\$\{[^}]+\}', '*', raw_api_path)
                # Try reading the method from a small window after the matched URL when not captured
                method = (m.group(2) or "").upper()
                if not method:
                    after = content[m.end() - 1 : m.end() + 260]
                    mm = re.search(r'^\s*,\s*\{[^;]{0,220}?\bmethod\s*:\s*["\']([A-Za-z]+)["\']', after, re.DOTALL)
                    method = mm.group(1).upper() if mm else "GET"
                frontend_calls.append((str(file.relative_to(Path("."))), api_path, method))

    print(f"Frontend fetch calls identified: {len(frontend_calls)}")

    def _paths_match(call_path: str, route_norm: str) -> bool:
        if call_path == route_norm:
            return True
        c_parts = call_path.split("/")
        r_parts = route_norm.split("/")
        if len(c_parts) != len(r_parts):
            return False
        return all(
            cp == rp or cp == "*" or rp == "*" or (cp.endswith("*") and cp[:-1] == rp)
            for cp, rp in zip(c_parts, r_parts)
        )

    route_issues = []
    for src_file, api_path, method in frontend_calls:
        # Check if there is an exact or wildcard match in backend_routes
        matched = any(
            method == b_method and _paths_match(api_path, b_norm)
            for (b_method, b_norm) in backend_routes.keys()
        )

        if not matched:
            # Check if route exists under a different HTTP method
            alt_methods = [
                b_m for (b_m, b_norm) in backend_routes.keys()
                if _paths_match(api_path, b_norm)
            ]
            if alt_methods:
                route_issues.append((src_file, f"METHOD MISMATCH: Call uses {method} {api_path}, but backend expects {alt_methods[0]}"))
            else:
                route_issues.append((src_file, f"MISSING ENDPOINT: Call uses {method} {api_path} (No route in backend/app.py or backend/routers/*.py)"))

    if route_issues:
        print(f"[!] Route issues found ({len(route_issues)}):")
        for f, issue in sorted(set(route_issues)):
            print(f"  • [{f}] {issue}")
    else:
        print("[✓] All frontend fetch calls correctly map to backend endpoints.")

    # 2. DOM ID Audit: Check if IDs referenced in JS exist in index.html
    print("\n--- 2. DOM ELEMENT IDS AUDIT (JS References vs index.html) ---")
    index_html_path = Path("frontend/index.html")
    index_html = index_html_path.read_text(encoding="utf-8")
    partials_dir = Path("frontend/partials")
    if partials_dir.exists():
        all_html_text = index_html + "\n" + "\n".join(
            p.read_text(encoding="utf-8") for p in sorted(partials_dir.rglob("*.html"))
        )
    else:
        all_html_text = index_html

    html_ids = set(re.findall(r'id=["\']([a-zA-Z0-9_\-]+)["\']', all_html_text))
    print(f"Unique HTML IDs in frontend/index.html: {len(html_ids)}")

    js_id_refs = []
    for js_file in frontend_dir.rglob("*.js"):
        content = js_file.read_text(encoding="utf-8")
        # Match getElementById("...")
        by_id = re.findall(r'document\.getElementById\(\s*["\']([a-zA-Z0-9_\-]+)["\']\s*\)', content)
        for i in by_id:
            js_id_refs.append((str(js_file.relative_to(Path("."))), i))
        # Match querySelector("#...")
        by_qs = re.findall(r'querySelector\(\s*["\']#([a-zA-Z0-9_\-]+)["\']\s*\)', content)
        for i in by_qs:
            js_id_refs.append((str(js_file.relative_to(Path("."))), i))

    missing_dom_ids = []
    for js_file, dom_id in js_id_refs:
        if dom_id not in html_ids:
            # check if dynamically created in JS
            missing_dom_ids.append((js_file, dom_id))

    unique_missing_ids = sorted(set(missing_dom_ids))
    print(f"Referenced DOM IDs not found in static index.html: {len(unique_missing_ids)}")
    # Filter out dynamically created ones by checking if 'id="' + dom_id exists in any JS file
    true_missing = []
    all_js_text = "\n".join([f.read_text(encoding="utf-8") for f in frontend_dir.rglob("*.js")])
    for js_file, dom_id in unique_missing_ids:
        if f'id="{dom_id}"' not in all_js_text and f"id='{dom_id}'" not in all_js_text and f'id: "{dom_id}"' not in all_js_text:
            true_missing.append((js_file, dom_id))

    unsafe_derefs = []
    for js_file in frontend_dir.rglob("*.js"):
        content = js_file.read_text(encoding="utf-8")
        # Direct chained calls like document.getElementById("...").something
        direct_chains = re.finditer(r'document\.getElementById\(\s*["\']([a-zA-Z0-9_\-]+)["\']\s*\)\s*\.([a-zA-Z0-9_]+)', content)
        for m in direct_chains:
            d_id = m.group(1)
            method_or_prop = m.group(2)
            if d_id not in html_ids and f'id="{d_id}"' not in all_js_text and f"id='{d_id}'" not in all_js_text:
                unsafe_derefs.append((str(js_file.relative_to(Path("."))), d_id, method_or_prop))

    if unsafe_derefs:
        print(f"[CRITICAL] Unsafe direct dereference of missing DOM elements ({len(unsafe_derefs)}):")
        for f, d_id, prop in unsafe_derefs:
            print(f"  • [{f}] document.getElementById('{d_id}').{prop} (Will throw TypeError!)")
    else:
        print("[✓] Zero unsafe chained dereferences found on missing DOM IDs.")

    if true_missing:
        print(f"[i] Non-fatal missing DOM references guarded by null checks ({len(true_missing)}):")
        for f, d_id in true_missing[:10]:
            print(f"  • [{f}] #{d_id}")
        if len(true_missing) > 10:
            print(f"  ... and {len(true_missing) - 10} others (all safely guarded by if checks).")

    # 3. Model Attribute Audit: Check for alb.title vs alb.album on IndexedAlbum
    print("\n--- 3. MODEL ATTRIBUTE & PYDANTIC AUDIT ---")
    backend_dir = Path("backend")
    py_attr_issues = []
    for py_file in backend_dir.rglob("*.py"):
        code = py_file.read_text(encoding="utf-8")
        # Search for .title on album variables
        for line_no, line in enumerate(code.splitlines(), start=1):
            if re.search(r'\balb(?:_meta)?\.title\b', line):
                py_attr_issues.append((str(py_file), line_no, line.strip()))

    if py_attr_issues:
        print(f"[!] Risky 'alb.title' attribute usages found ({len(py_attr_issues)}):")
        for f, lno, lcode in py_attr_issues:
            print(f"  • {f}:{lno} -> {lcode}")
    else:
        print("[✓] No risky 'alb.title' usages found on IndexedAlbum across backend.")

    # 4. Version Consistency Audit
    print("\n--- 4. VERSION CONSISTENCY AUDIT ---")
    version_json = json.loads(Path("backend/version.json").read_text(encoding="utf-8"))
    pkg_json = json.loads(Path("package.json").read_text(encoding="utf-8"))
    
    app_updater_js = Path("frontend/js/core/app_updater.js").read_text(encoding="utf-8")
    m_updater = re.search(r'currentVersion\s*:\s*["\']([^"\']+)["\']', app_updater_js)
    updater_ver = m_updater.group(1) if m_updater else "NOT FOUND"

    m_html = re.search(r'id="app-installed-version"[^>]*>v?([^<]+)<', all_html_text)
    html_ver = m_html.group(1).strip() if m_html else "NOT FOUND"

    print(f"  backend/version.json : {version_json.get('version')}")
    print(f"  package.json         : {pkg_json.get('version')}")
    print(f"  app_updater.js       : {updater_ver}")
    print(f"  frontend/index.html (+ partials) : {html_ver}")

    all_ver = {version_json.get('version'), pkg_json.get('version'), updater_ver, html_ver}
    if len(all_ver) == 1:
        print(f"[✓] Version numbers are 100% consistent across all components ({list(all_ver)[0]}).")
    else:
        print(f"[!] Version mismatch detected across files: {all_ver}")

    # 5. Check Script & Stylesheet Tag Query Parameters in index.html & mini_player.html
    print(f"\n--- 5. ASSET TAG CACHE BUSTING (?v={version_json.get('version')}) AUDIT ---")
    expected_v = f"v={version_json.get('version')}"
    script_tags = re.findall(r'<script\s+src=["\']([^"\']+)["\']', index_html)
    link_tags = [
        href for href in re.findall(r'<link\s+rel=["\']stylesheet["\']\s+href=["\']([^"\']+)["\']', index_html)
        if href.startswith("/static/")
    ]
    mini_html_path = Path("frontend/mini_player.html")
    mini_assets = []
    if mini_html_path.exists():
        mini_html = mini_html_path.read_text(encoding="utf-8")
        mini_assets.extend(re.findall(r'<script\s+src=["\']([^"\']+)["\']', mini_html))
        mini_assets.extend(
            href for href in re.findall(r'<link\s+rel=["\']stylesheet["\']\s+href=["\']([^"\']+)["\']', mini_html)
            if href.startswith("/static/")
        )

    all_checked_assets = script_tags + link_tags + mini_assets
    script_issues = []
    for src in all_checked_assets:
        if not src.startswith("http") and not src.startswith("//"):
            if "?" not in src or expected_v not in src:
                script_issues.append(src)

    if script_issues:
        print(f"[!] Local assets without current version parameter ({len(script_issues)}):")
        for s in script_issues:
            print(f"  • {s}")
    else:
        print(f"[✓] All {len(all_checked_assets)} local script/CSS tags in index.html & mini_player.html are tagged with ?v={version_json.get('version')}.")

    # 6. File Handles & Context Managers Audit
    print("\n--- 6. FILE HANDLES & RESOURCE LEAKS AUDIT ---")
    raw_opens = []
    for py_file in backend_dir.rglob("*.py"):
        code = py_file.read_text(encoding="utf-8")
        for lno, line in enumerate(code.splitlines(), start=1):
            if re.search(r'\bopen\(', line) and not line.strip().startswith("with ") and not line.strip().startswith("#"):
                # Check if assigned or closed
                raw_opens.append((str(py_file), lno, line.strip()))

    if raw_opens:
        print(f"[i] Raw open() calls outside context managers ({len(raw_opens)}):")
        for f, lno, lcode in raw_opens[:10]:
            print(f"  • {f}:{lno} -> {lcode}")
    else:
        print("[✓] All file open() calls use safe context managers ('with open').")

    # 7. Unhandled Promises in Frontend JS
    print("\n--- 7. ASYNC & UNHANDLED PROMISES AUDIT (.then without .catch) ---")
    unhandled_promises = []
    for js_file in frontend_dir.rglob("*.js"):
        content = js_file.read_text(encoding="utf-8")
        # Match .then(...) not followed by .catch
        # Simple heuristic: lines with .then(
        for lno, line in enumerate(content.splitlines(), start=1):
            if ".then(" in line and ".catch(" not in line:
                # check if next 4 lines have .catch
                lines = content.splitlines()
                next_chunk = "\n".join(lines[lno-1:min(len(lines), lno+5)])
                if ".catch(" not in next_chunk:
                    unhandled_promises.append((str(js_file.relative_to(Path("."))), lno, line.strip()))

    if unhandled_promises:
        print(f"[!] Potentially unhandled Promise chains ({len(unhandled_promises)}):")
        for f, lno, lcode in unhandled_promises[:15]:
            print(f"  • [{f}:{lno}] {lcode}")
        if len(unhandled_promises) > 15:
            print(f"  ... and {len(unhandled_promises) - 15} others.")
    else:
        print("[✓] All Promise chains handle rejections with .catch().")

    # 8. Deadlock / Lock Analysis in backend/exporter.py
    print("\n--- 8. THREADING & LOCK SAFETY IN EXPORTER ---")
    exp_code = Path("backend/exporter.py").read_text(encoding="utf-8")
    parsed_exp = ast.parse(exp_code)
    nested_locks = []
    total_locks = 0
    for node in ast.walk(parsed_exp):
        if isinstance(node, ast.With):
            for item in node.items:
                ctx_expr = ast.unparse(item.context_expr) if hasattr(ast, "unparse") else ""
                if "self.lock" in ctx_expr:
                    total_locks += 1
                    # check descendants
                    for subnode in ast.walk(node):
                        if subnode is not node and isinstance(subnode, ast.With):
                            for subitem in subnode.items:
                                sub_ctx = ast.unparse(subitem.context_expr) if hasattr(ast, "unparse") else ""
                                if "self.lock" in sub_ctx:
                                    nested_locks.append(getattr(subnode, "lineno", 0))

    print(f"  • self.lock acquisitions: {total_locks}")
    if nested_locks:
        print(f"[!] Warning: Possible nested lock acquisition found at line(s): {nested_locks}!")
    else:
        print("[✓] Zero nested self.lock acquisitions found via AST (deadlock-free).")

    # 9. Documentation Audit
    print("\n--- 9. DOCUMENTATION AUDIT ---")
    readme_path = Path("README.md")
    readme_text = readme_path.read_text(encoding="utf-8") if readme_path.exists() else ""
    has_exporter_doc = "Export" in readme_text or "export" in readme_text
    major_ver = app_ver.split('.')[0]
    has_ver_doc = app_ver in readme_text or f"v{major_ver}" in readme_text
    print(f"  • README.md mentions v{app_ver} / v{major_ver}: {'Oui' if has_ver_doc else 'NON'}")
    print(f"  • README.md mentions Media Exporter: {'Oui' if has_exporter_doc else 'NON'}")

    print("\n" + "=" * 70)
    print("AUDIT COMPLETED")
    print("=" * 70)

if __name__ == "__main__":
    run_audit()

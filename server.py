# noinspection SpellCheckingInspection
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import random
import re
import shutil
import subprocess
import tempfile
import threading
import time
import tkinter as tk
from tkinter import messagebox
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse
import webbrowser

PORT = 8000
ROOM_TTL_SECONDS = 7200
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE = os.path.join(SCRIPT_DIR, "fsp_gui_config.json")


@dataclass
class GuessEntry:
    guess: str
    p: int
    f: int


@dataclass
class Player:
    name: str
    secret: str
    guesses: list[GuessEntry] = field(default_factory=list)


@dataclass
class RoomState:
    players: dict[str, Player] = field(default_factory=dict)
    order: list[str] = field(default_factory=list)
    turn_idx: int = 0
    p1_solved: bool = False
    winner: str | None = None
    updated_at: float = field(default_factory=time.time)


lock = threading.Lock()
rooms: dict[str, RoomState] = {}
on_event_callback: Callable[[str], None] | None = None


def log_event(message: str) -> None:
    if on_event_callback is not None:
        on_event_callback(message)


def generate_room_code() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    return "".join(random.choice(alphabet) for _ in range(4))


def sanitize_room(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", raw)[:16]
    return cleaned or "JOC1"


def get_room_unlocked(room_id: str) -> RoomState:
    now = time.time()
    expired = [rid for rid, r in rooms.items() if now - r.updated_at > ROOM_TTL_SECONDS]
    for rid in expired:
        del rooms[rid]

    if room_id not in rooms:
        rooms[room_id] = RoomState()
    room = rooms[room_id]
    room.updated_at = now
    return room


def is_valid_code(code: str) -> bool:
    return (
        isinstance(code, str)
        and len(code) == 4
        and code.isdigit()
        and code[0] != "0"
        and len(set(code)) == 4
    )


def calc_pf(secret: str, guess: str) -> tuple[int, int]:
    p = sum(1 for s, g in zip(secret, guess) if s == g)
    f = sum(1 for g in guess if g in secret) - p
    return p, f


def ensure_temp_ssh_key() -> str | None:
    key_path = os.path.join(tempfile.gettempdir(), "fsp_tunnel_ed25519")
    if os.path.exists(key_path):
        return key_path
    keygen = shutil.which("ssh-keygen")
    if not keygen:
        return None
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        subprocess.run(
            [keygen, "-t", "ed25519", "-N", "", "-f", key_path, "-q"],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
        )
        return key_path
    except (OSError, subprocess.SubprocessError):
        return None


class ReusableHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class GameApiHandler(BaseHTTPRequestHandler):
    # noinspection PyShadowingBuiltins
    def log_message(self, format: str, *args: Any) -> None:
        pass

    def _send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")

    def _json(self, payload: dict[str, Any], status: int = 200) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        raw_len: Any = self.headers.get("Content-Length")
        size = int(raw_len) if isinstance(raw_len, str) and raw_len.isdigit() else 0
        if size <= 0:
            return {}
        try:
            parsed: Any = json.loads(self.rfile.read(size).decode("utf-8"))
            if isinstance(parsed, dict):
                return {str(k): v for k, v in parsed.items()}
        except json.JSONDecodeError:
            pass
        return {}

    # noinspection PyPep8Naming
    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    # noinspection PyPep8Naming
    def do_GET(self) -> None:
        parsed = urlparse(self.path)

        if parsed.path in ("/", "/health"):
            self._json({"status": "ok", "service": "f-sau-punct"})
            return

        if parsed.path == "/api/state":
            qs = parse_qs(parsed.query)
            room_id = sanitize_room((qs.get("room") or [""])[0])
            pid = (qs.get("player_id") or [""])[0]

            with lock:
                room = get_room_unlocked(room_id)
                if pid not in room.players:
                    self._json({"joined": False, "room": room_id})
                    return

                me = room.players[pid]
                opp: Player | None = None
                for other_id in room.order:
                    if other_id != pid:
                        opp = room.players.get(other_id)
                        break

                opponent_payload: dict[str, Any] | None = None
                if opp is not None:
                    opponent_payload = {
                        "name": opp.name,
                        "guesses": [{"guess": g.guess, "p": g.p, "f": g.f} for g in opp.guesses],
                        "secret": opp.secret if room.winner else None,
                    }

                self._json({
                    "joined": True,
                    "room": room_id,
                    "me": {
                        "name": me.name,
                        "guesses": [{"guess": g.guess, "p": g.p, "f": g.f} for g in me.guesses],
                    },
                    "opponent": opponent_payload,
                    "is_my_turn": (
                        len(room.order) == 2
                        and room.winner is None
                        and room.order[room.turn_idx] == pid
                    ),
                    "p1_solved": room.p1_solved,
                    "winner": room.winner,
                })
            return

        self._json({"error": "Endpoint inexistent."}, 404)

    # noinspection PyPep8Naming
    def do_POST(self) -> None:
        data = self._read_json()
        room_id = sanitize_room(str(data.get("room", "")))
        pid = str(data.get("player_id", ""))

        if self.path == "/api/join":
            name = str(data.get("name") or "Jucător").strip()[:18]
            secret = str(data.get("secret", "")).strip()

            if not is_valid_code(secret):
                self._json({"error": "Cod invalid: 4 cifre unice, fără 0 la început."}, 400)
                return

            with lock:
                room = get_room_unlocked(room_id)
                if pid not in room.players and len(room.order) >= 2:
                    self._json({"error": "Camera este plină (2/2). Generează o cameră nouă."}, 400)
                    return

                if pid not in room.players:
                    room.order.append(pid)
                room.players[pid] = Player(name=name, secret=secret)
                count = len(room.order)

            log_event(f"[{room_id}] Jucător conectat ({count}/2)")
            self._json({"ok": True, "room": room_id})
            return

        if self.path == "/api/guess":
            guess = str(data.get("guess", "")).strip()

            if not is_valid_code(guess):
                self._json({"error": "Număr invalid: 4 cifre diferite, fără 0 la început."}, 400)
                return

            with lock:
                room = get_room_unlocked(room_id)
                if len(room.order) < 2 or room.winner is not None or room.order[room.turn_idx] != pid:
                    self._json({"error": "Mutare nepermisă acum."}, 400)
                    return

                opp_id = room.order[1 - room.turn_idx]
                p, f = calc_pf(room.players[opp_id].secret, guess)
                room.players[pid].guesses.append(GuessEntry(guess=guess, p=p, f=f))

                if room.turn_idx == 0:
                    if p == 4:
                        room.p1_solved = True
                    room.turn_idx = 1
                else:
                    if room.p1_solved and p == 4:
                        room.winner = "draw"
                    elif room.p1_solved:
                        room.winner = room.order[0]
                    elif p == 4:
                        room.winner = pid
                    else:
                        room.turn_idx = 0

                winner_now = room.winner

            msg = f"[{room_id}] Încercare -> {p}P {f}F"
            if winner_now:
                msg += " (Rundă terminată!)"
            log_event(msg)
            self._json({"ok": True})
            return

        if self.path == "/api/reset":
            with lock:
                rooms[room_id] = RoomState()
            log_event(f"[{room_id}] Rundă resetată")
            self._json({"ok": True})
            return

        self._json({"error": "Endpoint inexistent."}, 404)


class ServerApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.root.title("♡ F sau Punct — Server")
        self.root.geometry("500x540")
        self.root.resizable(False, False)
        self.root.configure(bg="#fff5f8")

        self.http_server: ReusableHTTPServer | None = None
        self.tunnel_proc: subprocess.Popen[str] | None = None
        self.tunnel_stop = threading.Event()
        self.tunnel_connected = False

        saved_cfg = self._load_config()
        self.github_url_var = tk.StringVar(value=saved_cfg.get("github_url", "https://notimpresd.github.io/F-sau-P/"))
        self.backend_url_var = tk.StringVar(value="")
        self.room_var = tk.StringVar(value=generate_room_code())
        self.share_link_var = tk.StringVar(value="Se pornește tunelul HTTPS...")

        self.api_status_var = tk.StringVar(value="● Server API: Se pornește...")
        self.tunnel_status_var = tk.StringVar(value="● Tunel HTTPS: Se conectează...")
        self.players_var = tk.StringVar(value="Jucători în cameră: 0 / 2")
        self.copy_btn_var = tk.StringVar(value="📋 Copiază link pentru coleg")

        self._build_ui()
        self.github_url_var.trace_add("write", lambda *_: self._on_url_change())
        self.backend_url_var.trace_add("write", lambda *_: self._refresh_share_link())
        self.room_var.trace_add("write", lambda *_: self._refresh_share_link())

        global on_event_callback
        on_event_callback = lambda msg: self.root.after(0, lambda: self._handle_backend_event(msg))

        self.root.protocol("WM_DELETE_WINDOW", self._on_close)
        self._start_all()

    @staticmethod
    def _load_config() -> dict[str, str]:
        if os.path.exists(CONFIG_FILE):
            try:
                with open(CONFIG_FILE, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    if isinstance(data, dict):
                        return {str(k): str(v) for k, v in data.items()}
            except (OSError, json.JSONDecodeError):
                pass
        return {}

    def _save_config(self) -> None:
        try:
            with open(CONFIG_FILE, "w", encoding="utf-8") as f:
                json.dump({"github_url": self.github_url_var.get().strip()}, f, indent=2)
        except OSError:
            pass

    def _build_ui(self) -> None:
        tk.Label(
            self.root,
            text="♡ F sau Punct — Server Cloud Local ♡",
            font=("Segoe UI", 14, "bold"),
            bg="#fff5f8",
            fg="#e64980",
        ).pack(pady=(14, 10))

        status_card = tk.Frame(self.root, bg="#ffffff", highlightbackground="#f8cfe0", highlightthickness=2)
        status_card.pack(fill="x", padx=18, pady=(0, 10))

        self.api_lbl = tk.Label(
            status_card,
            textvariable=self.api_status_var,
            font=("Segoe UI", 9, "bold"),
            bg="#ffffff",
            fg="#15803d",
            anchor="w",
        )
        self.api_lbl.pack(fill="x", padx=14, pady=(10, 2))

        self.tunnel_lbl = tk.Label(
            status_card,
            textvariable=self.tunnel_status_var,
            font=("Segoe UI", 9, "bold"),
            bg="#ffffff",
            fg="#b45309",
            anchor="w",
        )
        self.tunnel_lbl.pack(fill="x", padx=14, pady=(0, 4))

        tk.Label(
            status_card,
            textvariable=self.players_var,
            font=("Segoe UI", 9, "bold"),
            bg="#ffffff",
            fg="#6d4ec4",
            anchor="w",
        ).pack(fill="x", padx=14, pady=(0, 10))

        cfg_card = tk.Frame(self.root, bg="#ffffff", highlightbackground="#f8cfe0", highlightthickness=2)
        cfg_card.pack(fill="x", padx=18, pady=(0, 10))

        tk.Label(
            cfg_card,
            text="1. Linkul tău GitHub Pages:",
            font=("Segoe UI", 9, "bold"),
            bg="#ffffff",
            fg="#4a334d",
            anchor="w",
        ).pack(fill="x", padx=14, pady=(10, 3))

        tk.Entry(
            cfg_card,
            textvariable=self.github_url_var,
            font=("Consolas", 9),
            bg="#fff9fb",
            fg="#4a334d",
            relief="solid",
            bd=1,
        ).pack(fill="x", padx=14, ipady=4)

        tk.Label(
            cfg_card,
            text="2. URL Backend HTTPS (automat sau lipește manual):",
            font=("Segoe UI", 9, "bold"),
            bg="#ffffff",
            fg="#4a334d",
            anchor="w",
        ).pack(fill="x", padx=14, pady=(8, 3))

        tk.Entry(
            cfg_card,
            textvariable=self.backend_url_var,
            font=("Consolas", 9),
            bg="#fff9fb",
            fg="#15803d",
            relief="solid",
            bd=1,
        ).pack(fill="x", padx=14, ipady=4)

        tk.Label(
            cfg_card,
            text="3. Link gata de joc (GitHub Pages + Backend):",
            font=("Segoe UI", 9, "bold"),
            bg="#ffffff",
            fg="#e64980",
            anchor="w",
        ).pack(fill="x", padx=14, pady=(8, 3))

        tk.Entry(
            cfg_card,
            textvariable=self.share_link_var,
            font=("Consolas", 9, "bold"),
            readonlybackground="#ffe4ef",
            fg="#e64980",
            relief="flat",
            state="readonly",
        ).pack(fill="x", padx=14, pady=(0, 10), ipady=5)

        btn_row1 = tk.Frame(self.root, bg="#fff5f8")
        btn_row1.pack(fill="x", padx=18, pady=(0, 6))

        tk.Button(
            btn_row1,
            text="🌐 Deschide jocul (Tu)",
            font=("Segoe UI", 10, "bold"),
            bg="#ff6b9d",
            fg="#ffffff",
            activebackground="#e64980",
            activeforeground="#ffffff",
            relief="flat",
            cursor="hand2",
            command=self.open_game,
        ).pack(side="left", expand=True, fill="x", padx=(0, 5), ipady=6)

        tk.Button(
            btn_row1,
            textvariable=self.copy_btn_var,
            font=("Segoe UI", 10, "bold"),
            bg="#f1ebff",
            fg="#6d4ec4",
            activebackground="#e2d6ff",
            relief="flat",
            cursor="hand2",
            command=self.copy_invite_link,
        ).pack(side="right", expand=True, fill="x", padx=(5, 0), ipady=6)

        btn_row2 = tk.Frame(self.root, bg="#fff5f8")
        btn_row2.pack(fill="x", padx=18, pady=(0, 10))

        tk.Button(
            btn_row2,
            text="↻ Cameră nouă / Reset",
            font=("Segoe UI", 9),
            bg="#ffffff",
            fg="#4a334d",
            relief="groove",
            cursor="hand2",
            command=self.new_room,
        ).pack(side="left", expand=True, fill="x", padx=(0, 5), ipady=4)

        tk.Button(
            btn_row2,
            text="🔄 Reconectează tunel",
            font=("Segoe UI", 9),
            bg="#ffffff",
            fg="#4a334d",
            relief="groove",
            cursor="hand2",
            command=self.restart_tunnel,
        ).pack(side="right", expand=True, fill="x", padx=(5, 0), ipady=4)

        self.log_box = tk.Text(
            self.root,
            height=6,
            font=("Consolas", 8),
            bg="#ffffff",
            fg="#6b5270",
            relief="flat",
            highlightbackground="#f8cfe0",
            highlightthickness=2,
            state="disabled",
        )
        self.log_box.pack(fill="both", expand=True, padx=18, pady=(0, 14))

    def _append_log(self, text: str) -> None:
        clean = text.strip()
        if not clean:
            return
        stamp = time.strftime("%H:%M:%S")
        self.log_box.configure(state="normal")
        self.log_box.insert("end", f"[{stamp}] {clean}\n")
        self.log_box.see("end")
        self.log_box.configure(state="disabled")

    def _handle_backend_event(self, message: str) -> None:
        self._append_log(message)
        rid = sanitize_room(self.room_var.get())
        with lock:
            room = rooms.get(rid)
            count = len(room.order) if room else 0
            winner = room.winner if room else None

        extra = " — Rundă terminată" if winner else (" — În desfășurare" if count == 2 else "")
        self.players_var.set(f"Jucători în cameră ({rid}): {count} / 2{extra}")

    def _on_url_change(self) -> None:
        self._save_config()
        self._refresh_share_link()

    def _build_full_game_url(self) -> str | None:
        gh = self.github_url_var.get().strip()
        be = self.backend_url_var.get().strip().rstrip("/")
        if not gh:
            return None
        if not gh.startswith(("http://", "https://")):
            gh = "https://" + gh

        parsed = urlparse(gh)
        query = dict(parse_qs(parsed.query, keep_blank_values=True))
        flat_query: dict[str, str] = {k: v[0] for k, v in query.items() if v}
        if be:
            flat_query["api"] = be
        flat_query["room"] = sanitize_room(self.room_var.get())

        rebuilt = parsed._replace(query=urlencode(flat_query))
        return urlunparse(rebuilt)

    def _refresh_share_link(self) -> None:
        gh = self.github_url_var.get().strip()
        be = self.backend_url_var.get().strip()
        if not gh:
            self.share_link_var.set("Introdu linkul GitHub Pages la pasul 1 ↑")
            return
        if not be:
            self.share_link_var.set("Se așteaptă URL-ul HTTPS al tunelului...")
            return
        full_url = self._build_full_game_url()
        self.share_link_var.set(full_url or "")

    def _start_all(self) -> None:
        try:
            srv = ReusableHTTPServer(("127.0.0.1", PORT), GameApiHandler)
            self.http_server = srv
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            self.api_status_var.set(f"● Server API: Activ (port {PORT})")
            self.api_lbl.configure(fg="#15803d")
            self._append_log(f"Server API pornit pe portul {PORT}")
        except OSError as exc:
            self.api_status_var.set(f"● Eroare port {PORT}: {exc}")
            self.api_lbl.configure(fg="#e11d48")
            return

        self.restart_tunnel()

    def restart_tunnel(self) -> None:
        self._stop_tunnel()
        self.tunnel_stop.clear()
        self.tunnel_connected = False
        self.backend_url_var.set("")
        self.tunnel_status_var.set("● Tunel HTTPS: Se conectează...")
        self.tunnel_lbl.configure(fg="#b45309")
        threading.Thread(target=self._run_tunnel_worker, daemon=True).start()

    def _stop_tunnel(self) -> None:
        self.tunnel_stop.set()
        if self.tunnel_proc is not None:
            try:
                self.tunnel_proc.terminate()
            except OSError:
                pass
            self.tunnel_proc = None

    def _find_cloudflared(self) -> str | None:
        local_bin = os.path.join(SCRIPT_DIR, "cloudflared.exe" if os.name == "nt" else "cloudflared")
        if os.path.exists(local_bin):
            return local_bin
        return shutil.which("cloudflared")

    def _run_tunnel_worker(self) -> None:
        cf_exe = self._find_cloudflared()
        ssh_exe = shutil.which("ssh")

        if cf_exe:
            cmd = [cf_exe, "tunnel", "--url", f"http://127.0.0.1:{PORT}"]
            tool_name = "Cloudflare Tunnel"
        elif ssh_exe:
            known_hosts = os.path.join(tempfile.gettempdir(), "fsp_known_hosts")
            key_path = ensure_temp_ssh_key()
            cmd = [
                ssh_exe,
                "-T",
                "-o", "BatchMode=yes",
                "-o", "ConnectTimeout=8",
                "-o", "StrictHostKeyChecking=no",
                "-o", f"UserKnownHostsFile={known_hosts}",
                "-o", "ServerAliveInterval=25",
                "-o", "ExitOnForwardFailure=yes",
            ]
            if key_path:
                cmd.extend(["-i", key_path])
            cmd.extend(["-R", f"80:127.0.0.1:{PORT}", "nokey@localhost.run"])
            tool_name = "localhost.run (SSH)"
        else:
            self.root.after(0, lambda: self._set_tunnel_failed("Lipsește ssh/cloudflared."))
            return

        self.root.after(0, lambda: self._append_log(f"Se pornește {tool_name}..."))
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)

        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=flags,
            )
            self.tunnel_proc = proc
        except OSError as exc:
            self.root.after(0, lambda: self._set_tunnel_failed(f"Eroare pornire tunel: {exc}"))
            return

        def watch_timeout() -> None:
            time.sleep(10)
            if not self.tunnel_connected and not self.tunnel_stop.is_set():
                self.root.after(
                    0,
                    lambda: self._append_log(
                        "Durează mult? Rețeaua poate bloca SSH (port 22). Instalează cloudflared: winget install Cloudflare.cloudflared"
                    ),
                )

        threading.Thread(target=watch_timeout, daemon=True).start()

        pattern = re.compile(r"https://[a-zA-Z0-9-]+\.(?:lhr\.life|localhost\.run|trycloudflare\.com)")
        if proc.stdout is not None:
            for line in iter(proc.stdout.readline, ""):
                if self.tunnel_stop.is_set():
                    break
                stripped = re.sub(r"\x1b\[[0-9;]*m", "", line).strip()
                if stripped and not self.tunnel_connected:
                    self.root.after(0, lambda msg=stripped[:110]: self._append_log(msg))

                match = pattern.search(stripped)
                if match:
                    found_url = match.group(0)
                    if "admin." in found_url or "www." in found_url:
                        continue
                    self.tunnel_connected = True
                    self.root.after(0, lambda u=found_url: self._set_tunnel_ready(u))

        if not self.tunnel_stop.is_set() and not self.tunnel_connected:
            self.root.after(0, lambda: self._set_tunnel_failed("Tunelul nu s-a putut conecta (vezi jurnalul de jos)."))

    def _set_tunnel_ready(self, url: str) -> None:
        self.backend_url_var.set(url)
        self.tunnel_status_var.set("● Tunel HTTPS: Conectat și gata de joc!")
        self.tunnel_lbl.configure(fg="#15803d")
        self._append_log(f"Tunel activ: {url}")

    def _set_tunnel_failed(self, reason: str) -> None:
        self.tunnel_status_var.set("● Tunel HTTPS: Eșuat (vezi detalii jos)")
        self.tunnel_lbl.configure(fg="#e11d48")
        self._append_log(reason)

    def open_game(self) -> None:
        if not self.github_url_var.get().strip():
            messagebox.showinfo(
                "Lipsește linkul GitHub",
                "Lipește linkul tău de GitHub Pages la pasul 1.",
            )
            return
        if not self.backend_url_var.get().strip():
            messagebox.showinfo("Așteaptă tunelul", "Tunelul HTTPS încă nu este conectat.")
            return
        url = self._build_full_game_url()
        if url:
            webbrowser.open(url)

    def copy_invite_link(self) -> None:
        url = self._build_full_game_url()
        if not url or not self.backend_url_var.get().strip():
            messagebox.showinfo(
                "Link incomplet",
                "Așteaptă conectarea tunelului HTTPS înainte să copiezi linkul.",
            )
            return
        self.root.clipboard_clear()
        self.root.clipboard_append(url)
        self.copy_btn_var.set("✓ Link copiat!")
        self.root.after(1600, lambda: self.copy_btn_var.set("📋 Copiază link pentru coleg"))

    def new_room(self) -> None:
        new_code = generate_room_code()
        self.room_var.set(new_code)
        self.players_var.set(f"Jucători în cameră ({new_code}): 0 / 2")
        self._append_log(f"Cameră nouă creată: {new_code}")

    def _on_close(self) -> None:
        self._stop_tunnel()
        if self.http_server is not None:
            self.http_server.shutdown()
            self.http_server.server_close()
        self.root.destroy()


def main() -> None:
    root = tk.Tk()
    ServerApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
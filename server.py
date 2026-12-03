# noinspection SpellCheckingInspection
from collections.abc import Callable
import ctypes
from dataclasses import dataclass, field
import json
import os
import socket
import socketserver
import sys
import threading
import tkinter as tk
from tkinter import messagebox, ttk
from typing import Any
from urllib.parse import parse_qs, urlparse
import webbrowser

PORTS_TO_TRY = [5500, 5000, 8888, 9000, 3000]
STATIC_FILES: dict[str, tuple[str, str]] = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
}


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
class GameState:
    players: dict[str, Player] = field(default_factory=dict)
    order: list[str] = field(default_factory=list)
    turn_idx: int = 0
    p1_solved: bool = False
    winner: str | None = None


def find_base_dir() -> str | None:
    roots: list[str] = [os.path.dirname(os.path.abspath(__file__)), os.getcwd()]
    for root in roots:
        if os.path.exists(os.path.join(root, "index.html")):
            return root
        for current, dirs, files in os.walk(root):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d != "__pycache__"]
            if "index.html" in files:
                return current
    return None


BASE_DIR = find_base_dir()
lock = threading.Lock()
game = GameState()
on_state_changed: Callable[[], None] | None = None


def notify_ui() -> None:
    if on_state_changed is not None:
        on_state_changed()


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


def get_local_ips() -> list[str]:
    found: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            primary = str(s.getsockname()[0])
            if primary and not primary.startswith("127."):
                found.append(primary)
    except OSError:
        pass

    try:
        _, _, host_ips = socket.gethostbyname_ex(socket.gethostname())
        for addr in host_ips:
            if not addr.startswith("127.") and not addr.startswith("169.254.") and addr not in found:
                found.append(addr)
    except OSError:
        pass

    # Prioritizează IP-urile standard Wi-Fi / LAN (192.168.x.x)
    found.sort(key=lambda ip: (0 if ip.startswith("192.168.") else 1, ip))
    return found or ["127.0.0.1"]


class ReusableTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = False
    daemon_threads = True


class SimpleHttpHandler(socketserver.StreamRequestHandler):
    def _write_response(self, status: int, status_text: str, mime: str, body: bytes) -> None:
        header = (
            f"HTTP/1.1 {status} {status_text}\r\n"
            f"Content-Type: {mime}\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"Cache-Control: no-store\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("utf-8")
        try:
            self.wfile.write(header + body)
            self.wfile.flush()
        except OSError:
            pass

    def _write_json(self, payload: dict[str, Any], status: int = 200) -> None:
        text = "OK" if status == 200 else "Bad Request"
        self._write_response(status, text, "application/json; charset=utf-8", json.dumps(payload).encode("utf-8"))

    def handle(self) -> None:
        try:
            request_line = self.rfile.readline(4096).decode("utf-8", errors="replace").strip()
        except OSError:
            return

        if not request_line:
            return

        parts = request_line.split()
        if len(parts) < 2:
            return

        method, raw_target = parts[0].upper(), parts[1]
        headers: dict[str, str] = {}

        while True:
            line = self.rfile.readline(4096).decode("utf-8", errors="replace")
            if not line or line in ("\r\n", "\n"):
                break
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        raw_len = headers.get("content-length", "0")
        content_length = int(raw_len) if raw_len.isdigit() else 0
        body_bytes = self.rfile.read(content_length) if content_length > 0 else b""

        parsed = urlparse(raw_target)
        if method == "GET":
            self._handle_get(parsed.path, parsed.query)
        elif method == "POST":
            self._handle_post(parsed.path, body_bytes)
        else:
            self._write_response(405, "Method Not Allowed", "text/plain; charset=utf-8", b"Method Not Allowed")

    def _handle_get(self, path: str, query: str) -> None:
        if path in STATIC_FILES:
            if not BASE_DIR:
                self._write_response(
                    404,
                    "Not Found",
                    "text/plain; charset=utf-8",
                    b"Nu am gasit index.html in folderul proiectului.",
                )
                return

            filename, mime = STATIC_FILES[path]
            filepath = os.path.join(BASE_DIR, filename)
            if not os.path.exists(filepath):
                self._write_response(404, "Not Found", "text/plain; charset=utf-8", f"Lipseste: {filepath}".encode("utf-8"))
                return

            with open(filepath, "rb") as f:
                self._write_response(200, "OK", mime, f.read())
            return

        if path == "/api/state":
            pid_list = parse_qs(query).get("player_id", [""])
            pid = pid_list[0] if pid_list else ""

            with lock:
                if pid not in game.players:
                    self._write_json({"joined": False})
                    return

                me = game.players[pid]
                opp: Player | None = None
                for other_id in game.order:
                    if other_id != pid:
                        opp = game.players.get(other_id)
                        break

                opponent_payload: dict[str, Any] | None = None
                if opp is not None:
                    opponent_payload = {
                        "name": opp.name,
                        "guesses": [{"guess": g.guess, "p": g.p, "f": g.f} for g in opp.guesses],
                        "secret": opp.secret if game.winner else None,
                    }

                self._write_json({
                    "joined": True,
                    "me": {
                        "name": me.name,
                        "guesses": [{"guess": g.guess, "p": g.p, "f": g.f} for g in me.guesses],
                    },
                    "opponent": opponent_payload,
                    "is_my_turn": (
                        len(game.order) == 2
                        and game.winner is None
                        and game.order[game.turn_idx] == pid
                    ),
                    "p1_solved": game.p1_solved,
                    "winner": game.winner,
                })
            return

        self._write_response(404, "Not Found", "text/plain; charset=utf-8", b"Not Found")

    def _handle_post(self, path: str, body_bytes: bytes) -> None:
        global game
        data: dict[str, Any] = {}
        if body_bytes:
            try:
                loaded: Any = json.loads(body_bytes.decode("utf-8"))
                if isinstance(loaded, dict):
                    data = {str(k): v for k, v in loaded.items()}
            except json.JSONDecodeError:
                self._write_json({"error": "Date invalide."}, 400)
                return

        if path == "/api/join":
            pid = str(data.get("player_id", ""))
            name = str(data.get("name") or "Jucător").strip()[:18]
            secret = str(data.get("secret", "")).strip()

            if not is_valid_code(secret):
                self._write_json({"error": "Cod invalid: 4 cifre unice, fără 0 la început."}, 400)
                return

            with lock:
                if pid not in game.players and len(game.order) >= 2:
                    self._write_json({"error": "Camera este plină (2/2)."}, 400)
                    return
                if pid not in game.players:
                    game.order.append(pid)
                game.players[pid] = Player(name=name, secret=secret)

            notify_ui()
            self._write_json({"ok": True})
            return

        if path == "/api/guess":
            pid = str(data.get("player_id", ""))
            guess = str(data.get("guess", "")).strip()

            if not is_valid_code(guess):
                self._write_json({"error": "Număr invalid: 4 cifre diferite, fără 0 la început."}, 400)
                return

            with lock:
                if len(game.order) < 2 or game.winner is not None or game.order[game.turn_idx] != pid:
                    self._write_json({"error": "Mutare nepermisă acum."}, 400)
                    return

                opp_id = game.order[1 - game.turn_idx]
                p, f = calc_pf(game.players[opp_id].secret, guess)
                game.players[pid].guesses.append(GuessEntry(guess=guess, p=p, f=f))

                if game.turn_idx == 0:
                    if p == 4:
                        game.p1_solved = True
                    game.turn_idx = 1
                else:
                    if game.p1_solved and p == 4:
                        game.winner = "draw"
                    elif game.p1_solved:
                        game.winner = game.order[0]
                    elif p == 4:
                        game.winner = pid
                    else:
                        game.turn_idx = 0

            notify_ui()
            self._write_json({"ok": True})
            return

        if path == "/api/reset":
            with lock:
                game = GameState()
            notify_ui()
            self._write_json({"ok": True})
            return

        self._write_response(404, "Not Found", "text/plain; charset=utf-8", b"Not Found")


class ServerGuiApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.root.title("♡ F sau Punct — Server")
        self.root.geometry("430x380")
        self.root.resizable(False, False)
        self.root.configure(bg="#fff5f8")

        self.server: ReusableTCPServer | None = None
        self.active_port: int | None = None
        self.ips = get_local_ips()

        self.status_var = tk.StringVar(value="● Server oprit")
        self.players_var = tk.StringVar(value="Jucători conectați: 0 / 2")
        self.selected_ip_var = tk.StringVar(value=self.ips[0])
        self.friend_link_var = tk.StringVar(value="Pornește serverul pentru link")
        self.copy_btn_var = tk.StringVar(value="📋 Copiază link coleg")

        self._build_ui()
        self.root.protocol("WM_DELETE_WINDOW", self._on_close)

        global on_state_changed
        on_state_changed = lambda: self.root.after(0, self.refresh_status)

        self.start_server()

    def _build_ui(self) -> None:
        header = tk.Label(
            self.root,
            text="♡ F sau Punct — Server Local ♡",
            font=("Segoe UI", 14, "bold"),
            bg="#fff5f8",
            fg="#e64980",
        )
        header.pack(pady=(16, 8))

        card = tk.Frame(self.root, bg="#ffffff", highlightbackground="#f8cfe0", highlightthickness=2)
        card.pack(fill="both", expand=True, padx=18, pady=(0, 16))

        self.status_lbl = tk.Label(
            card,
            textvariable=self.status_var,
            font=("Segoe UI", 10, "bold"),
            bg="#ffffff",
            fg="#15803d",
        )
        self.status_lbl.pack(pady=(14, 2))

        tk.Label(
            card,
            textvariable=self.players_var,
            font=("Segoe UI", 10),
            bg="#ffffff",
            fg="#4a334d",
        ).pack(pady=(0, 12))

        # Selector IP retea
        ip_frame = tk.Frame(card, bg="#ffffff")
        ip_frame.pack(fill="x", padx=16)

        tk.Label(
            ip_frame,
            text="Rețea / IP:",
            font=("Segoe UI", 9, "bold"),
            bg="#ffffff",
            fg="#8f7293",
        ).pack(side="left")

        ip_combo = ttk.Combobox(
            ip_frame,
            textvariable=self.selected_ip_var,
            values=self.ips,
            state="readonly",
            width=18,
        )
        ip_combo.pack(side="right")
        ip_combo.bind("<<ComboboxSelected>>", lambda _e: self._update_link_label())

        # Caseta cu linkul pentru coleg
        link_entry = tk.Entry(
            card,
            textvariable=self.friend_link_var,
            font=("Consolas", 11, "bold"),
            justify="center",
            readonlybackground="#ffe4ef",
            fg="#e64980",
            relief="flat",
            state="readonly",
        )
        link_entry.pack(fill="x", padx=16, pady=(10, 10), ipady=6)

        # Butoane principale
        btn_row1 = tk.Frame(card, bg="#ffffff")
        btn_row1.pack(fill="x", padx=16, pady=4)

        tk.Button(
            btn_row1,
            text="🌐 Deschide jocul (Tu)",
            font=("Segoe UI", 9, "bold"),
            bg="#ff6b9d",
            fg="#ffffff",
            activebackground="#e64980",
            activeforeground="#ffffff",
            relief="flat",
            cursor="hand2",
            command=self.open_browser,
        ).pack(side="left", expand=True, fill="x", padx=(0, 4), ipady=5)

        tk.Button(
            btn_row1,
            textvariable=self.copy_btn_var,
            font=("Segoe UI", 9, "bold"),
            bg="#f1ebff",
            fg="#6d4ec4",
            activebackground="#e2d6ff",
            relief="flat",
            cursor="hand2",
            command=self.copy_friend_link,
        ).pack(side="right", expand=True, fill="x", padx=(4, 0), ipady=5)

        # Butoane secundare
        btn_row2 = tk.Frame(card, bg="#ffffff")
        btn_row2.pack(fill="x", padx=16, pady=4)

        self.toggle_btn = tk.Button(
            btn_row2,
            text="■ Oprește server",
            font=("Segoe UI", 9),
            bg="#f8fafc",
            fg="#4a334d",
            relief="groove",
            cursor="hand2",
            command=self.toggle_server,
        )
        self.toggle_btn.pack(side="left", expand=True, fill="x", padx=(0, 4), ipady=4)

        tk.Button(
            btn_row2,
            text="↻ Resetează runda",
            font=("Segoe UI", 9),
            bg="#f8fafc",
            fg="#4a334d",
            relief="groove",
            cursor="hand2",
            command=self.reset_match,
        ).pack(side="right", expand=True, fill="x", padx=(4, 0), ipady=4)

        # Buton Firewall Windows
        tk.Button(
            card,
            text="🛡️ Deblochează în Windows Firewall (dacă nu se conectează colegul)",
            font=("Segoe UI", 8, "bold"),
            bg="#fef3c7",
            fg="#b45309",
            activebackground="#fde68a",
            relief="flat",
            cursor="hand2",
            command=self.allow_firewall,
        ).pack(fill="x", padx=16, pady=(8, 12), ipady=4)

        if not BASE_DIR:
            messagebox.showwarning(
                "Fișiere lipsă",
                "Nu am găsit index.html!\nPune index.html, style.css și app.js în același folder cu server.py.",
            )

    def _update_link_label(self) -> None:
        if self.active_port is None:
            self.friend_link_var.set("Server oprit")
        else:
            # noinspection HttpUrlsUsage
            self.friend_link_var.set(f"http://{self.selected_ip_var.get()}:{self.active_port}")

    def start_server(self) -> None:
        if self.server is not None:
            return

        for port in PORTS_TO_TRY:
            try:
                srv = ReusableTCPServer(("0.0.0.0", port), SimpleHttpHandler)
                self.server = srv
                self.active_port = port
                threading.Thread(target=srv.serve_forever, daemon=True).start()
                break
            except OSError:
                continue

        if self.server is None or self.active_port is None:
            self.status_var.set("● Eroare: niciun port liber")
            self.status_lbl.configure(fg="#e11d48")
            return

        self.status_var.set(f"● Server activ pe portul {self.active_port}")
        self.status_lbl.configure(fg="#15803d")
        self.toggle_btn.configure(text="■ Oprește server")
        self._update_link_label()
        self.refresh_status()

    def stop_server(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.server = None
            self.active_port = None
        self.status_var.set("● Server oprit")
        self.status_lbl.configure(fg="#e11d48")
        self.toggle_btn.configure(text="▶ Pornește server")
        self._update_link_label()

    def toggle_server(self) -> None:
        if self.server is None:
            self.start_server()
        else:
            self.stop_server()

    def open_browser(self) -> None:
        if self.active_port is None:
            self.start_server()
        if self.active_port is not None:
            # noinspection HttpUrlsUsage
            webbrowser.open(f"http://127.0.0.1:{self.active_port}")

    def copy_friend_link(self) -> None:
        link = self.friend_link_var.get()
        if not link.startswith("http"):
            return
        self.root.clipboard_clear()
        self.root.clipboard_append(link)
        self.copy_btn_var.set("✓ Copiat!")
        self.root.after(1500, lambda: self.copy_btn_var.set("📋 Copiază link coleg"))

    def reset_match(self) -> None:
        global game
        with lock:
            game = GameState()
        self.refresh_status()

    def refresh_status(self) -> None:
        with lock:
            count = len(game.order)
            if game.winner:
                state_text = " (Rundă terminată)"
            elif count == 2:
                state_text = " (În desfășurare)"
            else:
                state_text = ""
            self.players_var.set(f"Jucători conectați: {count} / 2{state_text}")

    def allow_firewall(self) -> None:
        windll = getattr(ctypes, "windll", None)
        if windll is None:
            messagebox.showinfo("Info", "Această opțiune este doar pentru Windows.")
            return

        exe = sys.executable
        params = (
            f'advfirewall firewall add rule name="F sau Punct Python" '
            f'dir=in action=allow program="{exe}" enable=yes'
        )
        windll.shell32.ShellExecuteW(None, "runas", "netsh", params, None, 0)

    def _on_close(self) -> None:
        self.stop_server()
        self.root.destroy()


def main() -> None:
    root = tk.Tk()
    ServerGuiApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
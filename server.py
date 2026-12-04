# noinspection SpellCheckingInspection
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import threading
import time
from typing import Any
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("PORT", "8000"))
ROOM_TTL_SECONDS = 1800  # Șterge automat sălile inactive după 30 de minute


@dataclass
class GuessEntry:
    guess: str
    p: int
    f: int


@dataclass
class Player:
    name: str
    secret: str
    wins: int = 0
    guesses: list[GuessEntry] = field(default_factory=list)


@dataclass
class RoomState:
    room_id: str
    label: str
    players: dict[str, Player] = field(default_factory=dict)
    order: list[str] = field(default_factory=list)
    round_num: int = 1
    turn_idx: int = 0
    starter_solved: bool = False
    draws: int = 0
    winner: str | None = None
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)


lock = threading.Lock()
rooms: dict[str, RoomState] = {}
room_counter = 0


def sanitize_room(raw: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "", raw)[:20]


def sanitize_name(raw: Any) -> str:
    cleaned = str(raw or "").strip()[:18]
    return cleaned or "Jucător"


def cleanup_rooms_unlocked() -> None:
    now = time.time()
    expired = [
        rid
        for rid, r in rooms.items()
        if (now - r.updated_at > ROOM_TTL_SECONDS) or len(r.order) == 0
    ]
    for rid in expired:
        del rooms[rid]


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

        if parsed.path == "/api/rooms":
            now = time.time()
            with lock:
                cleanup_rooms_unlocked()
                room_list: list[dict[str, Any]] = []
                for r in rooms.values():
                    count = len(r.order)
                    has_space = count < 2 and r.winner is None
                    names = [r.players[pid].name for pid in r.order if pid in r.players]
                    if r.winner is not None:
                        status = "finished"
                    elif count < 2:
                        status = "waiting"
                    else:
                        status = "playing"

                    room_list.append({
                        "room": r.room_id,
                        "label": r.label,
                        "players": count,
                        "max_players": 2,
                        "player_names": names,
                        "has_space": has_space,
                        "status": status,
                        "age_sec": max(0, int(now - r.created_at)),
                    })

                room_list.sort(key=lambda item: (0 if item["has_space"] else 1, item["age_sec"]))

            self._json({"rooms": room_list})
            return

        if parsed.path == "/api/state":
            qs = parse_qs(parsed.query)
            room_id = sanitize_room((qs.get("room") or [""])[0])
            pid = (qs.get("player_id") or [""])[0]

            with lock:
                cleanup_rooms_unlocked()
                room = rooms.get(room_id)
                if room is None or pid not in room.players:
                    self._json({"joined": False, "room": room_id})
                    return

                room.updated_at = time.time()
                me = room.players[pid]
                opp: Player | None = None
                for other_id in room.order:
                    if other_id != pid:
                        opp = room.players.get(other_id)
                        break

                both_ready = (
                    len(room.order) == 2
                    and opp is not None
                    and bool(me.secret)
                    and bool(opp.secret)
                )

                opponent_payload: dict[str, Any] | None = None
                if opp is not None:
                    opponent_payload = {
                        "name": opp.name,
                        "wins": opp.wins,
                        "ready": bool(opp.secret),
                        "guesses": [{"guess": g.guess, "p": g.p, "f": g.f} for g in opp.guesses],
                        "secret": opp.secret if room.winner else None,
                    }

                self._json({
                    "joined": True,
                    "needs_secret": not bool(me.secret),
                    "room": room.room_id,
                    "label": room.label,
                    "round": room.round_num,
                    "draws": room.draws,
                    "me": {
                        "name": me.name,
                        "wins": me.wins,
                        "guesses": [{"guess": g.guess, "p": g.p, "f": g.f} for g in me.guesses],
                    },
                    "opponent": opponent_payload,
                    "is_my_turn": (
                        both_ready
                        and room.winner is None
                        and room.order[room.turn_idx] == pid
                    ),
                    "starter_solved": room.starter_solved,
                    "winner": room.winner,
                })
            return

        self._json({"error": "Endpoint inexistent."}, 404)

    # noinspection PyPep8Naming
    def do_POST(self) -> None:
        global room_counter
        data = self._read_json()
        pid = str(data.get("player_id", "")).strip()

        if self.path == "/api/create":
            name = sanitize_name(data.get("name"))
            secret = str(data.get("secret", "")).strip()

            if not is_valid_code(secret):
                self._json({"error": "Cod invalid: 4 cifre unice, fără 0 la început."}, 400)
                return

            with lock:
                cleanup_rooms_unlocked()
                room_counter += 1
                room_id = f"sala-{room_counter}"
                label = f"Sala #{room_counter}"
                room = RoomState(room_id=room_id, label=label)
                room.order.append(pid)
                room.players[pid] = Player(name=name, secret=secret)
                rooms[room_id] = room

            self._json({"ok": True, "room": room_id, "label": label})
            return

        if self.path == "/api/join":
            room_id = sanitize_room(str(data.get("room", "")))
            name = sanitize_name(data.get("name"))
            secret = str(data.get("secret", "")).strip()

            if not is_valid_code(secret):
                self._json({"error": "Cod invalid: 4 cifre unice, fără 0 la început."}, 400)
                return

            with lock:
                cleanup_rooms_unlocked()
                room = rooms.get(room_id)
                if room is None:
                    self._json({"error": "Sala nu mai există. Alege altă sală sau creează una nouă."}, 404)
                    return

                if pid in room.players:
                    # Jucătorul își setează noul cod secret pentru runda următoare
                    existing = room.players[pid]
                    existing.name = name
                    existing.secret = secret
                    existing.guesses = []
                else:
                    if len(room.order) >= 2:
                        self._json({"error": "Sala este deja plină (2/2)."}, 400)
                        return
                    room.order.append(pid)
                    room.players[pid] = Player(name=name, secret=secret)

                room.updated_at = time.time()
                label = room.label

            self._json({"ok": True, "room": room_id, "label": label})
            return

        if self.path == "/api/guess":
            room_id = sanitize_room(str(data.get("room", "")))
            guess = str(data.get("guess", "")).strip()

            if not is_valid_code(guess):
                self._json({"error": "Număr invalid: 4 cifre diferite, fără 0 la început."}, 400)
                return

            with lock:
                room = rooms.get(room_id)
                if room is None or len(room.order) < 2 or room.winner is not None or room.order[room.turn_idx] != pid:
                    self._json({"error": "Mutare nepermisă acum."}, 400)
                    return

                opp_id = room.order[1 - room.turn_idx]
                opp_player = room.players.get(opp_id)
                if opp_player is None or not opp_player.secret or not room.players[pid].secret:
                    self._json({"error": "Ambii jucători trebuie să își aleagă codul mai întâi."}, 400)
                    return

                p, f = calc_pf(opp_player.secret, guess)
                room.players[pid].guesses.append(GuessEntry(guess=guess, p=p, f=f))
                room.updated_at = time.time()

                starter_idx = (room.round_num - 1) % len(room.order)
                second_idx = 1 - starter_idx

                if room.turn_idx == starter_idx:
                    if p == 4:
                        room.starter_solved = True
                    room.turn_idx = second_idx
                else:
                    if room.starter_solved and p == 4:
                        room.winner = "draw"
                        room.draws += 1
                    elif room.starter_solved:
                        win_pid = room.order[starter_idx]
                        room.winner = win_pid
                        room.players[win_pid].wins += 1
                    elif p == 4:
                        room.winner = pid
                        room.players[pid].wins += 1
                    else:
                        room.turn_idx = starter_idx

            self._json({"ok": True})
            return

        if self.path == "/api/rematch":
            room_id = sanitize_room(str(data.get("room", "")))
            with lock:
                room = rooms.get(room_id)
                if room is None:
                    self._json({"error": "Sala nu mai există."}, 404)
                    return

                room.round_num += 1
                room.turn_idx = (room.round_num - 1) % max(1, len(room.order))
                room.starter_solved = False
                room.winner = None
                room.updated_at = time.time()
                for player in room.players.values():
                    player.secret = ""
                    player.guesses = []

            self._json({"ok": True})
            return

        if self.path in ("/api/leave", "/api/reset"):
            room_id = sanitize_room(str(data.get("room", "")))
            with lock:
                room = rooms.get(room_id)
                if room is not None:
                    if pid in room.players:
                        del room.players[pid]
                    if pid in room.order:
                        room.order.remove(pid)
                    if len(room.order) == 0:
                        del rooms[room_id]
                    else:
                        room.turn_idx = 0
                        room.starter_solved = False
                        room.winner = None
                        for player in room.players.values():
                            player.guesses = []
            self._json({"ok": True})
            return

        self._json({"error": "Endpoint inexistent."}, 404)


def main() -> None:
    server = ThreadingHTTPServer(("0.0.0.0", PORT), GameApiHandler)
    print(f"Server F sau Punct pornit pe portul {PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()
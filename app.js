let playerId = sessionStorage.getItem("fsp_pid");
if (!playerId) {
  playerId = "p_" + Math.random().toString(36).slice(2, 10);
  sessionStorage.setItem("fsp_pid", playerId);
}

let mySecret = sessionStorage.getItem("fsp_secret") || "";
let secretVisible = false;
let prevMyCount = 0;
let prevOppCount = 0;
let prevTurn = false;
let winnerShown = false;

const setupView = document.getElementById("setup-view");
const gameView = document.getElementById("game-view");

// Helper pentru grupuri de 4 casute PIN
function createPinController(containerId, hintId, defaultHint, onSubmit, onValidChange) {
  const group = document.getElementById(containerId);
  const boxes = Array.from(group.querySelectorAll(".pin-box"));
  const hintEl = document.getElementById(hintId);

  function getValue() {
    return boxes.map((b) => b.value).join("");
  }

  function validate() {
    const val = getValue();
    boxes.forEach((b) => {
      b.classList.remove("error-box", "valid-box");
      b.classList.toggle("filled", b.value !== "");
    });

    if (val.length === 0) {
      hintEl.textContent = defaultHint;
      hintEl.className = "live-hint";
      onValidChange?.(false);
      return false;
    }

    if (boxes[0].value === "0") {
      boxes[0].classList.add("error-box");
      hintEl.textContent = "Prima cifră nu poate fi 0";
      hintEl.className = "live-hint error";
      onValidChange?.(false);
      return false;
    }

    // Verifica duplicate
    const seen = {};
    let hasDup = false;
    boxes.forEach((b, idx) => {
      if (!b.value) return;
      if (seen[b.value] !== undefined) {
        hasDup = true;
        b.classList.add("error-box");
        boxes[seen[b.value]].classList.add("error-box");
      } else {
        seen[b.value] = idx;
      }
    });

    if (hasDup) {
      hintEl.textContent = "Cifrele trebuie să fie diferite";
      hintEl.className = "live-hint error";
      onValidChange?.(false);
      return false;
    }

    if (val.length < 4) {
      hintEl.textContent = `Mai alege ${4 - val.length} ${4 - val.length === 1 ? "cifră" : "cifre"}`;
      hintEl.className = "live-hint";
      onValidChange?.(false);
      return false;
    }

    boxes.forEach((b) => b.classList.add("valid-box"));
    hintEl.textContent = "Număr valid ✦";
    hintEl.className = "live-hint ok";
    onValidChange?.(true);
    return true;
  }

  function setValue(code, animate = true) {
    boxes.forEach((b, i) => {
      b.value = code[i] || "";
      if (animate && b.value) {
        b.classList.remove("pop");
        void b.offsetWidth;
        b.classList.add("pop");
      }
    });
    validate();
  }

  function clear() {
    boxes.forEach((b) => {
      b.value = "";
      b.classList.remove("filled", "error-box", "valid-box", "pop");
    });
    hintEl.textContent = defaultHint;
    hintEl.className = "live-hint";
    onValidChange?.(false);
  }

  function triggerShake(msg) {
    if (msg) {
      hintEl.textContent = msg;
      hintEl.className = "live-hint error";
    }
    group.classList.remove("shake");
    void group.offsetWidth;
    group.classList.add("shake");
  }

  function setDisabled(disabled) {
    boxes.forEach((b) => (b.disabled = disabled));
  }

  function focusFirst() {
    const empty = boxes.find((b) => !b.value) || boxes[0];
    empty.focus();
  }

  boxes.forEach((box, idx) => {
    box.addEventListener("input", (e) => {
      const digits = box.value.replace(/\D/g, "");
      if (!digits) {
        box.value = "";
        validate();
        return;
      }

      // Daca s-a dat paste la mai multe cifre
      if (digits.length > 1) {
        for (let i = 0; i < 4 && i < digits.length; i++) {
          boxes[i].value = digits[i];
        }
        const nextIdx = Math.min(digits.length, 3);
        boxes[nextIdx].focus();
        validate();
        return;
      }

      box.value = digits;
      box.classList.remove("pop");
      void box.offsetWidth;
      box.classList.add("pop");

      validate();
      if (idx < 3) {
        boxes[idx + 1].focus();
      }
    });

    box.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !box.value && idx > 0) {
        boxes[idx - 1].value = "";
        boxes[idx - 1].focus();
        validate();
      } else if (e.key === "ArrowLeft" && idx > 0) {
        boxes[idx - 1].focus();
      } else if (e.key === "ArrowRight" && idx < 3) {
        boxes[idx + 1].focus();
      } else if (e.key === "Enter") {
        if (validate()) {
          onSubmit();
        } else {
          triggerShake();
        }
      }
    });

    box.addEventListener("focus", () => box.select());
  });

  return { getValue, setValue, clear, validate, triggerShake, setDisabled, focusFirst };
}

const btnJoin = document.getElementById("btn-join");
const btnGuess = document.getElementById("btn-guess");

const secretPin = createPinController(
  "secret-boxes",
  "secret-hint",
  "4 cifre diferite • fără 0 la început",
  () => joinGame(),
  (isValid) => {
    btnJoin.disabled = !isValid;
  }
);

const guessPin = createPinController(
  "guess-boxes",
  "guess-hint",
  "",
  () => sendGuess(),
  (isValid) => {
    btnGuess.disabled = !isValid;
  }
);

// Blocnotes 0-9
const digitPad = document.getElementById("digit-pad");
for (let d = 0; d <= 9; d++) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "digit-btn";
  btn.textContent = d;
  btn.dataset.state = "0";
  btn.addEventListener("click", () => {
    const next = (Number(btn.dataset.state) + 1) % 4;
    btn.dataset.state = String(next);
    btn.className = "digit-btn" + (next ? ` state-${next}` : "");
  });
  digitPad.appendChild(btn);
}

function clearNotes() {
  document.querySelectorAll(".digit-btn").forEach((b) => {
    b.dataset.state = "0";
    b.className = "digit-btn";
  });
  document.querySelectorAll(".pos-box").forEach((inp) => (inp.value = ""));
}

function generateRandomCode() {
  const first = "123456789"[Math.floor(Math.random() * 9)];
  const rest = "0123456789".split("").filter((c) => c !== first);
  rest.sort(() => Math.random() - 0.5);
  secretPin.setValue(first + rest.slice(0, 3).join(""), true);
}

function launchConfetti() {
  const layer = document.getElementById("confetti-layer");
  layer.innerHTML = "";
  const symbols = ["♡", "✿", "✦", "✧", "🌸", "✨"];
  const colors = ["#ff6b9d", "#9b7ede", "#22c55e", "#f59e0b", "#38bdf8"];

  for (let i = 0; i < 34; i++) {
    const el = document.createElement("span");
    el.className = "confetti-piece";
    el.textContent = symbols[i % symbols.length];
    el.style.left = `${Math.random() * 100}%`;
    el.style.color = colors[i % colors.length];
    el.style.fontSize = `${0.9 + Math.random() * 0.8}rem`;
    el.style.animationDuration = `${2.2 + Math.random() * 1.8}s`;
    el.style.animationDelay = `${Math.random() * 0.5}s`;
    layer.appendChild(el);
  }
  setTimeout(() => (layer.innerHTML = ""), 4500);
}

async function joinGame() {
  if (!secretPin.validate()) {
    secretPin.triggerShake();
    return;
  }
  const secret = secretPin.getValue();

  const res = await fetch("/api/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ player_id: playerId, name: "Jucător", secret }),
  });
  const data = await res.json();

  if (!res.ok) {
    secretPin.triggerShake(data.error || "Eroare la conectare.");
    return;
  }

  mySecret = secret;
  sessionStorage.setItem("fsp_secret", secret);
  setupView.classList.add("hidden");
  gameView.classList.remove("hidden");
  pollState();
}

async function sendGuess() {
  if (!guessPin.validate()) {
    guessPin.triggerShake();
    return;
  }
  const guess = guessPin.getValue();
  btnGuess.disabled = true;

  const res = await fetch("/api/guess", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ player_id: playerId, guess }),
  });
  const data = await res.json();

  if (!res.ok) {
    guessPin.triggerShake(data.error || "Număr invalid.");
    return;
  }

  guessPin.clear();
  pollState();
}

async function resetGame() {
  await fetch("/api/reset", { method: "POST" });
  returnToSetup();
}

function returnToSetup() {
  clearNotes();
  secretPin.clear();
  guessPin.clear();
  secretVisible = false;
  prevMyCount = 0;
  prevOppCount = 0;
  prevTurn = false;
  winnerShown = false;
  document.getElementById("my-secret").textContent = "••••";
  document.getElementById("winner-banner").classList.add("hidden");
  gameView.classList.add("hidden");
  setupView.classList.remove("hidden");
  secretPin.focusFirst();
}

function renderHistory(tbodyId, emptyId, rows, prevCount) {
  const tbody = document.getElementById(tbodyId);
  const emptyEl = document.getElementById(emptyId);

  emptyEl.classList.toggle("hidden", rows.length > 0);
  if (rows.length === prevCount) return;

  tbody.innerHTML = rows
    .map(
      (item, i) => `
      <tr class="${i >= prevCount ? "new-row" : ""}">
        <td>${i + 1}</td>
        <td><strong>${item.guess}</strong></td>
        <td><span class="pill-p">${item.p}P</span></td>
        <td><span class="pill-f">${item.f}F</span></td>
      </tr>`
    )
    .join("");
}

async function pollState() {
  try {
    const res = await fetch(`/api/state?player_id=${encodeURIComponent(playerId)}`);
    const st = await res.json();

    if (!st.joined) {
      if (!gameView.classList.contains("hidden")) {
        returnToSetup();
      }
      return;
    }

    setupView.classList.add("hidden");
    gameView.classList.remove("hidden");

    renderHistory("my-history", "my-empty", st.me.guesses, prevMyCount);
    prevMyCount = st.me.guesses.length;

    if (st.opponent) {
      renderHistory("opp-history", "opp-empty", st.opponent.guesses, prevOppCount);
      prevOppCount = st.opponent.guesses.length;
    } else {
      document.getElementById("opp-history").innerHTML = "";
      document.getElementById("opp-empty").classList.remove("hidden");
      prevOppCount = 0;
    }

    const badge = document.getElementById("turn-badge");
    const guessCard = document.getElementById("guess-card");
    const banner = document.getElementById("winner-banner");

    if (st.winner) {
      guessPin.setDisabled(true);
      btnGuess.disabled = true;
      guessCard.classList.remove("active-turn");
      badge.className = "badge turn";
      badge.textContent = "✧ Joc terminat ✧";

      if (!winnerShown) {
        winnerShown = true;
        banner.classList.remove("hidden");
        const heading = document.createElement("h3");

        if (st.winner === "draw") {
          heading.textContent = "Egalitate! Ambii ați ghicit din același număr de încercări (つ≧▽≦)つ";
          launchConfetti();
        } else if (st.winner === playerId) {
          heading.textContent = `Ai câștigat! Codul colegului era ${st.opponent.secret} (ﾉ◕ヮ◕)ﾉ*:･ﾟ✧`;
          launchConfetti();
        } else {
          heading.textContent = `Colegul a câștigat! Codul lui era ${st.opponent.secret} (｡•́︿•̀｡)`;
        }

        const replayBtn = document.createElement("button");
        replayBtn.className = "btn primary";
        replayBtn.textContent = "Joacă din nou ♡";
        replayBtn.addEventListener("click", resetGame);

        banner.innerHTML = "";
        banner.append(heading, replayBtn);
      }
    } else {
      winnerShown = false;
      banner.classList.add("hidden");

      if (!st.opponent) {
        badge.className = "badge wait";
        badge.textContent = "Așteptăm colegul... (･ω･)";
        guessPin.setDisabled(true);
        btnGuess.disabled = true;
        guessCard.classList.remove("active-turn");
        prevTurn = false;
      } else if (st.is_my_turn) {
        badge.className = "badge turn";
        badge.textContent = st.p1_solved
          ? "ULTIMA ȘANSĂ! Colegul a ghicit! (ง •̀_•́)ง"
          : "Rândul tău! ✿";
        guessPin.setDisabled(false);
        btnGuess.disabled = !guessPin.validate();
        guessCard.classList.add("active-turn");

        if (!prevTurn) {
          guessPin.focusFirst();
        }
        prevTurn = true;
      } else {
        badge.className = "badge wait";
        badge.textContent = "Mută colegul... ⏳";
        guessPin.setDisabled(true);
        btnGuess.disabled = true;
        guessCard.classList.remove("active-turn");
        prevTurn = false;
      }
    }
  } catch (_) {}
}

// Evenimente
document.getElementById("btn-random").addEventListener("click", generateRandomCode);
document.getElementById("btn-join").addEventListener("click", joinGame);
document.getElementById("btn-guess").addEventListener("click", sendGuess);
document.getElementById("btn-reset").addEventListener("click", resetGame);
document.getElementById("btn-clear-notes").addEventListener("click", clearNotes);

document.getElementById("btn-toggle-secret").addEventListener("click", () => {
  secretVisible = !secretVisible;
  document.getElementById("my-secret").textContent = secretVisible ? mySecret : "••••";
});

secretPin.focusFirst();
pollState();
setInterval(pollState, 700);
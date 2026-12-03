// Replace with your live HTTPS backend URL (e.g. from Render or Koyeb):
const API_BASE = "https://NUMELE-SERVERULUI-TAU.onrender.com".replace(/\/+$/, "");

const urlParams = new URLSearchParams(window.location.search);
let roomId = urlParams.get("room");
if (!roomId) {
  roomId = Math.random().toString(36).substring(2, 6).toUpperCase();
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("room", roomId);
  window.history.replaceState(null, "", nextUrl.toString());
}

const pidKey = `fsp_pid_${roomId}`;
const secretKey = `fsp_secret_${roomId}`;

let playerId = sessionStorage.getItem(pidKey);
if (!playerId) {
  playerId = "p_" + Math.random().toString(36).slice(2, 10);
  sessionStorage.setItem(pidKey, playerId);
}

let mySecret = sessionStorage.getItem(secretKey) || "";
let secretVisible = false;
let prevMyCount = 0;
let prevOppCount = 0;
let prevTurn = false;
let winnerShown = false;
let pollTimer = null;

const setupView = document.getElementById("setup-view");
const gameView = document.getElementById("game-view");
const helpModal = document.getElementById("help-modal");

function checkApiConfig() {
  if (!API_BASE || API_BASE.includes("NUMELE-SERVERULUI-TAU")) {
    return "Configurează API_BASE în app.js cu linkul HTTPS al serverului Python.";
  }
  if (window.location.protocol === "https:" && API_BASE.startsWith("http://")) {
    return "Browserul blochează http:// pe GitHub Pages. Folosește un server cu https://.";
  }
  return null;
}

// Popup "?"
function openHelp() {
  helpModal.classList.remove("hidden");
}

function closeHelp() {
  helpModal.classList.add("hidden");
}

document.getElementById("btn-help").addEventListener("click", openHelp);
document.getElementById("btn-close-help").addEventListener("click", closeHelp);
helpModal.addEventListener("click", (e) => {
  if (e.target === helpModal) closeHelp();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !helpModal.classList.contains("hidden")) {
    closeHelp();
  }
});

function createPinController(containerId, hintId, onSubmit, onValidChange) {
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
      hintEl.textContent = "";
      onValidChange?.(false);
      return false;
    }

    if (boxes[0].value === "0") {
      boxes[0].classList.add("error-box");
      hintEl.textContent = "Prima cifră nu poate fi 0";
      onValidChange?.(false);
      return false;
    }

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
      onValidChange?.(false);
      return false;
    }

    hintEl.textContent = "";
    if (val.length < 4) {
      onValidChange?.(false);
      return false;
    }

    boxes.forEach((b) => b.classList.add("valid-box"));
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
    hintEl.textContent = "";
    onValidChange?.(false);
  }

  function triggerShake(msg) {
    if (msg) hintEl.textContent = msg;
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
    box.addEventListener("input", () => {
      const digits = box.value.replace(/\D/g, "");
      if (!digits) {
        box.value = "";
        validate();
        return;
      }

      if (digits.length > 1) {
        for (let i = 0; i < 4 && i < digits.length; i++) {
          boxes[i].value = digits[i];
        }
        boxes[Math.min(digits.length, 3)].focus();
        validate();
        return;
      }

      box.value = digits;
      box.classList.remove("pop");
      void box
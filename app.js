function initApp() {
  const $ = (id) => document.getElementById(id);
  const on = (id, event, handler) => {
    const el = $(id);
    if (el) el.addEventListener(event, handler);
  };

  const urlParams = new URLSearchParams(window.location.search);

  let apiBase = (urlParams.get("api") || localStorage.getItem("fsp_api_base") || "")
    .trim()
    .replace(/\/+$/, "");

  if (urlParams.get("api")) {
    localStorage.setItem("fsp_api_base", apiBase);
  }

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

  const setupView = $("setup-view");
  const gameView = $("game-view");
  const helpModal = $("help-modal");
  const btnJoin = $("btn-join");
  const btnGuess = $("btn-guess");
  const btnCopyLink = $("btn-copy-link");

  // Creează automat câmpul URL dacă lipsește din HTML
  let quickApiBox = $("quick-api-box");
  let quickApiInput = $("quick-api-input");
  if (!quickApiBox && setupView) {
    quickApiBox = document.createElement("div");
    quickApiBox.id = "quick-api-box";
    quickApiBox.className = "quick-api-box hidden";
    quickApiBox.innerHTML = `
      <input id="quick-api-input" type="url" placeholder="Lipește URL-ul HTTPS din server.py" />
      <button id="btn-quick-api" class="btn small secondary" type="button">OK</button>
    `;
    setupView.appendChild(quickApiBox);
    quickApiInput = $("quick-api-input");
  }

  const manualApiInput = $("manual-api-input");

  function isValidApiUrl(url) {
    return /^https?:\/\/[^/\s]+/i.test(url);
  }

  function syncApiInputs() {
    if (manualApiInput) manualApiInput.value = apiBase;
    if (quickApiInput) quickApiInput.value = apiBase;
    if (quickApiBox) quickApiBox.classList.toggle("hidden", isValidApiUrl(apiBase));
  }

  function setApiBase(newUrl) {
    apiBase = (newUrl || "").trim().replace(/\/+$/, "");
    if (apiBase) {
      localStorage.setItem("fsp_api_base", apiBase);
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set("api", apiBase);
      nextUrl.searchParams.set("room", roomId);
      window.history.replaceState(null, "", nextUrl.toString());
    }
    syncApiInputs();
  }

  syncApiInputs();

  // Popup "?"
  function openHelp() {
    if (manualApiInput) manualApiInput.value = apiBase;
    if (helpModal) helpModal.classList.remove("hidden");
  }

  function closeHelp() {
    if (helpModal) helpModal.classList.add("hidden");
  }

  on("btn-help", "click", openHelp);
  on("btn-close-help", "click", closeHelp);
  if (helpModal) {
    helpModal.addEventListener("click", (e) => {
      if (e.target === helpModal) closeHelp();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && helpModal && !helpModal.classList.contains("hidden")) {
      closeHelp();
    }
  });

  on("btn-quick-api", "click", () => {
    if (quickApiInput) setApiBase(quickApiInput.value);
    const hint = $("secret-hint");
    if (hint) hint.textContent = "";
  });

  on("btn-save-api", "click", () => {
    if (manualApiInput) setApiBase(manualApiInput.value);
    closeHelp();
  });

  // Controller pentru cele 4 căsuțe PIN
  function createPinController(containerId, hintId, onSubmit, onValidChange) {
    const group = $(containerId);
    const hintEl = $(hintId);
    if (!group) {
      return {
        getValue: () => "",
        setValue: () => {},
        clear: () => {},
        validate: () => false,
        triggerShake: () => {},
        setDisabled: () => {},
        focusFirst: () => {},
      };
    }

    const boxes = Array.from(group.querySelectorAll(".pin-box"));

    function setHint(text) {
      if (hintEl) hintEl.textContent = text;
    }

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
        setHint("");
        onValidChange?.(false);
        return false;
      }

      if (boxes[0].value === "0") {
        boxes[0].classList.add("error-box");
        setHint("Prima cifră nu poate fi 0");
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
        setHint("Cifrele trebuie să fie diferite");
        onValidChange?.(false);
        return false;
      }

      setHint("");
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
      setHint("");
      onValidChange?.(false);
    }

    function triggerShake(msg) {
      if (msg) setHint(msg);
      group.classList.remove("shake");
      void group.offsetWidth;
      group.classList.add("shake");
    }

    function setDisabled(disabled) {
      boxes.forEach((b) => (b.disabled = disabled));
    }

    function focusFirst() {
      const empty = boxes.find((b) => !b.value) || boxes[0];
      if (empty) empty.focus();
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
          if (validate()) onSubmit();
          else triggerShake();
        }
      });

      box.addEventListener("focus", () => box.select());
    });

    return { getValue, setValue, clear, validate, triggerShake, setDisabled, focusFirst };
  }

  const secretPin = createPinController(
    "secret-boxes",
    "secret-hint",
    () => joinGame(),
    (isValid) => {
      if (btnJoin) btnJoin.disabled = !isValid;
    }
  );

  const guessPin = createPinController(
    "guess-boxes",
    "guess-hint",
    () => sendGuess(),
    (isValid) => {
      if (btnGuess) btnGuess.disabled = !isValid;
    }
  );

  // Blocnotes 0-9
  const digitPad = $("digit-pad");
  if (digitPad) {
    digitPad.innerHTML = "";
    for (let d = 0; d <= 9; d++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "digit-btn";
      btn.textContent = String(d);
      btn.dataset.state = "0";
      btn.addEventListener("click", () => {
        const next = (Number(btn.dataset.state) + 1) % 4;
        btn.dataset.state = String(next);
        btn.className = "digit-btn" + (next ? ` state-${next}` : "");
      });
      digitPad.appendChild(btn);
    }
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
    const layer = $("confetti-layer");
    if (!layer) return;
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

  function getInviteUrl() {
    const invite = new URL(window.location.href);
    if (apiBase) invite.searchParams.set("api", apiBase);
    invite.searchParams.set("room", roomId);
    return invite.toString();
  }

  async function copyInviteLink() {
    const inviteUrl = getInviteUrl();
    try {
      await navigator.clipboard.writeText(inviteUrl);
      if (btnCopyLink) {
        btnCopyLink.textContent = "✓ Copiat!";
        setTimeout(() => (btnCopyLink.textContent = "🔗 Invită"), 1600);
      }
    } catch (_) {
      window.prompt("Copiază linkul pentru coleg:", inviteUrl);
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollState();
    pollTimer = setInterval(pollState, 850);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function postJsonWithTimeout(endpoint, bodyObj, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${apiBase}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });
      const text = await res.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch (_) {
        throw new Error(`Răspuns invalid de la server (${res.status})`);
      }
      return { res, data };
    } finally {
      clearTimeout(timer);
    }
  }

  async function joinGame() {
    if (!secretPin.validate()) {
      secretPin.triggerShake();
      return;
    }

    if (!isValidApiUrl(apiBase)) {
      if (quickApiBox) quickApiBox.classList.remove("hidden");
      secretPin.triggerShake("Lipește mai jos URL-ul HTTPS din server.py și apasă OK.");
      return;
    }

    if (window.location.protocol === "https:" && apiBase.startsWith("http://")) {
      secretPin.triggerShake("Folosește linkul HTTPS generat de server.py.");
      return;
    }

    const secret = secretPin.getValue();
    const hintEl = $("secret-hint");
    if (btnJoin) {
      btnJoin.disabled = true;
      btnJoin.textContent = "Se conectează...";
    }
    if (hintEl) hintEl.textContent = "";

    try {
      const { res, data } = await postJsonWithTimeout("/api/join", {
        room: roomId,
        player_id: playerId,
        name: "Jucător",
        secret,
      });

      if (btnJoin) btnJoin.textContent = "Confirmă ♡";
      if (!res.ok) {
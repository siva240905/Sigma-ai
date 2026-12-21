const phoneImg = document.getElementById('phoneImg');
const emptyState = document.getElementById('emptyState');
const streamPill = document.getElementById('streamPill');
const ctrlPill = document.getElementById('ctrlPill');
const stopBtn = document.getElementById('stopBtn');
const pcHintCode = document.getElementById('pcHintCode');
const typeForm = document.getElementById('typeForm');
const typeInput = document.getElementById('typeInput');
const bkspBtn = document.getElementById('bkspBtn');

pcHintCode.textContent = window.location.origin;

function sendInput(payload) {
  return fetch('/api/phone/input', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).catch(() => {});
}

function showRipple(clientX, clientY) {
  const el = document.createElement('div');
  el.className = 'ripple';
  el.style.left = `${clientX}px`;
  el.style.top = `${clientY}px`;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 380);
}

let drag = null;

phoneImg.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const rect = phoneImg.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  phoneImg.setPointerCapture(e.pointerId);
  drag = {
    id: e.pointerId,
    sx: e.clientX,
    sy: e.clientY,
    x1: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
    y1: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    t0: Date.now()
  };
});

phoneImg.addEventListener('pointerup', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  const rect = phoneImg.getBoundingClientRect();
  const x2 = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const y2 = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
  const dist = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
  showRipple(e.clientX, e.clientY);
  if (dist <= 12) {
    sendInput({ type: 'tap', x: x2, y: y2 });
  } else {
    const dur = Math.max(140, Math.min(800, Date.now() - drag.t0));
    sendInput({ type: 'swipe', x1: drag.x1, y1: drag.y1, x2, y2, durationMs: dur });
  }
  drag = null;
});

phoneImg.addEventListener('pointercancel', () => {
  drag = null;
});

document.querySelectorAll('.nav-bar .btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const act = btn.dataset.act;
    if (act) sendInput({ type: act });
  });
});

stopBtn.addEventListener('click', () => {
  sendInput({ type: 'stop' });
});

bkspBtn.addEventListener('click', () => {
  sendInput({ type: 'backspace' });
});

typeForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = typeInput.value;
  if (!text) return;
  typeInput.value = '';
  sendInput({ type: 'text', text });
});

function connectStream() {
  phoneImg.src = `/api/phone/screen-stream?t=${Date.now()}`;
}

phoneImg.addEventListener('load', () => {
  phoneImg.classList.add('visible');
  emptyState.style.display = 'none';
});

async function pollStatus() {
  try {
    const st = await fetch('/api/phone/mirror/status').then((r) => r.json());
    if (st.active) {
      streamPill.textContent = 'LIVE';
      streamPill.className = 'pill live';
      if (!phoneImg.classList.contains('visible')) {
        connectStream();
      }
    } else {
      streamPill.textContent = 'WAITING';
      streamPill.className = 'pill warn';
      phoneImg.classList.remove('visible');
      emptyState.style.display = 'flex';
    }
    if (st.accessibility) {
      ctrlPill.textContent = 'TOUCH READY';
      ctrlPill.className = 'pill live';
      ctrlPill.title = '';
    } else if (st.adbReady) {
      ctrlPill.textContent = 'ADB TOUCH';
      ctrlPill.className = 'pill live';
      ctrlPill.title = 'Controlling phone via ADB';
    } else {
      ctrlPill.textContent = 'VIEW ONLY';
      ctrlPill.className = 'pill warn';
      ctrlPill.title = 'Phone App info -> 3 dots -> Allow restricted settings -> Accessibility -> Sigma Remote Control';
    }
  } catch {}
}

connectStream();
pollStatus();
setInterval(pollStatus, 1800);

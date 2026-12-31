export function mountHoloOrb(canvas) {
  if (!canvas) return { setState() {} };
  const ctx = canvas.getContext('2d');
  let state = 'idle'; // idle | listening | thinking | speaking
  let phase = 0;
  let lastFrame = 0;
  let rafId = 0;
  let batteryPct = 100;

  const waveWeights = [0.16, 0.24, 0.16, 0.42, 0.78, 1.0, 0.56, 0.34, 0.22, 0.48, 0.92, 0.72, 0.42, 0.24, 0.16];

  if (typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function') {
    navigator.getBattery()
      .then((bat) => {
        const update = () => {
          const lvl = Math.round((bat.level ?? 1) * 100);
          batteryPct = Math.max(0, Math.min(100, Number.isFinite(lvl) ? lvl : 100));
        };
        update();
        bat.addEventListener('levelchange', update);
      })
      .catch(() => {});
  }

  function formatDateClock() {
    const d = new Date();
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dayName = days[d.getDay()];
    const dayNum = d.getDate();
    let hr = d.getHours();
    const ap = hr >= 12 ? 'PM' : 'AM';
    hr = hr % 12 || 12;
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dayName} ${dayNum} \u00B7 ${hr}:${min} ${ap}`;
  }

  function roundRectPath(x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }

  function draw(now) {
    if (document.hidden) {
      rafId = 0;
      return;
    }
    const interval = state === 'idle' ? 1000 : 200;
    if (now - lastFrame < interval) {
      rafId = requestAnimationFrame(draw);
      return;
    }
    rafId = state === 'idle' ? 0 : requestAnimationFrame(draw);
    lastFrame = now;
    phase += state === 'thinking' ? 0.16 : 0.12;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const padX = 5;
    const padY = 4;
    const pw = Math.max(220, w - padX * 2);
    const ph = Math.min(44, Math.max(30, h - padY * 2));
    const px = (w - pw) / 2;
    const py = (h - ph) / 2;
    const r = ph / 2;

    const active = state !== 'idle';
    const pulse = active ? 0.55 + 0.45 * Math.sin(phase) : 0;

    // Matte black pill background (#080808)
    roundRectPath(px, py, pw, ph, r);
    ctx.fillStyle = '#080808';
    ctx.fill();

    ctx.lineWidth = active ? 1.45 : 1.15;
    ctx.strokeStyle = active
      ? `rgba(245, 245, 245, ${(0.48 + pulse * 0.42).toFixed(2)})`
      : 'rgba(156, 163, 175, 0.36)';
    ctx.stroke();

    // Left: live date & clock
    const fontSize = Math.max(11, Math.round(ph * 0.33));
    ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    const leftX = px + ph * 0.44;
    const midY = py + ph / 2 + 0.5;
    const clockText = formatDateClock();
    const clockWidth = ctx.measureText(clockText).width;
    ctx.fillStyle = '#F5F5F5';
    ctx.fillText(clockText, leftX, midY);

    // Right: outlined rounded battery + integer percentage
    const pctText = String(batteryPct);
    const pctWidth = ctx.measureText(pctText).width;
    const rightEdge = px + pw - ph * 0.44;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#F5F5F5';
    ctx.fillText(pctText, rightEdge, midY);

    const batW = Math.round(ph * 0.55);
    const batH = Math.round(ph * 0.31);
    const batY = py + (ph - batH) / 2;
    const batX = rightEdge - pctWidth - 7 - 3 - batW;

    roundRectPath(batX, batY, batW, batH, 3);
    ctx.fillStyle = 'rgba(20, 22, 25, 0.94)';
    ctx.fill();

    const fillW = Math.max(2, Math.round((batW * batteryPct) / 100));
    ctx.save();
    roundRectPath(batX, batY, batW, batH, 3);
    ctx.clip();
    ctx.fillStyle = '#F5F5F5';
    ctx.fillRect(batX, batY, fillW, batH);
    ctx.restore();

    roundRectPath(batX, batY, batW, batH, 3);
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = 'rgba(130, 136, 145, 0.85)';
    ctx.stroke();

    const nubX = batX + batW + 1.5;
    const nubH = Math.max(4, Math.round(batH * 0.42));
    const nubY = batY + (batH - nubH) / 2;
    ctx.fillStyle = '#7C818A';
    ctx.fillRect(nubX, nubY, 1.8, nubH);

    // Middle: rounded equalizer waveform bars
    const n = waveWeights.length;
    const availW = Math.max(40, batX - 8 - (leftX + clockWidth + 8));
    const step = Math.min(5.2, availW / n);
    const barW = Math.max(1.8, step * 0.44);
    const totalW = (n - 1) * step + barW;
    const waveX0 = leftX + clockWidth + 8 + (availW - totalW) / 2;
    const maxBarH = ph * 0.48;

    ctx.fillStyle = active ? '#F5F5F5' : 'rgba(245, 245, 245, 0.92)';
    for (let i = 0; i < n; i++) {
      let amp = waveWeights[i];
      if (state === 'listening') {
        const mod = 0.55 + 0.55 * Math.abs(Math.sin(phase * 1.45 + i * 0.55));
        amp = Math.min(1, Math.max(0.16, amp * mod + 0.12));
      } else if (state === 'speaking') {
        const mod = 0.45 + 0.65 * Math.abs(Math.sin(phase * 1.85 + i * 0.72));
        amp = Math.min(1, Math.max(0.16, amp * mod + 0.15));
      } else if (state === 'thinking') {
        const ripple = 0.35 + 0.65 * Math.max(0, Math.sin(phase * 1.9 - i * 0.5));
        amp = Math.min(1, Math.max(0.16, 0.22 + 0.78 * ripple * amp));
      }
      const bh = Math.max(barW, maxBarH * amp);
      const bx = waveX0 + i * step;
      const by = py + (ph - bh) / 2;
      roundRectPath(bx, by, barW, bh, barW / 2);
      ctx.fill();
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !rafId) {
      rafId = requestAnimationFrame(draw);
    }
  });
  rafId = requestAnimationFrame(draw);

  return {
    setState(next) {
      state = next || 'idle';
      lastFrame = 0;
      if (!document.hidden && !rafId) {
        rafId = requestAnimationFrame(draw);
      }
    }
  };
}

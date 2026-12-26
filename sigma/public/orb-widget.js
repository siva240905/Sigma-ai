export function mountHoloOrb(canvas) {
  if (!canvas) return { setState() {} };
  const ctx = canvas.getContext('2d');
  let state = 'idle'; // idle | listening | thinking | speaking
  let phase = 0;
  let lastFrame = 0;
  let rafId = 0;
  let batteryPct = 100;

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
    rafId = requestAnimationFrame(draw);
    const interval = state === 'idle' ? 500 : 40;
    if (now - lastFrame < interval) return;
    lastFrame = now;
    phase += state === 'thinking' ? 0.16 : 0.11;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const padX = 6;
    const padY = 4;
    const pw = Math.max(180, w - padX * 2);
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

    // Thin hairline rim (#383B40 idle, crisp #F5F5F5 pulse when active)
    ctx.lineWidth = active ? 1.5 : 1.15;
    ctx.strokeStyle = active
      ? `rgba(245, 245, 245, ${(0.45 + pulse * 0.45).toFixed(2)})`
      : 'rgba(156, 163, 175, 0.34)';
    ctx.stroke();

    // Left text: live date/time when idle, clean state label when active
    const fontSize = Math.max(11, Math.round(ph * 0.34));
    ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    let leftX = px + ph * 0.46;
    const midY = py + ph / 2 + 0.5;
    if (active) {
      ctx.beginPath();
      ctx.arc(leftX + 3, midY - 0.5, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(245, 245, 245, ${(0.55 + pulse * 0.45).toFixed(2)})`;
      ctx.fill();
      leftX += 11;
    }

    const label =
      state === 'listening'
        ? 'Listening...'
        : state === 'thinking'
          ? 'Thinking...'
          : state === 'speaking'
            ? 'Speaking...'
            : formatDateClock();
    ctx.fillStyle = '#F5F5F5';
    ctx.fillText(label, leftX, midY);

    // Right side: numeric percentage + horizontal rounded battery icon
    const pctText = String(batteryPct);
    const pctWidth = ctx.measureText(pctText).width;
    const rightEdge = px + pw - ph * 0.46;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#F5F5F5';
    ctx.fillText(pctText, rightEdge, midY);

    const batW = Math.round(ph * 0.56);
    const batH = Math.round(ph * 0.31);
    const batY = py + (ph - batH) / 2;
    const batX = rightEdge - pctWidth - 6 - 3 - batW;

    // Battery track
    roundRectPath(batX, batY, batW, batH, 3);
    ctx.fillStyle = '#2B2E33';
    ctx.fill();

    // Proportional solid white/silver fill clipped inside rounded battery shell
    const fillW = Math.max(2, Math.round((batW * batteryPct) / 100));
    ctx.save();
    roundRectPath(batX, batY, batW, batH, 3);
    ctx.clip();
    ctx.fillStyle = '#F5F5F5';
    ctx.fillRect(batX, batY, fillW, batH);
    ctx.restore();

    // Subtle right terminal nub
    const nubX = batX + batW + 1.5;
    const nubH = Math.max(4, Math.round(batH * 0.42));
    const nubY = batY + (batH - nubH) / 2;
    ctx.fillStyle = '#7C818A';
    ctx.fillRect(nubX, nubY, 1.8, nubH);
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
    }
  };
}

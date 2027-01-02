export function mountHoloOrb(canvas) {
  if (!canvas) return { setState() {} };
  const ctx = canvas.getContext('2d');
  let state = 'idle'; // idle | listening | thinking | speaking | error
  let phase = 0;
  let lastFrame = 0;
  let rafId = 0;

  function draw(now) {
    if (document.hidden) {
      rafId = 0;
      return;
    }
    if (state === 'idle' && lastFrame > 0) {
      rafId = 0;
      return;
    }
    const interval = 80;
    if (now - lastFrame < interval) {
      rafId = requestAnimationFrame(draw);
      return;
    }
    lastFrame = now;
    phase += state === 'thinking' ? 0.16 : 0.12;

    const w = canvas.width;
    const h = canvas.height;
    const cx = w / 2;
    const cy = h / 2;
    const r = Math.min(w, h) * 0.34;
    ctx.clearRect(0, 0, w, h);

    // Outer soft Siri glow
    const grad = ctx.createRadialGradient(cx, cy, r * 0.2, cx, cy, r * 1.4);
    if (state === 'listening') {
      grad.addColorStop(0, 'rgba(56, 189, 248, 0.72)');
      grad.addColorStop(0.55, 'rgba(236, 72, 153, 0.35)');
    } else if (state === 'thinking') {
      grad.addColorStop(0, 'rgba(139, 92, 246, 0.72)');
      grad.addColorStop(0.55, 'rgba(56, 189, 248, 0.35)');
    } else if (state === 'speaking') {
      grad.addColorStop(0, 'rgba(45, 212, 191, 0.75)');
      grad.addColorStop(0.55, 'rgba(168, 85, 247, 0.35)');
    } else if (state === 'error') {
      grad.addColorStop(0, 'rgba(239, 68, 68, 0.75)');
      grad.addColorStop(0.55, 'rgba(249, 115, 22, 0.30)');
    } else {
      grad.addColorStop(0, 'rgba(34, 211, 238, 0.48)');
      grad.addColorStop(0.55, 'rgba(99, 102, 241, 0.22)');
    }
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.4, 0, Math.PI * 2);
    ctx.fill();

    // Inner glass orb
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(10, 18, 40, 0.88)';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = state === 'error' ? '#ef4444' : state === 'speaking' ? '#2dd4bf' : state === 'thinking' ? '#8b5cf6' : '#38bdf8';
    ctx.stroke();

    // Small Sigma emblem
    ctx.font = `700 ${Math.round(r * 0.72)}px system-ui, sans-serif`;
    ctx.fillStyle = '#f0f9ff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('\u03A3', cx, cy + 1);

    if (state !== 'idle') {
      rafId = requestAnimationFrame(draw);
    } else {
      rafId = 0;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state !== 'idle' && !rafId) {
      rafId = requestAnimationFrame(draw);
    }
  });
  rafId = requestAnimationFrame(draw);

  return {
    setState(next) {
      if (state === next) return;
      state = next || 'idle';
      lastFrame = 0;
      if (!rafId && !document.hidden) rafId = requestAnimationFrame(draw);
    }
  };
}

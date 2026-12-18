export function mountHoloOrb(canvas) {
  if (!canvas) return { setState() {} };
  const ctx = canvas.getContext('2d');
  let state = 'idle'; // idle | listening | thinking | speaking
  let angle = 0;
  let lastFrame = 0;
  let rafId = 0;

  const particles = Array.from({ length: 22 }, (_, i) => ({
    x: (Math.random() - 0.5) * 76,
    y: 12 - Math.random() * 88,
    vy: 0.35 + (i % 5) * 0.14,
    size: 1 + (i % 3) * 0.6,
    alpha: 0.25 + Math.random() * 0.65
  }));

  const palettes = {
    idle: { core: '56, 217, 255', accent: '140, 244, 255' },
    listening: { core: '255, 184, 48', accent: '255, 224, 130' },
    thinking: { core: '56, 217, 255', accent: '255, 255, 255' },
    speaking: { core: '52, 245, 197', accent: '168, 255, 232' }
  };

  function draw(now) {
    if (document.hidden) {
      rafId = 0;
      return;
    }
    rafId = requestAnimationFrame(draw);
    if (now - lastFrame < 45) return; // ~22fps cap for low CPU/GPU load
    lastFrame = now;

    const w = canvas.width;
    const h = canvas.height;
    const cx = w / 2;
    const cy = h / 2 + 6;
    const r = Math.min(w, h) * 0.22;
    const pal = palettes[state] || palettes.idle;
    const speed = state === 'idle' ? 0.022 : 0.058;
    angle += speed;

    ctx.clearRect(0, 0, w, h);

    // Outer base reflection glow
    const glow = ctx.createRadialGradient(cx, cy, r * 0.15, cx, cy, r * 2.1);
    glow.addColorStop(0, `rgba(${pal.core}, ${state === 'idle' ? 0.34 : 0.52})`);
    glow.addColorStop(0.5, `rgba(${pal.core}, 0.1)`);
    glow.addColorStop(1, `rgba(${pal.core}, 0)`);
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 2.1, 0, Math.PI * 2);
    ctx.fill();

    // Tilted 3D orbital rings
    for (let k = 0; k < 2; k++) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((k === 0 ? -0.45 : 0.55) + Math.sin(angle * 0.4 + k) * 0.08);
      ctx.strokeStyle = `rgba(${pal.accent}, ${state === 'idle' ? 0.48 : 0.8})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.ellipse(0, 0, r * 1.45, r * 0.52, 0, 0, Math.PI * 2);
      ctx.stroke();

      // Orbiting energy node
      const nodeAng = angle * (k === 0 ? 1.5 : -1.8) + k * 2;
      const nx = Math.cos(nodeAng) * r * 1.45;
      const ny = Math.sin(nodeAng) * r * 0.52;
      ctx.fillStyle = `rgba(${pal.accent}, 0.95)`;
      ctx.beginPath();
      ctx.arc(nx, ny, 2.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Core holographic sphere
    const sphereGrad = ctx.createRadialGradient(cx - r * 0.28, cy - r * 0.28, r * 0.1, cx, cy, r);
    sphereGrad.addColorStop(0, `rgba(${pal.accent}, 0.95)`);
    sphereGrad.addColorStop(0.55, `rgba(${pal.core}, 0.65)`);
    sphereGrad.addColorStop(1, `rgba(${pal.core}, 0.18)`);
    ctx.fillStyle = sphereGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();

    // Rotating wireframe longitude arcs inside sphere
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.strokeStyle = `rgba(255, 255, 255, 0.32)`;
    ctx.lineWidth = 1;
    for (let i = 0; i < 4; i++) {
      const phase = angle + (i * Math.PI) / 4;
      const rx = Math.abs(Math.cos(phase)) * r;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(1.5, rx), r, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    for (let j = -1; j <= 1; j++) {
      ctx.beginPath();
      ctx.ellipse(cx, cy + j * r * 0.42, r * 0.92, r * 0.18, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Rising holographic particles
    const boost = state === 'idle' ? 1 : 2.1;
    for (const p of particles) {
      p.y -= p.vy * boost;
      if (p.y < -r * 2.5) {
        p.y = r * 0.3;
        p.x = (Math.random() - 0.5) * r * 2.1;
      }
      const fade = Math.max(0, 1 - Math.abs(p.y) / (r * 2.6));
      ctx.fillStyle = `rgba(${pal.accent}, ${(p.alpha * fade).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(cx + p.x, cy + p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function onVisChange() {
    if (!document.hidden && !rafId) {
      lastFrame = 0;
      rafId = requestAnimationFrame(draw);
    }
  }
  document.addEventListener('visibilitychange', onVisChange);
  if (!document.hidden) rafId = requestAnimationFrame(draw);

  return {
    setState(next) {
      state = next || 'idle';
    },
    destroy() {
      document.removeEventListener('visibilitychange', onVisChange);
      if (rafId) cancelAnimationFrame(rafId);
    }
  };
}

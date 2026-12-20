export function mountHoloOrb(canvas) {
  if (!canvas) return { setState() {} };
  const ctx = canvas.getContext('2d');
  let state = 'idle'; // idle | listening | thinking | speaking
  let angle = 0;
  let lastFrame = 0;
  let rafId = 0;

  const palettes = {
    idle: [
      { c: '34, 211, 238', a: 0.72, speed: 1.0, phase: 0.0 },
      { c: '99, 102, 241', a: 0.68, speed: 1.25, phase: 2.1 },
      { c: '217, 70, 239', a: 0.58, speed: 0.9, phase: 4.2 }
    ],
    listening: [
      { c: '34, 211, 238', a: 0.85, speed: 1.7, phase: 0.0 },
      { c: '236, 72, 153', a: 0.82, speed: 1.4, phase: 1.5 },
      { c: '59, 130, 246', a: 0.80, speed: 1.9, phase: 3.1 },
      { c: '251, 191, 36', a: 0.62, speed: 1.5, phase: 4.7 }
    ],
    thinking: [
      { c: '139, 92, 246', a: 0.88, speed: 2.2, phase: 0.0 },
      { c: '56, 189, 248', a: 0.82, speed: 1.8, phase: 1.9 },
      { c: '236, 72, 153', a: 0.76, speed: 2.4, phase: 3.7 }
    ],
    speaking: [
      { c: '45, 212, 191', a: 0.88, speed: 2.0, phase: 0.0 },
      { c: '56, 189, 248', a: 0.85, speed: 1.7, phase: 1.6 },
      { c: '168, 85, 247', a: 0.78, speed: 2.1, phase: 3.2 },
      { c: '244, 114, 182', a: 0.72, speed: 1.8, phase: 4.8 }
    ]
  };

  function draw(now) {
    if (document.hidden) {
      rafId = 0;
      return;
    }
    rafId = requestAnimationFrame(draw);
    if (now - lastFrame < 40) return;
    lastFrame = now;

    const w = canvas.width;
    const h = canvas.height;
    const cx = w / 2;
    const cy = h / 2;
    const amp = state === 'listening' ? 0.08 : state === 'speaking' ? 0.1 : 0.035;
    const r = Math.min(w, h) * (0.29 + Math.sin(angle * 2.2) * amp * 0.25);
    const speed = state === 'idle' ? 0.032 : state === 'thinking' ? 0.085 : 0.068;
    angle += speed;

    ctx.clearRect(0, 0, w, h);

    // Outer Siri soft aura
    const aura = ctx.createRadialGradient(cx, cy, r * 0.2, cx, cy, r * 1.65);
    aura.addColorStop(0, 'rgba(56, 189, 248, 0.36)');
    aura.addColorStop(0.55, 'rgba(168, 85, 247, 0.16)');
    aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.65, 0, Math.PI * 2);
    ctx.fill();

    // Clipped fluid glass sphere
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = 'rgba(11, 20, 44, 0.92)';
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

    ctx.globalCompositeOperation = 'lighter';
    const blobs = palettes[state] || palettes.idle;
    for (let i = 0; i < blobs.length; i++) {
      const b = blobs[i];
      const a = angle * b.speed + b.phase;
      const bx = cx + Math.cos(a) * r * 0.34;
      const by = cy + Math.sin(a * 1.2) * r * 0.34;
      const br = r * (0.85 + 0.14 * Math.sin(angle * 1.5 + i));
      const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
      g.addColorStop(0, `rgba(${b.c}, ${b.a})`);
      g.addColorStop(0.65, `rgba(${b.c}, ${b.a * 0.32})`);
      g.addColorStop(1, `rgba(${b.c}, 0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';

    // Specular Siri glass highlight
    const spec = ctx.createRadialGradient(cx - r * 0.28, cy - r * 0.28, 1, cx - r * 0.2, cy - r * 0.2, r * 0.65);
    spec.addColorStop(0, 'rgba(255, 255, 255, 0.52)');
    spec.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = spec;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Subtle luminous edge sheen
    ctx.strokeStyle = 'rgba(186, 230, 253, 0.38)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r - 0.5, 0, Math.PI * 2);
    ctx.stroke();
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
    }
  };
}

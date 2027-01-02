/**
 * Pure CSS/SVG Design 8 "Orbit Rings" widget (zero canvas loop, zero heavy blur).
 */
export function mountHoloOrb(targetEl) {
  if (!targetEl) return { setState() {}, setMicLevel() {} };

  if (!document.getElementById('sigma-orbit-rings-style')) {
    const style = document.createElement('style');
    style.id = 'sigma-orbit-rings-style';
    style.textContent = `
      .sigma-orbit-wrap{display:inline-flex;align-items:center;justify-content:center;width:116px;height:76px;background:transparent;border:none;pointer-events:none;user-select:none}
      .sigma-orbit-svg{width:116px;height:76px;overflow:visible;background:transparent}
      .sigma-orbit-dot-spin{transform-origin:58px 38px;animation:sigmaOrbitSpin 3.6s linear infinite;animation-play-state:paused}
      .sigma-orbit-ring-spin{transform-origin:58px 38px;animation:sigmaOrbitTilt 6s linear infinite;animation-play-state:paused}
      .sigma-orbit-wrap.thinking .sigma-orbit-dot-spin{animation-duration:1.6s;animation-play-state:running}
      .sigma-orbit-wrap.thinking .sigma-orbit-ring-spin{animation-duration:3.2s;animation-play-state:running}
      .sigma-orbit-wrap.speaking .sigma-orbit-dot-spin{animation-duration:2.0s;animation-play-state:running}
      .sigma-orbit-wrap.speaking .sigma-orbit-ring-spin{animation-duration:4.5s;animation-play-state:running}
      .sigma-orbit-wrap.idle .sigma-orbit-core{opacity:0.86}
      .sigma-orbit-wrap.listening .sigma-orbit-ring-1{stroke:#22d3ee}
      .sigma-orbit-wrap.listening .sigma-orbit-ring-2{stroke:#ec4899}
      .sigma-orbit-wrap.thinking .sigma-orbit-ring-1{stroke:#a78bfa}
      .sigma-orbit-wrap.thinking .sigma-orbit-ring-2{stroke:#38bdf8}
      .sigma-orbit-wrap.speaking .sigma-orbit-ring-1{stroke:#2dd4bf}
      .sigma-orbit-wrap.speaking .sigma-orbit-ring-2{stroke:#a855f7}
      .sigma-orbit-wrap.error .sigma-orbit-ring-1{stroke:#ef4444}
      .sigma-orbit-wrap.error .sigma-orbit-ring-2{stroke:#f97316}
      @keyframes sigmaOrbitSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
      @keyframes sigmaOrbitTilt{from{transform:rotate(0deg)}to{transform:rotate(-360deg)}}
    `;
    document.head.appendChild(style);
  }

  const wrap = document.createElement('div');
  wrap.className = 'sigma-orbit-wrap idle';
  wrap.innerHTML = `
    <svg class="sigma-orbit-svg" viewBox="0 0 116 76" aria-hidden="true">
      <defs>
        <radialGradient id="sigmaCoreHalo" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#e0f7ff" stop-opacity="0.95"/>
          <stop offset="35%" stop-color="#22d3ee" stop-opacity="0.55"/>
          <stop offset="70%" stop-color="#a855f7" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <circle cx="58" cy="38" r="22" fill="url(#sigmaCoreHalo)"/>
      <g class="sigma-orbit-ring-spin">
        <ellipse class="sigma-orbit-ring-1" cx="58" cy="38" rx="34" ry="12.5" transform="rotate(-28 58 38)" fill="none" stroke="#38bdf8" stroke-width="1.4" stroke-opacity="0.88"/>
        <ellipse class="sigma-orbit-ring-2" cx="58" cy="38" rx="33" ry="13" transform="rotate(28 58 38)" fill="none" stroke="#a855f7" stroke-width="1.2" stroke-opacity="0.78"/>
        <ellipse cx="58" cy="38" rx="31" ry="11.5" transform="rotate(82 58 38)" fill="none" stroke="#ec4899" stroke-width="1.0" stroke-opacity="0.55"/>
      </g>
      <g class="sigma-orbit-dot-spin">
        <circle cx="88" cy="24" r="4.2" fill="#22d3ee" fill-opacity="0.32"/>
        <circle cx="88" cy="24" r="2.2" fill="#f0f9ff"/>
      </g>
      <circle class="sigma-orbit-core" cx="58" cy="38" r="5.5" fill="#e0f7ff"/>
    </svg>
  `;

  if (targetEl.tagName === 'CANVAS') {
    targetEl.style.display = 'none';
    targetEl.parentNode?.insertBefore(wrap, targetEl);
  } else {
    targetEl.innerHTML = '';
    targetEl.appendChild(wrap);
  }

  let state = 'idle';
  let dotDeg = 0;

  return {
    setState(next) {
      const s = next || 'idle';
      if (state === s) return;
      wrap.classList.remove(state);
      state = s;
      wrap.classList.add(state);
      if (state !== 'listening') {
        wrap.style.transform = '';
      }
    },
    setMicLevel(level = 0) {
      if (state !== 'listening') return;
      const lv = Math.max(0, Math.min(1, Number(level) || 0));
      if (lv > 0.015) {
        dotDeg = (dotDeg + 4 + lv * 28) % 360;
        const dotEl = wrap.querySelector('.sigma-orbit-dot-spin');
        if (dotEl) dotEl.style.transform = `rotate(${dotDeg.toFixed(1)}deg)`;
      }
      wrap.style.transform = `scale(${(1 + lv * 0.16).toFixed(3)})`;
    }
  };
}

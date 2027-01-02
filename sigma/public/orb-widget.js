/**
 * Classic iPhone Siri-style glowing sphere orb (pure CSS, zero canvas loop).
 */
export function mountHoloOrb(targetEl) {
  if (!targetEl) return { setState() {}, setMicLevel() {} };

  if (!document.getElementById('sigma-iphone-siri-style')) {
    const style = document.createElement('style');
    style.id = 'sigma-iphone-siri-style';
    style.textContent = `
      .sigma-siri-orb{
        position:relative;width:82px;height:82px;border-radius:50%;
        display:flex;align-items:center;justify-content:center;
        background:radial-gradient(circle at 35% 30%, rgba(255,255,255,.32), rgba(14,22,52,.92) 68%);
        box-shadow:0 0 18px rgba(34,211,238,.55),0 0 32px rgba(236,72,153,.32),inset 0 0 14px rgba(186,244,255,.42);
        overflow:hidden;cursor:pointer;user-select:none;
      }
      .sigma-siri-orb::before,.sigma-siri-orb::after{
        content:"";position:absolute;inset:-20%;border-radius:50%;
        mix-blend-mode:screen;pointer-events:none;
      }
      .sigma-siri-orb::before{
        background:conic-gradient(from 0deg,rgba(0,224,255,.85),rgba(244,63,148,.8),rgba(99,102,241,.8),rgba(45,212,191,.85),rgba(0,224,255,.85));
        animation:sigmaSiriSwirl 7s linear infinite;
      }
      .sigma-siri-orb::after{
        background:radial-gradient(circle at 65% 65%, rgba(244,63,148,.75), transparent 55%),radial-gradient(circle at 30% 40%, rgba(0,240,255,.78), transparent 52%);
        animation:sigmaSiriSwirl 5s linear infinite reverse;
      }
      .sigma-siri-mark{
        position:relative;z-index:2;font-size:22px;font-weight:800;
        color:rgba(255,255,255,.92);text-shadow:0 0 8px rgba(0,224,255,.85);
      }
      .sigma-siri-orb.is-paused::before,.sigma-siri-orb.is-paused::after{animation-play-state:paused}
      .sigma-siri-orb.listening::before{animation-duration:2.2s}
      .sigma-siri-orb.listening::after{animation-duration:1.6s}
      .sigma-siri-orb.thinking::before{animation-duration:1.8s}
      .sigma-siri-orb.speaking::before{animation-duration:2.4s}
      @keyframes sigmaSiriSwirl{to{transform:rotate(360deg)}}
    `;
    document.head.appendChild(style);
  }

  const orbEl = document.createElement('div');
  orbEl.className = 'sigma-siri-orb idle';
  orbEl.innerHTML = '<span class="sigma-siri-mark">\u03A3</span>';

  if (targetEl.tagName === 'CANVAS') {
    targetEl.style.display = 'none';
    targetEl.parentNode?.insertBefore(orbEl, targetEl);
  } else {
    targetEl.innerHTML = '';
    targetEl.appendChild(orbEl);
  }

  let state = 'idle';
  const syncVisibility = () => orbEl.classList.toggle('is-paused', Boolean(document.hidden));
  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();

  return {
    setState(next) {
      const s = next || 'idle';
      if (state === s) return;
      orbEl.classList.remove(state);
      state = s;
      orbEl.classList.add(state);
      if (state !== 'listening') orbEl.style.transform = '';
    },
    setMicLevel(level = 0) {
      if (state !== 'listening') return;
      const lv = Math.max(0, Math.min(1, Number(level) || 0));
      orbEl.style.transform = lv > 0.02 ? `scale(${(1 + lv * 0.14).toFixed(3)})` : '';
    }
  };
}

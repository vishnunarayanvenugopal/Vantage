/**
 * Interactive Dashboard Showcase slider & signed-in session detection for Vantage landing page.
 */
(function () {
  function initShowcaseSlider() {
    const track = document.getElementById('showcase-track');
    if (!track) return;
    const slides = Array.from(track.querySelectorAll('.showcase-slide'));
    const tabs = Array.from(document.querySelectorAll('.showcase-tab'));
    const dots = Array.from(document.querySelectorAll('.showcase-dot'));
    const prevBtn = document.getElementById('showcase-prev');
    const nextBtn = document.getElementById('showcase-next');
    if (!slides.length) return;

    let activeIndex = 0;

    function setActive(index) {
      const clamped = Math.max(0, Math.min(slides.length - 1, index));
      activeIndex = clamped;
      tabs.forEach((tab, i) => {
        const selected = i === clamped;
        tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        tab.classList.toggle('is-active', selected);
      });
      dots.forEach((dot, i) => {
        const selected = i === clamped;
        dot.setAttribute('aria-current', selected ? 'true' : 'false');
        dot.classList.toggle('is-active', selected);
      });
      if (prevBtn) prevBtn.disabled = clamped === 0;
      if (nextBtn) nextBtn.disabled = clamped === slides.length - 1;
    }

    function scrollToSlide(index) {
      const clamped = Math.max(0, Math.min(slides.length - 1, index));
      const target = slides[clamped];
      if (!target) return;
      setActive(clamped);
      target.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => scrollToSlide(idx));
    });
    dots.forEach((dot, idx) => {
      dot.addEventListener('click', () => scrollToSlide(idx));
    });
    if (prevBtn) {
      prevBtn.addEventListener('click', () => scrollToSlide(activeIndex - 1));
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => scrollToSlide(activeIndex + 1));
    }

    track.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        scrollToSlide(activeIndex + 1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        scrollToSlide(activeIndex - 1);
      }
    });

    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(
        (entries) => {
          let bestIdx = activeIndex;
          let bestRatio = 0;
          for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
              const idx = slides.indexOf(entry.target);
              if (idx >= 0) {
                bestRatio = entry.intersectionRatio;
                bestIdx = idx;
              }
            }
          }
          if (bestRatio > 0.45 && bestIdx !== activeIndex) {
            setActive(bestIdx);
          }
        },
        { root: track, threshold: [0.45, 0.7, 0.9] }
      );
      slides.forEach((slide) => observer.observe(slide));
    }

    setActive(0);
  }

  async function detectExistingSession() {
    try {
      const res = await fetch('/api/session', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data || !data.authenticated) return;
      const navCta = document.getElementById('landing-nav-signin');
      if (navCta) {
        navCta.textContent = 'Open Dashboard →';
        navCta.setAttribute('href', '/personal-dashboard');
        navCta.classList.remove('btn-secondary');
        navCta.classList.add('btn-primary');
      }
    } catch {
      // Unauthenticated or offline — keep default Sign in button.
    }
  }

  function init() {
    initShowcaseSlider();
    void detectExistingSession();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

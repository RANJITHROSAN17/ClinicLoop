// Judge guide: reveal the hosted browser-call trigger only when the clinic server is connected.
if (window.nodeRoom) {
  const cta = document.getElementById('callCta');
  if (cta) {
    cta.hidden = false;
    document.getElementById('callNote').hidden = true;
  }
}

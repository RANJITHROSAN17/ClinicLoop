// Use the same dashboard markup as the Node app without loading its network transport.
const launch = document.getElementById('launch');
launch.onclick = async () => {
  launch.disabled = true;
  try {
    const response = await fetch('dashboard/index.html?v=0e70a01bfda6');
    if (!response.ok) throw new Error();
    const template = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (!template.getElementById('demo')) throw new Error();
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'dashboard/style.css?v=f0567665d234';
    const script = document.createElement('script');
    script.src = 'dashboard/app.js?v=2e9e4b1fbd87';
    css.onload = () => {
      document.getElementById('preview-style').remove();
      document.body.replaceChildren(...template.body.children);
      window.pagesDemo = createPagesDemo();
      document.head.append(script);
      document.title = 'ClinicLoop · Simulated clinic';
      window.scrollTo(0, 0);
    };
    css.onerror = script.onerror = () => {
      document.body.textContent = 'The dashboard is unavailable. Check your connection and refresh.';
    };
    document.head.append(css);
  } catch {
    launch.disabled = false;
    document.getElementById('note').textContent =
      'Could not load the dashboard. Check your connection and try again.';
  }
};
launch.click();

const menu = document.querySelector('#menu');
const toggle = document.querySelector('.toggle');

function showMenu(open) {
  menu.classList.toggle('open', open);
  toggle.setAttribute('aria-expanded', String(open));
}

function showPage() {
  const pages = [...document.querySelectorAll('article')];
  const page = pages.find(item => item.dataset.id === location.hash.slice(1)) || pages[0];
  for (const item of pages) item.hidden = item !== page;
  for (const link of menu.querySelectorAll('a')) {
    if (link.hash === '#' + page.dataset.id) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  showMenu(false);
  const heading = page.querySelector('h1');
  document.title = heading.textContent + ' · MaMage 图库 API';
  heading.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', showPage);
showPage();
toggle.onclick = () => showMenu(!menu.classList.contains('open'));
document.addEventListener('click', event => {
  if (!toggle.contains(event.target)) showMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.classList.contains('open')) {
    showMenu(false);
    toggle.focus();
  }
});

const root = document.documentElement;
document.querySelector('.theme').onclick = () => {
  root.dataset.theme = getComputedStyle(root).colorScheme === 'dark' ? 'light' : 'dark';
};

for (const tab of document.querySelectorAll('[data-lang]')) {
  tab.onclick = () => {
    for (const item of document.querySelectorAll('[data-lang]')) {
      item.setAttribute('aria-pressed', String(item.dataset.lang === tab.dataset.lang));
    }
    for (const item of document.querySelectorAll('[data-code]')) item.hidden = item.dataset.code !== tab.dataset.lang;
  };
}

for (const button of document.querySelectorAll('.copy')) {
  const label = button.querySelector('span');
  label.setAttribute('aria-live', 'polite');
  let reset;
  button.onclick = async () => {
    const block = button.closest('.sample').querySelector('pre:not([hidden])');
    try {
      await navigator.clipboard.writeText(block.textContent);
      label.textContent = '已复制';
    } catch {
      // Older intranet webviews can still select and copy plain code.
      const range = document.createRange();
      range.selectNodeContents(block);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      let copied = false;
      try { copied = document.execCommand('copy'); } catch { /* keep the text selected */ }
      if (copied) selection.removeAllRanges();
      label.textContent = copied ? '已复制' : '请手动复制';
    }
    clearTimeout(reset);
    reset = setTimeout(() => { label.textContent = '复制'; }, 2000);
  };
}

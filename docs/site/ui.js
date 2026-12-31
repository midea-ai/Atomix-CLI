const $ = s => document.querySelector(s);
const zh = document.documentElement.lang === 'zh-CN';
const root = document.documentElement;
if (!root.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches) root.dataset.theme = 'dark';
$('#theme').onclick = () => {
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('atomix-theme',root.dataset.theme); } catch {}
};
const menu = $('#menu');
function toggle(open) {
  $('#nav').classList.toggle('open',open);
  menu.setAttribute('aria-expanded',String(open));
}
menu.onclick = () => toggle(menu.getAttribute('aria-expanded') !== 'true');
document.addEventListener('click',e=>{ if (!e.target.closest('#menu,#nav')) toggle(false); });
const dialog = $('dialog');
const input = $('input');
function results() {
  const box = $('#results');
  box.replaceChildren();
  const query = input.value.toLowerCase().trim();
  const matches = window.docsIndex.filter(p=>p.body.includes(query))
    .sort((a,b)=>Number(b.label.toLowerCase().includes(query))-Number(a.label.toLowerCase().includes(query)));
  for (const item of matches) {
    const link = document.createElement('a');
    link.href = item.url;
    link.textContent = item.label;
    link.onclick = () => dialog.close();
    box.append(link);
  }
  if (!matches.length) box.textContent = zh?'没有匹配的章节':'No matching sections';
}
$('#search').onclick = () => { dialog.showModal(); input.select(); results(); };
input.oninput = results;
input.onkeydown = e => {
  if (e.key==='Enter' && !e.isComposing) { e.preventDefault(); $('#results a')?.click(); }
};
document.addEventListener('keydown',e=>{
  if (e.key==='Escape') toggle(false);
  if (!dialog.open && (e.key==='/' || ((e.metaKey||e.ctrlKey)&&e.key==='k'))) {
    e.preventDefault(); $('#search').click();
  }
});
for (const btn of document.querySelectorAll('.copy')) {
  btn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(btn.closest('figure').querySelector('code').textContent);
      btn.textContent = zh?'已复制':'Copied';
    } catch { btn.textContent = zh?'请手动复制':'Copy manually'; }
    setTimeout(()=>btn.textContent=zh?'复制':'Copy',1700);
  };
}
const items = Array.from(document.querySelectorAll('aside a'));
function activeSection() {
  const current = items.filter(a=>document.getElementById(decodeURIComponent(a.hash.slice(1))).getBoundingClientRect().top<=112).pop() || items[0];
  for (const a of items) a.classList.toggle('active',a===current);
}
activeSection();
addEventListener('scroll',activeSection,{passive:true});

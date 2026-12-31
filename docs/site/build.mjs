import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const read = path => readFileSync(path, 'utf8');
const repo = 'https://github.com/midea-ai/Atomix-CLI';
const { version } = JSON.parse(read('../package.json'));
const out = '_site';
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const name of ['style.css', 'ui.js', 'mark.svg']) copyFileSync('site/' + name, out + '/' + name);
const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const icon = path => `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const orbit = `<svg class="orbit" viewBox="0 0 300 300" fill="none" aria-hidden="true">
  ${[0,60,120].map(a=>`<g transform="rotate(${a} 150 150)"><ellipse cx="150" cy="150" rx="131" ry="47" stroke="#78e6ed"/><circle cx="281" cy="150" r="5" fill="#b5fbff"/></g>`).join('')}
  <circle cx="150" cy="150" r="14" fill="#7cf4d7"/></svg>`;

const generated = [];
for (const zh of [false,true]) {
  const t = (en,cn) => zh ? cn : en;
  const dir = t('', 'zh-CN/');
  const base = t('', '../');
  const dest = out + '/' + dir;
  mkdirSync(dest,{recursive:true});
  // Both the sidebar and landing page follow the Markdown index.
  let group = '';
  const pages = [{id:'index',name:t('Overview','概览'),group}];
  for (const line of read(dir+'index.md').split('\n')) {
    if (line.startsWith('## ')) group = line.slice(3);
    const link = line.match(/^- \[(.+?)\]\(([\w-]+)\.md\) — (.+)$/);
    if (link) pages.push({id:link[2],name:link[1],summary:link[3],group});
  }
  const search = [];
  for (const [i,page] of pages.entries()) {
    const {id,name} = page;
    const source = read(dir+id+'.md').trim();
    const [heading,...rest] = source.split('\n');
    const title = heading.slice(2);
    if (i && title !== name) throw Error(dir+id+' title differs from index');
    const sections = [];
    const renderer = new marked.Renderer();
    renderer.heading = function({tokens,depth,text}) {
      const slug = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-|-$/g,'');
      if (!slug || sections.some(s=>s.slug===slug)) throw Error('Invalid heading: '+text);
      sections.push({slug,text});
      return `<h${depth} id="${slug}"><a href="#${slug}">${this.parser.parseInline(tokens)}</a></h${depth}>`;
    };
    renderer.code = ({text,lang}) => `<figure><figcaption>${escape(lang || 'text')}<button type="button" class="copy">${t('Copy','复制')}</button></figcaption><pre><code>${escape(text)}</code></pre></figure>`;
    renderer.html = ({text}) => escape(text);
    const render = md => marked.parse(md,{renderer}).replace(/href="([\w-]+)\.md"/g,'href="$1.html"')
      .replaceAll('<table>','<div class="table"><table>').replaceAll('</table>','</table></div>');
    let body;
    if (i) {
      body = `<div class="eyebrow">${page.group}</div><h1>${title}</h1>`+render(rest.join('\n'));
    } else {
      body = `<section class="hero">${orbit}<div class="eyebrow">ATOMIX-CLI &nbsp; / &nbsp; v${version}</div><h1>${title}</h1>
        ${render(rest.join('\n').split('## ')[0])}<a href="start.html">${t('Quick start','快速开始')} &nbsp; →</a></section><div class="catalog">`;
      group = "";
      for (const p of pages.slice(1)) {
        if (p.group !== group) body += (group ? "</section>" : "") + `<section><h2>${p.group}</h2>`;
        group = p.group;
        body += `<a href="${p.id}.html"><b>${p.name} <span>↗</span></b>${p.summary}</a>`;
      }
      body += '</section></div>';
    }
    for (const part of source.split(/\n(?=## )/)) {
      const label = part.split('\n')[0].replace(/^#+ /,'');
      const section = sections.find(s=>s.text===label);
      search.push({url:id+'.html'+(section?'#'+section.slug:''),label:section?name+' / '+label:title,body:part.toLowerCase()});
    }
    const nav = pages.map((p,j)=>(j && p.group!==pages[j-1].group?`<strong>${p.group}</strong>`:'')+
      `<a href="${p.id}.html" ${i===j?'aria-current="page"':''}>${p.name}</a>`).join('');
    const toc = sections.map(s=>`<a href="#${s.slug}">${escape(s.text)}</a>`).join('');
    const pager = [pages[i-1],pages[i+1]].map((p,n)=>p?`<a href="${p.id}.html"><small>${n?t('Next →','下一页 →'):t('← Previous','← 上一页')}</small>${p.name}</a>`:'<span></span>').join('');
    const html = `<!doctype html>
<html lang="${t('en','zh-CN')}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}${i?' · Atomix-CLI':''}</title><link rel="icon" href="${base}mark.svg">
<script>try{document.documentElement.dataset.theme=localStorage.getItem('atomix-theme')||''}catch{}</script>
<link rel="stylesheet" href="${base}style.css"><script defer src="search.js"></script><script defer src="${base}ui.js"></script></head>
<body><a class="skip" href="#content">${t('Skip to content','跳到正文')}</a>
<header><div><button id="menu" aria-controls="nav" aria-expanded="false" aria-label="${t('Menu','菜单')}">${icon('M3 5h18M3 12h18M3 19h18')}</button>
<a class="brand" href="index.html"><img src="${base}mark.svg" width="31" height="31" alt="">Atomix-CLI <small>Docs</small></a>
<button id="search" aria-label="${t('Search','搜索')}">${icon('M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6')}<span>${t('Search docs','搜索文档')}</span><kbd>/</kbd></button>
<a href="${t('zh-CN/','../')}${id}.html" hreflang="${t('zh-CN','en')}">${t('中文','English')}</a>
<button id="theme" aria-label="${t('Switch theme','切换主题')}">${icon('M21 13a9 9 0 1 1-10-10 8 8 0 0 0 10 10Z')}</button>
<a class="github" href="${repo}">GitHub ↗</a></div></header>
<div class="layout ${i?'':'home'}"><nav id="nav">${nav}<a class="repo" href="${repo}">GitHub ↗</a></nav>
<main id="content">${toc?`<details><summary>${t('On this page','本页目录')}</summary>${toc}</details>`:''}
<article>${body}</article>${i?`<div class="pager">${pager}</div>`:''}
<footer>Atomix-CLI v${version} · MIT <a href="${repo}/blob/HEAD/docs/${dir}${id}.md">${t('View Markdown','查看 Markdown')} ↗</a></footer></main>
${toc?`<aside><strong>${t('On this page','本页目录')}</strong>${toc}</aside>`:''}</div>
<dialog aria-label="${t('Search docs','搜索文档')}"><form method="dialog"><input type="search" aria-label="${t('Search','搜索')}" placeholder="${t('Search docs…','搜索文档…')}"><button>Esc</button></form><div id="results"></div></dialog></body></html>`;
    generated.push(dest+id+".html");
    writeFileSync(dest+id+'.html',html);
  }
  writeFileSync(dest+'search.js','window.docsIndex='+JSON.stringify(search)+';');
  console.log(dir || 'en',pages.length,'pages');
}
for (const path of generated) {
  const html = read(path);
  const dir = path.slice(0,path.lastIndexOf('/')+1);
  for (const [,file] of html.matchAll(/(?:href|src)="([^"#]+)"/g)) {
    if (/^https?:/.test(file)) continue;
    if (file.startsWith('/') || !existsSync(dir+file)) throw Error(path+': '+file);
  }
}

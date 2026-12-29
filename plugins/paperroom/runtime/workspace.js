/* Vector PDF renderer backed by bundled offline PDF.js.
   Renders visible pages at CSS width × devicePixelRatio (including zoom) onto
   <canvas>, caches parsed PDF documents by URL, and falls back to pre-rendered
   PNGs if PDF.js is unavailable or a PDF cannot be parsed. */
(() => {
  "use strict";
  const docCache = new Map();
  const canvasState = new WeakMap();
  const readyMap = new WeakMap();
  const observers = new WeakMap();
  let workerReady = false;
  let refreshTimer = 0;

  function fallbackPage(canvas) {
    canvas.hidden = true;
    const img = canvas.parentElement?.querySelector?.("img[data-fallback-src]");
    if (img) {
      if (!img.getAttribute("src")) img.setAttribute("src", img.dataset.fallbackSrc);
      img.hidden = false;
    }
  }

  function fallbackContainer(container) {
    container.dataset.pdfFallback = "1";
    for (const canvas of container.querySelectorAll("canvas.pdf-canvas")) fallbackPage(canvas);
  }

  function getDoc(url) {
    const lib = globalThis.window?.pdfjsLib;
    if (!lib) return Promise.reject(new Error("pdfjs_unavailable"));
    if (!workerReady && lib.GlobalWorkerOptions) {
      lib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.js";
      workerReady = true;
    }
    let promise = docCache.get(url);
    if (!promise) {
      promise = lib.getDocument({ url, isEvalSupported: false }).promise.catch(err => {
        docCache.delete(url);
        throw err;
      });
      docCache.set(url, promise);
    }
    return promise;
  }

  function isNearViewport(canvas, container) {
    if (!canvas.isConnected || canvas.hidden || canvas.offsetParent === null) return false;
    const r = canvas.getBoundingClientRect();
    if (r.width < 10) return false;
    const margin = 800;
    if (container && container.classList?.contains("reader-pages")) {
      const cr = container.getBoundingClientRect();
      return r.bottom >= cr.top - margin && r.top <= cr.bottom + margin;
    }
    const vh = globalThis.window?.innerHeight || 900;
    return r.bottom >= -margin && r.top <= vh + margin;
  }

  async function renderCanvas(canvas, doc) {
    if (!canvas.isConnected || canvas.hidden || canvas.offsetParent === null) return;
    const cssWidth = canvas.getBoundingClientRect().width || canvas.clientWidth;
    if (cssWidth < 20) return;
    const dpr = Math.min(globalThis.window?.devicePixelRatio || 1, 3);
    const targetPx = Math.min(Math.round(cssWidth * dpr), 4096);
    const prev = canvasState.get(canvas);
    if (prev && prev.renderedPx && !prev.task && Math.abs(prev.renderedPx - targetPx) / prev.renderedPx < 0.08) return;
    if (prev?.task) {
      try { prev.task.cancel(); } catch {}
    }
    const token = (prev?.token || 0) + 1;
    const state = { token, renderedPx: prev?.renderedPx || 0, task: null };
    canvasState.set(canvas, state);
    try {
      const pageNum = Number(canvas.dataset.pdfPage);
      if (!pageNum || pageNum > doc.numPages) { fallbackPage(canvas); return; }
      const page = await doc.getPage(pageNum);
      if (canvasState.get(canvas)?.token !== token || !canvas.isConnected || canvas.hidden) return;
      const base = page.getViewport({ scale: 1 });
      if (base.width > 0 && base.height > 0) {
        canvas.style.aspectRatio = base.width + " / " + base.height;
      }
      const scale = Math.min(targetPx / base.width, 4096 / base.height);
      const viewport = page.getViewport({ scale });
      const off = document.createElement("canvas");
      off.width = Math.max(1, Math.floor(viewport.width));
      off.height = Math.max(1, Math.floor(viewport.height));
      const offCtx = off.getContext("2d", { alpha: false });
      offCtx.fillStyle = "#ffffff";
      offCtx.fillRect(0, 0, off.width, off.height);
      const task = page.render({ canvasContext: offCtx, viewport });
      state.task = task;
      await task.promise;
      if (canvasState.get(canvas)?.token !== token || !canvas.isConnected || canvas.hidden) return;
      canvas.width = off.width;
      canvas.height = off.height;
      const ctx = canvas.getContext("2d", { alpha: false });
      ctx.drawImage(off, 0, 0);
      state.task = null;
      state.renderedPx = off.width;
      canvas.dataset.pdfRendered = String(off.width);
    } catch (err) {
      if (err?.name === "RenderingCancelledException") return;
      if (canvasState.get(canvas)?.token === token) {
        state.task = null;
        if (!state.renderedPx) fallbackPage(canvas);
      }
    }
  }

  function renderVisible(container) {
    const doc = container._pdfDoc;
    if (!doc || container.dataset.pdfFallback === "1") return;
    for (const canvas of container.querySelectorAll("canvas.pdf-canvas")) {
      if (isNearViewport(canvas, container)) renderCanvas(canvas, doc);
    }
  }

  function mountContainer(container) {
    const url = container.dataset.pdfUrl;
    if (!url) return;
    if (container._pdfMountedUrl === url) {
      renderVisible(container);
      return;
    }
    container._pdfMountedUrl = url;
    const oldObs = observers.get(container);
    if (oldObs) { oldObs.disconnect(); observers.delete(container); }
    const readyPromise = getDoc(url).then(async doc => {
      if (!container.isConnected || container._pdfMountedUrl !== url) return;
      container._pdfDoc = doc;
      try {
        const first = await doc.getPage(1);
        const vp = first.getViewport({ scale: 1 });
        if (vp.width > 0 && vp.height > 0) {
          const ratio = vp.width + " / " + vp.height;
          for (const canvas of container.querySelectorAll("canvas.pdf-canvas")) {
            canvas.style.aspectRatio = ratio;
          }
        }
      } catch {}
      if (typeof IntersectionObserver !== "undefined") {
        const root = container.classList?.contains("reader-pages") ? container : null;
        const obs = new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (entry.isIntersecting) renderCanvas(entry.target, doc);
          }
        }, { root, rootMargin: "800px 0px", threshold: 0 });
        for (const canvas of container.querySelectorAll("canvas.pdf-canvas")) obs.observe(canvas);
        observers.set(container, obs);
      } else {
        for (const canvas of container.querySelectorAll("canvas.pdf-canvas")) renderCanvas(canvas, doc);
      }
      renderVisible(container);
    }).catch(() => {
      if (container.isConnected && container._pdfMountedUrl === url) fallbackContainer(container);
    });
    readyMap.set(container, readyPromise);
  }

  function containersIn(root) {
    if (!root || !root.querySelectorAll) return [];
    const list = [...root.querySelectorAll("[data-pdf-url]")];
    if (root.matches?.("[data-pdf-url]")) list.unshift(root);
    return list;
  }

  function mount(root) {
    for (const c of containersIn(root || document)) mountContainer(c);
  }

  function refresh(root, immediate = false) {
    const run = () => {
      for (const c of containersIn(root || document)) {
        if (c._pdfDoc) renderVisible(c);
        else mountContainer(c);
      }
    };
    if (immediate) { run(); return; }
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(run, 100);
  }

  async function ready(pages) {
    const set = new Set();
    for (const p of pages || []) {
      const c = p.closest?.("[data-pdf-url]");
      if (c && readyMap.has(c)) set.add(readyMap.get(c));
    }
    if (!set.size) return;
    await Promise.race([Promise.all([...set]), new Promise(r => setTimeout(r, 2000))]);
  }

  if (globalThis.window) {
    globalThis.window.PaperroomPdf = { mount, refresh, ready };
    globalThis.window.addEventListener?.("resize", () => refresh(document));
    if (globalThis.document?.querySelector?.("[data-pdf-url]")) mount(globalThis.document);
  }
})();

/* Read-only reference pages are kept outside the editing form so flipping
   versions or importing an old draft preserves typed outlines and review notes.
   Desktop shows before and after side by side; narrow screens stack the two
   panes and flip between them at the same reading spot. */
(() => {
  "use strict";
  const reader = el("document-reader");
  const form = el("reader-import");
  const panels = el("reader-panes");
  const flipBar = el("reader-flip");
  const mode = name => reader.querySelector('input[name="reader-mode"][value="'+name+'"]');
  const narrow = window.matchMedia ? window.matchMedia("(max-width:720px)") : {matches:false};
  let section = "", documents = [], before = "", after = "", single = "", comparing = false;
  let showing = "after", zoom = 1, syncScroll = true, drawn = "", lastField = null;
  let generation = 0, spots = new Map(), arrived = null, quiet = null, jumps = new Map();
  const memory = new Map();

  function remembered(key, fallback) {
    try { const v = localStorage.getItem("paperroom-reader:"+key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  }
  function remember(key, value) {
    try { localStorage.setItem("paperroom-reader:"+key, JSON.stringify(value)); } catch {}
  }
  // Each side scrolls on its own unless the author turns syncing on.
  syncScroll = remembered("sync-v2", false) === true;

  const byId = id => documents.find(item => item.id === id);
  function created(doc) { return String(doc?.created || ""); }
  function documentLabel(doc) {
    return [versionName(doc), localDate(created(doc))].filter(Boolean).join(" · ");
  }
  function tag(doc) { return "V" + (doc.display_number ?? doc.number); }
  function sideOf(doc, side) {
    if (side === "before" || side === "after") return side;
    return doc.id === after ? "after" : doc.id === before ? "before" : "";
  }

  function latest(doc) {
    return documents.length > 1 && !documents.some(item => item.number > doc.number);
  }
  function pane(doc, side) {
    const caption = tag(doc);
    const version = sideOf(doc, side);
    const options = documents.map(item => '<option value="'+esc(item.id)+'"'+(item.id===doc.id?' selected':'')+'>'+
      esc(documentLabel(item))+'</option>').join("");
    // The version's name is its picker: one control says which version this side shows.
    const picker = documents.length > 1
      ? '<select class="reader-picker" data-reader-side="'+side+'" aria-label="这一侧显示的版本" translate="no">'+options+'</select>'
      : '<strong class="reader-picker" translate="no">'+esc(documentLabel(doc))+'</strong>';
    const pdf = doc.pdf_url
      ? '<a href="'+esc(doc.pdf_url)+'" target="_blank" rel="noopener">打开 PDF</a>'
      : '<small>旧版仅存页图</small>';
    const pages = Array.from({length:doc.pages}, (_, i) => {
      const alt = caption + " · 第 " + (i+1) + " 页";
      const imgSrc = pinnedVersionUrl(doc.page_url+String(i+1));
      const body = doc.pdf_url
        ? '<canvas class="pdf-canvas" data-pdf-page="'+(i+1)+'" role="img" aria-label="'+esc(alt)+'"></canvas><img data-fallback-src="'+esc(imgSrc)+'" alt="'+esc(alt)+'" hidden>'
        : '<img src="'+esc(imgSrc)+'" alt="'+esc(alt)+'">';
      return '<figure><figcaption>'+esc(caption)+' · 第 '+(i+1)+' / '+doc.pages+' 页</figcaption>'+body+'</figure>';
    }).join("");
    return '<section class="reader-pane" data-pane="'+side+'" data-version="'+version+'" data-doc="'+esc(doc.id)+'"><header class="reader-pane-head">'+
      '<span class="version-tag '+version+'">'+esc(caption)+'</span>'+picker+
      (latest(doc)?'<span class="latest-badge">最新</span>':'')+
      '<span class="reader-tail"><span class="page-count" aria-hidden="true">共 '+doc.pages+' 页</span>'+pdf+'</span>'+
      '</header><div class="reader-pages"'+(doc.pdf_url?' data-pdf-url="'+esc(doc.pdf_url)+'"':'')+' role="region" aria-label="'+esc(caption)+'" tabindex="0">'+pages+'</div></section>';
  }

  /* Spots are kept per document so returning to a version lands where it was left. */
  const scroller = side => panels.querySelector('[data-pane="'+side+'"] .reader-pages');
  const paneDoc = side => panels.querySelector('[data-pane="'+side+'"]')?.dataset.doc;
  const figures = box => box ? box.querySelectorAll("figure") : [];
  function line(box) { const r = box.getBoundingClientRect(); return r.top + r.height/3; }
  function spotOf(box) {
    if (!box || !box.getBoundingClientRect().height) return null;
    const spot = readSpot(figures(box), line(box));
    if (spot) spot.x = box.scrollWidth > box.clientWidth ? (box.scrollLeft + box.clientWidth/2)/box.scrollWidth : 0.5;
    return spot;
  }
  async function place(box, spot) {
    if (!box) return;
    if (!spot) {
      // Enlarged pages open centred, which crops the margins and keeps the text column.
      await pagesReady(figures(box), 0);
      box.scrollLeft = (box.scrollWidth - box.clientWidth) / 2;
      return;
    }
    quiet = box;
    await placeSpot(figures(box), spot, line(box), dy => { box.scrollTop += dy; });
    if (box.scrollWidth > box.clientWidth) box.scrollLeft = (spot.x ?? 0.5)*box.scrollWidth - box.clientWidth/2;
    requestAnimationFrame(() => { if (quiet === box) quiet = null; });
  }
  /* Opened from the outline: start the page with that section or paragraph at the top. */
  async function jumpTo(box, index) {
    if (!box) return;
    const list = [...figures(box)];
    const target = list[Math.min(index, list.length - 1)];
    if (!target) return;
    await pagesReady(list, index);
    quiet = box;
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 6;
    requestAnimationFrame(() => { if (quiet === box) quiet = null; });
    jumps.delete(box.closest(".reader-pane")?.dataset.doc);
  }
  function saveSpots() {
    for (const node of panels.querySelectorAll(".reader-pane")) {
      const spot = spotOf(node.querySelector(".reader-pages"));
      if (spot) spots.set(node.dataset.doc, spot);
    }
  }
  function sides() { return comparing ? ["before","after"] : ["only"]; }
  function visibleSide() { return comparing ? (narrow.matches ? showing : "after") : "only"; }

  function paint() {
    mode("single").checked = !comparing;
    mode("compare").checked = comparing;
    mode("compare").disabled = documents.length < 2;
    el("reader-modes").hidden = documents.length < 2;
    panels.classList.toggle("compare", comparing);
    panels.dataset.showing = showing;
    panels.style.setProperty("--zoom", String(zoom));
    for (const side of ["before","after"]) {
      const node = panels.querySelector('[data-pane="'+side+'"]');
      if (node) node.inert = comparing && narrow.matches && side !== showing;
    }
    const pair = flippable();
    if (!comparing && pair) showing = single === before ? "before" : "after";
    flipBar.hidden = !pair;
    flipBar.classList.toggle("single", !comparing);
    flipBar.innerHTML = pair ? ["before","after"].map(side => '<button type="button" data-flip="'+side+'" aria-pressed="'+
      (showing===side)+'"><b>'+esc(tag(byId(side==="before"?before:after)))+'</b><span translate="no">'+esc(versionName(byId(side==="before"?before:after)))+
      '</span></button>').join("") : "";
    el("reader-sync-label").hidden = !comparing;
    el("reader-sync").checked = syncScroll;
    el("reader-zoom-level").textContent = Math.round(zoom * 100) + "%";
    el("reader-zoom-level").setAttribute("aria-pressed", String(zoom === 1));
    el("reader-title").textContent = comparing ? "版本对照" : "排版版本";
    el("reader-alone").textContent = aloneMessage();
    el("reader-alone").hidden = !aloneMessage();
  }
  function flippable() { return Boolean(comparing && narrow.matches && byId(before) && byId(after)); }
  function aloneMessage() {
    if (documents.length !== 1) return "";
    return "目前只有这一个版本。以后在原对话里让 AI 保存新版本，就能在这里对照。";
  }

  async function draw() {
    const ids = comparing ? [before, after] : [single];
    const key = (comparing ? "c:" : "s:") + ids.join("|") + ":" + documents.map(d => d.id).join(",");
    if (key !== drawn) {
      saveSpots();
      drawn = key;
      panels.innerHTML = !documents.length
        ? '<p class="empty">本节还没有排版稿。改写已有章节时，AI 会先保存原稿排版，发布的新版也会出现在这里。</p>'
        : comparing ? pane(byId(before),"before")+pane(byId(after),"after") : pane(byId(single),"only");
      paint();
      window.PaperroomPdf?.mount(panels);
      await Promise.all(sides().map(side => jumps.has(paneDoc(side))
        ? jumpTo(scroller(side), jumps.get(paneDoc(side))) : place(scroller(side), spots.get(paneDoc(side)))));
    } else {
      paint();
      window.PaperroomPdf?.refresh(panels);
    }
    updateCounts();
  }

  function updateCounts() {
    for (const node of panels.querySelectorAll(".reader-pane")) {
      const box = node.querySelector(".reader-pages"), count = node.querySelector(".page-count");
      const spot = box && box.getBoundingClientRect().height ? readSpot(figures(box), line(box)) : null;
      const total = figures(box).length;
      if (count && total) count.textContent = spot ? "第 "+(spot.page+1)+" / "+total+" 页" : "共 "+total+" 页";
    }
  }

  async function flip(side) {
    if (!flippable() || side === showing) return;
    if (!comparing) {
      // One version at a time: the other version opens at the same reading spot.
      const now = spotOf(scroller("only")), target = side === "before" ? before : after;
      if (now) spots.set(target, anchorSpot(single, target, now));
      single = target; showing = side;
      pinComparison();
      await draw();
      flipBar.querySelector('[data-flip="'+side+'"]')?.focus({preventScroll:true});
      return;
    }
    const from = scroller(showing), now = spotOf(from);
    const stayed = arrived?.side === showing && spotDistance(arrived.spot, now) < 0.03;
    if (now) spots.set(paneDoc(showing), now);
    showing = side;
    paint();
    window.PaperroomPdf?.refresh(panels, true);
    const target = scroller(side);
    // Visiting the other version without scrolling returns exactly where it was;
    // after reading on, the other version follows to the matching spot.
    if (!stayed || !spots.get(paneDoc(side))) await place(target, anchorSpot(paneDoc(side === "before" ? "after" : "before"), paneDoc(side), now));
    arrived = {side, spot: spotOf(target)};
    updateCounts();
    flipBar.querySelector('[data-flip="'+side+'"]')?.focus({preventScroll:true});
  }

  function setPair(pair, items, mode) {
    documents = items;
    before = pair.before?.id || "";
    after = pair.after?.id || "";
    single = after;
    comparing = Boolean(before && after) && mode !== "latest";
  }
  /* Versions shift text between pages. Carry a reading spot to the other version by the
     last section or paragraph that starts at or before it, keeping the distance from it. */
  function anchorSpot(fromId, toId, spot) {
    const from = byId(fromId), to = byId(toId);
    if (!spot || !from?.map || !to?.map || fromId === toId) return spot;
    const page = spot.page + 1;
    let best = null;
    for (const [sid, place] of Object.entries(from.map)) {
      const marks = [[sid, null, place.page], ...Object.entries(place.paragraphs || {}).map(([pid, pg]) => [sid, pid, pg])];
      for (const [s, p, pg] of marks) if (pg && pg <= page && (!best || pg >= best.page)) best = {s, p, page: pg};
    }
    if (!best) return spot;
    const target = best.p ? to.map[best.s]?.paragraphs?.[best.p] : to.map[best.s]?.page;
    return target ? {page: target - 1 + page - best.page, f: spot.f} : spot;
  }

  function message(txt="", failed=false) {
    const status=el("reader-message");
    status.textContent=txt; status.classList.toggle("error",failed);
  }
  function showImport(open) {
    form.hidden=!open;
    el("toggle-import").setAttribute("aria-expanded",String(open));
  }
  function selectSource() {
    const upload=el("reader-source").value==="file";
    el("reader-upload-label").hidden=!upload; el("reader-path-label").hidden=upload;
    el("reader-path-hint").hidden=upload;
    el("reader-upload").disabled=!upload; el("reader-path").disabled=upload;
    el("reader-path").required=!upload;
  }

  function stash() {
    if (!section) return;
    saveSpots();
    memory.set(section, {pair:before+"|"+after, comparing, showing, single, zoom, spots:new Map(spots)});
  }

  function openReader(selection={}) {
    section="versions";
    ++generation;
    el("reader-section").textContent="";
    const items=versionDocs();
    const archive=arr(data.archived_versions);
    el("manage-versions").hidden=!items.some(v=>v.number!==0)&&!archive.length;
    const pair=items.length?readerPair(items,selection):null;
    if (!pair) {
      if (!reader.open) reader.showModal();
      documents=items; before=""; after=""; single=""; comparing=false; drawn="";
      panels.replaceChildren();
      reader.querySelector(".reader-tools").hidden=true;
      el("reader-alone").hidden=true; showImport(false);
      const removed=archive.filter(v=>[selection.before,selection.after].some(id=>id!=null&&String(v.number)===String(id)));
      if(removed.length){
        message("该版 PDF 已清理");
        panels.innerHTML='<div><h3>已清理版本的批注</h3>'+removed.map(v=>'<p>'+archiveReviewLink(v)+'</p>').join("")+'</div>';
        return false;
      }
      message(items.length?"所选版本不存在。":data.tex_available===false?"这台电脑没有 LaTeX 编译器。保存版本时会直接使用 AI 编译好的 PDF，页码按文字搜索定位，偶尔会偏一页。写大纲、起草和查看版本都不受影响；需要更准的定位时，可在终端运行 brew install tectonic。":"还没有排版版本。觉得某一版值得留下时，在原对话里说「把这一版放进 Paperroom」。",Boolean(items.length));
      return false;
    }
    reader.querySelector(".reader-tools").hidden=false;
    setPair(pair, items, selection.mode);
    showing="after"; zoom=narrow.matches?1.3:1; spots=new Map(); jumps=new Map(); arrived=null; drawn="";
    const saved=memory.get(section);
    if (route.section) {
      // Opened from the outline: every version starts at that section or paragraph's page.
      for (const doc of items) jumps.set(doc.id, anchorPage(doc, route.section, route.paragraph) - 1);
      if (saved) zoom = saved.zoom;
    } else if (selection.before == null && !selection.mode && saved && saved.pair===before+"|"+after) {
      ({comparing, showing, zoom} = saved);
      single=saved.single; spots=new Map(saved.spots);
    }
    form.reset(); selectSource(); el("reader-fields").disabled=false;
    el("toggle-import").hidden=true;
    showImport(false);
    message();
    if (!reader.open) reader.showModal();
    draw();
    return true;
  }

  function pinComparison(){
    const selected=byId(single);
    const one=selected?.id===before?byId(after):byId(before);
    setPanelRoute("versions",{before:comparing?byId(before)?.number:one?.number,after:comparing?byId(after)?.number:selected?.number,mode:comparing?"compare":"latest"});
  }
  // Outline and review drafts have their own optimistic locks; only replace the version catalog.
  function updateVersionList(fresh){
    const reviewing=route.view==="review", old=reviewing?currentRev():null;
    const previous=data.versions;
    const archived=data.archived_versions;
    if(reviewing)preserve();
    data.versions=arr(fresh.versions);
    data.archived_versions=arr(fresh.archived_versions);
    if(reviewing && (JSON.stringify(previous)!==JSON.stringify(data.versions)||
        JSON.stringify(archived||[])!==JSON.stringify(data.archived_versions))){
      if(old && (data.archived_versions.some(v=>v.number===old.number) || (model?.dirty && currentRev()?.number!==old.number))){
        route.revision=old.number; selectedRevision=old.number+1; saveRoute(true);
      }
      initModel();render();
    }
  }

  const manager=el("version-manager");
  let choices=[], removed=new Set(), sending=false;
  const noteCount=v=>arr(v.notes).length;
  const versionTitle=v=>versionName({...v,title:v.label});
  function renderCleanup(preview){
    const content=el("cleanup-body"), history=arr(data.archived_versions);
    const rows=choices.map(v=>{
      const input='<input type="checkbox" data-clean-version="'+v.number+'"'+(removed.has(v.number)?' checked':'')+(v.number===0?' disabled':'')+'>';
      const title='<span translate="no">'+esc(versionTitle(v))+'</span>';
      const count='<small>'+esc(tr("批注"))+' '+noteCount(v)+'</small>';
      return '<label class="cleanup-row">'+input+title+count+'</label>';
    });
    if(preview){
      let next=0;
      const result=choices.map(v=>{
        const kept=!removed.has(v.number);
        const suffix=kept?'V'+(v.number===0?0:++next):tr("清理 PDF");
        return '<li class="cleanup-row"><span translate="no">'+esc(versionTitle(v))+'</span><span>→</span><strong>'+esc(suffix)+'</strong>'+
          (kept?'':'<small>'+esc(tr("批注"))+' '+noteCount(v)+'</small>')+'</li>';
      });
      content.innerHTML='<p>清理后无法再查看所选 PDF 和页图。批注和回应仍可查阅。</p><ul>'+result.join("")+'</ul>';
    }else{
      const older=history.length?'<details><summary>已清理版本的批注</summary><ul>'+
        history.map(v=>'<li>'+archiveReviewLink(v)+'</li>').join("")+'</ul></details>':'';
      content.innerHTML=(choices.some(v=>v.number!==0)?'<p>勾选要清理的排版副本。保留的修订稿会按顺序重新编号。</p>':'')+rows.join("")+older;
    }
    el("edit-cleanup").hidden=!preview; el("confirm-cleanup").hidden=!preview;
    el("preview-cleanup").hidden=preview||!choices.some(v=>v.number!==0);
    el("preview-cleanup").disabled=!removed.size;
  }
  el("manage-versions").addEventListener("click",()=>{
    choices=arr(data.versions).slice();removed=new Set();
    el("cleanup-status").textContent="";renderCleanup(false);manager.showModal();
  });
  el("cleanup-body").addEventListener("change",e=>{
    const box=e.target.closest("[data-clean-version]"); if(!box)return;
    const id=Number(box.dataset.cleanVersion);
    if(box.checked)removed.add(id);else removed.delete(id);
    el("preview-cleanup").disabled=!removed.size;
  });
  el("cancel-cleanup").addEventListener("click",()=>manager.close());
  manager.addEventListener("cancel",e=>{if(sending)e.preventDefault()});
  el("preview-cleanup").addEventListener("click",()=>{if(removed.size){renderCleanup(true);el("edit-cleanup").focus()}});
  el("edit-cleanup").addEventListener("click",()=>{renderCleanup(false);el("cleanup-body").querySelector("input:checked")?.focus()});
  el("confirm-cleanup").addEventListener("click",async()=>{
    if(sending||!removed.size)return;
    sending=true;
    const visit=generation,navigation=loadId;
    const buttons=[el("cancel-cleanup"),el("edit-cleanup"),el("confirm-cleanup")];
    buttons.forEach(b=>b.disabled=true);el("cleanup-status").textContent="";
    try{
      const response=await fetch("/api/workspace",{method:"POST",
        headers:{"Content-Type":"application/json","X-Paperroom-Token":window.roomToken,"X-Paperroom-Generation":window.paperroomGeneration||""},
        body:JSON.stringify({action:"cleanup_versions",numbers:[...removed],expected_numbers:choices.map(v=>v.number),expected_notes:choices.map(noteCount)})});
      const result=await response.json();
      if(visit!==generation||navigation!==loadId)return;
      if(!response.ok)throw Error(result.error||"提交失败。");
      manager.close();updateVersionList(result);
      if(openReader())pinComparison();else setPanelRoute("versions");
      message("已整理排版版本。");
    }catch(err){
      // Rebuild the preview after a conflict (including a note or version saved by another window).
      if(visit!==generation||navigation!==loadId)return;
      try{
        const snapshot=await fetchData(dataUrl());
        if(visit!==generation||navigation!==loadId)return;
        updateVersionList(snapshot);choices=arr(snapshot.versions).slice();removed=new Set();renderCleanup(false);
      }catch{}
      el("cleanup-status").textContent=err.message;
    }finally{sending=false;buttons.forEach(b=>b.disabled=false)}
  });
  window.openPaperroomComparison=openReader;
  document.addEventListener("focusin", e => {
    if (e.target.closest?.("#note-editor, #author-form")) lastField = e.target;
  });
  document.addEventListener("click", async e=>{
    if (!e.target.closest("#open-document-reader")) return;
    const requestedSection=route.section, navigation=loadId, request=++generation;
    try {
      // A new version can arrive while an unsent review keeps the editor on its
      // old snapshot. Refresh only the version list before choosing the pair.
      const fresh=await fetchData(dataUrl());
      if (request!==generation || navigation!==loadId || route.section!==requestedSection) return;
      updateVersionList(fresh);
      if (openReader()) pinComparison();
    } catch (err) {
      if (request===generation && navigation===loadId) notice(err.message,true);
    }
  });
  el("close-reader").addEventListener("click",()=>reader.close());
  reader.addEventListener("close",()=>{
    clearPanelRoute("versions");
    stash();
    ++generation;
    section="";
    // Return to the half-written observation so the author can keep typing.
    const fine=window.matchMedia?.("(pointer:fine)").matches;
    const target=fine&&lastField?.isConnected?lastField:el("open-document-reader");
    target?.focus({preventScroll:true});
  });
  el("toggle-import").addEventListener("click",()=>{
    showImport(form.hidden);
    if (!form.hidden) el("reader-source").focus();
  });
  el("reader-source").addEventListener("change",selectSource);
  flipBar.addEventListener("click", e => {
    const button = e.target.closest("[data-flip]");
    if (button) flip(button.dataset.flip);
  });
  /* One version at a time: ←/→ step to the earlier or later version at the same spot. */
  async function step(delta) {
    const list = documents.slice().sort((a, b) => a.number - b.number);
    const index = list.findIndex(d => d.id === single), target = list[index + delta];
    if (!target) return;
    const now = spotOf(scroller("only"));
    if (now) spots.set(target.id, anchorSpot(single, target.id, now));
    single = target.id;
    pinComparison();
    await draw();
  }
  reader.addEventListener("keydown", e => {
    if (e.target.matches("input,select,textarea") || e.altKey || e.metaKey || e.ctrlKey) return;
    if (!comparing && documents.length > 1 && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      const box = e.target.closest?.(".reader-pages");
      if (box && box.scrollWidth > box.clientWidth + 1) return;
      e.preventDefault();
      step(e.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (!flippable()) return;
    // Enlarged pages keep the arrows for sideways scrolling.
    const box = e.target.closest?.(".reader-pages");
    if (box && box.scrollWidth > box.clientWidth + 1) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      flip(e.key === "ArrowLeft" ? "before" : "after");
    }
  });
  reader.addEventListener("change", async e=>{
    if (e.target.name==="reader-mode") {
      saveSpots();
      comparing=e.target.value==="compare" && documents.length>1;
      if (!comparing) single = showing==="before"&&byId(before) ? before : after||single;
      pinComparison();
      await draw();
      return;
    }
    if (e.target.id==="reader-sync") {
      syncScroll=e.target.checked; remember("sync-v2", syncScroll);
      return;
    }
    const side=e.target.dataset.readerSide;
    if (!side) return;
    saveSpots();
    if (side==="only") single=e.target.value;
    else {
      const other=side==="before"?after:before;
      // Picking the version shown on the other side swaps the two; otherwise only this side changes.
      if (e.target.value===other) [before, after]=[after, before];
      else if (side==="before") before=e.target.value; else after=e.target.value;
    }
    pinComparison();
    await draw();
    panels.querySelector('[data-reader-side="'+side+'"]')?.focus({preventScroll:true});
  });

  /* Smooth zoom: − / + step through sizes, the percentage returns to fit-width, and
     ⌘/Ctrl + scroll or a trackpad pinch zooms continuously. The reading spot stays put. */
  const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  async function setZoom(value) {
    const next = Math.min(3, Math.max(0.5, Math.round(value * 100) / 100));
    if (next === zoom) return;
    saveSpots();
    zoom = next;
    paint();
    await Promise.all(sides().map(side => place(scroller(side), spots.get(paneDoc(side)))));
    window.PaperroomPdf?.refresh(panels);
    updateCounts();
  }
  reader.addEventListener("click", e => {
    const kind = e.target.closest?.("[data-zoom]")?.dataset.zoom;
    if (kind === "fit") setZoom(1);
    else if (kind === "in") setZoom(ZOOMS.find(z => z > zoom + 0.001) ?? 3);
    else if (kind === "out") setZoom([...ZOOMS].reverse().find(z => z < zoom - 0.001) ?? 0.5);
  });
  let pinch = 0, pinchFrame = 0;
  panels.addEventListener("wheel", e => {
    if (!(e.ctrlKey || e.metaKey) || !e.target.closest?.(".reader-pages")) return;
    e.preventDefault();  // a trackpad pinch arrives as ctrl + wheel
    pinch += e.deltaY;
    if (pinchFrame) return;
    pinchFrame = requestAnimationFrame(() => {
      const factor = Math.exp(-pinch / 300);
      pinch = 0; pinchFrame = 0;
      setZoom(zoom * factor);
    });
  }, {passive: false});

  /* Syncing follows the side the author is using (mouse, trackpad, keys or touch), so
     either side can lead and the follower's own scrolling never feeds back. */
  let leader = null, ticking = false;
  for (const type of ["wheel", "pointerdown", "touchstart", "keydown"]) {
    panels.addEventListener(type, e => { leader = e.target.closest?.(".reader-pages") || leader; }, {capture: true, passive: true});
  }
  panels.addEventListener("scroll", e => {
    const box = e.target;
    if (!box.classList?.contains("reader-pages")) return;
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      updateCounts();
      if (!comparing || !syncScroll || narrow.matches || quiet === box || box !== leader) return;
      const side = box.closest(".reader-pane").dataset.pane, otherSide = side === "before" ? "after" : "before";
      const other = scroller(otherSide);
      const spot = anchorSpot(paneDoc(side), paneDoc(otherSide), spotOf(box));
      if (!other || !spot) return;
      placeSpot(figures(other), spot, line(other), dy => { other.scrollTop += dy; });
    });
  }, true);
  narrow.addEventListener?.("change", () => { if (reader.open) { paint(); updateCounts(); } });

  form.addEventListener("submit",async e=>{
    e.preventDefault();
    if (el("reader-fields").disabled) return;
    const targetSection=section, request=generation;
    const title=el("reader-label").value.trim(), pages=el("reader-pages").value.trim()||"all";
    const headers={"X-Paperroom-Token":window.roomToken,"X-Paperroom-Generation":window.paperroomGeneration||""};
    let url, body;
    if (el("reader-source").value==="file") {
      body=el("reader-upload").files[0];
      if (!body) {message("请选择编译好的 PDF 文件。",true);return}
      if (body.size>32*1024*1024) {message("请选择不超过 32 MiB 的 PDF。",true);return}
      const params=new URLSearchParams({title:title||body.name,pages});
      url="/api/sections/"+encode(targetSection)+"/references?"+params;
      headers["Content-Type"]="application/pdf";
    } else {
      const path=el("reader-path").value.trim();
      if (!/\.(tex|pdf)$/i.test(path)) {message("请输入论文目录内的 .tex 或 .pdf 文件路径。",true);return}
      const key=/\.tex$/i.test(path)?"tex":"pdf";
      url="/api/workspace";
      body=JSON.stringify({action:"reference",section:targetSection,title:title||path.split("/").pop(),pages,[key]:path});
      headers["Content-Type"]="application/json";
    }
    el("reader-fields").disabled=true;
    message("正在准备排版稿…");
    try {
      const response=await fetch(url,{method:"POST",headers,body});
      const changed=await response.json();
      if (!response.ok) throw Error(changed.error||"导入失败。");
      if (request!==generation || targetSection!==route.section) return;
      const items=arr(changed.review?.documents);
      const newRef=items.find(doc=>doc.id===changed.reference_id);
      if (!newRef) throw Error("请重新打开章节参考稿，检查导入结果。");
      // Keep the local author model and its optimistic-lock version intact.
      if (data.review) data.review.documents=items;
      setPair({before:null,after:newRef});
      await draw(); pinComparison();
      form.reset(); selectSource(); showImport(false);
      message("参考稿已保存。");
    } catch (err) {
      if (request===generation) message(err.message||"导入失败，请重试。",true);
    } finally {
      if (request===generation) el("reader-fields").disabled=false;
    }
  });

  window.addEventListener("popstate",()=>{if (reader.open) reader.close()});
})();

/* Writing timestamps */
(() => {
  const dialog = el("time-journal");
  const list = el("journal-events");
  const status = el("journal-status");
  const authority = el("journal-authority");
  const labels = {
    paper_outline: "论文大纲已提交",
    paper_outline_proposed: "AI 草拟了章节安排",
    paper_outline_adopted: "作者采用了章节安排",
    paper_hint: "AI 给出了整篇大纲参考",
    paper_polish_adopted: "AI 已按作者要求润色章节安排",
    paragraph_polish_adopted: "AI 已按作者要求润色逐句意图",
    section_hint: "AI 给出了段落安排参考",
    sentence_reference: "AI 给出了逐句参考",
    section_outline: "章节段落大纲已提交",
    section_polish_proposed: "AI 提出了段落大纲润色建议",
    section_polish_adopted: "作者采纳了段落大纲润色",
    paragraph_outline: "段内逐句大纲已提交",
    section_published: "整节成稿已发布",
    section_reviewed: "整节审阅已提交",
    version_saved: "排版版本已保存",
    version_reviewed: "版本审阅已提交",
    versions_cleaned: "排版版本已整理",
    checkpoint_restored: "已从项目存档恢复"
  };
  let journal = null;
  let generation = 0;
  let pendingStamp = null;
  let rangeRequest = 0;
  let exportRevision = 0;
  let previewFile = null;

  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle("error", error);
  }

  function timestamp(value) {
    if (!value || !/(Z|[+-]\d\d:\d\d)$/i.test(value)) return "时间未知";
    const date = new Date(value.replace(/(\.\d{3})\d+/, "$1"));
    if (Number.isNaN(date.getTime())) return "时间未知";
    const utc = date.toISOString();
    return '<time datetime="' + utc + '">' + utc.slice(0, 19).replace("T", " ") + ' UTC</time>';
  }

  function eventTitle(event) {
    const title = [labels[event.kind] || "写作记录"];
    if (event.section) {
      const section = [...arr(data?.outline?.sections), ...arr(data?.archived)].find(s => s.id === event.section);
      title.push(section?.title || event.section);
      if (event.paragraph) {
        const index = arr(section?.paragraphs).findIndex(p => p.id === event.paragraph);
        title.push(index < 0 ? event.paragraph : "现第 " + (index + 1) + " 段");
      }
    }
    if (event.revision != null) {
      const whole=event.kind==="version_saved"||event.kind==="version_reviewed";
      const active=whole&&arr(data?.versions).find(v=>v.number===event.revision);
      const archived=whole&&arr(data?.archived_versions).find(v=>v.number===event.revision);
      if(archived)title.push(archiveVersionName(archived));
      else if(active)title.push("V"+(active.display_number??active.number)+" · #"+active.number);
      else title.push("版本 " + event.revision);
    }
    if (event.kind === "checkpoint_restored" && event.summary?.commit) {
      title.push(event.summary.commit);
    }
    return esc(title.join(" · "));
  }

  function syncSettingsUI(result) {
    const autoBox = el("tsa-auto-seal");
    const preset = el("tsa-preset");
    const input = el("tsa-url-input");
    const pendingBar = el("journal-pending-bar");
    const pendingText = el("journal-pending-text");
    if (autoBox && "auto_seal" in result) autoBox.checked = !!result.auto_seal;
    if (preset && input && "tsa_url" in result) {
      const url = result.tsa_url || "";
      const presets = ["https://timestamp.digicert.com", "https://freetsa.org/tsr"];
      if (!url) {
        preset.value = presets[0];
        input.hidden = true;
        input.value = "";
      } else if (presets.includes(url)) {
        preset.value = url;
        input.hidden = true;
        input.value = url;
      } else {
        preset.value = "custom";
        input.hidden = false;
        input.value = url;
      }
    }
    if (pendingBar && pendingText) {
      const count = result.pending_count || 0;
      pendingBar.hidden = !count;
      if (count) pendingText.textContent = "有 " + count + " 条记录处于「待封存」状态，联网后可立即补盖时间戳。";
    }
  }

  function render(result) {
    journal = result;
    const events = result.events;
    syncSettingsUI(result);
    authority.hidden = !events.length;
    authority.textContent = result.tsa_configured
      ? "申请时，Paperroom 会将该条记录的加盐摘要发送给 " + (result.authority || "配置的时间戳服务") + "。"
      : "当前未配置第三方时间戳服务，新提交会使用本机时间。";
    list.innerHTML = events.slice().reverse().map(event => {
      const receipt = event.receipt;
      const pending = !receipt && event.pending_seal;
      const receiptLine = receipt
        ? '<p>第三方签发　' + timestamp(receipt.verified_at) + ' · ' + esc(receipt.authority || "时间戳服务") + '</p>'
        : (pending
          ? '<p>第三方签发　<span class="journal-badge-pending">待封存</span> ' + esc(pending.error || "") + '</p>'
          : '<p>第三方签发　尚无回执</p>');
      const action = !receipt && result.tsa_configured
        ? '<button type="button" class="secondary" data-stamp-seq="' + esc(event.seq) + '">' + (pending ? "补盖第三方时间戳" : "申请第三方时间戳") + '</button>' : "";
      return '<li><h3>' + eventTitle(event) + '</h3><p>本机记录　' + timestamp(event.recorded_at) + '</p>' + receiptLine + action + '</li>';
    }).join("");
    el("journal-export").hidden = !events.length;
    message(events.length ? "" : "还没有时间记录。从下一次提交大纲、发布整节成稿或提交审阅起，记录会显示在这里。旧稿保留原样，时间未知。");
  }

  async function readResponse(response) {
    if (response.ok) return response.json();
    const detail = await response.json().catch(() => ({}));
    throw new Error(detail.error || "请求失败，请重试。");
  }

  function snippet(content) {
    if (typeof content === "string") return content.length > 160 ? content.slice(0, 160) + "…" : content;
    if (Array.isArray(content)) return content.map(x => typeof x === "string" ? x : (x?.purpose || x?.title || JSON.stringify(x))).join(" / ").slice(0, 180);
    if (content && typeof content === "object") {
      if (typeof content.text === "string") return content.text.slice(0, 180);
      if (typeof content.after === "string") return (content.before ? content.before + " → " : "") + content.after;
      return JSON.stringify(content).slice(0, 180);
    }
    return String(content ?? "");
  }

  function collectDisclosures() {
    const box = el("log-disclosures");
    const chosen = {};
    if (!box || !box.querySelectorAll) return chosen;
    for (const input of box.querySelectorAll('input[type="checkbox"][data-disc-seq]')) {
      if (!input.checked) continue;
      const seq = input.dataset.discSeq;
      if (!chosen[seq]) chosen[seq] = [];
      chosen[seq].push(input.dataset.discId);
    }
    return chosen;
  }

  function selectedTargetVersion() {
    const picker = el("log-target-version");
    if (!picker || !picker.value) return null;
    const n = Number(picker.value);
    return Number.isInteger(n) ? n : null;
  }

  function renderDisclosures(payload, keepSelection = false) {
    const previous = keepSelection ? collectDisclosures() : {};
    const picker = el("log-target-version");
    const box = el("log-disclosures");
    if (picker && !picker.dataset.populated) {
      const versions = arr(payload.versions);
      const opts = ['<option value="">全部记录（截至当前）</option>'].concat(
        versions.slice().reverse().map(v => {
          const name = v.number === 0 ? "V0 原稿" : (v.display_number != null ? "V" + v.display_number : "已清理版本") + " · #" + v.number;
          const tag = v.sealed ? "已封存" : (v.pending_seal ? "待封存" : "未封存");
          const label = v.label ? " · " + v.label : "";
          return '<option value="' + esc(v.number) + '">' + esc(name + label + "（" + tag + "）") + '</option>';
        })
      );
      picker.innerHTML = opts.join("");
      if (versions.length) picker.value = String(versions[versions.length - 1].number);
      picker.dataset.populated = "1";
    }
    if (!box) return;
    const events = arr(payload.events);
    if (!events.length) {
      box.innerHTML = '<p class="journal-hint">当前范围内没有可单独勾选的原文条目，将导出全部公开事件摘要。</p>';
      return;
    }
    box.innerHTML = events.slice().reverse().map(ev => {
      const chosenForSeq = new Set(previous[String(ev.seq)] || []);
      const headHtml = "#" + esc(ev.seq) + " · " + eventTitle(ev) + esc(ev.legacy_v1 ? "（旧格式）" : "");
      const rows = arr(ev.items).map(item => {
        const checked = chosenForSeq.has(item.id) ? " checked" : "";
        return '<label class="journal-disc-item"><input type="checkbox" data-disc-seq="' + esc(ev.seq) + '" data-disc-id="' + esc(item.id) + '"' + checked + '><div><strong>' + esc(item.label) + '</strong><span translate="no">' + esc(snippet(item.content)) + '</span></div></label>';
      }).join("");
      return '<div class="journal-disc-group"><h4>' + headHtml + '</h4>' + rows + '</div>';
    }).join("");
  }

  async function loadDisclosures(version) {
    const query = version == null ? "" : "?version=" + encodeURIComponent(version);
    const response = await fetch("/api/timestamps/disclosures" + query, {
      cache: "no-store", headers: {"X-Paperroom-Token": window.roomToken}
    });
    return readResponse(response);
  }

  el("open-time-journal").addEventListener("click", async () => {
    const visit = ++generation;
    if (!dialog.open) dialog.showModal();
    list.innerHTML = "";
    journal = null;
    authority.hidden = true;
    el("journal-export").hidden = true;
    const logPanel = el("journal-log-panel");
    if (logPanel) logPanel.hidden = true;
    const picker = el("log-target-version");
    if (picker && picker.dataset) delete picker.dataset.populated;
    message("正在读取时间记录…");
    try {
      if (pendingStamp) await pendingStamp.catch(() => {});
      const response = await fetch("/api/timestamps", {cache: "no-store"});
      const result = await readResponse(response);
      if (visit === generation && dialog.open) render(result);
    } catch (error) {
      if (visit === generation && dialog.open) message("读取失败。 " + error.message, true);
    }
  });
  el("close-journal").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", closeExporter);

  const presetEl = el("tsa-preset");
  const urlInputEl = el("tsa-url-input");
  if (presetEl && urlInputEl) {
    presetEl.addEventListener("change", () => {
      urlInputEl.hidden = presetEl.value !== "custom";
      if (presetEl.value !== "custom") urlInputEl.value = presetEl.value;
    });
  }

  const saveSettingsBtn = el("save-tsa-settings");
  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener("click", async () => {
      const autoBox = el("tsa-auto-seal");
      const chosenUrl = presetEl?.value === "custom" ? (urlInputEl?.value || "").trim() : (presetEl?.value || "");
      saveSettingsBtn.disabled = true;
      message("正在保存时间戳设置…");
      try {
        const response = await fetch("/api/timestamps/settings", {
          method: "POST",
          headers: {"Content-Type": "application/json", "X-Paperroom-Token": window.roomToken, "X-Paperroom-Generation": window.paperroomGeneration || ""},
          body: JSON.stringify({auto_seal: !!autoBox?.checked, tsa_url: chosenUrl})
        });
        const result = await readResponse(response);
        render(result);
        message("时间戳设置已保存。");
      } catch (error) {
        message("保存失败。 " + error.message, true);
      } finally {
        saveSettingsBtn.disabled = false;
      }
    });
  }

  const sealPendingBtn = el("seal-pending-btn");
  if (sealPendingBtn) {
    sealPendingBtn.addEventListener("click", async () => {
      sealPendingBtn.disabled = true;
      message("正在补盖待封存的时间戳…");
      try {
        const response = await fetch("/api/timestamps/seal-pending", {
          method: "POST",
          headers: {"Content-Type": "application/json", "X-Paperroom-Token": window.roomToken, "X-Paperroom-Generation": window.paperroomGeneration || ""},
          body: "{}"
        });
        const result = await readResponse(response);
        render(result);
        message(result.remaining_pending
          ? "已补盖 " + (result.sealed_now || 0) + " 条，仍有 " + result.remaining_pending + " 条待封存。"
          : "全部待封存记录已补盖时间戳。");
      } catch (error) {
        message("补盖失败。 " + error.message, true);
      } finally {
        sealPendingBtn.disabled = false;
      }
    });
  }

  const openLogBtn = el("open-log-exporter");
  const closeLogBtn = el("close-log-exporter");
  const logPanel = el("journal-log-panel");
  const previewBtn = el("preview-log-btn");
  const exportLogBtn = el("download-verifiable-log");
  const versionPicker = el("log-target-version");
  const choices = el("log-disclosures");
  const previewBox = el("log-preview-box");

  function clearPreview() {
    exportRevision++;
    previewFile = null;
    if (previewBox) {
      previewBox.hidden = true;
      previewBox.textContent = "";
    }
  }

  function closeExporter() {
    rangeRequest++;
    clearPreview();
    if (logPanel) logPanel.hidden = true;
    if (openLogBtn) openLogBtn.hidden = false;
    if (choices) choices.textContent = "";
  }

  async function refreshChoices(initial) {
    const request = ++rangeRequest;
    clearPreview();
    choices.inert = true;
    previewBtn.disabled = true;
    exportLogBtn.disabled = true;
    message("正在准备可导出的写作日志…");
    try {
      if (initial) {
        delete versionPicker.dataset.populated;
        const all = await loadDisclosures(null);
        if (request !== rangeRequest) return;
        renderDisclosures(all);
      }
      if (!initial || selectedTargetVersion() !== null) {
        const filtered = await loadDisclosures(selectedTargetVersion());
        if (request !== rangeRequest) return;
        renderDisclosures(filtered, !initial);
      }
      previewBtn.disabled = false;
      exportLogBtn.disabled = false;
      choices.inert = false;
      message("");
    } catch (error) {
      if (request === rangeRequest) {
        choices.textContent = "";
        message("读取失败。 " + error.message, true);
      }
    }
  }

  if (openLogBtn && logPanel) {
    openLogBtn.addEventListener("click", () => {
      openLogBtn.hidden = true;
      logPanel.hidden = false;
      logPanel.scrollIntoView?.({block: "nearest"});
      return refreshChoices(true);
    });
    closeLogBtn.addEventListener("click", closeExporter);
    versionPicker.addEventListener("change", () => refreshChoices(false));
    choices.addEventListener("change", () => {
      clearPreview();
      if (!choices.inert) {
        previewBtn.disabled = false;
        exportLogBtn.disabled = false;
      }
    });
  }

  function privateTexts(event) {
    if (event.schema === "paperroom.event.v1" && !event.redacted_v1 && event.payload) {
      return [["旧格式整条原文", event.payload]];
    }
    const labelsById = new Map(arr(event.commitments).map(item => [item.id, item.label]));
    const items = Object.entries(event.disclosed || {}).map(([id, item]) => [labelsById.get(id) || id, item.content]);
    if (event.kind === "checkpoint_restored" && event.summary?.commit) {
      items.push(["存档备注", event.summary.commit]);
    }
    return items;
  }

  function previewExport(bundle, raw) {
    const events = arr(bundle.events);
    let count = 0;
    const rows = events.map(event => {
      const items = privateTexts(event);
      count += items.length;
      const title = labels[event.kind] || event.kind;
      const contents = items.map(([label, content]) => {
        const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
        return "<strong>" + esc(label) + '</strong><pre translate="no">' + esc(text) + "</pre>";
      }).join("");
      return '<li><span translate="no">#' + esc(event.seq) + "</span> · <span>" + esc(title) + "</span>" + contents + "</li>";
    }).join("");
    previewBox.innerHTML = '<h4>审稿人将看到的内容</h4><p><span>项目名称</span> · <span translate="no">' +
      esc(bundle.project_name || "—") + '</span></p><p><span>记录条数</span> · ' + events.length +
      '　<span>公开原文条数</span> · ' + count + '</p><ol>' + rows +
      '</ol><details><summary>查看完整导出文件</summary><pre translate="no">' + esc(raw) + '</pre></details>';
    previewBox.hidden = false;
  }

  async function getExport() {
    const selection = JSON.stringify({target_version: selectedTargetVersion(), disclose: collectDisclosures()});
    if (previewFile?.selection === selection) return previewFile;
    const response = await fetch("/api/timestamps/export-log", {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Paperroom-Token": window.roomToken, "X-Paperroom-Generation": window.paperroomGeneration || ""},
      body: selection
    });
    if (!response.ok) await readResponse(response);
    return {selection, blob: await response.blob()};
  }

  if (previewBtn) {
    previewBtn.addEventListener("click", async () => {
      const revision = exportRevision;
      previewBtn.disabled = true;
      try {
        const file = await getExport();
        const raw = await file.blob.text();
        if (revision !== exportRevision) return;
        previewExport(JSON.parse(raw), raw);
        previewFile = file;
        message("");
      } catch (error) {
        if (revision === exportRevision) message("预览失败。 " + error.message, true);
      } finally {
        if (revision === exportRevision) previewBtn.disabled = false;
      }
    });
  }

  if (exportLogBtn) {
    exportLogBtn.addEventListener("click", async () => {
      const revision = exportRevision;
      exportLogBtn.disabled = true;
      try {
        const file = await getExport();
        if (revision !== exportRevision) return;
        const url = URL.createObjectURL(file.blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "paperroom-log.json";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        message("已导出 paperroom-log.json。");
      } catch (error) {
        if (revision === exportRevision) message("导出失败。 " + error.message, true);
      } finally {
        if (revision === exportRevision) exportLogBtn.disabled = false;
      }
    });
  }

  list.addEventListener("click", async event => {
    const button = event.target.closest("button[data-stamp-seq]");
    if (!button || !journal?.tsa_configured || pendingStamp) return;
    const entry = journal.events.find(item => String(item.seq) === button.dataset.stampSeq);
    if (!entry || entry.receipt) return;
    const visit = generation;
    for (const action of list.querySelectorAll("button")) action.disabled = true;
    message("正在向时间戳服务申请回执…");
    pendingStamp = fetch("/api/timestamps", {
      method: "POST", headers: {"Content-Type": "application/json", "X-Paperroom-Token": window.roomToken, "X-Paperroom-Generation": window.paperroomGeneration||""},
      body: JSON.stringify({seq: entry.seq, digest: entry.digest})
    }).then(readResponse);
    try {
      const result = await pendingStamp;
      if (visit === generation && dialog.open) render(result);
    } catch (error) {
      if (visit === generation && dialog.open) {
        message("申请失败。 " + error.message, true);
        for (const action of list.querySelectorAll("button")) action.disabled = false;
      }
    } finally {
      pendingStamp = null;
    }
  });

  el("download-journal").addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const response = await fetch("/api/timestamps/export", {
        cache: "no-store", headers: {"X-Paperroom-Token": window.roomToken}
      });
      if (!response.ok) await readResponse(response);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "paperroom-timestamps.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (dialog.open) message("下载失败。 " + error.message, true);
    } finally {
      button.disabled = false;
    }
  });
})();

/* Prepared files are read-only. A legacy build link always reads its archived pages. */
(() => {
  "use strict";
  const dialog = el("asset-browser");
  const header = el("asset-header");
  const openBtn = el("open-assets");
  const popoutBtn = el("asset-popout");
  const dockBtn = el("asset-dock");
  const expandBtn = el("asset-expand");
  const pdfFitBtn = el("asset-pdf-fit");
  const tabs = el("asset-tabs");
  const picker = el("asset-file");
  const preview = el("asset-preview");
  const refresh = el("asset-refresh");
  const directory = el("asset-directory");
  const narrow = window.matchMedia ? window.matchMedia("(max-width:720px)") : {matches: false};
  const BOX_KEY = "paperroom-assets-box";
  const POPOUT_KEY = "paperroom-assets-popout";
  const trSafe = text => typeof tr === "function" ? tr(text) : text;
  const initParams = typeof URLSearchParams !== "undefined" ? new URLSearchParams(globalThis.location?.search || "") : null;
  const standalone = initParams?.get("standalone") === "1";
  let index, build, section, group = "figures", request = 0;
  let selected = {};
  let savedBox = null, restoreBox = null, expanded = false, opener = null, popoutWin = null;
  let pdfFit = "page", activePdf = null;

  if (standalone && globalThis.document?.body) {
    globalThis.document.body.classList.add("assets-standalone");
    if (popoutBtn) popoutBtn.hidden = true;
    if (expandBtn) expandBtn.hidden = true;
    if (dockBtn) dockBtn.hidden = false;
  }

  function readPopoutPref() {
    try { return globalThis.localStorage?.getItem(POPOUT_KEY) === "1"; } catch { return false; }
  }
  function writePopoutPref(enabled) {
    try {
      if (enabled) globalThis.localStorage?.setItem(POPOUT_KEY, "1");
      else globalThis.localStorage?.removeItem(POPOUT_KEY);
    } catch {}
  }
  function buildPopoutUrl(opts = {}) {
    const q = new URLSearchParams();
    if (globalThis.window?.paperroomProject?.room) q.set("room", globalThis.window.paperroomProject.room);
    q.set("panel", "figures");
    q.set("standalone", "1");
    const targetGroup = opts.group || group;
    if (targetGroup === "tables" || targetGroup === "figures") q.set("group", targetGroup);
    const targetAsset = opts.asset || selected[targetGroup] || picker?.value || "";
    if (targetAsset) q.set("asset", targetAsset);
    if (opts.build || build) q.set("build", String(opts.build || build));
    return (globalThis.location?.pathname || "/workspace") + "?" + q.toString();
  }
  function openPopout(opts = {}) {
    if (standalone || !globalThis.window?.open) return false;
    const roomName = (globalThis.window?.paperroomProject?.room || "local").replace(/[^a-zA-Z0-9_-]/g, "");
    const targetName = "paperroom-assets-" + roomName;
    const w = Math.min(1080, Math.max(760, Math.round((globalThis.screen?.availWidth || 1280) * 0.55)));
    const h = Math.min(900, Math.max(680, Math.round((globalThis.screen?.availHeight || 900) * 0.8)));
    const win = globalThis.window.open(buildPopoutUrl(opts), targetName, `popup=yes,width=${w},height=${h},resizable=yes,scrollbars=yes`);
    if (!win) {
      status("浏览器拦截了弹窗，请允许本机弹窗后重试。", true);
      return false;
    }
    popoutWin = win;
    writePopoutPref(true);
    if (dialog.open) dialog.close();
    try { win.focus(); } catch {}
    return true;
  }

  function readBox() {
    if (savedBox) return savedBox;
    try {
      const raw = globalThis.sessionStorage?.getItem(BOX_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && ["left", "top", "width", "height"].every(k => Number.isFinite(parsed[k]))) savedBox = parsed;
      }
    } catch {}
    return savedBox;
  }

  function writeBox(box) {
    savedBox = box;
    try { globalThis.sessionStorage?.setItem(BOX_KEY, JSON.stringify(box)); } catch {}
  }

  function defaultBox() {
    const vw = globalThis.window?.innerWidth || 1280;
    const vh = globalThis.window?.innerHeight || 860;
    const mast = globalThis.document?.querySelector?.(".mast");
    const mastBottom = mast?.getBoundingClientRect ? Math.round(mast.getBoundingClientRect().bottom) : 64;
    const width = Math.round(Math.min(660, Math.max(400, vw * 0.44)));
    const height = Math.round(Math.min(720, Math.max(380, vh - mastBottom - 36)));
    const left = Math.max(12, vw - width - 24);
    const top = Math.min(Math.max(12, mastBottom + 12), Math.max(12, vh - height - 16));
    return {left, top, width, height};
  }

  function clampBox(box) {
    const vw = globalThis.window?.innerWidth || 1280;
    const vh = globalThis.window?.innerHeight || 860;
    const minW = Math.min(360, Math.max(240, vw - 16));
    const minH = Math.min(280, Math.max(220, vh - 16));
    const maxW = Math.max(minW, vw - 16);
    const maxH = Math.max(minH, vh - 16);
    const width = Math.min(maxW, Math.max(minW, Math.round(box.width)));
    const height = Math.min(maxH, Math.max(minH, Math.round(box.height)));
    const left = Math.min(Math.max(8, Math.round(box.left)), Math.max(8, vw - width - 8));
    const top = Math.min(Math.max(8, Math.round(box.top)), Math.max(8, vh - height - 8));
    return {left, top, width, height};
  }

  function applyBox(box) {
    if (!dialog.style || narrow.matches) return;
    const next = clampBox(box);
    dialog.style.left = next.left + "px";
    dialog.style.top = next.top + "px";
    dialog.style.width = next.width + "px";
    dialog.style.height = next.height + "px";
    return next;
  }

  function clearBox() {
    if (!dialog.style) return;
    dialog.style.left = "";
    dialog.style.top = "";
    dialog.style.width = "";
    dialog.style.height = "";
  }

  function currentBox() {
    const rect = dialog.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) {
      return {left: rect.left, top: rect.top, width: rect.width, height: rect.height};
    }
    return readBox() || defaultBox();
  }

  function setExpanded(next) {
    expanded = next;
    if (!expandBtn) return;
    expandBtn.setAttribute?.("aria-pressed", String(expanded));
    expandBtn.textContent = trSafe(expanded ? "还原" : "放大");
  }

  function toggleExpand() {
    if (narrow.matches || !dialog.open) return;
    if (!expanded) {
      restoreBox = currentBox();
      const vw = globalThis.window?.innerWidth || 1280;
      const vh = globalThis.window?.innerHeight || 860;
      const mast = globalThis.document?.querySelector?.(".mast");
      const mastBottom = mast?.getBoundingClientRect ? Math.round(mast.getBoundingClientRect().bottom) : 64;
      const width = Math.min(1160, Math.max(420, vw - 32));
      const height = Math.min(840, Math.max(360, vh - mastBottom - 28));
      const left = Math.round((vw - width) / 2);
      const top = Math.max(12, mastBottom + 12);
      setExpanded(true);
      applyBox({left, top, width, height});
    } else {
      setExpanded(false);
      const box = applyBox(restoreBox || readBox() || defaultBox());
      if (box) writeBox(box);
    }
  }

  function syncOpenState() {
    openBtn?.classList?.toggle?.("is-active", Boolean(dialog.open));
    openBtn?.setAttribute?.("aria-expanded", String(Boolean(dialog.open)));
  }

  function status(message, error = false) {
    el("assets-status").textContent = message;
    el("assets-status").classList.toggle("error", error);
  }

  function files() {
    const items = index[group] || [];
    return build && section ? items.filter(item => item.section === section.title) : items;
  }

  function fileName(item) {
    if (build) {
      const kind = group === "figures" ? tr("图") : tr("表");
      return kind + " " + item.number + (item.label ? " · " + item.label : "");
    }
    const prefix = index.directories[group] + "/";
    return item.path.startsWith(prefix) ? item.path.slice(prefix.length) : item.name;
  }

  function mountPdfFrame(spec, existing = null) {
    const frame = existing || document.createElement("iframe");
    frame.setAttribute("translate", "no");
    frame.title = spec.title;
    frame.classList.remove("sized-pdf", "paged-pdf");
    const fitWidth = !spec.single || pdfFit === "width";
    if (spec.single && !fitWidth) {
      frame.style.setProperty("--page-height-ratio", String(spec.ratio));
      frame.classList.add("sized-pdf");
    } else {
      frame.classList.add("paged-pdf");
    }
    frame.src = spec.url + (fitWidth ? "#view=FitH&navpanes=0" : "#view=Fit&navpanes=0&toolbar=0");
    if (!existing) preview.replaceChildren(frame);
    if (pdfFitBtn) {
      pdfFitBtn.hidden = !spec.single;
      pdfFitBtn.textContent = trSafe(fitWidth ? "适应页面" : "适应宽度");
    }
  }

  function showPreview() {
    const item = files().find(file => (build ? file.key : file.id) === picker.value);
    const link = el("asset-original"), digest = el("asset-digest");
    preview.replaceChildren();
    activePdf = null;
    if (pdfFitBtn) pdfFitBtn.hidden = true;
    link.hidden = digest.hidden = !item;
    if (!item) {
      status("所选文件已移出此目录。");
      return;
    }
    status("");
    selected[group] = picker.value;
    const url = build ? "/api/floats/" + build + "/pdf" : item.preview_url;
    link.href = url;
    link.textContent = build || item.kind === "pdf" ? "打开 PDF" : "打开原文件";
    digest.textContent = build ? "" : "SHA-256 " + item.digest.slice(0, 12);
    digest.title = build ? "" : item.digest;
    if (!build && item.kind === "pdf") {
      pdfFit = "page";
      const frame = document.createElement("iframe");
      frame.setAttribute("translate", "no");
      frame.title = item.name;
      preview.append(frame);
      const shown = picker.value;
      const open = layout => {
        if (!frame.isConnected || picker.value !== shown) return;
        const single = layout?.pages === 1 && layout.ratio > 0;
        activePdf = {url, title: item.name, single, ratio: layout?.ratio || 0};
        mountPdfFrame(activePdf, frame);
      };
      fetch(url + "&layout=1").then(response => response.ok ? response.json() : null)
        .then(open, () => open(null));
    } else if (!build || item.page) {
      const img = document.createElement("img");
      img.setAttribute("translate", "no");
      img.alt = fileName(item);
      img.addEventListener("error", () => {
        if (preview.contains(img)) status("预览不可用，请刷新列表。", true);
      }, {once: true});
      img.src = build ? "/api/floats/" + build + "/pages/" + item.page : url;
      preview.append(img);
    } else {
      preview.textContent = "此版本没有保存页面预览。";
    }
    if (build && item.caption) {
      const caption = document.createElement("p");
      caption.setAttribute("translate", "no");
      caption.textContent = item.caption;
      preview.append(caption);
    }
  }

  function drawGroup() {
    tabs.querySelector('input[value="' + group + '"]').checked = true;
    directory.textContent = build ? section?.title || "" : index.directories[group] + "/";
    directory.hidden = !directory.textContent;
    const items = files();
    picker.replaceChildren();
    preview.replaceChildren();
    if (pdfFitBtn) pdfFitBtn.hidden = true;
    el("asset-view").hidden = !items.length;
    if (!items.length) {
      if (build) status("这一类还没有内容。");
      else if (group === "tables") status("此目录暂无表格 PDF。请在聊天中让 AI 将 LaTeX 表格编译为 PDF，保存到上面的目录后刷新。");
      else status("此目录暂无文件。请在对话中让 AI 将准备好的文件保存到上面的目录，再刷新列表。");
      return;
    }
    for (const item of items) {
      const option = new Option(fileName(item), build ? item.key : item.id);
      option.setAttribute("translate", "no");
      picker.add(option);
    }
    if (selected[group]) {
      if (![...picker.options].some(option => option.value === selected[group])) {
        const missing = new Option(tr("选择文件"), "");
        missing.disabled = true;
        picker.add(missing, 0);
        picker.value = "";
      } else {
        picker.value = selected[group];
      }
    }
    showPreview();
  }

  async function load(number, chooseFirst = false) {
    const mine = ++request;
    if (number !== build) selected = {};
    build = number;
    index = null;
    setPanelRoute("figures", {section: build && section ? section.id : null, build});
    el("asset-archive").hidden = !build;
    el("asset-build").textContent = build ? tr("第 " + build + " 次编译") : "";
    tabs.disabled = refresh.disabled = true;
    directory.hidden = el("asset-view").hidden = true;
    if (pdfFitBtn) pdfFitBtn.hidden = true;
    preview.replaceChildren();
    status("正在读取图表…");
    try {
      const url = build ? "/api/assets?build=" + encode(build) : "/api/prepared-assets";
      const response = await fetch(url, {cache: "no-store"});
      const result = await response.json();
      if (mine !== request || !dialog.open) return;
      if (!response.ok) throw Error(result.error || "读取失败。");
      if (build && result.floats?.build?.build !== build) throw Error("找不到指定的图表编译版本。");
      index = result;
      tabs.disabled = false;
      if (chooseFirst && !files().length) {
        group = "tables";
        if (!files().length) group = "figures";
      }
      drawGroup();
    } catch (error) {
      if (mine === request) status(error.message, true);
    } finally {
      if (mine === request) refresh.disabled = false;
    }
  }

  function openAssets(options = {}) {
    if (options.inPage) writePopoutPref(false);
    if (!dialog.open) {
      opener = globalThis.document?.activeElement || null;
      setExpanded(false);
      if (standalone) {
        clearBox();
        if (dialog.show) dialog.show(); else dialog.showModal();
        const proj = globalThis.window?.paperroomProject?.name;
        if (globalThis.document) globalThis.document.title = trSafe("图片与表格") + (proj ? " · " + proj : "") + " | Paperroom";
      } else if (narrow.matches) {
        clearBox();
        dialog.showModal();
      } else {
        if (dialog.show) dialog.show(); else dialog.showModal();
        const box = applyBox(readBox() || defaultBox());
        if (box) writeBox(box);
      }
      syncOpenState();
    }
    const sections = [...arr(data?.outline?.sections), ...arr(data?.archived)];
    section = options.build && sections.find(s => s.id === options.section);
    const wantedGroup = options.group || (standalone ? initParams?.get("group") : null);
    group = wantedGroup === "tables" ? "tables" : "figures";
    selected = {};
    const wantedAsset = options.asset || (standalone ? initParams?.get("asset") : null);
    if (wantedAsset) selected[group] = wantedAsset;
    return load(options.build || null, true);
  }

  if (header?.addEventListener) {
    header.addEventListener("pointerdown", event => {
      if (standalone || narrow.matches || event.button !== 0 || event.target.closest?.("button,a,input,select,textarea")) return;
      const start = currentBox();
      const clamped = applyBox(start) || start;
      const startX = event.clientX, startY = event.clientY;
      let moved = false;
      dialog.classList.add("is-interacting");
      const move = e => {
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        moved = true;
        if (expanded) setExpanded(false);
        applyBox({left: clamped.left + dx, top: clamped.top + dy, width: clamped.width, height: clamped.height});
      };
      const done = () => {
        window.removeEventListener?.("pointermove", move);
        window.removeEventListener?.("pointerup", done);
        window.removeEventListener?.("pointercancel", done);
        dialog.classList.remove("is-interacting");
        if (moved && !expanded) writeBox(currentBox());
      };
      window.addEventListener?.("pointermove", move);
      window.addEventListener?.("pointerup", done);
      window.addEventListener?.("pointercancel", done);
    });
    header.addEventListener("dblclick", event => {
      if (!event.target.closest?.("button,a,input,select,textarea")) toggleExpand();
    });
  }

  for (const handle of dialog.querySelectorAll?.(".asset-resize") || []) {
    if (!handle?.dataset?.resize || !handle.addEventListener) continue;
    handle.addEventListener("pointerdown", event => {
      if (narrow.matches || event.button !== 0) return;
      event.preventDefault();
      const dir = handle.dataset.resize;
      const start = currentBox();
      const startX = event.clientX, startY = event.clientY;
      const vw = globalThis.window?.innerWidth || 1280;
      const vh = globalThis.window?.innerHeight || 860;
      const minW = Math.min(360, vw - 16), minH = Math.min(280, vh - 16);
      const rightEdge = start.left + start.width;
      if (expanded) setExpanded(false);
      dialog.classList.add("is-interacting");
      const move = e => {
        const dx = e.clientX - startX, dy = e.clientY - startY;
        let left = start.left, width = start.width, height = start.height;
        if (dir.includes("w")) {
          left = Math.max(8, Math.min(rightEdge - minW, start.left + dx));
          width = rightEdge - left;
        } else if (dir.includes("e")) {
          width = Math.min(vw - 8 - start.left, Math.max(minW, start.width + dx));
        }
        if (dir.includes("s")) {
          height = Math.min(vh - 8 - start.top, Math.max(minH, start.height + dy));
        }
        applyBox({left, top: start.top, width, height});
      };
      const done = () => {
        window.removeEventListener?.("pointermove", move);
        window.removeEventListener?.("pointerup", done);
        window.removeEventListener?.("pointercancel", done);
        dialog.classList.remove("is-interacting");
        writeBox(currentBox());
      };
      window.addEventListener?.("pointermove", move);
      window.addEventListener?.("pointerup", done);
      window.addEventListener?.("pointercancel", done);
    });
  }

  expandBtn?.addEventListener?.("click", toggleExpand);
  pdfFitBtn?.addEventListener?.("click", () => {
    if (!activePdf?.single) return;
    pdfFit = pdfFit === "width" ? "page" : "width";
    mountPdfFrame(activePdf);
  });

  dialog.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (standalone) globalThis.window?.close?.();
      else dialog.close();
    }
  });

  window.addEventListener?.("resize", () => {
    if (!dialog.open) return;
    if (standalone || narrow.matches) clearBox();
    else applyBox(currentBox());
  });

  narrow.addEventListener?.("change", () => {
    if (!dialog.open) return;
    if (standalone || narrow.matches) clearBox();
    else applyBox(readBox() || defaultBox());
  });

  window.openPaperroomAssets = openAssets;
  popoutBtn?.addEventListener?.("click", () => { openPopout(); });
  dockBtn?.addEventListener?.("click", () => {
    writePopoutPref(false);
    try { globalThis.window?.opener?.openPaperroomAssets?.({inPage: true, group, asset: picker?.value || "", build}); } catch {}
    globalThis.window?.close?.();
  });
  openBtn.addEventListener("click", () => {
    if (popoutWin && !popoutWin.closed) {
      try { popoutWin.focus(); } catch {}
      return;
    }
    if (!standalone && !narrow.matches && readPopoutPref()) {
      if (openPopout()) return;
    }
    if (dialog.open && !build) {
      dialog.close();
      return;
    }
    openAssets();
  });
  el("asset-current").addEventListener("click", () => openAssets());
  tabs.addEventListener("change", event => {
    group = event.target.value;
    drawGroup();
  });
  picker.addEventListener("change", showPreview);
  refresh.addEventListener("click", () => load(build));
  el("close-assets").addEventListener("click", () => {
    if (standalone) globalThis.window?.close?.();
    else dialog.close();
  });
  dialog.addEventListener("close", () => {
    const inside = dialog.contains?.(globalThis.document?.activeElement);
    if (!dialog.open) {
      ++request;
      preview.replaceChildren();
      activePdf = null;
      if (pdfFitBtn) pdfFitBtn.hidden = true;
      dialog.classList.remove("is-interacting");
    }
    syncOpenState();
    clearPanelRoute("figures");
    if (inside) {
      const target = opener?.isConnected && !dialog.contains?.(opener) ? opener : openBtn;
      target?.focus?.({preventScroll: true});
    }
    opener = null;
  });
})();


if (window.CSS && !window.CSS.supports("field-sizing","content")) {
  const desktop = matchMedia("(min-width:721px)");
  const fields = '#plan-rows:is([data-level="paper"],[data-level="section"],[data-level="paragraph"]) textarea';
  const resize = field => {
    field.style.height = "";
    if (desktop.matches) field.style.height = (field.scrollHeight + field.offsetHeight - field.clientHeight) + "px";
  };
  const resizeAll = () => document.querySelectorAll(fields).forEach(resize);
  new MutationObserver(resizeAll).observe(el("content"), {childList:true,subtree:true});
  document.addEventListener("input", e => { if (e.target.matches(fields)) resize(e.target); });
  window.addEventListener("resize",resizeAll);
  resizeAll();
}

/* The writing reference column fits the window from wherever it starts, so the
   folded headings at its foot stay in view before the page is scrolled. */
if (window.MutationObserver) (() => {
  let frame = 0;
  const fit = () => {
    frame = 0;
    const mast = document.querySelector(".mast");
    const mastH = mast ? Math.round(mast.getBoundingClientRect().height) : 64;
    document.documentElement.style.setProperty("--mast-h", mastH + "px");
    const sheet = document.querySelector(".plan-reference");
    if (!sheet) return;
    const top = Math.max(mastH + 16, sheet.getBoundingClientRect().top);
    sheet.style.setProperty("--reference-room", Math.max(220, Math.round(innerHeight - top - 16)) + "px");
  };
  const soon = () => { if (!frame) frame = requestAnimationFrame(fit); };
  addEventListener("scroll", soon, {passive:true});
  addEventListener("resize", soon);
  if (window.ResizeObserver) {
    const mast = document.querySelector(".mast");
    if (mast) new ResizeObserver(soon).observe(mast);
  }
  new MutationObserver(soon).observe(el("content"), {childList:true});
  fit();
})();

/* Opening a folded heading brings its material into view; closing it returns the
   sentence reference to where the author was reading. */
if (window.MutationObserver) (() => {
  let kept = 0;
  // Read the spot before the fold opens: once open, the reference stops scrolling on its own.
  document.addEventListener("click", e => {
    const fold = e.target.closest?.(".plan-reference .context-fold>summary")?.parentElement;
    const slot = el("sentence-reference-slot");
    if (fold && !fold.open && slot && !fold.closest(".reference-body").querySelector(".context-fold[open]"))
      kept = slot.scrollTop;
  }, true);
  document.addEventListener("toggle", e => {
    const fold = e.target;
    if (!fold.matches?.(".plan-reference .context-fold")) return;
    const body = fold.closest(".reference-body"), slot = el("sentence-reference-slot");
    if (fold.open) {
      requestAnimationFrame(() => {
        // The section plan opens at the paragraph being written, with its neighbours around it.
        const here = fold.querySelector("li.here");
        const target = here || fold, lead = here ? Math.min(140, body.clientHeight / 4) : 8;
        body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top - lead;
      });
    } else if (slot && !body.querySelector(".context-fold[open]")) {
      requestAnimationFrame(() => { slot.scrollTop = kept; });
    }
  }, true);
})();

/* A checkpoint copies the manuscript and its saved workspace. Switching always
   asks the server to save the outgoing state and restore the target together. */
(() => {
  const dialog = el("checkpoint-dialog");
  const field = el("checkpoint-commit");
  const status = el("checkpoint-status");
  let archives = [];
  let selected = null;
  let sending = false;
  let retry = null;
  let visit = 0;
  const storageSignal = () => "paperroom-switch:" + (window.paperroomProject?.room || location.pathname);
  const title = archive => archive.commit || tr(archive.automatic ? "切换前自动存档" : "手动存档");

  function savedTime(archive) {
    return new Date(archive.created).toLocaleString(window.paperroomLang === "en" ? "en" : "zh-CN", {
      dateStyle:"medium", timeStyle:"medium"
    });
  }
  function showList() {
    const list = el("checkpoint-list");
    list.replaceChildren();
    if (!archives.length) {
      const empty = document.createElement("li");
      empty.textContent = "还没有存档。";
      list.append(empty);
    }
    for (const archive of archives) {
      const row = document.createElement("li");
      const name = document.createElement("strong");
      name.textContent = title(archive);
      name.setAttribute("translate","no");
      const time = document.createElement("time");
      time.dateTime = archive.created;
      time.textContent = savedTime(archive);
      const change = document.createElement("button");
      change.type = "button";
      change.className = "secondary";
      change.dataset.checkpointId = archive.id;
      change.setAttribute("aria-label", tr("切换") + " · " + name.textContent);
      change.setAttribute("translate","no");
      change.textContent = tr("切换");
      row.append(name, time, change);
      list.append(row);
    }
  }
  function target(archive) {
    selected = archive;
    el("checkpoint-target").hidden = !archive;
    el("checkpoint-target-name").textContent = archive ? title(archive)+" · "+savedTime(archive) : "";
    el("coauthor-export").hidden = !!archive;
    el("checkpoint-history").hidden = !!archive;
    el("save-checkpoint").hidden = !!archive;
    el("cancel-checkpoint").hidden = !archive;
    el("switch-checkpoint").hidden = !archive;
  }
  function lock(locked) {
    el("coauthor-export").disabled = locked;
    el("checkpoint-controls").disabled = locked;
    el("checkpoint-history").inert = locked;
  }

  el("open-checkpoints").addEventListener("click",async () => {
    if (busy || !model) return;
    el("export-history").disabled = false;
    el("export-history").checked = false;
    const request = ++visit;
    field.value = "";
    target(null);
    el("checkpoint-list").replaceChildren();
    lock(true);
    status.textContent = "正在读取存档…";
    dialog.showModal();
    try {
      const response = await fetch("/api/checkpoints",{cache:"no-store",headers:{"X-Paperroom-Token":window.roomToken}});
      const result = await response.json();
      if (request !== visit || !dialog.open) return;
      if (!response.ok) throw Error(result.error || "无法读取存档。");
      checkGeneration(result);
      archives = result.archives;
      showList();
      lock(false);
      status.textContent = "";
      field.focus();
    } catch (err) {
      if (request === visit) {
        status.textContent = err.message;
        // A manuscript can still be exported when its sibling history is inaccessible.
        el("coauthor-export").disabled = !!document.body.dataset.checkpointStale;
        el("export-history").disabled = true;
      }
    }
  });
  el("checkpoint-list").addEventListener("click",event => {
    const id = event.target.closest("[data-checkpoint-id]")?.dataset.checkpointId;
    if (!id) return;
    target(archives.find(archive=>archive.id===id));
    status.textContent = "";
    field.focus();
  });
  el("cancel-checkpoint").addEventListener("click",() => {
    const id = selected?.id;
    target(null);
    status.textContent = "";
    Array.from(el("checkpoint-list").querySelectorAll("button")).find(b=>b.dataset.checkpointId===id)?.focus();
  });
  el("close-checkpoints").addEventListener("click",()=>dialog.close());
  dialog.addEventListener("cancel",e=>{if(sending)e.preventDefault()});
  dialog.addEventListener("close",()=>{++visit});

  el("export-coauthor").addEventListener("click", async () => {
    if (sending || busy || document.body.dataset.checkpointStale) return;
    sending = true;
    lock(true);
    el("close-checkpoints").disabled = true;
    status.textContent = tr("正在打包…");
    try {
      await flushCheckpointDrafts();
      const response = await fetch("/api/checkpoints", {
        method:"POST", headers:{"Content-Type":"application/json","X-Paperroom-Token":window.roomToken,
          "X-Paperroom-Generation":window.paperroomGeneration || ""},
        body:JSON.stringify({action:"export", include_history:el("export-history").checked})
      });
      if (!response.ok) {
        const result = await response.json();
        if (result.code === "checkpoint_switched") markCheckpointStale();
        throw Error(result.error || tr("导出失败。"));
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = (window.paperroomProject?.name || "Paperroom") + "-coauthor.zip";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      status.textContent = tr("交接包已生成。");
    } catch (err) {
      status.textContent = err.message;
    } finally {
      sending = false;
      lock(false);
      el("close-checkpoints").disabled = false;
    }
  });

  el("checkpoint-form").addEventListener("submit",async event => {
    event.preventDefault();
    if (sending || busy || document.body.dataset.checkpointStale) return;
    const action = selected ? "switch" : "save";
    const body = {action,commit:field.value.trim()};
    if (selected) body.id = selected.id;
    const input = JSON.stringify(body);
    if (retry?.input !== input) retry = {input,id:crypto.randomUUID()};
    sending = true;
    lock(true);
    el("close-checkpoints").disabled = true;
    status.textContent = selected ? "正在保存当前版本并切换…" : "正在保存副本…";
    try {
      await flushCheckpointDrafts();
      const response = await fetch("/api/checkpoints",{
        method:"POST", headers:{"Content-Type":"application/json","X-Paperroom-Token":window.roomToken,
          "X-Paperroom-Generation":window.paperroomGeneration||""},
        body:JSON.stringify({...body,request_id:retry.id})
      });
      const result = await response.json();
      if (!response.ok) {
        if (result.code === "checkpoint_switched") markCheckpointStale();
        throw Error(result.error || "存档操作未完成。");
      }
      retry = null;
      if (selected) {
        try { localStorage.setItem(storageSignal(),result.generation); } catch {}
        location.replace(checkpointHome());
        return;
      }
      archives = result.archives;
      field.value = "";
      showList();
      status.textContent = "副本已保存。";
    } catch (err) {
      status.textContent = err.message;
    } finally {
      sending = false;
      lock(false);
      el("close-checkpoints").disabled = false;
    }
  });
  window.addEventListener("storage",event => {
    if (event.key === storageSignal() && event.newValue && event.newValue!==window.paperroomGeneration)
      markCheckpointStale();
  });
})();

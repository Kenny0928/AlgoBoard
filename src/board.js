'use strict';
/*
 * AlgoBoard 畫板（覆蓋全螢幕的視窗）
 *
 * 效能設計：
 *  - 三層畫布：bg（截圖/白板，只在換頁或換背景時重畫）、ink（已完成物件，只在內容變動時重畫）、
 *    live（正在畫的筆畫、雷射筆、選取框，畫圖時每個 frame 只重畫這層）。
 *  - 所有重畫都經過 requestAnimationFrame 合併；沒有操作時不跑任何迴圈（閒置 CPU 為 0）。
 *  - 截圖以 ImageBitmap 保存（解碼一次），關閉畫板時釋放所有點陣圖與畫布記憶體。
 */
(() => {
  const T = window.__TAURI__;
  const invoke = (cmd, args, opts) => T.core.invoke(cmd, args, opts);
  const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
  const MOD = isMac ? '⌘' : 'Ctrl';
  const FONT = '"PingFang TC","Microsoft JhengHei","Noto Sans TC",system-ui,sans-serif';
  const MONO = '"SF Mono",Menlo,Consolas,"Cascadia Mono",monospace';

  // [id, 圖示, 名稱, 快捷鍵]
  const TOOLS = [
    ['select', '↖', '選取', 'v'], ['pen', '✎', '畫筆', 'p'],
    ['highlighter', '▍', '螢光筆', 'h'], ['line', '╱', '直線', 'l'],
    ['arrow', '➜', '箭頭', 'a'], ['rect', '▭', '矩形', 'r'],
    ['ellipse', '◯', '橢圓', 'o'], ['text', 'T', '文字', 't'],
    ['array', '▦', '陣列', 'g'], ['pointer', '⇡', '指標', 'i'],
    ['node', '◉', '節點', 'n'], ['laser', '✺', '雷射筆', 'k'],
    ['eraser', '⌫', '橡皮擦', 'e'],
  ];
  const ACTIONS = [
    ['undo', '↶', '復原', `${MOD}+Z`], ['redo', '↷', '重做', `${MOD}+Shift+Z`],
    ['bg', '▤', '背景', 'B'], ['clear', '✕', '清除', ''],
    ['record', '●', '步驟紀錄', ''], ['open', '⇪', '開啟', `${MOD}+O`],
    ['save', '⇩', '儲存', `${MOD}+S`], ['export', '▣', '匯出圖', `${MOD}+E`],
    ['close', '⏻', '關閉', 'Esc'],
  ];
  const COLORS = ['#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#fdd835', '#111111', '#ffffff'];
  const WIDTHS = [[2, '細'], [4, '中'], [8, '粗']];
  const BG_NAME = { image: '截圖', white: '白板', grid: '方格紙', dark: '黑板' };
  const PLACEHOLDER = {
    text: '輸入文字（Shift+Enter 換行）',
    array: '輸入數值，用空格或逗號分隔，例如 3 7 1 9（空格子用 _）',
    pointer: '指標名稱，例如 i、left、mid',
    node: '節點的值',
  };

  const $ = (s) => document.querySelector(s);
  const cBg = $('#bg'), cInk = $('#ink'), cLive = $('#live');
  const gBg = cBg.getContext('2d', { alpha: false });
  const gInk = cInk.getContext('2d');
  const gLive = cLive.getContext('2d');
  const editorEl = $('#editor');
  const mctx = document.createElement('canvas').getContext('2d'); // 只用來量文字寬度

  // ---------- 狀態 ----------
  let project = null;        // { pages: [{ w, h, bg: {kind, imageId}, objects: [] }] }
  let images = new Map();    // imageId -> { blob, bitmap, dataURL }
  let cur = 0;
  let recording = false;
  let dirty = false;
  let filePath = null;
  let tool = 'pen';
  let color = COLORS[0];
  let widthIdx = 1;
  let selected = null;
  let action = null;         // 目前的滑鼠操作
  let draft = null;          // 正在拉的形狀
  let edit = null;           // 正在編輯的文字
  let laser = [];            // [{ pts: [{x,y,t}], active }]
  let visible = false;
  const hist = new WeakMap();
  let need = { bg: false, ink: false, live: false };
  let raf = 0;
  let lastState = '';

  const page = () => project.pages[cur];

  // ---------- 座標轉換 ----------
  function view() {
    const p = page();
    const s = Math.min(innerWidth / p.w, innerHeight / p.h);
    return { s, ox: (innerWidth - p.w * s) / 2, oy: (innerHeight - p.h * s) / 2 };
  }
  function toPage(e) {
    const v = view();
    return { x: (e.clientX - v.ox) / v.s, y: (e.clientY - v.oy) / v.s };
  }
  function toScreen(x, y) {
    const v = view();
    return { x: x * v.s + v.ox, y: y * v.s + v.oy };
  }

  // ---------- 繪製排程 ----------
  function schedule(what) {
    if (what === 'all') need = { bg: true, ink: true, live: true };
    else need[what] = true;
    if (!raf) raf = requestAnimationFrame(flush);
  }
  function flush() {
    raf = 0;
    if (!project || !visible) return;
    if (need.bg) drawBgLayer();
    if (need.ink) drawInkLayer();
    if (need.live) drawLiveLayer();
    need = { bg: false, ink: false, live: false };
    if (laser.length) schedule('live'); // 雷射筆淡出期間才持續重畫
  }
  function fitCanvases() {
    const dpr = devicePixelRatio || 1;
    const w = Math.round(innerWidth * dpr), h = Math.round(innerHeight * dpr);
    for (const c of [cBg, cInk, cLive]) {
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    }
  }
  function releaseCanvases() {
    for (const c of [cBg, cInk, cLive]) { c.width = 1; c.height = 1; }
  }
  function applyView(g) {
    const dpr = devicePixelRatio || 1, v = view();
    g.setTransform(dpr * v.s, 0, 0, dpr * v.s, dpr * v.ox, dpr * v.oy);
  }
  function drawBgLayer() {
    gBg.setTransform(1, 0, 0, 1, 0, 0);
    gBg.fillStyle = '#000';
    gBg.fillRect(0, 0, cBg.width, cBg.height);
    applyView(gBg);
    drawBg(gBg, page());
  }
  function drawInkLayer() {
    gInk.setTransform(1, 0, 0, 1, 0, 0);
    gInk.clearRect(0, 0, cInk.width, cInk.height);
    applyView(gInk);
    const p = page();
    gInk.save();
    gInk.beginPath(); gInk.rect(0, 0, p.w, p.h); gInk.clip();
    const skip = action && action.type === 'move' ? action.obj : null;
    for (const o of p.objects) if (o !== skip) drawObj(gInk, o);
    gInk.restore();
  }
  function drawLiveLayer() {
    gLive.setTransform(1, 0, 0, 1, 0, 0);
    gLive.clearRect(0, 0, cLive.width, cLive.height);
    applyView(gLive);
    if (action && action.type === 'move') drawObj(gLive, action.obj);
    if (action && action.type === 'draw') drawObj(gLive, action.obj);
    if (draft) drawObj(gLive, draft);
    if (selected && page().objects.includes(selected)) drawSelection(gLive, selected);
    drawLaser(gLive);
  }

  // ---------- 背景 ----------
  function drawBg(g, p) {
    const b = p.bg;
    if (b.kind === 'image') {
      const im = images.get(b.imageId);
      if (im && im.bitmap) { g.drawImage(im.bitmap, 0, 0, p.w, p.h); return; }
    }
    if (b.kind === 'dark') {
      g.fillStyle = '#1f2d26'; g.fillRect(0, 0, p.w, p.h); return;
    }
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, p.w, p.h);
    if (b.kind === 'grid') {
      g.strokeStyle = '#dde5ee'; g.lineWidth = 1;
      g.beginPath();
      for (let x = 32; x < p.w; x += 32) { g.moveTo(x, 0); g.lineTo(x, p.h); }
      for (let y = 32; y < p.h; y += 32) { g.moveTo(0, y); g.lineTo(p.w, y); }
      g.stroke();
    }
  }

  // ---------- 物件繪製 ----------
  function halo(c) {
    const n = parseInt(c.slice(1), 16);
    const l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    return l > 0.6 ? 'rgba(0,0,0,0.7)' : 'rgba(255,255,255,0.92)';
  }
  function haloText(g, text, x, y, col, font, align = 'left', base = 'top') {
    g.font = font; g.textAlign = align; g.textBaseline = base;
    g.lineJoin = 'round'; g.lineWidth = 4; g.strokeStyle = halo(col);
    g.strokeText(text, x, y);
    g.fillStyle = col; g.fillText(text, x, y);
  }
  function textW(str, font) { mctx.font = font; return mctx.measureText(str).width; }

  function arrowHead(g, x1, y1, x2, y2, w, col) {
    const a = Math.atan2(y2 - y1, x2 - x1), len = Math.max(12, w * 3.5);
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(x2, y2);
    g.lineTo(x2 - len * Math.cos(a - 0.42), y2 - len * Math.sin(a - 0.42));
    g.lineTo(x2 - len * Math.cos(a + 0.42), y2 - len * Math.sin(a + 0.42));
    g.closePath(); g.fill();
    return len;
  }

  const textFont = (o) => `600 ${o.size}px ${FONT}`;
  function arrMetrics(o) {
    const font = `600 ${Math.round(o.cell * 0.42)}px ${MONO}`;
    let maxW = 0;
    for (const v of o.values) maxW = Math.max(maxW, textW(v, font));
    return { cw: Math.max(o.cell, maxW + 18), ch: o.cell, font, idxFont: `${Math.round(o.cell * 0.3)}px ${MONO}` };
  }
  const PTR_FONT = `700 22px ${MONO}`;
  const NODE_FONT = `700 22px ${MONO}`;
  const nodeR = (o) => Math.max(24, textW(o.label, NODE_FONT) / 2 + 12);

  function drawObj(g, o) {
    g.save();
    switch (o.type) {
      case 'pen': {
        const pts = o.points;
        g.globalAlpha = o.alpha ?? 1;
        g.strokeStyle = o.color; g.fillStyle = o.color;
        g.lineWidth = o.width; g.lineCap = 'round'; g.lineJoin = 'round';
        g.beginPath();
        if (pts.length < 2) {
          g.arc(pts[0][0], pts[0][1], o.width / 2, 0, Math.PI * 2); g.fill();
          break;
        }
        g.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length - 1; i++) {
          g.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
        }
        const l = pts[pts.length - 1];
        g.lineTo(l[0], l[1]);
        g.stroke();
        break;
      }
      case 'line':
      case 'arrow': {
        g.strokeStyle = o.color; g.lineWidth = o.width; g.lineCap = 'round';
        let { x2, y2 } = o;
        if (o.type === 'arrow') {
          const len = arrowHead(g, o.x1, o.y1, o.x2, o.y2, o.width, o.color);
          const a = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
          x2 -= Math.cos(a) * len * 0.7; y2 -= Math.sin(a) * len * 0.7;
        }
        g.beginPath(); g.moveTo(o.x1, o.y1); g.lineTo(x2, y2); g.stroke();
        break;
      }
      case 'rect':
        g.strokeStyle = o.color; g.lineWidth = o.width; g.lineJoin = 'round';
        g.strokeRect(o.x, o.y, o.w, o.h);
        break;
      case 'ellipse':
        g.strokeStyle = o.color; g.lineWidth = o.width;
        g.beginPath();
        g.ellipse(o.x + o.w / 2, o.y + o.h / 2, Math.abs(o.w / 2), Math.abs(o.h / 2), 0, 0, Math.PI * 2);
        g.stroke();
        break;
      case 'text': {
        const lines = o.text.split('\n');
        lines.forEach((ln, i) => haloText(g, ln, o.x, o.y + i * o.size * 1.25, o.color, textFont(o)));
        break;
      }
      case 'array': {
        const m = arrMetrics(o);
        o.values.forEach((v, i) => {
          const x = o.x + i * m.cw;
          g.fillStyle = 'rgba(255,255,255,0.93)';
          g.fillRect(x, o.y, m.cw, m.ch);
          g.strokeStyle = o.color; g.lineWidth = 2.5;
          g.strokeRect(x, o.y, m.cw, m.ch);
          if (v !== '_') {
            g.fillStyle = '#111'; g.font = m.font; g.textAlign = 'center'; g.textBaseline = 'middle';
            g.fillText(v, x + m.cw / 2, o.y + m.ch / 2 + 1);
          }
          haloText(g, String(i), x + m.cw / 2, o.y + m.ch + 4, o.color, m.idxFont, 'center');
        });
        break;
      }
      case 'pointer': {
        g.strokeStyle = o.color; g.lineWidth = 3; g.lineCap = 'round';
        const len = arrowHead(g, o.x, o.y + 36, o.x, o.y, 3, o.color);
        g.beginPath(); g.moveTo(o.x, o.y + 36); g.lineTo(o.x, o.y + len * 0.7); g.stroke();
        haloText(g, o.label, o.x, o.y + 40, o.color, PTR_FONT, 'center');
        break;
      }
      case 'node': {
        const r = nodeR(o);
        g.fillStyle = 'rgba(255,255,255,0.95)';
        g.strokeStyle = o.color; g.lineWidth = 3;
        g.beginPath(); g.arc(o.x, o.y, r, 0, Math.PI * 2); g.fill(); g.stroke();
        g.fillStyle = '#111'; g.font = NODE_FONT; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(o.label, o.x, o.y + 1);
        break;
      }
    }
    g.restore();
  }

  function drawSelection(g, o) {
    const b = bbox(o), s = view().s;
    g.save();
    g.strokeStyle = '#1e88e5'; g.lineWidth = 1.5 / s;
    g.setLineDash([6 / s, 4 / s]);
    g.strokeRect(b.x - 4 / s, b.y - 4 / s, b.w + 8 / s, b.h + 8 / s);
    g.restore();
  }

  function drawLaser(g) {
    const now = performance.now(), LIFE = 1000;
    laser = laser.filter((s) => {
      s.pts = s.pts.filter((p) => now - p.t < LIFE);
      return s.active || s.pts.length > 0;
    });
    g.save();
    g.lineCap = 'round'; g.lineJoin = 'round';
    g.shadowColor = 'rgba(255,0,0,0.9)'; g.shadowBlur = 10;
    for (const s of laser) {
      for (let i = 1; i < s.pts.length; i++) {
        const a = 1 - (now - s.pts[i].t) / LIFE;
        g.strokeStyle = `rgba(255,45,45,${a.toFixed(3)})`;
        g.lineWidth = 5;
        g.beginPath(); g.moveTo(s.pts[i - 1].x, s.pts[i - 1].y); g.lineTo(s.pts[i].x, s.pts[i].y); g.stroke();
      }
      const tip = s.active && s.pts[s.pts.length - 1];
      if (tip) { g.fillStyle = '#ff2d2d'; g.beginPath(); g.arc(tip.x, tip.y, 6, 0, Math.PI * 2); g.fill(); }
    }
    if (tool === 'laser' && hoverDot && !(action && action.type === 'laser')) {
      g.fillStyle = '#ff2d2d'; g.beginPath(); g.arc(hoverDot.x, hoverDot.y, 6, 0, Math.PI * 2); g.fill();
    }
    g.restore();
  }

  // ---------- 碰撞與移動 ----------
  function bbox(o) {
    switch (o.type) {
      case 'pen': {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [x, y] of o.points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        const p = o.width / 2;
        return { x: x0 - p, y: y0 - p, w: x1 - x0 + 2 * p, h: y1 - y0 + 2 * p };
      }
      case 'line': case 'arrow':
        return { x: Math.min(o.x1, o.x2), y: Math.min(o.y1, o.y2), w: Math.abs(o.x2 - o.x1), h: Math.abs(o.y2 - o.y1) };
      case 'rect': case 'ellipse':
        return { x: Math.min(o.x, o.x + o.w), y: Math.min(o.y, o.y + o.h), w: Math.abs(o.w), h: Math.abs(o.h) };
      case 'text': {
        const lines = o.text.split('\n');
        const w = Math.max(...lines.map((l) => textW(l, textFont(o))));
        return { x: o.x, y: o.y, w, h: lines.length * o.size * 1.25 };
      }
      case 'array': {
        const m = arrMetrics(o);
        return { x: o.x, y: o.y, w: m.cw * o.values.length, h: m.ch * 1.4 };
      }
      case 'pointer': {
        const w = Math.max(24, textW(o.label, PTR_FONT));
        return { x: o.x - w / 2, y: o.y, w, h: 66 };
      }
      case 'node': {
        const r = nodeR(o);
        return { x: o.x - r, y: o.y - r, w: 2 * r, h: 2 * r };
      }
    }
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  function segDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - x1) * dx + (py - y1) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }
  function hit(o, p, tol) {
    switch (o.type) {
      case 'pen': {
        const pts = o.points, r = o.width / 2 + tol;
        if (pts.length === 1) return Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) < r;
        for (let i = 1; i < pts.length; i++) {
          if (segDist(p.x, p.y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) < r) return true;
        }
        return false;
      }
      case 'line': case 'arrow':
        return segDist(p.x, p.y, o.x1, o.y1, o.x2, o.y2) < o.width / 2 + tol;
      case 'rect': {
        const b = bbox(o), r = o.width / 2 + tol;
        const inOuter = p.x > b.x - r && p.x < b.x + b.w + r && p.y > b.y - r && p.y < b.y + b.h + r;
        const inInner = p.x > b.x + r && p.x < b.x + b.w - r && p.y > b.y + r && p.y < b.y + b.h - r;
        return inOuter && !inInner;
      }
      case 'ellipse': {
        const b = bbox(o), rx = b.w / 2, ry = b.h / 2;
        if (rx < 1 || ry < 1) return false;
        const d = Math.hypot((p.x - b.x - rx) / rx, (p.y - b.y - ry) / ry);
        return Math.abs(d - 1) * Math.min(rx, ry) < o.width / 2 + tol;
      }
      default: {
        const b = bbox(o);
        return p.x > b.x - tol && p.x < b.x + b.w + tol && p.y > b.y - tol && p.y < b.y + b.h + tol;
      }
    }
  }
  function topHit(p) {
    const tol = 6 / view().s, objs = page().objects;
    for (let i = objs.length - 1; i >= 0; i--) if (hit(objs[i], p, tol)) return objs[i];
    return null;
  }
  function translate(o, dx, dy) {
    if (o.type === 'pen') { for (const pt of o.points) { pt[0] += dx; pt[1] += dy; } }
    else if (o.type === 'line' || o.type === 'arrow') { o.x1 += dx; o.y1 += dy; o.x2 += dx; o.y2 += dy; }
    else { o.x += dx; o.y += dy; }
  }

  // ---------- 復原／重做 ----------
  function H(p) { let h = hist.get(p); if (!h) { h = { undo: [], redo: [] }; hist.set(p, h); } return h; }
  const snapState = (p) => JSON.stringify({ o: p.objects, bg: p.bg });
  function snapshot() {
    const p = page(), h = H(p);
    h.undo.push(snapState(p));
    if (h.undo.length > 100) h.undo.shift();
    h.redo.length = 0;
    markDirty();
  }
  function restore(p, s) { const d = JSON.parse(s); p.objects = d.o; p.bg = d.bg; }
  function undo() {
    const p = page(), h = H(p);
    if (!h.undo.length) return toast('沒有可以復原的動作');
    h.redo.push(snapState(p)); restore(p, h.undo.pop());
    selected = null; markDirty(); schedule('all'); updateUI();
  }
  function redo() {
    const p = page(), h = H(p);
    if (!h.redo.length) return;
    h.undo.push(snapState(p)); restore(p, h.redo.pop());
    selected = null; markDirty(); schedule('all'); updateUI();
  }
  function markDirty() { dirty = true; reportState(); }

  // ---------- 工作階段 ----------
  async function addImage(blob) {
    const id = 'img' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const bitmap = await createImageBitmap(blob);
    images.set(id, { blob, bitmap, dataURL: null });
    return id;
  }
  function clearSession() {
    for (const im of images.values()) im.bitmap && im.bitmap.close && im.bitmap.close();
    images = new Map();
    project = null; cur = 0; recording = false; dirty = false; filePath = null;
    selected = null; action = null; draft = null; laser = [];
  }
  function newSession(w, h, bg) {
    clearSession();
    project = { pages: [{ w, h, bg, objects: [] }] };
  }
  const hasContent = () => project && (project.pages.length > 1 || project.pages.some((p) => p.objects.length));

  function startRecording() {
    recording = true;
    reportState(); updateUI();
    toast(`步驟紀錄中 · Enter 沿用畫面新增下一步 · ${MOD}+Shift+1 重新擷取螢幕當下一步`, 4500);
  }
  function insertPage(p) {
    project.pages.splice(cur + 1, 0, p);
    cur++; selected = null; markDirty(); schedule('all'); updateUI();
    toast(`第 ${cur + 1} 步`);
  }
  function dupStep() {
    const p = page();
    insertPage(JSON.parse(JSON.stringify({ w: p.w, h: p.h, bg: p.bg, objects: p.objects })));
  }
  function delStep() {
    if (project.pages.length < 2) return toast('只剩一步，不能刪除');
    project.pages.splice(cur, 1);
    cur = Math.min(cur, project.pages.length - 1);
    selected = null; markDirty(); schedule('all'); updateUI();
  }
  function gotoStep(i) {
    if (!project || i < 0 || i >= project.pages.length || i === cur) return;
    if (edit) commitEditor();
    cur = i; selected = null; schedule('all'); updateUI();
  }

  // 從主程式（Rust）收到開始指令
  let startChain = Promise.resolve();
  T.event.listen('start', (e) => { startChain = startChain.then(() => onStart(e.payload)).catch((err) => console.error(err)); });
  T.event.listen('request-close', () => { closeOverlay(); });

  async function onStart(d) {
    if (edit) commitEditor();
    if (d.mode === 'load') {
      if (project && !(await resolveUnsaved())) return;
      let text;
      try { text = await invoke('read_text', { path: d.path }); }
      catch (err) { toast('讀取失敗：' + err); if (!project) await hideOverlay(); return; }
      if (!(await loadProject(text, d.path))) { if (!project) await hideOverlay(); return; }
      if (!visible) await showOverlay(); else { schedule('all'); updateUI(); }
      return;
    }

    let blob = null;
    if (d.shot) {
      const buf = await invoke('take_shot');
      if (buf && buf.byteLength) blob = new Blob([buf], { type: 'image/png' });
    }
    const imagePage = async () => ({ w: d.w, h: d.h, bg: { kind: 'image', imageId: await addImage(blob) }, objects: [] });

    switch (d.mode) {
      case 'capture':
        if (project && recording) insertPage(await imagePage());
        else { newSession(d.w, d.h, null); project.pages[0] = await imagePage(); }
        break;
      case 'record':
      case 'step':
        if (!project) { newSession(d.w, d.h, null); project.pages[0] = await imagePage(); }
        else insertPage(await imagePage());
        if (!recording) startRecording();
        break;
      case 'blank':
        if (!project) newSession(d.w, d.h, { kind: 'grid' });
        else if (recording) insertPage({ w: d.w, h: d.h, bg: { kind: 'grid' }, objects: [] });
        else { snapshot(); page().bg = { kind: 'grid', imageId: page().bg.imageId }; }
        break;
    }
    await showOverlay();
  }

  async function showOverlay() {
    visible = true;
    fitCanvases();
    schedule('all');
    flush();
    updateUI();
    await invoke('show_overlay');
  }
  async function hideOverlay() {
    visible = false;
    await invoke('hide_overlay');
    releaseCanvases();
  }

  async function closeOverlay() {
    if (!$('#modal').hidden) return;
    if (edit) commitEditor();
    if (!project) return hideOverlay();
    if (recording) { toast('紀錄還在進行中'); return hideOverlay(); }
    return endSession();
  }
  async function endSession() {
    if (!(await resolveUnsaved())) return;
    clearSession();
    reportState();
    await hideOverlay();
  }
  // 有未儲存內容時詢問；回傳 true 代表可以繼續（已存或不存）
  async function resolveUnsaved() {
    if (!dirty || !hasContent()) return true;
    const c = await ask('這次的標註還沒儲存', '關閉後，沒有儲存的內容就會不見。',
      ['儲存專案', '匯出 PNG', '不儲存', '取消'], 0);
    if (c === 0) return saveProject(false);
    if (c === 1) return exportPng();
    return c === 2;
  }

  function reportState() {
    const s = { recording, steps: project ? project.pages.length : 0, dirty: !!(dirty && hasContent()) };
    const k = JSON.stringify(s);
    if (k !== lastState) { lastState = k; invoke('set_ui_state', { s }).catch(() => {}); }
  }

  // ---------- 存檔／開檔／匯出 ----------
  const pad2 = (n) => String(n).padStart(2, '0');
  function baseName() {
    const d = new Date();
    return `AlgoBoard_${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  }
  const fname = (p) => p.split(/[\\/]/).pop();
  const sepOf = (p) => (p.includes('\\') ? '\\' : '/');
  async function docPath(name) {
    try { const d = await T.path.documentDir(); return d + sepOf(d) + name; } catch { return name; }
  }
  // 原生檔案視窗要先讓畫板降到一般層級，否則會被蓋住
  async function withDialog(fn) {
    await invoke('set_overlay_top', { top: false });
    try { return await fn(); }
    finally { await invoke('set_overlay_top', { top: true }); }
  }
  function blobToDataURL(blob) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob);
    });
  }
  function dataURLToBlob(url) {
    const [head, b64] = url.split(',');
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/png';
    const bin = atob(b64), arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  async function serialize() {
    const used = new Set(project.pages.map((p) => p.bg.imageId).filter(Boolean));
    const out = {};
    for (const id of used) {
      const im = images.get(id);
      if (!im) continue;
      if (!im.dataURL) im.dataURL = await blobToDataURL(im.blob);
      out[id] = im.dataURL;
    }
    return JSON.stringify({ app: 'AlgoBoard', version: 1, savedAt: new Date().toISOString(), images: out, pages: project.pages });
  }
  async function saveProject(saveAs) {
    let path = filePath;
    if (!path || saveAs) {
      const def = await docPath(baseName() + '.algoboard');
      path = await withDialog(() => T.dialog.save({ title: '儲存專案', defaultPath: def, filters: [{ name: 'AlgoBoard 專案', extensions: ['algoboard'] }] }));
      if (!path) return false;
      if (!/\.algoboard$/i.test(path)) path += '.algoboard';
    }
    try {
      await invoke('write_text', { path, text: await serialize() });
    } catch (err) { toast('儲存失敗：' + err, 4000); return false; }
    filePath = path; dirty = false; reportState();
    toast('已儲存 ' + fname(path));
    return true;
  }
  async function loadProject(text, path) {
    let d;
    try { d = JSON.parse(text); } catch { toast('不是有效的 AlgoBoard 專案檔'); return false; }
    if (!d || d.app !== 'AlgoBoard' || !Array.isArray(d.pages) || !d.pages.length) { toast('不是有效的 AlgoBoard 專案檔'); return false; }
    clearSession();
    project = { pages: d.pages };
    for (const [id, url] of Object.entries(d.images || {})) {
      try {
        const blob = dataURLToBlob(url);
        images.set(id, { blob, bitmap: await createImageBitmap(blob), dataURL: url });
      } catch (e) { console.warn('image', id, e); }
    }
    filePath = path; reportState();
    toast('已開啟 ' + fname(path));
    return true;
  }
  async function openProject() {
    if (!(await resolveUnsaved())) return;
    const def = await docPath('');
    const path = await withDialog(() => T.dialog.open({ title: '開啟專案', defaultPath: def, multiple: false, filters: [{ name: 'AlgoBoard 專案', extensions: ['algoboard'] }] }));
    if (!path) return;
    try {
      if (await loadProject(await invoke('read_text', { path }), path)) { schedule('all'); updateUI(); }
    } catch (err) { toast('讀取失敗：' + err); }
  }

  function renderPageCanvas(p) {
    const b = p.bg, im = b.kind === 'image' && images.get(b.imageId);
    const scale = im && im.bitmap ? im.bitmap.width / p.w : Math.max(2, devicePixelRatio || 1);
    const c = document.createElement('canvas');
    c.width = Math.round(p.w * scale); c.height = Math.round(p.h * scale);
    const g = c.getContext('2d');
    g.scale(scale, scale);
    drawBg(g, p);
    for (const o of p.objects) drawObj(g, o);
    return c;
  }
  async function writePng(path, p) {
    const c = renderPageCanvas(p);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    c.width = c.height = 0;
    const buf = new Uint8Array(await blob.arrayBuffer());
    await invoke('write_binary', buf, { headers: { 'x-path': encodeURIComponent(path) } });
  }
  async function exportPng() {
    const n = project.pages.length;
    let idx = [cur];
    if (n > 1) {
      const c = await ask('匯出 PNG', '要匯出哪些步驟？', [`全部 ${n} 個步驟`, `只有目前這一步（第 ${cur + 1} 步）`, '取消'], 0);
      if (c === 2 || c < 0) return false;
      if (c === 0) idx = [...Array(n).keys()];
    }
    try {
      if (idx.length === 1) {
        const def = await docPath(baseName() + (n > 1 ? `_步驟${pad2(cur + 1)}` : '') + '.png');
        let path = await withDialog(() => T.dialog.save({ title: '匯出 PNG', defaultPath: def, filters: [{ name: 'PNG 圖片', extensions: ['png'] }] }));
        if (!path) return false;
        if (!/\.png$/i.test(path)) path += '.png';
        await writePng(path, project.pages[idx[0]]);
        toast('已匯出 ' + fname(path));
      } else {
        const def = await docPath('');
        const dir = await withDialog(() => T.dialog.open({ title: '選擇要放圖片的資料夾', directory: true, defaultPath: def }));
        if (!dir) return false;
        const sep = sepOf(dir), folder = dir + sep + baseName();
        for (let k = 0; k < idx.length; k++) {
          toast(`匯出中… ${k + 1} / ${idx.length}`);
          await writePng(folder + sep + `步驟${pad2(idx[k] + 1)}.png`, project.pages[idx[k]]);
        }
        toast(`已匯出 ${idx.length} 張圖到「${fname(folder)}」`, 3500);
      }
    } catch (err) { toast('匯出失敗：' + err, 4000); return false; }
    dirty = false; reportState();
    return true;
  }

  // ---------- 滑鼠操作 ----------
  const strokeW = () => WIDTHS[widthIdx][0];
  const round1 = (v) => Math.round(v * 10) / 10;

  cLive.addEventListener('pointerdown', (e) => {
    if (!project || e.button !== 0) return;
    if (edit) { commitEditor(); return; }
    cLive.setPointerCapture(e.pointerId);
    const p = toPage(e);
    switch (tool) {
      case 'select': {
        const o = topHit(p);
        selected = o;
        action = o ? { type: 'move', obj: o, last: p, moved: false } : null;
        if (o) schedule('ink');
        schedule('live');
        break;
      }
      case 'pen':
      case 'highlighter': {
        const hl = tool === 'highlighter';
        action = { type: 'draw', obj: { type: 'pen', color, width: hl ? strokeW() * 4 + 8 : strokeW(), alpha: hl ? 0.35 : 1, points: [[round1(p.x), round1(p.y)]] } };
        schedule('live');
        break;
      }
      case 'line': case 'arrow':
        draft = { type: tool, color, width: strokeW(), x1: p.x, y1: p.y, x2: p.x, y2: p.y };
        action = { type: 'shape', start: p };
        break;
      case 'rect': case 'ellipse':
        draft = { type: tool, color, width: strokeW(), x: p.x, y: p.y, w: 0, h: 0 };
        action = { type: 'shape', start: p };
        break;
      case 'text': case 'array': case 'pointer': case 'node': {
        const o = topHit(p);
        if (o && o.type === tool) openEditor(o);
        else openEditor(null, tool, p);
        break;
      }
      case 'eraser':
        action = { type: 'erase', before: snapState(page()), removed: false };
        eraseAt(p);
        break;
      case 'laser':
        laser.push({ pts: [{ x: p.x, y: p.y, t: performance.now() }], active: true });
        action = { type: 'laser' };
        schedule('live');
        break;
    }
  });

  cLive.addEventListener('pointermove', (e) => {
    if (!project) return;
    const co = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    const evs = co.length ? co : [e]; // 高頻滑鼠/繪圖板的中間點
    if (!action) {
      if (tool === 'laser') { hoverDot = toPage(e); schedule('live'); }
      else if (tool === 'select') cLive.classList.toggle('c-move', !!topHit(toPage(e)));
      return;
    }
    const p = toPage(e);
    switch (action.type) {
      case 'move': {
        const dx = p.x - action.last.x, dy = p.y - action.last.y;
        if (!action.moved) { snapshot(); action.moved = true; }
        translate(action.obj, dx, dy);
        action.last = p;
        schedule('live');
        break;
      }
      case 'draw': {
        const pts = action.obj.points;
        for (const ev of evs) {
          const q = toPage(ev), l = pts[pts.length - 1];
          if (Math.hypot(q.x - l[0], q.y - l[1]) >= 1.2) pts.push([round1(q.x), round1(q.y)]);
        }
        schedule('live');
        break;
      }
      case 'shape': {
        const s = action.start;
        if (draft.type === 'line' || draft.type === 'arrow') {
          let x = p.x, y = p.y;
          if (e.shiftKey) { // 鎖定 45 度
            const a = Math.round(Math.atan2(y - s.y, x - s.x) / (Math.PI / 4)) * (Math.PI / 4);
            const len = Math.hypot(x - s.x, y - s.y);
            x = s.x + Math.cos(a) * len; y = s.y + Math.sin(a) * len;
          }
          draft.x2 = x; draft.y2 = y;
        } else {
          let w = p.x - s.x, h = p.y - s.y;
          if (e.shiftKey) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
          draft.w = w; draft.h = h;
        }
        schedule('live');
        break;
      }
      case 'erase':
        for (const ev of evs) eraseAt(toPage(ev));
        break;
      case 'laser': {
        const s = laser[laser.length - 1], now = performance.now();
        for (const ev of evs) { const q = toPage(ev); s.pts.push({ x: q.x, y: q.y, t: now }); }
        schedule('live');
        break;
      }
    }
  });

  let hoverDot = null; // 雷射筆滑過時的紅點位置

  function finishAction() {
    if (!action) return;
    const a = action;
    action = null;
    switch (a.type) {
      case 'move':
        schedule('ink'); schedule('live');
        break;
      case 'draw':
        snapshot();
        page().objects.push(a.obj);
        schedule('ink'); schedule('live');
        break;
      case 'shape': {
        const d = draft; draft = null;
        const big = d.type === 'line' || d.type === 'arrow' ? Math.hypot(d.x2 - d.x1, d.y2 - d.y1) > 3 : Math.abs(d.w) > 3 || Math.abs(d.h) > 3;
        if (big) {
          if (d.w !== undefined) { if (d.w < 0) { d.x += d.w; d.w = -d.w; } if (d.h < 0) { d.y += d.h; d.h = -d.h; } }
          snapshot(); page().objects.push(d);
          schedule('ink');
        }
        schedule('live');
        break;
      }
      case 'erase':
        if (a.removed) {
          const h = H(page());
          h.undo.push(a.before); h.redo.length = 0;
          markDirty();
        }
        break;
      case 'laser':
        laser[laser.length - 1].active = false;
        schedule('live');
        break;
    }
    updateUI();
  }
  cLive.addEventListener('pointerup', finishAction);
  cLive.addEventListener('pointercancel', finishAction);
  cLive.addEventListener('pointerleave', () => { hoverDot = null; if (tool === 'laser') schedule('live'); });

  cLive.addEventListener('dblclick', (e) => {
    if (!project || tool !== 'select') return;
    const o = topHit(toPage(e));
    if (o && ['text', 'array', 'pointer', 'node'].includes(o.type)) openEditor(o);
  });

  function eraseAt(p) {
    const tol = (strokeW() * 2 + 4) / view().s, objs = page().objects;
    for (let i = objs.length - 1; i >= 0; i--) {
      if (hit(objs[i], p, tol)) {
        if (objs[i] === selected) selected = null;
        objs.splice(i, 1);
        action.removed = true;
        schedule('ink'); schedule('live');
      }
    }
  }

  // ---------- 文字編輯 ----------
  function editText(o) {
    if (o.type === 'text') return o.text;
    if (o.type === 'array') return o.values.join(' ');
    return o.label;
  }
  function openEditor(obj, kind, p) {
    kind = obj ? obj.type : kind;
    const at = obj ? (obj.type === 'pointer' ? { x: obj.x, y: obj.y + 40 } : obj.type === 'node' ? { x: obj.x, y: obj.y } : { x: obj.x, y: obj.y }) : p;
    edit = { obj, kind, p: at };
    const s = toScreen(at.x, at.y), sc = view().s;
    const size = kind === 'text' ? (obj ? obj.size : 16 + strokeW() * 3) : 20;
    editorEl.style.left = Math.round(s.x) + 'px';
    editorEl.style.top = Math.round(s.y) + 'px';
    editorEl.style.fontSize = Math.round(size * sc) + 'px';
    editorEl.style.fontFamily = kind === 'text' ? FONT : MONO;
    editorEl.style.color = kind === 'text' ? (obj ? obj.color : color) : '#111';
    editorEl.placeholder = PLACEHOLDER[kind];
    editorEl.value = obj ? editText(obj) : '';
    editorEl.hidden = false;
    autosize();
    if (obj) { selected = obj; schedule('live'); }
    requestAnimationFrame(() => { editorEl.focus(); editorEl.select(); });
  }
  function autosize() {
    editorEl.style.width = 'auto'; editorEl.style.height = 'auto';
    editorEl.style.width = Math.min(innerWidth - parseFloat(editorEl.style.left) - 8, Math.max(160, editorEl.scrollWidth + 12)) + 'px';
    editorEl.style.height = editorEl.scrollHeight + 'px';
  }
  editorEl.addEventListener('input', autosize);
  editorEl.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); cancelEditor(); }
    else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); commitEditor(); }
  });
  editorEl.addEventListener('blur', () => { if (edit) commitEditor(); });
  function cancelEditor() { edit = null; editorEl.hidden = true; }
  function commitEditor() {
    if (!edit) return;
    const { obj, kind, p } = edit;
    edit = null;
    const raw = editorEl.value;
    editorEl.hidden = true;
    const val = kind === 'text' ? raw.replace(/\s+$/, '') : raw.trim();
    if (obj) {
      snapshot();
      if (!val) { page().objects.splice(page().objects.indexOf(obj), 1); selected = null; }
      else if (kind === 'text') obj.text = val;
      else if (kind === 'array') obj.values = val.split(/[,，\s]+/).filter(Boolean);
      else obj.label = val;
    } else if (val) {
      snapshot();
      let o;
      if (kind === 'text') o = { type: 'text', x: p.x, y: p.y, text: val, color, size: 16 + strokeW() * 3 };
      else if (kind === 'array') o = { type: 'array', x: p.x, y: p.y, cell: 48, values: val.split(/[,，\s]+/).filter(Boolean), color };
      else if (kind === 'pointer') o = { type: 'pointer', x: p.x, y: p.y, label: val, color };
      else o = { type: 'node', x: p.x, y: p.y, label: val, color };
      page().objects.push(o);
    }
    schedule('ink'); schedule('live'); updateUI();
  }

  // ---------- 鍵盤 ----------
  window.addEventListener('keydown', (e) => {
    if (!project || !$('#modal').hidden) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod) {
      if (k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if (k === 'y') { e.preventDefault(); redo(); }
      else if (k === 's') { e.preventDefault(); saveProject(e.shiftKey); }
      else if (k === 'o') { e.preventDefault(); openProject(); }
      else if (k === 'e') { e.preventDefault(); exportPng(); }
      return;
    }
    if (e.altKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (selected) { selected = null; schedule('live'); return; }
      closeOverlay(); return;
    }
    if (e.key === 'Tab') { e.preventDefault(); $('#toolbar').classList.toggle('hidden'); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
      snapshot(); page().objects.splice(page().objects.indexOf(selected), 1); selected = null;
      schedule('ink'); schedule('live'); return;
    }
    if (e.key.startsWith('Arrow') && selected) { // 微調位置
      e.preventDefault();
      const d = e.shiftKey ? 10 : 1;
      snapshot();
      translate(selected, e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0, e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0);
      schedule('ink'); schedule('live'); return;
    }
    if (e.key === 'ArrowLeft') return gotoStep(cur - 1);
    if (e.key === 'ArrowRight') return gotoStep(cur + 1);
    if (e.key === 'Enter' && recording) return dupStep();
    if (/^[1-8]$/.test(e.key)) return setColor(COLORS[+e.key - 1]);
    if (e.key === '[') return setWidth(Math.max(0, widthIdx - 1));
    if (e.key === ']') return setWidth(Math.min(WIDTHS.length - 1, widthIdx + 1));
    if (k === 'b') return cycleBg();
    const t = TOOLS.find((x) => x[3] === k);
    if (t) setTool(t[0]);
  });

  // ---------- 工具列 ----------
  function setTool(t) {
    if (edit) commitEditor();
    tool = t;
    if (t !== 'select') selected = null;
    hoverDot = null;
    schedule('live'); updateUI();
  }
  function setColor(c) {
    color = c;
    if (selected && 'color' in selected) { snapshot(); selected.color = c; schedule('ink'); }
    updateUI();
  }
  function setWidth(i) {
    widthIdx = i;
    if (selected && 'width' in selected && selected.alpha !== 0.35) { snapshot(); selected.width = strokeW(); schedule('ink'); }
    updateUI();
  }
  function cycleBg() {
    const p = page();
    const order = p.bg.imageId && images.has(p.bg.imageId) ? ['image', 'white', 'grid', 'dark'] : ['white', 'grid', 'dark'];
    const next = order[(order.indexOf(p.bg.kind) + 1) % order.length];
    snapshot();
    p.bg = { kind: next, imageId: p.bg.imageId };
    schedule('bg'); updateUI();
    toast('背景：' + BG_NAME[next]);
  }
  function clearAll() {
    if (!page().objects.length) return;
    snapshot(); page().objects = []; selected = null;
    schedule('ink'); schedule('live');
    toast(`已清除（${MOD}+Z 可以復原）`);
  }

  function buildToolbar() {
    const mk = (id, ic, lb, key, attr) => {
      const b = document.createElement('button');
      b.dataset[attr] = id;
      b.title = key ? `${lb}（${key.length === 1 ? key.toUpperCase() : key}）` : lb;
      b.innerHTML = `<span class="ic">${ic}</span><span class="lb">${lb}</span>`;
      return b;
    };
    const tools = $('#tools');
    for (const [id, ic, lb, key] of TOOLS) tools.append(mk(id, ic, lb, key, 'tool'));
    const acts = $('#actions');
    for (const [id, ic, lb, key] of ACTIONS) acts.append(mk(id, ic, lb, key, 'act'));
    const cols = $('#colors');
    COLORS.forEach((c, i) => {
      const b = document.createElement('button');
      b.dataset.color = c; b.style.background = c; b.title = `顏色（${i + 1}）`;
      cols.append(b);
    });
    const ws = $('#widths');
    WIDTHS.forEach(([w, lb], i) => {
      const b = document.createElement('button');
      b.dataset.width = i; b.title = `${lb}（[ ] 調整）`;
      b.innerHTML = `<span style="height:${Math.max(2, w)}px"></span>`;
      ws.append(b);
    });
    $('#capStepBtn').title = `重新擷取螢幕當下一步（${MOD}+Shift+1）`;

    document.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || !project || b.closest('#modal')) return;
      if (b.dataset.tool) setTool(b.dataset.tool);
      else if (b.dataset.color) setColor(b.dataset.color);
      else if (b.dataset.width) setWidth(+b.dataset.width);
      else if (b.dataset.act) runAct(b.dataset.act);
    });
    // 按鈕不搶走鍵盤焦點，避免 Enter/空白鍵誤觸按鈕
    document.addEventListener('mousedown', (e) => { if (e.target.closest('#toolbar button, #stepbar button')) e.preventDefault(); });

    // 拖曳工具列
    const tb = $('#toolbar'), handle = $('#tbHandle');
    const saved = JSON.parse(localStorage.getItem('tbPos') || 'null');
    if (saved) { tb.style.left = saved.x + 'px'; tb.style.top = saved.y + 'px'; }
    let drag = null;
    handle.addEventListener('pointerdown', (e) => {
      handle.setPointerCapture(e.pointerId);
      drag = { dx: e.clientX - tb.offsetLeft, dy: e.clientY - tb.offsetTop, moved: false };
    });
    handle.addEventListener('pointermove', (e) => {
      if (!drag) return;
      drag.moved = true;
      const x = Math.max(0, Math.min(innerWidth - tb.offsetWidth, e.clientX - drag.dx));
      const y = Math.max(0, Math.min(innerHeight - 40, e.clientY - drag.dy));
      tb.style.left = x + 'px'; tb.style.top = y + 'px';
    });
    handle.addEventListener('pointerup', () => {
      if (drag && drag.moved) localStorage.setItem('tbPos', JSON.stringify({ x: tb.offsetLeft, y: tb.offsetTop }));
      else if (drag) tb.classList.toggle('collapsed'); // 點一下標題列：收合
      drag = null;
    });
  }

  function runAct(a) {
    switch (a) {
      case 'undo': return undo();
      case 'redo': return redo();
      case 'bg': return cycleBg();
      case 'clear': return clearAll();
      case 'record': return recording ? endSession() : startRecording();
      case 'open': return openProject();
      case 'save': return saveProject(false);
      case 'export': return exportPng();
      case 'close': return closeOverlay();
      case 'prev': return gotoStep(cur - 1);
      case 'next': return gotoStep(cur + 1);
      case 'dupStep': return dupStep();
      case 'capStep': return invoke('capture_step');
      case 'delStep': return delStep();
      case 'endRec': return endSession();
    }
  }

  function updateUI() {
    if (!project) return;
    document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
    document.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('active', b.dataset.color === color));
    document.querySelectorAll('[data-width]').forEach((b) => b.classList.toggle('active', +b.dataset.width === widthIdx));
    const rec = document.querySelector('[data-act="record"]');
    rec.classList.toggle('on', recording);
    rec.querySelector('.lb').textContent = recording ? '結束紀錄' : (project.pages.length > 1 ? '繼續紀錄' : '步驟紀錄');
    document.querySelector('[data-act="bg"] .lb').textContent = BG_NAME[page().bg.kind] || '背景';
    $('#recDot').hidden = !recording;
    const sb = $('#stepbar');
    sb.hidden = !(recording || project.pages.length > 1);
    sb.classList.toggle('not-rec', !recording);
    $('#stepLabel').textContent = `步驟 ${cur + 1} / ${project.pages.length}`;
    cLive.className = { select: 'c-select', text: 'c-text', eraser: 'c-eraser', laser: 'c-laser' }[tool] || '';
  }

  // ---------- 提示、對話框 ----------
  let toastTimer = 0;
  function toast(msg, ms = 1800) {
    const t = $('#toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }
  function ask(title, detail, buttons, primary = 0) {
    return new Promise((resolve) => {
      const m = $('#modal'), box = $('#modalBtns');
      $('#modalTitle').textContent = title;
      $('#modalDetail').textContent = detail;
      box.innerHTML = '';
      const done = (i) => { m.hidden = true; document.removeEventListener('keydown', onKey, true); resolve(i); };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(buttons.length - 1); }
      };
      buttons.forEach((lb, i) => {
        const b = document.createElement('button');
        b.textContent = lb;
        if (i === primary) b.className = 'primary';
        b.onclick = () => done(i);
        box.append(b);
      });
      document.addEventListener('keydown', onKey, true);
      m.hidden = false;
      box.children[primary].focus();
    });
  }

  window.addEventListener('resize', () => { if (visible && project) { fitCanvases(); schedule('all'); } });

  buildToolbar();
  releaseCanvases();
  invoke('overlay_ready').catch(() => {});

  // 開發測試用：在瀏覽器裡直接開 board.html 時可呼叫
  window.__algoboard = {
    get project() { return project; },
    start: (d) => onStart(d),
    setTool, render: () => { schedule('all'); flush(); },
    addObj: (o) => { page().objects.push(o); schedule('all'); flush(); },
  };
})();

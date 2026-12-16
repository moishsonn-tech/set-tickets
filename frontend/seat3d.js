/* SET 3D seat map — a WebGL view of an event's seat map, built from the same layout the 2D map uses (layoutOf in app.js).
   Buyers fly into the venue, orbit it, tap a section or seat to see the view from that seat, and pick it from there.
   The viewer is ONE persistent element: render() rebuilds the page, hydrate() moves this element into the new slot, so the
   camera, scene and WebGL context survive every re-render. three.js loads on first use (import map in index.html).
   Seat state (taken / yours) and picking stay in app.js — this file only draws and calls back:
     Seat3D.show(slotEl, model, states, handlers)   states = {off:Set, mine:Set, preview}   handlers = {pick(id), pickGa(code), money(cents), fail()} */
(function () {
  'use strict';
  const M = 0.5 / 26;                       // metres per map unit (one seat is 26 units wide)
  const EYE = 1.15, GOLD = 0xf4cd5e;
  let T = null, OC = null, loading = null, V = null;
  const load = () => loading ||= Promise.all([import('three'), import('three/addons/controls/OrbitControls.js')])
    .then(([t, o]) => { T = t; OC = o.OrbitControls; });
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const ease = k => k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ── public ──────────────────────────────────────────────────────────────
  window.Seat3D = {
    show(slot, model, states, h) {
      if (!V) V = makeHost();
      V.h = h; V.states = states;
      if (V.host.parentNode !== slot) slot.appendChild(V.host);
      V.host.classList.toggle('s3d-preview', !!states.preview);
      if (V.key !== model.key) { V.key = model.key; V.model = model; build(); }
      else { V.model = model; paint(); bar(); }
      if (V.scene && !V.raf) loop();
    },
    full(on) { if (V) setFull(on); },
  };

  function makeHost() {
    const host = document.createElement('div');
    host.className = 's3d';
    host.innerHTML = `<div class="s3d-gl"></div><div class="s3d-labels"></div><div class="s3d-tip" hidden></div><div class="s3d-fade off"></div>
      <div class="s3d-top"><button type="button" class="s3d-btn" data-s3d="replay" title="Replay fly-in">▶︎ Fly in</button>
        <button type="button" class="s3d-btn" data-s3d="full" title="Full screen">⤢</button></div>
      <div class="s3d-msg">Loading 3D venue…</div><div class="s3d-bar"></div>`;
    const v = { host, gl: host.querySelector('.s3d-gl'), labelsEl: host.querySelector('.s3d-labels'), tip: host.querySelector('.s3d-tip'),
      fade: host.querySelector('.s3d-fade'), msg: host.querySelector('.s3d-msg'), barEl: host.querySelector('.s3d-bar'), mode: 'orbit', raf: 0 };
    host.addEventListener('click', e => { const b = e.target.closest('[data-s3d]'); if (!b) return; e.stopPropagation(); act(b.dataset.s3d, b.dataset.v); });
    return v;
  }
  function act(a, v) {
    if (a === 'full') return setFull(!V.host.classList.contains('s3d-full'));
    if (a === 'replay') return intro();
    if (a === 'back') return toOverview();
    if (a === 'pick') return V.h.pick(v);
    if (a === 'ga') return V.h.pickGa(v);
    if (a === 'sec') return flySection(+v);
  }
  function setFull(on) {
    V.host.classList.toggle('s3d-full', on); document.body.classList.toggle('s3d-lock', on);
    requestAnimationFrame(resize); bar();
  }

  // ── scene ───────────────────────────────────────────────────────────────
  async function build() {
    const model = V.model, key = V.key;
    V.msg.hidden = false; V.msg.textContent = 'Loading 3D venue…';
    try { await load(); if (document.fonts?.ready) await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 800))]); }
    catch (e) { V.msg.textContent = '3D view could not load. Check your connection.'; return V.h.fail?.(); }
    if (key !== V.key) return;                       // another event was opened meanwhile
    if (!V.renderer) {
      try {
        V.renderer = new T.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
      } catch (e) { V.msg.textContent = '3D view is not available on this device.'; return V.h.fail?.(); }
      V.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
      V.renderer.toneMapping = T.ACESFilmicToneMapping; V.renderer.toneMappingExposure = 1.1;
      V.gl.appendChild(V.renderer.domElement);
      V.camera = new T.PerspectiveCamera(55, 1, .1, 2000);
      V.controls = new OC(V.camera, V.renderer.domElement);
      Object.assign(V.controls, { enableDamping: true, dampingFactor: .08, maxPolarAngle: 1.42, screenSpacePanning: false, rotateSpeed: .6 });
      V.ray = new T.Raycaster(); V.v2 = new T.Vector2(); V.tmp = new T.Object3D(); V.c = new T.Color();
      pointer(); new ResizeObserver(resize).observe(V.host);
    }
    if (V.scene) dispose(V.scene);
    V.scene = scene(model);
    V.msg.hidden = true; resize(); paint(); labels(); bar();
    V.mode = 'orbit'; V.cur = null;
    if (!reduced() && !V.introSeen?.[key]) { (V.introSeen ||= {})[key] = 1; intro(); } else toOverview(true);
    if (!V.raf) loop();
  }
  function dispose(sc) {
    sc.traverse(o => { o.geometry?.dispose?.(); const m = o.material; (Array.isArray(m) ? m : m ? [m] : []).forEach(x => { x.map?.dispose?.(); x.dispose?.(); }); });
  }

  function scene(model) {
    const sc = new T.Scene(), seats = model.seats.filter(s => !s.ga);
    sc.background = new T.Color(0x05070d);
    // venue size from every seat + the stage
    const xs = seats.map(s => s.x), zs = seats.map(s => s.y), st = model.stage;
    if (model.ga.length) model.ga.forEach(g => g.corners.forEach(([x, y]) => { xs.push(x); zs.push(y); }));
    if (st) { xs.push(+st.x, +st.x + +st.w); zs.push(+st.y, +st.y + +st.h); }
    if (!xs.length) { xs.push(-200, 200); zs.push(-150, 150); }
    const b = { x0: Math.min(...xs) * M, x1: Math.max(...xs) * M, z0: Math.min(...zs) * M, z1: Math.max(...zs) * M };
    b.cx = (b.x0 + b.x1) / 2; b.cz = (b.z0 + b.z1) / 2; b.span = Math.max(12, b.x1 - b.x0, b.z1 - b.z0);
    V.b = b;
    heights(model);
    const top = Math.max(2, ...seats.map(s => s.e));
    sc.fog = new T.Fog(0x05070d, b.span * .9, b.span * 3.2);

    // light
    sc.add(new T.HemisphereLight(0x9fb0d0, 0x0a0a10, .75));
    const sun = new T.DirectionalLight(0xffffff, .9); sun.position.set(b.cx + b.span * .2, top + b.span * .8, b.cz + b.span * .4); sc.add(sun);
    sc.add(new T.AmbientLight(0xffffff, .18));

    // room: floor, walls, ceiling with light dots
    const rx = (b.x1 - b.x0) / 2 + 5, rz = (b.z1 - b.z0) / 2 + 5, H = top + 12;
    const floor = new T.Mesh(new T.CircleGeometry(1, 72), new T.MeshStandardMaterial({ color: 0x0d1118, roughness: .55, metalness: .1 }));
    floor.rotation.x = -Math.PI / 2; floor.scale.set(rx * 1.05, rz * 1.05, 1); floor.position.set(b.cx, 0, b.cz); sc.add(floor);
    const wall = new T.Mesh(new T.CylinderGeometry(1, 1, H, 72, 1, true), new T.MeshStandardMaterial({ color: 0x0b0e15, roughness: .9, side: T.BackSide }));
    wall.scale.set(rx, 1, rz); wall.position.set(b.cx, H / 2, b.cz); sc.add(wall);
    const ceil = new T.Mesh(new T.CircleGeometry(1, 72), new T.MeshStandardMaterial({ color: 0x07090e, roughness: 1 }));   // faces down only: the overview camera looks in through the roof
    ceil.rotation.x = Math.PI / 2; ceil.scale.set(rx, rz, 1); ceil.position.set(b.cx, H, b.cz); sc.add(ceil);
    { const step = Math.max(4, b.span / 14), pts = [];
      for (let x = b.x0 - 2; x <= b.x1 + 2; x += step) for (let z = b.z0 - 2; z <= b.z1 + 2; z += step)
        if (((x - b.cx) / rx) ** 2 + ((z - b.cz) / rz) ** 2 < .9) pts.push([x, z]);
      const dots = new T.InstancedMesh(new T.PlaneGeometry(.9, .9).rotateX(Math.PI / 2), new T.MeshBasicMaterial({ color: 0xfff3d6 }), pts.length);
      pts.forEach(([x, z], i) => { V.tmp.position.set(x, H - .05, z); V.tmp.rotation.set(0, 0, 0); V.tmp.scale.set(1, 1, 1); V.tmp.updateMatrix(); dots.setMatrixAt(i, V.tmp.matrix); });
      sc.add(dots); }

    // stage, LED screen, truss, beams
    V.look0 = new T.Vector3(b.cx, 1.5, b.cz);
    const aud = seats.length ? { x: seats.reduce((a, s) => a + s.x, 0) / seats.length * M, z: seats.reduce((a, s) => a + s.y, 0) / seats.length * M } : { x: b.cx, z: b.cz + 5 };
    if (st) {
      const sw = +st.w * M, sd = +st.h * M, sx = (+st.x + +st.w / 2) * M, sz = (+st.y + +st.h / 2) * M;
      // the stage is an upright rectangle on the map; the audience is on the side its seats are (snapped to an axis)
      const dx = aud.x - sx, dz = aud.z - sz, d = Math.abs(dx) > Math.abs(dz) ? new T.Vector2(Math.sign(dx), 0) : new T.Vector2(0, Math.sign(dz) || 1);
      const front = d.y ? sw : sd, deep = d.y ? sd : sw;
      const stage = new T.Mesh(new T.BoxGeometry(sw, 1.3, sd), new T.MeshStandardMaterial({ color: 0x15171e, roughness: .4, metalness: .3 }));
      stage.position.set(sx, .65, sz); sc.add(stage);
      const edge = new T.Mesh(new T.BoxGeometry(front, .06, .06), new T.MeshBasicMaterial({ color: GOLD })); edge.position.set(sx + d.x * (deep / 2 + .03), 1.3, sz + d.y * (deep / 2 + .03)); edge.rotation.y = Math.atan2(d.x, d.y); sc.add(edge);
      const scrW = Math.min(front * 1.05, 26), scrH = scrW * .42, back = deep / 2 + .6;
      const scr = new T.Mesh(new T.PlaneGeometry(scrW, scrH), new T.MeshBasicMaterial({ map: screenTex(model), toneMapped: false }));
      scr.position.set(sx - d.x * back, 1.3 + 1.2 + scrH / 2, sz - d.y * back); scr.rotation.y = Math.atan2(d.x, d.y); sc.add(scr);
      const side = new T.Vector2(d.y, -d.x);
      [-1, 1].forEach(k => { const w2 = scrW * .32, s2 = new T.Mesh(new T.PlaneGeometry(w2, w2 * 1.35), new T.MeshBasicMaterial({ map: screenTex(model, true), toneMapped: false }));
        s2.position.set(sx + side.x * k * (scrW / 2 + w2 * .8) - d.x * (back - .3), 1.3 + 1.6 + w2 * .67, sz + side.y * k * (scrW / 2 + w2 * .8) - d.y * (back - .3)); s2.rotation.y = Math.atan2(d.x, d.y) - k * .25; sc.add(s2); });
      const trussY = 1.3 + 1.2 + scrH + 2.2;
      const truss = new T.Mesh(new T.BoxGeometry(front * 1.1, .35, .35), new T.MeshStandardMaterial({ color: 0x2a2d35, metalness: .6, roughness: .4 }));
      truss.position.set(sx + d.x * deep * .2, trussY, sz + d.y * deep * .2); truss.rotation.y = Math.atan2(d.x, d.y); sc.add(truss);
      V.beams = [];
      const beamMat = c => new T.MeshBasicMaterial({ color: c, transparent: true, opacity: .1, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide });
      for (let i = 0; i < 8; i++) {
        const len = trussY + 4, cone = new T.Mesh(new T.ConeGeometry(len * .16, len, 24, 1, true), beamMat(i % 2 ? 0xff4fd8 : 0xfff0c2));
        cone.geometry.translate(0, -len / 2, 0);
        const pivot = new T.Object3D(), t = (i / 7 - .5) * front;
        pivot.position.set(truss.position.x + side.x * t, trussY, truss.position.z + side.y * t); pivot.add(cone); sc.add(pivot);
        pivot.userData = { ph: i * .9, base: Math.atan2(d.x, d.y) }; V.beams.push(pivot);
      }
      const pl = new T.PointLight(0xff4fd8, 60, b.span, 1.6); pl.position.set(sx, trussY, sz); sc.add(pl);
      const pl2 = new T.PointLight(GOLD, 40, b.span, 1.6); pl2.position.set(sx + d.x * deep, 4, sz + d.y * deep); sc.add(pl2);
      V.look0.set(scr.position.x, scr.position.y - scrH * .25, scr.position.z);
      V.stageInfo = { sx, sz, d, sd: deep };
    } else V.stageInfo = { sx: b.cx, sz: b.z0, d: new T.Vector2(0, 1), sd: 0 };

    // seats: cushion + back (two instanced meshes sharing matrices), risers under raised seats
    const n = seats.length;
    const cushion = new T.InstancedMesh(new T.BoxGeometry(.46, .1, .42).translate(0, .42, 0), new T.MeshStandardMaterial({ roughness: .62 }), n);
    const back = new T.InstancedMesh(new T.BoxGeometry(.46, .52, .07).translate(0, .7, .2), new T.MeshStandardMaterial({ roughness: .62 }), n);
    const risers = seats.filter(s => s.e > .05);
    const riser = new T.InstancedMesh(new T.BoxGeometry(1, 1, 1).translate(0, -.5, 0), new T.MeshStandardMaterial({ color: 0x3a3f4a, roughness: .95 }), Math.max(1, risers.length));
    V.idx = new Map(); V.seatAt = seats;
    seats.forEach((s, i) => {
      V.tmp.position.set(s.x * M, s.e, s.y * M); V.tmp.rotation.set(0, s.yaw, 0); V.tmp.scale.set(1, 1, 1); V.tmp.updateMatrix();
      cushion.setMatrixAt(i, V.tmp.matrix); back.setMatrixAt(i, V.tmp.matrix); V.idx.set(s.id, i);
    });
    risers.forEach((s, i) => {
      const h = s.e - s.floor; V.tmp.position.set(s.x * M, s.e, s.y * M); V.tmp.rotation.set(0, s.yaw, 0);
      V.tmp.scale.set(s.gw * M, Math.max(.05, h), s.rg * M); V.tmp.updateMatrix(); riser.setMatrixAt(i, V.tmp.matrix);
    });
    riser.count = risers.length; sc.add(riser, cushion, back);
    V.seatMeshes = [cushion, back];

    // standing areas
    V.gaMeshes = model.ga.map(g => {
      const [a, b2, , d4] = g.corners, w = Math.hypot(b2[0] - a[0], b2[1] - a[1]) * M, dd = Math.hypot(d4[0] - a[0], d4[1] - a[1]) * M, ang = Math.atan2(b2[1] - a[1], b2[0] - a[0]);
      const cx = g.corners.reduce((s, p) => s + p[0], 0) / 4 * M, cz = g.corners.reduce((s, p) => s + p[1], 0) / 4 * M;
      const m = new T.Mesh(new T.BoxGeometry(w, .14, dd), new T.MeshStandardMaterial({ color: g.color, roughness: .5, transparent: true, opacity: .85, emissive: new T.Color(g.color), emissiveIntensity: .25 }));
      m.position.set(cx, g.e + .07, cz); m.rotation.y = -ang; m.userData.ga = g; sc.add(m);
      const rail = new T.Mesh(new T.BoxGeometry(w + .2, .9, dd + .2), new T.MeshBasicMaterial({ color: GOLD, wireframe: true, transparent: true, opacity: .35 }));
      rail.position.set(cx, g.e + .45, cz); rail.rotation.y = -ang; sc.add(rail);
      g.pos = new T.Vector3(cx, g.e, cz); return m;
    });

    // ribbon boards along the front of every raised section ("EVENT · LOWER LEVEL · FROM $65")
    const texCache = {};
    model.secs.forEach(sec => {
      const row0 = seats.filter(s => s.sec === sec.i && s.r === 0); if (!row0.length || !(row0[0].e > .5)) return;
      let L = row0[0], R = row0[0];
      const fx = -Math.sin(row0[0].yaw), fz = -Math.cos(row0[0].yaw), sx2 = Math.cos(row0[0].yaw), sz2 = -Math.sin(row0[0].yaw);
      row0.forEach(s => { const p = s.x * sx2 + s.y * sz2; if (p < L.x * sx2 + L.y * sz2) L = s; if (p > R.x * sx2 + R.y * sz2) R = s; });
      const off = row0[0].rg * M * .6, len = Math.hypot(R.x - L.x, R.y - L.y) * M + row0[0].gw * M;
      const lvl = model.levels[sec.li]?.name || '', k = sec.li;
      const tex = texCache[k] ||= ribbonTex(`${model.title} · ${lvl}${model.fromByLevel[k] ? ' · FROM ' + V.h.money(model.fromByLevel[k]) : ''}`);
      const t2 = tex.clone(); t2.needsUpdate = true; t2.repeat.set(Math.max(1, len / 9), 1);
      const board = new T.Mesh(new T.PlaneGeometry(len, .62), new T.MeshBasicMaterial({ map: t2, toneMapped: false }));
      board.position.set((L.x + R.x) / 2 * M + fx * off, row0[0].e - .02, (L.y + R.y) / 2 * M + fz * off);
      board.rotation.y = row0[0].yaw + Math.PI; sc.add(board);
    });
    return sc;
  }

  // seat heights: floor level gently raked; each higher level a bowl that rises behind the one below it (or a balcony above it)
  function heights(model) {
    const seats = model.seats, nl = Math.max(1, model.levels.length), base = [], rake = [];
    const grid = new Set(), cell = 40, key = (x, y) => `${Math.round(x / cell)},${Math.round(y / cell)}`;
    let topPrev = 0;
    for (let li = 0; li < nl; li++) {
      const mine = seats.filter(s => s.li === li), maxR = Math.max(0, ...mine.map(s => s.r));
      const overlap = li > 0 && mine.some(s => grid.has(key(s.x, s.y)));
      rake[li] = li === 0 ? (nl > 1 ? .1 : .16) : .48;
      base[li] = li === 0 ? 0 : overlap ? topPrev + 3.4 : li === 1 ? 1.1 : topPrev + 2.4;
      mine.forEach(s => { s.e = s.ga ? base[li] : base[li] + rake[li] * s.r; s.floor = overlap ? base[li] - 1 : 0; });
      topPrev = base[li] + rake[li] * maxR;
      mine.forEach(s => grid.add(key(s.x, s.y)));
    }
    model.ga.forEach(g => { g.e = base[g.li] || 0; });
  }

  function screenTex(model, side) {
    const c = document.createElement('canvas'); c.width = side ? 512 : 1024; c.height = side ? 690 : 430; const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, c.width, c.height); g.addColorStop(0, '#2a0a4a'); g.addColorStop(.45, '#d6337f'); g.addColorStop(.8, '#f39a4a'); g.addColorStop(1, '#f4cd5e');
    x.fillStyle = g; x.fillRect(0, 0, c.width, c.height);
    const r = x.createRadialGradient(c.width / 2, c.height * .55, 10, c.width / 2, c.height * .55, c.width * .6); r.addColorStop(0, 'rgba(255,255,255,.35)'); r.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = r; x.fillRect(0, 0, c.width, c.height);
    x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle';
    const title = String(model.title || '').toUpperCase(); let fs = side ? 70 : 120;
    x.font = `${fs}px Anton, Impact, sans-serif`; while (x.measureText(title).width > c.width * .86 && fs > 24) { fs -= 4; x.font = `${fs}px Anton, Impact, sans-serif`; }
    x.shadowColor = 'rgba(0,0,0,.35)'; x.shadowBlur = 18;
    if (side) { x.save(); x.translate(c.width / 2, c.height / 2); x.rotate(-Math.PI / 2); x.font = `${Math.min(fs * 1.4, 110)}px Anton, Impact, sans-serif`; x.fillText(title, 0, 0); x.restore(); }
    else { x.fillText(title, c.width / 2, c.height * .46); x.font = '600 30px Inter, system-ui, sans-serif'; x.globalAlpha = .9; x.fillText(String(model.venue || '').toUpperCase(), c.width / 2, c.height * .72); }
    const t = new T.CanvasTexture(c); t.colorSpace = T.SRGBColorSpace; return t;
  }
  function ribbonTex(text) {
    const c = document.createElement('canvas'); c.width = 1024; c.height = 72; const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 0, 72); g.addColorStop(0, '#1a1240'); g.addColorStop(1, '#0a0f22'); x.fillStyle = g; x.fillRect(0, 0, 1024, 72);
    x.fillStyle = '#f4cd5e'; x.fillRect(0, 2, 1024, 3); x.fillRect(0, 67, 1024, 3);
    x.font = '600 34px Inter, system-ui, sans-serif'; x.textBaseline = 'middle'; x.fillStyle = '#f4cd5e';
    const s = '  •  ' + String(text).toUpperCase(); let px = 0; const w = x.measureText(s).width || 400;
    while (px < 1024) { x.fillText(s, px, 37); px += w; }
    const t = new T.CanvasTexture(c); t.colorSpace = T.SRGBColorSpace; t.wrapS = T.RepeatWrapping; return t;
  }

  // ── colours from state ──────────────────────────────────────────────────
  function seatColor(s) {
    const st = V.states;
    if (V.hover === s.id) return V.c.set(0xffffff);
    if (st.mine.has(s.id)) return V.c.set(GOLD);
    if (st.off.has(s.id) || !s.tt) return V.c.set(0x2b303a);
    V.c.set(s.color); const hsl = {}; V.c.getHSL(hsl); return V.c.setHSL(hsl.h, Math.min(hsl.s, .65), Math.max(hsl.l, .5));
  }
  function paint() {
    if (!V.seatMeshes) return;
    V.seatAt.forEach((s, i) => { const c = seatColor(s); V.seatMeshes[0].setColorAt(i, c); V.c.multiplyScalar(.8); V.seatMeshes[1].setColorAt(i, V.c); });
    V.seatMeshes.forEach(m => { m.instanceColor.needsUpdate = true; });
    labelText();
  }
  function paintOne(id) { const i = V.idx.get(id); if (i == null) return; const c = seatColor(V.seatAt[i]); V.seatMeshes[0].setColorAt(i, c); V.c.multiplyScalar(.8); V.seatMeshes[1].setColorAt(i, V.c); V.seatMeshes.forEach(m => { m.instanceColor.needsUpdate = true; }); }

  // ── section labels (projected HTML chips) ───────────────────────────────
  function labels() {
    V.labelsEl.innerHTML = '';
    V.labels = V.model.secs.map(sec => {
      const ss = V.seatAt.filter(s => s.sec === sec.i), ga = V.model.ga.find(g => g.sec === sec.i);
      if (!ss.length && !ga) return null;
      const pos = ga ? ga.pos.clone().setY(ga.e + 1.6) : new T.Vector3(ss.reduce((a, s) => a + s.x, 0) / ss.length * M, Math.max(...ss.map(s => s.e)) + 1.6, ss.reduce((a, s) => a + s.y, 0) / ss.length * M);
      const el = document.createElement('button'); el.type = 'button'; el.className = 's3d-chip'; el.dataset.s3d = 'sec'; el.dataset.v = sec.i;
      V.labelsEl.appendChild(el); return { sec, el, pos, ss, ga };
    }).filter(Boolean);
    labelText();
  }
  function labelText() {
    if (!V.labels) return;
    const st = V.states;
    V.labels.forEach(l => {
      const free = l.ga ? l.ga.spots.filter(id => !st.off.has(id)) : l.ss.filter(s => s.tt && !st.off.has(s.id));
      const from = l.ga ? (free.length ? l.ga.price : null) : free.length ? Math.min(...free.map(s => s.price)) : null;
      const mine = l.ga ? l.ga.spots.filter(id => st.mine.has(id)).length : l.ss.filter(s => st.mine.has(s.id)).length;
      l.el.classList.toggle('mine', mine > 0); l.el.classList.toggle('out', from == null);
      l.el.innerHTML = `<b>${esc(l.sec.name)}</b><span>${mine ? mine + ' yours' : from == null ? 'Sold out' : from ? 'from ' + esc(V.h.money(from)) : 'Free'}</span>`;
      l.w = 0;
    });
  }
  const pv = () => V.pv ||= new T.Vector3();
  function placeLabels() {
    if (!V.labels) return;
    const show = V.mode === 'orbit', W = V.host.clientWidth, H = V.host.clientHeight, placed = [];
    V.labelsEl.style.display = show ? '' : 'none'; if (!show) return;
    const cam = V.camera.position;
    const order = V.labels.map(l => ({ l, d: l.pos.distanceToSquared(cam) })).sort((a, b) => a.d - b.d);
    for (const { l } of order) {
      const p = pv().copy(l.pos).project(V.camera);
      if (p.z > 1 || p.x < -1.1 || p.x > 1.1 || p.y < -1.1 || p.y > 1.1) { l.el.style.visibility = 'hidden'; continue; }
      const x = (p.x + 1) / 2 * W, y = (1 - p.y) / 2 * H;
      if (!l.w) { l.w = l.el.offsetWidth || 80; l.h = l.el.offsetHeight || 30; }
      const r = { x0: x - l.w / 2, x1: x + l.w / 2, y0: y - l.h, y1: y };
      if (placed.some(q => r.x0 < q.x1 + 4 && r.x1 > q.x0 - 4 && r.y0 < q.y1 + 2 && r.y1 > q.y0 - 2)) { l.el.style.visibility = 'hidden'; continue; }
      placed.push(r); l.el.style.visibility = ''; l.el.style.transform = `translate(${x - l.w / 2}px,${y - l.h}px)`;
    }
  }

  // ── the bottom bar ──────────────────────────────────────────────────────
  function bar() {
    if (!V.model) return;
    const st = V.states, full = V.host.classList.contains('s3d-full'), n = st.mine.size, h = V.h;
    const done = full ? `<button type="button" class="btn btn-accent btn-sm" data-s3d="full">${n ? 'Done · ' + n + ' seat' + (n === 1 ? '' : 's') : 'Close'}</button>` : '';
    if (V.mode === 'seat' && V.cur) {
      const s = V.cur.ga ? null : V.seatAt[V.idx.get(V.cur.id)];
      if (V.cur.ga) {
        const g = V.cur.ga, free = g.spots.filter(id => !st.off.has(id)).length, mine = g.spots.filter(id => st.mine.has(id)).length;
        V.barEl.innerHTML = `<div class="s3d-info"><b>${esc(g.name)}</b><small>Standing · ${g.price ? esc(h.money(g.price)) : 'Free'}${mine ? ' · ' + mine + ' yours' : ''}</small></div>
          <div class="s3d-acts"><button type="button" class="btn btn-ghost btn-sm s3d-back" data-s3d="back">← Map</button>
          ${st.preview ? '' : free ? `<button type="button" class="btn btn-accent btn-sm" data-s3d="ga" data-v="${esc(g.code)}">Add a spot</button>` : '<span class="chip bad">Sold out</span>'}${done}</div>`;
        return;
      }
      if (!s) return;
      const mine = st.mine.has(s.id), off = st.off.has(s.id) || !s.tt;
      V.barEl.innerHTML = `<div class="s3d-info"><b>${esc(s.name)}</b><small>${off && !mine ? 'Not available' : `${esc(s.ttName)} · ${s.price ? esc(h.money(s.price)) : 'Free'}`}</small></div>
        <div class="s3d-acts"><button type="button" class="btn btn-ghost btn-sm s3d-back" data-s3d="back">← Map</button>
        ${st.preview ? '' : mine ? `<button type="button" class="btn btn-dark btn-sm" data-s3d="pick" data-v="${esc(s.id)}">✓ Selected · Remove</button>` : off ? '' : `<button type="button" class="btn btn-accent btn-sm" data-s3d="pick" data-v="${esc(s.id)}">Select this seat</button>`}${done}</div>`;
    } else {
      V.barEl.innerHTML = `<div class="s3d-info"><b>${n ? n + ' seat' + (n === 1 ? '' : 's') + ' selected' : 'Explore the venue'}</b><small>Drag to turn · pinch to zoom · tap a section or seat to see your view</small></div>${done ? `<div class="s3d-acts">${done}</div>` : ''}`;
    }
  }

  // ── camera moves ────────────────────────────────────────────────────────
  function overviewPose() {
    const b = V.b, si = V.stageInfo, d = si.d, side = new T.Vector2(d.y, -d.x);
    const far = Math.max(...V.seatAt.map(s => (s.x * M - si.sx) * d.x + (s.y * M - si.sz) * d.y), b.span * .5);
    const pos = new T.Vector3(si.sx + d.x * far * 1.15 + side.x * b.span * .18, Math.max(...V.seatAt.map(s => s.e), 2) + b.span * .55, si.sz + d.y * far * 1.15 + side.y * b.span * .18);
    const tgt = new T.Vector3(b.cx * .5 + (si.sx + d.x * far * .35) * .5, 0, b.cz * .5 + (si.sz + d.y * far * .35) * .5);
    return { pos, tgt };
  }
  function fly(pos, look, dur, lift, then) {
    V.anim = { t0: performance.now(), dur, p0: V.camera.position.clone(), l0: (V.lookNow || V.controls.target).clone(), p1: pos, l1: look, lift, then };
    V.controls.enabled = false;
  }
  function toOverview(instant) {
    V.mode = 'orbit'; V.cur = null; bar();
    const o = V.lastOrbit || overviewPose();
    const fin = () => { V.controls.target.copy(o.tgt); V.controls.enabled = true; V.lookNow = null; const sp = V.b.span; V.controls.minDistance = 3; V.controls.maxDistance = sp * 2.2; V.controls.update(); };
    if (instant) { V.camera.position.copy(o.pos); V.camera.lookAt(o.tgt); fin(); return; }
    fly(o.pos, o.tgt, 1300, 4, fin);
  }
  function rememberOrbit() { if (V.mode === 'orbit' && !V.anim) V.lastOrbit = { pos: V.camera.position.clone(), tgt: V.controls.target.clone() }; }
  function seatPose(x, z, e, yaw) {
    const eye = new T.Vector3(x, e + EYE, z);
    const fwd = new T.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
    const look = V.look0.clone();
    // look at the stage, but never behind the seat's own facing
    const to = look.clone().sub(eye); if (to.clone().setY(0).normalize().dot(fwd) < .2) look.copy(eye).add(fwd.multiplyScalar(20)).setY(e + 1);
    return { eye, look };
  }
  function flySeat(s) {
    rememberOrbit();
    const { eye, look } = seatPose(s.x * M, s.y * M, s.e, s.yaw);
    const near = V.mode === 'seat';
    V.mode = 'seat'; V.cur = { id: s.id }; V.seatLook = { eye, base: look.clone().sub(eye).normalize(), yaw: 0, pitch: 0 }; bar();
    fly(eye, look, near ? 1100 : 1700, near ? 1.5 : 6, () => { V.lookNow = look.clone(); });
  }
  function flyGa(g) {
    rememberOrbit();
    const si = V.stageInfo, eye = g.pos.clone().setY(g.e + 1.7), look = V.look0.clone();
    if (!V.model.stage) look.copy(eye).add(new T.Vector3(0, 0, -10));
    V.mode = 'seat'; V.cur = { ga: g }; V.seatLook = { eye, base: look.clone().sub(eye).normalize(), yaw: 0, pitch: 0 }; bar();
    fly(eye, look, 1600, 6, () => { V.lookNow = look.clone(); });
  }
  function flySection(i) {
    const g = V.model.ga.find(x => x.sec === i); if (g) return flyGa(g);
    const ss = V.seatAt.filter(s => s.sec === i); if (!ss.length) return;
    const free = ss.filter(s => s.tt && !V.states.off.has(s.id)), pool = free.length ? free : ss;
    // the best open seat: middle of the section, nearest the front
    const mx = pool.reduce((a, s) => a + s.x, 0) / pool.length, my = pool.reduce((a, s) => a + s.y, 0) / pool.length;
    const best = pool.slice().sort((a, b) => (a.r - b.r) * 3 + (Math.hypot(a.x - mx, a.y - my) - Math.hypot(b.x - mx, b.y - my)) / 26)[0];
    const mid = pool.slice().sort((a, b) => Math.abs(a.r - pool[0].r - 3) - Math.abs(b.r - pool[0].r - 3) || Math.hypot(a.x - mx, a.y - my) - Math.hypot(b.x - mx, b.y - my))[0] || best;
    flySeat(mid);
  }
  function intro() {
    if (!V.scene) return;
    const si = V.stageInfo, d = si.d, b = V.b;
    const floorSeats = V.seatAt.filter(s => s.li === 0);
    const farF = floorSeats.length ? Math.max(...floorSeats.map(s => (s.x * M - si.sx) * d.x + (s.y * M - si.sz) * d.y)) : b.span * .5;
    const at = (k, y, sideK = 0) => new T.Vector3(si.sx + d.x * k - d.y * sideK, y, si.sz + d.y * k + d.x * sideK);
    const o = overviewPose();
    V.path = new T.CatmullRomCurve3([at(farF + 3, 1.7), at(farF * .55 + 2, 1.9), at(si.sd + 9, 3.2), at(b.span * .3, b.span * .28, b.span * .12), o.pos], false, 'centripetal');
    V.introT = { t0: performance.now(), dur: 7000, end: o };
    V.mode = 'intro'; V.cur = null; V.anim = null; V.controls.enabled = false; V.lastOrbit = null; bar();
    V.fade.classList.remove('off'); void V.fade.offsetWidth; V.fade.classList.add('off');
  }

  // ── input ───────────────────────────────────────────────────────────────
  function pointer() {
    const el = V.renderer.domElement; let down = null;
    el.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY, t: performance.now(), yaw: V.seatLook?.yaw || 0, pitch: V.seatLook?.pitch || 0 };
      if (V.mode === 'intro') { V.introT = null; toOverview(); } });
    el.addEventListener('pointermove', e => {
      if (down && V.mode === 'seat' && !V.anim && e.buttons) {
        const k = 3 / Math.max(300, V.host.clientWidth);
        V.seatLook.yaw = Math.max(-1.9, Math.min(1.9, down.yaw + (e.clientX - down.x) * k));
        V.seatLook.pitch = Math.max(-.7, Math.min(.6, down.pitch + (e.clientY - down.y) * k));
      }
      if (e.pointerType === 'mouse' && !e.buttons) hoverAt(e);
    });
    el.addEventListener('pointerleave', () => { setHover(null); });
    el.addEventListener('pointerup', e => {
      if (!down) return; const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y), quick = performance.now() - down.t < 600; down = null;
      if (moved < 7 && quick) tap(e);
    });
    V.controls.addEventListener('end', rememberOrbit);
  }
  function hit(e) {
    const r = V.renderer.domElement.getBoundingClientRect();
    V.v2.set((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1);
    V.ray.setFromCamera(V.v2, V.camera);
    const h = V.ray.intersectObjects([...V.seatMeshes, ...V.gaMeshes], false)[0]; if (!h) return null;
    if (h.object.userData.ga) return { ga: h.object.userData.ga };
    return { seat: V.seatAt[h.instanceId] };
  }
  function tap(e) {
    if (!V.scene || V.mode === 'intro') return;
    const h = hit(e); if (!h) return;
    if (h.ga) return flyGa(h.ga);
    if (V.mode === 'seat' && V.cur?.id === h.seat.id) return;
    flySeat(h.seat);
  }
  let hoverQ = 0;
  function hoverAt(e) {
    if (hoverQ || !V.scene || V.mode === 'intro') return;
    hoverQ = requestAnimationFrame(() => { hoverQ = 0; const h = hit(e);
      setHover(h?.seat || null);
      if (h?.seat || h?.ga) { const r = V.host.getBoundingClientRect(), s = h.seat, st = V.states;
        V.tip.hidden = false; V.tip.style.transform = `translate(${e.clientX - r.left + 14}px,${e.clientY - r.top + 12}px)`;
        V.tip.innerHTML = s ? `<b>${esc(s.name)}</b><br>${st.mine.has(s.id) ? 'Your seat' : st.off.has(s.id) || !s.tt ? 'Not available' : esc(s.ttName) + ' · ' + (s.price ? esc(V.h.money(s.price)) : 'Free')}` : `<b>${esc(h.ga.name)}</b><br>Standing · tap to look`;
        V.renderer.domElement.style.cursor = 'pointer';
      } else { V.tip.hidden = true; V.renderer.domElement.style.cursor = ''; } });
  }
  function setHover(s) { const prev = V.hover; V.hover = s?.id || null; if (prev !== V.hover) { if (prev) paintOne(prev); if (V.hover) paintOne(V.hover); } if (!s) V.tip.hidden = true; }

  // ── loop ────────────────────────────────────────────────────────────────
  function resize() {
    if (!V.renderer) return; const w = V.host.clientWidth, h = V.host.clientHeight; if (!w || !h) return;
    V.renderer.setSize(w, h, false); V.camera.aspect = w / h; V.camera.updateProjectionMatrix(); labelText();
  }
  function loop() {
    V.raf = requestAnimationFrame(loop);
    if (!V.host.isConnected) { cancelAnimationFrame(V.raf); V.raf = 0; if (V.host.classList.contains('s3d-full')) setFull(false); return; }
    if (!V.scene) return;
    const now = performance.now();
    if (V.mode === 'intro' && V.introT) {
      const k = Math.min(1, (now - V.introT.t0) / V.introT.dur), e = ease(k);
      V.camera.position.copy(V.path.getPoint(e));
      const l = V.look0.clone().lerp(V.introT.end.tgt, Math.max(0, (e - .45) / .55));
      V.camera.lookAt(l); V.lookNow = l;
      if (k >= 1) { V.introT = null; V.lastOrbit = null; toOverview(true); }
    } else if (V.anim) {
      const a = V.anim, k = Math.min(1, (now - a.t0) / a.dur), e = ease(k);
      const mid = a.p0.clone().lerp(a.p1, .5); mid.y += a.lift;
      const p = a.p0.clone().multiplyScalar((1 - e) * (1 - e)).add(mid.multiplyScalar(2 * (1 - e) * e)).add(a.p1.clone().multiplyScalar(e * e));
      const l = a.l0.clone().lerp(a.l1, e);
      V.camera.position.copy(p); V.camera.lookAt(l); V.lookNow = l;
      if (k >= 1) { V.anim = null; a.then?.(); }
    } else if (V.mode === 'seat' && V.seatLook) {
      const sl = V.seatLook, b = sl.base, yaw0 = Math.atan2(b.x, b.z), pitch0 = Math.asin(Math.max(-1, Math.min(1, b.y)));
      const yw = yaw0 - sl.yaw, pt = pitch0 + sl.pitch * -1;
      const dir = new T.Vector3(Math.sin(yw) * Math.cos(pt), Math.sin(pt), Math.cos(yw) * Math.cos(pt));
      V.camera.position.copy(sl.eye); V.lookNow = sl.eye.clone().add(dir.multiplyScalar(10)); V.camera.lookAt(V.lookNow);
    } else if (V.mode === 'orbit') V.controls.update();
    if (V.beams) V.beams.forEach((p, i) => { const t = now / 1000 + p.userData.ph; p.rotation.set(Math.sin(t * .7) * .5 + .35, p.userData.base + Math.sin(t * .5) * .6, Math.cos(t * .6) * .25); });
    V.renderer.render(V.scene, V.camera);
    placeLabels();
  }
})();

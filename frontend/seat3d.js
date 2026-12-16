/* SET 3D seat map — a WebGL view of an event's seat map, built from the same layout the 2D map uses (layoutOf in app.js).
   Buyers drop in from above the venue, orbit it, tap a section or seat to see the view from that seat, and pick it from there.
   The viewer is ONE persistent element: render() rebuilds the page, hydrate() moves this element into the new slot, so the
   camera, scene and WebGL context survive every re-render. three.js loads on first use (import map in index.html).
   Seat state (taken / yours) and picking stay in app.js — this file only draws and calls back:
     Seat3D.show(slotEl, model, states, handlers)   states = {off:Set, mine:Set, preview}   handlers = {pick(id), pickGa(code), money(cents), fail()}
   Look: PBR materials lit by a room environment, soft shadows (computers only; baked once, not every frame), bloom on the LED
   screens / ribbon boards / fixtures, haze beams, an animated LED wall, and people in every seat that is already taken. */
(function () {
  'use strict';
  const M = 0.5 / 26;                       // metres per map unit (one seat is 26 units wide)
  const EYE = 1.15, GOLD = 0xf4cd5e;
  let T = null, X = {}, loading = null, V = null;
  const load = () => loading ||= Promise.all([import('three'), import('three/addons/controls/OrbitControls.js'), import('three/addons/environments/RoomEnvironment.js'),
    import('three/addons/utils/BufferGeometryUtils.js'), import('three/addons/postprocessing/EffectComposer.js'), import('three/addons/postprocessing/RenderPass.js'),
    import('three/addons/postprocessing/UnrealBloomPass.js'), import('three/addons/postprocessing/OutputPass.js')])
    .then(([t, oc, re, bgu, ec, rp, ub, op]) => { T = t; X = { OC: oc.OrbitControls, Room: re.RoomEnvironment, merge: bgu.mergeGeometries, EC: ec.EffectComposer, RP: rp.RenderPass, Bloom: ub.UnrealBloomPass, Out: op.OutputPass }; });
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const phone = () => matchMedia('(pointer: coarse)').matches;
  const ease = k => k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
  const easeOut = k => 1 - Math.pow(1 - k, 3);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rnd = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return ((h >>> 0) % 10000) / 10000; };   // stable 0..1 per string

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
    host.innerHTML = `<div class="s3d-gl"></div><div class="s3d-labels"></div><div class="s3d-tip" hidden></div><div class="s3d-fade" style="opacity:0"></div>
      <div class="s3d-top"><button type="button" class="s3d-btn" data-s3d="replay" title="Replay fly-in">▶︎ Fly in</button>
        <button type="button" class="s3d-btn" data-s3d="full" title="Full screen">⤢</button></div>
      <div class="s3d-msg">Loading 3D venue…</div><div class="s3d-bar"></div>`;
    const v = { host, gl: host.querySelector('.s3d-gl'), labelsEl: host.querySelector('.s3d-labels'), tip: host.querySelector('.s3d-tip'),
      fade: host.querySelector('.s3d-fade'), msg: host.querySelector('.s3d-msg'), barEl: host.querySelector('.s3d-bar'), mode: 'orbit', raf: 0, frame: 0 };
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

  // ── renderer + scene ────────────────────────────────────────────────────
  async function build() {
    const model = V.model, key = V.key;
    V.msg.hidden = false; V.msg.textContent = 'Loading 3D venue…';
    try { await load(); if (document.fonts?.ready) await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 800))]); }
    catch (e) { V.msg.textContent = '3D view could not load. Check your connection.'; return V.h.fail?.(); }
    if (key !== V.key) return;                       // another event was opened meanwhile
    if (!V.renderer) {
      try { V.renderer = new T.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' }); }
      catch (e) { V.msg.textContent = '3D view is not available on this device.'; return V.h.fail?.(); }
      V.hi = !phone() && (navigator.hardwareConcurrency || 4) >= 4;
      V.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, V.hi ? 2 : 1.5));
      V.renderer.toneMapping = T.ACESFilmicToneMapping; V.renderer.toneMappingExposure = 1.05;
      V.renderer.shadowMap.enabled = V.hi; V.renderer.shadowMap.type = T.PCFSoftShadowMap; V.renderer.shadowMap.autoUpdate = false;
      V.gl.appendChild(V.renderer.domElement);
      V.camera = new T.PerspectiveCamera(55, 1, .1, 3000);
      V.controls = new X.OC(V.camera, V.renderer.domElement);
      Object.assign(V.controls, { enableDamping: true, dampingFactor: .08, maxPolarAngle: 1.42, screenSpacePanning: false, rotateSpeed: .6 });
      V.ray = new T.Raycaster(); V.v2 = new T.Vector2(); V.tmp = new T.Object3D(); V.c = new T.Color();
      const pm = new T.PMREMGenerator(V.renderer); V.env = pm.fromScene(new X.Room(), .04).texture; pm.dispose();
      V.composer = new X.EC(V.renderer); V.rpass = new X.RP(new T.Scene(), V.camera); V.composer.addPass(V.rpass);
      V.bloom = new X.Bloom(new T.Vector2(256, 256), .75, .55, .8); V.composer.addPass(V.bloom); V.composer.addPass(new X.Out());
      pointer(); new ResizeObserver(resize).observe(V.host);
    }
    if (V.scene) dispose(V.scene);
    V.crowdSig = null;
    V.scene = scene(model); V.rpass.scene = V.scene;
    V.msg.hidden = true; resize(); paint(); labels(); bar();
    V.renderer.shadowMap.needsUpdate = true;
    V.mode = 'orbit'; V.cur = null;
    if (!reduced() && !V.introSeen?.[key]) { (V.introSeen ||= {})[key] = 1; intro(); } else toOverview(true);
    if (!V.raf) loop();
  }
  function dispose(sc) {
    sc.traverse(o => { o.geometry?.dispose?.(); const m = o.material; (Array.isArray(m) ? m : m ? [m] : []).forEach(x => { x.map?.dispose?.(); x.alphaMap?.dispose?.(); x.dispose?.(); }); });
  }
  const shade = (m, cast = true, recv = true) => { m.castShadow = cast; m.receiveShadow = recv; return m; };
  const std = (color, rough = .7, metal = 0, extra = {}) => new T.MeshStandardMaterial({ color, roughness: rough, metalness: metal, ...extra });
  // one geometry from boxes [w,h,d, x,y,z, grey, rotX]; the grey goes into vertex colours so one instance colour tints it all
  function boxes(parts) {
    return X.merge(parts.map(([w, h, d, x, y, z, g, rx]) => {
      const b = new T.BoxGeometry(w, h, d); if (rx) b.rotateX(rx); b.translate(x, y, z);
      const n = b.attributes.position.count, col = new Float32Array(n * 3).fill(g); b.setAttribute('color', new T.BufferAttribute(col, 3)); return b;
    }));
  }
  function place(mesh, i, x, y, z, yaw, sx = 1, sy = 1, sz = 1) { V.tmp.position.set(x, y, z); V.tmp.rotation.set(0, yaw, 0); V.tmp.scale.set(sx, sy, sz); V.tmp.updateMatrix(); mesh.setMatrixAt(i, V.tmp.matrix); }

  function scene(model) {
    const sc = new T.Scene(), seats = model.seats.filter(s => !s.ga);
    sc.background = new T.Color(0x04060b); sc.environment = V.env; sc.environmentIntensity = .35;
    const xs = seats.map(s => s.x), zs = seats.map(s => s.y), st = model.stage;
    model.ga.forEach(g => g.corners.forEach(([x, y]) => { xs.push(x); zs.push(y); }));
    if (st) { xs.push(+st.x, +st.x + +st.w); zs.push(+st.y, +st.y + +st.h); }
    if (!xs.length) { xs.push(-200, 200); zs.push(-150, 150); }
    const b = { x0: Math.min(...xs) * M, x1: Math.max(...xs) * M, z0: Math.min(...zs) * M, z1: Math.max(...zs) * M };
    b.cx = (b.x0 + b.x1) / 2; b.cz = (b.z0 + b.z1) / 2; b.span = Math.max(12, b.x1 - b.x0, b.z1 - b.z0);
    V.b = b;
    heights(model);
    const top = Math.max(2, ...seats.map(s => s.e));
    sc.fog = new T.FogExp2(0x05070d, 1.1 / (b.span * 3));

    // house light (dimmed, cool) + a key light from the rig that casts the shadows
    sc.add(new T.HemisphereLight(0xaabbdd, 0x0b0b12, .55));
    const key = new T.DirectionalLight(0xfff1dc, 1.15); key.position.set(b.cx + b.span * .15, top + b.span * .9, b.cz + b.span * .25); key.target.position.set(b.cx, 0, b.cz);
    if (V.hi) { key.castShadow = true; key.shadow.mapSize.set(2048, 2048); const s = key.shadow.camera, r = b.span * .62; Object.assign(s, { left: -r, right: r, top: r, bottom: -r, near: 1, far: top + b.span * 2.5 }); key.shadow.bias = -.0004; key.shadow.normalBias = .03; key.shadow.radius = 3; }
    sc.add(key, key.target);

    // room: glossy floor, walls, ceiling with house-light cans
    const rx = (b.x1 - b.x0) / 2 + 6, rz = (b.z1 - b.z0) / 2 + 6, H = top + 13;
    const floor = shade(new T.Mesh(new T.CircleGeometry(1, 96), std(0x15181f, .38, .15)), false, true);
    floor.rotation.x = -Math.PI / 2; floor.scale.set(rx * 1.05, rz * 1.05, 1); floor.position.set(b.cx, 0, b.cz); sc.add(floor);
    const wall = new T.Mesh(new T.CylinderGeometry(1, 1, H, 96, 1, true), std(0x0d1017, .92, 0, { side: T.BackSide })); wall.scale.set(rx, 1, rz); wall.position.set(b.cx, H / 2, b.cz); sc.add(wall);
    const ring = new T.Mesh(new T.CylinderGeometry(1, 1, .5, 96, 1, true), new T.MeshBasicMaterial({ color: 0x3a2a6a, side: T.BackSide, toneMapped: false }));
    ring.scale.set(rx * .995, 1, rz * .995); ring.position.set(b.cx, top + 3.2, b.cz); sc.add(ring);
    const ceil = new T.Mesh(new T.CircleGeometry(1, 96), std(0x07090e, 1)); ceil.rotation.x = Math.PI / 2; ceil.scale.set(rx, rz, 1); ceil.position.set(b.cx, H, b.cz); sc.add(ceil);   // faces down only: the overview camera looks in through the roof
    { const step = Math.max(4, b.span / 16), pts = [];
      for (let x = b.x0 - 2; x <= b.x1 + 2; x += step) for (let z = b.z0 - 2; z <= b.z1 + 2; z += step) if (((x - b.cx) / rx) ** 2 + ((z - b.cz) / rz) ** 2 < .9) pts.push([x, z]);
      const cans = new T.InstancedMesh(new T.CircleGeometry(.35, 12).rotateX(Math.PI / 2), new T.MeshBasicMaterial({ color: 0xffe6b8, toneMapped: false }), pts.length);
      pts.forEach(([x, z], i) => place(cans, i, x, H - .05, z, 0)); sc.add(cans); }

    // stage
    V.look0 = new T.Vector3(b.cx, 1.5, b.cz); V.screens = []; V.beams = []; V.fixtures = [];
    const aud = seats.length ? { x: seats.reduce((a, s) => a + s.x, 0) / seats.length * M, z: seats.reduce((a, s) => a + s.y, 0) / seats.length * M } : { x: b.cx, z: b.cz + 5 };
    if (st) stageRig(sc, model, aud, b);
    else V.stageInfo = { sx: b.cx, sz: b.z0, d: new T.Vector2(0, 1), sd: 0 };

    // seats: one merged chair (pedestal, cushion, tilted back, arms) instanced; concrete risers with lighter step nosings
    const n = seats.length;
    const chair = boxes([[.07, .4, .07, 0, .2, .06, .18], [.45, .08, .42, 0, .44, -.02, 1], [.45, .1, .4, 0, .4, -.02, .55], [.45, .5, .055, 0, .72, .21, .9, -.12],
      [.45, .44, .03, 0, .7, .245, .35, -.12], [.045, .045, .36, .245, .62, .02, .28], [.045, .045, .36, -.245, .62, .02, .28], [.035, .2, .035, .245, .52, .17, .22], [.035, .2, .035, -.245, .52, .17, .22]]);
    const seatMesh = shade(new T.InstancedMesh(chair, new T.MeshStandardMaterial({ vertexColors: true, roughness: .82, metalness: 0 }), Math.max(1, n)));
    const raised = seats.filter(s => s.e > .05);
    const riser = shade(new T.InstancedMesh(new T.BoxGeometry(1, 1, 1).translate(0, -.5, 0), std(0x40444d, .95), Math.max(1, raised.length)), true, true);
    const nose = new T.InstancedMesh(new T.BoxGeometry(1, .035, .06), std(0x9da3ad, .6), Math.max(1, raised.length));
    V.idx = new Map(); V.seatAt = seats;
    seats.forEach((s, i) => { place(seatMesh, i, s.x * M, s.e, s.y * M, s.yaw); V.idx.set(s.id, i); });
    raised.forEach((s, i) => {
      const fx = -Math.sin(s.yaw), fz = -Math.cos(s.yaw), h = s.e - s.floor;
      place(riser, i, s.x * M, s.e, s.y * M, s.yaw, s.gw * M, Math.max(.05, h), s.rg * M);
      place(nose, i, s.x * M + fx * s.rg * M / 2, s.e, s.y * M + fz * s.rg * M / 2, s.yaw, s.gw * M, 1, 1);
    });
    seatMesh.count = n; riser.count = raised.length; nose.count = raised.length; sc.add(riser, nose, seatMesh);
    V.seatMesh = seatMesh;

    // gold pins over your seats (rebuilt in paint)
    V.pins = new T.InstancedMesh(new T.ConeGeometry(.16, .42, 16).rotateX(Math.PI), new T.MeshBasicMaterial({ color: GOLD, toneMapped: false }), 10); V.pins.count = 0; sc.add(V.pins);
    // the crowd: people in seats already taken + in the standing areas (rebuilt in paint when that changes)
    V.crowd = new T.Group(); sc.add(V.crowd);

    // standing areas: a barricaded pit with a rubber floor
    V.gaMeshes = model.ga.map(g => {
      const [a, b2, , d4] = g.corners, w = Math.hypot(b2[0] - a[0], b2[1] - a[1]) * M, dd = Math.hypot(d4[0] - a[0], d4[1] - a[1]) * M, ang = Math.atan2(b2[1] - a[1], b2[0] - a[0]);
      const cx = g.corners.reduce((s, p) => s + p[0], 0) / 4 * M, cz = g.corners.reduce((s, p) => s + p[1], 0) / 4 * M;
      const m = shade(new T.Mesh(new T.BoxGeometry(w, .06, dd), std(new T.Color(g.color).lerp(new T.Color(0x111111), .55), .6)), false, true);
      m.position.set(cx, g.e + .03, cz); m.rotation.y = -ang; m.userData.ga = g; sc.add(m);
      const rail = new T.Group(); rail.position.set(cx, g.e, cz); rail.rotation.y = -ang;
      const railMat = std(0x8c9099, .35, .8);
      [[w, 0, dd / 2], [w, 0, -dd / 2], [dd, Math.PI / 2, w / 2], [dd, Math.PI / 2, -w / 2]].forEach(([len, r, off]) => {
        const bar = shade(new T.Mesh(new T.BoxGeometry(len, 1.1, .06), railMat), true, false); bar.position.set(r ? off : 0, .55, r ? 0 : off); bar.rotation.y = r; rail.add(bar); });
      sc.add(rail);
      g.pos = new T.Vector3(cx, g.e, cz); g.ang = ang; g.w = w; g.d = dd; return m;
    });

    // ribbon boards + glass/steel rail along the front of every raised section ("EVENT · LOWER LEVEL · FROM $65")
    const texCache = {}, railMat = std(0xaeb4bd, .25, .9), glass = new T.MeshPhysicalMaterial({ color: 0x9fb6cc, roughness: .05, metalness: 0, transmission: 0, transparent: true, opacity: .18 });
    model.secs.forEach(sec => {
      const row0 = seats.filter(s => s.sec === sec.i && s.r === 0); if (!row0.length || !(row0[0].e > .5)) return;
      let L = row0[0], R = row0[0];
      const y0 = row0[0].yaw, fx = -Math.sin(y0), fz = -Math.cos(y0), sx2 = Math.cos(y0), sz2 = -Math.sin(y0);
      row0.forEach(s => { const p = s.x * sx2 + s.y * sz2; if (p < L.x * sx2 + L.y * sz2) L = s; if (p > R.x * sx2 + R.y * sz2) R = s; });
      const off = row0[0].rg * M * .62, len = Math.hypot(R.x - L.x, R.y - L.y) * M + row0[0].gw * M, k = sec.li;
      const cx = (L.x + R.x) / 2 * M + fx * off, cz = (L.y + R.y) / 2 * M + fz * off, e = row0[0].e;
      const tex = texCache[k] ||= ribbonTex(`${model.title} · ${model.levels[k]?.name || ''}${model.fromByLevel[k] ? ' · FROM ' + V.h.money(model.fromByLevel[k]) : ''}`);
      const t2 = tex.clone(); t2.needsUpdate = true; t2.repeat.set(Math.max(1, len / 9), 1);
      const board = new T.Mesh(new T.PlaneGeometry(len, .62), new T.MeshBasicMaterial({ map: t2, toneMapped: false }));
      board.position.set(cx, e - .36, cz); board.rotation.y = y0 + Math.PI; sc.add(board);
      const bar = new T.Mesh(new T.CylinderGeometry(.025, .025, len, 6).rotateZ(Math.PI / 2), railMat); bar.position.set(cx, e + .95, cz); bar.rotation.y = y0 + Math.PI; sc.add(bar);
      const pane = new T.Mesh(new T.PlaneGeometry(len, .9), glass); pane.position.set(cx, e + .48, cz); pane.rotation.y = y0 + Math.PI; sc.add(pane);
    });
    return sc;
  }

  // The stage rig: deck, LED lip, drum riser, wedges, line arrays, towers + two trusses with moving heads, LED wall + IMAG screens, haze beams.
  function stageRig(sc, model, aud, b) {
    const st = model.stage, sw = +st.w * M, sd = +st.h * M, sx = (+st.x + +st.w / 2) * M, sz = (+st.y + +st.h / 2) * M;
    // the stage is an upright rectangle on the map; the audience is on the side its seats are (snapped to an axis)
    const dx = aud.x - sx, dz = aud.z - sz, d = Math.abs(dx) > Math.abs(dz) ? new T.Vector2(Math.sign(dx), 0) : new T.Vector2(0, Math.sign(dz) || 1);
    const front = d.y ? sw : sd, deep = d.y ? sd : sw, yaw = Math.atan2(d.x, d.y), side = new T.Vector2(d.y, -d.x);
    const at = (fwd, lat, y) => new T.Vector3(sx + d.x * fwd + side.x * lat, y, sz + d.y * fwd + side.y * lat);   // stage-local → world
    const add = (geo, mat, fwd, lat, y, cast = true) => { const m = shade(new T.Mesh(geo, mat), cast, true); m.position.copy(at(fwd, lat, y)); m.rotation.y = yaw; sc.add(m); return m; };
    const SH = 1.5;                                             // deck height
    add(new T.BoxGeometry(front, SH, deep), std(0x0c0d11, .9), 0, 0, SH / 2);                                          // skirt
    add(new T.BoxGeometry(front + .1, .06, deep + .1), std(0x1a1c22, .22, .2), 0, 0, SH + .03);                          // glossy deck
    add(new T.BoxGeometry(front, .08, .05), new T.MeshBasicMaterial({ color: GOLD, toneMapped: false }), deep / 2 + .03, 0, SH - .06, false);   // LED lip
    add(new T.BoxGeometry(Math.min(4, front * .3), .6, Math.min(3, deep * .35)), std(0x202329, .5, .2), -deep * .22, 0, SH + .3);   // drum riser
    for (let i = -1; i <= 1; i++) { const w = add(new T.BoxGeometry(.7, .35, .5), std(0x111215, .6), deep / 2 - .45, i * front * .25, SH + .2); w.rotation.x = .35; }   // wedges
    const scrW = Math.min(front * 1.02, 28), scrH = scrW * .42, back = deep / 2 + .4, trussY = SH + 1 + scrH + 2.4;
    // LED wall + IMAG side screens (canvas textures, redrawn a few times a second)
    const mk = (w, h, kind) => { const c = document.createElement('canvas'); c.width = kind ? 384 : 1024; c.height = Math.round(c.width * h / w); const t = new T.CanvasTexture(c); t.colorSpace = T.SRGBColorSpace;
      const s = { c, t, kind }; V.screens.push(s); drawScreen(s, 0, model); return new T.MeshBasicMaterial({ map: t, toneMapped: false }); };
    add(new T.PlaneGeometry(scrW, scrH), mk(scrW, scrH, 0), -back, 0, SH + 1 + scrH / 2, false);
    add(new T.BoxGeometry(scrW + .3, scrH + .3, .2), std(0x050506, .8), -back - .12, 0, SH + 1 + scrH / 2, false);
    [-1, 1].forEach(k => { const w2 = scrW * .3, h2 = w2 * 1.3, m = add(new T.PlaneGeometry(w2, h2), mk(w2, h2, 1), -back + .6, k * (scrW / 2 + w2 * .75), SH + 1.6 + h2 / 2, false); m.rotation.y = yaw - k * .3; });
    // towers + trusses (front and back)
    const steel = std(0x3b3f47, .35, .85);
    [-1, 1].forEach(k => add(new T.BoxGeometry(.45, trussY, .45), steel, deep / 2 - .3, k * (front / 2 + .4), trussY / 2));
    [deep / 2 - .3, -deep * .1].forEach(f => add(new T.BoxGeometry(front + 1.3, .45, .45), steel, f, 0, trussY));
    // line arrays hanging off the front corners, each box angled a little more
    [-1, 1].forEach(k => { for (let i = 0; i < 9; i++) { const m = add(new T.BoxGeometry(1.1, .36, .7), std(0x0b0b0d, .85), deep / 2 + .9 + i * .02, k * (front / 2 + 1.6), trussY - 1 - i * .38); m.rotation.x = -i * .045; } });
    // moving heads on the front truss + their haze beams (cones fading out along their length)
    const beamTex = (() => { const c = document.createElement('canvas'); c.width = 4; c.height = 128; const x = c.getContext('2d'), g = x.createLinearGradient(0, 0, 0, 128);
      g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(.6, 'rgba(255,255,255,.25)'); g.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = g; x.fillRect(0, 0, 4, 128); return new T.CanvasTexture(c); })();
    const nBeams = Math.max(6, Math.min(12, Math.round(front / 2.5)));
    for (let i = 0; i < nBeams; i++) {
      const lat = (i / (nBeams - 1) - .5) * front, col = [0xff3fd2, 0xfff0d0, 0x7a5cff, 0xfff0d0][i % 4];
      const pivot = new T.Object3D(); pivot.position.copy(at(deep / 2 - .3, lat, trussY - .35)); sc.add(pivot);
      const head = new T.Mesh(new T.CylinderGeometry(.18, .22, .4, 12), std(0x16171b, .4, .6)); pivot.add(head);
      const lens = new T.Mesh(new T.CircleGeometry(.15, 16).rotateX(Math.PI / 2), new T.MeshBasicMaterial({ color: col, toneMapped: false })); lens.position.y = -.21; pivot.add(lens);
      const len = trussY + 6, cone = new T.Mesh(new T.ConeGeometry(len * .11, len, 32, 1, true), new T.MeshBasicMaterial({ color: col, transparent: true, opacity: .12, alphaMap: beamTex, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide, fog: false }));
      cone.geometry.translate(0, -len / 2, 0); pivot.add(cone);
      pivot.userData = { ph: i * .83, base: yaw }; V.beams.push(pivot);
    }
    // stage wash: three spots on the deck, a warm one on the front of the floor
    [[0xff4fd8, -front * .3], [0xfff2dc, 0], [0x7a5cff, front * .3]].forEach(([c, lat]) => {
      const sp = new T.SpotLight(c, 260, trussY * 3, .5, .6, 1.7); sp.position.copy(at(deep / 2 + 2, lat, trussY)); sp.target.position.copy(at(0, lat * .5, SH)); sc.add(sp, sp.target); });
    const fl = new T.SpotLight(0xffd9a0, 180, b.span, .7, .8, 1.6); fl.position.copy(at(deep / 2, 0, trussY)); fl.target.position.copy(at(deep / 2 + b.span * .25, 0, 0)); sc.add(fl, fl.target);
    // glow halo behind the rig (reads as haze lit from behind)
    const halo = new T.Sprite(new T.SpriteMaterial({ map: (() => { const c = document.createElement('canvas'); c.width = c.height = 128; const x = c.getContext('2d'), g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, 'rgba(255,90,200,.55)'); g.addColorStop(.5, 'rgba(120,70,255,.18)'); g.addColorStop(1, 'rgba(0,0,0,0)'); x.fillStyle = g; x.fillRect(0, 0, 128, 128); const t = new T.CanvasTexture(c); t.colorSpace = T.SRGBColorSpace; return t; })(),
      blending: T.AdditiveBlending, depthWrite: false, transparent: true }));
    halo.position.copy(at(-back - 1, 0, SH + scrH * .6)); halo.scale.set(scrW * 2.2, scrH * 2.2, 1); sc.add(halo);
    V.look0.copy(at(-back, 0, SH + 1 + scrH * .4));
    V.stageInfo = { sx, sz, d, sd: deep };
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

  // LED content: slow colour wash, scrolling light bars, the title; IMAG screens show a "camera" glow on a silhouette
  function drawScreen(s, t, model) {
    const { c } = s, x = c.getContext('2d'), W = c.width, H = c.height, a = t * .25;
    const g = x.createLinearGradient(W * (.5 + .5 * Math.cos(a)), 0, W * (.5 - .5 * Math.cos(a)), H);
    g.addColorStop(0, '#1a0638'); g.addColorStop(.4, `hsl(${320 + 20 * Math.sin(a * 1.3)},75%,48%)`); g.addColorStop(.8, `hsl(${28 + 10 * Math.sin(a)},90%,58%)`); g.addColorStop(1, '#f4cd5e');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 6; i++) { const y = ((t * 40 + i * H / 6) % (H + 40)) - 20; x.fillStyle = 'rgba(255,255,255,.05)'; x.fillRect(0, y, W, 6 + i % 3 * 4); }
    const r = x.createRadialGradient(W / 2, H * .55, 4, W / 2, H * .55, W * .55); r.addColorStop(0, 'rgba(255,255,255,.28)'); r.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = r; x.fillRect(0, 0, W, H);
    x.globalCompositeOperation = 'source-over';
    const title = String(model.title || '').toUpperCase();
    x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.shadowColor = 'rgba(0,0,0,.35)'; x.shadowBlur = 16;
    if (s.kind) {   // portrait IMAG: performer silhouette + title
      x.fillStyle = 'rgba(10,4,20,.85)'; x.beginPath(); x.ellipse(W / 2, H * .38, W * .13, W * .16, 0, 0, Math.PI * 2); x.fill();
      x.beginPath(); x.ellipse(W / 2, H * .9, W * .38, H * .32, 0, Math.PI, 0); x.fill();
      x.fillStyle = '#fff'; let fs = 46; x.font = `${fs}px Anton, Impact, sans-serif`; while (x.measureText(title).width > W * .9 && fs > 16) { fs -= 2; x.font = `${fs}px Anton, Impact, sans-serif`; }
      x.fillText(title, W / 2, H * .1);
    } else {
      let fs = 124; x.font = `${fs}px Anton, Impact, sans-serif`; while (x.measureText(title).width > W * .86 && fs > 24) { fs -= 4; x.font = `${fs}px Anton, Impact, sans-serif`; }
      x.fillText(title, W / 2, H * .46); x.font = '600 28px Inter, system-ui, sans-serif'; x.globalAlpha = .9; x.fillText(String(model.venue || '').toUpperCase(), W / 2, H * .72); x.globalAlpha = 1;
    }
    x.shadowBlur = 0;
    // LED pixel grid
    x.fillStyle = 'rgba(0,0,0,.18)'; for (let y = 0; y < H; y += 4) x.fillRect(0, y, W, 1);
    s.t.needsUpdate = true;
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

  // ── colours, pins, crowd from state ─────────────────────────────────────
  function seatColor(s) {
    const st = V.states;
    if (V.hover === s.id) return V.c.set(0xffffff);
    if (st.mine.has(s.id)) return V.c.set(GOLD);
    if (st.off.has(s.id) || !s.tt) return V.c.set(0x2a2e36);
    V.c.set(s.color); const hsl = {}; V.c.getHSL(hsl); return V.c.setHSL(hsl.h, Math.min(hsl.s, .5), Math.min(.52, Math.max(hsl.l, .36)));   // upholstery, not paint
  }
  function paint() {
    if (!V.seatMesh) return;
    V.seatAt.forEach((s, i) => V.seatMesh.setColorAt(i, seatColor(s)));
    if (V.seatMesh.instanceColor) V.seatMesh.instanceColor.needsUpdate = true;
    const mine = V.seatAt.filter(s => V.states.mine.has(s.id)).slice(0, 10);
    mine.forEach((s, i) => place(V.pins, i, s.x * M, s.e + 1.9, s.y * M, 0)); V.pins.count = mine.length; V.pins.instanceMatrix.needsUpdate = true;
    crowd(); labelText();
  }
  function paintOne(id) { const i = V.idx.get(id); if (i == null) return; V.seatMesh.setColorAt(i, seatColor(V.seatAt[i])); V.seatMesh.instanceColor.needsUpdate = true; }
  const SHIRTS = [0x1b1f2a, 0x2c2c2c, 0x5a1a2a, 0x1f3a5f, 0xd9d9d9, 0x3a3f2a, 0x101010, 0x6b4a8a, 0x8a2f2f, 0x24456b], SKIN = [0xf1c27d, 0xe0ac69, 0xc68642, 0x8d5524, 0xffdbac, 0x5c3a21];
  function crowd() {
    const st = V.states, seated = V.seatAt.filter(s => st.off.has(s.id) && !st.mine.has(s.id));
    const standing = []; V.model.ga.forEach(g => { const sold = g.spots.filter(id => st.off.has(id) && !st.mine.has(id)); sold.slice(0, 600).forEach(id => standing.push([g, id])); });
    const sig = seated.length + ':' + standing.length + ':' + (seated[0]?.id || '') + (seated[seated.length - 1]?.id || '');
    if (sig === V.crowdSig) return; V.crowdSig = sig;
    V.crowd.children.forEach(o => { o.geometry.dispose(); o.material.dispose(); }); V.crowd.clear();
    const n = seated.length + standing.length; if (!n) { if (V.renderer) V.renderer.shadowMap.needsUpdate = true; return; }
    const body = shade(new T.InstancedMesh(new T.CapsuleGeometry(.17, .34, 3, 10), std(0xffffff, .9), n), true, false);
    const head = shade(new T.InstancedMesh(new T.SphereGeometry(.11, 12, 10), std(0xffffff, .65), n), true, false);
    const si = V.stageInfo, tgt = V.look0;
    let i = 0;
    for (const s of seated) {
      const r = rnd(s.id), lean = (r - .5) * .25;
      place(body, i, s.x * M - Math.sin(s.yaw) * .02, s.e + .8, s.y * M + Math.cos(s.yaw) * .04, s.yaw + lean, 1, .95 + r * .15, 1);
      place(head, i, s.x * M - Math.sin(s.yaw) * .04, s.e + 1.24 + r * .06, s.y * M - Math.cos(s.yaw) * .04, 0);
      body.setColorAt(i, V.c.set(SHIRTS[Math.floor(r * SHIRTS.length)])); head.setColorAt(i, V.c.set(SKIN[Math.floor(rnd(s.id + 'k') * SKIN.length)])); i++;
    }
    for (const [g, id] of standing) {
      const u = rnd(id + 'u') - .5, v = rnd(id + 'v') - .5, c = Math.cos(-g.ang), sn = Math.sin(-g.ang);
      const lx = u * (g.w - .6), lz = v * (g.d - .6), x = g.pos.x + lx * c + lz * sn, z = g.pos.z - lx * sn + lz * c, r = rnd(id);
      const yaw = Math.atan2(x - tgt.x, z - tgt.z) + (r - .5) * .6, hgt = .92 + r * .14;
      place(body, i, x, g.e + 1.15 * hgt, z, yaw, 1, 1.25 * hgt, 1); place(head, i, x, g.e + 1.65 * hgt + .02, z, 0);
      body.setColorAt(i, V.c.set(SHIRTS[Math.floor(r * SHIRTS.length)])); head.setColorAt(i, V.c.set(SKIN[Math.floor(rnd(id + 'k') * SKIN.length)])); i++;
    }
    V.crowd.add(body, head);
    if (V.renderer) V.renderer.shadowMap.needsUpdate = true;
  }

  // ── section labels (projected HTML chips) ───────────────────────────────
  function labels() {
    V.labelsEl.innerHTML = '';
    V.labels = V.model.secs.map(sec => {
      const ss = V.seatAt.filter(s => s.sec === sec.i), ga = V.model.ga.find(g => g.sec === sec.i);
      if (!ss.length && !ga) return null;
      const pos = ga ? ga.pos.clone().setY(ga.e + 2.4) : new T.Vector3(ss.reduce((a, s) => a + s.x, 0) / ss.length * M, Math.max(...ss.map(s => s.e)) + 1.6, ss.reduce((a, s) => a + s.y, 0) / ss.length * M);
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
      if (V.cur.ga) {
        const g = V.cur.ga, free = g.spots.filter(id => !st.off.has(id)).length, mine = g.spots.filter(id => st.mine.has(id)).length;
        V.barEl.innerHTML = `<div class="s3d-info"><b>${esc(g.name)}</b><small>Standing · ${g.price ? esc(h.money(g.price)) : 'Free'}${mine ? ' · ' + mine + ' yours' : ''}</small></div>
          <div class="s3d-acts"><button type="button" class="btn btn-ghost btn-sm s3d-back" data-s3d="back">← Map</button>
          ${st.preview ? '' : free ? `<button type="button" class="btn btn-accent btn-sm" data-s3d="ga" data-v="${esc(g.code)}">Add a spot</button>` : '<span class="chip bad">Sold out</span>'}${done}</div>`;
        return;
      }
      const s = V.seatAt[V.idx.get(V.cur.id)]; if (!s) return;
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
    const pos = new T.Vector3(si.sx + d.x * far * 1.1 + side.x * b.span * .16, Math.max(...V.seatAt.map(s => s.e), 2) + b.span * .42, si.sz + d.y * far * 1.1 + side.y * b.span * .16);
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
    const fin = () => { V.controls.target.copy(o.tgt); V.controls.enabled = true; V.lookNow = null; V.controls.minDistance = 3; V.controls.maxDistance = V.b.span * 2.2; V.controls.update(); };
    if (instant) { V.camera.position.copy(o.pos); V.camera.lookAt(o.tgt); fin(); return; }
    fly(o.pos, o.tgt, 1300, 4, fin);
  }
  function rememberOrbit() { if (V.mode === 'orbit' && !V.anim) V.lastOrbit = { pos: V.camera.position.clone(), tgt: V.controls.target.clone() }; }
  function seatPose(x, z, e, yaw) {
    const eye = new T.Vector3(x, e + EYE, z), fwd = new T.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw)), look = V.look0.clone();
    // look at the stage, but never behind the seat's own facing
    if (look.clone().sub(eye).setY(0).normalize().dot(fwd) < .2) look.copy(eye).add(fwd.multiplyScalar(20)).setY(e + 1);
    return { eye, look };
  }
  function flySeat(s) {
    rememberOrbit();
    const { eye, look } = seatPose(s.x * M, s.y * M, s.e, s.yaw), near = V.mode === 'seat';
    V.mode = 'seat'; V.cur = { id: s.id }; V.seatLook = { eye, base: look.clone().sub(eye).normalize(), yaw: 0, pitch: 0 }; bar();
    fly(eye, look, near ? 1100 : 1700, near ? 1.5 : 6, () => { V.lookNow = look.clone(); });
  }
  function flyGa(g) {
    rememberOrbit();
    const eye = g.pos.clone().setY(g.e + 1.7), look = V.look0.clone();
    if (!V.model.stage) look.copy(eye).add(new T.Vector3(0, 0, -10));
    V.mode = 'seat'; V.cur = { ga: g }; V.seatLook = { eye, base: look.clone().sub(eye).normalize(), yaw: 0, pitch: 0 }; bar();
    fly(eye, look, 1600, 6, () => { V.lookNow = look.clone(); });
  }
  function flySection(i) {
    const g = V.model.ga.find(x => x.sec === i); if (g) return flyGa(g);
    const ss = V.seatAt.filter(s => s.sec === i); if (!ss.length) return;
    const free = ss.filter(s => s.tt && !V.states.off.has(s.id)), pool = free.length ? free : ss;
    // a good open seat: a few rows back, middle of the section
    const mx = pool.reduce((a, s) => a + s.x, 0) / pool.length, my = pool.reduce((a, s) => a + s.y, 0) / pool.length, r0 = Math.min(...pool.map(s => s.r));
    flySeat(pool.slice().sort((a, b) => Math.abs(a.r - r0 - 3) - Math.abs(b.r - r0 - 3) || Math.hypot(a.x - mx, a.y - my) - Math.hypot(b.x - mx, b.y - my))[0]);
  }
  // Fly-in: straight down from high above the roof (the venue as a map, stage at the top), then descend and tilt into the overview.
  function intro() {
    if (!V.scene) return;
    const b = V.b, d = V.stageInfo.d, o = overviewPose();
    const c = new T.Vector3(b.cx, 0, b.cz), high = Math.max(...V.seatAt.map(s => s.e), 2) + b.span * 1.5;
    const p0 = new T.Vector3(b.cx + d.x * .5, high, b.cz + d.y * .5);   // a hair toward the audience so "up" on screen points at the stage
    V.introT = { t0: performance.now(), dur: 6200, p0, c, end: o };
    V.mode = 'intro'; V.cur = null; V.anim = null; V.controls.enabled = false; V.lastOrbit = null; bar();
    V.camera.position.copy(p0); V.camera.lookAt(c);
    V.fade.style.opacity = 1;
  }

  // ── input ───────────────────────────────────────────────────────────────
  function pointer() {
    const el = V.renderer.domElement; let down = null;
    el.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY, t: performance.now(), yaw: V.seatLook?.yaw || 0, pitch: V.seatLook?.pitch || 0 };
      if (V.mode === 'intro') { V.introT = null; V.fade.style.opacity = 0; toOverview(); } });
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
    const h = V.ray.intersectObjects([V.seatMesh, ...V.gaMeshes], false)[0]; if (!h) return null;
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
    V.renderer.setSize(w, h, false); V.composer.setPixelRatio(V.renderer.getPixelRatio()); V.composer.setSize(w, h);
    V.camera.aspect = w / h; V.camera.updateProjectionMatrix(); labelText();
  }
  function loop() {
    V.raf = requestAnimationFrame(loop);
    if (!V.host.isConnected) { cancelAnimationFrame(V.raf); V.raf = 0; if (V.host.classList.contains('s3d-full')) setFull(false); return; }
    if (!V.scene) return;
    const now = performance.now(), ts = now / 1000;
    if (V.mode === 'intro' && V.introT) {
      const it = V.introT, k = Math.min(1, (now - it.t0) / it.dur), e = ease(k), dn = easeOut(k);
      // position: from overhead to the overview spot — sideways early, height bleeding off along a slow curve
      const p = it.p0.clone().lerp(it.end.pos, e); p.y = it.p0.y + (it.end.pos.y - it.p0.y) * dn;
      const l = it.c.clone().lerp(it.end.tgt, e);
      V.camera.position.copy(p); V.camera.lookAt(l); V.lookNow = l;
      V.fade.style.opacity = Math.max(0, 1 - k / .1);   // fade in from black over the first 0.6 s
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
      const yw = yaw0 - sl.yaw, pt = pitch0 - sl.pitch;
      const dir = new T.Vector3(Math.sin(yw) * Math.cos(pt), Math.sin(pt), Math.cos(yw) * Math.cos(pt));
      V.camera.position.copy(sl.eye); V.lookNow = sl.eye.clone().add(dir.multiplyScalar(10)); V.camera.lookAt(V.lookNow);
    } else if (V.mode === 'orbit') V.controls.update();
    V.beams?.forEach(p => { const t = ts + p.userData.ph; p.rotation.set(Math.sin(t * .6) * .45 + .4, p.userData.base + Math.sin(t * .45) * .7, Math.cos(t * .5) * .2); });
    if (V.pins) V.pins.position.y = Math.sin(ts * 2.2) * .12;
    if (++V.frame % 5 === 0) V.screens?.forEach(s => drawScreen(s, ts, V.model));
    V.composer.render();
    placeLabels();
  }
})();

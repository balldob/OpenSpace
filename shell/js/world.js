// The environment: gradient sky dome, infinite fading grid plane, a ringed
// planet on the horizon, stars, drifting translucent "open planes" and dust.
import * as THREE from '../vendor/three.module.min.js';
import { settings, themes } from './settings.js';

export const FLOOR_Y = -700;

export class World {
  constructor(scene) {
    this.scene = scene;
    this.uniforms = {
      uTop: { value: new THREE.Color() },
      uHorizon: { value: new THREE.Color() },
      uBottom: { value: new THREE.Color() },
      uGrid: { value: new THREE.Color() },
      uGlow: { value: new THREE.Color() },
      uSun1: { value: new THREE.Color() },
      uSun2: { value: new THREE.Color() },
      uCam: { value: new THREE.Vector3() },
      uTime: { value: 0 },
    };
    this.buildSky();
    this.buildGrid();
    this.buildSun();
    this.buildMountains();
    this.buildPlanet();
    this.buildStars();
    this.buildPlanes();
    this.buildDust();
    this.markers = new THREE.Group();
    scene.add(this.markers);
    this.applyTheme();
    settings.on((k) => {
      if (k === 'theme') this.applyTheme();
      if (k === 'grid') this.grid.visible = settings.get('grid');
      if (k === 'stars') this.stars.visible = settings.get('stars');
    });
    this.grid.visible = settings.get('grid');
    this.stars.visible = settings.get('stars');
  }

  applyTheme() {
    const t = themes[settings.get('theme')] || themes.synthwave;
    const u = this.uniforms;
    u.uTop.value.set(t.top);
    u.uHorizon.value.set(t.horizon);
    u.uBottom.value.set(t.bottom);
    u.uGrid.value.set(t.grid);
    u.uGlow.value.set(t.glow);
    u.uSun1.value.set(t.sun1);
    u.uSun2.value.set(t.sun2);
    this.mountainLines?.material.color.set(t.grid);
    this.planeMat?.color.set(t.grid);
    this.planeLineMat?.color.set(t.glow);
    this.dust?.material.color.set(t.glow);
    this.markers?.children.forEach((m) => m.userData.recolor?.(t));
    document.documentElement.style.setProperty('--accent', t.grid);
    document.documentElement.style.setProperty('--accent-2', t.glow);
  }

  buildSky() {
    const geo = new THREE.SphereGeometry(90000, 48, 24);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, uniforms: this.uniforms,
      vertexShader: `varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
      fragmentShader: `
        uniform vec3 uTop, uHorizon, uBottom, uGlow; uniform float uTime;
        varying vec3 vDir;
        float hash(vec3 p){ return fract(sin(dot(p, vec3(12.9898,78.233,45.164))) * 43758.5453); }
        void main(){
          vec3 d = normalize(vDir);
          float h = d.y;
          vec3 col = h > 0.0
            ? mix(uHorizon, uTop, pow(smoothstep(0.0, 0.55, h), 0.55))
            : mix(uHorizon * 0.35, uBottom, smoothstep(0.0, 0.12, -h));
          col += uHorizon * exp(-abs(h) * 60.0) * 0.55;            // horizon line
          float band = exp(-pow((d.y - 0.18 - 0.12*sin(d.x*2.0+d.z)) * 7.0, 2.0)); // nebula band
          col += uGlow * band * 0.08 * (0.6 + 0.4*sin(atan(d.z, d.x)*3.0 + 1.3));
          col += (hash(floor(d*400.0)) - 0.5) * 0.012;              // dither
          gl_FragColor = vec4(col, 1.0);
        }`,
    });
    this.sky = new THREE.Mesh(geo, mat);
    this.sky.renderOrder = -10;
    this.scene.add(this.sky);
  }

  buildGrid() {
    const geo = new THREE.PlaneGeometry(400000, 400000, 1, 1);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: this.uniforms,
      vertexShader: `varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position,1.); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `
        uniform vec3 uGrid, uHorizon, uCam; uniform float uTime;
        varying vec3 vW;
        float line(vec2 p, float s){
          vec2 c = p / s; vec2 g = abs(fract(c - 0.5) - 0.5) / fwidth(c);
          return 1.0 - min(min(g.x, g.y), 1.0);
        }
        void main(){
          float d = length(vW.xz - uCam.xz);
          float fade = 1.0 - smoothstep(2000.0, 38000.0, d);
          float minor = line(vW.xz, 250.0) * 0.28 * (1.0 - smoothstep(1500.0, 9000.0, d));
          float major = line(vW.xz, 2500.0);
          float pulse = smoothstep(120.0, 0.0, abs(mod(length(vW.xz) - uTime * 900.0, 12000.0) - 6000.0)) * 0.5;
          float a = max(minor, major * 0.9) * fade + pulse * major * fade;
          vec3 col = mix(uGrid, uHorizon, smoothstep(0.0, 30000.0, d) * 0.6);
          gl_FragColor = vec4(col * (0.75 + major * 0.6), a * 0.85);
        }`,
    });
    this.grid = new THREE.Mesh(geo, mat);
    this.grid.position.y = FLOOR_Y;
    this.grid.renderOrder = -5;
    this.scene.add(this.grid);
  }

  // Classic striped retro sun sitting on the horizon.
  buildSun() {
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: this.uniforms,
      vertexShader: `varying vec2 vUv; varying float vY; void main(){ vUv = uv; vY = (modelMatrix*vec4(position,1.)).y; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
      fragmentShader: `uniform vec3 uSun1, uSun2; uniform float uTime; varying vec2 vUv; varying float vY;
        void main(){
          if (vY < ${FLOOR_Y.toFixed(1)}) discard;
          vec2 p = (vUv*2.0-1.0)*1.7; float r = length(p);
          float disc = smoothstep(1.0, 0.985, r);
          float glow = exp(-max(r-0.95,0.0)*5.0) * 0.35 * (1.0 - disc);
          vec3 col = mix(uSun2, uSun1, smoothstep(-0.7, 0.8, p.y));
          // horizontal cut-out stripes on the lower half, scrolling down
          float y = p.y + 0.05;
          float gap = 0.02 + max(-y, 0.0) * 0.12;
          float cut = y < 0.0 ? step(gap * 7.0, fract(y * 7.0 - uTime*0.15)) : 1.0;
          gl_FragColor = vec4(col, disc * cut) + vec4(uSun2 * glow, glow);
        }`,
    });
    this.sun = new THREE.Mesh(new THREE.PlaneGeometry(52000, 52000), mat);
    this.sunOffset = new THREE.Vector3(0, 6500, -85000);
    this.sun.renderOrder = -8;
    this.scene.add(this.sun);
  }

  // A ring of low-poly wireframe mountains around the horizon.
  buildMountains() {
    const seg = 220, R = 70000, pos = [], idx = [];
    const rnd = mulberry(42);
    const hs = Array.from({ length: seg }, (_, i) => {
      const a = (i / seg) * Math.PI * 2;
      // keep a valley open straight ahead (where the sun sets)
      const valley = 1 - Math.exp(-Math.pow((a - Math.PI * 1.5) * 2.2, 2));
      return (1500 + rnd() * 5200 + Math.sin(a * 7) * 1400) * (0.15 + 0.85 * valley);
    });
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
      const rr = R + (rnd() - 0.5) * 6000;
      pos.push(c * (R + 8000), FLOOR_Y, s * (R + 8000));            // back base
      pos.push(c * rr, FLOOR_Y + hs[i], s * rr);                    // ridge
      pos.push(c * (R - 9000), FLOOR_Y, s * (R - 9000));            // front base
    }
    for (let i = 0; i < seg; i++) {
      const j = (i + 1) % seg, a = i * 3, b = j * 3;
      idx.push(a + 2, b + 2, a + 1, b + 2, b + 1, a + 1, a, a + 1, b, b, a + 1, b + 1);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide }));
    this.mountainLines = new THREE.LineSegments(new THREE.WireframeGeometry(geo),
      new THREE.LineBasicMaterial({ transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false }));
    this.mountains = new THREE.Group();
    this.mountains.add(fill, this.mountainLines);
    this.scene.add(this.mountains);
  }

  buildPlanet() {
    const g = new THREE.Group();
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: `varying vec3 vN; varying vec3 vV; varying vec3 vWN;
        void main(){ vN = normalize(normalMatrix*normal); vWN = normalize(mat3(modelMatrix)*normal);
          vec4 mv = modelViewMatrix*vec4(position,1.); vV = normalize(-mv.xyz); gl_Position = projectionMatrix*mv; }`,
      fragmentShader: `uniform vec3 uHorizon, uGlow, uTop; varying vec3 vN; varying vec3 vV; varying vec3 vWN;
        void main(){
          float lit = max(dot(vWN, normalize(vec3(0.7, 0.35, 0.6))), 0.0);
          float fres = pow(1.0 - max(dot(vN, vV), 0.0), 3.0);
          float bands = 0.5 + 0.5*sin(vWN.y*22.0 + sin(vWN.x*6.0)*1.5);
          vec3 base = mix(uTop*2.0, uHorizon*0.7, bands*0.5) * (0.15 + lit*0.85);
          gl_FragColor = vec4(base + uGlow*fres*0.9, 1.0);
        }`,
    });
    const planet = new THREE.Mesh(new THREE.SphereGeometry(9000, 64, 48), mat);
    g.add(planet);
    const ringMat = new THREE.ShaderMaterial({
      transparent: true, side: THREE.DoubleSide, depthWrite: false, uniforms: this.uniforms,
      vertexShader: `varying vec2 vUv; varying float vR; void main(){ vR = length(position.xy); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
      fragmentShader: `uniform vec3 uGlow, uHorizon; varying float vR;
        void main(){ float t = (vR - 12000.0) / 9000.0;
          float a = smoothstep(0.0,0.05,t)*smoothstep(1.0,0.85,t)*(0.35+0.35*sin(t*60.0)+0.3*sin(t*13.0));
          gl_FragColor = vec4(mix(uGlow, uHorizon, t), a*0.55); }`,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(12000, 21000, 128, 1), ringMat);
    ring.rotation.x = -Math.PI / 2 + 0.32;
    ring.rotation.y = 0.25;
    g.add(ring);
    g.position.set(-32000, 7000, -62000);
    this.planet = g;
    this.scene.add(g);
  }

  buildStars() {
    const n = 5000, pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
    const c = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const u = Math.random() * 2 * Math.PI, v = Math.acos(1 - Math.random() * 1.05);
      const r = 80000;
      pos[i * 3] = r * Math.sin(v) * Math.cos(u);
      pos[i * 3 + 1] = r * Math.cos(v);
      pos[i * 3 + 2] = r * Math.sin(v) * Math.sin(u);
      c.setHSL(0.55 + Math.random() * 0.25, 0.6, 0.6 + Math.random() * 0.4);
      const k = Math.pow(Math.random(), 2.5);
      col[i * 3] = c.r * k; col[i * 3 + 1] = c.g * k; col[i * 3 + 2] = c.b * k;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.stars = new THREE.Points(geo, new THREE.PointsMaterial({ size: 2.2, sizeAttenuation: false, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    this.stars.renderOrder = -9;
    this.scene.add(this.stars);
  }

  buildPlanes() {
    // Huge translucent panels drifting far out in the open: the "open planes".
    this.planes = new THREE.Group();
    this.planeMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.035, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending });
    this.planeLineMat = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending, depthWrite: false });
    const rnd = mulberry(7);
    for (let i = 0; i < 22; i++) {
      const w = 2500 + rnd() * 6000, h = w * (0.45 + rnd() * 0.4);
      const geo = new THREE.PlaneGeometry(w, h);
      const m = new THREE.Mesh(geo, this.planeMat);
      m.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), this.planeLineMat));
      const a = rnd() * Math.PI * 2, r = 14000 + rnd() * 30000;
      m.position.set(Math.cos(a) * r, 800 + rnd() * 9000, Math.sin(a) * r - 8000);
      m.rotation.set((rnd() - 0.5) * 0.8, rnd() * Math.PI, (rnd() - 0.5) * 0.4);
      m.userData = { base: m.position.y, phase: rnd() * 10, spin: (rnd() - 0.5) * 0.02 };
      this.planes.add(m);
    }
    this.scene.add(this.planes);
  }

  buildDust() {
    const n = 900, pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 40000;
      pos[i * 3 + 1] = FLOOR_Y + Math.random() * 6000;
      pos[i * 3 + 2] = (Math.random() - 0.7) * 40000;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.dust = new THREE.Points(geo, new THREE.PointsMaterial({ size: 14, transparent: true, opacity: 0.45, depthWrite: false, blending: THREE.AdditiveBlending }));
    this.scene.add(this.dust);
  }

  // A floor ring + floating label for each workspace.
  addMarker(center, label, index) {
    const t = themes[settings.get('theme')] || themes.synthwave;
    const g = new THREE.Group();
    const ringMat = new THREE.MeshBasicMaterial({ color: t.grid, transparent: true, opacity: 0.55, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false });
    const discMat = new THREE.MeshBasicMaterial({ color: t.glow, transparent: true, opacity: 0.05, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false });
    const ring = new THREE.Mesh(new THREE.RingGeometry(1880, 1910, 160), ringMat);
    const ring2 = new THREE.Mesh(new THREE.RingGeometry(2050, 2058, 160, 1, 0, Math.PI * 1.6), ringMat);
    const disc = new THREE.Mesh(new THREE.CircleGeometry(1880, 96), discMat);
    for (const m of [ring, ring2, disc]) { m.rotation.x = -Math.PI / 2; g.add(m); }
    g.position.set(center.x, FLOOR_Y + 2, center.z);

    const canvas = document.createElement('canvas');
    canvas.width = 1024; canvas.height = 256;
    const tex = new THREE.CanvasTexture(canvas);
    const draw = (th) => {
      const x = canvas.getContext('2d');
      x.clearRect(0, 0, 1024, 256);
      x.font = '300 120px Inter, system-ui, sans-serif';
      x.textAlign = 'center';
      x.fillStyle = th.grid;
      x.globalAlpha = 0.9;
      x.fillText(label.toUpperCase().split('').join(' '), 512, 150);
      x.font = '500 40px Inter, system-ui, sans-serif';
      x.globalAlpha = 0.6;
      x.fillText(`SECTOR 0${index + 1}`, 512, 220);
      tex.needsUpdate = true;
    };
    draw(t);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.8 }));
    sprite.scale.set(3200, 800, 1);
    sprite.position.set(0, 3900, -2600);
    g.add(sprite);
    g.userData.recolor = (th) => { ringMat.color.set(th.grid); discMat.color.set(th.glow); draw(th); };
    g.userData.ring2 = ring2;
    this.markers.add(g);
  }

  update(t, dt, camera) {
    const u = this.uniforms;
    u.uTime.value = t;
    u.uCam.value.copy(camera.position);
    this.sky.position.copy(camera.position);
    this.stars.position.copy(camera.position);
    this.sun.position.copy(camera.position).add(this.sunOffset);
    this.sun.position.y = this.sunOffset.y;
    this.mountains.position.set(camera.position.x, 0, camera.position.z);
    const motion = settings.get('motion');
    if (motion) {
      for (const m of this.planes.children) {
        m.position.y = m.userData.base + Math.sin(t * 0.15 + m.userData.phase) * 400;
        m.rotation.y += m.userData.spin * dt;
      }
      this.planet.rotation.y += dt * 0.004;
      const p = this.dust.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) {
        let y = p.getY(i) + dt * 40;
        if (y > FLOOR_Y + 6000) y = FLOOR_Y;
        p.setY(i, y);
      }
      p.needsUpdate = true;
      for (const g of this.markers.children) g.userData.ring2.rotation.z += dt * 0.05;
    }
  }
}

function mulberry(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

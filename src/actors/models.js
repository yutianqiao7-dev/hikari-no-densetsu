import * as THREE from 'three';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * キャラの素材の細かな質感（scripts/gen_textures.py の布・革・金属・髪・肌）。
 * 動いてもずれないよう、骨格の初期姿勢の座標で 3 方向から貼り、凹凸は画面上の高さの変化から作る。
 */
const DETAIL = {
  cloth: { size: 0.12, bump: 0.6, alb: 0.55 },
  leather: { size: 0.25, bump: 0.8, alb: 0.6 },
  metal: { size: 0.5, bump: 0.7, alb: 0.5 },
  hair: { size: 0.09, bump: 0.9, alb: 0.75 },
  skin: { size: 0.08, bump: 0.25, alb: 0.25 },
};
const detailTex = {};
function detailSet(kind) {
  if (detailTex[kind]) return detailTex[kind];
  const L = new THREE.TextureLoader();
  const base = `${import.meta.env.BASE_URL}assets/tex/${kind}`;
  const load = (suf, srgb) => {
    const t = L.load(`${base}_${suf}.jpg`);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = 8;
    return t;
  };
  return (detailTex[kind] = { a: load('a', true), m: load('m', false) });
}

function addDetail(mat, kind) {
  const D = DETAIL[kind];
  const tex = detailSet(kind);
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = (sh, r) => {
    if (prev) prev(sh, r);
    sh.uniforms.uDtA = { value: tex.a };
    sh.uniforms.uDtM = { value: tex.m };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vBP;\nvarying vec3 vBN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBP = position;\nvBN = normal;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vBP;
varying vec3 vBN;
uniform sampler2D uDtA, uDtM;
float dtH = 0.0;
vec3 dtPerturb(vec3 surf_pos, vec3 surf_norm, vec2 dHdxy, float fd) {
  vec3 sx = normalize(dFdx(surf_pos)), sy = normalize(dFdy(surf_pos));
  vec3 r1 = cross(sy, surf_norm), r2 = cross(surf_norm, sx);
  float det = dot(sx, r1) * fd;
  vec3 g = sign(det) * (dHdxy.x * r1 + dHdxy.y * r2);
  return normalize(abs(det) * surf_norm - g);
}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
{
  vec3 n = normalize(vBN);
  vec3 w = pow(abs(n), vec3(4.0)); w /= (w.x + w.y + w.z);
  vec3 p = vBP / ${D.size.toFixed(3)};
  vec3 a = texture2D(uDtA, p.zy).rgb * w.x + texture2D(uDtA, p.xz).rgb * w.y + texture2D(uDtA, p.xy).rgb * w.z;
  vec3 m = texture2D(uDtM, p.zy).rgb * w.x + texture2D(uDtM, p.xz).rgb * w.y + texture2D(uDtM, p.xy).rgb * w.z;
  diffuseColor.rgb *= mix(vec3(1.0), a * 2.0, ${D.alb.toFixed(2)});
  diffuseColor.rgb *= mix(1.0, m.r, 0.5);
  dtH = m.b;
}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
{
  float fade = smoothstep(14.0, 2.5, length(vViewPosition));
  vec2 dH = vec2(dFdx(dtH), dFdy(dtH)) * ${(D.bump * 0.02).toFixed(4)} * fade;
  normal = dtPerturb(-vViewPosition, normal, dH, faceDirection);
}`);
  };
  const key = (mat.customProgramCacheKey ? mat.customProgramCacheKey() : '') + '-dt-' + kind;
  mat.customProgramCacheKey = () => key;
  mat.needsUpdate = true;
}

// ---------------------------------------------------------------- トゥーン（ドラクエ8風のくっきりした陰と輪郭線）
// 2 段にするのは色（拡散光）だけ。つや（鏡面反射）を変えると影の面で値が極端に大きくなる
const LAMBERT = 'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseContribution ) * ( 1.0 - F );';
const TOON_CHUNK = THREE.ShaderChunk.lights_physical_pars_fragment.replace(LAMBERT,
  'reflectedLight.directDiffuse += toonCol( toonNL( geometryNormal, dotNL ) ) * directLight.color * BRDF_Lambert( material.diffuseContribution ) * ( 1.0 - F );');
if (TOON_CHUNK === THREE.ShaderChunk.lights_physical_pars_fragment) console.warn('toon: chunk not patched');

/** キャラの陰を決める「決まった光」の向き（画面に対して左上・手前から）。いつも影の面がはっきり出る */
export const KEY_DIR = { value: new THREE.Vector3(-0.66, 0.5, 0.56).normalize() };

const TOON_FN = (char, soft) => /* glsl */`
uniform vec3 uKeyDir;
float toonStep(float x) {
  // 明るい面と影の面の 2 段（境目はごく細くぼかす）。明るい面の中にもうっすら段。肌は影を浅く
  return mix(${soft ? '0.5' : (char ? '0.2' : '0.28')}, 1.0, smoothstep(0.1, 0.14, x)) * (0.88 + 0.12 * smoothstep(0.5, 0.56, x));
}
vec3 toonCol(float x) {
  ${soft ? `// 肌：影は赤みのある色ではっきり
  float k = smoothstep(0.22, 0.3, x);
  return mix(vec3(0.72, 0.5, 0.45), vec3(1.0), k);` : (char ? 'return vec3(toonStep(x));' : `// 背景（ドラクエ10風）：段にせず、やわらかく回りこむ光。影の面も明るめで、少し青みに
  float k = smoothstep(-0.05, 0.75, x);
  return mix(vec3(0.5, 0.53, 0.62), vec3(1.0), k);`)}
}
float toonNL(vec3 n, float dl) {
  ${soft ? `// 顔は奥側だけがうっすら暗くなるように（半分ランバート）
  return (dot(n, uKeyDir) * 0.5 + 0.5) * 0.8 + dl * 0.2;` : (char ? 'return max(dot(n, uKeyDir), 0.0) * 0.75 + dl * 0.25;' : 'return dl;')}
}`;

// 縁の明るい線（リムライト）と、髪の天使の輪
const RIM = (hair) => /* glsl */`
{
  vec3 rN = normalize(normal);
  vec3 rV = normalize(vViewPosition);
  float ndv = saturate(dot(rN, rV));
  float rim = smoothstep(0.66, 0.72, 1.0 - ndv) * smoothstep(-0.3, 0.3, dot(rN, uKeyDir));
  totalEmissiveRadiance += diffuseColor.rgb * rim * 0.6 + vec3(rim * 0.05);
  ${hair ? `float band = smoothstep(0.1, 0.02, abs(rN.y - 0.42)) * smoothstep(0.35, 0.7, ndv);
  totalEmissiveRadiance += vec3(1.0, 0.96, 0.88) * band * 0.3 * (0.5 + dtH);` : ''}
}`;

/**
 * 光の当たり方を 2 段にする（金属のつや＝鏡面反射はそのまま）。
 * kind: 'world'（太陽どおり）/ 'char'（決まった光＋縁の線）/ 'hair'（さらに天使の輪）
 */
export function toonify(mat, kind = 'world') {
  if (!mat || mat.userData.toon || mat.isMeshBasicMaterial) return mat;
  mat.userData.toon = true;
  const char = kind !== 'world';
  const prev = mat.onBeforeCompile;
  const k0 = mat.customProgramCacheKey ? mat.customProgramCacheKey.call(mat) : '';
  mat.onBeforeCompile = (sh, r) => {
    if (prev) prev(sh, r);
    sh.uniforms.uKeyDir = KEY_DIR;
    sh.fragmentShader = sh.fragmentShader.replace('#include <lights_physical_pars_fragment>', TOON_FN(char, kind === 'skin') + '\n' + TOON_CHUNK);
    if (char) {
      sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n' + RIM(kind === 'hair'));
      // Blender で焼いたすき間の陰（頂点の色）：少し強めて、くっきり
      sh.fragmentShader = sh.fragmentShader.replace('#include <color_fragment>', `#ifdef USE_COLOR
        diffuseColor.rgb *= mix(vec3(1.0), pow(clamp(vColor.rgb * 1.08, 0.0, 1.0), vec3(1.6)), ${kind === 'skin' ? '0.3' : '0.85'});
      #endif`);
    }
  };
  mat.customProgramCacheKey = () => k0 + '-toon-' + kind;
  mat.needsUpdate = true;
  return mat;
}

/** 輪郭線の太さ（画面上のピクセル）と画面の大きさ。毎フレーム main から更新する */
export const OUTLINE_PX = { value: 2.0 };
export const OUTLINE_RES = { value: new THREE.Vector2(1024, 640) };
const HIDE = new THREE.MeshBasicMaterial({ visible: false });

/** 輪郭線の色：もとの色を暗く、少し赤茶寄りに */
function outlineMat(base) {
  const c = base.color ? base.color.clone() : new THREE.Color(0.4, 0.4, 0.4);
  c.multiplyScalar(0.22).lerp(new THREE.Color(0.06, 0.035, 0.03), 0.5);
  const m = new THREE.MeshBasicMaterial({ color: c, side: THREE.BackSide });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uOWpx = OUTLINE_PX;
    sh.uniforms.uRes = OUTLINE_RES;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uOWpx;\nuniform vec2 uRes;')
      .replace('#include <project_vertex>', `
        #ifdef USE_SKINNING
          vec3 olN = normalize(objectNormal);
        #else
          vec3 olN = normalize(normal);
        #endif
        transformed += olN * 0.0015;
        #include <project_vertex>
        // 画面の上で一定の太さに外へ押し出す（遠くでは少し細く）
        vec4 cn = projectionMatrix * vec4(normalize(normalMatrix * olN), 0.0);
        vec2 od = cn.xy;
        float ol = length(od);
        od = ol > 1e-5 ? od / ol : vec2(0.0);
        float px = uOWpx * clamp(9.0 / max(gl_Position.w, 0.1), 0.4, 1.0);
        gl_Position.xy += od * px * 2.0 / uRes * gl_Position.w;`);
  };
  m.customProgramCacheKey = () => 'outline2';
  m.userData.outline = true;
  return m;
}

/** 輪郭線：裏返した少し太いメッシュを重ねる（スキンメッシュは同じ骨で動かす） */
export function addOutlines(root, skip) {
  const list = [];
  root.traverse((o) => { if (o.isMesh && !o.userData.isOutline) list.push(o); });
  for (const o of list) {
    if (skip && skip.test(o.name)) continue;
    const src = Array.isArray(o.material) ? o.material : [o.material];
    if (src.every((m) => m.transparent || m.userData.noOutline)) continue;
    const oms = src.map((m) => (m.transparent || m.userData.noOutline ? HIDE : outlineMat(m)));
    const mm = Array.isArray(o.material) ? oms : oms[0];
    let ol;
    if (o.isSkinnedMesh) {
      ol = new THREE.SkinnedMesh(o.geometry, mm);
      ol.bind(o.skeleton, o.bindMatrix);
      ol.bindMode = o.bindMode;
      ol.position.copy(o.position);
      ol.quaternion.copy(o.quaternion);
      ol.scale.copy(o.scale);
      o.parent.add(ol);
    } else {
      ol = new THREE.Mesh(o.geometry, mm);
      o.add(ol);
    }
    ol.name = o.name + '_Outline';
    ol.userData.isOutline = true;
    ol.castShadow = false;
    ol.receiveShadow = false;
    ol.frustumCulled = false;
  }
}

/**
 * 人型の部品（スキンメッシュ）を、同じ材質・同じ骨格どうしで 1 つのメッシュにまとめる。
 * 見た目は同じで、描く回数（と輪郭線・影の回数）が部品の数から材質の数に減る。
 * 持ちかえる武器や、まばたき・口の形をもつ部品はそのまま残す。
 */
const KEEP_PART = /_(Sword|Sheath|Shield|Staff|Axe|Spear|Eye[LR]|MouthIn|Face|Blush[LR]|Lashes)(_\d+)?$/;
function mergeSkinned(root, name) {
  root.updateMatrixWorld(true);
  const groups = new Map();
  root.traverse((o) => {
    if (!o.isSkinnedMesh || o.userData.isOutline || Array.isArray(o.material)) return;
    const g = o.geometry;
    if (KEEP_PART.test(o.name) || (o.parent && KEEP_PART.test(o.parent.name)) || !g.index) return;
    if (g.morphAttributes && Object.keys(g.morphAttributes).length) return;
    const key = [o.material.uuid, o.skeleton.uuid, o.bindMatrix.elements.map((v) => v.toFixed(5)).join(','),
      o.castShadow, o.receiveShadow, Object.keys(g.attributes).sort().join(',')].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(o);
  });
  let n = 0;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    // 属性の型がそろっていないものはまとめない
    const a0 = list[0].geometry.attributes;
    const same = list.every((o) => Object.entries(o.geometry.attributes).every(([k, a]) =>
      a0[k] && a.itemSize === a0[k].itemSize && a.normalized === a0[k].normalized && a.array.constructor === a0[k].array.constructor));
    if (!same) continue;
    const geo = mergeGeometries(list.map((o) => o.geometry), false);
    if (!geo) continue;
    const f = list[0];
    const m = new THREE.SkinnedMesh(geo, f.material);
    m.name = `${name}_Merged${n++}`;
    m.castShadow = f.castShadow;
    m.receiveShadow = f.receiveShadow;
    m.bindMode = f.bindMode;
    root.add(m);
    m.bind(f.skeleton, f.bindMatrix);
    for (const o of list) o.removeFromParent();
  }
}

function detailKind(n) {
  if (/_(hair|beard)$|Hair|Beard/i.test(n)) return 'hair';
  if (/_skin$|^Skin/i.test(n)) return 'skin';
  if (/_(boot|belt|glove)$|Leather|Strap|Boot|Belt|Glove/i.test(n)) return 'leather';
  if (/_metal$|Blade|Silver|Armor|Helmet|Iron|Steel/i.test(n)) return 'metal';
  if (/_(top|pants|robe|dress|Cape|Robe|Dress|apron|vest|Lining|hat|Band|hatband|sash|ribbon)$|Cape|Frill|Velvet|Cloth|_(Robe|Tabard|Overskirt)Tex$/i.test(n)) return 'cloth';
  return null;
}

/**
 * AI で作った仲間（blender/build_ai_chars.py）。モデルのポーズのまま骨を入れてあるので、
 * 共通の骨格の「休みの姿勢からの回転の差」を移して動かす。
 * lock：その骨をどれだけ親といっしょに固めるか（1 = 腰に当てた手や杖を持つ手をそのままに）
 */
/** VRM の骨（three-vrm の名前）→ 共通の骨格の名前 */
const VRM_BONES = {
  hips: 'hips', spine: 'spine', chest: 'chest', neck: 'neck', head: 'head',
  leftShoulder: 'shoulderL', leftUpperArm: 'upper_armL', leftLowerArm: 'forearmL', leftHand: 'handL',
  rightShoulder: 'shoulderR', rightUpperArm: 'upper_armR', rightLowerArm: 'forearmR', rightHand: 'handR',
  leftUpperLeg: 'thighL', leftLowerLeg: 'shinL', leftFoot: 'footL',
  rightUpperLeg: 'thighR', rightLowerLeg: 'shinR', rightFoot: 'footR',
};
/** VRM は腕を真横にのばした T ポーズなので、腕の骨の向きを共通の骨格（腕を下ろした形）にそろえる */
const VRM_RETARGET = { align: ['upper_armL', 'forearmL', 'handL', 'upper_armR', 'forearmR', 'handR'] };
/** VRM の大きさ（VRoid は 1.5m ほど） */
const VRM_SCALE = { Hero: 1.1 };

const RETARGET = {
  // 勇者・ガルド・町の人は、腕を少し開いた立ち姿（A ポーズ）で作ったので、固める骨はない
  // 勇者（ユーザーのモデル）は腕を真横にのばした T ポーズなので、腕の骨の向きを共通の骨格（腕を下ろした形）にそろえる
  Hero: { lock: { cape1: 1, cape2: 1 }, align: ['upper_armL', 'forearmL', 'handL', 'upper_armR', 'forearmR', 'handR'] },
  Milia: { lock: { upper_armL: 1, forearmL: 1, handL: 1, upper_armR: 0.55, forearmR: 0.85, handR: 1 } },
  Serena: { lock: { upper_armL: 1, forearmL: 1, handL: 1, upper_armR: 0.55, forearmR: 0.85, handR: 1, cape1: 1, cape2: 1 } },
};

function makeRetarget(hero, root, cfg) {
  const stdHips = hero.getObjectByName('hips');
  const cusHips = root.getObjectByName('hips');
  if (!stdHips || !cusHips) return null;
  const stdRoot = new THREE.Group();
  const sh = stdHips.clone(true);
  stdRoot.add(sh);
  const std = {};
  sh.traverse((o) => { if (o.isBone) std[o.name] = o; });
  root.updateMatrixWorld(true);
  const restW = (b, top) => {
    const q = new THREE.Quaternion();
    for (let o = b; o && o !== top; o = o.parent) q.premultiply(o.quaternion);
    return q;
  };
  // 共通の骨格（親から順に）：いまの向きを毎フレーム求める
  const sList = [];
  sh.traverse((o) => { if (o.isBone) sList.push({ s: o, parent: null, Ws: new THREE.Quaternion(), restInv: restW(o, stdRoot).invert() }); });
  for (const e of sList) e.parent = sList.find((x) => x.s === e.s.parent) || null;
  const sMap = new Map(sList.map((e) => [e.s.name, e]));
  // このモデルの骨（親から順に）。共通の骨格にない骨（VRM の上胸・つま先・髪など）は休みの姿勢のまま親についていく
  const list = [];
  cusHips.traverse((o) => {
    if (!o.isBone && o !== cusHips) return;
    const se = sMap.get(o.name) || null;
    list.push({
      c: o, se,
      restC: restW(o, root),
      lock: (cfg.lock && cfg.lock[o.name]) || 0,
      align: (cfg.align || []).includes(o.name),
      D: new THREE.Quaternion(), W: new THREE.Quaternion(), R: new THREE.Quaternion(), hasD: false,
    });
  });
  const cMap = new Map(list.map((e) => [e.c, e]));
  // 腰より上（ルートまで）の、動かない親の向き
  const top = restW(cusHips.parent, root);
  for (const e of list) e.parent = cMap.get(e.c.parent) || null;
  // 向きをそろえる骨：休みの姿勢で「この骨から次の骨へ」の向き（骨の軸の決まりがモデルでちがっても使える）を、共通の骨格の向きに回す
  stdRoot.updateMatrixWorld(true);
  const invRoot = root.matrixWorld.clone().invert();
  const posC = (o) => o.getWorldPosition(new THREE.Vector3()).applyMatrix4(invRoot);
  const posS = (o) => o.getWorldPosition(new THREE.Vector3());
  const NEXT = { upper_armL: 'forearmL', forearmL: 'handL', upper_armR: 'forearmR', forearmR: 'handR', thighL: 'shinL', shinL: 'footL', thighR: 'shinR', shinR: 'footR' };
  const PREV = { handL: 'forearmL', handR: 'forearmR' };
  const dirOf = (name, pos, find) => {
    const a_ = find(name);
    if (!a_) return null;
    if (NEXT[name]) { const b_ = find(NEXT[name]); if (b_) return pos(b_).sub(pos(a_)).normalize(); }
    if (PREV[name]) return dirOf(PREV[name], pos, find);
    return null;
  };
  const findC = (n) => list.find((x) => x.c.name === n)?.c;
  const findS = (n) => std[n];
  for (const e of list) {
    if (!e.align || !e.se) continue;
    const dc = dirOf(e.c.name, posC, findC), ds = dirOf(e.c.name, posS, findS);
    if (dc && ds) e.R.setFromUnitVectors(dc, ds);
  }
  const hipS = sh.position.clone(), hipC = cusHips.position.clone();
  const ratio = (cfg.hipRatio || 1) * hipC.length() / Math.max(hipS.length(), 1e-4);
  const tmp = new THREE.Quaternion(), ID = new THREE.Quaternion(), dp = new THREE.Vector3();
  return {
    stdRoot,
    update() {
      for (const e of sList) e.Ws.copy(e.parent ? e.parent.Ws : ID).multiply(e.s.quaternion);
      for (const e of list) {
        const pW = e.parent ? e.parent.W : top;
        if (e.se) {
          // 共通の骨格の、いまの向きと休みの向きの差（ルートから見て）を、この骨の休みの向きにかける
          e.D.copy(e.se.Ws).multiply(e.se.restInv);
          let pa = e.parent;
          while (pa && !pa.hasD) pa = pa.parent;
          if (e.lock && pa) e.D.slerp(pa.D, e.lock);
          e.hasD = true;
          e.W.copy(e.D).multiply(e.R).multiply(e.restC);
          tmp.copy(pW).invert();
          e.c.quaternion.copy(tmp.multiply(e.W));
        } else {
          e.W.copy(pW).multiply(e.c.quaternion);
        }
      }
      // 腰の上下・前後の動きは背の高さに合わせて
      dp.copy(sh.position).sub(hipS);
      cusHips.position.copy(hipC).addScaledVector(dp, ratio);
    },
  };
}

/**
 * characters.glb の人型・モンスターを複製して使うためのライブラリ
 * - 人型は全員同じ骨格なので Hero のアニメーションを共有する
 * - 布にはシーン（布の光沢）、髪には異方性っぽいハイライトを付けて質感を上げる
 */
export class ModelLibrary {
  constructor(gltf) {
    this.templates = {};
    for (const child of gltf.scene.children) {
      this.templates[child.name] = child;
      // glTF ローダーは重複名に _1, _2 … を付けるので、骨の名前を元に戻してアニメーションを共有できるようにする
      child.traverse((o) => { if (o.isBone) o.name = o.name.replace(/_\d+$/, ''); });
    }
    this.clips = {};
    for (const c of gltf.animations) {
      // アニメーションの側も、骨の名前の _1, _2 … を取って合わせる（Hero が何番目の骨格でも動くように）
      for (const tr of c.tracks) tr.name = tr.name.replace(/^([^.]+?)_\d+\./, '$1.');
      this.clips[c.name] = c;
    }
    this._upgraded = new Map();
    for (const t of Object.values(this.templates)) this.upgradeMaterials(t);
    // 人型は、同じ材質の部品を 1 つにまとめて描く回数を減らす（スマホで軽く）
    for (const [k, t] of Object.entries(this.templates)) if (!/^Mon_/.test(k)) mergeSkinned(t, k);
    // 人型は顔の描いた部品を除いて輪郭線をつける（モンスターは複製したあとに）
    for (const [k, t] of Object.entries(this.templates)) {
      if (!/^Mon_/.test(k)) addOutlines(t, /_(Face|Eye[LR]|Blush[LR]|Lashes|MouthIn)$/);
    }
  }

  upgradeMaterials(root) {
    root.traverse((o) => {
      if (!o.isMesh) return;
      // まぶた・口の板は影を落とさない（顔に輪のような影が出るので）
      o.castShadow = !/_(Eye[LR]|MouthIn)$/.test(o.name);
      o.receiveShadow = true;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const out = mats.map((m) => this.upgrade(m));
      o.material = Array.isArray(o.material) ? out : out[0];
    });
  }

  upgrade(m) {
    if (this._upgraded.has(m)) return this._upgraded.get(m);
    const n = m.name || '';
    let r = m;
    const fabric = /_(top|pants|robe|dress|Cape|Robe|Dress|apron|vest|Lining|hat|Band|hatband)$|Cape|Frill|Fur|Velvet|_(Robe|Tabard|Overskirt)Tex$/i.test(n);
    const hair = /_(hair|beard)$|Hair|Beard/i.test(n);
    const skin = /_skin$|^Skin/i.test(n);
    if (fabric || hair || skin) {
      const p = new THREE.MeshPhysicalMaterial();
      THREE.MeshStandardMaterial.prototype.copy.call(p, m);
      p.defines = { STANDARD: '', PHYSICAL: '' };
      p.name = n;
      if (fabric) {
        p.sheen = 1.0;
        p.sheenRoughness = 0.55;
        // 模様の絵を貼った布は色が絵にあるので、つやは控えめな灰色に
        p.sheenColor = m.map ? new THREE.Color(0.35, 0.35, 0.38) : m.color.clone().lerp(new THREE.Color(1, 1, 1), 0.45);
        p.roughness = Math.max(0.75, m.roughness);
      }
      if (hair) {
        p.roughness = 0.42;
        p.sheen = 0.7;
        p.sheenRoughness = 0.3;
        p.sheenColor = m.color.clone().multiplyScalar(2.2);
        p.clearcoat = 0.25;
        p.clearcoatRoughness = 0.45;
      }
      if (skin) {
        p.roughness = 0.5;
        p.sheen = 0.5;
        p.sheenRoughness = 0.55;
        p.sheenColor = new THREE.Color(1.0, 0.5, 0.4);
        // 光が肌の中で散るような、ほんのりした赤み
        p.emissive = m.color.clone().multiply(new THREE.Color(0.06, 0.025, 0.018));
      }
      if (m.side === THREE.DoubleSide) p.side = THREE.DoubleSide;
      r = p;
    }
    if (/Blade|Silver|Armor|Gold|Sapphire|Ruby/i.test(n)) r.envMapIntensity = 1.6;
    const dk = detailKind(n);
    if (dk && !/^Mon_/.test(n)) addDetail(r, dk);
    toonify(r, /^Mon_/.test(n) ? 'char' : (dk === 'hair' ? 'hair' : (dk === 'skin' ? 'skin' : 'char')));
    if (/Eye|Iris|Pupil/i.test(n)) { r.roughness = 0.08; r.envMapIntensity = 1.4; }
    // 描いた目・ほお紅は肌の上に重ねる半透明の板
    if (/_EyeTex$|^Blush$/.test(n)) {
      r.transparent = true;
      r.depthWrite = false;
      r.polygonOffset = true;
      r.polygonOffsetFactor = -2;
      r.polygonOffsetUnits = -2;
      if (/Blush/.test(n)) { r.roughness = 0.8; r.envMapIntensity = 0; }
    }
    this._upgraded.set(m, r);
    return r;
  }

  has(name) { return !!this.templates[name]; }

  /** ぷるぷるのゼリー：透明感とつや */
  gelify(m) {
    const p = new THREE.MeshPhysicalMaterial();
    THREE.MeshStandardMaterial.prototype.copy.call(p, m);
    p.defines = { STANDARD: '', PHYSICAL: '' };
    p.roughness = 0.12;
    p.clearcoat = 1.0;
    p.clearcoatRoughness = 0.08;
    p.sheen = 0.5;
    p.sheenColor = m.color.clone().lerp(new THREE.Color(1, 1, 1), 0.6);
    p.emissive = m.color.clone().multiplyScalar(0.12);
    p.name = m.name;
    return p;
  }

  /** VRM のキャラ（VRoid で作ったアリスなど）を、この名前の人型として使う */
  addVRM(name, vrm) {
    this.vrms = this.vrms || {};
    this.vrms[name] = vrm;
  }

  /** VRM の人型：骨の名前を共通の骨格にそろえ、共通のアニメーションを回転の差として移す。陰と輪郭線は VRM（MToon）のまま */
  vrmHumanoid(name) {
    const vrm = this.vrms[name];
    const root = new THREE.Group();
    root.name = name;
    root.add(vrm.scene);
    vrm.scene.scale.setScalar(VRM_SCALE[name] || 1);
    vrm.humanoid.autoUpdateHumanBones = false;
    for (const [k, nm] of Object.entries(VRM_BONES)) {
      const n = vrm.humanoid.getRawBoneNode(k);
      if (n) n.name = nm;
    }
    vrm.scene.traverse((o) => {
      if (o.isMesh) { o.frustumCulled = false; o.castShadow = true; o.receiveShadow = true; }
    });
    root.updateMatrixWorld(true);
    const stdT = this.templates.StdRig || this.templates.Hero;
    const rt = makeRetarget(stdT, root, RETARGET[name] || VRM_RETARGET);
    const mixer = new THREE.AnimationMixer(rt.stdRoot);
    const actions = {};
    for (const [k, clip] of Object.entries(this.clips)) actions[k] = mixer.clipAction(clip);
    return { root, mixer, actions, parts: {}, outlinePairs: [], retarget: rt, vrm };
  }

  /** 人型キャラクター（スキンメッシュ） */
  humanoid(name) {
    if (this.vrms && this.vrms[name]) return this.vrmHumanoid(name);
    const t = this.templates[name];
    const root = SkeletonUtils.clone(t);
    root.position.set(0, 0, 0);
    root.rotation.set(0, 0, 0);
    root.updateMatrixWorld(true);
    // AI で作ったモデルは骨の向きが共通の骨格とちがうので、見えない共通の骨格を動かして回転の差を移す
    const stdT = this.templates.StdRig || this.templates.Hero;     // 共通の骨格（アニメーションの元）
    const rt = RETARGET[name] && stdT ? makeRetarget(stdT, root, RETARGET[name]) : null;
    const mixer = new THREE.AnimationMixer(rt ? rt.stdRoot : root);
    const actions = {};
    for (const [k, clip] of Object.entries(this.clips)) actions[k] = mixer.clipAction(clip);
    const parts = {};
    const byName = {};
    // 画面の外のキャラは描かない：骨で動いても はみ出さない大きさの球（体のまわり 1.9m）で判定
    const invRoot = root.matrixWorld.clone().invert();
    root.traverse((o) => {
      if (o.isMesh) {
        const rel = invRoot.clone().multiply(o.matrixWorld).invert();
        o.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.95, 0).applyMatrix4(rel), 1.9);
        o.frustumCulled = true;
      }
      byName[o.name] = o;
      if (o !== root && o.name.startsWith(name + '_') && !o.userData.isOutline) {
        const key = o.name.slice(name.length + 1);
        if (!parts[key]) parts[key] = o;
      }
    });
    // 部品を隠したら輪郭線も隠す（剣と鞘の持ちかえなど）
    const outlinePairs = [];
    root.traverse((o) => { if (o.userData.isOutline && byName[o.name.replace(/_Outline$/, '')]) outlinePairs.push([byName[o.name.replace(/_Outline$/, '')], o]); });
    return { root, mixer, actions, parts, outlinePairs, retarget: rt };
  }

  /** モンスター（部位ごとのオブジェクト） */
  monster(name, recolor) {
    const t = this.templates[name];
    const root = t.clone(true);
    root.position.set(0, 0, 0);
    const parts = {};
    const mats = [];
    root.traverse((o) => {
      if (o.isMesh && o.userData.isOutline) return;
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        let mm = o.material.clone();
        if (recolor && recolor[mm.name]) {
          mm.color.set(recolor[mm.name]);
          const e = mm.emissive;
          if (e && (e.r || e.g || e.b)) e.set(recolor[mm.name]).multiplyScalar(Math.max(0.6, Math.max(e.r, e.g, e.b)));
        }
        if (mm.name === 'Gel') mm = this.gelify(mm);
        toonify(mm, 'char');
        o.material = mm;
        o.material.emissive = o.material.emissive || new THREE.Color();
        o.material.userData.baseEmissive = o.material.emissive.clone();
        mats.push(o.material);
      }
      const key = o.name.replace(name + '_', '');
      parts[key] = o;
      o.userData.rest = { p: o.position.clone(), r: o.rotation.clone(), s: o.scale.clone() };
    });
    addOutlines(root);
    const outlineMats = [];
    root.traverse((o) => { if (o.userData.isOutline) { o.material = o.material.clone(); outlineMats.push(o.material); } });
    return { root, parts, mats, outlineMats };
  }
}

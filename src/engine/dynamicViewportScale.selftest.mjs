import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { CopyShader } from 'three/examples/jsm/shaders/CopyShader.js';
import { LateFxPass } from './post.ts';
import { SceneAAPass, SceneAerialPass } from './sceneSourcePass.ts';
import { TemporalAAPass } from './temporalAA.ts';
import { SunShaftsPass } from './sunShafts.ts';
import { LensFlarePass } from './lensFlare.ts';
import {
  computeDynamicViewport,
  createDynamicViewportScale,
  patchFsrUpscalePass,
  syncFsrViewportUniforms,
} from './dynamicViewportScale.ts';

// Stub Image for SMAAPass construction in Node (Three sets .src on two data URLs).
if (typeof globalThis.Image === 'undefined') {
  globalThis.Image = class FakeImage {
    onload = null;
    src = '';
  };
}

function assertBalancedDelimiters(glsl, label) {
  let braces = 0;
  let parens = 0;
  for (let i = 0; i < glsl.length; i++) {
    const ch = glsl[i];
    if (ch === '{') braces++;
    else if (ch === '}') braces--;
    else if (ch === '(') parens++;
    else if (ch === ')') parens--;
    assert.ok(braces >= 0, `${label}: unmatched '}' at ${i}`);
    assert.ok(parens >= 0, `${label}: unmatched ')' at ${i}`);
  }
  assert.equal(braces, 0, `${label}: unbalanced braces (${braces})`);
  assert.equal(parens, 0, `${label}: unbalanced parens (${parens})`);
}

// 1. Pure computeDynamicViewport math across scales, DPRs, and edge sizes.
{
  const full = computeDynamicViewport(1440, 900, 1.5, 1.5);
  assert.deepEqual(full, {
    fullW: 2160, fullH: 1350, activeW: 2160, activeH: 1350,
    uvScaleX: 1, uvScaleY: 1, uvMaxX: 1, uvMaxY: 1,
  }, 'dynScale 1.0 yields exact identity');

  for (const dyn of [0.91, 0.82, 0.67]) {
    for (const [w, h, cap] of [[1920, 1080, 1], [1512, 945, 1.5], [1440, 900, 2], [390, 844, 3]]) {
      const r = computeDynamicViewport(w, h, cap, cap * dyn);
      assert.equal(r.fullW, Math.max(1, Math.floor(w * cap)));
      assert.equal(r.fullH, Math.max(1, Math.floor(h * cap)));
      assert.ok(r.activeW >= 1 && r.activeW <= r.fullW);
      assert.ok(r.activeH >= 1 && r.activeH <= r.fullH);
      assert.ok(Math.abs(r.uvScaleX - r.activeW / r.fullW) < 1e-12);
      assert.ok(Math.abs(r.uvScaleY - r.activeH / r.fullH) < 1e-12);
      const expectedMaxX = r.activeW >= r.fullW ? 1 : (r.activeW - 0.5) / r.fullW;
      const expectedMaxY = r.activeH >= r.fullH ? 1 : (r.activeH - 0.5) / r.fullH;
      assert.ok(Math.abs(r.uvMaxX - expectedMaxX) < 1e-12, 'exact half-texel max X');
      assert.ok(Math.abs(r.uvMaxY - expectedMaxY) < 1e-12, 'exact half-texel max Y');
      if (r.activeW < r.fullW) {
        const edgeSampleUv = (r.activeW - 0.5) / r.activeW * r.uvScaleX;
        assert.ok(Math.abs(edgeSampleUv - r.uvMaxX) < 1e-12, 'top active texel center aligns with uvMaxX');
      }
    }
  }

  const tiny = computeDynamicViewport(1, 1, 0.5, 0.25);
  assert.deepEqual(
    [tiny.fullW, tiny.fullH, tiny.activeW, tiny.activeH, tiny.uvScaleX, tiny.uvScaleY, tiny.uvMaxX, tiny.uvMaxY],
    [1, 1, 1, 1, 1, 1, 1, 1],
    'tiny 1x1 viewport clamps safely to 1x1 identity',
  );
}

// Extract exact shader templates from post.ts so patchers are verified against production GLSL.
const postSource = readFileSync(new URL('./post.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
function sourceBetween(start, end) {
  const first = postSource.indexOf(start);
  assert.notEqual(first, -1, `missing anchor start: ${start}`);
  const last = postSource.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `missing anchor end: ${end}`);
  return postSource.slice(first, last);
}

const emaMatFrag = sourceBetween('      fragmentShader: `\n        uniform sampler2D tNow, tPrev, tDepth;', '\n      depthTest: false,')
  .replace('      fragmentShader: `', '')
  .replace(/`,\s*$/, '')
  .replaceAll('${TEMPORAL_AO_DEPTH_REJECT_MIN.toFixed(6)}', '0.002000')
  .replaceAll('${TEMPORAL_AO_DEPTH_REJECT_FOOTPRINT_SCALE.toFixed(1)}', '4.0')
  .replaceAll('${TEMPORAL_AO_DARK_RELEASE_SLACK.toFixed(3)}', '0.000')
  .replaceAll('${TEMPORAL_AO_BRIGHT_RETENTION_SLACK.toFixed(3)}', '0.025');

const easuFrag = postSource.match(/const FSR_EASU_FRAG = \/\* glsl \*\/ `([\s\S]*?)`;/)?.[1];
const rcasFrag = postSource.match(/const FSR_RCAS_FRAG = \/\* glsl \*\/ `([\s\S]*?)`;/)?.[1];
assert.ok(easuFrag && rcasFrag, 'production FSR shaders located');

const aerialFragStub = `
  uniform sampler2D tDiffuse;
  uniform sampler2D tDepth;
  varying vec2 vUv;
  void main() {
    vec4 texel = texture2D( tDiffuse, vUv );
    float d = texture2D( tDepth, vUv ).x;
    gl_FragColor = vec4( texel.rgb * d, 1.0 );
  }
`;

// Build real production OutputGradePass fragment shader pattern (with thermalHeat + sampleDisplay).
const outputGradeFragStub = `precision highp float;
  uniform sampler2D tDiffuse;
  uniform sampler2D tLightFx;
  uniform float uLightFx;
  varying vec2 vUv;
  float thermalHeat(vec2 sampleUv) {
    float energy = dot(texture2D(tDiffuse,sampleUv).rgb,vec3(0.2126,0.7152,0.0722));
    return smoothstep(1.55,3.1,energy);
  }
  vec4 sampleDisplay( vec2 sampleUv ) {
    vec4 outputColor = texture2D( tDiffuse, sampleUv );
    if ( uLightFx > 0.5 ) outputColor.rgb += texture2D( tLightFx, sampleUv ).rgb;
    return outputColor;
  }
  void main() {
    vec4 c = sampleDisplay( vUv );
    gl_FragColor = vec4( c.rgb + thermalHeat( vUv ), 1.0 );
  }
`;

// 2. Patchers, zero-reallocation stepping, lazy SMAA attach, and external pass fallback.
{
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 4000);
  const fullW = 1920, fullH = 1080;
  const renderer = {
    getPixelRatio: () => 1,
    getSize: (t) => t.set(fullW, fullH),
    getDrawingBufferSize: (t) => t.set(fullW, fullH),
  };
  const ping = new THREE.WebGLRenderTarget(fullW, fullH, { type: THREE.HalfFloatType, depthBuffer: false });
  const sceneDepth = new THREE.DepthTexture(fullW, fullH);
  const sceneTarget = new THREE.WebGLRenderTarget(fullW, fullH, { type: THREE.HalfFloatType, depthTexture: sceneDepth });
  const lateTarget = new THREE.WebGLRenderTarget(fullW, fullH, {
    type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(fullW, fullH),
  });
  const composer = new EffectComposer(renderer, ping);
  const sceneAA = new SceneAAPass(scene, camera, sceneTarget);
  const aerial = new SceneAerialPass({
    name: 'AerialTest',
    uniforms: { tDiffuse: { value: null }, tDepth: { value: null }, uInvSize: { value: new THREE.Vector2() } },
    vertexShader: CopyShader.vertexShader,
    fragmentShader: aerialFragStub,
  }, sceneTarget);
  const gtao = new GTAOPass(scene, camera, 960, 540);
  gtao.setGBuffer(sceneDepth);
  const emaPrev = gtao.pdRenderTarget.clone();
  const emaCur = gtao.pdRenderTarget.clone();
  const emaMat = new THREE.ShaderMaterial({
    uniforms: {
      tNow: { value: null }, tPrev: { value: null }, tDepth: { value: sceneDepth },
      uTexel: { value: new THREE.Vector2(1 / 960, 1 / 540) },
    },
    vertexShader: CopyShader.vertexShader,
    fragmentShader: emaMatFrag,
  });
  const lateFx = new LateFxPass(scene, camera, sceneTarget, lateTarget, null);
  const taa = new TemporalAAPass(camera, sceneDepth, fullW, fullH);
  const bloom = new UnrealBloomPass(new THREE.Vector2(fullW, fullH), 0.3, 0.34, 1.78);
  const lightFxTarget = new THREE.WebGLRenderTarget(480, 270, { type: THREE.HalfFloatType, depthBuffer: false });
  const sunShafts = new SunShaftsPass(camera, scene, sceneDepth, lightFxTarget, fullW, fullH);
  const lensFlare = new LensFlarePass(camera, scene, sceneDepth, lightFxTarget);
  const grade = new OutputPass();
  grade.material.fragmentShader = outputGradeFragStub;
  grade.material.uniforms.tLightFx = { value: lightFxTarget.texture };
  grade.material.uniforms.uLightFx = { value: 0 };
  const smaaSlot = new Pass();
  smaaSlot.enabled = false;
  smaaSlot.needsSwap = false;
  const inputViewport = new THREE.Vector2();
  const upscaler = new Pass();
  upscaler.setInputViewport = (w, h) => inputViewport.set(w, h);

  let aoResets = 0;
  let taaResets = 0;
  const origTaaReset = taa.resetHistory.bind(taa);
  taa.resetHistory = () => { taaResets++; origTaaReset(); };

  const dyn = createDynamicViewportScale({
    composer, sceneAA, aerial, gtao, emaMat, emaTargets: [emaPrev, emaCur],
    lateFx, taa, bloom, sunShafts, lensFlare, grade, smaaSlot, upscaler,
    resetTemporalAoHistory: () => { aoResets++; },
  });

  // Verify shared uniform identity across patched materials.
  assert.equal(aerial.material.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(aerial.material.uniforms.uDynUvMax, dyn.uniforms.uDynUvMax);
  assert.equal(gtao.gtaoMaterial.uniforms.uDynActiveSize, dyn.uniforms.uDynActiveSize);
  assert.equal(gtao.pdMaterial.uniforms.uAoUvScale, dyn.uniforms.uAoUvScale);
  assert.equal(emaMat.uniforms.uAoUvScale, dyn.uniforms.uAoUvScale);
  assert.equal(emaMat.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(bloom.materialHighPassFilter.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(sunShafts.maskMaterial.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(lensFlare.visMaterial.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(grade.material.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(taa.material.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(taa.copyMaterial.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(lateFx.copyMaterial.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(sceneAA.copyMaterial.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);

  // Verify balanced GLSL and expected clamping wrappers on patched shaders.
  for (const [label, shader] of [
    ['sceneAA.copy', sceneAA.copyMaterial.fragmentShader],
    ['aerial', aerial.material.fragmentShader],
    ['gtao', gtao.gtaoMaterial.fragmentShader],
    ['gtao.pd', gtao.pdMaterial.fragmentShader],
    ['gtao.copy', gtao.copyMaterial.fragmentShader],
    ['gtao.blend', gtao.blendMaterial.fragmentShader],
    ['ema', emaMat.fragmentShader],
    ['lateFx.copy', lateFx.copyMaterial.fragmentShader],
    ['taa', taa.material.fragmentShader],
    ['taa.copy', taa.copyMaterial.fragmentShader],
    ['bloom.highpass', bloom.materialHighPassFilter.fragmentShader],
    ['sunShafts.mask', sunShafts.maskMaterial.fragmentShader],
    ['lensFlare.vis', lensFlare.visMaterial.fragmentShader],
    ['grade', grade.material.fragmentShader],
  ]) {
    assertBalancedDelimiters(shader, label);
    assert.ok(shader.includes('uDynUvScale') || shader.includes('uAoUvScale'), `${label}: declares UV scale`);
  }
  assert.ok(emaMat.fragmentShader.includes('_cotDynSample_tNow('));
  assert.ok(emaMat.fragmentShader.includes('_cotDynSample_tPrev('));
  assert.ok(emaMat.fragmentShader.includes('_cotDynSample_tDepth('));
  assert.ok(gtao.gtaoMaterial.fragmentShader.includes('vec2 size = uDynActiveSize;'));
  assert.ok(gtao.pdMaterial.fragmentShader.includes('vec2 size = uDynActiveSize;'));
  assert.ok(grade.material.fragmentShader.includes('_cotDynSample_tDiffuse('));
  assert.ok(!grade.material.fragmentShader.includes('_cotDynSample_tLightFx('), 'lightFx stays in full [0,1] space');

  // Track target reallocations/disposals across stepping.
  const trackedTargets = [
    composer.renderTarget1, composer.renderTarget2, sceneTarget, lateTarget,
    gtao.gtaoRenderTarget, gtao.pdRenderTarget, emaPrev, emaCur,
    bloom.renderTargetBright, lightFxTarget,
  ];
  let reallocs = 0;
  for (const rt of trackedTargets) {
    const origSetSize = rt.setSize.bind(rt);
    rt.setSize = (...args) => { reallocs++; return origSetSize(...args); };
    rt.addEventListener('dispose', () => { reallocs++; });
  }

  for (const pass of [sceneAA, aerial, gtao, lateFx, taa, bloom, sunShafts, lensFlare, grade, smaaSlot, upscaler]) {
    composer.passes.push(pass);
  }

  // Initial full apply.
  dyn.apply(fullW, fullH, 1, 1);
  assert.equal(reallocs, 0);
  assert.deepEqual(sceneTarget.viewport.toArray(), [0, 0, 1920, 1080]);
  assert.deepEqual(dyn.uniforms.uDynUvScale.value.toArray(), [1, 1]);
  assert.equal(aoResets, 0, 'first apply does not count as a viewport step');

  // No-op apply preserves temporal histories.
  dyn.apply(fullW, fullH, 1, 1);
  assert.equal(aoResets, 0);
  assert.equal(taaResets, 0);

  // Attach lazy SMAA after initial apply and confirm immediate sync + idempotency.
  const smaa = new SMAAPass();
  smaa.setSize(fullW, fullH);
  smaa._edgesRT.addEventListener('dispose', () => { reallocs++; });
  smaa._weightsRT.addEventListener('dispose', () => { reallocs++; });
  const smaaIdx = composer.passes.indexOf(smaaSlot);
  composer.removePass(smaaSlot);
  composer.insertPass(smaa, smaaIdx);
  dyn.attachSmaa(smaa);
  dyn.attachSmaa(smaa); // idempotent double patch
  assert.equal(smaa._materialEdges.uniforms.uDynUvScale, dyn.uniforms.uDynUvScale);
  assert.equal(smaa._materialWeights.uniforms.uDynUvMax, dyn.uniforms.uDynUvMax);
  assert.equal(smaa._materialBlend.uniforms.uDynUvMax, dyn.uniforms.uDynUvMax);
  assertBalancedDelimiters(smaa._materialEdges.fragmentShader, 'smaa.edges');
  assertBalancedDelimiters(smaa._materialWeights.fragmentShader, 'smaa.weights');
  assertBalancedDelimiters(smaa._materialBlend.fragmentShader, 'smaa.blend');
  assert.ok(smaa._materialWeights.fragmentShader.includes('any( greaterThan( uv, uDynUvMax ) ) ? vec4( 0.0 )'));
  assert.ok(smaa._materialBlend.fragmentShader.includes('any( greaterThan( uv, uDynUvMax ) ) ? vec4( 0.0 )'));

  // Step dynScale down and back up: 1.0 -> 0.91 -> 0.82 -> 0.67 -> 1.0.
  let expectedResets = 0;
  for (const scale of [0.91, 0.82, 0.67, 1.0]) {
    expectedResets++;
    dyn.apply(fullW, fullH, 1, scale);
    const aw = scale === 1 ? fullW : Math.floor(fullW * scale);
    const ah = scale === 1 ? fullH : Math.floor(fullH * scale);
    assert.deepEqual(sceneTarget.viewport.toArray(), [0, 0, aw, ah]);
    assert.deepEqual(composer.renderTarget1.viewport.toArray(), [0, 0, aw, ah]);
    assert.deepEqual(composer.renderTarget2.viewport.toArray(), [0, 0, aw, ah]);
    assert.deepEqual(lateTarget.viewport.toArray(), [0, 0, aw, ah]);
    assert.deepEqual(smaa._edgesRT.viewport.toArray(), [0, 0, aw, ah]);
    assert.deepEqual(smaa._weightsRT.viewport.toArray(), [0, 0, aw, ah]);
    assert.deepEqual(inputViewport.toArray(), [aw, ah]);
    assert.deepEqual(aerial.uniforms.uInvSize.value.toArray(), [1 / aw, 1 / ah]);
    for (const rt of [...trackedTargets, smaa._edgesRT, smaa._weightsRT]) {
      assert.equal(rt.scissorTest, false, 'scissorTest stays false for blitFramebuffer depth copy');
    }
    assert.equal(aoResets, expectedResets, `AO history reset on step to ${scale}`);
    assert.equal(taaResets, expectedResets, `TAA history reset on step to ${scale}`);
  }
  assert.equal(reallocs, 0, 'zero render-target reallocations across full dynamic-scale sweep');

  // External Studio pass triggers full-backing viewport fallback, then restores dynamic viewport.
  dyn.apply(fullW, fullH, 1, 0.67);
  const reducedW = Math.floor(fullW * 0.67);
  const reducedH = Math.floor(fullH * 0.67);
  assert.deepEqual(sceneTarget.viewport.toArray(), [0, 0, reducedW, reducedH]);
  const studioPass = new ShaderPass(CopyShader);
  composer.passes.splice(4, 0, studioPass);
  dyn.syncForFrame(composer.passes);
  assert.deepEqual(sceneTarget.viewport.toArray(), [0, 0, fullW, fullH], 'external pass gets full viewport');
  assert.deepEqual(dyn.uniforms.uDynUvScale.value.toArray(), [1, 1]);
  composer.passes.splice(4, 1);
  dyn.syncForFrame(composer.passes);
  assert.deepEqual(sceneTarget.viewport.toArray(), [0, 0, reducedW, reducedH], 'dynamic viewport restored');
  assert.ok(dyn.uniforms.uDynUvScale.value.x < 1);
  assert.equal(reallocs, 0, 'external pass fallback triggers zero reallocations');

  // Dispose test resources.
  for (const r of [...trackedTargets, smaa, gtao, bloom, sunShafts, lensFlare, taa, lateFx.copyMaterial, lateFx.copyQuad,
    sceneAA.copyMaterial, sceneAA.copyQuad, aerial, grade, emaMat, studioPass]) r.dispose();
}

// 3. FSR1 EASU / RCAS / Linear patcher & uniform sync across sub-rectangles.
{
  const easu = new THREE.ShaderMaterial({
    vertexShader: CopyShader.vertexShader,
    fragmentShader: easuFrag,
    uniforms: { tDiffuse: { value: null }, uInputSize: { value: new THREE.Vector2(1, 1) }, uOutputSize: { value: new THREE.Vector2(1920, 1080) } },
  });
  const rcas = new THREE.ShaderMaterial({
    vertexShader: CopyShader.vertexShader,
    fragmentShader: rcasFrag,
    uniforms: { tDiffuse: { value: null }, uTexelDelta: { value: new THREE.Vector2(1, 1) }, uSharpness: { value: 0.12 } },
  });
  const linear = new THREE.ShaderMaterial({
    vertexShader: CopyShader.vertexShader,
    fragmentShader: CopyShader.fragmentShader,
    uniforms: THREE.UniformsUtils.clone(CopyShader.uniforms),
  });
  patchFsrUpscalePass(easu, rcas, linear);
  patchFsrUpscalePass(easu, rcas, linear); // idempotent
  assertBalancedDelimiters(easu.fragmentShader, 'FSR.EASU');
  assertBalancedDelimiters(rcas.fragmentShader, 'FSR.RCAS');
  assertBalancedDelimiters(linear.fragmentShader, 'FSR.Linear');
  assert.ok(easu.fragmentShader.includes('uInputTextureSize.xyxy'));
  assert.ok(easu.fragmentShader.includes('vec2 ip = vUv * uOutputSize - vec2( 0.5 );'));
  assert.ok(!easu.fragmentShader.includes('gl_FragCoord.xy'), 'split-screen safe EASU coordinate');
  assert.equal((easu.fragmentShader.match(/fsrSample\(/g) ?? []).length, 13, '1 declaration + 12 taps');
  assert.ok(!easu.fragmentShader.includes('return fsrSample('), 'fsrSample must not recurse');
  assert.ok(easu.fragmentShader.includes('return texture2D( tDiffuse, clamp( uv, vec2( 0.0 ), uUvMax ) );'), 'fsrSample wraps texture2D');
  assert.equal((rcas.fragmentShader.match(/rcasSample\(/g) ?? []).length, 6, '1 declaration + 5 taps');
  assert.ok(!rcas.fragmentShader.includes('return rcasSample('), 'rcasSample must not recurse');
  assert.ok(rcas.fragmentShader.includes('return texture2D( tDiffuse, clamp( uv, vec2( 0.0 ), uUvMax ) );'), 'rcasSample wraps texture2D');

  // Sub-rect with intermediate (easu+rcas): EASU reads sub-rect, RCAS reads full intermediate.
  syncFsrViewportUniforms(easu, rcas, linear, 1920, 1080, 1286, 723, true);
  assert.deepEqual(easu.uniforms.uInputTextureSize.value.toArray(), [1920, 1080]);
  assert.ok(Math.abs(easu.uniforms.uUvMax.value.x - (1285.5 / 1920)) < 1e-12);
  assert.deepEqual(rcas.uniforms.uUvScale.value.toArray(), [1, 1]);
  assert.deepEqual(rcas.uniforms.uUvMax.value.toArray(), [1, 1]);
  assert.ok(Math.abs(linear.uniforms.uUvScale.value.x - (1286 / 1920)) < 1e-12);

  // Native RCAS without intermediate: RCAS reads sub-rect directly from readBuffer.
  syncFsrViewportUniforms(easu, rcas, linear, 1920, 1080, 1286, 723, false);
  assert.ok(Math.abs(rcas.uniforms.uUvScale.value.x - (1286 / 1920)) < 1e-12);
  assert.ok(Math.abs(rcas.uniforms.uUvMax.value.y - (722.5 / 1080)) < 1e-12);

  easu.dispose(); rcas.dispose(); linear.dispose();
}

// 4. Verify FsrUpscalePass in post.ts strips and preserves clean viewport-aware logic.
assert.match(postSource, /patchFsrUpscalePass\(this\.easuMaterial, this\.rcasMaterial, this\.copyMaterial\);/);
assert.match(postSource, /syncFsrViewportUniforms\(this\.easuMaterial, this\.rcasMaterial, this\.copyMaterial, bufW, bufH, inW, inH, upscale\);/);
assert.doesNotMatch(stripTypeScriptTypes(sourceBetween('  function applySize(', '\n  function applyAdaptiveQualityAction(')), /composer\.setPixelRatio\(renderScale\)/,
  'applySize passes cappedRatio, never dynamic renderScale, to composer.setPixelRatio');

console.log('dynamicViewportScale.selftest: pure math, shader patchers, zero-reallocation sweep, lazy SMAA, external fallback and FSR1 sub-rect sync PASS');

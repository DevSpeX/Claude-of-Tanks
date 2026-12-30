/**
 * dynamicViewportScale.ts — zero-reallocation dynamic resolution for the post chain.
 *
 * All offscreen render targets stay allocated at the preset ceiling (`cappedPixelRatio`).
 * Stepping `dynScale` updates each target's `.viewport` rectangle and shared UV-subrectangle
 * uniforms across the post chain instead of calling `composer.setPixelRatio(renderScale)` and
 * reallocating every HalfFloat target, DepthTexture, bloom mip, SMAA buffer, and TAA history.
 *
 * `scissorTest` remains `false` on every offscreen target so `resolvedDepthCopy.ts` keeps its
 * `gl.blitFramebuffer` depth copy path and Three's MSAA resolve stays intact. `clear()` cleans
 * the unused outer strip whenever the active viewport shrinks, and patched samplers clamp UVs
 * to the active texel centers so the unused strip never bleeds inward.
 */
import * as THREE from 'three';
import type { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import type { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import type { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import type { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import type { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

export interface DynamicViewportRect {
  readonly fullW: number;
  readonly fullH: number;
  readonly activeW: number;
  readonly activeH: number;
  readonly uvScaleX: number;
  readonly uvScaleY: number;
  readonly uvMaxX: number;
  readonly uvMaxY: number;
}

/**
 * Pure geometry for the active dynamic-resolution sub-rectangle inside a full-size target.
 * At `renderRatio >= cappedRatio` every factor is exact identity `(1, 1)`.
 */
export function computeDynamicViewport(
  cssW: number,
  cssH: number,
  cappedRatio: number,
  renderRatio: number,
): DynamicViewportRect {
  const fullW = Math.max(1, Math.floor(cssW * cappedRatio));
  const fullH = Math.max(1, Math.floor(cssH * cappedRatio));
  const isFull = renderRatio >= cappedRatio - 1e-6;
  const activeW = isFull ? fullW : Math.max(1, Math.min(fullW, Math.floor(cssW * renderRatio)));
  const activeH = isFull ? fullH : Math.max(1, Math.min(fullH, Math.floor(cssH * renderRatio)));
  const uvScaleX = activeW / fullW;
  const uvScaleY = activeH / fullH;
  const uvMaxX = activeW >= fullW ? 1 : Math.max(0, (activeW - 0.5) / fullW);
  const uvMaxY = activeH >= fullH ? 1 : Math.max(0, (activeH - 0.5) / fullH);
  return { fullW, fullH, activeW, activeH, uvScaleX, uvScaleY, uvMaxX, uvMaxY };
}

export interface DynamicViewportUniforms {
  readonly uDynUvScale: THREE.IUniform<THREE.Vector2>;
  readonly uDynUvMax: THREE.IUniform<THREE.Vector2>;
  readonly uDynActiveSize: THREE.IUniform<THREE.Vector2>;
  readonly uAoUvScale: THREE.IUniform<THREE.Vector2>;
  readonly uAoUvMax: THREE.IUniform<THREE.Vector2>;
}

function createDynamicViewportUniforms(): DynamicViewportUniforms {
  return {
    uDynUvScale: { value: new THREE.Vector2(1, 1) },
    uDynUvMax: { value: new THREE.Vector2(1, 1) },
    uDynActiveSize: { value: new THREE.Vector2(1, 1) },
    uAoUvScale: { value: new THREE.Vector2(1, 1) },
    uAoUvMax: { value: new THREE.Vector2(1, 1) },
  };
}

interface SamplerPatchSpec {
  readonly name: string;
  readonly scaleKey: 'uDynUvScale' | 'uAoUvScale';
  readonly maxKey: 'uDynUvMax' | 'uAoUvMax';
}

const PATCH_FLAG = '__cotDynViewportPatched';

function markPatched(material: THREE.ShaderMaterial): boolean {
  if (material.userData[PATCH_FLAG]) return true;
  material.userData[PATCH_FLAG] = true;
  return false;
}

function requireReplace(source: string, search: string | RegExp, replacement: string, label: string): string {
  const next = source.replace(search, replacement);
  if (next === source) throw new Error(`dynamicViewportScale: anchor not found for ${label}`);
  return next;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Patch 2-argument `texture2D(<sampler>, <uv>)` calls in a material's fragment shader
 * so normalized screen UVs `[0, 1]` sample strictly within the active sub-rectangle.
 */
function patchFragmentSamplers(
  material: THREE.ShaderMaterial,
  specs: readonly SamplerPatchSpec[],
  uniforms: DynamicViewportUniforms,
  label: string,
): void {
  if (markPatched(material)) return;
  let frag = material.fragmentShader;
  const declaredUniforms = new Set<string>();
  for (const spec of specs) {
    const declRe = new RegExp(
      `uniform\\s+(?:(?:highp|mediump|lowp)\\s+)?sampler2D\\s+[^;]*\\b${escapeRegExp(spec.name)}\\b[^;]*;`,
    );
    const declMatch = frag.match(declRe);
    if (!declMatch) throw new Error(`dynamicViewportScale: sampler uniform ${spec.name} not found in ${label}`);
    const helperLines: string[] = [];
    if (!declaredUniforms.has(spec.scaleKey) && !new RegExp(`\\buniform\\s+vec2\\s+${spec.scaleKey}\\b`).test(frag)) {
      helperLines.push(`uniform vec2 ${spec.scaleKey};`);
      declaredUniforms.add(spec.scaleKey);
    }
    if (!declaredUniforms.has(spec.maxKey) && !new RegExp(`\\buniform\\s+vec2\\s+${spec.maxKey}\\b`).test(frag)) {
      helperLines.push(`uniform vec2 ${spec.maxKey};`);
      declaredUniforms.add(spec.maxKey);
    }
    const fnName = `_cotDynSample_${spec.name}`;
    helperLines.push(
      `vec4 ${fnName}( vec2 uv ) { return texture2D( ${spec.name}, clamp( uv * ${spec.scaleKey}, vec2( 0.0 ), ${spec.maxKey} ) ); }`,
    );
    const callRe = new RegExp(`\\btexture2D\\s*\\(\\s*${escapeRegExp(spec.name)}\\s*,`, 'g');
    const replaced = frag.replace(callRe, `${fnName}(`);
    if (replaced === frag) throw new Error(`dynamicViewportScale: texture2D(${spec.name}, ...) not found in ${label}`);
    const insertAt = replaced.indexOf(declMatch[0]);
    if (insertAt < 0) throw new Error(`dynamicViewportScale: re-insertion anchor lost for ${spec.name} in ${label}`);
    const endAt = insertAt + declMatch[0].length;
    frag = `${replaced.slice(0, endAt)}\n${helperLines.join('\n')}${replaced.slice(endAt)}`;
    material.uniforms[spec.scaleKey] = uniforms[spec.scaleKey];
    material.uniforms[spec.maxKey] = uniforms[spec.maxKey];
  }
  material.fragmentShader = frag;
  material.needsUpdate = true;
}

type GtaoLike = GTAOPass & {
  gtaoRenderTarget: THREE.WebGLRenderTarget;
  pdRenderTarget: THREE.WebGLRenderTarget;
  gtaoMaterial: THREE.ShaderMaterial;
  pdMaterial: THREE.ShaderMaterial;
  copyMaterial: THREE.ShaderMaterial;
  blendMaterial: THREE.ShaderMaterial;
};

function patchGtaoPass(gtao: GtaoLike, uniforms: DynamicViewportUniforms): void {
  const gtaoMat = gtao.gtaoMaterial;
  if (!markPatched(gtaoMat)) {
    let frag = gtaoMat.fragmentShader;
    frag = requireReplace(
      frag,
      'varying vec2 vUv;',
      'varying vec2 vUv;\n\t\tuniform vec2 uDynUvScale;\n\t\tuniform vec2 uDynUvMax;\n\t\tuniform vec2 uDynActiveSize;',
      'GTAO gtaoMaterial vUv',
    );
    frag = requireReplace(
      frag,
      'return textureLod(tDepth, uv.xy, 0.0).DEPTH_SWIZZLING;',
      'return textureLod(tDepth, clamp(uv.xy * uDynUvScale, vec2(0.0), uDynUvMax), 0.0).DEPTH_SWIZZLING;',
      'GTAO gtaoMaterial textureLod(tDepth)',
    );
    frag = requireReplace(
      frag,
      'return texelFetch(tDepth, uv.xy, 0).DEPTH_SWIZZLING;',
      'return texelFetch(tDepth, clamp(uv.xy, ivec2(0), max(ivec2(uDynActiveSize) - ivec2(1), ivec2(0))), 0).DEPTH_SWIZZLING;',
      'GTAO gtaoMaterial texelFetch(tDepth)',
    );
    frag = requireReplace(
      frag,
      'vec2 size = vec2(textureSize(tDepth, 0));',
      'vec2 size = uDynActiveSize;',
      'GTAO gtaoMaterial textureSize(tDepth)',
    );
    gtaoMat.uniforms.uDynUvScale = uniforms.uDynUvScale;
    gtaoMat.uniforms.uDynUvMax = uniforms.uDynUvMax;
    gtaoMat.uniforms.uDynActiveSize = uniforms.uDynActiveSize;
    gtaoMat.fragmentShader = frag;
    gtaoMat.needsUpdate = true;
  }

  const pdMat = gtao.pdMaterial;
  if (!markPatched(pdMat)) {
    let frag = pdMat.fragmentShader;
    frag = requireReplace(
      frag,
      'varying vec2 vUv;',
      'varying vec2 vUv;\n\t\tuniform vec2 uDynUvScale;\n\t\tuniform vec2 uDynUvMax;\n\t\tuniform vec2 uDynActiveSize;\n\t\tuniform vec2 uAoUvScale;\n\t\tuniform vec2 uAoUvMax;',
      'GTAO pdMaterial vUv',
    );
    frag = requireReplace(
      frag,
      'return textureLod(tDepth, uv.xy, 0.0).r;',
      'return textureLod(tDepth, clamp(uv.xy * uDynUvScale, vec2(0.0), uDynUvMax), 0.0).r;',
      'GTAO pdMaterial textureLod(tDepth).r',
    );
    frag = requireReplace(
      frag,
      'return textureLod(tDepth, uv.xy, 0.0).a;',
      'return textureLod(tDepth, clamp(uv.xy * uDynUvScale, vec2(0.0), uDynUvMax), 0.0).a;',
      'GTAO pdMaterial textureLod(tDepth).a',
    );
    frag = requireReplace(
      frag,
      'return texelFetch(tDepth, uv.xy, 0).r;',
      'return texelFetch(tDepth, clamp(uv.xy, ivec2(0), max(ivec2(uDynActiveSize) - ivec2(1), ivec2(0))), 0).r;',
      'GTAO pdMaterial texelFetch(tDepth).r',
    );
    frag = requireReplace(
      frag,
      'return texelFetch(tDepth, uv.xy, 0).a;',
      'return texelFetch(tDepth, clamp(uv.xy, ivec2(0), max(ivec2(uDynActiveSize) - ivec2(1), ivec2(0))), 0).a;',
      'GTAO pdMaterial texelFetch(tDepth).a',
    );
    frag = requireReplace(
      frag,
      'vec2 size = vec2(textureSize(tDepth, 0));',
      'vec2 size = uDynActiveSize;',
      'GTAO pdMaterial textureSize(tDepth)',
    );
    frag = requireReplace(
      frag,
      'textureLod(tDiffuse, sampleUv, 0.0)',
      'textureLod(tDiffuse, clamp(sampleUv * uAoUvScale, vec2(0.0), uAoUvMax), 0.0)',
      'GTAO pdMaterial textureLod(tDiffuse, sampleUv)',
    );
    frag = requireReplace(
      frag,
      'textureLod(tDiffuse, vUv, 0.0)',
      'textureLod(tDiffuse, clamp(vUv * uAoUvScale, vec2(0.0), uAoUvMax), 0.0)',
      'GTAO pdMaterial textureLod(tDiffuse, vUv)',
    );
    pdMat.uniforms.uDynUvScale = uniforms.uDynUvScale;
    pdMat.uniforms.uDynUvMax = uniforms.uDynUvMax;
    pdMat.uniforms.uDynActiveSize = uniforms.uDynActiveSize;
    pdMat.uniforms.uAoUvScale = uniforms.uAoUvScale;
    pdMat.uniforms.uAoUvMax = uniforms.uAoUvMax;
    pdMat.fragmentShader = frag;
    pdMat.needsUpdate = true;
  }

  patchFragmentSamplers(
    gtao.copyMaterial,
    [{ name: 'tDiffuse', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
    uniforms,
    'GTAO copyMaterial',
  );
  patchFragmentSamplers(
    gtao.blendMaterial,
    [{ name: 'tDiffuse', scaleKey: 'uAoUvScale', maxKey: 'uAoUvMax' }],
    uniforms,
    'GTAO blendMaterial',
  );
}

type SmaaLike = SMAAPass & {
  _materialEdges?: THREE.ShaderMaterial;
  _materialWeights?: THREE.ShaderMaterial;
  _materialBlend?: THREE.ShaderMaterial;
  _edgesRT?: THREE.WebGLRenderTarget;
  _weightsRT?: THREE.WebGLRenderTarget;
};

function patchSmaaVertexUv(material: THREE.ShaderMaterial, uniforms: DynamicViewportUniforms, label: string): void {
  let vert = material.vertexShader;
  vert = requireReplace(
    vert,
    'uniform vec2 resolution;',
    'uniform vec2 resolution;\n\t\tuniform vec2 uDynUvScale;',
    `${label} VS resolution`,
  );
  vert = requireReplace(vert, 'vUv = uv;', 'vUv = uv * uDynUvScale;', `${label} VS vUv`);
  material.vertexShader = vert;
  material.uniforms.uDynUvScale = uniforms.uDynUvScale;
}

function patchSmaaPass(smaa: SmaaLike, uniforms: DynamicViewportUniforms): void {
  const edges = smaa._materialEdges;
  if (edges && !markPatched(edges)) {
    patchSmaaVertexUv(edges, uniforms, 'SMAA edges');
    let frag = edges.fragmentShader;
    frag = requireReplace(
      frag,
      'vec4 SMAAColorEdgeDetectionPS',
      'uniform vec2 uDynUvMax;\n\t\tvec4 _cotSmaaSample( sampler2D tex, vec2 uv ) { return texture2D( tex, clamp( uv, vec2( 0.0 ), uDynUvMax ) ); }\n\n\t\tvec4 SMAAColorEdgeDetectionPS',
      'SMAA edges FS anchor',
    );
    frag = requireReplace(frag, /texture2D\(\s*colorTex\s*,/g, '_cotSmaaSample( colorTex,', 'SMAA edges FS colorTex');
    edges.fragmentShader = frag;
    edges.uniforms.uDynUvMax = uniforms.uDynUvMax;
    edges.needsUpdate = true;
  }

  const weights = smaa._materialWeights;
  if (weights && !markPatched(weights)) {
    patchSmaaVertexUv(weights, uniforms, 'SMAA weights');
    let frag = weights.fragmentShader;
    frag = requireReplace(
      frag,
      '#define SMAASampleLevelZeroOffset( tex, coord, offset ) texture2D( tex, coord + float( offset ) * resolution, 0.0 )',
      'uniform vec2 uDynUvMax;\n\t\tvec4 _cotSmaaEdges( sampler2D tex, vec2 uv ) { return any( greaterThan( uv, uDynUvMax ) ) ? vec4( 0.0 ) : texture2D( tex, uv ); }\n\t\tvec4 _cotSmaaEdges0( sampler2D tex, vec2 uv, float lod ) { return any( greaterThan( uv, uDynUvMax ) ) ? vec4( 0.0 ) : texture2D( tex, uv, lod ); }\n\t\t#define SMAASampleLevelZeroOffset( tex, coord, offset ) _cotSmaaEdges0( tex, coord + float( offset ) * resolution, 0.0 )',
      'SMAA weights FS macro',
    );
    // 2-argument fetch first, then the remaining 3-argument level-0 fetches.
    frag = requireReplace(
      frag,
      /texture2D\(\s*edgesTex\s*,\s*texcoord\s*\)/g,
      '_cotSmaaEdges( edgesTex, texcoord )',
      'SMAA weights FS edgesTex 2-arg',
    );
    frag = requireReplace(
      frag,
      /texture2D\(\s*edgesTex\s*,/g,
      '_cotSmaaEdges0( edgesTex,',
      'SMAA weights FS edgesTex 3-arg',
    );
    weights.fragmentShader = frag;
    weights.uniforms.uDynUvMax = uniforms.uDynUvMax;
    weights.needsUpdate = true;
  }

  const blend = smaa._materialBlend;
  if (blend && !markPatched(blend)) {
    patchSmaaVertexUv(blend, uniforms, 'SMAA blend');
    let frag = blend.fragmentShader;
    frag = requireReplace(
      frag,
      'vec4 SMAANeighborhoodBlendingPS',
      'uniform vec2 uDynUvMax;\n\t\tvec4 _cotSmaaSample0( sampler2D tex, vec2 uv, float lod ) { return texture2D( tex, clamp( uv, vec2( 0.0 ), uDynUvMax ), lod ); }\n\t\tvec4 _cotSmaaWeights( sampler2D tex, vec2 uv ) { return any( greaterThan( uv, uDynUvMax ) ) ? vec4( 0.0 ) : texture2D( tex, uv ); }\n\n\t\tvec4 SMAANeighborhoodBlendingPS',
      'SMAA blend FS anchor',
    );
    frag = requireReplace(frag, /texture2D\(\s*colorTex\s*,/g, '_cotSmaaSample0( colorTex,', 'SMAA blend FS colorTex');
    frag = requireReplace(frag, /texture2D\(\s*blendTex\s*,/g, '_cotSmaaWeights( blendTex,', 'SMAA blend FS blendTex');
    blend.fragmentShader = frag;
    blend.uniforms.uDynUvMax = uniforms.uDynUvMax;
    blend.needsUpdate = true;
  }
}

/**
 * Patch FSR1 EASU, FSR1 RCAS, and the linear fallback copy material so they read
 * strictly from the active `(inW, inH)` sub-rectangle of a `(bufW, bufH)` buffer.
 */
export function patchFsrUpscalePass(
  easuMaterial: THREE.ShaderMaterial,
  rcasMaterial: THREE.ShaderMaterial,
  copyMaterial: THREE.ShaderMaterial,
): void {
  if (!markPatched(easuMaterial)) {
    easuMaterial.uniforms.uInputTextureSize = { value: new THREE.Vector2(1, 1) };
    easuMaterial.uniforms.uUvMax = { value: new THREE.Vector2(1, 1) };
    let frag = easuMaterial.fragmentShader;
    frag = requireReplace(frag, /texture2D\(\s*tDiffuse\s*,/g, 'fsrSample(', 'FSR EASU taps');
    frag = requireReplace(
      frag,
      'uniform vec2 uOutputSize;',
      'uniform vec2 uOutputSize;\n  uniform vec2 uInputTextureSize;\n  uniform vec2 uUvMax;\n  vec4 fsrSample( vec2 uv ) { return texture2D( tDiffuse, clamp( uv, vec2( 0.0 ), uUvMax ) ); }',
      'FSR EASU uniforms',
    );
    frag = requireReplace(
      frag,
      /c1 = vec4\( 1\.0, 1\.0, 1\.0, -1\.0 \) \/ uInputSize\.xyxy;\s*c2 = vec4\( -1\.0, 2\.0, 1\.0, 2\.0 \) \/ uInputSize\.xyxy;\s*c3 = vec4\( 0\.0, 4\.0, 0\.0, 0\.0 \) \/ uInputSize\.xyxy;/,
      'c1 = vec4( 1.0, 1.0, 1.0, -1.0 ) / uInputTextureSize.xyxy;\n    c2 = vec4( -1.0, 2.0, 1.0, 2.0 ) / uInputTextureSize.xyxy;\n    c3 = vec4( 0.0, 4.0, 0.0, 0.0 ) / uInputTextureSize.xyxy;',
      'FSR EASU fsrCon',
    );
    frag = requireReplace(
      frag,
      'vec2 ip = gl_FragCoord.xy - vec2( 0.5 );',
      'vec2 ip = vUv * uOutputSize - vec2( 0.5 );',
      'FSR EASU ip',
    );
    easuMaterial.fragmentShader = frag;
    easuMaterial.needsUpdate = true;
  }

  if (!markPatched(rcasMaterial)) {
    rcasMaterial.uniforms.uUvScale = { value: new THREE.Vector2(1, 1) };
    rcasMaterial.uniforms.uUvMax = { value: new THREE.Vector2(1, 1) };
    let frag = rcasMaterial.fragmentShader;
    frag = requireReplace(
      frag,
      'vec3 c = texture2D( tDiffuse, vUv ).rgb;',
      'vec2 rUv = vUv * uUvScale;\n    vec3 c = rcasSample( rUv ).rgb;',
      'FSR RCAS center tap',
    );
    frag = requireReplace(
      frag,
      /texture2D\(\s*tDiffuse\s*,\s*vUv\s*\+/g,
      'rcasSample( rUv +',
      'FSR RCAS neighbor taps',
    );
    frag = requireReplace(
      frag,
      'uniform float uSharpness;',
      'uniform float uSharpness;\n  uniform vec2 uUvScale;\n  uniform vec2 uUvMax;\n  vec4 rcasSample( vec2 uv ) { return texture2D( tDiffuse, clamp( uv, vec2( 0.0 ), uUvMax ) ); }',
      'FSR RCAS uniforms',
    );
    rcasMaterial.fragmentShader = frag;
    rcasMaterial.needsUpdate = true;
  }

  if (!markPatched(copyMaterial)) {
    copyMaterial.uniforms.uUvScale = { value: new THREE.Vector2(1, 1) };
    copyMaterial.uniforms.uUvMax = { value: new THREE.Vector2(1, 1) };
    let frag = copyMaterial.fragmentShader;
    frag = requireReplace(
      frag,
      'uniform sampler2D tDiffuse;',
      'uniform sampler2D tDiffuse;\nuniform vec2 uUvScale;\nuniform vec2 uUvMax;',
      'FSR linear copy uniforms',
    );
    frag = requireReplace(
      frag,
      /texture2D\(\s*tDiffuse\s*,\s*vUv\s*\)/g,
      'texture2D( tDiffuse, clamp( vUv * uUvScale, vec2( 0.0 ), uUvMax ) )',
      'FSR linear copy sample',
    );
    copyMaterial.fragmentShader = frag;
    copyMaterial.needsUpdate = true;
  }
}

/** Update FSR1 / linear fallback UV-subrectangle uniforms without allocation. */
export function syncFsrViewportUniforms(
  easuMaterial: THREE.ShaderMaterial,
  rcasMaterial: THREE.ShaderMaterial,
  copyMaterial: THREE.ShaderMaterial,
  bufW: number,
  bufH: number,
  inW: number,
  inH: number,
  rcasUsesIntermediate: boolean,
): void {
  const safeBufW = Math.max(1, bufW);
  const safeBufH = Math.max(1, bufH);
  const safeInW = Math.max(1, Math.min(safeBufW, inW));
  const safeInH = Math.max(1, Math.min(safeBufH, inH));
  const uvScaleX = safeInW / safeBufW;
  const uvScaleY = safeInH / safeBufH;
  const uvMaxX = safeInW >= safeBufW ? 1 : Math.max(0, (safeInW - 0.5) / safeBufW);
  const uvMaxY = safeInH >= safeBufH ? 1 : Math.max(0, (safeInH - 0.5) / safeBufH);

  (easuMaterial.uniforms.uInputTextureSize.value as THREE.Vector2).set(safeBufW, safeBufH);
  (easuMaterial.uniforms.uUvMax.value as THREE.Vector2).set(uvMaxX, uvMaxY);

  if (rcasUsesIntermediate) {
    (rcasMaterial.uniforms.uUvScale.value as THREE.Vector2).set(1, 1);
    (rcasMaterial.uniforms.uUvMax.value as THREE.Vector2).set(1, 1);
  } else {
    (rcasMaterial.uniforms.uUvScale.value as THREE.Vector2).set(uvScaleX, uvScaleY);
    (rcasMaterial.uniforms.uUvMax.value as THREE.Vector2).set(uvMaxX, uvMaxY);
  }

  (copyMaterial.uniforms.uUvScale.value as THREE.Vector2).set(uvScaleX, uvScaleY);
  (copyMaterial.uniforms.uUvMax.value as THREE.Vector2).set(uvMaxX, uvMaxY);
}

interface DynamicViewportOptions {
  composer: EffectComposer;
  sceneAA: Pass & { sceneTarget: THREE.WebGLRenderTarget; copyMaterial: THREE.ShaderMaterial };
  aerial: ShaderPass;
  gtao: GtaoLike;
  emaMat: THREE.ShaderMaterial | { uniforms: { uTexel: { value: THREE.Vector2 } } };
  emaTargets: readonly THREE.WebGLRenderTarget[];
  lateFx: Pass & { target: THREE.WebGLRenderTarget; copyMaterial: THREE.ShaderMaterial };
  taa: Pass & {
    material?: THREE.ShaderMaterial;
    copyMaterial?: THREE.ShaderMaterial;
    setActiveViewport?: (w: number, h: number) => void;
    resetHistory?: () => void;
  };
  bloom: UnrealBloomPass;
  sunShafts: Pass & { maskMaterial?: THREE.ShaderMaterial };
  lensFlare: Pass & { visMaterial?: THREE.ShaderMaterial };
  grade: Pass & { material?: THREE.ShaderMaterial };
  smaaSlot: Pass;
  upscaler: Pass & { setInputViewport?: (w: number, h: number) => void };
  resetTemporalAoHistory: () => void;
}

export interface DynamicViewportController {
  readonly uniforms: DynamicViewportUniforms;
  attachSmaa(smaa: SmaaLike): void;
  apply(cssW: number, cssH: number, cappedRatio: number, renderRatio: number): DynamicViewportRect;
  syncForFrame(passes: readonly Pass[]): void;
}

function setTargetViewport(target: THREE.WebGLRenderTarget | undefined, w: number, h: number): void {
  if (!target) return;
  const vp = target.viewport;
  if (vp.x !== 0 || vp.y !== 0 || vp.z !== w || vp.w !== h) vp.set(0, 0, w, h);
}

export function createDynamicViewportScale(opts: DynamicViewportOptions): DynamicViewportController {
  const uniforms = createDynamicViewportUniforms();
  const {
    composer, sceneAA, aerial, gtao, emaMat, emaTargets, lateFx, taa, bloom,
    sunShafts, lensFlare, grade, smaaSlot, upscaler, resetTemporalAoHistory,
  } = opts;

  patchFragmentSamplers(
    sceneAA.copyMaterial,
    [{ name: 'tDiffuse', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
    uniforms,
    'SceneAAPass.copyMaterial',
  );
  patchFragmentSamplers(
    aerial.material,
    [
      { name: 'tDiffuse', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' },
      { name: 'tDepth', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' },
    ],
    uniforms,
    'SceneAerialPass.material',
  );
  patchGtaoPass(gtao, uniforms);
  if (emaMat instanceof THREE.ShaderMaterial) {
    patchFragmentSamplers(
      emaMat,
      [
        { name: 'tNow', scaleKey: 'uAoUvScale', maxKey: 'uAoUvMax' },
        { name: 'tPrev', scaleKey: 'uAoUvScale', maxKey: 'uAoUvMax' },
        { name: 'tDepth', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' },
      ],
      uniforms,
      'GTAO emaMat',
    );
  }
  patchFragmentSamplers(
    lateFx.copyMaterial,
    [{ name: 'tDiffuse', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
    uniforms,
    'LateFxPass.copyMaterial',
  );
  if (taa.material) {
    patchFragmentSamplers(
      taa.material,
      [
        { name: 'tNow', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' },
        { name: 'tHistory', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' },
        { name: 'tDepth', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' },
      ],
      uniforms,
      'TemporalAAPass.material',
    );
  }
  if (taa.copyMaterial) {
    patchFragmentSamplers(
      taa.copyMaterial,
      [{ name: 'tDiffuse', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
      uniforms,
      'TemporalAAPass.copyMaterial',
    );
  }
  patchFragmentSamplers(
    bloom.materialHighPassFilter,
    [{ name: 'tDiffuse', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
    uniforms,
    'UnrealBloomPass.materialHighPassFilter',
  );
  if (sunShafts.maskMaterial) {
    patchFragmentSamplers(
      sunShafts.maskMaterial,
      [{ name: 'tDepth', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
      uniforms,
      'SunShaftsPass.maskMaterial',
    );
  }
  if (lensFlare.visMaterial) {
    patchFragmentSamplers(
      lensFlare.visMaterial,
      [{ name: 'tDepth', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
      uniforms,
      'LensFlarePass.visMaterial',
    );
  }
  if (grade.material) {
    patchFragmentSamplers(
      grade.material,
      [{ name: 'tDiffuse', scaleKey: 'uDynUvScale', maxKey: 'uDynUvMax' }],
      uniforms,
      'OutputGradePass.material',
    );
  }

  const canonicalPasses = new Set<Pass>([
    sceneAA, aerial, gtao, lateFx, taa, bloom, sunShafts, lensFlare, grade, smaaSlot, upscaler,
  ]);
  const smaaTargets: THREE.WebGLRenderTarget[] = [];

  let fullW = Math.max(1, composer.renderTarget1.width);
  let fullH = Math.max(1, composer.renderTarget1.height);
  let activeW = fullW;
  let activeH = fullH;
  let prevActiveW = 0;
  let prevActiveH = 0;
  let lastAppliedW = 0;
  let lastAppliedH = 0;

  function applyRect(targetW: number, targetH: number, backingW: number, backingH: number): void {
    const safeFullW = Math.max(1, backingW);
    const safeFullH = Math.max(1, backingH);
    const safeW = Math.max(1, Math.min(safeFullW, targetW));
    const safeH = Math.max(1, Math.min(safeFullH, targetH));

    setTargetViewport(composer.renderTarget1, safeW, safeH);
    setTargetViewport(composer.renderTarget2, safeW, safeH);
    setTargetViewport(sceneAA.sceneTarget, safeW, safeH);
    setTargetViewport(lateFx.target, safeW, safeH);
    for (let i = 0; i < smaaTargets.length; i++) setTargetViewport(smaaTargets[i], safeW, safeH);
    taa.setActiveViewport?.(safeW, safeH);

    const uvScaleX = safeW / safeFullW;
    const uvScaleY = safeH / safeFullH;
    const uvMaxX = safeW >= safeFullW ? 1 : Math.max(0, (safeW - 0.5) / safeFullW);
    const uvMaxY = safeH >= safeFullH ? 1 : Math.max(0, (safeH - 0.5) / safeFullH);

    uniforms.uDynUvScale.value.set(uvScaleX, uvScaleY);
    uniforms.uDynUvMax.value.set(uvMaxX, uvMaxY);
    uniforms.uDynActiveSize.value.set(safeW, safeH);

    const aoFullW = Math.max(1, gtao.gtaoRenderTarget.width);
    const aoFullH = Math.max(1, gtao.gtaoRenderTarget.height);
    const isFull = safeW >= safeFullW && safeH >= safeFullH;
    const aoActiveW = isFull ? aoFullW : Math.max(1, Math.min(aoFullW, Math.round(aoFullW * uvScaleX)));
    const aoActiveH = isFull ? aoFullH : Math.max(1, Math.min(aoFullH, Math.round(aoFullH * uvScaleY)));

    setTargetViewport(gtao.gtaoRenderTarget, aoActiveW, aoActiveH);
    setTargetViewport(gtao.pdRenderTarget, aoActiveW, aoActiveH);
    for (let i = 0; i < emaTargets.length; i++) setTargetViewport(emaTargets[i], aoActiveW, aoActiveH);

    const aoUvScaleX = aoActiveW / aoFullW;
    const aoUvScaleY = aoActiveH / aoFullH;
    const aoUvMaxX = aoActiveW >= aoFullW ? 1 : Math.max(0, (aoActiveW - 0.5) / aoFullW);
    const aoUvMaxY = aoActiveH >= aoFullH ? 1 : Math.max(0, (aoActiveH - 0.5) / aoFullH);
    uniforms.uAoUvScale.value.set(aoUvScaleX, aoUvScaleY);
    uniforms.uAoUvMax.value.set(aoUvMaxX, aoUvMaxY);

    (gtao.gtaoMaterial.uniforms.resolution.value as THREE.Vector2).set(aoActiveW, aoActiveH);
    (gtao.pdMaterial.uniforms.resolution.value as THREE.Vector2).set(aoActiveW, aoActiveH);
    emaMat.uniforms.uTexel.value.set(1 / aoActiveW, 1 / aoActiveH);

    (aerial.uniforms.uInvSize.value as THREE.Vector2).set(1 / safeW, 1 / safeH);
    upscaler.setInputViewport?.(safeW, safeH);

    lastAppliedW = safeW;
    lastAppliedH = safeH;
  }

  return {
    uniforms,

    attachSmaa(smaa: SmaaLike): void {
      patchSmaaPass(smaa, uniforms);
      canonicalPasses.add(smaa);
      if (smaa._edgesRT && !smaaTargets.includes(smaa._edgesRT)) smaaTargets.push(smaa._edgesRT);
      if (smaa._weightsRT && !smaaTargets.includes(smaa._weightsRT)) smaaTargets.push(smaa._weightsRT);
      const targetW = lastAppliedW > 0 ? lastAppliedW : activeW;
      const targetH = lastAppliedH > 0 ? lastAppliedH : activeH;
      for (let i = 0; i < smaaTargets.length; i++) setTargetViewport(smaaTargets[i], targetW, targetH);
    },

    apply(cssW: number, cssH: number, cappedRatio: number, renderRatio: number): DynamicViewportRect {
      const rect = computeDynamicViewport(cssW, cssH, cappedRatio, renderRatio);
      fullW = Math.max(1, composer.renderTarget1.width);
      fullH = Math.max(1, composer.renderTarget1.height);
      activeW = Math.max(1, Math.min(fullW, rect.activeW));
      activeH = Math.max(1, Math.min(fullH, rect.activeH));
      applyRect(activeW, activeH, fullW, fullH);
      if (prevActiveW > 0 && (prevActiveW !== activeW || prevActiveH !== activeH)) {
        resetTemporalAoHistory();
        taa.resetHistory?.();
      }
      prevActiveW = activeW;
      prevActiveH = activeH;
      return {
        ...rect,
        fullW,
        fullH,
        activeW,
        activeH,
      };
    },

    syncForFrame(passes: readonly Pass[]): void {
      let hasExternal = false;
      for (let i = 0; i < passes.length; i++) {
        if (!canonicalPasses.has(passes[i])) {
          hasExternal = true;
          break;
        }
      }
      const targetW = hasExternal ? fullW : activeW;
      const targetH = hasExternal ? fullH : activeH;
      const vp = sceneAA.sceneTarget.viewport;
      if (lastAppliedW !== targetW || lastAppliedH !== targetH || vp.z !== targetW || vp.w !== targetH) {
        applyRect(targetW, targetH, fullW, fullH);
      }
    },
  };
}

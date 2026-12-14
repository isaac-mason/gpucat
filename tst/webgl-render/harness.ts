import {
    ArrayTexture,
    arrayTexture,
    attribute,
    BlendMode,
    bundle,
    CubeCamera,
    CubeTexture,
    cameraProjectionMatrix,
    cameraViewMatrix,
    clamp,
    compile,
    copyBuffer,
    copyTexture,
    createBoxGeometry,
    createCanvasTarget,
    createCubeRenderTarget,
    createFullscreenTriangleGeometry,
    createIndirectBuffer,
    createRenderTarget,
    createStructTexture,
    cubeTexture,
    DataTexture,
    DepthTexture,
    Discard,
    DrawIndirect,
    d,
    depthTexture,
    dot,
    dpdx,
    dpdy,
    drawScene,
    equal,
    Fn,
    f32,
    fragCoord,
    frame,
    frameGroup,
    fullscreen,
    Geometry,
    GpuBuffer,
    GpuSampler,
    GpuTexture,
    If,
    i32,
    index,
    init,
    instanceIndex,
    invariant,
    Material,
    Mesh,
    type MRTNode,
    mix,
    mod,
    modelNormalMatrix,
    modelWorldMatrix,
    mrt,
    mul,
    type Node,
    normalize,
    type Object3D,
    PerspectiveCamera,
    pack2x16snorm,
    pack2x16unorm,
    pack4x8snorm,
    pack4x8unorm,
    packArray,
    type Renderer,
    type RenderTarget,
    read,
    readBuffer,
    renderOutput,
    renderTexture,
    Scene,
    screenCoordinate,
    screenUV,
    select,
    smoothstep,
    storage,
    struct,
    sub,
    Texture,
    type TransformFeedbackDispatch,
    type TransformFeedbackNode,
    texture,
    textureDimensions,
    transformFeedback,
    Uniform,
    u32,
    uniform,
    varying,
    vec2f,
    vec2i,
    vec3,
    vec3i,
    vec4,
    vertexIndex,
    type WebGLBackend,
    type WebGLBackendOptions,
    webgl,
    writeBuffer,
    writeTexture,
} from '../../src/index';
import type { Data3DTexture } from '../../src/texture/texture-3d';
import { RendererInspector } from '../../src/inspector/renderer-inspector';
import * as Programs from '../../src/renderer/webgl/programs';
import * as TextureHomes from '../../src/renderer/webgl/texture-homes';
import { bitBuiltinsFragment } from '../bit-builtins';
import { voidFragmentMaterial } from '../void-fragment';

/**
 * Browser-side harness for the WebGL2 draw path. Bundled to a single IIFE by esbuild and injected
 * into a real headless Chromium page (see run.mjs). It runs several render cases against a real
 * WebGL2 context (SwiftShader) and reads back a known pixel for each:
 *
 *  - clear        : empty scene → clearColor (the original clear-only proof, kept).
 *  - solid        : a fullscreen triangle with a constant fragment color.
 *  - uniform      : a fullscreen triangle whose fragment reads a vec4 uniform (tests the std140 UBO).
 *  - lit          : a camera-transformed box with a lambert term (tests mat4/mat3 std140 + attributes
 *                   + depth).
 *
 * Exposed as `window.__webglRender.run` so the Playwright runner can call each case via
 * page.evaluate — no HTTP server, no file:// ESM.
 */

export interface CaseResult {
    name: string;
    pixel: [number, number, number, number];
    expected: [number, number, number, number];
    error?: string;
    /** Free-form note a case may attach (e.g. the observed error message for a throw-assertion case). */
    note?: string;
}

export interface RunResult {
    contextError?: string;
    cases?: CaseResult[];
}

const SIZE = 64;
const CENTER = SIZE / 2;

/** Read the center pixel of the default framebuffer (readPixels origin is bottom-left). */
function readCenter(gl: WebGL2RenderingContext): [number, number, number, number] {
    const buf = new Uint8Array(4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(CENTER, CENTER, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return [buf[0], buf[1], buf[2], buf[3]];
}

const u8 = (v: number): number => Math.round(v * 255);

// The ambient state `renderer.render()` used to read, kept here as harness scaffolding so the renderer
// itself carries none. Each case sets these, then `renderScene` names them in the pass desc.
let activeTarget: RenderTarget | null = null;
let activeClear: [number, number, number, number] = [0, 0, 0, 1];
let activeMrt: MRTNode | null = null;
/** A cube pass names its face; the plain cases leave this undefined. */
let activeLayer: number | undefined;

function renderScene(renderer: Renderer<WebGLBackend>, scene: Object3D, camera: PerspectiveCamera): void {
    const f = frame(renderer);
    const pass = f.pass({
        target: activeTarget ?? renderer.backend.target,
        camera,
        clear: activeClear,
        mrt: activeMrt ?? undefined,
        layer: activeLayer,
    });
    drawScene(renderer, pass, scene, camera);
    pass.end();
    f.submit();
}

/** The pass form, in one call: WebGL2 runs the kernel at `end()`, so this is one frame per dispatch. */
function runTf(renderer: Renderer<WebGLBackend>, node: TransformFeedbackNode, opts: TransformFeedbackDispatch): void {
    const f = frame(renderer);
    const pass = f.transformFeedback();
    pass.dispatch(node, opts);
    pass.end();
    f.submit();
}

/** A pass with no draws: the attachments open with the load ops the desc asks for, and nothing writes. */
function clearPass(renderer: Renderer<WebGLBackend>, desc: { clear: [number, number, number, number] | false }): void {
    const f = frame(renderer);
    f.pass({ target: activeTarget ?? renderer.backend.target, clear: desc.clear, label: 'clear' }).end();
    f.submit();
}

/**
 * compile-prewarm: WebGL2 has no async link, so `compile()` cannot overlap with anything; what it can
 * do is link before the first frame instead of during it. The program count has to move while
 * `compile` runs and stay put across the first draw, or the stall is still on the frame.
 */
async function caseCompilePrewarm(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    const position = attribute('position', d.vec3f);
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(position, f32(1)), fragment: vec4(0, 1, 0, 1), depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const programs = () => Programs.getProgramCacheStats(renderer.backend.programs).programCount;
    const before = programs();
    await compile(renderer, [mesh], target, new PerspectiveCamera());
    const warmed = programs();

    const f = frame(renderer);
    const pass = f.pass({ target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();
    const afterDraw = programs();

    const pixel = await read(renderer, target);
    const drewGreen = pixel[1] > 200;
    renderer.dispose();

    const ok = warmed > before && afterDraw === warmed && drewGreen;
    return {
        name: 'compile-prewarm',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `programs ${before} -> ${warmed} after compile -> ${afterDraw} after the draw`,
    };
}

/** The fence must actually signal: a wait that never resolves hangs, one that resolves early is a lie. */
async function caseFrameDone(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment: vec4(0, 1, 0, 1), depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target, camera: new PerspectiveCamera(), clear: [1, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const started = performance.now();
    await f.done;
    const waited = performance.now() - started;

    const pixel = await read(renderer, target);
    renderer.dispose();
    const green = pixel[1] > 200 && pixel[0] < 60;
    return {
        name: 'frame-done',
        pixel: green ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `fence signalled in ${waited.toFixed(1)}ms; red means the wait resolved before the draw landed`,
    };
}

/** bundle-replay: with no device bundle to record, `execute` still owes the same pixels in the same order. */
async function caseBundleReplay(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const tri = (rgb: [number, number, number]) => {
        const m = fullscreen(vec4(rgb[0], rgb[1], rgb[2], 1));
        m.material.depthTest = false;
        m.updateWorldMatrix();
        return m;
    };
    // Two overlapping fullscreen draws, so the visible pixel is the second one and order is observable.
    const first = tri([1, 0, 0]);
    const second = tri([0, 1, 0]);

    const directTarget = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const df = frame(renderer);
    const dpass = df.pass({ target: directTarget, clear: [0, 0, 1, 1] });
    dpass.draw(first);
    dpass.draw(second);
    dpass.end();
    df.submit();
    const direct = await read(renderer, directTarget);

    const encoder = bundle({ label: 'replay' });
    encoder.draw(first);
    encoder.draw(second);
    const pair = encoder.finish();

    const bundledTarget = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const bf = frame(renderer);
    const bpass = bf.pass({ target: bundledTarget, clear: [0, 0, 1, 1] });
    bpass.execute(pair);
    bpass.end();
    bf.submit();
    const bundled = await read(renderer, bundledTarget);

    renderer.dispose();
    const same = [0, 1, 2, 3].every((i) => Math.abs((direct[i] ?? 0) - (bundled[i] ?? 0)) <= 3);
    return {
        name: 'bundle-replay',
        pixel: same ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `direct=${direct.slice(0, 4).join(',')} bundled=${bundled.slice(0, 4).join(',')}`,
    };
}

async function newRenderer(options: Omit<WebGLBackendOptions, 'target'> = {}): Promise<Renderer<WebGLBackend>> {
    const view = createCanvasTarget(document.createElement('canvas'));
    view.setSize(SIZE, SIZE);
    const renderer = await init(webgl({ ...options, target: view }));
    activeTarget = null;
    activeClear = [0, 0, 0, 1];
    activeMrt = null;
    return renderer;
}

/**
 * draws-list: each entry of a draw list reads its own `firstInstance` as the instance index, and a single draw on the
 * same kind of program reads 0, whether the list draws as one WEBGL_multi_draw call or as a draw per entry. The list's
 * last entry is the one seen, behind an entry with no instances, so the table and the call skip that entry together.
 */
async function caseDrawsList(multiDraw: boolean): Promise<CaseResult> {
    const renderer = await newRenderer({ multiDraw });
    const name = multiDraw ? 'draws-list (multi-draw)' : 'draws-list (a draw per entry)';
    const instanceIs = (base: number) =>
        select(vec4(1, 0, 0, 1), vec4(0, 1, 0, 1), equal(varying(instanceIndex, 'vInstance'), u32(base)));

    const listed = fullscreen(instanceIs(7));
    listed.material.depthTest = false;
    listed.draws = [
        { vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 3 },
        { vertexCount: 3, instanceCount: 0, firstVertex: 0, firstInstance: 9 },
        { vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 7 },
    ];
    listed.updateWorldMatrix();
    const single = fullscreen(instanceIs(0));
    single.material.depthTest = false;
    single.updateWorldMatrix();

    const listTarget = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const singleTarget = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const f = frame(renderer);
    const listPass = f.pass({ target: listTarget, clear: [0, 0, 1, 1] });
    listPass.draw(listed);
    listPass.end();
    const singlePass = f.pass({ target: singleTarget, clear: [0, 0, 1, 1] });
    singlePass.draw(single);
    singlePass.end();
    f.submit();
    const list = await read(renderer, listTarget);
    const one = await read(renderer, singleTarget);
    const used = renderer.backend._drawBases !== null;
    renderer.dispose();

    const green = (pixel: ArrayLike<number>) => pixel[0] === 0 && pixel[1] === 255 && pixel[2] === 0;
    return {
        name,
        pixel: green(list) && green(one) && used === multiDraw ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `list=${Array.from(list).slice(0, 4).join(',')} single=${Array.from(one).slice(0, 4).join(',')} multi-draw used=${used}`,
    };
}

/**
 * scene-switch: a renderer that drew a level, disposed it and drew another holds what a fresh one drawing only the
 * second does: programs, compiled shaders, render objects, buffers, textures and geometries.
 */
async function caseSceneSwitch(): Promise<CaseResult> {
    const level = (name: string, kinds: number) => {
        const shared = new Uniform(d.f32, 0.5, frameGroup, `${name}Shared`);
        const meshes: Mesh[] = [];
        const textures: DataTexture[] = [];
        for (let kind = 0; kind < kinds; kind++) {
            const own = new Uniform(d.f32, kind / kinds, frameGroup, `${name}Own${kind}`);
            const tex = new DataTexture(new Uint8Array([255, kind, 0, 255]), 1, 1, { format: 'rgba8unorm' });
            textures.push(tex);
            const mesh = fullscreen(vec4(texture(tex).sample(screenUV).x.mul(uniform(shared)), uniform(own), f32(kind), f32(1)));
            mesh.material.depthTest = false;
            mesh.updateWorldMatrix();
            meshes.push(mesh);
        }
        return { meshes, textures };
    };
    const draw = (renderer: Renderer<WebGLBackend>, meshes: Mesh[]) => {
        const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm' });
        const f = frame(renderer);
        const pass = f.pass({ target, clear: [0, 0, 0, 1] });
        for (const mesh of meshes) pass.draw(mesh);
        pass.end();
        f.submit();
        target.dispose();
    };
    const held = (renderer: Renderer<WebGLBackend>) => {
        const memory = renderer.info.memory;
        return [
            Programs.getProgramCacheStats(renderer.backend.programs).programCount,
            renderer._nodes.renderStates.size,
            renderer._renderObjects.renderObjects.size,
            memory.buffers,
            memory.textures,
            memory.geometries,
            TextureHomes.getTextureHomeStats(renderer.backend.programs.homes).homes,
        ].join(',');
    };

    const fresh = await newRenderer();
    const b = level('b', 3);
    draw(fresh, b.meshes);
    draw(fresh, b.meshes);
    const freshHeld = held(fresh);
    fresh.dispose();

    const switched = await newRenderer();
    const a = level('a', 6);
    draw(switched, a.meshes);
    draw(switched, a.meshes);
    for (const mesh of a.meshes) {
        mesh.material.dispose();
        mesh.geometry.dispose();
    }
    for (const tex of a.textures) tex.dispose();
    const again = level('b', 3);
    draw(switched, again.meshes);
    draw(switched, again.meshes);
    const switchedHeld = held(switched);
    switched.dispose();

    const ok = switchedHeld === freshHeld;
    return {
        name: 'scene-switch',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `programs,shaders,objects,buffers,textures,geometries,homes fresh=${freshHeld} switched=${switchedHeld}`,
    };
}

/**
 * reset-state: other code that changes the context gpucat draws with leaves state gpucat's record does not know of, so
 * a draw that skips what it believes is set comes out wrong; `renderer.resetState()` puts the context back and the next
 * draw is right again.
 */
async function caseResetState(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const green = fullscreen(vec4(0, 1, 0, 1));
    green.material.depthTest = false;
    green.updateWorldMatrix();
    const draw = async () => {
        const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
        const f = frame(renderer);
        const pass = f.pass({ target, clear: [0, 0, 1, 1] });
        pass.draw(green);
        pass.end();
        f.submit();
        return read(renderer, target);
    };
    // the control leaves out the unpack buffer: with it bound, a new texture cannot allocate, so the draw throws
    const meddle = (unpackBuffer: boolean) => {
        const gl = renderer.backend.gl!;
        gl.colorMask(false, false, false, false);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, 0, 0, 0);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ZERO, gl.ZERO);
        if (unpackBuffer) gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, gl.createBuffer());
    };
    const before = await draw();
    meddle(false);
    const unreset = await draw();
    meddle(true);
    renderer.resetState();
    const reset = await draw();
    renderer.dispose();
    const isGreen = (pixel: ArrayLike<number>) => pixel[0] === 0 && pixel[1] === 255 && pixel[2] === 0;
    const ok = isGreen(before) && !isGreen(unreset) && isGreen(reset);
    return {
        name: 'reset-state',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `before=${Array.from(before).slice(0, 4).join(',')} meddled=${Array.from(unreset).slice(0, 4).join(',')} reset=${Array.from(reset).slice(0, 4).join(',')}`,
    };
}

/** clear: empty scene renders to clearColor. */
async function caseClear(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0.2, 0.4, 0.6, 1];
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'clear', pixel, expected: [u8(0.2), u8(0.4), u8(0.6), 255] };
}

/** solid: fullscreen triangle with a constant fragment color. */
async function caseSolid(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(0.9, 0.3, 0.6, 1),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);

    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'solid', pixel, expected: [u8(0.9), u8(0.3), u8(0.6), 255] };
}

/**
 * The same draw as `solid`, routed through the explicit frame API instead of `render(scene, camera)`.
 * Same pixel means the recorded path and the scene-walking path agree.
 */
async function caseFrameApi(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(0.9, 0.3, 0.6, 1),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    mesh.updateWorldMatrix();

    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];

    const f = frame(renderer);
    const pass = f.pass({ target, camera, label: 'frame-api' });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'frame-api', pixel, expected: [u8(0.9), u8(0.3), u8(0.6), 255] };
}

/**
 * unstored-depth: a pass storing neither its depth nor its stencil invalidates them as it ends, by buffer on the canvas
 * and by attachment point on a render target, and its colour still lands. A wrong enum would be a GL error.
 */
async function caseUnstoredDepth(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const gl = renderer.backend.gl!;
    const invalidated: string[] = [];
    const invalidate = gl.invalidateFramebuffer.bind(gl);
    gl.invalidateFramebuffer = (target, attachments) => {
        const name = (e: number) =>
            ({
                [gl.DEPTH]: 'DEPTH',
                [gl.STENCIL]: 'STENCIL',
                [gl.DEPTH_ATTACHMENT]: 'DEPTH_ATTACHMENT',
                [gl.STENCIL_ATTACHMENT]: 'STENCIL_ATTACHMENT',
            })[e] ?? String(e);
        invalidated.push([...attachments].map(name).join('+'));
        invalidate(target, attachments);
    };

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const mesh = new Mesh(geometry, new Material({ vertex: vec4(position, f32(1)), fragment: vec4(1, 0, 0, 1) }));
    mesh.updateWorldMatrix();
    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', stencilBuffer: true });

    const f = frame(renderer);
    const offscreen = f.pass({ target: rt, camera, storeDepth: false, storeStencil: false, label: 'offscreen' });
    offscreen.draw(mesh);
    offscreen.end();
    const onscreen = f.pass({ target: renderer.backend.target, camera, storeDepth: false, label: 'onscreen' });
    onscreen.draw(mesh);
    onscreen.end();
    f.submit();

    const pixel = readCenter(gl);
    const error = gl.getError();
    renderer.dispose();
    const expected = 'DEPTH_ATTACHMENT+STENCIL_ATTACHMENT,DEPTH';
    const pass = isRed(pixel) && error === gl.NO_ERROR && invalidated.join(',') === expected;
    return {
        name: 'unstored-depth',
        pixel: pass ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `pixel=${pixel.join(',')} error=${error} invalidated=${invalidated.join(',')} (want ${expected})`,
    };
}

/**
 * foreign-canvas: a WebGL2 context belongs to one canvas for its lifetime, so a pass naming a second
 * canvas would silently draw to the first. It refuses, and the refusal costs the frame nothing: the
 * device canvas still draws afterwards, which is what makes a viewport per view the supported answer.
 */
async function caseForeignCanvas(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const foreign = createCanvasTarget(document.createElement('canvas'));
    foreign.setSize(SIZE, SIZE);

    const target = renderer.backend.target;
    target.clearColor = [0, 1, 0, 1];

    const f = frame(renderer);
    let refused = false;
    try {
        f.pass({ target: foreign });
    } catch {
        refused = true;
    }
    f.pass({ target }).end();
    f.submit();

    const drawn = readCenter(renderer.backend.gl!);
    const deviceCanvasStillDraws = drawn[1] > 200 && drawn[0] < 60;
    renderer.dispose();

    return {
        name: 'foreign-canvas',
        pixel: refused && deviceCanvasStillDraws ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: refused ? 'refused a second canvas, device canvas unaffected' : 'accepted a canvas the context cannot present to',
    };
}

/**
 * `fullscreen()` draws with no vertex buffer at all: three vertices generated from vertex_index.
 * Same colour as `solid`, which uses a real fullscreen-triangle geometry.
 */
async function caseDrawScene(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const clip = vec4(position, f32(1));

    // Added to the scene first, but transparent, so a correct sort draws it last, over the opaque red.
    const glass = new Mesh(
        geometry,
        new Material({
            vertex: clip,
            fragment: vec4(0, 0, 1, 0.5),
            depthTest: false,
            transparent: true,
            blend: {
                color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
        }),
    );
    const solid = new Mesh(geometry, new Material({ vertex: clip, fragment: vec4(1, 0, 0, 1), depthTest: false }));

    const scene = new Scene();
    scene.add(glass);
    scene.add(solid);
    scene.updateWorldMatrix();

    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];

    const f = frame(renderer);
    const pass = f.pass({ target, camera, label: 'draw-scene' });
    drawScene(renderer, pass, scene, camera);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    // 0.5 blue over opaque red: opaque first proves the sort, insertion order would leave pure red.
    return { name: 'draw-scene', pixel, expected: [u8(0.5), 0, u8(0.5), 255] };
}

async function caseFullscreen(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const composite = fullscreen(vec4(0.2, 0.7, 0.4, 1));
    composite.updateWorldMatrix();

    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];

    const f = frame(renderer);
    const pass = f.pass({ target, label: 'fullscreen' });
    pass.draw(composite);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'fullscreen', pixel, expected: [u8(0.2), u8(0.7), u8(0.4), 255] };
}

/**
 * A transparent material that declares NO explicit `blend` must still blend, against the default
 * straight-alpha over. Regression guard: the WebGL backend used to read `material.blend` directly and
 * disable GL blending when it was unset, drawing every such material fully opaque while WebGPU (which
 * defaults the blend state) blended it. Half-alpha green over opaque red must land halfway.
 */
async function caseTransparentDefaultBlend(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);

    const opaque = new Mesh(
        geometry,
        new Material({ vertex: vec4(position, f32(1)), fragment: vec4(1, 0, 0, 1), depthTest: false }),
    );
    const blended = new Mesh(
        geometry,
        new Material({
            vertex: vec4(position, f32(1)),
            fragment: vec4(0, 1, 0, 0.5),
            depthTest: false,
            transparent: true,
        }),
    );

    const scene = new Scene();
    scene.add(opaque);
    scene.add(blended);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    // 0.5*green over 0.5*red. Unblended (the old bug) would read [0, 255, 0, 255].
    return { name: 'transparent-default-blend', pixel, expected: [u8(0.5), u8(0.5), 0, 255] };
}

/**
 * Disposing a texture or a geometry must release its GL objects.
 *
 * Regression guard: this backend never registered a `_onDispose` for either, so a disposed atlas,
 * render target or baked icon target kept its GL texture alive until the whole renderer went away,
 * and a disposed batch kept its vertex/index buffers and cached VAOs. The WebGPU backend has always
 * released both. Bake-and-discard (prefab icons) hit this once per bake.
 *
 * Measured through `renderer.info.memory`, which snapshots at the frame boundary, so each count is
 * read after a render rather than immediately after the dispose call.
 */
async function caseDisposeReleasesResources(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const position = attribute('position', d.vec3f);
    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const drawOnce = (scene: Scene): void => {
        scene.updateWorldMatrix();
        renderScene(renderer, scene, camera);
    };

    // Baseline: one throwaway render so the renderer's own resources are resident and counted.
    const warmScene = new Scene();
    warmScene.add(
        new Mesh(
            createFullscreenTriangleGeometry(),
            new Material({ vertex: vec4(position, f32(1)), fragment: vec4(1, 1, 1, 1), depthTest: false }),
        ),
    );
    drawOnce(warmScene);
    drawOnce(warmScene);
    const baseTextures = renderer.info.memory.textures;
    const baseGeometries = renderer.info.memory.geometries;
    const baseBuffers = renderer.info.memory.buffers;

    // Render into three targets, each with its own geometry, then throw all of it away.
    const targets: RenderTarget[] = [];
    const geometries: Geometry[] = [];
    for (let i = 0; i < 3; i++) {
        const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
        // its own geometry AND its own buffers: two geometries sharing a GpuBuffer now share one GL
        // buffer, so reusing one here would leave the buffer count flat and prove nothing.
        const geometry = createFullscreenTriangleGeometry();
        const scene = new Scene();
        scene.add(
            new Mesh(geometry, new Material({ vertex: vec4(position, f32(1)), fragment: vec4(0, 1, 0, 1), depthTest: false })),
        );
        activeTarget = target;
        drawOnce(scene);
        activeTarget = null;
        targets.push(target);
        geometries.push(geometry);
    }

    drawOnce(warmScene);
    const peakTextures = renderer.info.memory.textures;
    const peakGeometries = renderer.info.memory.geometries;
    const peakBuffers = renderer.info.memory.buffers;

    for (const target of targets) target.dispose();
    for (const geometry of geometries) geometry.dispose();

    // One more frame so the boundary re-snapshots after the disposals.
    drawOnce(warmScene);
    const afterTextures = renderer.info.memory.textures;
    const afterGeometries = renderer.info.memory.geometries;
    const afterBuffers = renderer.info.memory.buffers;
    renderer.dispose();

    // Peak must actually have grown, or the test proves nothing about the release.
    const grew = peakTextures > baseTextures && peakGeometries > baseGeometries && peakBuffers > baseBuffers;
    const released = afterTextures === baseTextures && afterGeometries === baseGeometries && afterBuffers === baseBuffers;
    const ok = grew && released;
    return {
        name: 'dispose-releases',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note:
            `textures ${baseTextures}->${peakTextures}->${afterTextures}, ` +
            `geometries ${baseGeometries}->${peakGeometries}->${afterGeometries}, ` +
            `buffers ${baseBuffers}->${peakBuffers}->${afterBuffers}`,
    };
}

/** named parameters: two materials from the same nodes, each filling the named storage buffer and texture with its own. */
async function caseNamedParameters(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const tint = storage('tint', d.array(d.vec4f), 'read').element(u32(0));
    const shade = texture('shade', d.texture2d(d.f32)).load(vec2i(0, 0), i32(0));
    const vertex = vec4(attribute('position', d.vec3f), f32(1));
    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();
    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];
    const drawn = (tintValue: number[], shadeValue: number[]) => {
        const material = new Material({ vertex, fragment: tint.mul(shade), depthTest: false });
        material.parameters
            .setBuffer('tint', new GpuBuffer(d.array(d.vec4f), { data: new Float32Array(tintValue), usage: 'storage' }))
            .setTexture('shade', new DataTexture(new Uint8Array(shadeValue), 1, 1));
        const mesh = new Mesh(createFullscreenTriangleGeometry(), material);
        mesh.updateWorldMatrix();
        const f = frame(renderer);
        const pass = f.pass({ target, camera, label: 'named-parameters' });
        pass.draw(mesh);
        pass.end();
        f.submit();
        return readCenter(renderer.backend.gl!);
    };
    const red = drawn([1, 0, 0, 1], [255, 255, 255, 255]);
    const green = drawn([1, 1, 1, 1], [0, 255, 0, 255]);
    renderer.dispose();
    const first = red[0] === 255 && red[1] === 0;
    return {
        name: 'named-parameters',
        pixel: first ? green : red,
        expected: first ? [0, 255, 0, 255] : [255, 0, 0, 255],
        note: first ? 'the second material, its own buffer and texture' : 'the first material',
    };
}

/** uniform: fullscreen triangle whose fragment reads a vec4 uniform → tests std140 UBO. */
async function caseUniform(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const uColor = uniform('color', d.vec4f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: uColor,
        depthTest: false,
    });
    material.parameters.setUniform('color', new Uniform(d.vec4f, [0.1, 0.7, 0.5, 1]));

    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'uniform', pixel, expected: [u8(0.1), u8(0.7), u8(0.5), 255] };
}

/** bit-builtins: the integer bit builtins through the GLSL emitter's helpers, against WGSL's answers. */
async function caseBitBuiltins(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: bitBuiltinsFragment(),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'bit-builtins', pixel, expected: [0, 255, 0, 255] };
}

/**
 * lit: a camera-transformed box with a lambert term → tests mat4/mat3 in std140 + attributes + depth.
 *
 * The box faces the camera along -Z; its front face normal is (0,0,1). The light direction is
 * normalize(0,0,1), so the front face is fully lit: lighting = ambient + max(dot(n, l), 0) = 0.15 + 1.
 * With baseColor (0.4, 0.4, 0.4) the lit color clamps to ~ (0.4*1.15) per channel ≈ 0.46 → 117.
 */
async function caseLit(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const geometry = createBoxGeometry(1, 1, 1);

    const position = attribute('position', d.vec3f);
    const normal = attribute('normal', d.vec3f);
    const worldPosition = mul(modelWorldMatrix, vec4(position, f32(1)));
    const clipPosition = mul(cameraProjectionMatrix, mul(cameraViewMatrix, worldPosition));
    const vNormal = varying(normalize(mul(modelNormalMatrix, normal)), 'vNormal');

    const lightDir = vec3(0, 0, 1).normalize();
    const ambient = f32(0.15);
    const diffuse = vNormal.dot(lightDir).max(f32(0));
    const lighting = ambient.add(diffuse);
    const baseColor = vec3(0.4, 0.4, 0.4);
    const litColor = baseColor.mul(lighting);

    const material = new Material({
        vertex: clipPosition,
        fragment: vec4(litColor, f32(1)),
    });
    const mesh = new Mesh(geometry, material);

    const scene = new Scene();
    scene.add(mesh);

    const camera = new PerspectiveCamera(Math.PI / 4, 1, 0.1, 100);
    camera.position[2] = 3;
    scene.add(camera);

    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();

    // Front face fully lit: 0.4 * (0.15 + 1.0) = 0.46 → 117 per channel.
    const shaded = u8(0.4 * 1.15);
    return { name: 'lit', pixel, expected: [shaded, shaded, shaded, 255] };
}

/**
 * textured: sample a known-color DataTexture on a fullscreen quad → tests texture upload + the
 * combined-sampler unit binding. The texture is a solid magenta (2×2) so any texel we hit is the
 * same known value; the center pixel must match the texel.
 */
async function caseTextured(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // A 2×2 solid magenta texture (0.6, 0.2, 0.8, 1) in rgba8unorm.
    const R = u8(0.6);
    const G = u8(0.2);
    const B = u8(0.8);
    const data = new Uint8Array(2 * 2 * 4);
    for (let i = 0; i < 4; i++) {
        data[i * 4 + 0] = R;
        data[i * 4 + 1] = G;
        data[i * 4 + 2] = B;
        data[i * 4 + 3] = 255;
    }
    const tex = new DataTexture(data, 2, 2, { format: 'rgba8unorm', magFilter: 'nearest', minFilter: 'nearest' });

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: texture(tex).sample(screenUV),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);

    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'textured', pixel, expected: [R, G, B, 255] };
}

/**
 * render-to-texture: render a solid known color INTO a RenderTarget (the render-to-texture flow —
 * `activeTarget = rt; render(); restore`), then sample that target's color texture
 * fullscreen to the canvas and read back. Proves the FBO path + texture-as-input round-trip.
 */
async function caseRenderToTexture(): Promise<CaseResult> {
    const renderer = await newRenderer();

    // rgba8unorm target so the round-tripped color reads back exactly (no float precision loss).
    // depthBuffer:true exercises the FBO depth attachment + DepthTexture construction under WebGL2
    // (DepthTexture now uses spec-fixed numeric usage flags, not the WebGPU-only `GPUTextureUsage`).
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    // Pass 1: clear the target to a known color (an empty scene → the target's clearColor).
    const rtColor: [number, number, number, number] = [0.3, 0.8, 0.5, 1];
    const scene1 = new Scene();
    const camera1 = new PerspectiveCamera();
    scene1.updateWorldMatrix();
    camera1.updateViewMatrix();

    const savedTarget = activeTarget;
    const savedClear = activeClear;
    activeTarget = rt;
    activeClear = rtColor;
    renderScene(renderer, scene1, camera1);
    activeTarget = savedTarget;
    activeClear = savedClear;

    // Pass 2: sample the target's color texture fullscreen onto the default framebuffer.
    activeClear = [0, 0, 0, 1];
    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: texture(rt.texture! as Texture).sample(screenUV),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene2 = new Scene();
    scene2.add(mesh);
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'rtt', pixel, expected: [u8(rtColor[0]), u8(rtColor[1]), u8(rtColor[2]), 255] };
}

/**
 * msaa: render a solid known color into a samples>1 RenderTarget (the multisample render FBO), which
 * is resolved (blitFramebuffer) into the target's sampleable texture on pass end; then sample that
 * texture fullscreen to the canvas and read back. Proves the MSAA render → resolve → sample path.
 *
 * The whole target is a single flat color, so antialiasing changes nothing at the center — the read
 * value equals the drawn color, which is what confirms the resolve landed the pixels in the texture.
 */
async function caseMsaa(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true, samples: 4 });

    // Pass 1: a half-covering triangle whose hypotenuse runs through the read pixel. A fullscreen draw
    // resolves to its own flat colour and cannot tell a 4-sample resolve from no resolve at all, which
    // is what this case did until layer 6.52.
    const drawn: [number, number, number, number] = [0.2, 0.6, 0.9, 1];
    const geometry1 = new Geometry();
    geometry1.setBuffer(
        'position',
        new GpuBuffer(d.vec3f, { data: new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0]), usage: 'vertex' }),
    );
    const material1 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(drawn[0], drawn[1], drawn[2], 1),
        depthTest: false,
        cullMode: 'none', // raw clip-space winding differs between the backends
    });
    const scene1 = new Scene();
    scene1.add(new Mesh(geometry1, material1));
    const camera1 = new PerspectiveCamera();
    scene1.updateWorldMatrix();
    camera1.updateViewMatrix();

    const savedTarget = activeTarget;
    const savedClear = activeClear;
    activeTarget = rt;
    activeClear = [0, 0, 0, 1];
    renderScene(renderer, scene1, camera1);
    activeTarget = savedTarget;
    activeClear = savedClear;

    // Pass 2: sample the resolved texture fullscreen onto the default framebuffer.
    activeClear = [0, 0, 0, 1];
    const material2 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(rt.texture! as Texture).sample(screenUV),
        depthTest: false,
    });
    const scene2 = new Scene();
    scene2.add(new Mesh(createFullscreenTriangleGeometry(), material2));
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    // Scan the middle row rather than one pixel: a hard edge gives only 0 or the drawn blue, and a
    // resolve puts at least one intermediate value somewhere along it, wherever the edge lands.
    const gl2 = renderer.backend.gl!;
    let blended = 0;
    for (let x = 4; x < SIZE - 4; x++) {
        const blue = readAt(gl2, x, CENTER)[2];
        if (blue > 30 && blue < u8(0.9) - 20) blended++;
    }
    renderer.dispose();
    return {
        name: 'msaa',
        pixel: blended > 0 ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `${blended} partially covered pixels on the middle row; a single-sampled target has none`,
    };
}

/**
 * msaa-depth: a near green quad drawn first, then a far red one, into a samples>1 target whose depth is
 * never sampled (so it lives in a renderbuffer, not a texture). Green means the multisample FBO
 * depth-tested; red means it drew with no depth attachment at all.
 */
async function caseMsaaDepth(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true, samples: 4 });

    const position = attribute('position', d.vec3f);
    const quad = (z: number, color: [number, number, number]) =>
        new Mesh(
            createFullscreenTriangleGeometry(),
            new Material({
                vertex: vec4(position.x, position.y, f32(z), f32(1)),
                fragment: vec4(color[0], color[1], color[2], 1),
                depthWrite: true,
                depthCompare: 'less',
            }),
        );
    const scene1 = new Scene();
    scene1.add(quad(0.25, [0, 1, 0]));
    scene1.add(quad(0.75, [1, 0, 0]));
    const camera1 = new PerspectiveCamera();
    scene1.updateWorldMatrix();
    camera1.updateViewMatrix();

    const savedTarget = activeTarget;
    const savedClear = activeClear;
    activeTarget = rt;
    activeClear = [0, 0, 0, 1];
    renderScene(renderer, scene1, camera1);
    activeTarget = savedTarget;
    activeClear = savedClear;

    activeClear = [0, 0, 0, 1];
    const scene2 = new Scene();
    scene2.add(
        new Mesh(
            createFullscreenTriangleGeometry(),
            new Material({
                vertex: vec4(attribute('position', d.vec3f), f32(1)),
                fragment: texture(rt.texture! as Texture).sample(screenUV),
                depthTest: false,
            }),
        ),
    );
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();
    renderScene(renderer, scene2, camera2);

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'msaa-depth', pixel, expected: [0, 255, 0, 255], note: 'red means the far quad drew over the near one' };
}

/**
 * cube-rtt: render a solid known color into every face of a CubeRenderTarget (set activeFace 0..5 and
 * render each), then sample the cube fullscreen and read back. Proves the cube-face FBO attachment
 * path (framebufferTexture2D(TEXTURE_CUBE_MAP_POSITIVE_X + activeFace)) + cube sampling round-trip.
 *
 * All six faces get the same color, so the sample direction is immaterial — the read value equals the
 * drawn color, confirming a face render actually wrote into the cube texture.
 */
async function caseCubeRtt(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const rt = createCubeRenderTarget(SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    const drawn: [number, number, number, number] = [0.7, 0.3, 0.5, 1];
    const savedTarget = activeTarget;
    const savedClear = activeClear;
    activeTarget = rt;
    activeClear = [drawn[0], drawn[1], drawn[2], 1];

    // Render each of the six faces (an empty scene → the face clears to the target's clearColor).
    for (let face = 0; face < 6; face++) {
        activeLayer = face;
        const scene = new Scene();
        const camera = new PerspectiveCamera();
        scene.updateWorldMatrix();
        camera.updateViewMatrix();
        renderScene(renderer, scene, camera);
    }
    activeTarget = savedTarget;
    activeLayer = undefined;
    activeClear = savedClear;

    // Sample the cube fullscreen onto the default framebuffer. Direction is a constant per-fragment
    // vector; since every face carries the same color, any direction reads the drawn color.
    activeClear = [0, 0, 0, 1];
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: cubeTexture(rt.texture).sample(vec3(0, 0, 1)),
        depthTest: false,
    });
    const scene2 = new Scene();
    scene2.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'cube-rtt', pixel, expected: [u8(drawn[0]), u8(drawn[1]), u8(drawn[2]), 255] };
}

/** The texel at (x, y) of a tightly-packed, top-to-bottom RGBA8 readback `width` texels wide. */
function texelOf(pixels: Uint8Array, width: number, x: number, y: number): [number, number, number, number] {
    const i = (y * width + x) * 4;
    return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
}

/**
 * rt-mip-depth: a pass draws into mip 2 of a mipped target with depth: the colour mip and the depth mip are attached
 * together, so a triangle in front draws over one behind it.
 */
async function caseRtMipDepth(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(32, 32, { colorFormat: 'rgba8unorm', mipLevelCount: 3 });
    const at = (z: number, colour: [number, number, number]) => {
        const mesh = new Mesh(
            createFullscreenTriangleGeometry(),
            new Material({ vertex: vec4(attribute('position', d.vec3f).xy, f32(z), f32(1)), fragment: vec4(...colour, 1) }),
        );
        mesh.updateWorldMatrix();
        return mesh;
    };
    const f = frame(renderer);
    const pass = f.pass({ target, mipLevel: 2, clear: [0, 0, 0, 1], clearDepth: 1 });
    pass.draw(at(0.25, [0, 1, 0]));
    pass.draw(at(0.75, [1, 0, 0]));
    pass.end();
    f.submit();
    const pixel = texelOf(await read(renderer, target, { mipLevel: 2 }), 8, 4, 4);
    renderer.dispose();
    return { name: 'rt-mip-depth', pixel, expected: [0, 255, 0, 255], note: 'red means the depth test failed at mip 2' };
}

/**
 * rt-array-layer: a pass per layer of a 4-layer target, layer n cleared to n/8 red, then a draw reads layer 3 through
 * `arrayTexture` (red) and layer 0 (blue, 0).
 */
async function caseRtArrayLayer(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const layered = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', layers: 4, depthBuffer: false });
    const f = frame(renderer);
    for (let layer = 0; layer < 4; layer++) f.pass({ target: layered, layer, clear: [layer / 8, 0, 0, 1] }).end();
    const array = layered.texture as ArrayTexture;
    const shown = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm' });
    const show = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({
            vertex: vec4(attribute('position', d.vec3f), f32(1)),
            fragment: vec4(
                arrayTexture(array, i32(3)).sample(screenUV).x,
                f32(0),
                arrayTexture(array, i32(0)).sample(screenUV).x,
                f32(1),
            ),
            depthTest: false,
        }),
    );
    show.updateWorldMatrix();
    const pass = f.pass({ target: shown, clear: [0, 0, 0, 1] });
    pass.draw(show);
    pass.end();
    f.submit();
    const pixel = texelOf(await read(renderer, shown), SIZE, CENTER, CENTER);
    renderer.dispose();
    return { name: 'rt-array-layer', pixel, expected: [u8(3 / 8), 0, 0, 255], note: 'red: layer 3; blue: layer 0' };
}

/** rt-3d-slice: a pass per slice of a 4-slice 3D target, slice n cleared to n/8 green, then slice 2 read back. */
async function caseRt3dSlice(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const volume = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', dimension: '3d', layers: 4, depthBuffer: false });
    const f = frame(renderer);
    for (let slice = 0; slice < 4; slice++) f.pass({ target: volume, layer: slice, clear: [0, slice / 8, 0, 1] }).end();
    f.submit();
    const pixel = texelOf(await read(renderer, volume, { layer: 2 }), SIZE, CENTER, CENTER);
    renderer.dispose();
    return { name: 'rt-3d-slice', pixel, expected: [0, u8(2 / 8), 0, 255], note: 'slice 2 of 4' };
}

/**
 * rt-msaa-layers: a multisampled 2-layer target. Layer 0 is cleared red, layer 1 blue, then a pass on layer 0 that
 * keeps what was drawn draws nothing: it loads layer 0's own samples, so layer 0 stays red.
 */
async function caseRtMsaaLayers(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', layers: 2, samples: 4 });
    const f = frame(renderer);
    f.pass({ target, layer: 0, clear: [1, 0, 0, 1] }).end();
    f.pass({ target, layer: 1, clear: [0, 0, 1, 1] }).end();
    f.pass({ target, layer: 0, clear: false }).end();
    f.submit();
    const pixel = texelOf(await read(renderer, target, { layer: 0 }), SIZE, CENTER, CENTER);
    renderer.dispose();
    return { name: 'rt-msaa-layers', pixel, expected: [255, 0, 0, 255], note: 'blue means the layers shared their samples' };
}

/**
 * invariant-prepass-equal: a depth prepass then a colour pass testing depth for equality, as a cutout surface is drawn
 * so its lighting runs once a pixel. A box turned so its faces slope in depth, seen in perspective: the prepass drops
 * where world x < 0 and writes depth, and the colour pass draws green with no discard, depth compare 'equal' and no
 * depth write, both through one position marked invariant. The kept half must be green at every pixel (a speckle is
 * a depth that differed between the two programs), and the dropped half the clear red.
 */
async function caseInvariantPrepassEqual(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm' });
    const position = attribute('position', d.vec3f);
    const world = modelWorldMatrix.mul(vec4(position, f32(1)));
    const clip = invariant(cameraProjectionMatrix.mul(cameraViewMatrix.mul(world)));
    const worldX = varying(world.x, 'worldX');
    // in a pass with a colour attachment the prepass declares the colour target too, its writes masked off
    const cutout = Fn(
        (x) => {
            If(x.lessThan(f32(0)), () => {
                Discard();
            });
            return vec4(0, 0, 0, 1);
        },
        { name: 'cutout', return: d.vec4f, params: [{ name: 'x', type: d.f32 }] },
    );
    const geometry = createBoxGeometry(2, 2, 2);
    const prepass = new Mesh(
        geometry,
        new Material({ name: 'prepass', vertex: clip, fragment: cutout(worldX), colorWrite: false }),
    );
    const colour = new Mesh(
        geometry,
        new Material({ name: 'colour', vertex: clip, fragment: vec4(0, 1, 0, 1), depthWrite: false, depthCompare: 'equal' }),
    );
    for (const mesh of [prepass, colour]) {
        mesh.quaternion = [0.0725, 0.1814, 0.0364, 0.9801];
        mesh.updateWorldMatrix();
    }
    const camera = new PerspectiveCamera();
    camera.position[2] = 4;
    camera.updateWorldMatrix();
    camera.updateViewMatrix();
    const f = frame(renderer);
    const pass = f.pass({ target, camera, clear: [1, 0, 0, 1], clearDepth: 1 });
    pass.draw(prepass);
    pass.draw(colour);
    pass.end();
    f.submit();
    const pixels = await read(renderer, target);
    let keptGreen = 0;
    let droppedRed = 0;
    for (let y = CENTER - 6; y <= CENTER + 6; y++) {
        for (let x = 2; x <= 10; x++) {
            const kept = texelOf(pixels, SIZE, CENTER + x, y);
            if (kept[1] === 255 && kept[0] === 0) keptGreen++;
            const dropped = texelOf(pixels, SIZE, CENTER - x, y);
            if (dropped[0] === 255 && dropped[1] === 0) droppedRed++;
        }
    }
    renderer.dispose();
    const ok = keptGreen === 117 && droppedRed === 117;
    return {
        name: 'invariant-prepass-equal',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `kept green ${keptGreen}/117, dropped red ${droppedRed}/117`,
    };
}

/**
 * indirect-unsupported: indirect draw (`geometry.indirect`) is a WebGPU-only feature; on the WebGL2
 * backend even a plain CPU-authored indirect command must be rejected with a clear error. We set a
 * normal DrawIndirect command on the geometry and assert the pass throws with a message
 * naming the WebGL2 limitation (pixel/expected are unused for pass/fail; the runner surfaces the note).
 */
async function caseIndirectUnsupported(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const geometry = createFullscreenTriangleGeometry();
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(1, 1, 1, 1),
        depthTest: false,
    });
    // A normal CPU-authored indirect command (array kept): draw all 3 vertices, 1 instance, no base.
    const data = new Uint32Array(
        packArray(DrawIndirect, [{ vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 }]),
    );
    geometry.setIndirect(createIndirectBuffer(DrawIndirect, data));

    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    let threw = false;
    let msg = '';
    try {
        renderScene(renderer, scene, camera);
    } catch (err) {
        threw = true;
        msg = err instanceof Error ? err.message : String(err);
    }
    renderer.dispose();
    // Encode pass/fail as a pixel: green when it threw the expected error, red otherwise.
    const ok = threw && msg.includes('not supported on the WebGL2 backend');
    return {
        name: 'ind-unsupported',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: threw ? msg.slice(0, 60) : 'did not throw',
    };
}

/** depth-bias: two coplanar quads; green wins only if `gl.polygonOffset` actually moved it. */
async function caseDepthBias(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const position = attribute('position', d.vec3f);

    // z 0.5, not the triangle's 0: a negative bias at 0 clamps away, which reads as an ignored bias.
    const coplanar = vec4(position.x, position.y, f32(0.5), f32(1));
    const redMat = new Material({
        vertex: coplanar,
        fragment: vec4(1, 0, 0, 1),
        depthWrite: true,
        depthCompare: 'less',
    });
    // 'less', not 'less-equal': coplanar green must be MOVED to win, so an ignored bias reads red.
    const greenMat = new Material({
        vertex: coplanar,
        fragment: vec4(0, 1, 0, 1),
        depthWrite: true,
        depthCompare: 'less',
        depthBias: -2,
        depthBiasSlopeScale: 0,
    });

    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), redMat));
    scene.add(new Mesh(createFullscreenTriangleGeometry(), greenMat));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'depth-bias', pixel, expected: [0, 255, 0, 255] };
}

/**
 * alpha-to-coverage: draw a fullscreen triangle with alpha = 0.5 into a 4x MSAA target, with
 * alphaToCoverage enabled and blending OFF. A2C converts fragment alpha into a coverage mask, so ~half
 * the samples of each pixel are written with the (opaque) color and half keep the clear color; the
 * MSAA resolve averages them, yielding roughly the halfway color. We assert the resolved center pixel
 * is a blend of clear (black) and the drawn color — i.e. A2C actually took effect (C2).
 *
 * Read against clear black [0,0,0]; with color (1,1,1) at alpha 0.5, the resolve lands near 128 per
 * channel. We assert it's meaningfully between black and white (a wide band; SwiftShader's sample
 * pattern isn't exactly 50%), which is only possible if A2C is enabled — with A2C off and blending off
 * the pixel would be fully white (255).
 */
async function caseAlphaToCoverage(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true, samples: 4 });

    const material1 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(1, 1, 1, 0.5),
        depthTest: false,
        alphaToCoverage: true,
    });
    const scene1 = new Scene();
    scene1.add(new Mesh(createFullscreenTriangleGeometry(), material1));
    const camera1 = new PerspectiveCamera();
    scene1.updateWorldMatrix();
    camera1.updateViewMatrix();

    const savedTarget = activeTarget;
    const savedClear = activeClear;
    activeTarget = rt;
    activeClear = [0, 0, 0, 1];
    renderScene(renderer, scene1, camera1);
    activeTarget = savedTarget;
    activeClear = savedClear;

    // Sample the resolved texture fullscreen to the default framebuffer.
    activeClear = [0, 0, 0, 1];
    const material2 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(rt.texture! as Texture).sample(screenUV),
        depthTest: false,
    });
    const scene2 = new Scene();
    scene2.add(new Mesh(createFullscreenTriangleGeometry(), material2));
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();

    // With A2C on, the resolved value is a partial-coverage blend (roughly half). Encode pass/fail as a
    // green/red pixel: pass iff the red channel is meaningfully below fully-opaque white (i.e. coverage
    // actually dropped some samples). A generous band tolerates SwiftShader's sample geometry.
    const ok = pixel[0] > 20 && pixel[0] < 235;
    return {
        name: 'a2c',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `resolved center = [${pixel.join(', ')}]`,
    };
}

/**
 * mrt: render a fullscreen triangle into a 2-attachment RenderTarget via drawBuffers, writing a
 * distinct constant color to each attachment (attachment 0 = red-ish, attachment 1 = a known blue),
 * then sample attachment 1's texture fullscreen and read back. Proves the WebGL2 MRT path routes the
 * mrt() named output to the correct COLOR_ATTACHMENT (if drawBuffers were wrong, attachment 1 would
 * carry attachment 0's color or the clear color).
 */
async function caseMrt(): Promise<CaseResult> {
    const renderer = await newRenderer();

    // 2-attachment target; rename attachments to the mrt() keys. Attachment 0 is named `output` so
    // this also covers (a) the default MRT blend split (output→'material', aux→'no') NOT tripping the
    // per-attachment-blend guard, and (b) `output` being a GLSL reserved word (mangled to out_output).
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true, count: 2 });
    rt.textures[0].name = 'output';
    rt.textures[1].name = 'colB';

    const colB: [number, number, number, number] = [0.2, 0.5, 0.9, 1];
    const mrtNode = mrt({
        output: vec4(0.9, 0.1, 0.1, 1),
        colB: vec4(colB[0], colB[1], colB[2], 1),
    });

    const material1 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: mrtNode,
        depthTest: false,
    });
    const scene1 = new Scene();
    scene1.add(new Mesh(createFullscreenTriangleGeometry(), material1));
    const camera1 = new PerspectiveCamera();
    scene1.updateWorldMatrix();
    camera1.updateViewMatrix();

    const savedTarget = activeTarget;
    const savedClear = activeClear;
    activeTarget = rt;
    activeMrt = mrtNode;
    activeClear = [0, 0, 0, 1];
    renderScene(renderer, scene1, camera1);
    activeMrt = null;
    activeTarget = savedTarget;
    activeClear = savedClear;

    // Sample attachment 1 (colB) fullscreen to the default framebuffer.
    activeClear = [0, 0, 0, 1];
    const material2 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(rt.textures[1] as Texture).sample(screenUV),
        depthTest: false,
    });
    const scene2 = new Scene();
    scene2.add(new Mesh(createFullscreenTriangleGeometry(), material2));
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'mrt', pixel, expected: [u8(colB[0]), u8(colB[1]), u8(colB[2]), 255] };
}

/**
 * number-operands: plain numbers in every form WGSL takes a literal, each taking the type of the node it meets, compute
 * the same values on both backends. Green when every one holds.
 */
async function caseNumberOperands(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const zf = uniform(f32(0), 'zf');
    const zi = uniform(i32(0), 'zi');
    const zu = uniform(u32(0), 'zu');
    // plain numbers in every form WGSL takes a literal, each meeting a runtime value so nothing folds
    const near = (a: Node<d.f32>, b: number) => a.sub(b).abs().lessThan(0.001);
    const v = vec3(zf, zf.add(1), zf.add(2));
    const checks = [
        near(zf.add(3).mul(2).sub(1), 5),
        near(sub(10, zf.add(4)).div(2), 3),
        near(clamp(zf.add(5), 0, 1), 1),
        near(mix(v, v.add(2), 0.25).y, 1.5),
        near(v.mul(2).z, 4),
        near(smoothstep(0, 2, zf.add(1)), 0.5),
        near(select(f32(0), 1, zf.greaterThan(-0.5)), 1),
        zi.add(7).mod(3).equal(1),
        zi.sub(7).div(2).equal(-3),
        zu.add(5).shiftLeft(2).equal(20),
        zi.add(6).bitwiseAnd(3).equal(2),
        zi.oneMinus().equal(1),
    ];
    const fragment = select(
        vec4(1, 0, 0, 1),
        vec4(0, 1, 0, 1),
        checks.reduce((a, b) => a.and(b)),
    );
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment, depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'number-operands', pixel, expected: [0, 255, 0, 255], note: 'red: a lifted number computed differently' };
}

/**
 * clip-depth: clip space is WGSL's on both backends, z running from 0 at the near plane to w at the far one, so a
 * hand-built clip z of 0.5 lands at depth 0.5. GL's own clip space would put it at 0.75, and a fullscreen pass at z = 0
 * at 0.5 rather than 0.
 */
async function caseClipDepth(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const position = attribute('position', d.vec3f);
    // clip z of half of w, by hand: WGSL's clip space puts that at depth 0.5, where GL's would put it at 0.75
    const vertex = vec4(position.x, position.y, f32(0.5), f32(1));
    const fragment = select(vec4(1, 0, 0, 1), vec4(0, 1, 0, 1), fragCoord.z.sub(f32(0.5)).abs().lessThan(f32(0.01)));
    const mesh = new Mesh(createFullscreenTriangleGeometry(), new Material({ vertex, fragment, depthTest: false }));
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'clip-depth', pixel, expected: [0, 255, 0, 255], note: 'red: depth from GL clip space' };
}

/**
 * pack-and-integer-builtins: the normalized packs round as WGSL's floor(0.5 + scale * x), pack4x8 has a GLSL form,
 * and abs of a u32 and dot of integer vectors work on both backends. Green when every result matches WGSL's.
 */
async function casePackAndIntegerBuiltins(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const zf = uniform(f32(0), 'zf');
    const zi = uniform(i32(0), 'zi');
    const zu = uniform(u32(0), 'zu');
    // each input meets a runtime zero, so the packs run on the GPU rather than folding
    const at = (...v: number[]) => v.map((x) => zf.add(f32(x)));
    const [a, b, c, e] = at(0.5, 1, 0, 0.25);
    const [sa, sb, sc, se] = at(-0.6, 1, -1, 0);
    const checks = [
        pack4x8unorm(vec4(a, b, c, e)).equal(u32(0x4000ff80)),
        pack4x8snorm(vec4(sa, sb, sc, se)).equal(u32(0x00817fb4)),
        pack2x16unorm(vec2f(zf.add(f32(0.5)), zf.add(f32(1)))).equal(u32(0xffff8000)),
        // no exact ties: on one, Dawn's Metal rounds snorm away from the WGSL spec's floor(0.5 + scale * x)
        pack2x16snorm(vec2f(zf.add(f32(-0.3)), zf.add(f32(0.5)))).equal(u32(0x4000d99a)),
        zu.add(u32(5)).abs().equal(u32(5)),
        dot(vec3i(zi.add(i32(1)), i32(2), i32(-3)), vec3i(i32(4), zi.add(i32(5)), i32(6))).equal(i32(-4)),
    ];
    const fragment = select(
        vec4(1, 0, 0, 1),
        vec4(0, 1, 0, 1),
        checks.reduce((x, y) => x.and(y)),
    );
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment, depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'pack-and-integer-builtins', pixel, expected: [0, 255, 0, 255], note: 'red: a result differs from WGSL' };
}

/**
 * derivative-orientation: dpdy runs down the framebuffer, as fragCoord does, so dpdy(fragCoord.y) is +1 on both
 * backends. GLSL's own dFdy runs up the window, which turned derivative normals inside out on WebGL.
 */
async function caseDerivativeOrientation(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const p = screenCoordinate;
    // fragCoord runs right and down on both backends, so its derivatives are +1 each way. One comparison, with no
    // short-circuit `&&` to put a derivative in non-uniform control flow.
    const off = dpdx(p.x)
        .sub(f32(1))
        .abs()
        .add(dpdy(p.y).sub(f32(1)).abs());
    const fragment = select(vec4(1, 0, 0, 1), vec4(0, 1, 0, 1), off.lessThan(f32(0.5)));
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment, depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'derivative-orientation', pixel, expected: [0, 255, 0, 255], note: 'red: a derivative runs the wrong way' };
}

/**
 * integer-division: WGSL's integer `/`, `%` and shifts, defined where GLSL ES 3.00 leaves them undefined: a negative
 * remainder takes the dividend's sign (-7 % 3 = -1, where SwiftShader's own `%` gives 2), a / 0 = a, a % 0 = 0,
 * MIN / -1 = MIN, and a shift uses its amount's low five bits (3 << 33 = 6). Green when every one holds.
 */
async function caseIntegerDivision(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const zi = uniform(i32(0), 'zi');
    const zu = uniform(u32(0), 'zu');
    // every operand is runtime, so neither compiler folds the WGSL-defined results away
    const minus = (n: number) => zi.sub(i32(n));
    const plus = (n: number) => zi.add(i32(n));
    const smallest = zi.add(i32(-2147483648));
    const v = vec3i(minus(7), plus(7), minus(8)).mod(vec3i(i32(3), i32(-3), zi));
    const checks = [
        minus(7).mod(i32(3)).equal(i32(-1)),
        plus(7).mod(minus(3)).equal(i32(1)),
        minus(7).div(i32(2)).equal(i32(-3)),
        plus(5).div(zi).equal(i32(5)),
        minus(7).mod(zi).equal(i32(0)),
        smallest.div(minus(1)).equal(i32(-2147483648)),
        smallest.mod(minus(1)).equal(i32(0)),
        zu.add(u32(33)).div(zu).equal(u32(33)),
        zu.add(u32(33)).mod(zu).equal(u32(0)),
        v.x
            .equal(i32(-1))
            .and(v.y.equal(i32(1)))
            .and(v.z.equal(i32(0))),
        zu
            .add(u32(3))
            .shiftLeft(zu.add(u32(33)))
            .equal(u32(6)),
        minus(7)
            .shiftRight(zu.add(u32(33)))
            .equal(i32(-4)),
    ];
    const fragment = select(
        vec4(1, 0, 0, 1),
        vec4(0, 1, 0, 1),
        checks.reduce((a, b) => a.and(b)),
    );
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment, depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'integer-division', pixel, expected: [0, 255, 0, 255], note: 'red: a result differs from WGSL' };
}

/**
 * float-remainder: a float `%` truncates on both backends, as WGSL defines it: -1.5 % 1.0 is -0.5, where GLSL's mod()
 * would give 0.5. Green when the scalar and each vector component take the sign of the left side.
 */
async function caseFloatRemainder(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const zero = uniform(f32(0), 'zero');
    // the left side is runtime, so the compiler can't fold the remainder away
    const scalar = mod(zero.sub(f32(1.5)), f32(1));
    const vector = mod(vec3(zero, zero, zero).sub(vec3(f32(1.5), f32(-2.25), f32(3.75))), vec3(f32(1), f32(2), f32(-2)));
    const near = (a: Node<d.f32>, b: number) =>
        a
            .sub(f32(b))
            .lessThan(f32(1e-4))
            .and(f32(b).sub(a).lessThan(f32(1e-4)));
    const truncated = near(scalar, -0.5).and(near(vector.x, -0.5)).and(near(vector.y, 0.25)).and(near(vector.z, -1.75));
    const fragment = select(vec4(1, 0, 0, 1), vec4(0, 1, 0, 1), truncated);
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment, depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'float-remainder', pixel, expected: [0, 255, 0, 255], note: 'red: floored, or a wrong remainder' };
}

/**
 * literal-edges: the smallest i32, the largest u32, a float past 1e21, the f32 maximum, a fraction that rounds to 1 and
 * folded conversions, each added to a runtime zero, show green when they arrive as written. JS's own spellings of them were rejected by
 * Tint or ANGLE, or read as integers.
 */
async function caseLiteralEdges(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const zero = uniform(f32(0), 'zero');
    // each literal meets a runtime zero, so the compiler parses it rather than folding it away
    const intact = i32(zero)
        .add(i32(-2147483648))
        .add(i32(2147483647))
        .equal(i32(-1))
        .and(u32(zero).add(u32(4294967295)).equal(u32(4294967295)))
        .and(zero.add(f32(1e21)).greaterThan(f32(9.9e20)))
        .and(zero.add(f32(3.4028234663852886e38)).greaterThan(f32(3.4e38)))
        .and(zero.add(f32(0.99999999999)).equal(f32(1)))
        // conversions of literals fold as WGSL converts: bits reinterpreted between i32 and u32, floats truncated
        // and saturated
        .and(
            u32(zero)
                .add(u32(i32(-1)))
                .equal(u32(4294967295)),
        )
        .and(
            i32(zero)
                .add(i32(u32(4294967295)))
                .equal(i32(-1)),
        )
        .and(
            i32(zero)
                .add(i32(f32(3e10)))
                .equal(i32(2147483647)),
        )
        .and(
            u32(zero)
                .add(u32(f32(-1.5)))
                .equal(u32(0)),
        );
    const fragment = select(vec4(1, 0, 0, 1), vec4(0, 1, 0, 1), intact);
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment, depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'literal-edges', pixel, expected: [0, 255, 0, 255], note: 'red: a literal changed, black: not drawn' };
}

/**
 * uniform-array-flat: an array of vec4s set from a flat Float32Array, read in both stages, under std140 (each element
 * 16 bytes). The vertex stage offsets the triangle by element `instanceIndex * 2`, the fragment shows element 1. Read
 * as nested, the typed array packed as NaN and nothing was drawn.
 */
async function caseUniformArrayFlat(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const elements = new Uniform(d.sizedArray(d.vec4f, 3), new Float32Array([0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0]));
    const values = uniform(elements);
    const offset = index(values, i32(instanceIndex.mul(u32(2))));
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({
            vertex: vec4(attribute('position', d.vec3f).add(offset.xyz), f32(1)),
            fragment: index(values, i32(1)),
            depthTest: false,
        }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, clear: [1, 0, 0, 1] });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'uniform-array-flat', pixel, expected: [0, 255, 0, 255], note: 'red: nothing drawn, black: NaN colour' };
}

/**
 * mrt-unwritten-kept: a pass whose mrt() writes `output` alone leaves `normal` as the pass before left it. Its draw sets
 * `normal`'s draw buffer to NONE for its turn; drawn to, an output the shader never writes leaves it undefined. (Headless
 * Chromium's WebGL2 happens to keep it either way, so this passes there with or without the mask: it guards drivers
 * that take the spec at its word.)
 */
async function caseMrtUnwrittenKept(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(SIZE, SIZE, { attachments: { output: 'rgba8unorm', normal: 'rgba8unorm' } });
    const vertex = vec4(attribute('position', d.vec3f), f32(1));
    const both = mrt({ output: vec4(1, 0, 0, 1), normal: vec4(0, 1, 0, 1) });
    const outputOnly = mrt({ output: vec4(0, 0, 1, 1) });
    const first = new Mesh(createFullscreenTriangleGeometry(), new Material({ vertex, fragment: both, depthTest: false }));
    const second = new Mesh(createFullscreenTriangleGeometry(), new Material({ vertex, fragment: outputOnly, depthTest: false }));
    const show = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex, fragment: texture(target.textures[1] as Texture).sample(screenUV), depthTest: false }),
    );
    for (const mesh of [first, second, show]) mesh.updateWorldMatrix();

    const f = frame(renderer);
    const fill = f.pass({ target, mrt: both, clear: [0, 0, 0, 1] });
    fill.draw(first);
    fill.end();
    const partial = f.pass({ target, mrt: outputOnly, clear: false });
    partial.draw(second);
    partial.end();
    const screen = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1] });
    screen.draw(show);
    screen.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'mrt-unwritten-kept', pixel, expected: [0, 255, 0, 255], note: 'normal untouched by the second pass' };
}

/**
 * Shared MRT probe: render a fullscreen triangle into an N-attachment RenderTarget writing a distinct
 * constant color per attachment, then sample the LAST attachment's texture fullscreen and read back.
 *
 * `lazy` mirrors the RenderTextureNode flow that breaks the example: create the target with a single color
 * attachment (`count: 1`) at a small size, then lazily `push` the extra attachments (as the pass's
 * `getTexture()` does), then `setSize()` to the render size AFTER the extras are attached. This is the
 * exact ordering the pass produces: extra attachments minted at the initial size, then everyone
 * resized. `lazy:false` creates all N up front at the render size (the working `caseMrt` shape).
 */
async function mrtProbe(
    name: string,
    format: GPUTextureFormat,
    count: number,
    lazy: boolean,
    /**
     * When true, render once at 1x1 (allocating GL storage), THEN setSize to SIZE and render again —
     * the exact resize sequence the pass produces over frames. This exercises the re-allocation path
     * (a size change on an already-allocated render-target texture), which is where the example breaks.
     */
    resize = false,
): Promise<CaseResult> {
    const renderer = await newRenderer();

    // Distinct constant color per attachment; the last one is what we read back.
    const colors: Array<[number, number, number, number]> = [];
    for (let i = 0; i < count; i++) {
        colors.push([0.1 + i * 0.05, 0.3 + i * 0.1, 0.9 - i * 0.07, 1]);
    }
    const last = colors[count - 1];
    const names = Array.from({ length: count }, (_, i) => (i === 0 ? 'output' : `out${i}`));

    let rt: RenderTarget;
    // Initial size: `resize` starts at 1x1 (like the pass, whose _width/_height default to 1) so the
    // later setSize(SIZE) is a genuine re-allocation of already-allocated GL storage.
    const initial = resize ? 1 : SIZE;
    if (lazy) {
        // Mirror RenderTextureNode: single attachment created small, extras pushed, then resized.
        rt = createRenderTarget(initial, initial, { colorFormat: format, depthBuffer: true, count: 1 });
        rt.textures[0].name = names[0];
        for (let i = 1; i < count; i++) {
            const tex = new Texture({ width: rt.width, height: rt.height });
            tex.format = format;
            tex.isRenderTargetTexture = true;
            tex.generateMipmaps = false;
            tex.flipY = false;
            tex.name = names[i];
            tex._gpuTexture.isRenderTargetTexture = true;
            rt.textures.push(tex);
        }
        if (!resize) rt.setSize(SIZE, SIZE);
    } else {
        rt = createRenderTarget(initial, initial, { colorFormat: format, depthBuffer: true, count });
        for (const [i, t] of rt.textures.entries()) t.name = names[i];
    }

    const mrtFields: Record<string, ReturnType<typeof vec4>> = {};
    names.forEach((n, i) => {
        mrtFields[n] = vec4(colors[i][0], colors[i][1], colors[i][2], 1);
    });
    const mrtNode = mrt(mrtFields);

    const material1 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: mrtNode,
        depthTest: false,
    });
    const scene1 = new Scene();
    scene1.add(new Mesh(createFullscreenTriangleGeometry(), material1));
    const camera1 = new PerspectiveCamera();
    scene1.updateWorldMatrix();
    camera1.updateViewMatrix();

    const savedTarget = activeTarget;
    activeTarget = rt;
    activeMrt = mrtNode;
    activeClear = [0, 0, 0, 1];
    if (resize) {
        // Render once at the initial 1x1 size (allocates GL storage for every attachment), then resize
        // to SIZE and render again — the exact frame-over-frame sequence RenderTextureNode.updateBefore produces.
        renderScene(renderer, scene1, camera1);
        rt.setSize(SIZE, SIZE);
    }
    renderScene(renderer, scene1, camera1);
    activeMrt = null;
    activeTarget = savedTarget;

    // Sample the last attachment's texture fullscreen to the default (rgba8) framebuffer.
    activeClear = [0, 0, 0, 1];
    const material2 = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(rt.textures[count - 1] as Texture).sample(screenUV),
        depthTest: false,
    });
    const scene2 = new Scene();
    scene2.add(new Mesh(createFullscreenTriangleGeometry(), material2));
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name, pixel, expected: [u8(last[0]), u8(last[1]), u8(last[2]), 255] };
}

/** Probe (a): 4 rgba8unorm MRT attachments created up front — isolates attachment count from format/lazy. */
async function caseMrt4Rgba8(): Promise<CaseResult> {
    return mrtProbe('mrt4rgba8', 'rgba8unorm', 4, false);
}

/** Probe (b): 2 rgba16float MRT attachments created up front — isolates format from lazy-push. */
async function caseMrt2Rgba16f(): Promise<CaseResult> {
    return mrtProbe('mrt2rgba16f', 'rgba16float', 2, false);
}

/** Probe (c): 4 rgba16float MRT attachments created up front — format + count, no lazy push. */
async function caseMrt4Rgba16fUpfront(): Promise<CaseResult> {
    return mrtProbe('mrt4rgba16fupfront', 'rgba16float', 4, false);
}

/**
 * Regression: 4 rgba16float MRT attachments created LAZILY (push after construction), rendered once at
 * 1x1, then resized to SIZE and rendered again — the exact RenderTextureNode.setMRT + updateBefore(setSize) flow
 * the example uses. Fails before the fix (incomplete framebuffer / size mismatch from a re-allocation
 * that texStorage2D refuses on immutable storage), reads back the correct sampled pixel after.
 */
async function caseMrt4Rgba16fLazy(): Promise<CaseResult> {
    return mrtProbe('mrt4rgba16flazy', 'rgba16float', 4, true, true);
}

/**
 * Probe: a single-attachment rgba16float target, rendered once then resized and re-rendered. Isolates
 * "re-allocate on resize" from MRT/lazy — if THIS also fails, the bug is the immutable-storage resize
 * path, not anything MRT-specific.
 */
async function caseRtResizeRealloc(): Promise<CaseResult> {
    return mrtProbe('rt-resize-realloc', 'rgba16float', 1, false, true);
}

/**
 * cubemap: build a CubeTexture with a distinct constant color per face, then sample a fixed direction
 * (+Z → face index 4) on a fullscreen triangle and read back. Proves cube sampling picks the right
 * face on WebGL2. Face order: +X,-X,+Y,-Y,+Z,-Z.
 */
async function caseCubemap(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // Six 1x1 solid-color faces. +Z (index 4) is the one we sample toward.
    const faceColors: [number, number, number][] = [
        [0.9, 0.1, 0.1], // +X red
        [0.1, 0.6, 0.6], // -X teal
        [0.1, 0.8, 0.2], // +Y green
        [0.6, 0.2, 0.7], // -Y purple
        [0.2, 0.5, 0.9], // +Z blue  ← sampled
        [0.9, 0.8, 0.1], // -Z yellow
    ];
    const faces = faceColors.map(([r, g, b]) => ({
        data: new Uint8Array([u8(r), u8(g), u8(b), 255]),
        width: 1,
        height: 1,
    }));
    const cubeTex = new CubeTexture(faces, {
        format: 'rgba8unorm',
        magFilter: 'nearest',
        minFilter: 'nearest',
        generateMipmaps: false,
    });
    cubeTex.needsUpdate = true;

    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        // Sample toward +Z: picks the +Z face (index 4) = blue.
        fragment: cubeTexture(cubeTex).sample(vec3(0, 0, 1)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    const [r, g, b] = faceColors[4];
    return { name: 'cubemap', pixel, expected: [u8(r), u8(g), u8(b), 255] };
}

/**
 * array-layer-partial: upload a 2-layer array texture in full, then rewrite ONE layer's bytes in place
 * and queue only that layer via `addUpdateRegion({ z, depth: 1 })`. Sampling that layer must show the
 * new color, and the untouched layer must keep its old one. Proves the partial path writes the layer it
 * was asked for (and only that one) into already-immutable `texStorage3D` storage without re-allocating.
 */
async function caseArrayLayerPartial(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // Two 1x1 layers, packed contiguously: layer 0 red, layer 1 green.
    const packed = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
    const arrayTex = new ArrayTexture(packed, 1, 1, 2, {
        format: 'rgba8unorm',
        magFilter: 'nearest',
        minFilter: 'nearest',
        generateMipmaps: false,
    });
    arrayTex.needsUpdate = true;

    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: arrayTexture(arrayTex, i32(1)), // sample layer 1
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    // First render performs the full upload and establishes the immutable storage.
    renderScene(renderer, scene, camera);

    // Rewrite layer 1 to blue in place, and queue ONLY that layer.
    packed[4] = 0;
    packed[5] = 0;
    packed[6] = 255;
    arrayTex._gpuTexture.addUpdateRegion({ z: 1, depth: 1 });

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'array-layer-partial', pixel, expected: [0, 0, 255, 255] };
}

/**
 * array-layer-partial-untouched: the sibling assertion. Same setup, but sample layer 0 after queueing a
 * partial update of layer 1 only. Layer 0 must be untouched, so a `z` that leaked into the wrong layer
 * (or a widened write that swallowed its neighbour) shows up here.
 */
async function caseArrayLayerPartialUntouched(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const packed = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
    const arrayTex = new ArrayTexture(packed, 1, 1, 2, {
        format: 'rgba8unorm',
        magFilter: 'nearest',
        minFilter: 'nearest',
        generateMipmaps: false,
    });
    arrayTex.needsUpdate = true;

    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: arrayTexture(arrayTex, i32(0)), // sample layer 0
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);

    // Rewrite layer 1 only; layer 0 must not move.
    packed[4] = 0;
    packed[5] = 0;
    packed[6] = 255;
    arrayTex._gpuTexture.addUpdateRegion({ z: 1, depth: 1 });

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'array-layer-partial-untouched', pixel, expected: [255, 0, 0, 255] };
}

/**
 * subrect-partial: a 2x2 texture uploaded in full, then ONE texel rewritten in place and queued as a
 * 1x1 region. Sampling that texel must show the new color and its row-neighbour must not, so a write
 * that widened to the whole row (or ignored `x`) fails here. This is the WebGL2 unpack window
 * (UNPACK_ROW_LENGTH / SKIP_PIXELS / SKIP_ROWS) reading one box out of a packed buffer in place.
 */
async function caseSubrectPartial(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // 2x2 rgba8: (0,0) red, (1,0) green, (0,1) blue, (1,1) yellow.
    const texels = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]);
    const tex = new DataTexture(texels, 2, 2, {
        format: 'rgba8unorm',
        magFilter: 'nearest',
        minFilter: 'nearest',
        generateMipmaps: false,
    });
    tex.needsUpdate = true;

    // Sample texel (1,0) exactly: uv (0.75, 0.25).
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(tex).sample(vec2f(0.75, 0.25)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);

    // Rewrite ONLY texel (1,0) to magenta, and queue exactly that 1x1 box.
    texels[4] = 255;
    texels[5] = 0;
    texels[6] = 255;
    tex._gpuTexture.addUpdateRegion({ x: 1, y: 0, width: 1, height: 1 });

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'subrect-partial', pixel, expected: [255, 0, 255, 255] };
}

/**
 * subrect-partial-neighbour: the sibling assertion. Same 1x1 update of texel (1,0), but sample texel
 * (0,0). It must be untouched, so a region that ignored `x` and rewrote the whole row shows up here.
 */
async function caseSubrectPartialNeighbour(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const texels = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]);
    const tex = new DataTexture(texels, 2, 2, {
        format: 'rgba8unorm',
        magFilter: 'nearest',
        minFilter: 'nearest',
        generateMipmaps: false,
    });
    tex.needsUpdate = true;

    // Sample texel (0,0): uv (0.25, 0.25).
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(tex).sample(vec2f(0.25, 0.25)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);

    texels[4] = 255;
    texels[5] = 0;
    texels[6] = 255;
    tex._gpuTexture.addUpdateRegion({ x: 1, y: 0, width: 1, height: 1 });

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'subrect-partial-neighbour', pixel, expected: [255, 0, 0, 255] };
}

/**
 * cube-face-partial: same idea across `z` on a cube, where WebGL spells a face as its own bind target
 * rather than a z offset. Rewrite the +Z face (index 4) in place, queue `{ z: 4, depth: 1 }`, and sample
 * toward +Z. Proves `z` means the same face index the WebGPU backend passes as `origin.z`.
 */
async function caseCubeFacePartial(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const faceData = [
        new Uint8Array([230, 26, 26, 255]),
        new Uint8Array([26, 153, 153, 255]),
        new Uint8Array([26, 204, 51, 255]),
        new Uint8Array([153, 51, 179, 255]),
        new Uint8Array([51, 128, 230, 255]), // +Z, the one we rewrite
        new Uint8Array([230, 204, 26, 255]),
    ];
    const cubeTex = new CubeTexture(
        faceData.map((data) => ({ data, width: 1, height: 1 })),
        { format: 'rgba8unorm', magFilter: 'nearest', minFilter: 'nearest', generateMipmaps: false },
    );
    cubeTex.needsUpdate = true;

    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: cubeTexture(cubeTex).sample(vec3(0, 0, 1)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);

    // Rewrite the +Z face in place to magenta, and queue only that face.
    faceData[4][0] = 255;
    faceData[4][1] = 0;
    faceData[4][2] = 255;
    cubeTex._gpuTexture.addUpdateRegion({ z: 4, depth: 1 });

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'cube-face-partial', pixel, expected: [255, 0, 255, 255] };
}

/**
 * instanced: draw 2 instances of a fullscreen triangle where each instance's color comes from an
 * instanced vertex attribute; the second instance (drawn last, depth off) overwrites the first, so the
 * center pixel reads instance 1's color. Proves per-instance vertex attributes + instanced draw on
 * WebGL2 (instance divisor).
 */
async function caseInstanced(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // Per-instance colors: instance 0 red, instance 1 the known green we assert.
    const inst1: [number, number, number] = [0.2, 0.8, 0.4];
    const instanceColors = new Float32Array([0.9, 0.1, 0.1, inst1[0], inst1[1], inst1[2]]);
    const instColor = attribute(instanceColors, d.vec3f, { stride: 12, offset: 0, instanced: true });
    const vColor = varying(instColor, 'v_instColor');

    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(vColor, f32(1)),
        depthTest: false, // last instance wins at every pixel
    });
    const mesh = new Mesh(createFullscreenTriangleGeometry(), material);
    mesh.count = 2;

    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'instanced', pixel, expected: [u8(inst1[0]), u8(inst1[1]), u8(inst1[2]), 255] };
}

/**
 * unknown-format-unsupported: a DataTexture whose format the WebGL2 backend can't map must be
 * rejected with a clear error (not silently coerced to rgba8). Sample it and assert render() throws
 * naming the unsupported format. Green pixel iff it threw the expected message.
 */
async function caseUnknownFormatUnsupported(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const data = new Uint8Array(2 * 2 * 4);
    // A real GPUTextureFormat WebGL2 has no mapping for (compressed BC format).
    const tex = new DataTexture(data, 2, 2, { format: 'bc7-rgba-unorm' as never, magFilter: 'nearest', minFilter: 'nearest' });

    const geometry = createFullscreenTriangleGeometry();
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(tex).sample(screenUV),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(geometry, material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    let threw = false;
    let msg = '';
    try {
        renderScene(renderer, scene, camera);
    } catch (err) {
        threw = true;
        msg = err instanceof Error ? err.message : String(err);
    }
    renderer.dispose();
    const ok = threw && msg.includes('not supported on the WebGL2 backend') && msg.includes('bc7-rgba-unorm');
    return {
        name: 'fmt-unsupported',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: threw ? msg.slice(0, 60) : 'did not throw',
    };
}

/**
 * mrt-blend-unsupported: an MRT that asks for *differing* per-attachment blend modes can't be honored
 * on WebGL2 (one global blend state). Assert render() throws the per-attachment-blend error. Green
 * pixel iff it threw the expected message. (A uniform blend across targets is exercised by caseMrt.)
 */
async function caseMrtBlendUnsupported(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true, count: 2 });
    rt.textures[0].name = 'colA';
    rt.textures[1].name = 'colB';

    const mrtNode = mrt({
        colA: vec4(0.9, 0.1, 0.1, 1),
        colB: vec4(0.2, 0.5, 0.9, 1),
    });
    // Distinct per-target blends: colA additive, colB left at default (no blend) → differing.
    mrtNode.setBlendMode('colA', new BlendMode('additive'));

    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: mrtNode,
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    const savedTarget = activeTarget;
    activeTarget = rt;
    activeMrt = mrtNode;
    activeClear = [0, 0, 0, 1];

    let threw = false;
    let msg = '';
    try {
        renderScene(renderer, scene, camera);
    } catch (err) {
        threw = true;
        msg = err instanceof Error ? err.message : String(err);
    }
    activeMrt = null;
    activeTarget = savedTarget;
    renderer.dispose();
    const ok = threw && msg.includes('per-attachment blend modes are not supported on the WebGL2 backend');
    return {
        name: 'mrt-blend',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: threw ? msg.slice(0, 60) : 'did not throw',
    };
}

/**
 * cube-mips: render into every face of a CubeRenderTarget with generateMipmaps, then sample the cube.
 * All faces share one color, so the sampled value equals the drawn color; this exercises the
 * render-finish → generateMipmap(CUBE) path (it must not throw and must leave a sampleable, correctly-
 * colored cube). Mirrors CubeCamera's flag-flip: generateMipmaps is kept off until the final face so
 * the mip chain is filled exactly once, on the render that completes all six faces.
 */
async function caseCubeMips(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const rt = createCubeRenderTarget(SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true, generateMipmaps: true });

    const savedTarget = activeTarget;
    const savedClear = activeClear;
    activeTarget = rt;
    activeClear = [0, 0, 0, 1];
    // Half red, half black per face: a flat face makes every mip level identical, so the case would
    // pass with no chain at all. The flag-flip below is `CubeCamera`'s, and is what suppressed the
    // allocation until the chain length was captured at construction.
    const facePosition = attribute('position', d.vec3f);
    const faceClipY = varying(facePosition.y, 'vyCubeMips');
    const twoTone = new Material({
        vertex: vec4(facePosition, f32(1)),
        fragment: select(vec4(0, 0, 0, 1), vec4(1, 0, 0, 1), faceClipY.greaterThan(f32(0))),
        depthTest: false,
    });
    const wantMips = rt.texture.generateMipmaps;
    rt.texture.generateMipmaps = false;
    for (let face = 0; face < 6; face++) {
        if (face === 5) rt.texture.generateMipmaps = wantMips; // restore before the last face
        activeLayer = face;
        const scene = new Scene();
        scene.add(new Mesh(createFullscreenTriangleGeometry(), twoTone));
        const camera = new PerspectiveCamera();
        scene.updateWorldMatrix();
        camera.updateViewMatrix();
        renderScene(renderer, scene, camera);
    }
    activeTarget = savedTarget;
    activeLayer = undefined;
    activeClear = savedClear;

    activeClear = [0, 0, 0, 1];
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        // The 1x1 level, the face average, so it does not depend on which way GL stored the rows.
        fragment: cubeTexture(rt.texture)
            .level(f32(6))
            .sample(vec3(0, 0.6, 1)),
        depthTest: false,
    });
    const scene2 = new Scene();
    scene2.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    const blended = pixel[0] > 90 && pixel[0] < 165;
    return {
        name: 'cube-mips',
        pixel: blended ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `level 6 red=${pixel[0]}; a chain suppressed at allocation clamps to level 0 and reads 0 or 255`,
    };
}

/**
 * cube-camera: drive CubeCamera.update over an empty scene whose cube target clears to a known
 * colour, then sample the **-X** face. That face is only written if `PassDesc.layer` reaches
 * `CubeRenderTarget.activeFace`; if the layer wiring were dead every pass would write face 0 and
 * this read would come back as untouched texture rather than the clear colour.
 */
/**
 * draw-opts: one mesh, drawn twice in one pass, differing only by `DrawOptions.range`. The geometry is a
 * two-triangle strip: indices 0..2 cover the left half GREEN, 3..5 the right half RED. Both submissions
 * share a geometry whose own `drawRange` covers everything, so if `range` were ignored each draw would
 * cover the whole screen and the last one would win. Reading the LEFT half proves the override landed.
 */
async function caseDrawOpts(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const geometry = new Geometry();
    // Two clip-space triangles: left half, then right half.
    geometry.setBuffer(
        'position',
        new GpuBuffer(d.vec3f, {
            data: new Float32Array([
                -1, -1, 0, 0, -1, 0, -1, 1, 0, 0, -1, 0, 0, 1, 0, -1, 1, 0, 0, -1, 0, 1, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0, 0, 1,
                0,
            ]),
            usage: 'vertex',
        }),
    );

    const position = attribute('position', d.vec3f);
    const green = new Mesh(
        geometry,
        new Material({ vertex: vec4(position, f32(1)), fragment: vec4(0, 1, 0, 1), depthTest: false }),
    );
    const red = new Mesh(
        geometry,
        new Material({ vertex: vec4(position, f32(1)), fragment: vec4(1, 0, 0, 1), depthTest: false }),
    );
    green.updateWorldMatrix();
    red.updateWorldMatrix();

    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];

    const f = frame(renderer);
    const pass = f.pass({ target, camera, label: 'draw-opts' });
    pass.draw(green, { range: { start: 0, count: 6 } });
    pass.draw(red, { range: { start: 6, count: 6 } });
    pass.end();
    f.submit();

    const pixel = readAt(renderer.backend.gl!, 4, CENTER);
    renderer.dispose();
    return { name: 'draw-opts', pixel, expected: [0, 255, 0, 255] };
}

/**
 * clear-depth: reversed-Z. The pass clears depth to 0 and the material tests 'greater', so a fragment
 * at depth 0.5 passes only because the buffer started at 0. With the old hardcoded clear of 1.0 the
 * test fails everywhere and the clear colour shows through, so this reads green only if
 * `PassDesc.clearDepth` reached the attachment.
 */
async function caseClearDepth(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const position = attribute('position', d.vec3f);
    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({
            vertex: vec4(position, f32(1)),
            fragment: vec4(0, 1, 0, 1),
            depth: f32(0.5),
            depthTest: true,
            depthCompare: 'greater',
        }),
    );
    mesh.updateWorldMatrix();

    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const target = renderer.backend.target;
    target.clearColor = [1, 0, 0, 1];

    const f = frame(renderer);
    const pass = f.pass({ target, camera, clearDepth: 0, label: 'clear-depth' });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'clear-depth', pixel, expected: [0, 255, 0, 255] };
}

/**
 * clear-depth-only: two passes to one target. The first writes GREEN at depth 0.5. The second
 * preserves colour (`clear: false`) but clears depth to 0, then draws BLUE at 0.5 with a 'greater'
 * compare. Blue only wins if depth really was cleared while colour was kept; if the flags were still
 * combined the depth clear would be dropped and 0.5 > 0.5 would fail, leaving green.
 */
async function caseClearDepthOnly(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const position = attribute('position', d.vec3f);
    const at = (r: number, g: number, b: number) =>
        new Mesh(
            createFullscreenTriangleGeometry(),
            new Material({
                vertex: vec4(position, f32(1)),
                fragment: vec4(r, g, b, 1),
                depth: f32(0.5),
                depthTest: true,
                depthCompare: 'greater',
            }),
        );
    const green = at(0, 1, 0);
    const blue = at(0, 0, 1);
    green.updateWorldMatrix();
    blue.updateWorldMatrix();

    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];

    const f = frame(renderer);

    const first = f.pass({ target, camera, clearDepth: 0, label: 'write-depth' });
    first.draw(green);
    first.end();

    const second = f.pass({ target, camera, clear: false, clearDepth: 0, label: 'clear-depth-only' });
    second.draw(blue);
    second.end();

    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'clear-depth-only', pixel, expected: [0, 0, 255, 255] };
}

/**
 * clear-selective: a pass with no draws is a clear, so its per-attachment flags have to reach the load
 * ops. Draw RED, then open an empty pass that clears depth only. Colour must survive: clearing it too
 * would leave the canvas black, and skipping the clear entirely would look identical to a correct
 * colour-preserving one, so a second empty pass clearing colour follows and must turn it blue.
 */
async function caseClearSelective(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const position = attribute('position', d.vec3f);
    const red = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(position, f32(1)), fragment: vec4(1, 0, 0, 1), depthTest: false }),
    );
    red.updateWorldMatrix();

    const scene = new Scene();
    scene.add(red);
    scene.updateWorldMatrix();
    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    activeClear = [0, 0, 1, 1];
    renderScene(renderer, scene, camera);

    clearPass(renderer, { clear: false });
    const preserved = readCenter(renderer.backend.gl!);

    clearPass(renderer, { clear: activeClear });
    const cleared = readCenter(renderer.backend.gl!);

    renderer.dispose();
    const ok = isRed([...preserved]) && cleared[2] > 200 && cleared[0] < 60;
    return {
        name: 'clear-selective',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `depth-only clear left ${preserved.slice(0, 3)}, colour clear left ${cleared.slice(0, 3)}`,
    };
}

/**
 * draw-material: the per-submission material override, which is how the plan says to express a depth
 * or outline variant: two Materials over ONE shared vertex node, so the vertex stage cannot drift.
 * The mesh owns the red material; the submission asks for the green one built on the same vertex node.
 */
async function caseDrawMaterial(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const position = attribute('position', d.vec3f);
    const sharedVertex = vec4(position, f32(1));
    const geometry = createFullscreenTriangleGeometry();

    const mesh = new Mesh(geometry, new Material({ vertex: sharedVertex, fragment: vec4(1, 0, 0, 1), depthTest: false }));
    const variant = new Material({ vertex: sharedVertex, fragment: vec4(0, 1, 0, 1), depthTest: false });
    mesh.updateWorldMatrix();

    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];

    const f = frame(renderer);
    const pass = f.pass({ target, camera, label: 'draw-material' });
    pass.draw(mesh, { material: variant });
    pass.end();
    f.submit();

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'draw-material', pixel, expected: [0, 255, 0, 255] };
}

/**
 * buffer-swap: a VAO bakes in the GL buffer bound when it was created, so replacing a geometry's named
 * buffer must rebuild it. Draw a triangle covering the LEFT half, swap `position` for one covering the
 * RIGHT half, draw again. Reading the RIGHT half returns green only if the VAO followed the swap.
 */
async function caseBufferSwap(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const left = new Float32Array([-1, -1, 0, 0, -1, 0, -1, 1, 0]);
    const right = new Float32Array([0, -1, 0, 1, -1, 0, 1, 1, 0]);

    const geometry = new Geometry();
    geometry.setBuffer('position', new GpuBuffer(d.vec3f, { data: left, usage: 'vertex' }));

    const position = attribute('position', d.vec3f);
    const mesh = new Mesh(
        geometry,
        new Material({ vertex: vec4(position, f32(1)), fragment: vec4(0, 1, 0, 1), depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();
    const target = renderer.backend.target;
    target.clearColor = [0, 0, 0, 1];

    const draw = () => {
        const f = frame(renderer);
        const pass = f.pass({ target, camera, label: 'buffer-swap' });
        pass.draw(mesh);
        pass.end();
        f.submit();
    };

    draw();
    geometry.setBuffer('position', new GpuBuffer(d.vec3f, { data: right, usage: 'vertex' }));
    draw();

    const pixel = readAt(renderer.backend.gl!, SIZE - 4, CENTER);
    renderer.dispose();
    return { name: 'buffer-swap', pixel, expected: [0, 255, 0, 255] };
}

async function caseCubeCamera(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const rt = createCubeRenderTarget(SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const faceColor: [number, number, number, number] = [0.2, 0.8, 0.4, 1];
    rt.clearColor = faceColor;

    const cubeCamera = new CubeCamera(0.1, 100, rt);
    cubeCamera.updateWorldMatrix();

    const empty = new Scene();
    empty.updateWorldMatrix();
    const cubeFrame = frame(renderer);
    cubeCamera.update(cubeFrame, empty);
    cubeFrame.submit();

    activeClear = [0, 0, 0, 1];
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: cubeTexture(rt.texture).sample(vec3(-1, 0, 0)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'cube-camera', pixel, expected: [u8(faceColor[0]), u8(faceColor[1]), u8(faceColor[2]), 255] };
}

// NOTE: a uint8 index-buffer render case is intentionally omitted. The WebGL backend now maps
// Uint8Array indices to UNSIGNED_BYTE correctly (geometries.ts glIndexType), but that path is not
// reachable through the public API: core `GpuBuffer` rejects any index buffer whose array isn't a
// Uint16Array/Uint32Array (gpu-buffer.ts validation). So a uint8 index buffer can't be constructed to
// drive this case end-to-end; the fix is covered defensively + by tsc/build.

/**
 * bgra8unorm-unsupported: bgra8unorm has no WebGL2 core internal format; uploading as RGBA8 would
 * silently swap the B/R channels (wrong colors). Assert the backend throws rather than corrupting the
 * result. Green pixel iff it threw the expected message.
 */
async function caseBgra8Unsupported(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const data = new Uint8Array(2 * 2 * 4);
    const tex = new DataTexture(data, 2, 2, { format: 'bgra8unorm', magFilter: 'nearest', minFilter: 'nearest' });

    const geometry = createFullscreenTriangleGeometry();
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: texture(tex).sample(screenUV),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(geometry, material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    let threw = false;
    let msg = '';
    try {
        renderScene(renderer, scene, camera);
    } catch (err) {
        threw = true;
        msg = err instanceof Error ? err.message : String(err);
    }
    renderer.dispose();
    const ok = threw && msg.includes('bgra8unorm is not supported on the WebGL2 backend');
    return {
        name: 'bgra8-unsupported',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: threw ? msg.slice(0, 60) : 'did not throw',
    };
}

// -------------------------------------------------------------------------------------------------
// Transform feedback (Phase 2). These read the TF OUTPUT buffer back directly via raw
// gl.getBufferSubData (test-side; `readBuffer` is the public path) and assert exact values — the strongest
// proof the kernel actually ran. Pass/fail is encoded as a green/red pixel like the other cases.
// -------------------------------------------------------------------------------------------------

/** Read a GpuBuffer's TF output GL buffer back into a Float32Array (raw, test-side). */
function readTfFloat32(renderer: Renderer<WebGLBackend>, buffer: GpuBuffer, length: number): Float32Array {
    const gl = renderer.backend.gl!;
    const glBuf = renderer.backend.getTransformFeedbackGlBuffer(buffer);
    if (!glBuf) throw new Error('no GL buffer for TF output (was transformFeedback() run?)');
    const out = new Float32Array(length);
    gl.bindBuffer(gl.ARRAY_BUFFER, glBuf);
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, out);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return out;
}

/** tf-add: pos' = pos + vel over N vec4 elements; read output back and assert exact per-component. */
async function caseTransformFeedback(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;

    // N vec4s: pos = (i, i+0.5, i+1, i+1.5); vel = (1, 2, 3, 4).
    const posData = new Float32Array(N * 4);
    const velData = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
        posData[i * 4 + 0] = i;
        posData[i * 4 + 1] = i + 0.5;
        posData[i * 4 + 2] = i + 1;
        posData[i * 4 + 3] = i + 1.5;
        velData[i * 4 + 0] = 1;
        velData[i * 4 + 1] = 2;
        velData[i * 4 + 2] = 3;
        velData[i * 4 + 3] = 4;
    }
    const bufA = new GpuBuffer(d.vec4f, { data: posData });
    const velBuf = new GpuBuffer(d.vec4f, { data: velData });
    const bufB = new GpuBuffer(d.vec4f, { count: N });

    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    runTf(renderer, kernel, { inputs: { pos: bufA, vel: velBuf }, outputs: { pos: bufB }, count: N });

    const got = readTfFloat32(renderer, bufB, N * 4);
    let ok = true;
    let note = '';
    for (let i = 0; i < N * 4; i++) {
        const expected = posData[i] + velData[i];
        if (Math.abs(got[i] - expected) > 1e-4) {
            ok = false;
            note = `idx ${i}: got ${got[i]}, want ${expected}`;
            break;
        }
    }
    if (ok) note = `[${Array.from(got.slice(0, 4)).join(', ')}] …`;
    renderer.dispose();
    return {
        name: 'tf-add',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note,
    };
}

/** tf-pingpong: run twice swapping in/out; assert value advanced by 2*vel. */
async function caseTransformFeedbackPingPong(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;
    const posData = new Float32Array(N * 4);
    const velData = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
        for (let c = 0; c < 4; c++) {
            posData[i * 4 + c] = i * 4 + c;
            velData[i * 4 + c] = c + 1; // (1,2,3,4)
        }
    }
    let front = new GpuBuffer(d.vec4f, { data: posData });
    let back = new GpuBuffer(d.vec4f, { count: N });
    const velBuf = new GpuBuffer(d.vec4f, { data: velData });

    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    // Step 1: front → back.
    runTf(renderer, kernel, { inputs: { pos: front, vel: velBuf }, outputs: { pos: back }, count: N });
    [front, back] = [back, front];
    // Step 2: front(=old back) → back(=old front). back must hold pos + 2*vel.
    runTf(renderer, kernel, { inputs: { pos: front, vel: velBuf }, outputs: { pos: back }, count: N });

    // `back` now (after the second swap target) holds the twice-advanced values.
    const got = readTfFloat32(renderer, back, N * 4);
    let ok = true;
    let note = '';
    for (let i = 0; i < N * 4; i++) {
        const expected = posData[i] + 2 * velData[i];
        if (Math.abs(got[i] - expected) > 1e-4) {
            ok = false;
            note = `idx ${i}: got ${got[i]}, want ${expected}`;
            break;
        }
    }
    if (ok) note = `advanced by 2*vel: [${Array.from(got.slice(0, 4)).join(', ')}] …`;
    renderer.dispose();
    return {
        name: 'tf-pingpong',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note,
    };
}

/**
 * tf-readback: run a particles-style kernel (pos' = pos + vel), then read the output buffer back via
 * the PUBLIC async API `readBuffer(renderer, outBuf)` (the real Phase-3 copyBufferSubData + fence
 * path — NOT raw getBufferSubData). Asserts exact per-component values. Because the fence is polled
 * across event-loop ticks, this also regression-guards the yield: a synchronous busy-loop would time
 * out on SwiftShader and this case would throw/fail rather than pass.
 */
async function caseTransformFeedbackReadbackAsync(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;

    // N vec4s: pos = (i, i+0.5, i+1, i+1.5); vel = (1, 2, 3, 4).
    const posData = new Float32Array(N * 4);
    const velData = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
        posData[i * 4 + 0] = i;
        posData[i * 4 + 1] = i + 0.5;
        posData[i * 4 + 2] = i + 1;
        posData[i * 4 + 3] = i + 1.5;
        velData[i * 4 + 0] = 1;
        velData[i * 4 + 1] = 2;
        velData[i * 4 + 2] = 3;
        velData[i * 4 + 3] = 4;
    }
    const bufA = new GpuBuffer(d.vec4f, { data: posData });
    const velBuf = new GpuBuffer(d.vec4f, { data: velData });
    const bufB = new GpuBuffer(d.vec4f, { count: N });

    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    runTf(renderer, kernel, { inputs: { pos: bufA, vel: velBuf }, outputs: { pos: bufB }, count: N });

    // The real async fence path — this is what Phase 3 delivers.
    const got = await readBuffer(renderer, bufB);
    let ok = got instanceof Float32Array && got.length === N * 4;
    let note = '';
    if (!ok) {
        note = `bad result: len ${got.length}, ctor ${got.constructor.name}`;
    } else {
        for (let i = 0; i < N * 4; i++) {
            const expected = posData[i] + velData[i];
            if (Math.abs(got[i] - expected) > 1e-4) {
                ok = false;
                note = `idx ${i}: got ${got[i]}, want ${expected}`;
                break;
            }
        }
    }
    if (ok) note = `readBuffer → [${Array.from(got.slice(0, 4)).join(', ')}] …`;
    renderer.dispose();
    return {
        name: 'tf-readback',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note,
    };
}

/**
 * tf-uniform (Phase 4): a kernel `pos' = pos + vel * dt` where `dt = uniform('dt', d.f32)`. Sets
 * dt=0.5, runs, asserts pos' == pos + 0.5*vel exactly; then sets dt=2.0, runs again, and asserts
 * pos' == pos + 2.0*vel — proving the UBO is RE-PACKED per dispatch (a changed uniform takes effect).
 * This exercises the standalone std140 UBO path (updateAndBindStandaloneUniformGroup).
 */
async function caseTransformFeedbackUniform(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;

    const posData = new Float32Array(N * 4);
    const velData = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
        for (let c = 0; c < 4; c++) {
            posData[i * 4 + c] = i * 4 + c;
            velData[i * 4 + c] = c + 1; // (1,2,3,4)
        }
    }
    const posBuf = new GpuBuffer(d.vec4f, { data: posData });
    const velBuf = new GpuBuffer(d.vec4f, { data: velData });
    const outBuf = new GpuBuffer(d.vec4f, { count: N });

    const dt = uniform('dt', d.f32);
    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel.mul(dt)) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    // First dispatch with dt = 0.5.
    dt.value = 0.5;
    runTf(renderer, kernel, { inputs: { pos: posBuf, vel: velBuf }, outputs: { pos: outBuf }, count: N });
    const got1 = readTfFloat32(renderer, outBuf, N * 4);

    let ok = true;
    let note = '';
    for (let i = 0; i < N * 4 && ok; i++) {
        const expected = posData[i] + 0.5 * velData[i];
        if (Math.abs(got1[i] - expected) > 1e-4) {
            ok = false;
            note = `dt=0.5 idx ${i}: got ${got1[i]}, want ${expected}`;
        }
    }

    // Second dispatch with dt = 2.0 — must take effect (per-dispatch re-pack).
    if (ok) {
        dt.value = 2.0;
        runTf(renderer, kernel, {
            inputs: { pos: posBuf, vel: velBuf },
            outputs: { pos: outBuf },
            count: N,
        });
        const got2 = readTfFloat32(renderer, outBuf, N * 4);
        for (let i = 0; i < N * 4 && ok; i++) {
            const expected = posData[i] + 2.0 * velData[i];
            if (Math.abs(got2[i] - expected) > 1e-4) {
                ok = false;
                note = `dt=2.0 idx ${i}: got ${got2[i]}, want ${expected}`;
            }
        }
        if (ok) note = `dt 0.5→2.0 re-packed: [${Array.from(got2.slice(0, 4)).join(', ')}] …`;
    }

    renderer.dispose();
    return {
        name: 'tf-uniform',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note,
    };
}

/**
 * tf-neighbour (Phase 4, boids-lite): each element reads texel (i+1) from an explicit rgba32float
 * DataTexture via textureLoad (`texture(dataTex).load(vec2i(i+1, 0), 0)`) and returns
 * `pos + neighbour`. Proves explicit random reads work with no hidden mirror — the standalone
 * texture-binding path (bindStandaloneTextures). Asserts exact per-component values against the
 * texels the test uploaded.
 */
async function caseTransformFeedbackNeighbour(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;

    // pos = (i, i, i, i). A data texture of width N+1 whose texel j = (j*10, j*10+1, j*10+2, j*10+3).
    const posData = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
        for (let c = 0; c < 4; c++) posData[i * 4 + c] = i;
    }
    const posBuf = new GpuBuffer(d.vec4f, { data: posData });
    const outBuf = new GpuBuffer(d.vec4f, { count: N });

    const TW = N + 1;
    const texData = new Float32Array(TW * 4);
    for (let j = 0; j < TW; j++) {
        texData[j * 4 + 0] = j * 10;
        texData[j * 4 + 1] = j * 10 + 1;
        texData[j * 4 + 2] = j * 10 + 2;
        texData[j * 4 + 3] = j * 10 + 3;
    }
    // rgba32float + nearest so `.load` (texelFetch, no filtering) reads the exact bytes back.
    const dataTex = new DataTexture(texData, TW, 1, {
        format: 'rgba32float',
        magFilter: 'nearest',
        minFilter: 'nearest',
    });

    const kernel = transformFeedback(
        (io) => {
            const i = vertexIndex.toI32();
            const neighbour = texture(dataTex).load(vec2i(i.add(i32(1)), i32(0)), i32(0));
            return { pos: io.pos.add(neighbour) };
        },
        {
            inputs: { pos: d.vec4f },
            outputs: { pos: d.vec4f },
        },
    );

    runTf(renderer, kernel, { inputs: { pos: posBuf }, outputs: { pos: outBuf }, count: N });
    const got = readTfFloat32(renderer, outBuf, N * 4);

    let ok = true;
    let note = '';
    for (let i = 0; i < N && ok; i++) {
        const j = i + 1; // element i reads texel i+1
        for (let c = 0; c < 4; c++) {
            const expected = posData[i * 4 + c] + (j * 10 + c);
            if (Math.abs(got[i * 4 + c] - expected) > 1e-4) {
                ok = false;
                note = `elem ${i} c${c}: got ${got[i * 4 + c]}, want ${expected}`;
                break;
            }
        }
    }
    if (ok) note = `neighbour gather: [${Array.from(got.slice(0, 4)).join(', ')}] …`;

    renderer.dispose();
    return {
        name: 'tf-neighbour',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note,
    };
}

/**
 * tf-pass: the same kernel through `f.transformFeedback()`, with a render pass on the same frame
 * after it. Proves the pass runs at its own `end()` and in sequence, which is the claim that moved
 * transform feedback onto the frame in 6.97; `tf-add` covers the out-of-band method beside it.
 */
async function caseTransformFeedbackPass(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [1, 0, 0, 1];

    const N = 4;
    const input = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4).fill(3) });
    const output = new GpuBuffer(d.vec4f, { count: N });
    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.pos) }), {
        inputs: { pos: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    const mesh = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({ vertex: vec4(attribute('position', d.vec3f), f32(1)), fragment: vec4(0, 1, 0, 1), depthTest: false }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const sim = f.transformFeedback();
    sim.dispatch(kernel, { inputs: { pos: input }, outputs: { pos: output }, count: N });
    sim.end();
    const pass = f.pass({ target: renderer.backend.target, camera: new PerspectiveCamera() });
    pass.draw(mesh);
    pass.end();
    f.submit();

    const doubled = readTfFloat32(renderer, output, N * 4).every((v) => Math.abs(v - 6) < 1e-5);
    const drawn = readAt(renderer.backend.gl!, CENTER, CENTER);
    renderer.dispose();

    const ok = doubled && drawn[1] > 200 && drawn[0] < 60;
    return {
        name: 'tf-pass',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `doubled=${doubled} drawn=${Array.from(drawn).join(',')}`,
    };
}

/**
 * draw-uniform-within-pass: one mesh drawn twice in one pass, its uniforms changed between the draws.
 * Each draw reads the values it was recorded with, so the left half is red and the right half green.
 */
async function caseDrawUniformWithinPass(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const quad = new Geometry();
    quad.setBuffer(
        'position',
        new GpuBuffer(d.vec3f, {
            data: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]),
            usage: 'vertex',
        }),
    );
    const offsetUniform = new Uniform(d.f32, 0);
    const colourUniform = new Uniform(d.vec4f, [0, 0, 0, 1]);
    const position = attribute('position', d.vec3f);
    const mesh = new Mesh(
        quad,
        new Material({
            vertex: vec4(position.x.mul(f32(0.5)).add(uniform(offsetUniform)), position.y, f32(0), f32(1)),
            fragment: uniform(colourUniform),
            depthTest: false,
        }),
    );
    mesh.updateWorldMatrix();

    const f = frame(renderer);
    const pass = f.pass({ target: renderer.backend.target, camera: new PerspectiveCamera(), clear: [0, 0, 0, 1] });
    offsetUniform.value = -0.5;
    colourUniform.value = [1, 0, 0, 1];
    pass.draw(mesh);
    offsetUniform.value = 0.5;
    colourUniform.value = [0, 1, 0, 1];
    pass.draw(mesh);
    pass.end();
    f.submit();

    const gl = renderer.backend.gl!;
    const left = readAt(gl, SIZE / 4, CENTER);
    const right = readAt(gl, (SIZE * 3) / 4, CENTER);
    renderer.dispose();
    return {
        name: 'draw-uniform-within-pass',
        pixel: [left[0], right[1], left[1] + right[0], 255],
        expected: [255, 255, 0, 255],
        note: `left=${left.join(',')} right=${right.join(',')}; a black left means the first draw read the second draw values`,
    };
}

/**
 * tf-uniform-within-pass: one kernel dispatched twice in one transform-feedback pass, `dt` changed
 * between the dispatches. Each dispatch reads the `dt` it was recorded with.
 */
async function caseTransformFeedbackUniformWithinPass(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;
    const posBuf = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4).fill(1) });
    const velBuf = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4).fill(1) });
    const halfStep = new GpuBuffer(d.vec4f, { count: N });
    const doubleStep = new GpuBuffer(d.vec4f, { count: N });

    const dt = uniform('dt', d.f32);
    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel.mul(dt)) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    const f = frame(renderer);
    const pass = f.transformFeedback();
    dt.value = 0.5;
    pass.dispatch(kernel, { inputs: { pos: posBuf, vel: velBuf }, outputs: { pos: halfStep }, count: N });
    dt.value = 2;
    pass.dispatch(kernel, { inputs: { pos: posBuf, vel: velBuf }, outputs: { pos: doubleStep }, count: N });
    pass.end();
    f.submit();

    const first = readTfFloat32(renderer, halfStep, N * 4);
    const second = readTfFloat32(renderer, doubleStep, N * 4);
    renderer.dispose();

    const ok = first.every((v) => Math.abs(v - 1.5) < 1e-5) && second.every((v) => Math.abs(v - 3) < 1e-5);
    return {
        name: 'tf-uniform-within-pass',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `first=${first[0]} (want 1.5) second=${second[0]} (want 3)`,
    };
}

/**
 * tf-unbound: a missing output buffer throws before any GL state is touched. The check used to sit
 * past `useProgram`, the VAO bind and `bindTransformFeedback`, so the throw left all three bound with
 * nothing unwinding them. Reads the bindings back rather than the pixels, since that is the leak.
 */
async function caseTransformFeedbackUnboundOutput(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;
    const posBuf = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4) });
    const velBuf = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4) });

    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    const gl = renderer.backend.gl!;
    let threw = false;
    try {
        runTf(renderer, kernel, {
            inputs: { pos: posBuf, vel: velBuf },
            outputs: {},
            count: N,
        });
    } catch {
        threw = true;
    }

    const tfBinding = gl.getParameter(gl.TRANSFORM_FEEDBACK_BINDING);
    const program = gl.getParameter(gl.CURRENT_PROGRAM);
    const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    renderer.dispose();

    const clean = threw && tfBinding === null && program === null && vao === null;
    return {
        name: 'tf-unbound',
        pixel: clean ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: threw ? `tf=${tfBinding === null} prog=${program === null} vao=${vao === null}` : 'did not throw',
    };
}

/** tf-alias-guard: same buffer as input and output must throw. */
async function caseTransformFeedbackAliasGuard(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;
    const shared = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4) });
    const velBuf = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4) });

    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
    });

    let threw = false;
    let msg = '';
    try {
        runTf(renderer, kernel, {
            inputs: { pos: shared, vel: velBuf },
            outputs: { pos: shared },
            count: N,
        });
    } catch (err) {
        threw = true;
        msg = err instanceof Error ? err.message : String(err);
    }
    renderer.dispose();
    const ok = threw && msg.includes("output buffer can't also be an input");
    return {
        name: 'tf-alias',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: threw ? msg.slice(0, 60) : 'did not throw',
    };
}

/**
 * batched-draws: `mesh.draws` issues two instanced sub-draws over one indexed box, each with its own
 * `firstInstance`. A 2×1 data texture holds instance 0 = red, instance 1 = green; the color is read in
 * the VERTEX stage (gl_InstanceID is vertex-only in GLSL) by `instanceIndex` — base-inclusive
 * (`u_drawBase + gl_InstanceID`) — and passed to the fragment via a varying. Both sub-draws fill the
 * view with depthTest off, so the CENTER pixel is the LAST sub-draw's color. `order` picks which
 * firstInstance is drawn last: [0,1] ⇒ last is instance 1 ⇒ green; [1,0] ⇒ last is instance 0 ⇒ red.
 * A broken firstInstance (u_drawBase not applied) makes every sub-draw read instance 0 ⇒ always red,
 * so the [0,1]⇒green case is the one that fails if the base isn't wired.
 */
async function batchedDrawsCase(
    name: string,
    order: [number, number],
    expected: [number, number, number, number],
): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // 2×1 rgba8unorm: instance 0 = red, instance 1 = green.
    const data = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
    const tex = new DataTexture(data, 2, 1, { format: 'rgba8unorm', magFilter: 'nearest', minFilter: 'nearest' });

    const geometry = createBoxGeometry(1, 1, 1);
    const position = attribute('position', d.vec3f);
    const clip = mul(cameraProjectionMatrix, mul(cameraViewMatrix, mul(modelWorldMatrix, vec4(position, f32(1)))));
    // Load per-instance color in the vertex stage (instanceIndex → gl_InstanceID is vertex-only),
    // carry it to the fragment as a (constant-per-primitive) varying.
    const instColor = texture(tex).load(vec2i(instanceIndex.toI32(), i32(0)), i32(0));
    const vColor = varying(instColor, 'vColor');
    const material = new Material({ vertex: clip, fragment: vColor, depthTest: false });

    const mesh = new Mesh(geometry, material);
    const indexCount = geometry.index!.array!.length;
    mesh.draws = order.map((firstInstance) => ({ indexCount, instanceCount: 1, firstIndex: 0, firstInstance }));

    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera(Math.PI / 4, 1, 0.1, 100);
    camera.position[2] = 3;
    scene.add(camera);
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name, pixel, expected };
}

/** batched-draws order [0,1] ⇒ last sub-draw is instance 1 ⇒ green. Fails if firstInstance is ignored. */
async function caseBatchedDrawsGreen(): Promise<CaseResult> {
    return batchedDrawsCase('batched-draws-g', [0, 1], [0, 255, 0, 255]);
}

/** batched-draws order [1,0] ⇒ last sub-draw is instance 0 ⇒ red (proves the other base too). */
async function caseBatchedDrawsRed(): Promise<CaseResult> {
    return batchedDrawsCase('batched-draws-r', [1, 0], [255, 0, 0, 255]);
}

/**
 * batched-draws-nonindexed: the same proof for the NON-indexed path. The fullscreen triangle has no
 * index buffer, so `mesh.draws` uses the `{ vertexCount, firstVertex, ... }` variant → the
 * drawArraysInstanced / draw path. Two sub-draws (firstInstance 0 then 1), center = last = instance 1
 * = green; a broken firstInstance would read instance 0 for both ⇒ red.
 */
async function caseBatchedDrawsNonIndexed(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const data = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]); // instance 0 = red, instance 1 = green
    const tex = new DataTexture(data, 2, 1, { format: 'rgba8unorm', magFilter: 'nearest', minFilter: 'nearest' });

    const geometry = createFullscreenTriangleGeometry(); // non-indexed (3 vertices)
    const position = attribute('position', d.vec3f);
    const instColor = texture(tex).load(vec2i(instanceIndex.toI32(), i32(0)), i32(0));
    const vColor = varying(instColor, 'vColor');
    const material = new Material({ vertex: vec4(position, f32(1)), fragment: vColor, depthTest: false });

    const mesh = new Mesh(geometry, material);
    const vertexCount = geometry.buffers.get('position')!.count;
    mesh.draws = [
        { vertexCount, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
        { vertexCount, instanceCount: 1, firstVertex: 0, firstInstance: 1 },
    ];

    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'batched-draws-nonindexed', pixel, expected: [0, 255, 0, 255] };
}

/**
 * integer-texture (rgba32uint): a 1×1 RGBA32UI DataTexture with known raw-`u32` channels, read via
 * `texture(tex).load(...)` → `uvec4` (usampler2D + integer texelFetch) and converted to a color.
 * Proves WebGL2 integer-texture support end-to-end: the RGBA32UI format upload, the `usampler2D`
 * declaration, and integer `texelFetch`. A regression (sampler2D / float path) would misread it.
 */
async function caseIntegerTexture(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // 1×1 rgba32uint: one texel = (64, 128, 192, 255) as raw u32 channels.
    const tex = new DataTexture(new Uint32Array([64, 128, 192, 255]), 1, 1, {
        format: 'rgba32uint',
        magFilter: 'nearest',
        minFilter: 'nearest',
    });

    const texel = texture(tex).load(vec2i(i32(0), i32(0)), i32(0)); // Node<vec4u>
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(f32(texel.x).div(f32(255)), f32(texel.y).div(f32(255)), f32(texel.z).div(f32(255)), f32(1)),
        depthTest: false,
    });

    const mesh = new Mesh(createFullscreenTriangleGeometry(), material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'integer-texture', pixel, expected: [64, 128, 192, 255] };
}

/**
 * integer-target-shared-depth: a visibility buffer's frame. An r32uint target with a depth-stencil is cleared to ID 5
 * and drawn with ID 0x9ABCDEF1 (stencil replaced with 3) over its left half, the right half discarded. A colour
 * target sharing that depth-stencil is then resolved: a draw testing stencil equal 3 reads the drawn ID, one testing
 * equal 0 reads the cleared ID, each green when it reads what it should. Last, a draw over the drawn half and behind its
 * depth must be rejected by the shared depth. `gl.clear` on an integer draw buffer is INVALID_OPERATION and drops the depth and
 * stencil clears with it, so the clear and both halves fail together if integer attachments clear the float way.
 */
async function caseIntegerTargetSharedDepth(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const gl = renderer.backend.gl!;
    const depthStencil = new DepthTexture(SIZE, SIZE, 'depth24plus-stencil8');
    const ids = createRenderTarget(SIZE, SIZE, { colorFormat: 'r32uint', depthTexture: depthStencil });
    const lit = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthTexture: depthStencil });
    const position = attribute('position', d.vec3f);
    const geometry = createFullscreenTriangleGeometry();

    const drawnId = 0x9abcdef1;
    const leftHalf = Fn(
        () => {
            If(screenCoordinate.x.greaterThan(f32(SIZE / 2)), () => {
                Discard();
            });
            return u32(drawnId);
        },
        { name: 'leftHalf', return: d.u32, params: [] },
    );
    const visibility = new Mesh(
        geometry,
        new Material({
            name: 'visibility',
            vertex: vec4(position.x, position.y, f32(0), f32(1)),
            fragment: leftHalf(),
            stencilTest: true,
            stencilZPass: 'replace',
            stencilRef: 3,
        }),
    );
    // a Texture's static type is float-sampled whatever its format; at run time an r32uint target's load is u32
    const id = u32(texture(ids.texture! as Texture).load(vec2i(i32(screenCoordinate.x), i32(screenCoordinate.y)), i32(0)).x);
    const resolve = (stencilRef: number, expected: number): Mesh =>
        new Mesh(
            geometry,
            new Material({
                name: `resolve-${stencilRef}`,
                vertex: vec4(position, f32(1)),
                fragment: select(vec4(1, 0, 0, 1), vec4(0, 1, 0, 1), id.equal(u32(expected))),
                depthTest: false,
                depthWrite: false,
                stencilTest: true,
                stencilFunc: 'equal',
                stencilRef,
            }),
        );
    const behind = new Mesh(
        geometry,
        new Material({
            name: 'behind',
            vertex: vec4(position.x, position.y, f32(0.5), f32(1)),
            stencilTest: true,
            stencilFunc: 'equal',
            stencilRef: 3,
            fragment: vec4(0, 0, 1, 1),
            depthWrite: false,
        }),
    );
    for (const mesh of [visibility, behind]) mesh.updateWorldMatrix();
    const camera = new PerspectiveCamera();
    camera.updateViewMatrix();

    const f = frame(renderer);
    const visibilityPass = f.pass({ target: ids, camera, clear: [5, 0, 0, 0], clearDepth: 1, clearStencil: 0 });
    visibilityPass.draw(visibility);
    visibilityPass.end();
    const resolvePass = f.pass({ target: lit, camera, clear: [0, 0, 0, 1], clearDepth: false, clearStencil: false });
    resolvePass.draw(resolve(3, drawnId));
    resolvePass.draw(resolve(0, 5));
    resolvePass.draw(behind);
    resolvePass.end();
    f.submit();

    const pixels = await read(renderer, lit);
    const error = gl.getError();
    const centerRowPixel = (x: number): number[] =>
        Array.from(pixels.subarray((CENTER * SIZE + x) * 4, (CENTER * SIZE + x) * 4 + 4));
    const left = centerRowPixel(CENTER - 8);
    const right = centerRowPixel(CENTER + 8);
    renderer.dispose();
    const isGreen = (c: number[]): boolean => c[1] === 255 && c[0] === 0 && c[2] === 0;
    const ok = isGreen(left) && isGreen(right) && error === gl.NO_ERROR;
    return {
        name: 'integer-target-shared-depth',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `left (drawn id) ${left.join(',')}, right (cleared id) ${right.join(',')}, gl error ${error}`,
    };
}

/**
 * struct-texture: schema-typed store→load round-trip. A `createStructTexture` for `{ color: vec4f,
 * id: u32 }` is written with `store(Rec, 0, …)` (CPU std430 pack into rgba32uint), then the fragment
 * reads it back with `texture(tex).load(Rec, 0)` — `.color` (a multi-lane f32 field via bitcast) into
 * rgb and `.id` (a u32 field at the next texel) into alpha. Proves store/load AGREE on the texel
 * layout across both field kinds + a multi-texel record.
 */
async function caseStructTexture(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Rec = struct('STRec', { color: d.vec4f, id: d.u32 });
    const tex = createStructTexture(Rec, 1);
    tex.packAtIndex(Rec, 0, { color: [0.25, 0.5, 0.75, 0.1], id: 255 });

    const rec = texture(tex).load(Rec, u32(0));
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(rec.color.x, rec.color.y, rec.color.z, f32(rec.id).div(f32(255))),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    // color rgb = (0.25,0.5,0.75); alpha = id/255 = 1.
    return { name: 'struct-texture', pixel, expected: [u8(0.25), u8(0.5), u8(0.75), 255] };
}

/**
 * struct-texture-mat4: a `{ m: mat4x4f }` record (4 texels, one per column). Stored with column 0 =
 * (0.25, 0.5, 0.75, 1); the fragment loads `.m` and computes `m · (1,0,0,0)` = column 0 → color.
 * Proves the mat4 decode (4 texel reads, per-lane bitcast, `mat4(...)` reassembly) round-trips.
 */
async function caseStructTextureMat4(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const M = struct('STMat', { m: d.mat4x4f });
    const tex = createStructTexture(M, 1);
    // column-major: column 0 = (0.25, 0.5, 0.75, 1), rest 0.
    tex.packAtIndex(M, 0, { m: [0.25, 0.5, 0.75, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] });

    const rec = texture(tex).load(M, u32(0));
    const col0 = mul(rec.m, vec4(f32(1), f32(0), f32(0), f32(0)));
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(col0.x, col0.y, col0.z, f32(1)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'struct-texture-mat4', pixel, expected: [u8(0.25), u8(0.5), u8(0.75), 255] };
}

/**
 * struct-texture-unorm8x4: a packed `unorm8x4` field (4 B → one u32). Stored [64,128,192,255]/255,
 * loaded via `unpack4x8unorm` — which the GLSL emitter EMULATES (shift/mask + /255, not an ES-3.00
 * builtin). Proves CPU encode ↔ shader decode agree on byte order (component 0 = low bits).
 */
async function caseStructTexturePackedUnorm(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const Rec = struct('STPackU8', { col: d.unorm8x4 });
    const tex = createStructTexture(Rec, 1);
    tex.packAtIndex(Rec, 0, { col: [64 / 255, 128 / 255, 192 / 255, 1] });
    const rec = texture(tex).load(Rec, u32(0));
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(rec.col.x, rec.col.y, rec.col.z, rec.col.w),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'struct-texture-unorm8x4', pixel, expected: [64, 128, 192, 255] };
}

/**
 * struct-texture-half2x16: packed `half2x16` (rg) + `unorm2x16` (ba) in one texel — the 2×16 family,
 * which lowers to native GLSL ES 3.00 builtins (unpackHalf2x16 / unpackUnorm2x16). half values are
 * fp16-exact (0.5, 0.25); unorm values 0.5/0.75.
 */
async function caseStructTexturePackedHalf(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const Rec = struct('STPackH', { hv: d.half2x16, uv: d.unorm2x16 });
    const tex = createStructTexture(Rec, 1);
    tex.packAtIndex(Rec, 0, { hv: [0.5, 0.25], uv: [0.5, 0.75] });
    const rec = texture(tex).load(Rec, u32(0));
    // rgb only — the default framebuffer is opaque, so a fractional alpha reads back as 255.
    // hv.x→r, hv.y→g (half2x16), uv.x→b (unorm2x16); alpha fixed at 1.
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(rec.hv.x, rec.hv.y, rec.uv.x, f32(1)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'struct-texture-half2x16', pixel, expected: [u8(0.5), u8(0.25), u8(0.5), 255] };
}

/**
 * struct-texture-snorm8x4: signed packed `snorm8x4`, values [1, 0, -1, 0.5], decoded via
 * `unpack4x8snorm` (GLSL-emulated with sign-extend + /127 + max(-1)). Read back remapped x*0.5+0.5:
 * 1→1(255), 0→0.5(128), -1→0(0), 0.5→~0.75(192).
 */
async function caseStructTexturePackedSnorm(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const Rec = struct('STPackS8', { s: d.snorm8x4 });
    const tex = createStructTexture(Rec, 1);
    tex.packAtIndex(Rec, 0, { s: [1, 0, -1, 0.5] });
    const rec = texture(tex).load(Rec, u32(0));
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        // rgb = remap(s.xyz) into [0,1]; alpha fixed at 1 (opaque framebuffer). s.x=1→1, s.y=0→0.5,
        // s.z=-1→0 exercises the signed sign-extend path.
        fragment: vec4(
            rec.s.x.mul(f32(0.5)).add(f32(0.5)),
            rec.s.y.mul(f32(0.5)).add(f32(0.5)),
            rec.s.z.mul(f32(0.5)).add(f32(0.5)),
            f32(1),
        ),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'struct-texture-snorm8x4', pixel, expected: [255, u8(0.5), 0, 255] };
}

/**
 * struct-texture-bits: a `d.bits({ a: 8, b: 8, c: 8 })` field (one u32, fields low→high). Stored
 * {a:64,b:128,c:192}; each field is decoded via shift/mask (no builtins — works on both backends).
 * Proves the bitfield CPU encode ↔ shader shift/mask decode agree.
 */
async function caseStructTextureBits(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const Rec = struct('STBits', { bf: d.bits({ a: 8, b: 8, c: 8 }) });
    const tex = createStructTexture(Rec, 1);
    tex.packAtIndex(Rec, 0, { bf: { a: 64, b: 128, c: 192 } } as never);
    const rec = texture(tex).load(Rec, u32(0));
    // bits sub-accessor: `.a`/`.b`/`.c` → `Node<u32>` (statically typed — no cast needed).
    const bf = rec.bf;
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(f32(bf.a).div(f32(255)), f32(bf.b).div(f32(255)), f32(bf.c).div(f32(255)), f32(1)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'struct-texture-bits', pixel, expected: [64, 128, 192, 255] };
}

/**
 * struct-texture-grow: a `createStructTexture` allocated at capacity 1, then written at record 5 —
 * which forces an auto-grow (height only, width fixed). Loading record 5 (past the original
 * allocation) must return its stored value, proving the texture grew, copied, and still addresses
 * correctly under the compiled shader's fixed width. Without the grow, texel 10 is out of bounds and
 * `texelFetch` would read 0.
 */
async function caseStructTextureGrow(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Rec = struct('GrowRec', { color: d.vec4f, id: d.u32 });
    const tex = createStructTexture(Rec, 1); // capacity 1 → storing record 5 forces a height grow
    tex.packAtIndex(Rec, 0, { color: [0.9, 0.1, 0.2, 1], id: 1 });
    tex.packAtIndex(Rec, 5, { color: [0.25, 0.5, 0.75, 0.1], id: 255 });

    const rec = texture(tex).load(Rec, u32(5));
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(rec.color.x, rec.color.y, rec.color.z, f32(rec.id).div(f32(255))),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'struct-texture-grow', pixel, expected: [u8(0.25), u8(0.5), u8(0.75), 255] };
}

/**
 * struct-texture-partial: exercises the PARTIAL upload path. Render once (full upload of a grown,
 * multi-row texture), then change record 5 and render again — the second `store` routes through
 * `addUpdateRange` → the renderer re-uploads only row 5 via `texSubImage2D` (not the whole texture).
 * The final pixel must reflect the NEW value; a broken partial upload would show the stale first value.
 */
async function caseStructTexturePartial(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Rec = struct('PartRec', { color: d.vec4f, id: d.u32 });
    const tex = createStructTexture(Rec, 1); // grows to a multi-row texture when record 5 is written
    tex.packAtIndex(Rec, 5, { color: [0.9, 0.1, 0.2, 1], id: 1 });

    const rec = texture(tex).load(Rec, u32(5));
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(rec.color.x, rec.color.y, rec.color.z, f32(rec.id).div(f32(255))),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera); // render 1: full upload (allocates the grown texture)
    // Change record 5 → partial path (already allocated, no full flag): only row 5 is re-uploaded.
    tex.packAtIndex(Rec, 5, { color: [0.25, 0.5, 0.75, 0.1], id: 255 });
    renderScene(renderer, scene, camera); // render 2: partial texSubImage2D of row 5

    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'struct-texture-partial', pixel, expected: [u8(0.25), u8(0.5), u8(0.75), 255] };
}

/**
 * storage-struct: read one record of a read-only `storage()` buffer whose element is a struct, on WebGL.
 * WebGL2 has no SSBO, so the backend reinterprets the buffer AS an rgba32uint mirror texture (a zero-copy
 * view over the buffer's bytes) and lowers `buf.element(2).fields().color` to a texelFetch + bitcast —
 * the SAME `decodeField` path as `texture(t).load(schema, i)`. The center pixel must equal element 2's
 * color, proving the reinterpretation + index math + field decode round-trip end to end.
 */
async function caseStorageStruct(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Instance = struct('Instance', { color: d.vec4f });
    const R = 0.6;
    const G = 0.2;
    const B = 0.8;
    const N = 4;
    const data = new Float32Array(N * 4); // one vec4f per element; std430 stride = 16 bytes = 1 texel
    data[2 * 4 + 0] = R;
    data[2 * 4 + 1] = G;
    data[2 * 4 + 2] = B;
    data[2 * 4 + 3] = 1;
    const buf = new GpuBuffer(d.array(Instance), { data, usage: 'storage' });
    const store = storage(buf); // read-only, value-based → lowered to a mirror texture

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: store.element(u32(2)).fields().color,
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-struct', pixel, expected: [u8(R), u8(G), u8(B), 255] };
}

/**
 * storage-mat4: read a whole NON-struct element (a `mat4x4f`) from a read-only `storage()` buffer — the
 * makecat per-instance-transform shape (`array<mat4x4f>` gathered by index). This exercises the bare
 * `storage[i]` (Index-over-storage) lowering rather than a struct field: `store.element(1)` decodes the
 * mat4 from 4 mirror texels, then `.element(3)` selects its 4th column as the fragment color. We put the
 * probe color in element 1's column 3, so the center pixel must match it.
 */
async function caseStorageMat4(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const R = 0.3;
    const G = 0.7;
    const B = 0.5;
    const N = 2;
    const data = new Float32Array(N * 16); // mat4x4f stride = 64 bytes = 4 texels
    // element 1, column 3 (bytes 48..63 within the element = floats 12..15) = (R, G, B, 1).
    data[1 * 16 + 12] = R;
    data[1 * 16 + 13] = G;
    data[1 * 16 + 14] = B;
    data[1 * 16 + 15] = 1;
    const buf = new GpuBuffer(d.array(d.mat4x4f), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: store.element(u32(1)).element(u32(3)),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-mat4', pixel, expected: [u8(R), u8(G), u8(B), 255] };
}

/**
 * storage-dynamic: mutate a read-only storage() buffer BETWEEN frames and confirm the WebGL read picks up
 * the new bytes. The buffer is bound AS a per-GpuBuffer GL texture (no DataTexture); bumping `buffer.version`
 * (via `needsUpdate`) must re-upload the texture on the next render. We render element 0's color, rewrite it
 * in place, flag the buffer dirty, render again, and assert the SECOND frame's pixel is the updated color —
 * proving version-sync (the follow-up the buffer-backed rework unlocks; a static mirror would show stale data).
 */
async function caseStorageDynamic(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Instance = struct('Instance', { color: d.vec4f });
    const N = 4;
    const data = new Float32Array(N * 4); // one vec4f per element; std430 stride = 16 bytes = 1 texel
    // Frame 1 color at element 0.
    data[0] = 0.2;
    data[1] = 0.4;
    data[2] = 0.6;
    data[3] = 1;
    const buf = new GpuBuffer(d.array(Instance), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: store.element(u32(0)).fields().color,
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    // Frame 1 (allocates + uploads the buffer texture).
    renderScene(renderer, scene, camera);

    // Mutate the buffer's bytes in place and flag it dirty — the next render must re-upload.
    const R = 0.9;
    const G = 0.1;
    const B = 0.5;
    data[0] = R;
    data[1] = G;
    data[2] = B;
    buf.needsUpdate = true;

    // Frame 2 must reflect the new bytes (version-synced re-upload of the same-size texture).
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-dynamic', pixel, expected: [u8(R), u8(G), u8(B), 255] };
}

/**
 * storage-store: exercise the COMPOSED write path — `GpuBuffer.packAtIndex(schema, i, value)` (CPU-side struct
 * pack) feeding the buffer-as-texture PARTIAL upload (`texSubImage2D` of just the covering rows). The
 * buffer is `array<Instance>` (8192 elements → a `min(8192, MAX_TEXTURE_SIZE)`-wide grid); we `store` a
 * NEW color into a MIDDLE element (not element 0) between frames, then read a pixel that combines the
 * stored element and an untouched element (`vec4(elemA.x, elem0.y, elemA.z, 1)`). Frame 2 must show the
 * new value on elemA's channels AND the original value on elem0's channel — proving `store` packs the
 * right bytes, the partial upload targets the right region, and untouched elements are not clobbered.
 */
async function caseStorageStore(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Instance = struct('Instance', { color: d.vec4f });
    const N = 8192; // 1 texel/element → 8192 texels → a 2048×4 grid (height 4, so partial rows < full).
    const A_IDX = 5000; // texel 5000 → row 2; element 0 → row 0 (a different, untouched row).
    const data = new Float32Array(N * 4);
    // Element 0 (untouched): only its .y (G) is asserted.
    const G = 0.4;
    data[0] = 0.1;
    data[1] = G;
    data[2] = 0.1;
    data[3] = 1;
    // Element A_IDX frame-1 value (overwritten by store before frame 2; not asserted).
    data[A_IDX * 4 + 0] = 0.05;
    data[A_IDX * 4 + 1] = 0.05;
    data[A_IDX * 4 + 2] = 0.05;
    data[A_IDX * 4 + 3] = 1;

    const buf = new GpuBuffer(d.array(Instance), { data, usage: 'storage' });
    const store = storage(buf);

    const elemA = store.element(u32(A_IDX)).fields().color;
    const elem0 = store.element(u32(0)).fields().color;

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        // Combine the stored element (x, z) with the untouched element (y) so one pixel proves both.
        fragment: vec4(elemA.x, elem0.y, elemA.z, f32(1)),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    // Frame 1: allocates + fully uploads the buffer texture.
    renderScene(renderer, scene, camera);

    // Schema-typed write of a NEW color into the middle element → queues a partial (row-2) upload.
    const R = 0.8;
    const B = 0.6;
    buf.packAtIndex(Instance, A_IDX, { color: [R, 0.3, B, 1] });

    // Frame 2: partial `texSubImage2D` of row 2 only; elem0's row 0 stays as originally uploaded.
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-store', pixel, expected: [u8(R), u8(G), u8(B), 255] };
}

/**
 * storage-pad: a read-only storage() buffer whose texel count is NOT a multiple of the grid width, so the
 * lowering pads the short LAST row. We size the buffer to `MAX_TEXTURE_SIZE + 3` texels → width = MAX,
 * height = 2, with a 3-texel padded last row; the probe element is the very last one (in that padded row).
 * The center pixel must equal its color — proving the padded upload (full rows + a narrower last-row
 * `texSubImage2D`), the 2D wrap addressing (`% width`, `/ width`), and that no read runs past the buffer.
 */
/**
 * storage-u32: read a scalar element from a read-only `storage(d.array(d.u32))` buffer. A u32 is 4 bytes
 * (four per rgba32uint mirror texel), so element `i` lives at texel `i/4`, lane `i%4` — NOT texel `i`. This
 * probes whether the sub-16-byte-element addressing is correct. Element 5 holds 128; the center pixel's red
 * channel must read back 128. (makecat's voxel `quads`/`quadSlot` are `array<u32>`.)
 */
async function caseStorageU32(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const N = 64; // 256 bytes = multiple of 16, so this isolates ADDRESSING from the byte-length guard.
    const data = new Uint32Array(N);
    for (let i = 0; i < N; i++) data[i] = i; // distinct per element
    data[5] = 128;
    const buf = new GpuBuffer(d.array(d.u32), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(store.element(u32(5)).toF32().div(f32(255)), f32(0), f32(0), f32(1)),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-u32', pixel, expected: [128, 0, 0, 255] };
}

/**
 * storage-u32-odd: a `storage(d.array(d.u32))` whose byte length is NOT a multiple of 16 (7 u32 = 28
 * bytes) — the exact shape that made makecat's `quadSlot` throw the old "multiple of 16" guard. With an
 * `r32uint` mirror (4-byte texels) it binds and reads correctly. Reads the last element.
 */
async function caseStorageU32Odd(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const N = 7; // 28 bytes — %16 != 0 (old guard rejected), %4 == 0 (r32uint is fine).
    const data = new Uint32Array(N);
    for (let i = 0; i < N; i++) data[i] = i * 10;
    data[6] = 210;
    const buf = new GpuBuffer(d.array(d.u32), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(store.element(u32(6)).toF32().div(f32(255)), f32(0), f32(0), f32(1)),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-u32-odd', pixel, expected: [210, 0, 0, 255] };
}

/**
 * storage-vec2: a `storage(d.array(d.vec2f))` — 8-byte stride → `rg32uint` mirror (2 u32 lanes/texel).
 * Element 3's (x, y) drive red/green, proving the rg32uint format + vec2 lane decode.
 */
async function caseStorageVec2(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const N = 8;
    const data = new Float32Array(N * 2);
    data[3 * 2 + 0] = 0.5;
    data[3 * 2 + 1] = 0.25;
    const buf = new GpuBuffer(d.array(d.vec2f), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const v = store.element(u32(3));
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(v.x, v.y, f32(0), f32(1)),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-vec2', pixel, expected: [128, 64, 0, 255] };
}

/**
 * storage-u32-struct: a `storage(d.array(struct{a:u32,b:u32}))` — an 8-byte all-scalar struct →
 * `rg32uint` mirror (makecat's `VisibleQuad` shape). Field `a` decodes from lane .x (byteOffset 0), field
 * `b` from lane .y (byteOffset 4), proving struct-field decode within an rg32uint texel.
 */
async function caseStorageU32Struct(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Rec = struct('U32Pair', { a: d.u32, b: d.u32 });
    const N = 8;
    const data = new Uint32Array(N * 2);
    data[3 * 2 + 0] = 100;
    data[3 * 2 + 1] = 200;
    const buf = new GpuBuffer(d.array(Rec), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const rec = store.element(u32(3));
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(rec.field('a').toF32().div(f32(255)), rec.field('b').toF32().div(f32(255)), f32(0), f32(1)),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-u32-struct', pixel, expected: [100, 200, 0, 255] };
}

async function caseStoragePad(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const MAX = renderer.backend.gl!.getParameter(renderer.backend.gl!.MAX_TEXTURE_SIZE) as number;

    const Instance = struct('Instance', { color: d.vec4f });
    const N = MAX + 3; // width = min(N, MAX) = MAX → fullRows 1, remainder 3, height 2.
    const LAST = N - 1; // last element sits in the padded last row.
    const R = 0.6;
    const G = 0.2;
    const B = 0.8;
    const data = new Float32Array(N * 4);
    data[LAST * 4 + 0] = R;
    data[LAST * 4 + 1] = G;
    data[LAST * 4 + 2] = B;
    data[LAST * 4 + 3] = 1;
    const buf = new GpuBuffer(d.array(Instance), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: store.element(u32(LAST)).fields().color,
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-pad', pixel, expected: [u8(R), u8(G), u8(B), 255] };
}

/**
 * storage-pad-dynamic: mutate the element in the PADDED last row between frames and confirm the partial
 * upload targets that (narrower) last row. `packAtIndex` on the last element queues a dirty range whose
 * covering row is the padded row; the partial `texSubImage2D` must upload only its `remainder` texels.
 * Frame 2 must show the new color.
 */
async function caseStoragePadDynamic(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const MAX = renderer.backend.gl!.getParameter(renderer.backend.gl!.MAX_TEXTURE_SIZE) as number;

    const Instance = struct('Instance', { color: d.vec4f });
    const N = MAX + 3;
    const LAST = N - 1;
    const data = new Float32Array(N * 4);
    // Frame-1 value at the last element (overwritten before frame 2; not asserted).
    data[LAST * 4 + 0] = 0.05;
    data[LAST * 4 + 1] = 0.05;
    data[LAST * 4 + 2] = 0.05;
    data[LAST * 4 + 3] = 1;
    const buf = new GpuBuffer(d.array(Instance), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: store.element(u32(LAST)).fields().color,
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera); // frame 1: full upload (allocates the padded grid).

    const R = 0.9;
    const G = 0.1;
    const B = 0.5;
    buf.packAtIndex(Instance, LAST, { color: [R, G, B, 1] }); // dirty range → padded last row.

    renderScene(renderer, scene, camera); // frame 2: partial upload of just the last (narrower) row.
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-pad-dynamic', pixel, expected: [u8(R), u8(G), u8(B), 255] };
}

/**
 * storage-partial-spans: a MAX+8 element storage buffer (a 2-row texel grid) dirtied in two places at
 * once — one lone element early in row 0, and a 4-element run straddling the row 0 / row 1 boundary.
 * The spans stay separate (a single covering span over them would be the whole buffer), and the
 * straddling one decomposes into a head piece in row 0 plus a tail piece in row 1. Frame 2 samples one
 * element from each piece — the lone span, the straddle's head, the straddle's tail — so a dropped
 * span or an off-by-one in the row split leaves a channel at its stale frame-1 value.
 */
async function caseStoragePartialSpans(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const MAX = renderer.backend.gl!.getParameter(renderer.backend.gl!.MAX_TEXTURE_SIZE) as number;

    const Instance = struct('Instance', { color: d.vec4f });
    const N = MAX + 8;
    const LONE = 3; // row 0, far from the boundary
    const HEAD = MAX - 2; // last two texels of row 0
    const TAIL = MAX + 1; // second texel of row 1
    const data = new Float32Array(N * 4);
    // Frame-1 values (overwritten before frame 2; a channel keeping one means its span never landed).
    for (const i of [LONE, HEAD, TAIL]) data[i * 4 + 3] = 1;

    const buf = new GpuBuffer(d.array(Instance), { data, usage: 'storage' });
    const store = storage(buf);

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(
            store.element(u32(LONE)).fields().color.r,
            store.element(u32(TAIL)).fields().color.g,
            store.element(u32(HEAD)).fields().color.b,
            f32(1),
        ),
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera); // frame 1: full upload (allocates the grid).

    const R = 0.9;
    const G = 0.6;
    const B = 0.3;
    buf.packAtIndex(Instance, LONE, { color: [R, 0, 0, 1] }); // span 1: one texel in row 0.
    // span 2: MAX-2 .. MAX+1, four adjacent elements merged into one row-straddling span.
    buf.packAtIndex(Instance, HEAD, { color: [0, 0, B, 1] });
    buf.packAtIndex(Instance, MAX - 1, { color: [0, 0, 0, 1] });
    buf.packAtIndex(Instance, MAX, { color: [0, 0, 0, 1] });
    buf.packAtIndex(Instance, TAIL, { color: [0, G, 0, 1] });

    renderScene(renderer, scene, camera); // frame 2: two partial uploads, three texSubImage2D pieces.
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage-partial-spans', pixel, expected: [u8(R), u8(G), u8(B), 255] };
}

/** A fullscreen draw of `fragment`, in a scene ready to render. */
function fullscreenScene(
    fragment: Node<d.Any>,
    geometry: Geometry = createFullscreenTriangleGeometry(),
): { scene: Scene; camera: PerspectiveCamera } {
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment,
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(geometry, material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();
    return { scene, camera };
}

/** write-buffer: a write before any binding from an offset into data overwritten at once, then a one-slot write after a frame. */
async function caseWriteBuffer(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const values = new GpuBuffer(d.array(d.u32), { count: 4, usage: 'storage', cpu: false });

    const source = new Uint32Array([9, 64, 128, 192, 9]);
    writeBuffer(renderer, values, 4, source, 1, 3);
    source.fill(7);

    const store = storage(values);
    const readSlot = (slot: number) => store.element(u32(slot)).toF32().div(f32(255));
    const { scene, camera } = fullscreenScene(vec4(readSlot(0), readSlot(1), readSlot(2), f32(1)));

    renderScene(renderer, scene, camera);
    const first = readCenter(renderer.backend.gl!);
    writeBuffer(renderer, values, 8, new Uint32Array([255]));
    renderScene(renderer, scene, camera);
    const second = readCenter(renderer.backend.gl!);
    renderer.dispose();

    const firstOk = first[0] === 0 && first[1] === 64 && first[2] === 128;
    return { name: 'write-buffer', pixel: firstOk ? second : first, expected: [0, 64, 255, 255] };
}

/** write-buffer-rows: one write across three mirror rows, from an offset into its data: a head, a whole row, a tail. */
async function caseWriteBufferRows(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const MAX = renderer.backend.gl!.getParameter(renderer.backend.gl!.MAX_TEXTURE_SIZE) as number;
    const values = new GpuBuffer(d.array(d.u32), { count: 2 * MAX + 8, usage: 'storage', cpu: false });

    const HEAD = MAX - 2;
    const MIDDLE = MAX + 5;
    const TAIL = 2 * MAX + 1;
    const SKIP = 3;
    const source = new Uint32Array(SKIP + TAIL - HEAD + 1);
    source[SKIP] = 230;
    source[SKIP + MIDDLE - HEAD] = 153;
    source[SKIP + TAIL - HEAD] = 77;
    writeBuffer(renderer, values, HEAD * 4, source, SKIP);

    const store = storage(values);
    const readSlot = (slot: number) => store.element(u32(slot)).toF32().div(f32(255));
    const { scene, camera } = fullscreenScene(vec4(readSlot(HEAD), readSlot(MIDDLE), readSlot(TAIL), f32(1)));
    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'write-buffer-rows', pixel, expected: [230, 153, 77, 255] };
}

/** write-buffer-texel-align: a u32 write inside a 16-byte `vec4u` texel can't be expressed on WebGL and throws. */
async function caseWriteBufferTexelAlign(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const values = new GpuBuffer(d.array(d.vec4u), { count: 4, usage: 'storage', cpu: false });
    let threw = false;
    try {
        writeBuffer(renderer, values, 4, new Uint32Array([1]));
    } catch {
        threw = true;
    }
    renderer.dispose();
    return { name: 'write-buffer-texel-align', pixel: threw ? [0, 255, 0, 255] : [255, 0, 0, 255], expected: [0, 255, 0, 255] };
}

/** copy-buffer: the whole of one `cpu: false` buffer into another with every default, then a middle span at an offset. */
async function caseCopyBuffer(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const source = new GpuBuffer(d.array(d.u32), { count: 4, usage: 'storage', cpu: false });
    const grown = new GpuBuffer(d.array(d.u32), { count: 8, usage: 'storage', cpu: false });
    writeBuffer(renderer, source, 0, new Uint32Array([10, 64, 128, 255]));
    copyBuffer(renderer, source, grown);
    copyBuffer(renderer, source, grown, 4, 16, 8);
    const store = storage(grown);
    const slot = (i: number) => store.element(u32(i)).toF32().div(f32(255));
    const pixel = drawFullscreen(renderer, vec4(slot(4), slot(5), slot(0), slot(3)));
    renderer.dispose();
    return { name: 'copy-buffer', pixel, expected: [64, 128, 10, 255] };
}

/** clear-buffer: a frame zeroes the middle two slots of a `cpu: false` buffer; the slots either side keep their values. */
async function caseClearBuffer(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const buffer = new GpuBuffer(d.array(d.u32), { count: 4, usage: 'storage', cpu: false });
    writeBuffer(renderer, buffer, 0, new Uint32Array([10, 64, 128, 255]));
    const f = frame(renderer);
    f.clearBuffer(buffer, 4, 8);
    f.submit();
    const store = storage(buffer);
    const slot = (i: number) => store.element(u32(i)).toF32().div(f32(255));
    const pixel = drawFullscreen(renderer, vec4(slot(0), slot(1), slot(2), slot(3)));
    renderer.dispose();
    return { name: 'clear-buffer', pixel, expected: [10, 0, 0, 255] };
}

/** copy-buffer-cpu-source: a `cpu: true` source copies what its array holds, uploaded or not. */
async function caseCopyBufferCpuSource(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const source = new GpuBuffer(d.array(d.u32), { data: new Uint32Array([255, 32, 192, 255]), usage: 'storage' });
    const destination = new GpuBuffer(d.array(d.u32), { count: 4, usage: 'storage', cpu: false });
    copyBuffer(renderer, source, destination);
    const store = storage(destination);
    const slot = (i: number) => store.element(u32(i)).toF32().div(f32(255));
    const pixel = drawFullscreen(renderer, vec4(slot(0), slot(1), slot(2), slot(3)));
    renderer.dispose();
    return { name: 'copy-buffer-cpu-source', pixel, expected: [255, 32, 192, 255] };
}

/**
 * copy-buffer-rows: a copy between mirrors more than a row long, once landing two texels short of a row
 * (every run splits at both grids' row ends) and once row-aligned (whole rows in one call).
 */
async function caseCopyBufferRows(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const MAX = renderer.backend.gl!.getParameter(renderer.backend.gl!.MAX_TEXTURE_SIZE) as number;
    const source = new GpuBuffer(d.array(d.u32), { count: 2 * MAX + 8, usage: 'storage', cpu: false });
    const shifted = new GpuBuffer(d.array(d.u32), { count: 3 * MAX + 8, usage: 'storage', cpu: false });
    const aligned = new GpuBuffer(d.array(d.u32), { count: 3 * MAX + 8, usage: 'storage', cpu: false });
    const values = new Uint32Array(2 * MAX + 8);
    values[0] = 230;
    values[MAX + 5] = 153;
    values[2 * MAX + 7] = 77;
    writeBuffer(renderer, source, 0, values);
    copyBuffer(renderer, source, shifted, 0, (MAX - 2) * 4);
    copyBuffer(renderer, source, aligned, 0, MAX * 4);
    const slot = (buffer: GpuBuffer, i: number) => storage(buffer).element(u32(i)).toF32().div(f32(255));
    const first = drawFullscreen(
        renderer,
        vec4(slot(shifted, MAX - 2), slot(shifted, 2 * MAX + 3), slot(shifted, 3 * MAX + 5), f32(1)),
    );
    const second = drawFullscreen(
        renderer,
        vec4(slot(aligned, MAX), slot(aligned, 2 * MAX + 5), slot(aligned, 3 * MAX + 7), f32(1)),
    );
    renderer.dispose();
    const firstOk = first[0] === 230 && first[1] === 153 && first[2] === 77;
    return {
        name: 'copy-buffer-rows',
        pixel: firstOk ? second : first,
        expected: [230, 153, 77, 255],
        note: firstOk ? 'the row-aligned copy' : 'the copy two texels short of a row',
    };
}

/** copy-buffer-unpack: a source with only a GL buffer (a vertex buffer) fills a storage mirror through a pixel unpack. */
async function caseCopyBufferUnpack(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const source = new GpuBuffer(d.array(d.u32), { count: 4, usage: 'vertex', cpu: false });
    const destination = new GpuBuffer(d.array(d.u32), { count: 4, usage: 'storage', cpu: false });
    writeBuffer(renderer, source, 0, new Uint32Array([96, 200, 16, 255]));
    copyBuffer(renderer, source, destination);
    const store = storage(destination);
    const slot = (i: number) => store.element(u32(i)).toF32().div(f32(255));
    const pixel = drawFullscreen(renderer, vec4(slot(0), slot(1), slot(2), slot(3)));
    renderer.dispose();
    return { name: 'copy-buffer-unpack', pixel, expected: [96, 200, 16, 255] };
}

/** copy-texture: a 2x2 box of one `cpu: false` texture into the corner of another; the rest stays zero. */
async function caseCopyTexture(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const source = new GpuTexture(d.texture2d(), { width: 4, height: 4, cpu: false });
    const destination = new GpuTexture(d.texture2d(), { width: 4, height: 4, cpu: false });
    writeTexture(renderer, source, texels(16, [255, 0, 0, 255]));
    writeTexture(renderer, source, texels(4, [0, 255, 0, 255]), { x: 2, y: 2, width: 2, height: 2 });
    copyTexture(renderer, source, destination, { x: 2, y: 2, width: 2, height: 2 });
    const node = texture(destination, new GpuSampler({ minFilter: 'nearest', magFilter: 'nearest' }));
    const at = (x: number, y: number) => node.load(vec2i(i32(x), i32(y)));
    const pixel = drawFullscreen(renderer, vec4(at(3, 3).y, at(0, 0).y, at(1, 1).y, f32(1)));
    renderer.dispose();
    return { name: 'copy-texture', pixel, expected: [0, 255, 255, 255] };
}

/** a render target drawn red over its top half and green over its bottom. */
function twoToneTarget(renderer: Renderer<WebGLBackend>, size: number): RenderTarget {
    const target = createRenderTarget(size, size, { colorFormat: 'rgba8unorm' });
    const position = attribute('position', d.vec3f);
    const clipY = varying(position.y, 'vyCopyTwoTone');
    const scene = new Scene();
    scene.add(
        new Mesh(
            createFullscreenTriangleGeometry(),
            new Material({
                vertex: vec4(position, f32(1)),
                fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), clipY.greaterThan(f32(0))),
                depthTest: false,
            }),
        ),
    );
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();
    activeClear = [0, 0, 0, 1];
    activeTarget = target;
    renderScene(renderer, scene, camera);
    activeTarget = null;
    return target;
}

/** copy-texture-from-target: a row from the top and a row from the bottom of a render target keep their places. */
async function caseCopyTextureFromTarget(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = twoToneTarget(renderer, SIZE);
    const rows = new GpuTexture(d.texture2d(), { width: SIZE, height: 2, cpu: false });
    copyTexture(renderer, target.texture!, rows, { y: 3, height: 1 });
    copyTexture(renderer, target.texture!, rows, { y: SIZE - 4, height: 1 }, { y: 1 });
    const node = texture(rows, new GpuSampler({ minFilter: 'nearest', magFilter: 'nearest' }));
    const top = node.load(vec2i(i32(CENTER), i32(0)));
    const bottom = node.load(vec2i(i32(CENTER), i32(1)));
    const pixel = drawFullscreen(renderer, vec4(top.x, bottom.y, top.y, f32(1)));
    renderer.dispose();
    return {
        name: 'copy-texture-from-target',
        pixel,
        expected: [255, 255, 0, 255],
        note: 'red and green swapped means the rows came across flipped',
    };
}

/**
 * copy-texture-from-layer: a layer of a 2D-array target, drawn top red and bottom green, copied a row from the top and
 * a row from the bottom into a texture, keeps them in place. WebGL renders a layer bottom-up, as it does a 2D target.
 */
async function caseCopyTextureFromLayer(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const position = attribute('position', d.vec3f);
    const clipY = varying(position.y, 'vyCopyLayer');
    const twoTone = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({
            vertex: vec4(position, f32(1)),
            fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), clipY.greaterThan(0)),
            depthTest: false,
        }),
    );
    twoTone.updateWorldMatrix();
    const layered = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', layers: 2, depthBuffer: false });
    const f = frame(renderer);
    const pass = f.pass({ target: layered, layer: 1, clear: [0, 0, 0, 1] });
    pass.draw(twoTone);
    pass.end();
    f.submit();

    const rows = new GpuTexture(d.texture2d(), { width: SIZE, height: 2, cpu: false });
    copyTexture(renderer, layered.texture!, rows, { y: 3, z: 1, height: 1 });
    copyTexture(renderer, layered.texture!, rows, { y: SIZE - 4, z: 1, height: 1 }, { y: 1 });
    const node = texture(rows, new GpuSampler({ minFilter: 'nearest', magFilter: 'nearest' }));
    const top = node.load(vec2i(i32(CENTER), i32(0)));
    const bottom = node.load(vec2i(i32(CENTER), i32(1)));
    const pixel = drawFullscreen(renderer, vec4(top.x, bottom.y, top.y, f32(1)));
    renderer.dispose();
    return {
        name: 'copy-texture-from-layer',
        pixel,
        expected: [255, 255, 0, 255],
        note: 'red and green swapped means the rows came across flipped',
    };
}

/** copy-texture-into-target: a texture's top and bottom rows land at the top and bottom of a render target. */
async function caseCopyTextureIntoTarget(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = twoToneTarget(renderer, 4);
    const source = new GpuTexture(d.texture2d(), { width: 4, height: 2, cpu: false });
    const data = new Uint8Array(4 * 2 * 4);
    data.set(texels(4, [0, 0, 255, 255]), 0);
    data.set(texels(4, [255, 255, 255, 255]), 16);
    writeTexture(renderer, source, data);
    copyTexture(renderer, source, target.texture!, { y: 0, height: 1 });
    copyTexture(renderer, source, target.texture!, { y: 1, height: 1 }, { y: 3 });
    const node = texture(target.texture as Texture);
    const top = node.load(vec2i(i32(1), i32(0)));
    const belowTop = node.load(vec2i(i32(1), i32(1)));
    const bottom = node.load(vec2i(i32(1), i32(3)));
    const pixel = drawFullscreen(renderer, vec4(bottom.x, belowTop.x, top.z, f32(1)));
    renderer.dispose();
    return {
        name: 'copy-texture-into-target',
        pixel,
        expected: [255, 255, 255, 255],
        note: 'the rows copied in, and the red row under the top one left as drawn',
    };
}

/** `count` texels of one rgba8 colour, packed. */
function texels(count: number, rgba: [number, number, number, number]): Uint8Array {
    const out = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) out.set(rgba, i * 4);
    return out;
}

/** Draw `fragment` (over `geometry`, a fullscreen triangle by default) and read the centre pixel. */
function drawFullscreen(
    renderer: Renderer<WebGLBackend>,
    fragment: Node<d.Any>,
    geometry?: Geometry,
): [number, number, number, number] {
    activeClear = [0, 0, 0, 1];
    const { scene, camera } = fullscreenScene(fragment, geometry);
    renderScene(renderer, scene, camera);
    return readCenter(renderer.backend.gl!);
}

/** write-texture: a whole-level red write before any binding, its source overwritten at once, then a green 2x2 box. */
async function caseWriteTexture(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const image = new GpuTexture(d.texture2d(), { width: 4, height: 4, cpu: false });
    const red = texels(16, [255, 0, 0, 255]);
    writeTexture(renderer, image, red);
    red.fill(7);
    const node = texture(image, new GpuSampler({ minFilter: 'nearest', magFilter: 'nearest' }));
    const untouched = node.load(vec2i(i32(1), i32(1)));
    const rewritten = node.load(vec2i(i32(2), i32(2)));
    const fragment = vec4(untouched.x, rewritten.y, rewritten.x, f32(1));

    drawFullscreen(renderer, fragment);
    writeTexture(renderer, image, texels(4, [0, 255, 0, 255]), { x: 2, y: 2, width: 2, height: 2 });
    const pixel = drawFullscreen(renderer, fragment);
    renderer.dispose();
    return { name: 'write-texture', pixel, expected: [255, 255, 0, 255] };
}

/** write-texture-layers: one write of two layers of a `cpu: false` array texture, from z = 1; layer 0 stays zero. */
async function caseWriteTextureLayers(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const layers = new GpuTexture(d.texture2dArray(), { width: 2, height: 2, layers: 3, cpu: false });
    const data = new Uint8Array(2 * 4 * 4);
    data.set(texels(4, [64, 0, 0, 255]), 0);
    data.set(texels(4, [0, 128, 255, 255]), 16);
    writeTexture(renderer, layers, data, { z: 1, depth: 2 });
    const sampler = new GpuSampler({ minFilter: 'nearest', magFilter: 'nearest' });
    const layer = (z: number) => arrayTexture(layers, sampler, i32(z)).sample(screenUV);
    const pixel = drawFullscreen(renderer, vec4(layer(1).x, layer(2).y, layer(2).z, layer(0).w.add(f32(1))));
    renderer.dispose();
    return { name: 'write-texture-layers', pixel, expected: [64, 128, 255, 255] };
}

/** write-texture-cube: one write of faces 0 and 1; cube sampling mirrors X, so -X reads face 0 and +X face 1. */
async function caseWriteTextureCube(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const cube = new GpuTexture(d.textureCube(), { size: 2, cpu: false });
    const data = new Uint8Array(2 * 4 * 4);
    data.set(texels(4, [255, 0, 0, 255]), 0);
    data.set(texels(4, [0, 255, 0, 255]), 16);
    writeTexture(renderer, cube, data, { z: 0, depth: 2 });
    const sampler = new GpuSampler({ minFilter: 'nearest', magFilter: 'nearest' });
    const face = (x: number) => cubeTexture(cube, sampler).sample(vec3(x, 0, 0));
    const pixel = drawFullscreen(renderer, vec4(face(-1).x, face(1).y, face(-1).y, f32(1)));
    renderer.dispose();
    return { name: 'write-texture-cube', pixel, expected: [255, 255, 0, 255] };
}

/** cpu-less-index: a fullscreen triangle drawn through a `cpu: false` 16-bit index buffer only writeBuffer fills. */
async function caseCpuLessIndex(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const geometry = createFullscreenTriangleGeometry();
    const indices = new GpuBuffer(d.u32, { count: 4, usage: 'index', cpu: false, indexFormat: 'uint16' });
    // four, not three: a write is whole 4-byte words, and the fourth index starts no triangle
    writeBuffer(renderer, indices, 0, new Uint16Array([0, 1, 2, 0]));
    geometry.setIndex(indices);
    const pixel = drawFullscreen(renderer, vec4(0, 1, 0, 1), geometry);
    renderer.dispose();
    return { name: 'cpu-less-index', pixel, expected: [0, 255, 0, 255] };
}

/** write-buffer-tf-input: a storage buffer written only through its read texture throws when fed to transform feedback. */
async function caseWriteBufferTfInput(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const N = 4;
    const positions = new GpuBuffer(d.vec4f, { count: N, usage: 'storage', cpu: false });
    writeBuffer(renderer, positions, 0, new Float32Array(N * 4).fill(1));
    const outputs = new GpuBuffer(d.vec4f, { count: N });
    const kernel = transformFeedback((io) => ({ pos: io.pos.add(f32(1)) }), {
        inputs: { pos: d.vec4f },
        outputs: { pos: d.vec4f },
    });
    let message = '';
    try {
        runTf(renderer, kernel, { inputs: { pos: positions }, outputs: { pos: outputs }, count: N });
    } catch (error) {
        message = (error as Error).message;
    }
    renderer.dispose();
    const threw = message.includes('storage()');
    return {
        name: 'write-buffer-tf-input',
        pixel: threw ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
    };
}

/**
 * readback-orientation: render a two-tone image (red where clip-space y > 0, green below) into an
 * rgba8unorm RenderTarget, then assert `readPixels` returns red in the TOP rows and green
 * in the BOTTOM rows. This proves the row-flip: GL reads bottom-to-top, and the readback must return
 * top-to-bottom to match the WebGPU `readPixels` contract (output row 0 = clip +Y = top of image).
 */
async function caseReadbackOrientation(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const vy = varying(position.y, 'vy'); // clip-space y interpolated to each fragment
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), vy.greaterThan(f32(0))),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(geometry, material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    const saved = activeTarget;
    activeTarget = rt;
    renderScene(renderer, scene, camera);
    activeTarget = saved;

    const px = await read(renderer, rt);
    const at = (x: number, y: number): [number, number, number, number] => {
        const i = (y * SIZE + x) * 4;
        return [px[i], px[i + 1], px[i + 2], px[i + 3]];
    };
    const top = at(CENTER, 3);
    const bottom = at(CENTER, SIZE - 4);
    renderer.dispose();

    const isRed = (c: number[]): boolean => c[0] > 200 && c[1] < 60 && c[2] < 60;
    const isGreen = (c: number[]): boolean => c[1] > 200 && c[0] < 60 && c[2] < 60;
    const pass = isRed(top) && isGreen(bottom);
    return {
        name: 'readback-orientation',
        pixel: pass ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `top=${top.join(',')} bottom=${bottom.join(',')}`,
    };
}

/**
 * readback-in-flight: fill two targets with different colours, start both reads without awaiting, then
 * draw a third colour into the first before either settles. Reads go through a pixel-pack buffer and a
 * fence, so both must come back intact while overlapping, each with what its target held when `read`
 * was called rather than what it holds when the promise settles.
 */
async function caseReadbackInFlight(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const first = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const second = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    const fill = (target: RenderTarget, rgb: [number, number, number]): void => {
        const position = attribute('position', d.vec3f);
        const material = new Material({
            vertex: vec4(position, f32(1)),
            fragment: vec4(rgb[0], rgb[1], rgb[2], 1),
            depthTest: false,
        });
        const scene = new Scene();
        scene.add(new Mesh(createFullscreenTriangleGeometry(), material));
        const camera = new PerspectiveCamera();
        scene.updateWorldMatrix();
        camera.updateViewMatrix();
        const saved = activeTarget;
        activeTarget = target;
        renderScene(renderer, scene, camera);
        activeTarget = saved;
    };

    fill(first, [1, 0, 0]);
    fill(second, [0, 0, 1]);
    const firstRead = read(renderer, first);
    const secondRead = read(renderer, second);
    fill(first, [0, 1, 0]);
    const [a, b] = await Promise.all([firstRead, secondRead]);
    const i = (CENTER * SIZE + CENTER) * 4;
    const firstPixel = [a[i], a[i + 1], a[i + 2], a[i + 3]];
    const secondPixel = [b[i], b[i + 1], b[i + 2], b[i + 3]];
    renderer.dispose();

    const pass = firstPixel.join(',') === '255,0,0,255' && secondPixel.join(',') === '0,0,255,255';
    return {
        name: 'readback-in-flight',
        pixel: pass ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `first=${firstPixel.join(',')} second=${secondPixel.join(',')}`,
    };
}

/**
 * headless-offscreen: construct a WebGLBackend over a 1x1 OffscreenCanvas (no DOM canvas, no setSize),
 * render a solid color into a RenderTarget, and read it back — proving OffscreenCanvas acceptance
 * end-to-end (the headless icon-bake path).
 */
async function caseHeadlessOffscreen(): Promise<CaseResult> {
    const renderer = await init(webgl({ target: createCanvasTarget(new OffscreenCanvas(1, 1)) }));
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: vec4(0.2, 0.8, 0.4, 1),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(geometry, material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    const saved = activeTarget;
    activeTarget = rt;
    renderScene(renderer, scene, camera);
    activeTarget = saved;

    const px = await read(renderer, rt);
    const i = (CENTER * SIZE + CENTER) * 4;
    const pixel: [number, number, number, number] = [px[i], px[i + 1], px[i + 2], px[i + 3]];
    renderer.dispose();
    return { name: 'headless-offscreen', pixel, expected: [u8(0.2), u8(0.8), u8(0.4), 255] };
}

/**
 * storage+texture: the avatar-material shape that nothing else covers. A read-only storage() buffer
 * (lowered to a usampler2D integer texture) read in the VERTEX stage AND a regular sampler2D texture
 * sampled in the FRAGMENT stage, in ONE material. Both samplers are declared in both GLSL stages
 * (combined-sampler model); the draw must give each a DISTINCT texture unit or GL raises 1282
 * "mismatch between texture format and sampler type". Reads back the sampled texel (magenta); a wrong
 * unit assignment makes the fragment read the integer storage texture instead.
 */
async function caseStorageAndTexture(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    // storage: one vec4 we read in the VERTEX and hand to the fragment as a varying (like the avatar's uv).
    const buf = new GpuBuffer(d.array(d.vec4f), { data: new Float32Array([0.5, 0.5, 0, 0]), usage: 'storage' });
    const store = storage(buf);

    // texture: solid magenta 2x2 (the expected sample).
    const R = u8(0.6);
    const G = u8(0.2);
    const B = u8(0.8);
    const tdata = new Uint8Array(2 * 2 * 4);
    for (let i = 0; i < 4; i++) {
        tdata[i * 4 + 0] = R;
        tdata[i * 4 + 1] = G;
        tdata[i * 4 + 2] = B;
        tdata[i * 4 + 3] = 255;
    }
    const tex = new DataTexture(tdata, 2, 2, { format: 'rgba8unorm', magFilter: 'nearest', minFilter: 'nearest' });

    const geometry = createFullscreenTriangleGeometry();
    const position = attribute('position', d.vec3f);
    const uvFromStorage = varying(store.element(u32(0)).xy, 'vUv'); // storage read in the vertex stage
    const material = new Material({
        vertex: vec4(position, f32(1)),
        fragment: texture(tex).sample(uvFromStorage), // sampler2D in the fragment stage
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'storage+texture', pixel, expected: [R, G, B, 255] };
}

/**
 * interleaved-attrs: two attributes sharing ONE buffer name ('vertex') but at DIFFERENT byte offsets,
 * the avatar's `posU`@0 / `normalV`@16 interleave. The GLSL emitter used to dedup named attributes by NAME
 * alone, collapsing both to offset 0, so the SECOND attribute's data was silently dropped (its .w read the
 * first's .w). We put a distinct probe in each attribute's .w (0.6 in the first, 0.8 in the second) and
 * output vec4(first.w, second.w, 0, 1): the green channel proves the second attribute is fetched from its
 * own offset/location. Buggy output would be [153,153,0,255] (green collapses to red); correct is
 * [153,204,0,255]. This is the WebGL2 analogue of the WGSL path, which always kept them distinct.
 */
async function caseInterleavedAttrs(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];

    const Vtx = struct('InterleavedVtx', { a: d.vec4f, b: d.vec4f }); // 32-byte stride, b at offset 16
    const U = 0.6;
    const V = 0.8;
    // fullscreen triangle in a.xyz; a.w = U probe, b.w = V probe (same on all 3 verts for constant interp).
    // biome-ignore format: vertex rows
    const data = new Float32Array([
        -1, -1, 0, U,   0, 0, 0, V,
         3, -1, 0, U,   0, 0, 0, V,
        -1,  3, 0, U,   0, 0, 0, V,
    ]);
    const vbuf = new GpuBuffer(Vtx, { data, usage: 'vertex' });
    const geometry = new Geometry();
    geometry.setBuffer('vertex', vbuf);

    const aFirst = attribute('vertex', d.vec4f, { stride: 32, offset: 0 });
    const aSecond = attribute('vertex', d.vec4f, { stride: 32, offset: 16 });
    const vColor = varying(vec4(aFirst.w, aSecond.w, f32(0), f32(1)), 'vColor');
    const material = new Material({
        vertex: vec4(aFirst.xyz, f32(1)),
        fragment: vColor,
        depthTest: false,
    });
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    renderScene(renderer, scene, camera);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    return { name: 'interleaved-attrs', pixel, expected: [u8(U), u8(V), 0, 255] };
}

/**
 * rtt-flip: prove the render-target V-flip. WebGL's framebuffer origin is bottom-left vs WebGPU's
 * top-left, so a texture RENDERED INTO is stored with its rows in the opposite V order; sampling it must
 * flip V to match WebGPU. Pass 1 renders a two-tone into the RT (clip-space top = RED, bottom = GREEN).
 * Pass 2 samples the RT at a FIXED uv in the top region (v=0.25) fullscreen and reads it back. WebGPU
 * would return the top color (RED) there; the flip makes WebGL agree. Without the flip WebGL samples the
 * bottom-up storage and returns GREEN, so this fails if the render-target flip regresses.
 */
async function caseRenderTargetFlip(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    // Pass 1: two-tone into the RT. clip y > 0 (top) = RED, below = GREEN.
    const geometry1 = createFullscreenTriangleGeometry();
    const position1 = attribute('position', d.vec3f);
    const vy = varying(position1.y, 'vy');
    const twoTone = new Material({
        vertex: vec4(position1, f32(1)),
        fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), vy.greaterThan(f32(0))),
        depthTest: false,
    });
    const scene1 = new Scene();
    scene1.add(new Mesh(geometry1, twoTone));
    const camera1 = new PerspectiveCamera();
    scene1.updateWorldMatrix();
    camera1.updateViewMatrix();

    const saved = activeTarget;
    activeTarget = rt;
    renderScene(renderer, scene1, camera1);
    activeTarget = saved;

    // Pass 2: sample the RT at a constant top-region uv (v = 0.25) onto the default framebuffer.
    activeClear = [0, 0, 0, 1];
    const geometry2 = createFullscreenTriangleGeometry();
    const position2 = attribute('position', d.vec3f);
    const sampleMat = new Material({
        vertex: vec4(position2, f32(1)),
        fragment: texture(rt.texture! as Texture).sample(vec2f(0.5, 0.25)),
        depthTest: false,
    });
    const scene2 = new Scene();
    scene2.add(new Mesh(geometry2, sampleMat));
    const camera2 = new PerspectiveCamera();
    scene2.updateWorldMatrix();
    camera2.updateViewMatrix();

    renderScene(renderer, scene2, camera2);
    const pixel = readCenter(renderer.backend.gl!);
    renderer.dispose();
    // v=0.25 is the top region, so RED (matching WebGPU's top-left sampling origin).
    return { name: 'rtt-flip', pixel, expected: [255, 0, 0, 255] };
}

/**
 * rt-layer-orient: a layer of a 2D-array target and a slice of a 3D one, each drawn top red and bottom green, read
 * back by top-left screenUV: red is the array's sample, green its load, blue the 3D sample and alpha its load. All
 * four run top to bottom as WebGPU's do, so the top is white and the bottom clear. WebGL renders bottom-up, and a 2D target's reads
 * were flipped back while these weren't, so they came out mirrored there.
 */
async function caseRtLayerOrient(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const position = attribute('position', d.vec3f);
    const clipY = varying(position.y, 'vyLayerOrient');
    const twoTone = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({
            vertex: vec4(position, f32(1)),
            fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), clipY.greaterThan(0)),
            depthTest: false,
        }),
    );
    twoTone.updateWorldMatrix();
    const layered = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', layers: 2, depthBuffer: false });
    const volume = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', dimension: '3d', layers: 2, depthBuffer: false });
    const drawn = frame(renderer);
    for (const target of [layered, volume]) {
        const pass = drawn.pass({ target, layer: 1, clear: [0, 0, 0, 1] });
        pass.draw(twoTone);
        pass.end();
    }
    drawn.submit();

    const array = layered.texture as ArrayTexture;
    const texel = vec2i(screenUV.mul(SIZE));
    const show = new Mesh(
        createFullscreenTriangleGeometry(),
        new Material({
            vertex: vec4(attribute('position', d.vec3f), f32(1)),
            fragment: vec4(
                arrayTexture(array, i32(1)).sample(screenUV).x,
                arrayTexture(array, i32(1)).load(texel).x,
                texture(volume.texture as Data3DTexture).sample(vec3(screenUV, 0.75)).x,
                texture(volume.texture as Data3DTexture).load(vec3i(texel, 1)).x,
            ),
            depthTest: false,
        }),
    );
    show.updateWorldMatrix();
    const shown = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm' });
    const f = frame(renderer);
    const pass = f.pass({ target: shown, clear: [0, 0, 0, 1] });
    pass.draw(show);
    pass.end();
    f.submit();

    const pixels = await read(renderer, shown);
    const top = texelOf(pixels, SIZE, CENTER, 3);
    const bottom = texelOf(pixels, SIZE, CENTER, SIZE - 4);
    renderer.dispose();
    const ok = top.every((c) => c > 128) && bottom.every((c) => c < 128);
    return {
        name: 'rt-layer-orient',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `top=[${top}] wants all high, bottom=[${bottom}] all low (array sample, array load, 3D sample, 3D load); swapped means mirrored`,
    };
}

/**
 * rt-load-orient: verifies the `.load()` (texelFetch) path applies the render-target V-flip at runtime,
 * indexed the way makecat's CanvasTrait occlusion does — `texture(rt).load(vec2i(screenUV * dims))`.
 * (makecat samples the DEPTH RT this way; SwiftShader can't sample depth textures, so this exercises the
 * identical shared flip helper on a COLOR RT — the depth path routes through the same `textureFlip`.)
 * Pass 1 writes two-tone into the RT (displayed TOP = RED, BOTTOM = GREEN). Pass 2 loads it by top-left
 * screenUV; the displayed top must read RED — without the flip, the texelFetch reads the mirrored row (GREEN).
 */
async function caseRtLoadOrient(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });

    // Pass 1: two-tone into the RT — clip y > 0 (top) = RED, below = GREEN.
    const g1 = createFullscreenTriangleGeometry();
    const p1 = attribute('position', d.vec3f);
    const vy = varying(p1.y, 'vyLoadOrient');
    const twoTone = new Material({
        vertex: vec4(p1, f32(1)),
        fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), vy.greaterThan(f32(0))),
        depthTest: false,
    });
    const s1 = new Scene();
    s1.add(new Mesh(g1, twoTone));
    const cam1 = new PerspectiveCamera();
    s1.updateWorldMatrix();
    cam1.updateViewMatrix();
    activeTarget = rt;
    renderScene(renderer, s1, cam1);
    activeTarget = null;

    // Pass 2: texelFetch the RT by top-left screenUV * dims (makecat's occlusion index) → output it.
    activeClear = [0, 0, 0, 1];
    const texNode = texture(rt.texture! as Texture);
    const texel = vec2i(mul(screenUV, vec2f(textureDimensions(texNode.bindingNode))));
    const g2 = createFullscreenTriangleGeometry();
    const p2 = attribute('position', d.vec3f);
    const showMat = new Material({
        vertex: vec4(p2, f32(1)),
        fragment: texNode.load(texel),
        depthTest: false,
    });
    const s2 = new Scene();
    s2.add(new Mesh(g2, showMat));
    const cam2 = new PerspectiveCamera();
    s2.updateWorldMatrix();
    cam2.updateViewMatrix();
    renderScene(renderer, s2, cam2);

    const gl = renderer.backend.gl!;
    const top = readAt(gl, CENTER, SIZE - 4); // displayed top → RED
    const bottom = readAt(gl, CENTER, 3); //     displayed bottom → GREEN
    renderer.dispose();
    // Correct (un-mirrored): displayed top loads RED, bottom loads GREEN.
    const ok = top[0] > 128 && top[1] < 128 && bottom[1] > 128 && bottom[0] < 128;
    return {
        name: 'rt-load-orient',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `top=[${top[0]},${top[1]}] bottom=[${bottom[0]},${bottom[1]}] (top must be RED; mirrored would swap)`,
    };
}

/**
 * depth-load-read: a DEPTH render target sampled via `depthTexture(rt).load(...)` must return real depth,
 * not 0 — and be correctly oriented. This is makecat's CanvasTrait occlusion read. A depth texture with a
 * LINEAR default filter is texture-INCOMPLETE in WebGL2 (depth is not filterable), so the read comes back
 * 0 → the occlusion discards everything → a screen-space mask; the NEAREST default fixes it. Pass 1 writes
 * depth 0.2 to the top (clip y>0) and 0.8 to the bottom via a frag-depth override; pass 2 reads it by
 * top-left screenUV. Displayed top must be the NEAR (dark ~0.2) depth — nonzero AND not mirrored.
 */
async function caseDepthLoadRead(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { count: 0, depthFormat: 'depth32float', depthSampled: true });

    const g1 = createFullscreenTriangleGeometry();
    const p1 = attribute('position', d.vec3f);
    const vy = varying(p1.y, 'vyDepthRead');
    const depthMat = new Material({
        vertex: vec4(p1, f32(1)),
        fragment: undefined,
        depth: select(f32(0.8), f32(0.2), vy.greaterThan(f32(0))),
    });
    const s1 = new Scene();
    s1.add(new Mesh(g1, depthMat));
    const cam1 = new PerspectiveCamera();
    s1.updateWorldMatrix();
    cam1.updateViewMatrix();
    activeTarget = rt;
    renderScene(renderer, s1, cam1);
    activeTarget = null;

    activeClear = [0, 0, 0, 1];
    const depthNode = depthTexture(rt.depthTexture!);
    const texel = vec2i(mul(screenUV, vec2f(textureDimensions(depthNode.bindingNode))));
    const sceneZ = depthNode.load(texel);
    const g2 = createFullscreenTriangleGeometry();
    const p2 = attribute('position', d.vec3f);
    const showMat = new Material({
        vertex: vec4(p2, f32(1)),
        fragment: vec4(sceneZ, sceneZ, sceneZ, f32(1)),
        depthTest: false,
    });
    const s2 = new Scene();
    s2.add(new Mesh(g2, showMat));
    const cam2 = new PerspectiveCamera();
    s2.updateWorldMatrix();
    cam2.updateViewMatrix();
    renderScene(renderer, s2, cam2);

    const gl = renderer.backend.gl!;
    const top = readAt(gl, CENTER, SIZE - 4); // displayed top → near depth 0.2 → dark (~51), NONZERO
    const bottom = readAt(gl, CENTER, 3); //     displayed bottom → far depth 0.8 → light (~204)
    renderer.dispose();
    // Nonzero (read works) AND oriented (top is the near/dark depth, not the mirrored far/light one).
    const ok = bottom[0] > top[0] && bottom[0] > 100 && top[0] < 128;
    return {
        name: 'depth-load-read',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `top=${top[0]} bottom=${bottom[0]} (top≈51 near, bottom≈204 far; both 0 = depth read broken)`,
    };
}

/**
 * void-fragment: a fragment that writes no colour, only discards, drawn into a depth-only target. The kept right
 * half takes its depth and the discarded left keeps the clear, so a cutout casts the shape it has.
 */
async function caseVoidFragment(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { count: 0, depthFormat: 'depth32float', depthSampled: true });
    const s1 = new Scene();
    s1.add(new Mesh(createFullscreenTriangleGeometry(), voidFragmentMaterial()));
    const cam1 = new PerspectiveCamera();
    s1.updateWorldMatrix();
    cam1.updateViewMatrix();
    activeTarget = rt;
    renderScene(renderer, s1, cam1);
    activeTarget = null;

    activeClear = [0, 0, 0, 1];
    const depthNode = depthTexture(rt.depthTexture!);
    const sceneZ = depthNode.load(vec2i(mul(screenUV, vec2f(textureDimensions(depthNode.bindingNode)))));
    const s2 = new Scene();
    s2.add(
        new Mesh(
            createFullscreenTriangleGeometry(),
            new Material({
                vertex: vec4(attribute('position', d.vec3f), f32(1)),
                fragment: vec4(sceneZ, sceneZ, sceneZ, f32(1)),
                depthTest: false,
            }),
        ),
    );
    const cam2 = new PerspectiveCamera();
    s2.updateWorldMatrix();
    cam2.updateViewMatrix();
    renderScene(renderer, s2, cam2);

    const gl = renderer.backend.gl!;
    const left = readAt(gl, 3, CENTER);
    const right = readAt(gl, SIZE - 4, CENTER);
    renderer.dispose();
    const ok = left[0] > 240 && right[0] < 230;
    return {
        name: 'void-fragment',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `left=${left[0]} right=${right[0]} (the discarded left at the clear, 255; the kept right nearer)`,
    };
}

/**
 * pass-depth-sample: replicates makecat's FULL CanvasTrait machinery, not just a direct RenderTarget —
 * a `renderTexture()` renders a scene, its depth is taken via `getDepthTextureNode()`, and a composite pass
 * composite samples that pass-depth via `.load(screenUV * dims)` (the exact occlusion index). Proves the
 * pass depth is written + sampleable through the display-node pipeline. Scene writes depth 0.2 to the top,
 * 0.8 to the bottom; the composite reads it back — top must be near (dark), NONZERO, and not mirrored.
 * A 0 here is the makecat "black canvas / occlusion mask" bug reproduced end to end.
 */
async function casePassDepthSample(): Promise<CaseResult> {
    const renderer = await newRenderer();

    const scene = new Scene();
    const camera = new PerspectiveCamera();
    scene.add(camera);
    const g = createFullscreenTriangleGeometry();
    const p = attribute('position', d.vec3f);
    const vy = varying(p.y, 'vyPassDepth');
    const sceneMat = new Material({
        vertex: vec4(p, f32(1)),
        fragment: vec4(f32(0), f32(0), f32(0), f32(1)),
        depth: select(f32(0.8), f32(0.2), vy.greaterThan(f32(0))),
    });
    scene.add(new Mesh(g, sceneMat));
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    // makecat's exact wiring: pass → getDepthTextureNode → composite samples depth via .load(). Note the
    // composite ALSO references the pass COLOR (× 0) — a pass only renders when its output is referenced,
    // and makecat's fxaa samples the scene color, so its scenePass renders and its depth is populated. Just
    // sampling the depth wouldn't trigger the render (the RT would stay at its 1×1 init size).
    const scenePass = renderTexture(scene, camera);
    const sceneDepth = scenePass.getDepthTextureNode();
    const sceneColor = scenePass.getTextureNode();
    const texel = vec2i(mul(screenUV, vec2f(textureDimensions(sceneDepth.bindingNode))));
    const z = sceneDepth.load(texel);
    const composite = fullscreen(renderOutput(vec4(z, z, z, f32(1)).add(sceneColor.mul(f32(0)))));

    const f = frame(renderer);
    // magenta clear so an empty/black result is unambiguous
    const compositePass = f.pass({ target: renderer.backend.target, clear: [1, 0, 1, 1] });
    compositePass.draw(composite);
    compositePass.end();
    f.submit();

    const gl = renderer.backend.gl!;
    const top = readAt(gl, CENTER, SIZE - 4);
    const bottom = readAt(gl, CENTER, 3);
    renderer.dispose();
    // Read works (nonzero) AND oriented (top near/dark, bottom far/light). 0 = the makecat pass-depth bug.
    const ok = bottom[0] > top[0] && bottom[0] > 150 && top[0] > 30 && top[0] < 200;
    return {
        name: 'pass-depth-sample',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `top=${top[0]} bottom=${bottom[0]} (pass-depth via a composite pass; both 0 = makecat's bug reproduced)`,
    };
}

/**
 * pass-occlude: makecat's TWO-pass CanvasTrait occlusion end to end — a SCENE pass writes depth, then a
 * SEPARATE OVERLAY pass renders a fullscreen "canvas" quad whose material samples the SCENE pass's depth
 * (`scenePass.getDepthTextureNode().load()`) and shows BLUE where occluded (scene in front) / GREEN where
 * visible. Directly tests `getDepthTextureNode()` + the cross-pass texture binding: the overlay must read
 * the SCENE pass's written depth from inside a DIFFERENT pass's render. Scene depth = 0.3 (top half) /
 * 1.0 (bottom); the canvas sits at depth 0.5 → TOP must be occluded (BLUE), BOTTOM visible (GREEN). All
 * GREEN = "not occluded" (the reported makecat symptom); that would mean the overlay read a wrong/cleared depth.
 */
async function casePassOcclude(): Promise<CaseResult> {
    const renderer = await newRenderer();

    // Scene pass: depth 0.3 in the top half (clip y > 0), 1.0 (far) in the bottom.
    const scene = new Scene();
    const scam = new PerspectiveCamera();
    scene.add(scam);
    const sg = createFullscreenTriangleGeometry();
    const sp = attribute('position', d.vec3f);
    const svy = varying(sp.y, 'occSvy');
    const sMat = new Material({
        vertex: vec4(sp, f32(1)),
        fragment: vec4(f32(1), f32(0), f32(0), f32(1)), // RED scene, everywhere
        depth: select(f32(1.0), f32(0.3), svy.greaterThan(f32(0))),
        depthTest: false, // ALWAYS pass so frag-depth writes across the whole quad (no discard confound)
    });
    scene.add(new Mesh(sg, sMat));
    scene.updateWorldMatrix();
    scam.updateViewMatrix();

    const scenePass = renderTexture(scene, scam);
    const sceneColor = scenePass.getTextureNode();
    const sceneDepth = scenePass.getDepthTextureNode();

    // Overlay "canvas" at depth 0.5, sampling the SCENE depth: GREEN (premult) where visible, transparent
    // where occluded (scene in front). This is makecat's exact occlusion pattern.
    const overlayScene = new Scene();
    const ocam = new PerspectiveCamera();
    overlayScene.add(ocam);
    const og = createFullscreenTriangleGeometry();
    const op = attribute('position', d.vec3f);
    const texel = vec2i(mul(screenUV, vec2f(textureDimensions(sceneDepth.bindingNode))));
    const sceneZ = sceneDepth.load(texel);
    const occluded = f32(0.5).greaterThan(sceneZ); // canvas (0.5) behind scene (sceneZ < 0.5) → occluded
    const canvasA = select(f32(1), f32(0), occluded); // occluded ? 0 : 1 → visible alpha
    const oMat = new Material({
        vertex: vec4(op, f32(1)),
        fragment: vec4(f32(0), canvasA, f32(0), canvasA), // premultiplied green
        depthTest: false,
    });
    overlayScene.add(new Mesh(og, oMat));
    overlayScene.updateWorldMatrix();
    ocam.updateViewMatrix();

    const overlayPass = renderTexture(overlayScene, ocam);
    // sceneColor is genuinely blended (premultiplied over), so the scene pass is not pruned and runs first.
    const ov = overlayPass.getTextureNode();
    const compRgb = sceneColor.rgb.mul(f32(1).sub(ov.a)).add(ov.rgb);
    const composite = fullscreen(renderOutput(vec4(compRgb, f32(1))));

    const f = frame(renderer);
    const compositePass = f.pass({ target: renderer.backend.target, clear: [1, 0, 1, 1] });
    compositePass.draw(composite);
    compositePass.end();
    f.submit();

    const gl = renderer.backend.gl!;
    const top = readAt(gl, CENTER, SIZE - 4); // scene 0.3 in front → occluded → shows RED scene
    const bottom = readAt(gl, CENTER, 3); //     scene 1.0 far → visible → GREEN canvas
    renderer.dispose();
    const ok = top[0] > 128 && top[1] < 128 && bottom[1] > 128 && bottom[0] < 128;
    return {
        name: 'pass-occlude',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `top(r,g)=[${top[0]},${top[1]}] bottom(r,g)=[${bottom[0]},${bottom[1]}] (top RED=occluded, bottom GREEN=visible; all-GREEN=not occluded)`,
    };
}

/** Read the default framebuffer at (x,y). readPixels origin is bottom-left, so y=SIZE-4 is the
 *  DISPLAYED TOP and y=3 is the DISPLAYED BOTTOM. */
function readAt(gl: WebGL2RenderingContext, x: number, y: number): [number, number, number, number] {
    const buf = new Uint8Array(4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return [buf[0], buf[1], buf[2], buf[3]];
}

const isRed = (c: number[]): boolean => c[0] > 200 && c[1] < 60 && c[2] < 60;

/**
 * screen-orient-direct: two-tone (clip top RED, bottom GREEN) rendered DIRECTLY to the default
 * framebuffer. The browser presents the default fb right-side-up, so displayed-top MUST be RED. The
 * baseline for `screen-orient-present` below — proves the direct path is upright before comparing.
 */
async function caseScreenOrientDirect(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const g = createFullscreenTriangleGeometry();
    const p = attribute('position', d.vec3f);
    const vy = varying(p.y, 'vy');
    const mat = new Material({
        vertex: vec4(p, f32(1)),
        fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), vy.greaterThan(f32(0))),
        depthTest: false,
    });
    const s = new Scene();
    s.add(new Mesh(g, mat));
    const c = new PerspectiveCamera();
    s.updateWorldMatrix();
    c.updateViewMatrix();
    renderScene(renderer, s, c);
    const gl = renderer.backend.gl!;
    const dispTop = readAt(gl, CENTER, SIZE - 4);
    const dispBottom = readAt(gl, CENTER, 3);
    renderer.dispose();
    return {
        name: 'screen-orient-direct',
        pixel: isRed(dispTop) ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `dispTop=${dispTop.join(',')} dispBottom=${dispBottom.join(',')} (top should be RED)`,
    };
}

/**
 * screen-orient-present: the app present path — two-tone into an RT, then a fullscreen pass sampling
 * it via `screenUV` to the default framebuffer (the studio/avatar `renderOutput(fxaa(texture(rt)))`
 * shape, minus the pure color math, which doesn't affect orientation). Displayed-top MUST be RED to
 * match the direct baseline / WebGPU. GREEN means the on-screen present is vertically mirrored, which
 * happens when gl_FragCoord.y (bottom-up) isn't flipped to top-left: screenUV then double-inverts
 * against the render-target sample flip. The constant-uv `rtt-flip` case can't catch this — it needs
 * a screenUV-varying sample across the whole image.
 */
async function caseScreenOrientPresent(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    // pass 1: two-tone into the RT.
    const g1 = createFullscreenTriangleGeometry();
    const p1 = attribute('position', d.vec3f);
    const vy = varying(p1.y, 'vy');
    const twoTone = new Material({
        vertex: vec4(p1, f32(1)),
        fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), vy.greaterThan(f32(0))),
        depthTest: false,
    });
    const s1 = new Scene();
    s1.add(new Mesh(g1, twoTone));
    const c1 = new PerspectiveCamera();
    s1.updateWorldMatrix();
    c1.updateViewMatrix();
    const saved = activeTarget;
    activeTarget = rt;
    renderScene(renderer, s1, c1);
    activeTarget = saved;
    // pass 2: present via screenUV to the default framebuffer.
    activeClear = [0, 0, 0, 1];
    const g2 = createFullscreenTriangleGeometry();
    const p2 = attribute('position', d.vec3f);
    const present = new Material({
        vertex: vec4(p2, f32(1)),
        fragment: texture(rt.texture! as Texture).sample(screenUV),
        depthTest: false,
    });
    const s2 = new Scene();
    s2.add(new Mesh(g2, present));
    const c2 = new PerspectiveCamera();
    s2.updateWorldMatrix();
    c2.updateViewMatrix();
    renderScene(renderer, s2, c2);
    const gl = renderer.backend.gl!;
    const dispTop = readAt(gl, CENTER, SIZE - 4);
    const dispBottom = readAt(gl, CENTER, 3);
    renderer.dispose();
    return {
        name: 'screen-orient-present',
        pixel: isRed(dispTop) ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `dispTop=${dispTop.join(',')} dispBottom=${dispBottom.join(',')} (top should be RED; GREEN = mirrored)`,
    };
}

/**
 * fragcoord-direct: a shader that reads RAW gl_FragCoord (screenCoordinate), NOT screenUV, and splits
 * the image by pixel row straight to the default framebuffer. With fragCoord flipped to WebGPU's
 * top-left origin, `fragCoord.y < height/2` is the DISPLAYED TOP, so displayed-top MUST be RED. Guards
 * the global fragCoord flip for direct (non-screenUV) position reads.
 */
async function caseFragCoordDirect(): Promise<CaseResult> {
    const renderer = await newRenderer();
    activeClear = [0, 0, 0, 1];
    const g = createFullscreenTriangleGeometry();
    const p = attribute('position', d.vec3f);
    const mat = new Material({
        vertex: vec4(p, f32(1)),
        // top-left fragCoord: y < half → top → RED, else GREEN.
        fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), screenCoordinate.y.lessThan(f32(SIZE / 2))),
        depthTest: false,
    });
    const s = new Scene();
    s.add(new Mesh(g, mat));
    const c = new PerspectiveCamera();
    s.updateWorldMatrix();
    c.updateViewMatrix();
    renderScene(renderer, s, c);
    const gl = renderer.backend.gl!;
    const dispTop = readAt(gl, CENTER, SIZE - 4);
    const dispBottom = readAt(gl, CENTER, 3);
    renderer.dispose();
    return {
        name: 'fragcoord-direct',
        pixel: isRed(dispTop) ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `dispTop=${dispTop.join(',')} dispBottom=${dispBottom.join(',')} (top should be RED)`,
    };
}

/**
 * fragcoord-two-sizes: one program draws a full-size target, then a half-size one, in one frame, red where raw
 * gl_FragCoord.y < 2 (the top two rows, with the flip to WebGPU's top-left origin). The program carries over from the
 * first pass, so the second must write its own flip height: with the first's, every row reads as below the half and
 * the top comes out green.
 */
async function caseFragCoordTwoSizes(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const mesh = fullscreen(select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), screenCoordinate.y.lessThan(f32(2))));
    mesh.material.depthTest = false;
    mesh.updateWorldMatrix();
    const large = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm' });
    const small = createRenderTarget(SIZE / 2, SIZE / 2, { colorFormat: 'rgba8unorm' });
    const f = frame(renderer);
    for (const target of [large, small]) {
        const pass = f.pass({ target, clear: [0, 0, 0, 1] });
        pass.draw(mesh);
        pass.end();
    }
    f.submit();
    const rows = async (target: typeof large, size: number) => {
        const px = await read(renderer, target);
        const at = (y: number) => Array.from(px.slice((y * size + size / 2) * 4, (y * size + size / 2) * 4 + 4));
        return { top: at(0), bottom: at(size - 1) };
    };
    const a = await rows(large, SIZE);
    const b = await rows(small, SIZE / 2);
    renderer.dispose();
    const red = (c: number[]) => c[0] > 200 && c[1] < 60;
    const green = (c: number[]) => c[1] > 200 && c[0] < 60;
    const ok = red(a.top) && green(a.bottom) && red(b.top) && green(b.bottom);
    return {
        name: 'fragcoord-two-sizes',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `large top=${a.top} bottom=${a.bottom} small top=${b.top} bottom=${b.bottom} (tops should be RED)`,
    };
}

/**
 * geomuv-present: two-tone into an RT, then present sampling by the fullscreen triangle's GEOMETRY uv
 * attribute (top-left convention), NOT screenUV, to the default framebuffer. Isolates the render-target
 * V-flip for geometry-uv sampling (no fragCoord in the uv). Displayed-top MUST be RED.
 */
async function caseGeomUvPresent(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    // pass 1: two-tone into the RT (clip top RED, bottom GREEN).
    const g1 = createFullscreenTriangleGeometry();
    const p1 = attribute('position', d.vec3f);
    const vy = varying(p1.y, 'vy');
    const twoTone = new Material({
        vertex: vec4(p1, f32(1)),
        fragment: select(vec4(0, 1, 0, 1), vec4(1, 0, 0, 1), vy.greaterThan(f32(0))),
        depthTest: false,
    });
    const s1 = new Scene();
    s1.add(new Mesh(g1, twoTone));
    const c1 = new PerspectiveCamera();
    s1.updateWorldMatrix();
    c1.updateViewMatrix();
    const saved = activeTarget;
    activeTarget = rt;
    renderScene(renderer, s1, c1);
    activeTarget = saved;
    // pass 2: present sampling by the geometry uv (top-left), not screenUV.
    activeClear = [0, 0, 0, 1];
    const g2 = createFullscreenTriangleGeometry();
    const p2 = attribute('position', d.vec3f);
    const vUv = varying(attribute('uv', d.vec2f), 'vUv');
    const present = new Material({
        vertex: vec4(p2, f32(1)),
        fragment: texture(rt.texture! as Texture).sample(vUv),
        depthTest: false,
    });
    const s2 = new Scene();
    s2.add(new Mesh(g2, present));
    const c2 = new PerspectiveCamera();
    s2.updateWorldMatrix();
    c2.updateViewMatrix();
    renderScene(renderer, s2, c2);
    const gl = renderer.backend.gl!;
    const dispTop = readAt(gl, CENTER, SIZE - 4);
    const dispBottom = readAt(gl, CENTER, 3);
    renderer.dispose();
    return {
        name: 'geomuv-present',
        pixel: isRed(dispTop) ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `dispTop=${dispTop.join(',')} dispBottom=${dispBottom.join(',')} (top should be RED)`,
    };
}

/**
 * viewport-cell-present: the studio-grid shape. Render solid RED into the TOP-HALF cell of a shared RT
 * via viewport+scissor (a top-left rect) over a BLUE-cleared RT, then present the whole RT via screenUV.
 * The RED cell MUST land in the DISPLAYED TOP (viewport Y flipped to GL's bottom-left) with BLUE below.
 * If the viewport Y-flip regresses, RED lands at the bottom.
 */
async function caseViewportCellPresent(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const rt = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    // clear the whole RT to BLUE.
    activeClear = [0, 0, 1, 1];
    const saved = activeTarget;
    activeTarget = rt;
    renderScene(renderer, new Scene(), new PerspectiveCamera());
    // draw solid RED into the top-half cell (top-left rect), without re-clearing the blue. The cell is
    // named by the pass desc; a render target carries no viewport or scissor of its own.
    const g = createFullscreenTriangleGeometry();
    const p = attribute('position', d.vec3f);
    const red = new Material({ vertex: vec4(p, f32(1)), fragment: vec4(1, 0, 0, 1), depthTest: false });
    const cell = new Mesh(g, red);
    cell.updateWorldMatrix();
    const c = new PerspectiveCamera();
    c.updateViewMatrix();

    const f = frame(renderer);
    const cellPass = f.pass({
        target: rt,
        camera: c,
        clear: false,
        clearDepth: false,
        viewport: { x: 0, y: 0, width: SIZE, height: SIZE / 2 },
        scissor: { x: 0, y: 0, width: SIZE, height: SIZE / 2 },
        label: 'cell',
    });
    cellPass.draw(cell);
    cellPass.end();
    f.submit();

    activeTarget = saved;
    activeClear = [0, 0, 0, 1];
    const g2 = createFullscreenTriangleGeometry();
    const p2 = attribute('position', d.vec3f);
    const present = new Material({
        vertex: vec4(p2, f32(1)),
        fragment: texture(rt.texture! as Texture).sample(screenUV),
        depthTest: false,
    });
    const s2 = new Scene();
    s2.add(new Mesh(g2, present));
    const c2 = new PerspectiveCamera();
    s2.updateWorldMatrix();
    c2.updateViewMatrix();
    renderScene(renderer, s2, c2);
    const gl = renderer.backend.gl!;
    const dispTop = readAt(gl, CENTER, SIZE - 4);
    const dispBottom = readAt(gl, CENTER, 3);
    renderer.dispose();
    const isBlue = (col: number[]): boolean => col[2] > 200 && col[0] < 60 && col[1] < 60;
    const pass = isRed(dispTop) && isBlue(dispBottom);
    return {
        name: 'viewport-cell-present',
        pixel: pass ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `dispTop=${dispTop.join(',')} dispBottom=${dispBottom.join(',')} (top RED, bottom BLUE)`,
    };
}

/**
 * gpu-timing: the inspector's WebGL timing brackets the GPU work of both kernel kinds. Asserts the
 * shape unconditionally — a render entry and a `transform-feedback:` kernel entry, both GPU-timed
 * kinds — and the timings themselves only where the driver exposes the timer extension, which
 * SwiftShader need not. Green iff every assertion that applies here held.
 */
async function caseGpuTiming(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const inspector = new RendererInspector();
    renderer.inspector = inspector;

    const N = 4;
    const kernel = transformFeedback((io) => ({ pos: io.pos.add(io.vel) }), {
        inputs: { pos: d.vec4f, vel: d.vec4f },
        outputs: { pos: d.vec4f },
        name: 'particles',
    });
    let front = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4) });
    let back = new GpuBuffer(d.vec4f, { count: N });
    const velBuf = new GpuBuffer(d.vec4f, { data: new Float32Array(N * 4).fill(1) });

    const geometry = createFullscreenTriangleGeometry();
    const material = new Material({
        vertex: vec4(attribute('position', d.vec3f), f32(1)),
        fragment: vec4(f32(0), f32(1), f32(0), f32(1)),
        depthTest: false,
    });
    const scene = new Scene();
    scene.add(new Mesh(geometry, material));
    const camera = new PerspectiveCamera();
    scene.updateWorldMatrix();
    camera.updateViewMatrix();

    // Frames are spaced across event-loop ticks: a timer query resolves a frame or two later, and on
    // this harness's single-threaded GL backend the GPU only makes progress when the loop turns (the
    // same reason `pollFence` cannot spin on one tick). Each frame's `finish()` polls, so the loop
    // runs until the first frame's timings land or the budget is spent.
    const renderFrameOnce = (): void => {
        const f = frame(renderer);
        const tf = f.transformFeedback();
        tf.dispatch(kernel, { inputs: { pos: front, vel: velBuf }, outputs: { pos: back }, count: N });
        tf.end();
        const pass = f.pass({ target: renderer.backend.target, clear: [0, 0, 0, 1], camera, label: 'main' });
        pass.draw(scene.children[0] as Mesh);
        pass.end();
        f.submit();
        const swap = front;
        front = back;
        back = swap;
    };

    let frames = 0;
    for (; frames < 30; frames++) {
        renderFrameOnce();
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (inspector.frames[0]?.gpuMs !== null && inspector.frames[0] !== null) break;
    }

    const record = inspector.frames[0];
    const flat: { kind: string; name: string; gpuMs: number | null }[] = [];
    const walk = (entries: readonly { kind: string; name: string; children: never[] }[]): void => {
        for (const e of entries) {
            flat.push({ kind: e.kind, name: e.name, gpuMs: (e as { gpuMs?: number | null }).gpuMs ?? null });
            walk(e.children);
        }
    };
    if (record) walk(record.timeline as never);

    const renderEntry = flat.find((e) => e.kind === 'render' && e.name === 'main');
    const kernelEntry = flat.find((e) => e.kind === 'compute' && e.name.startsWith('transform-feedback:'));

    const ext = renderer.backend.gl!.getExtension('EXT_disjoint_timer_query_webgl2') as { GPU_DISJOINT_EXT: number } | null;
    const structural = record !== null && renderEntry !== undefined && kernelEntry !== undefined;
    // No extension, no timings to demand — the shape is what this case can always assert.
    const timings = ext === null || (renderEntry!.gpuMs !== null && kernelEntry!.gpuMs !== null && record!.gpuMs !== null);
    const ok = structural && timings;

    const note = !structural
        ? `entries: ${flat.map((e) => `${e.kind}:${e.name}`).join(', ') || '(none)'}`
        : ext === null
          ? 'no timer extension; shape only'
          : `render ${renderEntry!.gpuMs?.toFixed(2)}ms, kernel ${kernelEntry!.gpuMs?.toFixed(2)}ms, ` +
            `frame ${record!.gpuMs?.toFixed(2)}ms after ${frames} frames`;

    renderer.inspector = null;
    renderer.dispose();
    return {
        name: 'gpu-timing',
        pixel: ok ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: note.slice(0, 96),
    };
}

/**
 * clear-ignores-scissor: a scissor bounds the draws, never the clear. `gl.clear` obeys the scissor box
 * and WebGPU's `loadOp` does not, so clearing under one made a single desc mean two different regions.
 */
async function caseClearIgnoresScissor(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const gl = renderer.backend.gl!;

    const f = frame(renderer);
    f.pass({ target: renderer.backend.target, clear: [0, 0, 1, 1], label: 'blue' }).end();
    // A corner scissor, far from the centre this reads: the second clear must still reach it.
    f.pass({
        target: renderer.backend.target,
        clear: [1, 0, 0, 1],
        scissor: { x: 0, y: 0, width: 4, height: 4 },
        label: 'red-under-scissor',
    }).end();
    f.submit();

    const centre = readAt(gl, CENTER, CENTER);
    renderer.dispose();
    return {
        name: 'clear-ignores-scissor',
        pixel: isRed(centre) ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `centre=${centre.join(',')} (red = the clear reached past the scissor)`,
    };
}

/** A box at the origin, a camera at z=3 facing it, and a camera at the same spot facing away. */
function boxBetweenCameras(): { box: Mesh; facing: PerspectiveCamera; away: PerspectiveCamera } {
    const worldPosition = mul(modelWorldMatrix, vec4(attribute('position', d.vec3f), f32(1)));
    const clipPosition = mul(cameraProjectionMatrix, mul(cameraViewMatrix, worldPosition));
    const box = new Mesh(createBoxGeometry(1, 1, 1), new Material({ vertex: clipPosition, fragment: vec4(0, 0, 1, 1) }));
    box.updateWorldMatrix();
    const aimed = (target: [number, number, number]) => {
        const camera = new PerspectiveCamera(Math.PI / 4, 1, 0.1, 100);
        camera.position[2] = 3;
        camera.lookAt(target);
        camera.updateWorldMatrix();
        camera.updateViewMatrix();
        return camera;
    };
    return { box, facing: aimed([0, 0, 0]), away: aimed([0, 0, 10]) };
}

/**
 * pass-views: one pass drawing two views, as a shadow atlas does. The left half is drawn from a camera facing a box,
 * the right half from one at the same spot facing away, each under its own viewport and scissor. The left half's
 * centre shows the box and the right half's shows the clear; both halves alike means the draws shared a camera. A
 * top-left rect lands top-left, so GL's flipped viewport origin is in it too: the rects split left from right only.
 */
async function casePassViews(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const { box, facing, away } = boxBetweenCameras();
    const left = { x: 0, y: 0, width: SIZE / 2, height: SIZE };
    const right = { x: SIZE / 2, y: 0, width: SIZE / 2, height: SIZE };

    for (let frameIndex = 0; frameIndex < 2; frameIndex++) {
        const f = frame(renderer);
        const pass = f.pass({ target, clear: [0, 0, 0, 1], label: 'views' });
        pass.setCamera(facing);
        pass.setViewport(left);
        pass.setScissor(left);
        pass.draw(box);
        pass.setCamera(away);
        pass.setViewport(right);
        pass.setScissor(right);
        pass.draw(box);
        pass.end();
        f.submit();
    }

    const pixels = await read(renderer, target);
    const at = (x: number, y: number) => {
        const i = (y * SIZE + x) * 4;
        return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
    };
    const leftCentre = at(SIZE / 4, SIZE / 2);
    const rightCentre = at((SIZE * 3) / 4, SIZE / 2);
    renderer.dispose();
    const blue = leftCentre[2] > 200 && leftCentre[0] < 60 && leftCentre[1] < 60;
    const black = rightCentre[0] < 60 && rightCentre[1] < 60 && rightCentre[2] < 60;
    return {
        name: 'pass-views',
        pixel: blue && black ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `left=${leftCentre.join(',')} (box, blue) right=${rightCentre.join(',')} (clear, black)`,
    };
}

/**
 * bin-views: pass-views with its draws in a bin keyed by pipeline, then view, so the encode interleaves the cameras: a
 * blue box from each, then a green box at the same spot from each. Each draw must keep the camera and rects it was
 * drawn under, the camera through the pass's slot for its scope. The left centre is blue (the green box, as deep,
 * fails the depth test), green when the blue box drew from the wrong camera, and the right centre is the clear.
 */
async function caseBinViews(): Promise<CaseResult> {
    const renderer = await newRenderer();
    const target = createRenderTarget(SIZE, SIZE, { colorFormat: 'rgba8unorm', depthBuffer: true });
    const { box, facing, away } = boxBetweenCameras();
    const green = new Mesh(box.geometry, new Material({ vertex: box.material.vertex, fragment: vec4(0, 1, 0, 1) }));
    green.updateWorldMatrix();
    const left = { x: 0, y: 0, width: SIZE / 2, height: SIZE };
    const right = { x: SIZE / 2, y: 0, width: SIZE / 2, height: SIZE };

    for (let frameIndex = 0; frameIndex < 2; frameIndex++) {
        const f = frame(renderer);
        const pass = f.pass({ target, clear: [0, 0, 0, 1], label: 'bin-views' });
        const casters = pass.bin({ key: ['pipeline', 'view'] });
        pass.setCamera(facing);
        pass.setViewport(left);
        pass.setScissor(left);
        casters.draw(box);
        casters.draw(green);
        pass.setCamera(away);
        pass.setViewport(right);
        pass.setScissor(right);
        casters.draw(box);
        casters.draw(green);
        pass.end();
        f.submit();
    }

    const pixels = await read(renderer, target);
    const at = (x: number, y: number) => {
        const i = (y * SIZE + x) * 4;
        return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
    };
    const leftCentre = at(SIZE / 4, SIZE / 2);
    const rightCentre = at((SIZE * 3) / 4, SIZE / 2);
    renderer.dispose();
    const blue = leftCentre[2] > 200 && leftCentre[0] < 60 && leftCentre[1] < 60;
    const black = rightCentre[0] < 60 && rightCentre[1] < 60 && rightCentre[2] < 60;
    return {
        name: 'bin-views',
        pixel: blue && black ? [0, 255, 0, 255] : [255, 0, 0, 255],
        expected: [0, 255, 0, 255],
        note: `left=${leftCentre.join(',')} (blue box) right=${rightCentre.join(',')} (clear, black)`,
    };
}

export async function run(): Promise<RunResult> {
    try {
        const cases: CaseResult[] = [];
        const runners: Array<() => Promise<CaseResult>> = [
            caseScreenOrientDirect,
            caseScreenOrientPresent,
            caseFragCoordDirect,
            caseGeomUvPresent,
            caseViewportCellPresent,
            casePassViews,
            caseBinViews,
            caseClear,
            caseClearIgnoresScissor,
            caseCompilePrewarm,
            caseSolid,
            caseFrameApi,
            caseUnstoredDepth,
            caseFrameDone,
            caseForeignCanvas,
            caseDrawScene,
            caseDrawUniformWithinPass,
            caseCubeCamera,
            caseDrawOpts,
            caseDrawMaterial,
            caseBundleReplay,
            () => caseDrawsList(true),
            () => caseDrawsList(false),
            caseResetState,
            caseSceneSwitch,
            caseFragCoordTwoSizes,
            caseBufferSwap,
            caseClearDepth,
            caseClearDepthOnly,
            caseClearSelective,
            caseFullscreen,
            caseUniform,
            caseNamedParameters,
            caseBitBuiltins,
            caseVoidFragment,
            caseLit,
            caseTextured,
            caseStorageAndTexture,
            caseInterleavedAttrs,
            caseRenderTargetFlip,
            caseRtLoadOrient,
            caseRtLayerOrient,
            caseDepthLoadRead,
            casePassDepthSample,
            casePassOcclude,
            caseIntegerTexture,
            caseIntegerTargetSharedDepth,
            caseStructTexture,
            caseStructTextureMat4,
            caseStructTexturePackedUnorm,
            caseStructTexturePackedHalf,
            caseStructTexturePackedSnorm,
            caseStructTextureBits,
            caseStructTextureGrow,
            caseStructTexturePartial,
            caseStorageStruct,
            caseStorageU32,
            caseStorageU32Odd,
            caseStorageVec2,
            caseStorageU32Struct,
            caseStorageMat4,
            caseStorageDynamic,
            caseStorageStore,
            caseStoragePad,
            caseStoragePadDynamic,
            caseStoragePartialSpans,
            caseWriteBuffer,
            caseWriteBufferRows,
            caseWriteBufferTexelAlign,
            caseCopyBuffer,
            caseClearBuffer,
            caseCopyBufferCpuSource,
            caseCopyBufferRows,
            caseCopyBufferUnpack,
            caseCopyTexture,
            caseCopyTextureFromTarget,
            caseCopyTextureFromLayer,
            caseCopyTextureIntoTarget,
            caseWriteTexture,
            caseWriteTextureLayers,
            caseWriteTextureCube,
            caseCpuLessIndex,
            caseWriteBufferTfInput,
            caseRenderToTexture,
            caseReadbackOrientation,
            caseReadbackInFlight,
            caseHeadlessOffscreen,
            caseMsaa,
            caseMsaaDepth,
            caseCubeRtt,
            caseRtMipDepth,
            caseRtArrayLayer,
            caseRt3dSlice,
            caseRtMsaaLayers,
            caseInvariantPrepassEqual,
            caseIndirectUnsupported,
            caseDepthBias,
            caseAlphaToCoverage,
            caseMrt,
            caseMrtUnwrittenKept,
            caseUniformArrayFlat,
            caseLiteralEdges,
            caseFloatRemainder,
            caseIntegerDivision,
            caseDerivativeOrientation,
            casePackAndIntegerBuiltins,
            caseClipDepth,
            caseNumberOperands,
            caseMrt4Rgba8,
            caseMrt2Rgba16f,
            caseMrt4Rgba16fUpfront,
            caseMrt4Rgba16fLazy,
            caseRtResizeRealloc,
            caseCubemap,
            caseArrayLayerPartial,
            caseArrayLayerPartialUntouched,
            caseCubeFacePartial,
            caseSubrectPartial,
            caseSubrectPartialNeighbour,
            caseInstanced,
            caseTransparentDefaultBlend,
            caseDisposeReleasesResources,
            caseBatchedDrawsGreen,
            caseBatchedDrawsRed,
            caseBatchedDrawsNonIndexed,
            caseUnknownFormatUnsupported,
            caseMrtBlendUnsupported,
            caseCubeMips,
            caseBgra8Unsupported,
            caseTransformFeedback,
            caseTransformFeedbackPingPong,
            caseTransformFeedbackReadbackAsync,
            caseTransformFeedbackUniform,
            caseTransformFeedbackUniformWithinPass,
            caseTransformFeedbackNeighbour,
            caseTransformFeedbackAliasGuard,
            caseTransformFeedbackUnboundOutput,
            caseTransformFeedbackPass,
            caseGpuTiming,
            // NOTE: shadow-map (comparison sampler) is NOT asserted here — SwiftShader (the headless
            // WebGL2 backend this harness runs on) does not honor sampler2DShadow depth comparison
            // (a hand-rolled pure-GL shadow program returns "lit" for every ref against a
            // gpucat-rendered depth-texture target). See the WebGL shadow-map example; it exercises
            // the depth render-target + comparison-sampler path for real hardware.
        ];
        for (const runner of runners) {
            try {
                cases.push(await runner());
            } catch (err) {
                cases.push({
                    name: runner.name.replace(/^case/, '').toLowerCase(),
                    pixel: [0, 0, 0, 0],
                    expected: [0, 0, 0, 0],
                    error: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err),
                });
            }
        }
        return { cases };
    } catch (err) {
        return { contextError: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err) };
    }
}

(globalThis as unknown as { __webglRender: { run: typeof run } }).__webglRender = { run };

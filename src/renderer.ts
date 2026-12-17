import { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { Engine } from "@babylonjs/core/Engines/engine";
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";

/* Creates a WebGPU engine where the browser supports WebGPU, otherwise a WebGL engine.
   The page URL parameter renderer=webgl forces WebGL. The chosen renderer is written to the canvas's data-renderer attribute. */
export function createRenderEngine(canvas: HTMLCanvasElement): Promise<AbstractEngine> {
    const forceWebGL = new URLSearchParams(window.location.search).get("renderer") === "webgl";
    const webGPU: Promise<AbstractEngine | null> = forceWebGL ? Promise.resolve(null) : WebGPUEngine.IsSupportedAsync.then((supported) => {
        return supported ? WebGPUEngine.CreateAsync(canvas) : null;
    }).catch((reason) => {
        console.warn("WebGPU is unavailable; rendering with WebGL.", reason);
        return null;
    });
    return webGPU.then((engine) => {
        const chosen = engine || new Engine(canvas);
        canvas.dataset.renderer = chosen.isWebGPU ? "webgpu" : "webgl";
        return chosen;
    });
}

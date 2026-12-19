import { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";

/* Play mode for touchscreens: a tap on the game canvas turns #stage (the canvas, the touch gamepad and an exit button)
   into a layer over the whole page in translucent black, and asks for fullscreen where the browser allows it on an
   element (not on iPhone). index.html lays the stage out: in portrait the canvas sits at the top at full width with
   the touch gamepad below it; in landscape the canvas fills the height and the gamepad overlays its lower corners.
   The exit button, or leaving fullscreen, ends play mode. The engine is resized whenever the canvas's box changes. */
export function setupPlayMode(canvas: HTMLCanvasElement, engine: AbstractEngine): void {
    const stage = document.getElementById("stage");
    const exitButton = document.getElementById("stageExit");
    if (!stage) {
        return;
    }
    if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(() => engine.resize()).observe(canvas);
    }

    let playing = false;
    let fullscreen = false;
    const fullscreenElement = () => document.fullscreenElement ?? (document as any).webkitFullscreenElement ?? null;

    const enter = () => {
        if (playing) {
            return;
        }
        playing = true;
        stage.classList.add("playing");
        document.body.classList.add("playing");
        if (exitButton) {
            exitButton.hidden = false;
        }
        const request = stage.requestFullscreen?.bind(stage) ?? (stage as any).webkitRequestFullscreen?.bind(stage);
        if (request) {
            Promise.resolve(request({ navigationUI: "hide" })).then(() => { fullscreen = true; }, () => { /* Play mode stays as a page layer. */ });
        }
    };
    const exit = () => {
        if (!playing) {
            return;
        }
        playing = false;
        stage.classList.remove("playing");
        document.body.classList.remove("playing");
        if (exitButton) {
            exitButton.hidden = true;
        }
        if (fullscreenElement()) {
            const leave = document.exitFullscreen?.bind(document) ?? (document as any).webkitExitFullscreen?.bind(document);
            Promise.resolve(leave?.()).catch(() => { /* Already left. */ });
        }
        fullscreen = false;
    };

    canvas.addEventListener("pointerup", (e) => {
        if (e.pointerType === "touch") {
            enter();
        }
    });
    exitButton?.addEventListener("click", exit);
    const onFullscreenChange = () => {
        if (fullscreen && !fullscreenElement()) {
            exit();
        }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
}

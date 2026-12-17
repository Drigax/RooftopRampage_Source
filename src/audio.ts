import { AudioEngineV2, CreateAudioEngineAsync, CreateSoundAsync, IStaticSoundOptions, StaticSound } from "@babylonjs/core/AudioV2";

/* The game owns the AudioContext so it can resume it directly on every user gesture:
   AudioEngineV2.resumeAsync() reuses a pending resume() that the browser refused outside a gesture. */
export function createAudioEngine(): Promise<{ engine: AudioEngineV2, audioContext: AudioContext }> {
    return Promise.resolve().then(() => {
        const audioContext = new AudioContext();
        /* index.html provides its own sound switch, so Babylon's unmute button stays hidden. */
        return CreateAudioEngineAsync({ audioContext: audioContext, disableDefaultUI: true }).then((engine) => ({ engine, audioContext }));
    });
}

/* Loads a sound that restarts when played again while playing. A sound that fails to load resolves to null, so the game runs without it. */
export function loadSound(name: string, url: string, options: Partial<IStaticSoundOptions>, engine: AudioEngineV2): Promise<StaticSound | null> {
    return CreateSoundAsync(name, url, { maxInstances: 1, ...options }, engine).catch((reason) => {
        console.warn(`Sound ${name} failed to load from ${url}.`, reason);
        return null;
    });
}

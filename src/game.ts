import { AudioEngineV2, StaticSound } from "@babylonjs/core/AudioV2"
import { FreeCamera, TargetCamera } from "@babylonjs/core/Cameras"
import { SpriteManager } from "@babylonjs/core/Sprites"
import { Texture } from "@babylonjs/core/Materials/Textures"
import { SceneLoader } from "@babylonjs/core/Loading"
import { DeviceSource, DeviceSourceManager, DeviceType } from "@babylonjs/core/DeviceInput";
import { InputManager } from "@babylonjs/core/Inputs/scene.inputManager"
import { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { createRenderEngine } from "./renderer";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Scene } from "@babylonjs/core/scene";
import "@babylonjs/loaders/glTF"
//import "@babylonjs/inspector" // uncomment to enable inspector.
import { Player, HitEvent, PlayerInput, InputButton, resolveProjectileClashes } from "./player";
import { SimWriter, SimReader, hashBytes } from "./simState";
import { CpuPlayer } from "./cpuPlayer";
import { GameUI } from "./ui";
import { Session } from "./session";
import { Effects } from "./effects";
import { PauseMenu, PauseOption } from "./pauseMenu";
import { PostGameMenu, PostGameOption } from "./postGame";
import { CharacterSelectMenu } from "./characterSelect";
import { LevelSelectMenu } from "./levelSelect";
import { Character } from "./session";
import { Gunman } from "./gunman";
import { BladeDancer } from "./bladeDancer";
import { Bowyer } from "./bowyer";
import { CubeTexture } from "@babylonjs/core/Materials/Textures/cubeTexture";
import { createAudioEngine, loadSound } from "./audio";
import { setupPlayMode } from "./playMode";
import { NetplaySession } from "./net/netplay";
import { BridgeTransport } from "./net/bridgeTransport";
import { OnlineLobby, OnlineMatch, DEFAULT_MATCHMAKING_URL } from "./net/onlineMatch";
import type { TransportAdapter } from "rollback-netcode";

/* Where a session is. The simulation moves it on; the view shows the matching screen. */
export enum SessionPhase {
    None,
    CharacterSelect,
    LevelSelect,
    Battle,
    PostGame,
    Ended,
    /* A one-player battle stopped on the pause menu. */
    Paused
}

/* A player's menu reading of an input frame: stick axes in [-1, 1] and whether the Confirm, Pause and Back buttons are
   down. */
interface MenuInput {
    x: number;
    y: number;
    confirm: boolean;
    pause: boolean;
    back: boolean;
}

function menuInputOf(input: PlayerInput | undefined): MenuInput {
    if (!input){
        return { x: 0, y: 0, confirm: false, pause: false, back: false };
    }
    return { x: input.x / 127, y: input.y / 127, confirm: (input.buttons & InputButton.Confirm) !== 0,
        pause: (input.buttons & InputButton.Pause) !== 0, back: (input.buttons & InputButton.Back) !== 0 };
}

/* Everything needed to replay a session: its start (human players, seed), each tick's input frames (null for a CPU
   player), and the state hash after each tick as recorded. */
export interface SessionRecording {
    /* RECORDING_VERSION when recorded; it changes when the input frame or session start changes meaning. */
    version: number;
    humanCount: number;
    seed: number;
    frames: (PlayerInput | null)[][];
    hashes: number[];
}

export const RECORDING_VERSION = 2;

/* RECORDING in this build's version. Version 1 frames confirmed menus with light attack or jump; they gain the Confirm
   bit, which replays them the same. */
function upgradeRecording(recording: SessionRecording): SessionRecording {
    if (recording.version === 1){
        const confirmers = InputButton.Light | InputButton.Jump;
        return { ...recording, version: 2, frames: recording.frames.map((frame) => frame.map((input) =>
            input && (input.buttons & confirmers) ? { ...input, buttons: input.buttons | InputButton.Confirm } : input)) };
    }
    if (recording.version !== RECORDING_VERSION){
        throw new Error("Recording version " + recording.version + " does not match this build's " + RECORDING_VERSION);
    }
    return recording;
}

/* A random seed for a local session. */
function newSessionSeed(): number {
    return Math.floor(Math.random() * 0x100000000) | 0;
}

export class Game {
    canvas: HTMLCanvasElement;
    engine: AbstractEngine;
    gameScene: Scene;
    gameUI: GameUI;
    players: Player[];
    /* Connected input devices in connection order, except the mouse. */
    devices: any[];
    _touchDeviceConnected = false;
    _maxPlayers: number = 2;
    _currentMaxPlayers: number;
    _inputManager: InputManager;

    /* game state related variables */
    inMenu: boolean;
    /* The session in progress, from a One Player or Two Players choice until the players return to the main menu; null in the menus. */
    session: Session | null = null;
    /* Game end: a player losing their last stock starts GAME_END_DELAY (seconds; 0 is idle), after which the post-game menu opens. */
    static readonly GAME_END_DELAY = 1.5;
    _gameEndTimer = 0;
    /* The game's result, part of the simulation: NO_RESULT while it is being played, DRAW, or the winner's index. */
    static readonly NO_RESULT = -2;
    static readonly DRAW = -1;
    result = Game.NO_RESULT;
    /* Where the session is, part of the simulation, and a count of phase entries so the view can tell a re-entered
       phase from the one it shows. */
    phase = SessionPhase.None;
    phaseSerial = 0;
    /* The phase and serial the screens show; the view catches up to the simulation once a frame. */
    _presentedPhase = SessionPhase.None;
    _presentedSerial = -1;
    /* Which music is playing, so a phase change restarts music only when it changes. */
    _music: "main" | "battle" | null = null;
    /* Each player's state as created for this session; every game starts from it. */
    _freshPlayerStates: Uint8Array[] = [];
    /* While set, each session started records its input frames and the state hash after every tick. */
    recordSessions = false;
    /* The recording of the session in progress, when recordSessions was set as it started. */
    recording: SessionRecording | null = null;
    /* A recording playing back in real time: its frames replace the devices' input until they run out. */
    _playback: { recording: SessionRecording, tick: number, divergedAt: number } | null = null;
    /* A menu option clicked since the last tick, sent in that player's next input frame. */
    _pendingPointer: { player: number, option: number } | null = null;
    /* Real time not yet simulated, in seconds; the simulation runs in fixed Player.TICK steps. */
    _accumulator = 0;
    /* At most this many ticks run per rendered frame, so a stall does not make the game race to catch up. */
    static readonly MAX_TICKS_PER_FRAME = 8;
    /* While set, the render loop runs no simulation ticks; a test or the netcode steps them. */
    simPaused = false;
    /* The netplay session in progress; while set it runs the simulation in place of the fixed-step loop. */
    netplay: NetplaySession | null = null;
    /* How the last netplay session ended: "exit" (a player chose Exit, confirmed on both peers), "left", "dropped",
       "disconnected" or "timeout", with the first simulation tick of the ended state for an exit. */
    lastNetplayEnd: { reason: string, endedSimTick: number | null } | null = null;
    private _pageHideHooked = false;
    /* The connection to the matchmaking server, or null when online play is off. */
    lobby: OnlineLobby | null = null;
    /* Counts online attempts, so a cancelled attempt's late failure does not show; and aborts the one connecting. */
    private _onlineAttempt = 0;
    private _abortOnline: (() => void) | null = null;
    /* Simulation ticks since the session started. */
    simTick = 0;
    /* State of the simulation's random number generator (mulberry32), seeded when the session starts; the first level
       picker and the CPU player draw from it. */
    rngState = 1;
    /* The open session menu, part of the simulation: character select, level select or post-game, otherwise null. */
    menu: CharacterSelectMenu | LevelSelectMenu | PostGameMenu | PauseMenu | null = null;
    /* Each player's menu input on the previous tick, so menus react to presses rather than held inputs. */
    _previousMenuInputs: MenuInput[] = [];
    effects: Effects;
    /* True while "Press ANY BUTTON to start" waits for a key, click, tap or gamepad button. */
    _onTitleScreen = false;
    /* Each player's last menu input on the main menu and credits screens, and the screen it was read on. */
    private _focusPrevious: MenuInput[] = [];
    private _focusSerialSeen = -1;
    /* Devices that register before the assets finish loading; players are created from them once the sprites exist. */
    _assetsLoaded = false;
    _pendingDevices: DeviceSource<any>[] = [];

    /* camera related variables */
    mainCamera: TargetCamera;
    _cameraTarget: Vector3 = new Vector3(0, 2, 0);
    _cameraPosition: Vector3 = new Vector3(0, 42.5, -10);
    _cameraOffset: Vector3 = new Vector3(0, 0, 0);
    static readonly ASPECT_RATIO: number = 1.77777776; /* 16:9 aspect ratio */
    _cameraFov: number = 62.63 * Math.PI/180;

    /* lighting */
    _environmentTexture: CubeTexture;
    _environmentTextureLevel: number = 0.5;
    _lightIntensity: number = 30;
    _backgroundColor: string = "#47a5fdff"

    /* global limits for players */
    playerMaxPosition: Vector3 = new Vector3(Infinity, Infinity, Infinity);
    playerMinPosition: Vector3 = new Vector3(-Infinity, -Infinity, -Infinity);

    /* input related variables */
    deviceSourceManager: DeviceSourceManager;
    devicesConnected: number;

    /* debugging */
    _debuggingEnabled: boolean = true;

    /* Scene Colliders */
    _groundImpostors: AbstractMesh[];
    _wallImpostors: AbstractMesh[];

    /* Spawn related Variables */
    _spawnPositions: Vector3[] = [new Vector3(0, 0, 0), new Vector3(0, 0, 0)];

    /* Hit resolution variables */
    _pendingHits: HitEvent[] = [];

    /* Music */
    _mainMenuMusic: StaticSound | null;
    _battleMusic: StaticSound | null;
    /* Resolves once the audio engine exists; rejects when the browser has no Web Audio. */
    audioReady: Promise<{ engine: AudioEngineV2, audioContext: AudioContext }>;

    _inspectorLoaded: boolean;

    /* layering related variables */
    static DEFAULT_LAYER    = 0x0CFFFFFF;
    static HURTBOX_LAYER    = 0x10000000;
    static HITBOX_LAYER     = 0x20000000;
    static GROUND_LAYER     = 0x01000000;
    static WALL_LAYER       = 0x02000000;

    constructor(canvas, engine: AbstractEngine){
        this.players = [];
        this.devices = [];
        this.canvas = canvas;
        this.audioReady = createAudioEngine();
        this.engine = engine;
        engine.displayLoadingUI();

        let gameScene = new Scene(engine);
        this.deviceSourceManager = new DeviceSourceManager(engine);
        this.gameScene = gameScene;
        this.initializeCamera();
        this.effects = new Effects(gameScene, this.mainCamera, Game.DEFAULT_LAYER);
        this.gameUI = new GameUI(this);
        /* ?mm=<url> picks the matchmaking server and ?mm=off turns online play off. */
        const mm = new URLSearchParams(window.location.search).get("mm");
        if (mm !== "off") {
            this.lobby = new OnlineLobby(mm || DEFAULT_MATCHMAKING_URL, NET_BUILD);
            this.lobby.onChange = () => this.gameUI.setOnlineAvailability(this.lobby.available, this.lobby.online, this.lobby.searching);
            this.lobby.start();
        }

        this.deviceSourceManager.onDeviceConnectedObservable.add((device) => {
            (device as DeviceSource<any>).onInputChangedObservable.add((event) => {
                if (event.type === "keydown" || event.type === "pointerdown") {
                    this.onTitleScreenPress(device);
                    /* The mouse belongs with the keyboard, so a click marks the keyboard as the device in use. */
                    if (!this.session) {
                        const keyboard = this.deviceSourceManager.getDeviceSource(DeviceType.Keyboard);
                        this.players.forEach((player) => player.noteSourceUsed(keyboard));
                    }
                }
            });
            if (this._assetsLoaded) {
                this.addPlayerDevice(device);
            } else {
                this._pendingDevices.push(device);
            }
        });

        console.log("Game created!");

        /* show the loading screen so the user knows we're doing something */

        this.gameScene.onBeforeRenderObservable.add(() => {
            this.pollTitleScreenGamepads();
            this.pollMenuFocus();
            const elapsed = this.engine.getDeltaTime() / 1000;
            this._accumulator = Math.min(this._accumulator + elapsed, Player.TICK * Game.MAX_TICKS_PER_FRAME);
            if (this.netplay) {
                this._accumulator = 0;
                this.netplay.advance(elapsed);
                if (this.netplay?.readyToFinish()) {
                    this.finishNetplaySession("exit");
                }
            }
            while (!this.netplay && !this.simPaused && this._accumulator >= Player.TICK) {
                this._accumulator -= Player.TICK;
                this.stepSimulation();
            }
            this.syncView(elapsed);
        });

        this.gameScene.onBeforeRenderObservable.add(() => {
            let keyboardDevice = this.deviceSourceManager.getDeviceSource(DeviceType.Keyboard);
            if (keyboardDevice){

                /* toggle inspector on Ctrl+Alt+I */
                /* // uncomment to enable inspector.
                if (keyboardDevice.getInput(17) && keyboardDevice.getInput(18) && keyboardDevice.getInput(73)) {
                    if (this.gameScene.debugLayer.isVisible()){
                        this.gameScene.debugLayer.hide();
                    } else {
                        this.gameScene.debugLayer.show();
                        //}
                    }
                }
                */

                /* toggle game shder on Ctrl+Alt+S */
                if (keyboardDevice.getInput(17) && keyboardDevice.getInput(18) && keyboardDevice.getInput(83)) {
                    this.gameUI.toggleCRTShaderEffect();
                }
            }
        });

        /* setup promises to load assets asynchronously */
        let promises: Promise<any>[] = [];
        promises.push(this.loadSounds());
        promises.push(this.initializeBackground());
        promises.push(this.loadCharacterAssets());


        /* setup game to run the game scene every render loop */
        engine.runRenderLoop(function () {
            gameScene.render();
        });

        /* if the user resizes the browser window, configure the engine to handle the resizing as well */
        window.addEventListener("resize", () => {
            //Game.resizeCanvas(this.canvas);
            this.engine.resize();
        });

        this.gameUI.addCRTShaderPostProcess();

        /* once we're done loading in all our dependencies, initialize the game then hide the loading UI */
        Promise.all(promises).then(() => {
            this.inMenu = true;
            this._onTitleScreen = true;
            this._assetsLoaded = true;
            this.gameUI.showStartMenu();
            this._pendingDevices.splice(0).forEach((device) => this.addPlayerDevice(device));
            this.gameUI.updatePlayerDevices(false);

            /* A double click puts the canvas in fullscreen; touchscreens use play mode instead. */
            canvas.addEventListener('dblclick', () => {
                if (!document.body.classList.contains("playing")) {
                    engine.enterFullscreen(false);
                }
            });
            setupPlayMode(canvas, engine);
            /* In fullscreen the browser takes Escape to leave fullscreen. The Keyboard Lock API, where the browser has it
               (Chromium), hands Escape to the game as pause and back; holding Escape still leaves fullscreen. */
            document.addEventListener("fullscreenchange", () => {
                const keyboard = (navigator as any).keyboard;
                if (!keyboard?.lock) {
                    return;
                }
                if (document.fullscreenElement) {
                    keyboard.lock(["Escape"]).catch(() => { /* Not allowed here; Escape leaves fullscreen as usual. */ });
                } else {
                    keyboard.unlock();
                }
            });

            setInterval(() => {
                engine.hideLoadingUI();
            }, 500);
        });
    }

    /* Adds a new input device to the menu players (see menuDeviceGroups); the mouse only drives the menus. */
    private addPlayerDevice(device: DeviceSource<any>): void {
        if (device.deviceType == DeviceType.Mouse) {
            return;
        }
        if (device.deviceType == DeviceType.Touch ){
            if (!this._touchDeviceConnected){
                this.gameUI.createTouchJoystick();
                this._touchDeviceConnected = true;
            } else{
                return;
            }
        } else {
            if (this._touchDeviceConnected){
                let touchDeviceIndex = this.devices.findIndex((device) => {
                    return device.deviceType == DeviceType.Touch;
                });
                if (touchDeviceIndex > -1){
                    this.devices[touchDeviceIndex] = device;
                    if (this.session) {
                        this.players[touchDeviceIndex].deviceSource = this.deviceSourceManager.getDeviceSource(device.deviceType, device.deviceSlot);
                    }
                }
                this.gameUI.removeTouchJoystick();
                if (!this.session) {
                    this.rebuildMenuPlayers();
                }
                this.onDeviceConnected();
                return;
            }
        }
        this.devices.push(device);
        if (!this.session) {
            this.rebuildMenuPlayers();
        }
        this.onDeviceConnected();
    }

    /* The devices of each local player outside a session: player 1 takes the keyboard and the first gamepad (or the
       touchscreen), and each further gamepad is another player, up to the player limit. */
    public menuDeviceGroups(): DeviceSource<any>[][] {
        const pads = this.devices.filter((device) => GAMEPAD_TYPES.indexOf(device.deviceType) >= 0);
        const first = this.devices.filter((device) => device === pads[0] || GAMEPAD_TYPES.indexOf(device.deviceType) < 0);
        const groups = [first, ...pads.slice(1).map((pad) => [pad])].filter((group) => group.length > 0);
        return groups.slice(0, this._maxPlayers);
    }

    /* Two players can play here: two device groups, or player 1's two devices to split between them. */
    public canStartTwoPlayer(): boolean {
        const groups = this.menuDeviceGroups();
        return groups.length > 1 || (groups[0]?.length ?? 0) > 1;
    }

    /* The device groups for a session with HUMAN_COUNT local players. With two players and one group holding two
       devices, the device player 1 used last stays with player 1 and the other becomes player 2. */
    private sessionDeviceGroups(humanCount: number): DeviceSource<any>[][] {
        const groups = this.menuDeviceGroups();
        if (humanCount < 2 || groups.length > 1 || (groups[0]?.length ?? 0) < 2) {
            return groups;
        }
        const last = this.players[0]?.lastUsedSource;
        const chooser = groups[0].find((device) => last && device.deviceType === last.deviceType && device.deviceSlot === last.deviceSlot) ?? groups[0][0];
        return [[chooser], groups[0].filter((device) => device !== chooser)];
    }

    /* A player at INDEX driven by the devices of GROUP. Babylon drops a touch device when its finger lifts, so a device it
       no longer lists keeps the source stored at connection; touch input is read from the touch gamepad, not the source. */
    private makePlayer(index: number, group: DeviceSource<any>[] | undefined, enabled: boolean, palette: number = index,
            character: Character = Character.Gunman): Player {
        const sources = (group ?? []).map((device) => this.deviceSourceManager.getDeviceSource(device.deviceType, device.deviceSlot) ?? device);
        return this.makeFighter(index, sources, enabled, palette, character);
    }

    /* A fighter of CHARACTER's kit at INDEX driven by SOURCES. Characters without a kit play the gunman. */
    private makeFighter(index: number, sources: DeviceSource<any>[], enabled: boolean, palette: number, character: Character): Player {
        const touch = sources[0]?.deviceType == DeviceType.Touch;
        const player = character === Character.BladeDancer
            ? new BladeDancer(this, this.gameScene, index, sources[0] ?? null, enabled, touch, palette)
            : character === Character.Bowyer
            ? new Bowyer(this, this.gameScene, index, sources[0] ?? null, enabled, touch, palette)
            : new Gunman(this, this.gameScene, index, sources[0] ?? null, enabled, touch, palette);
        player.deviceSources = sources;
        return player;
    }

    /* The kit a session slot plays: CPU players are gunmen. */
    private kitOf(index: number): Character {
        const slot = this.session.players[index];
        return slot.isCpu ? Character.Gunman : slot.character;
    }

    private static kitOfPlayer(player: Player): Character {
        return player instanceof BladeDancer ? Character.BladeDancer : player instanceof Bowyer ? Character.Bowyer : Character.Gunman;
    }

    /* Replaces each session player whose kit differs from its slot's character with a fresh fighter of that kit, on the
       same devices, and records its fresh state for startGame. Players are built before character select, so the tick
       that settles character select rebuilds them, and so does every restored snapshot, keeping each player's kit a
       function of the session state the snapshot holds. */
    private matchPlayerKits(): void {
        this.players.forEach((player, i) => {
            const kit = this.kitOf(i);
            if (Game.kitOfPlayer(player) === kit) {
                return;
            }
            const sources = player.deviceSources;
            const visible = player.getViewState().visible;
            player.dispose();
            const fresh = this.makeFighter(i, sources, true, this.session.players[i].palette, kit);
            fresh.setVisible(visible);
            this.players[i] = fresh;
            this.wirePlayer(fresh);
            const w = new SimWriter();
            fresh.writeState(w);
            this._freshPlayerStates[i] = w.bytes();
        });
    }

    /* Connects PLAYER's health, stocks and ammo to the HUD. */
    private wirePlayer(player: Player): void {
        const index = player.getIndex();
        player.onStockLost.add((stocks) => this.gameUI.setPlayerStocks(index, stocks));
        player.onHealthChanged.add(() => this.gameUI.setPlayerHealthPercent(index, player.getHealth() / player.getMaxHealth()));
        player.onAmmoChanged.add((ammo) => this.gameUI.setPlayerAmmo(index, ammo));
        this.gameUI.setPlayerGun(index, player.getMaxAmmo() > 0);
        this.gameUI.setPlayerAmmo(index, player.getAmmo());
    }

    /* Replaces the waiting players outside a session with one per device group. */
    private rebuildMenuPlayers(): void {
        this.players.forEach((player) => player.dispose());
        this.players = this.menuDeviceGroups().map((group, i) => this.makePlayer(i, group, false));
    }

    private onDeviceConnected() : void {
        this.gameUI.updatePlayerDevices(this.inMenu && !this._onTitleScreen);
    }

    /* Leaves the title screen on a key press, mouse click, tap or gamepad button.
       A click before any player exists makes the keyboard player 1, since the mouse cannot fight. */
    private onTitleScreenPress(device: DeviceSource<any>): void {
        if (!this._onTitleScreen) {
            return;
        }
        if (device.deviceType == DeviceType.Mouse && this.players.length == 0) {
            registerKeyboard();
        }
        this._onTitleScreen = false;
        this.gameUI.updatePlayerDevices(this.inMenu);
    }

    /* Steps the main menu and credits focus from every connected player's input, outside the simulation: up and down
       move it, a Confirm press activates it, and a Back or pause press goes back where the screen has a
       back. Presses held when the screen opened are ignored
       until released. */
    private pollMenuFocus(): void {
        if (this.session || this._onTitleScreen || !this._assetsLoaded || !this.gameUI.hasFocusButtons) {
            return;
        }
        if (this._focusSerialSeen !== this.gameUI.focusSerial) {
            this._focusSerialSeen = this.gameUI.focusSerial;
            this._focusPrevious = [];
        }
        for (let index = 0; index < this.players.length; index++) {
            const input = menuInputOf(this.players[index].sampleInput());
            const previous = this._focusPrevious[index] || { x: 0, y: 0, confirm: true, pause: true, back: true };
            this._focusPrevious[index] = input;
            if (input.y >= 0.5 && previous.y < 0.5) {
                this.gameUI.moveFocus(-1);
            } else if (input.y <= -0.5 && previous.y > -0.5) {
                this.gameUI.moveFocus(1);
            }
            if (input.confirm && !previous.confirm) {
                this.gameUI.activateFocus();
                return;
            }
            if (((input.pause && !previous.pause) || (input.back && !previous.back)) && this.gameUI.back()) {
                return;
            }
        }
    }

    /* Gamepads report no input events, so their buttons are polled while the title screen waits. */
    private pollTitleScreenGamepads(): void {
        if (!this._onTitleScreen) {
            return;
        }
        for (const device of this.devices) {
            if (GAMEPAD_TYPES.indexOf(device.deviceType) < 0) {
                continue;
            }
            for (let button = 0; button < GAMEPAD_BUTTONS_POLLED; button++) {
                if (device.getInput(button) > 0.5) {
                    this.onTitleScreenPress(device);
                    return;
                }
            }
        }
    }

    /* Sizes the canvas to the largest 16:9 area that fits the window; called before the engine is created. */
    public static resizeCanvas(canvas) : void {
        let winWidth = window.innerWidth;
        let winHeight = window.innerHeight;

        let aspectRatio = Game.ASPECT_RATIO;
        let heightTimesAspect = Math.round(winHeight * aspectRatio);

        if (winWidth <= heightTimesAspect) {
            canvas.width = winWidth;
            canvas.height = Math.round(winWidth / aspectRatio);
        } else {
            canvas.width = heightTimesAspect;
            canvas.height = winHeight;
        }
    }

    private initializeCamera() : void {
        this.mainCamera = new FreeCamera("mainCamera", this._cameraPosition, this.gameScene);
        this.mainCamera.fov = this._cameraFov;
        this.updateCamera();
    }

    private updateCamera() : void {
        this.mainCamera.position = this._cameraPosition;
        this.mainCamera.setTarget(this._cameraTarget);
    }

    /* Without Web Audio the game runs silently. A looping sound played before the first user gesture starts once audio unlocks. */
    private loadSounds() : Promise<any> {
        return this.audioReady.then(({ engine }) => {
            return Promise.all([
                loadSound("KMelzi-StreetFighter", "./Sounds/KMelzi-StreetFighter.mp3", { loop: true, volume: 0.7 }, engine),
                loadSound("NatsuFuji-HIDDEN", "./Sounds/NatsuFuji-HIDDEN.mp3", { loop: true, volume: 0.7 }, engine),
                Player.loadSounds(engine)
            ]).then(([mainMenuMusic, battleMusic]) => {
                this._mainMenuMusic = mainMenuMusic;
                this._battleMusic = battleMusic;
                if (this.inMenu !== false) {
                    this._music = "main";
                    this._mainMenuMusic?.play();
                }
            });
        }, (reason) => {
            console.warn("Web Audio is unavailable; the game runs without sound.", reason);
        });
    }

    private initializeBackground() : Promise<any> {
        this._groundImpostors = [];
        this._wallImpostors = [];
        return SceneLoader.ImportMeshAsync("","./Meshes/", "rooftop.glb", this.gameScene).then((result) => {
            this.gameScene.getNodes().forEach((mesh) => {
                if (mesh.name == "GroundImpostor") {
                    this._groundImpostors.push(mesh as AbstractMesh);
                    this.playerMinPosition.copyFromFloats(this.playerMinPosition.x, (mesh as AbstractMesh).absolutePosition.y, this.playerMinPosition.z);
                } else if (mesh.name == "WallImpostor_L") {
                    this._wallImpostors.push(mesh as AbstractMesh);
                    this.playerMinPosition.copyFromFloats((mesh as AbstractMesh).absolutePosition.x, this.playerMinPosition.y, this.playerMinPosition.z);
                } else if (mesh.name == "WallImpostor_R") {
                    this._wallImpostors.push(mesh as AbstractMesh);
                    this.playerMaxPosition.copyFromFloats((mesh as AbstractMesh).absolutePosition.x, this.playerMaxPosition.y, this.playerMaxPosition.z);
                } else if (mesh.name == "Camera") {
                    mesh.getWorldMatrix().decompose(null, null, this._cameraPosition);
                    this._cameraPosition.addInPlace(this._cameraOffset);
                } else if (mesh.name == "CameraTarget" ) {
                    mesh.getWorldMatrix().decompose(null, null, this._cameraTarget);
                } else if (mesh.name == "Player1_Spawn") {
                    mesh.getWorldMatrix().decompose(null, null, this._spawnPositions[0]);
                } else if (mesh.name == "Player2_Spawn") {
                    mesh.getWorldMatrix().decompose(null, null, this._spawnPositions[1]);
                } else {
                    if (mesh instanceof AbstractMesh) {
                        mesh.layerMask = Game.DEFAULT_LAYER;
                    }
                }
            });
            this.gameScene.lights.forEach((light) => {
                light.intensity /= 10; /* Currently, blender exported intensity is 10x expected value. Possible bug? */
            });
            this._environmentTexture = new CubeTexture("./Hdr/canary_wharf_1k.env", this.gameScene);
            this._environmentTexture.level = this._environmentTextureLevel;
            this.gameScene.environmentTexture = this._environmentTexture;
            this.gameScene.clearColor = Color4.FromHexString(this._backgroundColor);

            this.updateCamera();

            this._groundImpostors.forEach((mesh) => {
                mesh.layerMask = Game.GROUND_LAYER;
                mesh.isVisible = false;
            });

            this._wallImpostors.forEach((mesh) => {
                mesh.layerMask = Game.WALL_LAYER;
                mesh.isVisible = false;
            });
        });
    }

    private loadCharacterAssets() : Promise<any> {
        /* Capacity for every player, so both players can share a palette. */
        Player.paletteSpriteManagers = ["./Sprites/Fighter1.png", "./Sprites/Fighter2.png"].map((url, palette) =>
            new SpriteManager("GunmanPalette" + palette + "SpriteManager", url, this._maxPlayers, {width: 32, height: 32}, this.gameScene, 0.01, Texture.NEAREST_SAMPLINGMODE));
        return Promise.resolve();
    }

    /* Starts a session at character select, with players on the first HUMAN_COUNT device groups (sessionDeviceGroups)
       and CPU players after them. SEED starts the simulation's random numbers; netplay peers start from the same seed. With LOCAL_SLOT,
       player 1's devices drive that slot alone and the other human slots take their input frames from outside. */
    public beginSession(humanCount: number, seed: number, localSlot?: number): void {
        this._currentMaxPlayers = humanCount;
        this._playback = null;
        this.rngState = seed | 0;
        this.simTick = 0;
        this.phaseSerial = 0;
        this._presentedSerial = -1;
        this._gameEndTimer = 0;
        this.result = Game.NO_RESULT;
        this.session = new Session(this._maxPlayers, this._maxPlayers - humanCount, () => this.random());
        const groups = this.sessionDeviceGroups(localSlot === undefined ? humanCount : 1);
        this.players.forEach((player) => player.dispose());
        this.players = [];
        for (let i = 0; i < this._maxPlayers; ++i){
            const group = localSlot === undefined ? (i < humanCount ? groups[i] : undefined)
                : (i === localSlot ? groups[0] : undefined);
            const palette = this.session.players[i].palette;
            /* A human slot without a local device still gets a Player: its input frames come from a replay or a peer. */
            const player = this.session.players[i].isCpu
                ? new CpuPlayer(this, this.gameScene, i, null, true, palette)
                : this.makePlayer(i, group, true, palette);
            player.setVisible(false);
            this.players.push(player);
        }
        this._freshPlayerStates = this.players.map((player) => {
            const w = new SimWriter();
            player.writeState(w);
            return w.bytes();
        });
        this.players.forEach((player) => this.wirePlayer(player));
        /* Select counts as held at the start, so the press that chose the session does not select a character; this
           keeps the session's start independent of the local devices. */
        this._previousMenuInputs = this.players.map(() => ({ x: 0, y: 0, confirm: true, pause: true, back: true }));
        this.recording = this.recordSessions ? { version: RECORDING_VERSION, humanCount, seed: seed | 0, frames: [], hashes: [] } : null;
        this._pendingHits = [];
        this.inMenu = false;
        this.enterPhase(SessionPhase.CharacterSelect);
    }

    /* Moves the session to PHASE and opens its menu; CPU players choose at once. Part of the simulation. */
    private enterPhase(phase: SessionPhase): void {
        const session = this.session;
        this.phase = phase;
        this.phaseSerial++;
        this.menu = null;
        if (phase === SessionPhase.CharacterSelect){
            this.menu = new CharacterSelectMenu(session.players.map((p) => p.character), session.players.map((p) => p.palette), session.players.map((p) => p.isCpu));
        } else if (phase === SessionPhase.LevelSelect){
            this.menu = new LevelSelectMenu(session.players.length, session.levelPicker, session.level);
        } else if (phase === SessionPhase.PostGame){
            this.menu = new PostGameMenu(session.players.length);
        } else if (phase === SessionPhase.Battle){
            this.startGame();
        }
        const menu = this.menu;
        menu?.choosers.forEach((index) => {
            if (this.isCpu(index)){
                menu.select(index);
            }
        });
    }

    /* Puts every player back to its state at the session's start, on its spawn point. */
    private startGame(): void {
        this.matchPlayerKits();
        this.players.forEach((player, i) => {
            player.readState(new SimReader(this._freshPlayerStates[i]));
            player.reset();
        });
        this._gameEndTimer = 0;
        this.result = Game.NO_RESULT;
        this._pendingHits = [];
    }

    /* This tick's input frame from each local device; CPU players have none. The mouse's clicks go to its player. */
    public sampleInputs(): (PlayerInput | undefined)[] {
        const inputs = this.players.map((player, i) => this.isCpu(i) ? undefined : player.sampleInput());
        const pointer = this._pendingPointer;
        this._pendingPointer = null;
        if (pointer && inputs[pointer.player]){
            inputs[pointer.player].pointer = pointer.option + 1;
        }
        return inputs;
    }

    /* One simulation tick of the session. INPUTS holds each player's input frame (undefined for a CPU player); without
       it the local devices are read. Outside a session the menu players only animate. */
    public stepSimulation(inputs?: (PlayerInput | undefined)[]): void {
        if (!this.session){
            this.players.forEach((player) => player.step());
            return;
        }
        const frame = inputs || (this._playback ? this.nextPlaybackFrame() : this.sampleInputs());
        if (this.phase === SessionPhase.Battle){
            this.battleTick(frame);
        } else if (this.phase === SessionPhase.PostGame){
            this.players.forEach((player, i) => player.step(frame[i]));
            resolveProjectileClashes(this.players);
            this.menuTick(frame);
        } else if (this.menu){
            this.menuTick(frame);
        }
        this._previousMenuInputs = frame.map(menuInputOf);
        this.simTick++;
        if (this._playback && !inputs){
            this.checkPlaybackTick();
        }
        if (this.recording){
            this.recording.frames.push(frame.map((input) => input ? { x: input.x, y: input.y, buttons: input.buttons, pointer: input.pointer || 0 } : null));
            this.recording.hashes.push(this.hash());
        }
    }

    /* Starts a two-player netplay session over TRANSPORT from SEED, which both peers share. The host is player 1. The
       local device drives the local slot; INPUT_SOURCE, when given, replaces it (scripted input for tests). Resolves
       when play starts on this peer. */
    public beginNetplaySession(options: { seed: number, host: boolean, transport: TransportAdapter, localId: string, remoteId: string,
                                          inputSource?: () => PlayerInput | undefined, config?: object, silenceTimeoutMs?: number,
                                          keepSentInputs?: boolean, resendAfterResync?: boolean, beforeStep?: () => void }): Promise<void> {
        this.endNetplaySession();
        const localSlot = options.host ? 0 : 1;
        this.beginSession(2, options.seed, localSlot);
        /* A recording would capture re-simulated ticks; netplay sessions are not recorded. */
        this.recording = null;
        this.netplay = new NetplaySession({
            game: this,
            transport: options.transport,
            localId: options.localId,
            remoteId: options.remoteId,
            host: options.host,
            inputSource: options.inputSource ?? (() => this.sampleInputs()[localSlot]),
            config: options.config,
            silenceTimeoutMs: options.silenceTimeoutMs,
            keepSentInputs: options.keepSentInputs,
            resendAfterResync: options.resendAfterResync,
            beforeStep: options.beforeStep
        });
        this.lastNetplayEnd = null;
        if (!this._pageHideHooked) {
            /* A closing tab tells the opponent it left, so they need not wait for the silence timeout. */
            this._pageHideHooked = true;
            window.addEventListener("pagehide", () => { if (this.netplay) this.endNetplaySession(); });
        }
        /* A remote that goes once both peers' states have ended is the end of an Exit; anything else ends the session
           early. */
        this.netplay.onEnded = (reason) => this.finishNetplaySession(this.isSessionEnded() && (this.netplay.remoteEnded || this.netplay.sessionEndConfirmed()) ? "exit" : reason);
        return this.netplay.start();
    }

    /* The main menu's notice after a netplay session ends early, by end reason. */
    private static readonly NETPLAY_END_NOTICES: Record<string, string> = {
        left: "OPPONENT LEFT", disconnected: "CONNECTION LOST", timeout: "CONNECTION TIMED OUT", dropped: "CONNECTION LOST"
    };

    /* Whether the session in progress has ended (a player chose Exit). */
    public isSessionEnded(): boolean {
        return this.phase === SessionPhase.Ended;
    }

    /* Ends the netplay session for REASON and returns to the main menu. */
    private finishNetplaySession(reason: string): void {
        const netplay = this.netplay;
        if (!netplay) {
            return;
        }
        this.lastNetplayEnd = { reason, endedSimTick: reason === "exit" ? netplay.endedSimTick : null };
        this.gameUI.setMainMenuNotice(Game.NETPLAY_END_NOTICES[reason] ?? "");
        this.netplay = null;
        netplay.dispose();
        if (this.session) {
            this.endBattle();
        }
    }

    /* Leaves the netplay session, if any, with reason "local", and returns to the main menu. */
    public endNetplaySession(): void {
        this.finishNetplaySession("local");
    }

    /* Finds an opponent through the lobby's matchmaking server, connects to them over WebRTC and starts the netplay
       session. Resolves once play starts; rejects, back at the main menu, when the server is offline, the search is
       cancelled, the opponent leaves or the connection fails first. ONSTATUS reports "searching", "matched" and
       "playing". The other options are beginNetplaySession's. */
    public async startOnlineMatch(options: { onStatus?: (status: string) => void, inputSource?: () => PlayerInput | undefined,
                                             silenceTimeoutMs?: number, beforeStep?: () => void } = {}): Promise<OnlineMatch> {
        const lobby = this.lobby;
        if (!lobby) {
            throw new Error("Online play is off");
        }
        const online = await lobby.findMatch(options.onStatus);
        const client = lobby.client;
        const failed = new Promise<never>((_, reject) => {
            this._abortOnline = () => reject(new Error("Cancelled"));
            if (!client) return;
            client.onPeerLeft = () => reject(new Error("The opponent left before the game started"));
            client.onMatchFailed = () => reject(new Error("Could not connect to the opponent"));
        });
        try {
            await Promise.race([
                this.beginNetplaySession({ seed: online.seed, host: online.host, transport: online.transport, localId: online.localId,
                    remoteId: online.remoteId, inputSource: options.inputSource, silenceTimeoutMs: options.silenceTimeoutMs,
                    beforeStep: options.beforeStep }),
                failed
            ]);
        } catch (error) {
            this.finishNetplaySession("failed");
            online.abandon();
            throw error;
        } finally {
            this._abortOnline = null;
            if (client) {
                client.onPeerLeft = null;
                client.onMatchFailed = null;
            }
        }
        online.connected();
        options.onStatus?.("playing");
        return online;
    }

    /* The Online button: shows the online screen and searches; the screen follows the search, and a failure shows its
       reason there. */
    public startOnline(): void {
        if (!this.lobby?.available || this.players.length !== 1) {
            return;
        }
        const attempt = ++this._onlineAttempt;
        this.gameUI.showOnlineScreen();
        this.startOnlineMatch({ onStatus: (status) => this.gameUI.setOnlineStatus(status, this.lobby.online, this.lobby.searching) })
            .then(() => this.gameUI.hideOnlineScreen())
            .catch((error) => {
                if (attempt !== this._onlineAttempt) return;
                this.gameUI.showOnlineScreen();
                this.gameUI.showOnlineFailed(String(error?.message || error));
            });
    }

    /* The online screen's Cancel or Back: ends the search or the connection attempt and returns to the main menu. */
    public cancelOnline(): void {
        this._onlineAttempt++;
        if (this._abortOnline) {
            this._abortOnline();
        } else {
            this.lobby?.cancel();
        }
        this.gameUI.hideOnlineScreen();
        this.gameUI.showMainMenu();
    }

    /* Starts RECORDING from its start and plays it in real time, its input frames in place of the devices; the screens
       show it as it was played. At the end the simulation pauses on the last tick. */
    public playRecording(recording: SessionRecording): void {
        recording = upgradeRecording(recording);
        const recordSessions = this.recordSessions;
        this.recordSessions = false;
        this.beginSession(recording.humanCount, recording.seed);
        this.recordSessions = recordSessions;
        this._playback = { recording, tick: 0, divergedAt: -1 };
        this.simPaused = false;
        console.log("Playing a recording of " + recording.frames.length + " ticks (" + (recording.frames.length / 60).toFixed(1) + " s)");
    }

    /* Stops a playback where it is and returns the input to the devices. */
    public stopPlayback(): void {
        this._playback = null;
    }

    /* The playback's next input frame. */
    private nextPlaybackFrame(): (PlayerInput | undefined)[] {
        const playback = this._playback;
        return playback.recording.frames[playback.tick].map((input) => input || undefined);
    }

    /* Compares the tick just played with the recording's hash, warning once at the first difference. After the last
       frame, reports the result and stops; a session still open pauses on its last tick. */
    private checkPlaybackTick(): void {
        const playback = this._playback;
        if (this.session){
            const expected = playback.recording.hashes?.[playback.tick];
            if (expected !== undefined && playback.divergedAt < 0 && this.hash() !== expected){
                playback.divergedAt = playback.tick;
                console.warn("Playback diverges from the recording at tick " + playback.tick);
            }
        }
        playback.tick++;
        if (playback.tick >= playback.recording.frames.length){
            this._playback = null;
            this.simPaused = !!this.session;
            console.log("Recording ended" + (playback.divergedAt < 0 ? ", matching every recorded hash" : ", diverging from tick " + playback.divergedAt));
        }
    }

    /* Plays RECORDING from its start with the real-time loop paused, returning the state hash after each tick. */
    public replay(recording: SessionRecording): number[] {
        recording = upgradeRecording(recording);
        this.simPaused = true;
        const recordSessions = this.recordSessions;
        this.recordSessions = false;
        this.beginSession(recording.humanCount, recording.seed);
        this.recordSessions = recordSessions;
        return recording.frames.map((frame) => {
            this.stepSimulation(frame.map((input) => input || undefined));
            return this.hash();
        });
    }

    /* A game tick: hits reported last tick resolve before any player moves, so neither player has port priority; then
       every player steps. A player out of stocks starts the game end timer; when it runs out, the one player with
       stocks left wins (otherwise a draw), the session records it, and the post-game menu opens. */
    private battleTick(frame: (PlayerInput | undefined)[]): void {
        const pauser = this.pausingPlayer(frame);
        if (pauser >= 0 && this._gameEndTimer === 0){
            this.phase = SessionPhase.Paused;
            this.phaseSerial++;
            this.menu = new PauseMenu(this.players.length, pauser);
            return;
        }
        this._resolveHitEvents();
        this.players.forEach((player, i) => player.step(frame[i]));
        resolveProjectileClashes(this.players);
        if (this._gameEndTimer > 0){
            this._gameEndTimer -= Player.TICK;
            if (this._gameEndTimer <= 0){
                this._gameEndTimer = 0;
                const standing = this.players.filter((player) => player.getStocks() > 0);
                this.result = standing.length === 1 ? standing[0].getIndex() : Game.DRAW;
                this.session.recordGameResult(this.result === Game.DRAW ? null : this.result);
                this.players.forEach((player) => player.setEnabled(false));
                this.enterPhase(SessionPhase.PostGame);
            }
        } else if (this.players.some((player) => player.getStocks() === 0)){
            this._gameEndTimer = Game.GAME_END_DELAY;
        }
    }

    /* The first human player pressing pause in FRAME, who opens the pause menu; -1 when no one does. Netplay sessions
       have no pause. */
    private pausingPlayer(frame: (PlayerInput | undefined)[]): number {
        if (this.netplay) {
            return -1;
        }
        return this.session.players.findIndex((p, i) => !p.isCpu && menuInputOf(frame[i]).pause && !this._previousMenuInputs[i]?.pause);
    }

    /* A menu tick for each human player. Character select: left and right move, up and down change palette. Level
       select: left and right move. Post-game: up and down move. A Confirm press or a click selects; on the pause menu Back or pause resumes.
       Then the countdown runs, and a decided menu moves the session on. */
    private menuTick(frame: (PlayerInput | undefined)[]): void {
        const menu = this.menu;
        frame.forEach((frameInput, index) => {
            if (!frameInput || this.isCpu(index) || index >= menu.choices.length){
                return;
            }
            const input = menuInputOf(frameInput);
            const previous = this._previousMenuInputs[index] || input;
            const pressed = (axis: "x" | "y") => Math.abs(input[axis]) >= 0.5 && Math.abs(previous[axis]) < 0.5 ? Math.sign(input[axis]) : 0;
            if (menu instanceof PostGameMenu || menu instanceof PauseMenu){
                if (pressed("y")) menu.move(index, -pressed("y"));
            } else {
                if (pressed("x")) menu.move(index, pressed("x"));
                if (menu instanceof CharacterSelectMenu && pressed("y")) menu.cyclePalette(index, pressed("y"));
            }
            if (input.confirm && !previous.confirm){
                menu.select(index);
            }
            if (frameInput.pointer){
                menu.select(index, frameInput.pointer - 1);
            }
            if (menu instanceof PauseMenu && ((input.pause && !previous.pause) || (input.back && !previous.back))){
                menu.select(index, PauseOption.Resume);
            }
        });
        menu.tick(Player.TICK);
        const session = this.session;
        if (menu instanceof CharacterSelectMenu){
            if (menu.allChosen()){
                menu.choices.forEach((choice, index) => {
                    session.players[index].character = choice.selected as Character;
                    session.players[index].palette = menu.palettes[index];
                });
                this.matchPlayerKits();
                this.enterPhase(SessionPhase.LevelSelect);
            }
        } else if (menu instanceof PauseMenu){
            const outcome = menu.outcome();
            if (outcome === PauseOption.Resume){
                this.phase = SessionPhase.Battle;
                this.phaseSerial++;
                this.menu = null;
            } else if (outcome === PauseOption.CharacterSelect){
                this.players.forEach((player) => player.setEnabled(false));
                this.enterPhase(SessionPhase.CharacterSelect);
            } else if (outcome === PauseOption.Exit){
                this.enterPhase(SessionPhase.Ended);
            }
        } else if (menu instanceof LevelSelectMenu){
            const level = menu.outcome();
            if (level !== null){
                session.level = level;
                this.enterPhase(SessionPhase.Battle);
            }
        } else {
            const outcome = menu.outcome();
            if (outcome === PostGameOption.Rematch){
                this.enterPhase(SessionPhase.Battle);
            } else if (outcome === PostGameOption.CharacterSelect){
                this.enterPhase(SessionPhase.CharacterSelect);
            } else if (outcome === PostGameOption.Exit){
                this.enterPhase(SessionPhase.Ended);
            }
        }
    }

    /* Brings the screens, music and sprites in line with the simulation, once a frame; nothing here feeds back into
       it. A rollback can move the session back a phase, and the next sync shows that phase again. Netplay presents an
       ended session only from a confirmed tick, since ending tears the session down. */
    private syncView(elapsed: number): void {
        /* A netplay session shows nothing until play starts; the online screen shows the connection meanwhile. */
        if (!this.session || (this.netplay && !this.netplay.playing && !this.netplay.ended)){
            return;
        }
        if (this._presentedPhase !== this.phase || this._presentedSerial !== this.phaseSerial){
            this._presentedPhase = this.phase;
            this._presentedSerial = this.phaseSerial;
            this.presentPhase();
            if (!this.session){
                return;
            }
        }
        const inGame = this.phase === SessionPhase.Battle || this.phase === SessionPhase.PostGame || this.phase === SessionPhase.Paused;
        this.players.forEach((player, i) => {
            player.setPalette(this.session.players[i].palette);
            player.setVisible(inGame);
            this.gameUI.setPlayerReload(i, player.isReloading(), player.getReloadFraction(), elapsed, player.getReloadMeter());
        });
        const menu = this.menu;
        if (menu instanceof CharacterSelectMenu){
            this.gameUI.characterSelectScreen.update(menu, elapsed, menu.choices.map((_, i) => this.isCpu(i)));
        } else if (menu instanceof LevelSelectMenu){
            this.gameUI.levelSelectScreen.update(menu, elapsed);
        } else if (menu instanceof PostGameMenu){
            this.gameUI.postGameScreen.update(menu, elapsed);
        } else if (menu instanceof PauseMenu){
            this.gameUI.pauseScreen.update(menu, elapsed);
        }
    }

    /* Shows the screen and music for the phase the simulation entered. */
    private presentPhase(): void {
        const menu = this.menu;
        switch (this.phase){
            case SessionPhase.CharacterSelect:
                this.playMusic("main");
                this.gameUI.showCharacterSelect(menu as CharacterSelectMenu, menu.choices.map((_, i) => this.isCpu(i)));
                break;
            case SessionPhase.LevelSelect:
                this.playMusic("main");
                this.gameUI.showLevelSelect(menu as LevelSelectMenu, this.isCpu((menu as LevelSelectMenu).picker));
                break;
            case SessionPhase.Battle:
                this.playMusic("battle");
                this.gameUI.showBattleUi();
                this.players.forEach((player) => {
                    const index = player.getIndex();
                    this.gameUI.setPlayerStocks(index, player.getStocks());
                    this.gameUI.setPlayerScore(index, this.session.players[index].score);
                    this.gameUI.setPlayerHealthPercent(index, player.getHealth() / player.getMaxHealth());
                });
                break;
            case SessionPhase.PostGame:
                this.players.forEach((player) => this.gameUI.setPlayerScore(player.getIndex(), this.session.players[player.getIndex()].score));
                this.gameUI.showPostGame(this.result === Game.DRAW ? "DRAW" : "PLAYER " + (this.result + 1) + " WINS", this.session, menu as PostGameMenu);
                break;
            case SessionPhase.Paused:
                this.gameUI.showPause(this.session, menu as PauseMenu);
                break;
            case SessionPhase.Ended:
                /* Netplay ends the session once the ended state is confirmed (finishNetplaySession). */
                if (!this.netplay) {
                    this.endBattle();
                }
                break;
        }
    }

    /* Plays the main menu or battle music, leaving it alone when it is already playing. */
    private playMusic(music: "main" | "battle"): void {
        if (this._music === music){
            return;
        }
        this._music = music;
        (music === "main" ? this._battleMusic : this._mainMenuMusic)?.stop();
        (music === "main" ? this._mainMenuMusic : this._battleMusic)?.play();
    }

    /* The simulation state of the session in progress: tick, random state, game end timer, result, phase, session,
       previous menu inputs, the open menu, pending hits and players. */
    public serialize(): Uint8Array {
        const w = new SimWriter();
        w.num(this.simTick);
        w.num(this.rngState);
        w.num(this._gameEndTimer);
        w.num(this.result);
        w.num(this.phase);
        w.num(this.phaseSerial);
        if (this.menu instanceof PauseMenu) {
            w.num(this.menu.player);
        }
        const session = this.session;
        w.num(session.level);
        w.num(session.levelPicker);
        w.num(session.gamesPlayed);
        session.players.forEach((p) => { w.num(p.character); w.num(p.palette); w.num(p.score); });
        this.players.forEach((_, i) => {
            const previous = this._previousMenuInputs[i] || { x: 0, y: 0, confirm: false, pause: false, back: false };
            w.num(previous.x); w.num(previous.y); w.bool(previous.confirm); w.bool(previous.pause); w.bool(previous.back);
        });
        const menu = this.menu;
        if (menu){
            menu.choices.forEach((choice) => { w.num(choice.hovered); w.num(choice.selected === null ? -1 : choice.selected); });
            w.num(menu.timeLeft);
            if (menu instanceof CharacterSelectMenu){
                menu.preferred.forEach((palette) => w.num(palette));
                menu.palettes.forEach((palette) => w.num(palette));
            }
        }
        w.num(this._pendingHits.length);
        this._pendingHits.forEach((hit) => {
            w.num(hit.hitPlayer.getIndex());
            w.num(hit.hurtPlayer.getIndex());
            w.num(hit.hitPlayer.attackTable().indexOf(hit.attack));
            w.num(hit.launchVector.x); w.num(hit.launchVector.y); w.num(hit.launchVector.z);
        });
        this.players.forEach((player) => player.writeState(w));
        return w.bytes();
    }

    /* Restores a state from serialize, taken in this session. */
    public deserialize(bytes: Uint8Array): void {
        const r = new SimReader(bytes);
        this.simTick = r.num();
        this.rngState = r.num();
        this._gameEndTimer = r.num();
        this.result = r.num();
        const phase = r.num() as SessionPhase;
        this.phaseSerial = r.num();
        const pauser = phase === SessionPhase.Paused ? r.num() : -1;
        const session = this.session;
        session.level = r.num();
        session.levelPicker = r.num();
        session.gamesPlayed = r.num();
        session.players.forEach((p) => { p.character = r.num(); p.palette = r.num(); p.score = r.num(); });
        this.matchPlayerKits();
        this._previousMenuInputs = this.players.map(() => ({ x: r.num(), y: r.num(), confirm: r.bool(), pause: r.bool(), back: r.bool() }));
        /* The menu is rebuilt for the phase from the restored session, then its choices are restored. */
        this.phase = phase;
        this.menu = phase === SessionPhase.CharacterSelect ? new CharacterSelectMenu(session.players.map((p) => p.character), session.players.map((p) => p.palette), session.players.map((p) => p.isCpu))
            : phase === SessionPhase.LevelSelect ? new LevelSelectMenu(session.players.length, session.levelPicker, session.level)
            : phase === SessionPhase.PostGame ? new PostGameMenu(session.players.length)
            : phase === SessionPhase.Paused ? new PauseMenu(session.players.length, pauser)
            : null;
        const menu = this.menu;
        if (menu){
            menu.choices.forEach((choice) => {
                choice.hovered = r.num();
                const selected = r.num();
                choice.selected = selected < 0 ? null : selected;
            });
            menu.timeLeft = r.num();
            if (menu instanceof CharacterSelectMenu){
                menu.preferred.forEach((_, i) => { menu.preferred[i] = r.num(); });
                menu.palettes.forEach((_, i) => { menu.palettes[i] = r.num(); });
            }
        }
        const hits = r.num();
        this._pendingHits = [];
        for (let i = 0; i < hits; i++) {
            const hitPlayer = this.players[r.num()];
            const hurtPlayer = this.players[r.num()];
            const attack = hitPlayer.attackTable()[r.num()];
            this._pendingHits.push(<HitEvent>{ hitPlayer, hurtPlayer, attack, launchVector: new Vector3(r.num(), r.num(), r.num()) });
        }
        this.players.forEach((player) => {
            player.readState(r);
            this.gameUI.setPlayerStocks(player.getIndex(), player.getStocks());
        });
        if (!r.done()) {
            throw new Error("Snapshot does not match this game's players");
        }
    }

    /* A 32-bit hash of the simulation state. */
    public hash(): number {
        return hashBytes(this.serialize());
    }

    /* The simulation's next random number in [0, 1). */
    public random(): number {
        let t = (this.rngState = (this.rngState + 0x6D2B79F5) | 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    private isCpu(index: number): boolean {
        return !!this.session?.players[index]?.isCpu;
    }

    /* Sends a click on OPTION in the next input frame of the player using the keyboard, who also holds the mouse, or
       of player 1 when no one does. In level select only the picker's clicks count. */
    public selectMenuOptionByPointer(option: number): void {
        if (!this.menu){
            return;
        }
        const keyboardPlayer = this.players.findIndex((p, index) => index < this.menu.choices.length
            && !this.isCpu(index) && p.deviceSources.some((source) => source.deviceType === DeviceType.Keyboard));
        const player = this.netplay ? this.netplay.localSlot : keyboardPlayer >= 0 ? keyboardPlayer : 0;
        if (this.menu instanceof LevelSelectMenu && player !== this.menu.picker){
            return;
        }
        this._pendingPointer = { player, option };
    }

    /* Starts a session against a CPU player 2, leaving a connected second device unused. */
    public startOnePlayer(): void{
        this.beginSession(1, newSessionSeed());
    }

    public startTwoPlayer(): void{
        this.beginSession(2, newSessionSeed());
    }

    /* Ends the session and returns to the main menu, where each device group has a waiting player again. */
    private endBattle(): void {
        this.session = null;
        this.menu = null;
        this._gameEndTimer = 0;
        this.result = Game.NO_RESULT;
        this.phase = SessionPhase.None;
        this._presentedPhase = SessionPhase.None;
        this.rebuildMenuPlayers();
        this.inMenu = true;
        this.gameUI.showMainMenu();
        this.playMusic("main");
    }

    public reportHit(hit: HitEvent){
        this._pendingHits.push(hit);
    }

    private _resolveHitEvents(){
        let currentHit: HitEvent;
        while(this._pendingHits.length > 0){
            currentHit = this._pendingHits.shift();
            currentHit.hurtPlayer.applyHit(currentHit);
        }
    }

    public getSpawnPosition(playerIndex: number){
        return this._spawnPositions[playerIndex % this._spawnPositions.length];
    }
}

/* Gamepad device types, and how many of a gamepad's first inputs (its buttons) count as a press on the title screen. */
const GAMEPAD_TYPES = [DeviceType.Generic, DeviceType.DualShock, DeviceType.Xbox, DeviceType.Switch, DeviceType.DualSense];
const GAMEPAD_BUTTONS_POLLED = 16;

/* Babylon registers the keyboard on its first key event, so a key event with no key code registers it without pressing a game key. */
function registerKeyboard(): void {
    ["keydown", "keyup"].forEach((type) => {
        const event = new KeyboardEvent(type);
        Object.defineProperty(event, "keyCode", { value: 0 });
        canvas.dispatchEvent(event);
    });
}

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;

/* Babylon reads the keyboard from key events on the canvas, which fire only while it has focus,
   so key events anywhere else on the page are forwarded to it and the keyboard works without clicking the game first. */
["keydown", "keyup"].forEach((type) => {
    window.addEventListener(type, (evt: KeyboardEvent) => {
        if (evt.target === canvas) {
            return;
        }
        const forwarded = new KeyboardEvent(type, evt);
        Object.defineProperty(forwarded, "keyCode", { value: evt.keyCode });
        canvas.dispatchEvent(forwarded);
    });
});

/* The sound and CRT switches persist in sessionStorage, so a reload keeps them and a new tab starts from the defaults.
   Storage can be unavailable (privacy modes), in which case the switches simply reset on reload. */
const readPageSetting = (key: string): string | null => {
    try {
        return window.sessionStorage.getItem("rooftopRampage." + key);
    } catch {
        return null;
    }
};
const writePageSetting = (key: string, enabled: boolean): void => {
    try {
        window.sessionStorage.setItem("rooftopRampage." + key, enabled ? "1" : "0");
    } catch {
        /* The setting lasts until the page closes. */
    }
};

/* The renderer is chosen asynchronously, so the game and its page hooks start once the engine exists. */
Game.resizeCanvas(canvas);
createRenderEngine(canvas).then((engine) => {
    const game = new Game(canvas, engine);

    /* Page-facing hooks for controls outside the canvas: index.html reads and sets the CRT effect
       through window.rooftopRampage and listens for "crtshaderchange" events on the canvas. */
    (window as any).rooftopRampage = {
        isCRTShaderEffectEnabled: (): boolean => game.gameUI.crtShaderEffectEnabled,
        setCRTShaderEffectEnabled: (enabled: boolean): void => game.gameUI.setCRTShaderEffectEnabled(enabled),
        isSoundEnabled: (): boolean => isSoundEnabled(),
        setSoundEnabled: (enabled: boolean): void => setSoundEnabled(enabled)
    };
    /* Test and debugging hooks, compiled only into test and development builds (DEBUG_HOOKS); the production build
       leaves them out. */
    if (DEBUG_HOOKS) Object.assign((window as any).rooftopRampage, {
        /* A copy of the session in progress, or null in the menus; read by tools/smoke-test.js. */
        getSession: (): Session | null => game.session ? JSON.parse(JSON.stringify(game.session)) : null,
        /* Each player's stocks, health, death state and stage position, the game's result, and whether the post-game menu is showing. */
        getMatchState: () => ({
            players: game.players.map((player) => ({
                stocks: player.getStocks(),
                health: player.getHealth(),
                dead: player.isDead(),
                x: player.getPosition().x
            })),
            showingResult: game.phase === SessionPhase.PostGame,
            /* The simulation's result: null while the game is played, "draw", or the winner's index. */
            result: game.result === Game.NO_RESULT ? null : game.result === Game.DRAW ? "draw" : game.result
        }),
        /* The touch gamepad's joystick direction and buttons, or null without one; read by tools/touch-check.js. */
        getTouchInput: () => {
            const pad = game.gameUI.touchJoystick;
            if (!pad) {
                return null;
            }
            const move = pad.moveInput;
            return { x: move.x, y: move.y, jump: pad.jumpInput, dash: pad.dashInput, light: pad.lightAttackInput,
                medium: pad.mediumInput, heavy: pad.heavyInput };
        },
        /* The main menu or credits screen showing and its focused button's name, or null. */
        getMenuFocus: () => game.gameUI.getFocus(),
        /* The page position of a GUI control's centre, for tapping it; read by tools/touch-check.js. */
        getGuiControlCenter: (name: string) => game.gameUI.controlCenter(name),
        /* The open session menu, as its screen name plus a copy of its state, or null. */
        getMenu: () => game.menu ? {
            screen: game.menu instanceof CharacterSelectMenu ? "characterSelect" : game.menu instanceof LevelSelectMenu ? "levelSelect" : game.menu instanceof PauseMenu ? "pause" : "postGame",
            ...JSON.parse(JSON.stringify(game.menu))
        } : null,
        /* Netplay over a test bridge, for tools/netplay-check.js: messages leave through window.rrNetSend (a harness
           binding that relays them to the other page) and arrive through deliver. The local player plays scripted
           input from INPUT_SEED: stick and button patterns held 6 to 30 ticks, with Confirm on light or jump presses.
           startBridge options beyond the session's own:
             knockoutFromTick  from this simulation tick, player 2 is knocked out on every battle tick, so the battle
                               ends on the same tick on both peers
             exitOnPostGame    on the post-game menu this player moves down twice and confirms, choosing Exit; the
                               other player's input is idle there */
        net: (() => {
            let bridge: BridgeTransport | null = null;
            let started = false;
            let last: NetplaySession | null = null;
            let onlineStatus: { status: string, error: string | null, role: string | null } = { status: "idle", error: null, role: null };
            /* The simulation tick at which this peer alone takes 1 health from player 1 (see perturb), or -1. */
            let perturbAt = -1;
            type TestOptions = { inputSeed: number, silenceTimeoutMs?: number, knockoutFromTick?: number, exitOnPostGame?: boolean };
            const scripted = (inputSeed: number) => {
                let state = inputSeed | 0, hold = 0, current: PlayerInput = { x: 0, y: 0, buttons: 0 };
                const rnd = () => {
                    let t = (state = (state + 0x6D2B79F5) | 0);
                    t = Math.imul(t ^ (t >>> 15), t | 1);
                    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
                    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
                };
                return (): PlayerInput => {
                    if (hold-- <= 0) {
                        hold = 6 + Math.floor(rnd() * 25);
                        const axis = (p: number) => rnd() < p ? (rnd() < 0.5 ? -127 : 127) : 0;
                        let buttons = 0;
                        [InputButton.Jump, InputButton.Dash, InputButton.Light, InputButton.Medium, InputButton.Heavy].forEach((bit) => {
                            if (rnd() < 0.2) buttons |= bit;
                        });
                        if (buttons & (InputButton.Light | InputButton.Jump)) buttons |= InputButton.Confirm;
                        current = { x: axis(0.6), y: axis(0.25), buttons };
                    }
                    return current;
                };
            };
            /* The scripted input source and knock-out rule that TestOptions describe. */
            const testInputs = (options: TestOptions) => {
                const random = scripted(options.inputSeed);
                let menuStep = 0;
                const exitSteps: PlayerInput[] = [{ x: 0, y: -127, buttons: 0 }, { x: 0, y: 0, buttons: 0 }, { x: 0, y: -127, buttons: 0 },
                    { x: 0, y: 0, buttons: 0 }, { x: 0, y: 0, buttons: InputButton.Confirm }];
                const inputSource = (): PlayerInput => {
                    if (game.phase !== SessionPhase.PostGame) {
                        menuStep = 0;
                        return random();
                    }
                    if (!options.exitOnPostGame) return { x: 0, y: 0, buttons: 0 };
                    return exitSteps[Math.min(exitSteps.length - 1, Math.floor(menuStep++ / 6))];
                };
                const knockoutFrom = options.knockoutFromTick;
                const beforeStep = () => {
                    if (knockoutFrom !== undefined && game.phase === SessionPhase.Battle && game.simTick >= knockoutFrom) game.players[1]?.knockOut();
                    if (game.simTick === perturbAt) {
                        /* Health, which unlike position stays different until a stock is lost: walls and hits do not undo it. */
                        game.players[0]?.loseHealth(1);
                    }
                };
                return { inputSource, beforeStep };
            };
            return {
                startBridge: (options: TestOptions & { host: boolean, localId: string, remoteId: string, seed: number, config?: object,
                                                       keepSentInputs?: boolean, resendAfterResync?: boolean }): void => {
                    started = false;
                    bridge = new BridgeTransport(options.localId, (to, kind, bytes, reliable) => (window as any).rrNetSend(to, kind, bytes, reliable));
                    const { inputSource, beforeStep } = testInputs(options);
                    game.beginNetplaySession({ seed: options.seed, host: options.host, transport: bridge, localId: options.localId,
                        remoteId: options.remoteId, inputSource, config: options.config, silenceTimeoutMs: options.silenceTimeoutMs,
                        keepSentInputs: options.keepSentInputs, resendAfterResync: options.resendAfterResync, beforeStep })
                        .then(() => { started = true; });
                    last = game.netplay;
                },
                /* Finds an opponent through the lobby's matchmaking server (the page's ?mm= URL) and plays them over
                   WebRTC, with the scripted input. onlineStatus() reports progress, and the failure message if it
                   failed. */
                startOnline: (options: TestOptions): void => {
                    started = false;
                    onlineStatus = { status: "starting", error: null, role: null };
                    const { inputSource, beforeStep } = testInputs(options);
                    game.startOnlineMatch({ inputSource, beforeStep, silenceTimeoutMs: options.silenceTimeoutMs,
                        onStatus: (status) => {
                            onlineStatus.status = status;
                            if (status === "matched" || status === "playing") last = game.netplay;
                        } })
                        .then((online) => { started = true; last = game.netplay; onlineStatus.role = online.match.role; })
                        .catch((error) => { onlineStatus.status = "failed"; onlineStatus.error = String(error && error.message || error); });
                    const poll = setInterval(() => { if (game.netplay) { last = game.netplay; clearInterval(poll); } }, 50);
                },
                onlineStatus: () => onlineStatus,
                /* The lobby: whether the server is reachable, its player counts, and the main menu's count text. */
                lobby: () => ({ available: !!game.lobby?.available, online: game.lobby?.online ?? 0, searching: game.lobby?.searching ?? 0,
                    text: game.gameUI.getOnlineCountText(), onlineButtonEnabled: game.gameUI.onlineButtonEnabled, localPlayers: game.players.length,
                twoPlayerEnabled: game.canStartTwoPlayer() }),
                /* The main menu's notice line, such as why the last online game ended. */
                notice: (): string => game.gameUI.getMainMenuNotice(),
                deliver: (from: string, kind: "connect" | "disconnect" | "message", bytes: number[]): void => bridge?.deliver(from, kind, bytes),
                /* The counters of the session in progress or the last one, whether play started, whether the session is
                   still running, the simulation phase and the simulation tick. */
                stats: () => (last = game.netplay ?? last) ? { ...last.stats, started, running: game.netplay === last, sessionState: last.session.state, phase: SessionPhase[game.phase], simTick: game.simTick } : null,
                /* How the last session ended: {reason, endedSimTick}, or null while it runs. */
                lastEnd: () => game.lastNetplayEnd,
                confirmedHashes: () => game.netplay ? game.netplay.confirmedHashes() : null,
                /* Moves player 1 half a unit on this peer only, 5 ticks from now, so the peers' states differ. The move
                   happens in the simulation step, so re-simulating that tick repeats it and a rollback cannot undo it. */
                perturb: (): void => { perturbAt = game.simTick + 5; },
                end: (): void => game.endNetplaySession()
            };
        })(),
        /* Test controls for tools/smoke-test.js: knock a player out, or place one on the stage. */
        debug: {
            knockOut: (index: number): void => game.players[index]?.knockOut(),
            placePlayer: (index: number, x: number): void => game.players[index]?.placeAt(x),
            /* Stops or restarts the real-time simulation loop, so a test can step ticks itself. */
            setSimPaused: (paused: boolean): void => { game.simPaused = paused; },
            /* Steps one tick; INPUTS, when given, holds each player's input frame ({x, y, buttons}) in place of its device. */
            stepSim: (inputs?: PlayerInput[]): void => game.stepSimulation(inputs),
            /* The simulation state as a byte array, its restore, and its hash. */
            saveSim: (): number[] => Array.from(game.serialize()),
            loadSim: (bytes: number[]): void => game.deserialize(new Uint8Array(bytes)),
            hashSim: (): number => game.hash(),
            getSimTick: (): number => game.simTick,
            /* Starts a session as the One Player (1) or Two Players (2) choice does, from SEED. */
            beginSession: (humanCount: number, seed: number): void => game.beginSession(humanCount, seed),
            /* The session's phase name: None, CharacterSelect, LevelSelect, Battle, PostGame or Ended. */
            getPhase: (): string => SessionPhase[game.phase],
            /* Each player's sprite as drawn; tools/smoke-test.js checks that fighters are on screen. */
            getPlayerViews: () => game.players.map((player) => player.getViewState()),
            /* Records every session started from now on; getRecording returns the current one; replay plays one
               back paused and returns the hash after each tick. */
            setRecordSessions: (record: boolean): void => { game.recordSessions = record; },
            getRecording: (): SessionRecording | null => game.recording,
            replay: (recording: SessionRecording): number[] => game.replay(recording),
            /* Plays a recording back in real time on screen; stopPlayback hands input back to the devices. */
            playRecording: (recording: SessionRecording): void => game.playRecording(recording),
            stopPlayback: (): void => game.stopPlayback()
        }
    });
    const dispatchCRTShaderChange = (enabled: boolean) => {
        canvas.dispatchEvent(new CustomEvent("crtshaderchange", { detail: { enabled: enabled } }));
    };
    game.gameUI.onCRTShaderEffectChangedObservable.add(dispatchCRTShaderChange);
    const storedCRT = readPageSetting("crt");
    if (storedCRT !== null) {
        game.gameUI.setCRTShaderEffectEnabled(storedCRT === "1");
    }
    game.gameUI.onCRTShaderEffectChangedObservable.add((enabled) => writePageSetting("crt", enabled));
    /* The constructor sets the initial CRT state before this subscription exists, so announce it once here. */
    dispatchCRTShaderChange(game.gameUI.crtShaderEffectEnabled);

    /* Sound: browsers keep the AudioContext suspended until a click, tap or key press on the page.
       Any such interaction starts audio unless the player muted it, and index.html listens for "soundchange" events on the canvas. */
    let audio: { engine: AudioEngineV2, audioContext: AudioContext } | null = null;
    let soundMuted = readPageSetting("sound") === "0";
    const isSoundEnabled = (): boolean => !!audio && !soundMuted && audio.engine.state === "running";
    const dispatchSoundChange = () => {
        canvas.dispatchEvent(new CustomEvent("soundchange", { detail: { enabled: isSoundEnabled() } }));
    };
    const resumeAudio = () => {
        if (audio && audio.audioContext.state !== "running") {
            audio.audioContext.resume();
        }
    };
    const setSoundEnabled = (enabled: boolean): void => {
        if (!audio) {
            return;
        }
        soundMuted = !enabled;
        writePageSetting("sound", enabled);
        audio.engine.volume = enabled ? 1 : 0;
        if (enabled) {
            resumeAudio();
        }
        dispatchSoundChange();
    };
    game.audioReady.then((ready) => {
        audio = ready;
        audio.engine.volume = soundMuted ? 0 : 1;
        audio.audioContext.addEventListener("statechange", dispatchSoundChange);
        const resumeOnInteraction = () => {
            if (!soundMuted) {
                resumeAudio();
            }
        };
        /* Touch presses only count as a user gesture on release, so pointerup and touchend are listened for as well. */
        ["pointerdown", "pointerup", "touchend", "keydown"].forEach((type) => {
            document.addEventListener(type, resumeOnInteraction, true);
        });
        dispatchSoundChange();
    }, () => { /* loadSounds reports the missing Web Audio. */ });
    dispatchSoundChange();
});

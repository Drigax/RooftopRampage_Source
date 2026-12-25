import { AudioEngineV2, StaticSound } from "@babylonjs/core/AudioV2"
import { IDisposable, Scene } from "@babylonjs/core/scene";
import { Observer } from "@babylonjs/core/Misc/observable";
import { Color3, Vector3 } from "@babylonjs/core/Maths";
import { TransformNode, Mesh, MeshBuilder } from "@babylonjs/core/Meshes";
import { Observable } from "@babylonjs/core/Misc"
import { Sprite, SpriteManager } from "@babylonjs/core/Sprites"
import { DeviceSource, DeviceType, DualShockInput, SwitchInput, XboxInput} from "@babylonjs/core/DeviceInput";
import { DualShockButton } from "@babylonjs/core/Gamepads/dualShockGamepad";
import { Game } from "./game"
import { loadSound } from "./audio"
import { SimReader, SimWriter } from "./simState";
import { ARMOR_COLOR, PLAYER_COLORS } from "./effects"
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";


class AnimationStateBase {
    player: Player;
    spritePlayer: Sprite;
    from: number; /* what "frame" on our spritesheet does this start at? */
    to: number; /* what "frame" on our spritesheet does this end at? */
    speed: number; /* how long in ms is each frame of this animation? */
    reverse: boolean; /* should we play this animation in reverse? */
    loop: boolean; /* should this animation loop? */
    onAnimationEnd: () => void = () => {}; /* do we want to define a callback for this animation finishing? */
    canCancelAfter: number; /* when can the player cancel this animation into a dash animation? */
    update () {};
    start () {};
    stop () {};
    doesMovement: boolean;
    doMovement() {};
    /* Starts this animation on the player's simulated animator; the sprite only displays the frame. */
    public playAnimation () {
        if (this.reverse) {
            this.player.playSimAnimation(this.to, this.from, this.loop, this.speed, this.onAnimationEnd);
        } else {
            this.player.playSimAnimation(this.from, this.to, this.loop, this.speed, this.onAnimationEnd);
        }
    }
}

export class AnimationState extends AnimationStateBase {

}

export class Attack extends AnimationState {
    hitboxes: Mesh[];
    startupFrame: number /* how many "frames" does it take before our hitbox becomes active? */
    activeFrame: number; /* how long is our hitbox active for? */
    recoveryFrame: number; /* how long is the player unable to do any other actions after the move deactivates? */
    hitstun: number; /* how long is the player stuck in a hit animation after being hit by this attack? */
    hitCastOffsets: Vector3[]; /* where should the hit detection ray start? */
    hitCastVectors: Vector3[]; /* where should the hit detection ray go? */
    launchDirection: Vector3; /* where should the player be launched after being hit by this attack? */
    damage: number;
    ignoresInvulnerability = false; /* does this attack hit a player who cannot be hit, such as one mid-dash or in hitstun? */
    minSeparation = 0; /* when nonzero, the player hit ends up at least this far from the attacker once hitstun ends */
    superArmor = false; /* hits during startup and active frames deal damage without hitstun or knockback */
    hitsOncePerUse = false; /* does this attack hit each player at most once per use? */
    projectile = false; /* fires a bullet from hitCastOffsets[0] along hitCastVectors[0] instead of casting hit rays */
    playersHit: Player[] = []; /* players this use has hit, for hitsOncePerUse and armored targets; cleared when the attack starts */
}

/* A bullet in flight, owned by the player that fired it. VELOCITY is in units per second; ATTACK is the firing
   attack's index in the owner's attack table; LIFE is the seconds left before the bullet expires. */
interface Projectile {
    position: Vector3;
    velocity: Vector3;
    attack: number;
    life: number;
}

/* Buttons in an input frame. */
export enum InputButton {
    Jump = 1,
    Dash = 2,
    Light = 4,
    Medium = 8,
    Heavy = 16,
    /* Read by the session, never by the fighter: pauses a one-player battle. */
    Pause = 32,
    /* Read by the menus, never by the fighter: selects. J, Space or Enter on the keyboard, the bottom face button on a
       gamepad, light attack or jump on the touch gamepad. */
    Confirm = 64,
    /* Read by the menus, never by the fighter: goes back. Escape on the keyboard, the right face button on a gamepad. */
    Back = 128
}

/* One player's input for one tick: stick axes as integers in [-127, 127] (right and up positive), button bits, and
   POINTER, a menu option clicked this tick plus one (0 or absent for none). */
export interface PlayerInput {
    x: number;
    y: number;
    buttons: number;
    pointer?: number;
}

export function encodeInput(x: number, y: number, jump: boolean, dash: boolean, light: boolean, medium: boolean, heavy: boolean): PlayerInput {
    const axis = (v: number) => Math.max(-127, Math.min(127, Math.round(v * 127)));
    return {
        x: axis(x),
        y: axis(y),
        buttons: (jump ? InputButton.Jump : 0) | (dash ? InputButton.Dash : 0) | (light ? InputButton.Light : 0)
            | (medium ? InputButton.Medium : 0) | (heavy ? InputButton.Heavy : 0)
    };
}

/* Where a segment from (OX, OY) along (DX, DY) first enters the box [MINX, MAXX] x [MINY, MAXY], as a fraction of the
   segment, or null when it misses. A segment starting inside the box enters at 0. */
export function segmentBoxEntry(ox: number, oy: number, dx: number, dy: number, minX: number, minY: number, maxX: number, maxY: number): number | null {
    let tMin = 0;
    let tMax = 1;
    const axes: [number, number, number, number][] = [[ox, dx, minX, maxX], [oy, dy, minY, maxY]];
    for (const [o, d, lo, hi] of axes) {
        if (d === 0) {
            if (o < lo || o > hi) {
                return null;
            }
        } else {
            let t1 = (lo - o) / d;
            let t2 = (hi - o) / d;
            if (t1 > t2) {
                const swap = t1; t1 = t2; t2 = swap;
            }
            tMin = Math.max(tMin, t1);
            tMax = Math.min(tMax, t2);
            if (tMin > tMax) {
                return null;
            }
        }
    }
    return tMin;
}

export class HitEvent {
    hitPlayer: Player;
    hurtPlayer: Player;
    attack: Attack;
    launchVector: Vector3;
}

export class Player implements IDisposable {
    protected _game: Game;
    protected _scene: Scene;
    protected _playerIndex: number;
    /* Seconds per simulation tick: every step advances the player by exactly one fixed tick. */
    protected _deltaTime: number = Player.TICK;
    public static readonly TICK = 1 / 60;
    /* Bullet speed in units per second, and how long a bullet flies before it expires. */
    public static readonly PROJECTILE_SPEED = 18;
    public static readonly PROJECTILE_LIFE = 1.5;
    /* Bullets in a full gun, and the seconds of reloading that refill it. */
    public static readonly MAX_AMMO = 6;
    public static readonly RELOAD_TIME = 1.5;
    /* Set while a rollback re-simulates past ticks, so sounds and effects play once. */
    public static presentationMuted = false;
    private _initialized = false;

    /* The gunman's sprite sheets, indexed by palette. */
    public static paletteSpriteManagers: SpriteManager[] = [];
    protected _palette: number;

    /* Simulation position; the transform node only places the sprite. */
    private _position: Vector3 = new Vector3();
    private _transform: TransformNode;
    private _spritePlayerOffset: Vector3 = new Vector3(0, 0.5, 0);

    /* input variables */
    private _joystickLDeadZone: Vector3 = new Vector3(0.1, 0.1, 0);
    private _deviceSource: DeviceSource<any>;
    private _useTouchscreen: boolean;
    /* Every device that drives the player; a frame takes input from all of them. */
    private _deviceSources: DeviceSource<any>[] = [];
    private _lastUsedSource: DeviceSource<any> | null = null;
    protected _moveInput: Vector3 = new Vector3();
    protected _jumpInput: boolean;
    protected _dashInput: boolean;
    protected _lightAttackInput: boolean;
    protected _mediumInput: boolean;
    protected _heavyInput: boolean;

    get deviceSource(): DeviceSource<any>{
        return this._deviceSource;
    }
    set deviceSource(deviceSource: DeviceSource<any>){
        this.deviceSources = [deviceSource];
    }

    /* The devices that drive the player, such as player 1's keyboard and first gamepad; either one plays. */
    get deviceSources(): DeviceSource<any>[] {
        return this._deviceSources;
    }
    set deviceSources(sources: DeviceSource<any>[]){
        this._deviceSources = sources.filter((source) => !!source);
        this._deviceSource = this._deviceSources[0] ?? null;
        this._useTouchscreen = this._deviceSource?.deviceType == DeviceType.Touch;
        if (this._deviceSources.indexOf(this._lastUsedSource) < 0) {
            this._lastUsedSource = null;
        }
    }

    /* The device that last gave input, or the first device when none has. */
    get lastUsedSource(): DeviceSource<any> | null {
        return this._lastUsedSource ?? this._deviceSource ?? null;
    }

    /* Marks SOURCE, one of the player's devices, as the one in use. */
    public noteSourceUsed(source: DeviceSource<any>): void {
        if (this._deviceSources.indexOf(source) >= 0) {
            this._lastUsedSource = source;
        }
    }

    /* player state variables */
    private _enabled: boolean;
    private _dead: boolean;
    private _canMove: boolean;
    private _canTransition: boolean;
    private _canJump: boolean;
    private _grounded: boolean;
    private _canBeHit: boolean;
    private _gunShotPlayed: boolean = false; /* the current shoot attack has fired its bullet */
    private _projectiles: Projectile[] = [];
    private _projectileMeshes: Mesh[] = []; /* drawn bullets, reused; presentation only */
    private _pendingShot = -1; /* attackTable index of the grounded shot the draw animation leads into */
    private _canWallRun: boolean;
    private _wallRanAlready: boolean;
    private _facingWall: boolean;
    private _isWallRunning: boolean;
    private _wallRunningJump: boolean;
    private _isWallStuck: boolean;
    private _hitTimer: number;
    private _ammoCount: number = Player.MAX_AMMO;
    private _reloadProgress = 0; /* seconds reloaded so far; kept when the reload is cancelled, cleared when it completes */
    private _reloadMeter: TransformNode | null = null; /* the radial reload meter; presentation only */
    private _reloadMeterSegments: Mesh[] = [];
    protected _currentAnimation: AnimationState;
    protected _flipped: boolean = false; /* true means that the player is facing left (-X), false means the player is facing right (+X) */
    private _health: number;
    /* Health per stock, in integer points; damage is whole points, so health stays an integer. */
    public static readonly MAX_HEALTH = 10000;
    private _maxHealth: number = Player.MAX_HEALTH;
    private _dieTimer: number = 5;
    private _dieTimerCurrent: number;
    /* Stocks left in this game. Losing a stock with one left gets the player up with the getup attack; losing the last one ends the game. */
    public static readonly STOCKS_PER_GAME = 2;
    /* Distance the getup attack guarantees between the players. */
    public static readonly GETUP_MIN_SEPARATION = 4;
    /* A player stopped by a wall at least this fraction of the separation from the attacker stays against that wall;
       nearer, it moves to the attacker's other side. */
    public static readonly SEPARATION_WALL_FRACTION = 0.75;
    private _stocks: number = Player.STOCKS_PER_GAME;
    /* Set by a hit with minSeparation: the attacker to keep away from, and how far, once hitstun ends. */
    private _separateFrom: Player | null = null;
    private _separation = 0;
    private _renderObservers: Observer<Scene>[] = [];
    private _disposed = false;

    /* physics related variables */
    private _gravity: Vector3 = new Vector3(0, -5, 0);
    private _groundRaycastDirection: Vector3 = new Vector3(0, -1, 0);
    private _groundRaycastOffset: Vector3 =  new Vector3(0, 0.2, 0);
    private _groundRaycastLength: number = 0.21;
    private _wallRaycastDirection: Vector3 = new Vector3(1, 0, 0);
    private _wallRaycastActual: Vector3 = new Vector3(0,0,0);
    private _wallRaycastOffset: Vector3 = new Vector3(0.2, 0, 0);
    private _wallRaycastPositionActual: Vector3 = new Vector3();
    private _wallRaycastLength: number = 0.3;
    private _knockbackDirection: Vector3 = new Vector3();
    private _knockbackSlowdownRate: Vector3 = new Vector3(0.2, 0.2, 0);
    private _wallCollider: Mesh;
    private _hurtboxes: Mesh[];
    private _hitboxes: Mesh[];

    /* movement related variables */
    private _velocity: Vector3 = new Vector3(); /* Current world-space velocity */
    private _groundFriction: Vector3 = new Vector3(0.3, 0, 0);
    private _airFriction: Vector3 = new Vector3(0.1, 0.1, 0);
    private _moveSpeed: number = 3.5;
    private _jumpSpeed: number = 6;
    private _jumpSpeedCurrent: number = 0;
    private _jumpSpeedSlowdownRate: number = 12;
    private _hiJumpModifier = 1.5;
    private _dashSpeed: number = 8;
    private _dashTimer: number = 0.18;
    private _dashTimerElapsed: number = 0;
    private _dashCooldownTimer: number = 0.25;
    private _dashCooldownTimerElapsed: number = 0;
    private _dashDirection: number = 1;
    private _wallRunSpeed: number = 5;
    private _wallRunSpeedCurrent: number = 0;
    private _wallRunSpeedSlowdownRate: number = 8;
    private _wallJumpSpeed: Vector3 = new Vector3(6, 4, 0);
    private _wallJumpSpeedCurrent: Vector3 = new Vector3(0, 0, 0);
    private _wallJumpTimer: number = 0.33;
    private _wallJumpTimerElapsed: number = 0;
    private _wallJumpSpeedSlowdownRate: number = 50;

    /* Animation variables */
    private _spritePlayer: Sprite;
    /* Simulated sprite animator, stepping frames by the same rules as Babylon's Sprite.playAnimation. */
    private _animFrame = 0;
    private _animFrom = 0;
    private _animTo = 0;
    private _animDirection = 1;
    private _animLoop = false;
    private _animDelay = 1;
    private _animTime = 0;
    private _animPlaying = false;
    private _animOnEnd: (() => void) | null = null;

    protected _idleAnimation: AnimationState = new AnimationState();
    protected _runAnimation: AnimationState = new AnimationState();
    protected _jumpAnimation: AnimationState = new AnimationState();
    protected _fallAnimation: AnimationState = new AnimationState();
    protected _hitAnimation: AnimationState = new AnimationState();
    protected _landAnimation: AnimationState = new AnimationState();
    protected _dashAnimation: AnimationState = new AnimationState();
    protected _drawGunAnimation: AnimationState = new AnimationState();
    protected _holsterGunAnimation: AnimationState = new AnimationState();
    protected _reloadAnimation: AnimationState = new AnimationState();
    protected _wallRunAnimation: AnimationState = new AnimationState();
    protected _wallRunFlipAnimation: AnimationState = new AnimationState();
    protected _dieAnimation: AnimationState = new AnimationState();

    /* Attack variables */
    protected _light1Attack: Attack = new Attack();
    protected _light2Attack: Attack = new Attack();
    protected _lightRapidJabAttack: Attack = new Attack();
    protected _lightFinisherAttack: Attack = new Attack();
    protected _heavy1Attack: Attack = new Attack();
    protected _heavyLauncherAttack: Attack = new Attack();
    protected _getupAttack: Attack = new Attack();
    protected _jumpKickAttack: Attack = new Attack();
    protected _jumpDiveKickAttack: Attack = new Attack();
    protected _shootGunAttack: Attack = new Attack();
    protected _shootGunPos45Attack: Attack = new Attack();
    protected _jumpShootGunAttack: Attack = new Attack();
    protected _jumpShootGunPos45Attack: Attack = new Attack();
    protected _jumpShootGunNeg45Attack: Attack = new Attack();
    protected _crouchShootGunAttack: Attack = new Attack();
    protected _jumpSpinKickAttack: Attack = new Attack();
    protected _jumpFlipKickAttack: Attack = new Attack();
    private _hitCastOffsetActual : Vector3 = new Vector3();
    private _hitCastVectorActual : Vector3 = new Vector3();

    /* Attack special movement variables */
    private _lightFinisherAttackVelocity: Vector3 = new Vector3(25, 0, 0);
    private _lightFinisherAttackVelocityCurrent: Vector3 = new Vector3();
    private _jumpDiveKickAttackVelocity: Vector3 = new Vector3(6, -6, 0);
    private _jumpDiveKickAttackVelocityCurrent: Vector3 = new Vector3();
    /* Flip kick hit rays, one per active cell, 45° apart: from straight down (0°), around the front, to 225° (behind
       the head). Written as exact components so the sweep needs no trigonometry. */
    private static readonly FLIP_KICK_SWEEP: Vector3[] = [
        new Vector3(0, -0.75, 0), new Vector3(0.53, -0.53, 0), new Vector3(0.75, 0, 0),
        new Vector3(0.53, 0.53, 0), new Vector3(0, 0.75, 0), new Vector3(-0.53, 0.53, 0)];

    /* Sounds */
    //private _runSound: StaticSound | null;
    //private _wallRunSound: StaticSound | null;
    public static _jumpSound: StaticSound | null;
    public static _dashSound: StaticSound | null;
    //public static _attackSound: StaticSound | null;
    public static _hitSound: StaticSound | null;
    public static _gunSound: StaticSound | null;
    public static _switchGunSound: StaticSound | null;
    public static _dieSound: StaticSound | null;

    /* Observables */
    public onHealthChanged: Observable<number>  = new Observable<number>();
    /* Notified with the stocks left each time the player loses one. */
    public onStockLost: Observable<number> = new Observable<number>();
    /* Notified with the bullets left whenever the ammo count changes or a snapshot is restored. */
    public onAmmoChanged: Observable<number> = new Observable<number>();

    /* constructor */
    /* PALETTE picks the sprite sheet; by default players 1 and 2 use different palettes. */
    constructor(game: Game, scene: Scene, playerIndex: number, deviceSource: DeviceSource<any>, enabled: boolean = false, useTouchscreen: boolean = false, palette: number = playerIndex) {
        console.log("Adding player - " + playerIndex);
        this._game = game;
        this._scene = scene;
        this._playerIndex = playerIndex;
        this._palette = palette;
        this._deviceSource = deviceSource;
        this._deviceSources = deviceSource ? [deviceSource] : [];
        this._useTouchscreen = useTouchscreen;
        this.setEnabled(enabled);
        this._init();
        this._initialized = true;
    }

    /* Builds the player synchronously, so a player created during a tick steps on the next one. */
    private _init(): void {
        this._transform = new TransformNode(this.getName(), this._scene);

        this._setupColliders();
        this._setupAnimations();
        this.reset();
    }

    public setEnabled(enabled:boolean) : void {
        this._enabled = enabled;
    }

    public reset(startPosition: Vector3 = Vector3.Zero()) {
        this._changeAnimationState(this._idleAnimation);
        this._position.copyFrom(this._game.getSpawnPosition(this._playerIndex));
        this._setAmmo(Player.MAX_AMMO);
        this._reloadProgress = 0;
        this._setHealth(this._maxHealth);
        this._dead = false;
    }

    public static loadSounds(engine: AudioEngineV2): Promise<any>{
        return Promise.all([
            loadSound("jumpSound", "./Sounds/Jump.wav", { volume: 1.0 }, engine).then((s) => { Player._jumpSound = s; }),
            loadSound("hitSound", "./Sounds/punch_grit_wet_impact_05.wav", { volume: 0.6 }, engine).then((s) => { Player._hitSound = s; }),
            loadSound("gunSound", "./Sounds/gun_revolver_pistol_shot.wav", { volume: 0.75 }, engine).then((s) => { Player._gunSound = s; }),
            loadSound("switchGunSound", "./Sounds/gun_semi_auto_rifle_cock.wav", { volume: 0.7 }, engine).then((s) => { Player._switchGunSound = s; }),
            loadSound("dashSound", "./Sounds/Dash.wav", { volume: 1.0 }, engine).then((s) => { Player._dashSound = s; }),
            loadSound("dieSound", "./Sounds/DeathWail-Male.wav", { volume: 0.7 }, engine).then((s) => { Player._dieSound = s; })
        ]);
    }

    /* Animations */
    private _setupAnimations(): Promise<any>{
        this._setupSpritePlayer();

        /* NOTE: The animation frame data can be defined and loaded from JSON, or some other
                 source if you want to support extensible animations, but for the
                 sake of implementation complexity, I decided to statically define
                 the animation and state logic. WARNING: LOTS OF HARD CODED VALUES */

        /* idle frame data and state logic */
        this._idleAnimation.player = this;
        this._idleAnimation.spritePlayer = this._spritePlayer;
        this._idleAnimation.from = 0;
        this._idleAnimation.to = 17;
        this._idleAnimation.speed = 100;
        this._idleAnimation.canCancelAfter = 0;
        this._idleAnimation.loop = true;
        this._idleAnimation.start = function () {
            this.playAnimation();
            this.player._canMove = true;
            this.player._canTransition = true;
            this.player._canJump = true;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
            this.player._wallRanAlready = false;
        };
        this._idleAnimation.stop = function () {
        }

        /* Draw: brings the gun up before a grounded shot, then fires the shot named by _pendingShot. */
        this._drawGunAnimation.player = this;
        this._drawGunAnimation.spritePlayer = this._spritePlayer;
        this._drawGunAnimation.from = 251;
        this._drawGunAnimation.to = 255;
        this._drawGunAnimation.speed = 33;
        this._drawGunAnimation.canCancelAfter = 0;
        this._drawGunAnimation.loop = false;
        this._drawGunAnimation.start = function () {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canJump = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
            Player._playSound(Player._switchGunSound);
        };
        this._drawGunAnimation.doesMovement = true;
        this._drawGunAnimation.doMovement = () => {
            this._velocity.copyFromFloats(0, 0, 0);
        }
        this._drawGunAnimation.onAnimationEnd = () => {
            this._changeAnimationState(this.attackTable()[this._pendingShot]);
        }
        this._drawGunAnimation.stop = function () {
        }

        /* Holster: puts the gun away after a grounded shot. */
        this._holsterGunAnimation.player = this;
        this._holsterGunAnimation.spritePlayer = this._spritePlayer;
        this._holsterGunAnimation.from = 251;
        this._holsterGunAnimation.to = 255;
        this._holsterGunAnimation.speed = 33;
        this._holsterGunAnimation.canCancelAfter = 0;
        this._holsterGunAnimation.reverse = true;
        this._holsterGunAnimation.loop = false;
        this._holsterGunAnimation.start = function () {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canJump = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
            this.player._wallRanAlready = false;
            Player._playSound(Player._switchGunSound);
        };
        this._holsterGunAnimation.doesMovement = true;
        this._holsterGunAnimation.doMovement = () => {
            this._velocity.copyFromFloats(0, 0, 0);
        }
        this._holsterGunAnimation.onAnimationEnd = () => {
            this._changeAnimationState(this._idleAnimation);
        }
        this._holsterGunAnimation.stop = function () {
        }

        /* Reload: stands in place until RELOAD_TIME seconds of reloading refill the gun. A dash or a hit cancels it and
           keeps the progress. Plays the idle cells until its own art exists. */
        this._reloadAnimation.player = this;
        this._reloadAnimation.spritePlayer = this._spritePlayer;
        this._reloadAnimation.from = 0;
        this._reloadAnimation.to = 17;
        this._reloadAnimation.speed = 100;
        this._reloadAnimation.canCancelAfter = 0;
        this._reloadAnimation.loop = true;
        this._reloadAnimation.start = function () {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canJump = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
            Player._playSound(Player._switchGunSound);
        };
        this._reloadAnimation.update = () => {
            this._reloadProgress += Player.TICK;
            if (this._reloadProgress >= Player.RELOAD_TIME){
                this._reloadProgress = 0;
                this._setAmmo(Player.MAX_AMMO);
                Player._playSound(Player._switchGunSound);
                this._changeAnimationState(this._idleAnimation);
            }
        }
        this._reloadAnimation.doesMovement = true;
        this._reloadAnimation.doMovement = () => {
            this._velocity.copyFromFloats(0, 0, 0);
        }
        this._reloadAnimation.stop = function () {
        }

        /* running animation frame data and state logic */
        this._runAnimation.player = this;
        this._runAnimation.spritePlayer = this._spritePlayer;
        this._runAnimation.from = 18;
        this._runAnimation.to = 27;
        this._runAnimation.speed = 100;
        this._runAnimation.canCancelAfter = 0;
        this._runAnimation.loop = true;
        this._runAnimation.start = function () {
            this.playAnimation();
            this.player._canMove = true;
            this.player._canTransition = true;
            this.player._canJump = true;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
            this.player._wallRanAlready = false;
        };
        this._runAnimation.update = () => {
            if (this._moveInput.x > 0 && this._flipped ||
                this._moveInput.x < 0 && !this._flipped ) {
                    this._flip();
            }
        }
        this._runAnimation.stop = function () {
        }

        /* Jump animation frame data and state logic */
        this._jumpAnimation.player = this;
        this._jumpAnimation.spritePlayer = this._spritePlayer;
        this._jumpAnimation.from = 29;
        this._jumpAnimation.to = 36;
        this._jumpAnimation.speed = 100;
        this._jumpAnimation.canCancelAfter = 0;
        this._jumpAnimation.loop = false;
        this._jumpAnimation.start = function () {
            this.playAnimation();
            this.player._canMove = true;
            this.player._canTransition = true;
            this.player._canJump = false;
            this.player._canBeHit = true;
            this.player._canWallRun = true;
            if (this.player._jumpSpeedCurrent <= 0){
                this.player._jumpSpeedCurrent = this.player._jumpSpeed;

                // if player is crouching, do a high jump
                if (this.player._moveInput.y > 0){
                    this.player._jumpSpeedCurrent *= this.player._hiJumpModifier;
                }
            }
            Player._playSound(Player._jumpSound);
        };
        this._jumpAnimation.update = () => {
            /* Allow the player to stop jumping when jump is released */
            if (!this._jumpInput){
                this._jumpSpeedCurrent = 0;
            }
        }
        this._jumpAnimation.stop = function () {
        }

        /* Fall animation frame data and state logic */
        this._fallAnimation.player = this;
        this._fallAnimation.spritePlayer = this._spritePlayer;
        this._fallAnimation.from = 36;
        this._fallAnimation.to = 48;
        this._fallAnimation.speed = 100;
        this._fallAnimation.canCancelAfter = 0;
        this._fallAnimation.loop = false;
        this._fallAnimation.start = function () {
            this.playAnimation();
            this.player._jumpSpeedCurrent = 0;
            this.player._canMove = true;
            this.player._canTransition = true;
            this.player._canJump = false;
            this.player._canBeHit = true;
            this.player._canWallRun = true;
        };
        this._fallAnimation.stop = function () {
        }


        /* dash animation frame data and state logic */
        this._dashAnimation.player = this;
        this._dashAnimation.spritePlayer = this._spritePlayer;
        this._dashAnimation.from = 71;
        this._dashAnimation.to = 77;
        this._dashAnimation.speed = 100;
        this._dashAnimation.canCancelAfter = 0;
        this._dashAnimation.loop = false;
        this._dashAnimation.start = function () {
            this.playAnimation();
            this.player._jumpSpeedCurrent = 0;
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = false;
            this.player._canWallRun = false;
            this.player._jumpTimerElapsed = 0;
            if (this.player._flipped){
                if (this.player._moveInput.x <= 0){
                    this.player._dashDirection = -1;
                }else{
                    this.player._dashDirection = 1;
                }
            } else {
                if (this.player._moveInput.x >= 0){
                    this.player._dashDirection = 1;
                } else {
                    this.player._dashDirection = -1;
                }
            }
            this.player._dashTimerElapsed = this.player._dashTimer;
            Player._playSound(Player._dashSound);
        }
        this._dashAnimation.update = () => {
            this._dashTimerElapsed -= this._deltaTime;
            if (this._dashTimerElapsed <= 0){
                if (this._grounded){
                    this._changeAnimationState(this._idleAnimation);
                } else {
                    this._changeAnimationState(this._fallAnimation);
                }
            }
        }
        this._dashAnimation.doesMovement = true;
        this._dashAnimation.doMovement = () => {
            this._velocity.copyFromFloats(1, 0, 0);
            this._velocity.scaleInPlace(this._dashDirection * this._dashSpeed);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        }
        this._dashAnimation.stop = () => {
            this._dashCooldownTimerElapsed = this._dashCooldownTimer;
        }

        /* */

        this._light1Attack.player = this;
        this._light1Attack.spritePlayer = this._spritePlayer;
        this._light1Attack.from = 79;
        this._light1Attack.to = 82;
        this._light1Attack.speed = 50;
        this._light1Attack.canCancelAfter = 82;
        this._light1Attack.loop = false;
        this._light1Attack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._light1Attack.update = () => {
        }
        this._light1Attack.onAnimationEnd = () => {
            if (this._lightAttackInput){
                this._changeAnimationState(this._light2Attack);
            }
            else {
                this._changeAnimationState(this._idleAnimation);
            }
        }
        this._light1Attack.doesMovement = false;
        this._light1Attack.stop = function () {
        }
        this._light1Attack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._light1Attack.hitCastVectors = [new Vector3(0.64, 0, 0)];
        this._light1Attack.hitstun = 0.1;
        this._light1Attack.launchDirection = new Vector3(1, 0, 0);
        this._light1Attack.damage = 500;
        this._light1Attack.startupFrame = 78;
        this._light1Attack.activeFrame = 80;
        this._light1Attack.recoveryFrame = 81;

        /* */

        this._light2Attack.player = this;
        this._light2Attack.spritePlayer = this._spritePlayer;
        this._light2Attack.from = 83;
        this._light2Attack.to = 87;
        this._light2Attack.speed = 50;
        this._light2Attack.canCancelAfter = 87;
        this._light2Attack.loop = false;
        this._light2Attack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._light2Attack.update = () => {
        }
        this._light2Attack.onAnimationEnd = () => {
            if (this._lightAttackInput){
                this._changeAnimationState(this._lightRapidJabAttack);
            }
            else {
                this._changeAnimationState(this._idleAnimation);
            }
        }
        this._light2Attack.stop = function () {
        }
        this._light2Attack.doesMovement = false;
        this._light2Attack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._light2Attack.hitCastVectors = [new Vector3(0.64, 0, 0)];
        this._light2Attack.hitstun = 0.1;
        this._light2Attack.launchDirection = new Vector3(1, 0, 0);
        this._light2Attack.damage = 500;
        this._light2Attack.startupFrame = 82;
        this._light2Attack.activeFrame = 84;
        this._light2Attack.recoveryFrame = 86;

        /* */

        this._lightRapidJabAttack.player = this;
        this._lightRapidJabAttack.spritePlayer = this._spritePlayer;
        this._lightRapidJabAttack.from = 88;
        this._lightRapidJabAttack.to = 93;
        this._lightRapidJabAttack.speed = 50;
        this._lightRapidJabAttack.canCancelAfter = 93;
        this._lightRapidJabAttack.loop = false;
        this._lightRapidJabAttack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._lightRapidJabAttack.update = () => {
        }
        this._lightRapidJabAttack.onAnimationEnd = () => {
            if (this._lightAttackInput) {
                this._changeAnimationState(this._lightRapidJabAttack, true);
            } else {
                this._changeAnimationState(this._lightFinisherAttack);
            }
        }
        this._lightRapidJabAttack.stop = function () {
        }
        this._lightRapidJabAttack.doesMovement = false;
        this._lightRapidJabAttack.hitCastOffsets = [new Vector3(0, 0.53, 0), new Vector3(0, 0.53, 0), new Vector3(0, 0.53, 0)];
        this._lightRapidJabAttack.hitCastVectors = [new Vector3(0.7, 0, 0), new Vector3(0.49, 0.49, 0), new Vector3(0.49, -0.49, 0)];
        this._lightRapidJabAttack.hitstun = 0.3;
        this._lightRapidJabAttack.launchDirection = new Vector3(1, 0, 0);
        this._lightRapidJabAttack.damage = 200;
        this._lightRapidJabAttack.startupFrame = 87;
        this._lightRapidJabAttack.activeFrame = 87;
        this._lightRapidJabAttack.recoveryFrame = 92;

        /* */

        this._lightFinisherAttack.player = this;
        this._lightFinisherAttack.spritePlayer = this._spritePlayer;
        this._lightFinisherAttack.from = 93;
        this._lightFinisherAttack.to = 107;
        this._lightFinisherAttack.speed = 50;
        this._lightFinisherAttack.canCancelAfter = 105;
        this._lightFinisherAttack.loop = false;
        this._lightFinisherAttack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
            this.player._faced(this.player._lightFinisherAttackVelocity, this.player._lightFinisherAttackVelocityCurrent);
            this.player._velocity.copyFrom(this.player._lightFinisherAttackVelocityCurrent);
        }
        this._lightFinisherAttack.update = () => {
        }
        this._lightFinisherAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._idleAnimation);
        }
        this._lightFinisherAttack.doesMovement = false;
        this._lightFinisherAttack.doMovement = () => {
            /* move the player forward, slowing down over time */
            //todo
        }
        this._lightFinisherAttack.stop = function () {
        }
        this._lightFinisherAttack.hitCastOffsets = [new Vector3(-0.2, 0.53, 0)];
        this._lightFinisherAttack.hitCastVectors = [new Vector3(0.64, 0, 0)];
        this._lightFinisherAttack.hitstun = 0.3;
        this._lightFinisherAttack.launchDirection = new Vector3(10, 5, 0);
        this._lightFinisherAttack.damage = 1500;
        this._lightFinisherAttack.startupFrame = 93;
        this._lightFinisherAttack.activeFrame = 95;
        this._lightFinisherAttack.recoveryFrame = 103;

        /* */

        this._heavy1Attack.player = this;
        this._heavy1Attack.spritePlayer = this._spritePlayer;
        this._heavy1Attack.from = 115;
        this._heavy1Attack.to = 124;
        this._heavy1Attack.speed = 50;
        this._heavy1Attack.canCancelAfter = 124;
        this._heavy1Attack.loop = false;
        this._heavy1Attack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._heavy1Attack.update = () => {
        }
        this._heavy1Attack.onAnimationEnd = () => {
            this._changeAnimationState(this._idleAnimation);
        }
        this._heavy1Attack.stop = function () {
        }
        this._heavy1Attack.doesMovement = false;
        this._heavy1Attack.hitCastOffsets = [new Vector3(0, 0.4, 0)];
        this._heavy1Attack.hitCastVectors = [new Vector3(0.82, 0, 0)];
        this._heavy1Attack.hitstun = 0.5;
        this._heavy1Attack.launchDirection = new Vector3(15, 5, 0);
        this._heavy1Attack.damage = 2000;
        this._heavy1Attack.startupFrame = 115;
        this._heavy1Attack.activeFrame = 121;
        this._heavy1Attack.recoveryFrame = 123;

        /* */

        this._heavyLauncherAttack.player = this;
        this._heavyLauncherAttack.spritePlayer = this._spritePlayer;
        this._heavyLauncherAttack.from = 109;
        this._heavyLauncherAttack.to = 114;
        this._heavyLauncherAttack.speed = 50;
        this._heavyLauncherAttack.canCancelAfter = 114;
        this._heavyLauncherAttack.loop = false;
        this._heavyLauncherAttack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._heavyLauncherAttack.update = () => {
        }
        this._heavyLauncherAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._idleAnimation);

        }
        this._heavyLauncherAttack.stop = function () {
        }
        this._heavyLauncherAttack.doesMovement = false;
        /* The first ray is the grounded hit; the rest start above a standing hurtbox's top, so only airborne opponents
           meet them: straight up, up and forward, forward, and a little behind, up to 2.05 high and 1.15 ahead. */
        this._heavyLauncherAttack.hitCastOffsets = [new Vector3(0, 0.2, 0), new Vector3(0, 1.05, 0)];
        this._heavyLauncherAttack.hitCastVectors = [new Vector3(0.64, 0.72, 0), new Vector3(0.15, 1, 0), new Vector3(0.75, 0.85, 0),
            new Vector3(1.15, 0.3, 0), new Vector3(-0.35, 0.8, 0)];
        this._heavyLauncherAttack.hitsOncePerUse = true;
        this._heavyLauncherAttack.hitstun = 0.25;
        this._heavyLauncherAttack.launchDirection = new Vector3(1, 10, 0);
        this._heavyLauncherAttack.damage = 1000;
        this._heavyLauncherAttack.startupFrame = 109;
        this._heavyLauncherAttack.activeFrame = 111;
        this._heavyLauncherAttack.recoveryFrame = 113;
        this._heavyLauncherAttack.superArmor = true;

        /* */

        this._jumpKickAttack.player = this;
        this._jumpKickAttack.spritePlayer = this._spritePlayer;
        this._jumpKickAttack.from = 49;
        this._jumpKickAttack.to = 57;
        this._jumpKickAttack.speed = 50;
        this._jumpKickAttack.canCancelAfter = 54;
        this._jumpKickAttack.loop = false;
        this._jumpKickAttack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = true;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._jumpKickAttack.update = () => {
            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
            }
        }
        this._jumpKickAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpKickAttack.stop = function () {
        }
        this._jumpKickAttack.doesMovement = false;
        this._jumpKickAttack.doMovement = this.airAttackDoMovement;
        this._jumpKickAttack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._jumpKickAttack.hitCastVectors = [new Vector3(0.70, 0, 0)];
        this._jumpKickAttack.hitstun = 0.3;
        this._jumpKickAttack.launchDirection = new Vector3(10, 2.5, 0);
        this._jumpKickAttack.damage = 1000;
        this._jumpKickAttack.startupFrame = 49;
        this._jumpKickAttack.activeFrame = 49;
        this._jumpKickAttack.recoveryFrame = 57;

        /* */

        this._jumpDiveKickAttack.player = this;
        this._jumpDiveKickAttack.spritePlayer = this._spritePlayer;
        this._jumpDiveKickAttack.from = 58;
        this._jumpDiveKickAttack.to = 66;
        this._jumpDiveKickAttack.speed = 50;
        this._jumpDiveKickAttack.canCancelAfter = 66;
        this._jumpDiveKickAttack.loop = false;
        this._jumpDiveKickAttack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
            this.player._faced(this.player._jumpDiveKickAttackVelocity, this.player._jumpDiveKickAttackVelocityCurrent);
            Player._playSound(Player._dashSound);
        }
        this._jumpDiveKickAttack.update = () => {
            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
            }
        }
        this._jumpDiveKickAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpDiveKickAttack.stop = function () {
        }
        this._jumpDiveKickAttack.doesMovement = true;
        this._jumpDiveKickAttack.doMovement = () => {
            /* move the player diagonally down/forward */
            this._position.addInPlace(this._jumpDiveKickAttackVelocityCurrent.scale(this._deltaTime));
        }
        this._jumpDiveKickAttack.hitCastOffsets = [new Vector3(0, 0.5, 0)];
        this._jumpDiveKickAttack.hitCastVectors = [new Vector3(0.5, -0.5, 0)];
        this._jumpDiveKickAttack.hitstun = 0.3;
        this._jumpDiveKickAttack.launchDirection = new Vector3(10, -20, 0);
        this._jumpDiveKickAttack.damage = 2000;
        this._jumpDiveKickAttack.startupFrame = 58;
        this._jumpDiveKickAttack.activeFrame = 58;
        this._jumpDiveKickAttack.recoveryFrame = 66;

        /* Spin kick: medium in the air, hitting both sides, with the usual air movement. Plays the heavy kick's cells
           until its own art exists. */
        this._jumpSpinKickAttack.player = this;
        this._jumpSpinKickAttack.spritePlayer = this._spritePlayer;
        this._jumpSpinKickAttack.from = 115;
        this._jumpSpinKickAttack.to = 124;
        this._jumpSpinKickAttack.speed = 50;
        this._jumpSpinKickAttack.canCancelAfter = 124;
        this._jumpSpinKickAttack.loop = false;
        this._jumpSpinKickAttack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = true;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._jumpSpinKickAttack.update = () => {
            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
            }
        }
        this._jumpSpinKickAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpSpinKickAttack.stop = function () {
        }
        this._jumpSpinKickAttack.doesMovement = false;
        this._jumpSpinKickAttack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._jumpSpinKickAttack.hitCastVectors = [new Vector3(0.75, 0, 0), new Vector3(-0.75, 0, 0)];
        this._jumpSpinKickAttack.hitstun = 0.3;
        this._jumpSpinKickAttack.launchDirection = new Vector3(8, 6, 0);
        this._jumpSpinKickAttack.damage = 1200;
        this._jumpSpinKickAttack.startupFrame = 115;
        this._jumpSpinKickAttack.activeFrame = 119;
        this._jumpSpinKickAttack.recoveryFrame = 122;
        this._jumpSpinKickAttack.hitsOncePerUse = true;

        /* Flip kick: up + medium in the air. One hit ray per active cell sweeps FLIP_KICK_SWEEP from beneath the
           player, around the front, to behind the head. Plays the jump kick's cells until its own art exists. */
        this._jumpFlipKickAttack.player = this;
        this._jumpFlipKickAttack.spritePlayer = this._spritePlayer;
        this._jumpFlipKickAttack.from = 49;
        this._jumpFlipKickAttack.to = 57;
        this._jumpFlipKickAttack.speed = 40;
        this._jumpFlipKickAttack.canCancelAfter = 57;
        this._jumpFlipKickAttack.loop = false;
        this._jumpFlipKickAttack.start = function ()
        {
            this.playAnimation();
            this.player._canMove = true;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._jumpFlipKickAttack.update = () => {
            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
                return;
            }
            const step = this._animFrame - this._jumpFlipKickAttack.activeFrame;
            this._jumpFlipKickAttack.hitCastVectors = [Player.FLIP_KICK_SWEEP[Math.max(0, Math.min(step, Player.FLIP_KICK_SWEEP.length - 1))]];
        }
        this._jumpFlipKickAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpFlipKickAttack.stop = function () {
        }
        this._jumpFlipKickAttack.doesMovement = false;
        this._jumpFlipKickAttack.hitCastOffsets = [new Vector3(0, 0.5, 0)];
        this._jumpFlipKickAttack.hitCastVectors = [Player.FLIP_KICK_SWEEP[0]];
        this._jumpFlipKickAttack.hitstun = 0.35;
        this._jumpFlipKickAttack.launchDirection = new Vector3(3, 10, 0);
        this._jumpFlipKickAttack.damage = 1500;
        this._jumpFlipKickAttack.startupFrame = 49;
        this._jumpFlipKickAttack.activeFrame = 50;
        this._jumpFlipKickAttack.recoveryFrame = 56;
        this._jumpFlipKickAttack.hitsOncePerUse = true;

        /* */

        this._shootGunAttack.player = this;
        this._shootGunAttack.spritePlayer = this._spritePlayer;
        this._shootGunAttack.from = 188;
        this._shootGunAttack.to = 199;
        this._shootGunAttack.speed = 50;
        this._shootGunAttack.canCancelAfter = 197;
        this._shootGunAttack.loop = false;
        this._shootGunAttack.start = function ()
        {
            this.playAnimation();
            this.player._gunShotPlayed = false;
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;

        }
        this._shootGunAttack.update = () => {
            if (this._animFrame - this._shootGunAttack.from == 3){
                this._fireShot(this._shootGunAttack);
            }
        }
        this._shootGunAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._holsterGunAnimation);
        }
        this._shootGunAttack.stop = function () {
        }
        this._shootGunAttack.doesMovement = false;
        this._shootGunAttack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._shootGunAttack.hitCastVectors = [new Vector3(100, 0, 0)];
        this._shootGunAttack.projectile = true;
        this._shootGunAttack.hitstun = 0.3;
        this._shootGunAttack.launchDirection = new Vector3(10, 5, 0);
        this._shootGunAttack.damage = 1000;
        this._shootGunAttack.startupFrame = 188;
        this._shootGunAttack.activeFrame = 191;
        this._shootGunAttack.recoveryFrame = 192;

        /* */

        this._shootGunPos45Attack.player = this;
        this._shootGunPos45Attack.spritePlayer = this._spritePlayer;
        /* Starts on the last aiming cell, so the angled shot fires 50 ms in. */
        this._shootGunPos45Attack.from = 202;
        this._shootGunPos45Attack.to = 211;
        this._shootGunPos45Attack.speed = 50;
        this._shootGunPos45Attack.canCancelAfter = 209;
        this._shootGunPos45Attack.loop = false;
        this._shootGunPos45Attack.start = function ()
        {
            this.playAnimation();
            this.player._gunShotPlayed = false;
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;

        }
        this._shootGunPos45Attack.update = () => {
            if (this._animFrame == this._shootGunPos45Attack.activeFrame){
                this._fireShot(this._shootGunPos45Attack);
            }

        }
        this._shootGunPos45Attack.onAnimationEnd = () => {
            this._changeAnimationState(this._holsterGunAnimation);
        }
        this._shootGunPos45Attack.stop = function () {
        }
        this._shootGunPos45Attack.doesMovement = false;
        this._shootGunPos45Attack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._shootGunPos45Attack.hitCastVectors = [new Vector3(94, 34.2, 0)]; /* 20° above horizontal */
        this._shootGunPos45Attack.projectile = true;
        this._shootGunPos45Attack.hitstun = 0.3;
        this._shootGunPos45Attack.launchDirection = new Vector3(10, 5, 0);
        this._shootGunPos45Attack.damage = 1000;
        this._shootGunPos45Attack.startupFrame = 202;
        this._shootGunPos45Attack.activeFrame = 203;
        this._shootGunPos45Attack.recoveryFrame = 204;

        /* */

        this._jumpShootGunAttack.player = this;
        this._jumpShootGunAttack.spritePlayer = this._spritePlayer;
        this._jumpShootGunAttack.from = 212;
        this._jumpShootGunAttack.to = 223;
        this._jumpShootGunAttack.speed = 50;
        this._jumpShootGunAttack.canCancelAfter = 220;
        this._jumpShootGunAttack.loop = false;
        this._jumpShootGunAttack.start = function ()
        {
            this.playAnimation();
            this.player._gunShotPlayed = false;
            this.player._canMove = true;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._jumpShootGunAttack.update = () => {
            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
                return;
            }
            if (this._animFrame - this._jumpShootGunAttack.from == 3){
                this._fireShot(this._jumpShootGunAttack);
            }
        }
        this._jumpShootGunAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpShootGunAttack.stop = function () {
        }
        this._jumpShootGunAttack.doesMovement = false;
        this._jumpShootGunAttack.doMovement = this.airAttackDoMovement;
        this._jumpShootGunAttack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._jumpShootGunAttack.hitCastVectors = [new Vector3(100, 0, 0)];
        this._jumpShootGunAttack.projectile = true;
        this._jumpShootGunAttack.hitstun = 0.3;
        this._jumpShootGunAttack.launchDirection = new Vector3(10, 5, 0);
        this._jumpShootGunAttack.damage = 1000;
        this._jumpShootGunAttack.startupFrame = 212;
        this._jumpShootGunAttack.activeFrame = 215;
        this._jumpShootGunAttack.recoveryFrame = 216;

        /* */

        this._jumpShootGunPos45Attack.player = this;
        this._jumpShootGunPos45Attack.spritePlayer = this._spritePlayer;
        /* Starts on the last aiming cell, so the angled shot fires 50 ms in. */
        this._jumpShootGunPos45Attack.from = 226;
        this._jumpShootGunPos45Attack.to = 235;
        this._jumpShootGunPos45Attack.speed = 50;
        this._jumpShootGunPos45Attack.canCancelAfter = 232;
        this._jumpShootGunPos45Attack.loop = false;
        this._jumpShootGunPos45Attack.start = function ()
        {
            this.playAnimation();
            this.player._gunShotPlayed = false;
            this.player._canMove = true;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._jumpShootGunPos45Attack.update = () => {

            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
                return;
            }
            if (this._animFrame == this._jumpShootGunPos45Attack.activeFrame){
                this._fireShot(this._jumpShootGunPos45Attack);
            }
        }
        this._jumpShootGunPos45Attack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpShootGunPos45Attack.stop = function () {
        }
        this._jumpShootGunPos45Attack.doesMovement = false;
        this._jumpShootGunPos45Attack.doMovement = this.airAttackDoMovement;
        this._jumpShootGunPos45Attack.hitCastOffsets = [new Vector3(0, 0.53, 0)];
        this._jumpShootGunPos45Attack.hitCastVectors = [new Vector3(94, 34.2, 0)]; /* 20° above horizontal */
        this._jumpShootGunPos45Attack.projectile = true;
        this._jumpShootGunPos45Attack.hitstun = 0.3;
        this._jumpShootGunPos45Attack.launchDirection = new Vector3(10, 5, 0);
        this._jumpShootGunPos45Attack.damage = 1000;
        this._jumpShootGunPos45Attack.startupFrame = 226;
        this._jumpShootGunPos45Attack.activeFrame = 227;
        this._jumpShootGunPos45Attack.recoveryFrame = 228;

        /* */

        this._jumpShootGunNeg45Attack.player = this;
        this._jumpShootGunNeg45Attack.spritePlayer = this._spritePlayer;
        /* Starts on the last aiming cell, so the angled shot fires 50 ms in. */
        this._jumpShootGunNeg45Attack.from = 238;
        this._jumpShootGunNeg45Attack.to = 247;
        this._jumpShootGunNeg45Attack.speed = 50;
        this._jumpShootGunNeg45Attack.canCancelAfter = 243;
        this._jumpShootGunNeg45Attack.loop = false;
        this._jumpShootGunNeg45Attack.start = function ()
        {
            this.playAnimation();
            this.player._gunShotPlayed = false;
            this.player._canMove = true;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._jumpShootGunNeg45Attack.update = () => {
            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
                return;
            }
            if (this._animFrame == this._jumpShootGunNeg45Attack.activeFrame){
                this._fireShot(this._jumpShootGunNeg45Attack);
            }
        }
        this._jumpShootGunNeg45Attack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpShootGunNeg45Attack.stop = function () {
        }
        this._jumpShootGunNeg45Attack.doesMovement = false;
        this._jumpShootGunNeg45Attack.doMovement = this.airAttackDoMovement;
        this._jumpShootGunNeg45Attack.hitCastOffsets = [new Vector3(0, 0.6, 0)];
        this._jumpShootGunNeg45Attack.hitCastVectors = [new Vector3(94, -34.2, 0)]; /* 20° below horizontal */
        this._jumpShootGunNeg45Attack.projectile = true;
        this._jumpShootGunNeg45Attack.hitstun = 0.3;
        this._jumpShootGunNeg45Attack.launchDirection = new Vector3(10, 5, 0);
        this._jumpShootGunNeg45Attack.damage = 1000;
        this._jumpShootGunNeg45Attack.startupFrame = 238;
        this._jumpShootGunNeg45Attack.activeFrame = 239;
        this._jumpShootGunNeg45Attack.recoveryFrame = 240;

        /* Crouched shot: down + heavy on the ground. Uses the standing shot's frames until its own art exists. */
        this._crouchShootGunAttack.player = this;
        this._crouchShootGunAttack.spritePlayer = this._spritePlayer;
        this._crouchShootGunAttack.from = 188;
        this._crouchShootGunAttack.to = 199;
        this._crouchShootGunAttack.speed = 50;
        this._crouchShootGunAttack.canCancelAfter = 197;
        this._crouchShootGunAttack.loop = false;
        this._crouchShootGunAttack.start = function ()
        {
            this.playAnimation();
            this.player._gunShotPlayed = false;
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = false;
        }
        this._crouchShootGunAttack.update = () => {
            if (this._animFrame - this._crouchShootGunAttack.from == 3){
                this._fireShot(this._crouchShootGunAttack);
            }
        }
        this._crouchShootGunAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._holsterGunAnimation);
        }
        this._crouchShootGunAttack.stop = function () {
        }
        this._crouchShootGunAttack.doesMovement = false;
        this._crouchShootGunAttack.hitCastOffsets = [new Vector3(0, 0.3, 0)];
        this._crouchShootGunAttack.hitCastVectors = [new Vector3(100, 0, 0)];
        this._crouchShootGunAttack.projectile = true;
        this._crouchShootGunAttack.hitstun = 0.3;
        this._crouchShootGunAttack.launchDirection = new Vector3(10, 5, 0);
        this._crouchShootGunAttack.damage = 1000;
        this._crouchShootGunAttack.startupFrame = 188;
        this._crouchShootGunAttack.activeFrame = 191;
        this._crouchShootGunAttack.recoveryFrame = 192;

        /* */

        this._wallRunAnimation.player = this;
        this._wallRunAnimation.spritePlayer = this._spritePlayer;
        this._wallRunAnimation.from = 18;
        this._wallRunAnimation.to = 27;
        this._wallRunAnimation.speed = 50;
        this._wallRunAnimation.canCancelAfter = 18;
        this._wallRunAnimation.loop = true;
        this._wallRunAnimation.start = function ()
        {
            this.playAnimation();
            this.player._wallRanAlready = true;
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = true;
            this.player._wallRunSpeedCurrent = this.player._wallRunSpeed;
        }
        this._wallRunAnimation.update = () => {
            this._wallRunSpeedCurrent -= this._deltaTime * this._wallRunSpeedSlowdownRate;
            /* Allow the player to stop wall running when wallRun is released */
            if (!this._isPressingForward() || this._wallRunSpeedCurrent <= 0){
                this._changeAnimationState(this._wallRunFlipAnimation);
            }
        }
        this._wallRunAnimation.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._wallRunAnimation.doesMovement = true;
        this._wallRunAnimation.doMovement = () => {
            this._velocity.copyFromFloats(0, this._wallRunSpeedCurrent, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        }
        this._wallRunAnimation.stop = function () {
            this.player._wallRunSpeedCurrent = 0;
        }

        this._wallRunFlipAnimation.player = this;
        this._wallRunFlipAnimation.spritePlayer = this._spritePlayer;
        this._wallRunFlipAnimation.from = 51;
        this._wallRunFlipAnimation.to = 54;
        this._wallRunFlipAnimation.speed = 50;
        this._wallRunFlipAnimation.canCancelAfter = 51;
        this._wallRunFlipAnimation.loop = false;
        this._wallRunFlipAnimation.start = function ()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = true;
            this.player._canWallRun = true;
            this.player._wallJumpSpeedCurrent.copyFrom(this.player._wallJumpSpeed);
            Player._playSound(Player._jumpSound);
        }
        this._wallRunFlipAnimation.update = () => {
            this._wallJumpTimerElapsed -= this._deltaTime;
            this._wallJumpSpeedCurrent.copyFromFloats(this._wallJumpSpeedCurrent.x, this._wallJumpSpeedCurrent.y - this._deltaTime * this._wallJumpSpeedSlowdownRate, this._wallJumpSpeedCurrent.z);
            /* Allow the player to stop wall running when wallRun is released */
            if (this._wallJumpTimerElapsed <= 0){
                this._changeAnimationState(this._wallRunFlipAnimation);
            }
        }
        this._wallRunFlipAnimation.doesMovement = true;
        this._wallRunFlipAnimation.doMovement = () => {
            this._velocity.copyFromFloats(this._flipped ? this._wallJumpSpeedCurrent.x : -this._wallJumpSpeedCurrent.x, this._wallJumpSpeedCurrent.y, this._wallJumpSpeedCurrent.z);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        }
        this._wallRunFlipAnimation.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._wallRunFlipAnimation.stop = function () {
            this._wallJumpSpeedCurrent = 0;
        }

        this._hitAnimation.player = this;
        this._hitAnimation.spritePlayer = this._spritePlayer;
        this._hitAnimation.from = 125;
        this._hitAnimation.to = 125;
        this._hitAnimation.speed = 50;
        this._hitAnimation.loop = false;
        this._hitAnimation.canCancelAfter = 87;
        this._hitAnimation.start = function()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = false;
            this.player._canWallRun = false;
            Player._playSound(Player._hitSound);
        }
        this._hitAnimation.update = () => {
            if (this._hitTimer <= 0){
                this._changeAnimationState(this._idleAnimation);
            }
        };
        this._hitAnimation.doesMovement = true;
        this._hitAnimation.doMovement = () => {
            this._velocity.copyFrom(this._knockbackDirection);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        }

        this._dieAnimation.player = this;
        this._dieAnimation.spritePlayer = this._spritePlayer;
        this._dieAnimation.from = 126;
        this._dieAnimation.to = 126;
        this._dieAnimation.speed = 100;
        this._dieAnimation.loop = false;
        this._dieAnimation.canCancelAfter = 87;
        this._dieAnimation.start = function()
        {
            this.playAnimation();
            this.player._canMove = false;
            this.player._canTransition = false;
            this.player._canBeHit = false;
            this.player._canWallRun = false;
            this.player._dieTimerCurrent = 0;
            Player._playSound(Player._dieSound);
        }
        this._dieAnimation.update = () => {
            this._dieTimerCurrent += this._deltaTime;
        };

        /* Getup attack: played on getting up after losing a stock. It deals no damage, knocks back an opponent even
           while they cannot be hit, and leaves them at least GETUP_MIN_SEPARATION away. The player cannot be hit during it.
           The animation reuses the launcher's frames until the getup has its own. */
        this._getupAttack.player = this;
        this._getupAttack.spritePlayer = this._spritePlayer;
        this._getupAttack.from = 109;
        this._getupAttack.to = 114;
        this._getupAttack.speed = 80;
        this._getupAttack.canCancelAfter = 114;
        this._getupAttack.loop = false;
        this._getupAttack.start = () => {
            this._getupAttack.playAnimation();
            this._canMove = false;
            this._canTransition = false;
            this._canBeHit = false;
            this._canWallRun = false;
            this._faceOpponent();
            if (!Player.presentationMuted) {
                this._game.effects.getupBurst(this._position, this._flipped, PLAYER_COLORS[this._playerIndex] || PLAYER_COLORS[0]);
            }
        };
        this._getupAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._idleAnimation);
        };
        this._getupAttack.doesMovement = false;
        this._getupAttack.hitCastOffsets = [new Vector3(0, 0.2, 0), new Vector3(0, 0.5, 0)];
        this._getupAttack.hitCastVectors = [new Vector3(2.4, 0, 0), new Vector3(1.8, 1.8, 0)];
        this._getupAttack.hitstun = 0.5;
        this._getupAttack.launchDirection = new Vector3(15, 6, 0);
        this._getupAttack.damage = 0;
        this._getupAttack.startupFrame = 109;
        this._getupAttack.activeFrame = 111;
        this._getupAttack.recoveryFrame = 114;
        this._getupAttack.ignoresInvulnerability = true;
        this._getupAttack.minSeparation = Player.GETUP_MIN_SEPARATION;
        this._getupAttack.hitsOncePerUse = true;


        return Promise.resolve();
    }

    private _setupSpritePlayer(): void{
        const spriteManager = Player.paletteSpriteManagers[this._palette] || Player.paletteSpriteManagers[0];
        this._spritePlayer = new Sprite("Player_" + this._playerIndex + "_CharacterSprite", spriteManager);

        this._renderObservers.push(this._scene.onBeforeRenderObservable.add(() => {
            /* The sprite stands at the simulation position plus its offset; the transform follows for anything parented to it. */
            this._transform.position.copyFrom(this._position);
            this._spritePlayer.position.copyFrom(this._position).addInPlace(this._spritePlayerOffset);
            this._spritePlayer.cellIndex = this._animFrame;
            this._spritePlayer.invertU = this._flipped;
            this._syncArmorTint();
            this._syncProjectileMeshes();
            this._syncReloadMeter();
        }));
    }

    /* Tints the sprite gold, pulsing four times a second, while super armor is up; untinted otherwise. */
    private _syncArmorTint(): void {
        const color = this._spritePlayer.color;
        if (this.hasSuperArmor()) {
            const strength = 0.55 + 0.45 * Math.sin(performance.now() / 1000 * Math.PI * 8);
            color.r = 1 + (ARMOR_COLOR.r - 1) * strength;
            color.g = 1 + (ARMOR_COLOR.g - 1) * strength;
            color.b = 1 + (ARMOR_COLOR.b - 1) * strength;
        } else {
            color.r = color.g = color.b = 1;
        }
    }

    /* Draws one mesh per bullet at its simulation position, pointing along its path, and hides the spares. */
    private _syncProjectileMeshes(): void {
        while (this._projectileMeshes.length < this._projectiles.length) {
            const mesh = MeshBuilder.CreateBox("Player_" + this._playerIndex + "_Bullet", { width: 0.24, height: 0.05, depth: 0.05 }, this._scene);
            const material = new StandardMaterial(mesh.name + "Material", this._scene);
            material.disableLighting = true;
            material.emissiveColor = Color3.Lerp(PLAYER_COLORS[this._playerIndex] || PLAYER_COLORS[0], Color3.White(), 0.6);
            mesh.material = material;
            mesh.isPickable = false;
            mesh.layerMask = Game.DEFAULT_LAYER;
            this._projectileMeshes.push(mesh);
        }
        this._projectileMeshes.forEach((mesh, i) => {
            const projectile = this._projectiles[i];
            mesh.isVisible = !!projectile;
            if (projectile) {
                mesh.position.copyFrom(projectile.position);
                mesh.rotation.z = Math.atan2(projectile.velocity.y, projectile.velocity.x);
            }
        });
    }

    /* Draws the radial reload meter above the player's head while a reload is under way or paused: a ring of
       segments that fill clockwise from the top, bright while reloading and grey while paused. */
    private _syncReloadMeter(): void {
        const count = 24;
        if (!this._reloadMeter){
            this._reloadMeter = new TransformNode("Player_" + this._playerIndex + "_ReloadMeter", this._scene);
            const color = Color3.Lerp(PLAYER_COLORS[this._playerIndex] || PLAYER_COLORS[0], Color3.White(), 0.4);
            for (let i = 0; i < count; i++){
                const angle = Math.PI / 2 - (i + 0.5) / count * Math.PI * 2;
                const segment = MeshBuilder.CreatePlane(this._reloadMeter.name + "_" + i, { width: 0.045, height: 0.07 }, this._scene);
                const material = new StandardMaterial(segment.name + "Material", this._scene);
                material.disableLighting = true;
                material.emissiveColor = color;
                material.backFaceCulling = false;
                segment.material = material;
                segment.isPickable = false;
                segment.layerMask = Game.DEFAULT_LAYER;
                segment.parent = this._reloadMeter;
                segment.position.copyFromFloats(Math.cos(angle) * 0.16, Math.sin(angle) * 0.16, 0);
                segment.rotation.z = angle - Math.PI / 2;
                this._reloadMeterSegments.push(segment);
            }
        }
        const reloading = this._currentAnimation === this._reloadAnimation;
        const shown = this._spritePlayer.isVisible && !this._dead && (reloading || this._reloadProgress > 0);
        this._reloadMeter.setEnabled(shown);
        if (!shown){
            return;
        }
        this._reloadMeter.position.copyFrom(this._position).addInPlaceFromFloats(0, 1.15, -0.3);
        const filled = Math.floor(this._reloadProgress / Player.RELOAD_TIME * count);
        this._reloadMeterSegments.forEach((segment, i) => {
            segment.visibility = i < filled ? (reloading ? 1 : 0.45) : 0.15;
        });
    }

    /* Advances the player by one simulation tick. INPUT, when given, replaces reading the player's own device. */
    public step(input?: PlayerInput) {
        if (!this._initialized) {
            return;
        }
        if (this._currentAnimation){
            this._currentAnimation.update();
        }
        if (input) {
            this._applyInput(input);
        } else {
            this._updateInput();
        }
        if (this._enabled){
            this._checkColliders();
            this._stepProjectiles();
            this._updateTimers();
            this._doStateTransition();
            this._doMovement();
        }
        this._advanceAnimation(Player.TICK * 1000);
    }

    /* Starts an animation from FROM to TO (TO below FROM plays backwards), DELAY ms per frame, calling ON_END when a
       non-looping animation passes its last frame. */
    public playSimAnimation(from: number, to: number, loop: boolean, delay: number, onEnd: () => void): void {
        this._animLoop = loop;
        this._animDelay = delay || 1;
        this._animPlaying = true;
        this._animOnEnd = onEnd;
        if (from < to) {
            this._animDirection = 1;
            this._animFrom = from;
            this._animTo = to;
        } else {
            this._animDirection = -1;
            this._animFrom = to;
            this._animTo = from;
        }
        this._animFrame = from;
        this._animTime = 0;
    }

    private _advanceAnimation(elapsedMs: number): void {
        if (!this._animPlaying) {
            return;
        }
        this._animTime += elapsedMs;
        if (this._animTime > this._animDelay) {
            this._animTime = this._animTime % this._animDelay;
            this._animFrame += this._animDirection;
            if ((this._animDirection > 0 && this._animFrame > this._animTo) || (this._animDirection < 0 && this._animFrame < this._animFrom)) {
                if (this._animLoop) {
                    this._animFrame = this._animDirection > 0 ? this._animFrom : this._animTo;
                } else {
                    this._animFrame = this._animDirection > 0 ? this._animTo : this._animFrom;
                    this._animPlaying = false;
                    if (this._animOnEnd) {
                        this._animOnEnd();
                    }
                }
            }
        }
    }

    /* Plays a sound unless a rollback is re-simulating. */
    public static _playSound(sound: StaticSound | null): void {
        if (!Player.presentationMuted) {
            sound?.play();
        }
    }

    /* Turns the player around. Facing is a sign on X offsets, so no rotation enters the simulation. */
    private _flip() {
        this._flipped = !this._flipped;
    }

    /* Writes V turned to the player's facing into OUT. */
    private _faced(v: Vector3, out: Vector3): Vector3 {
        out.copyFromFloats(this._flipped ? -v.x : v.x, v.y, this._flipped ? -v.z : v.z);
        return out;
    }

    /* The input frame the player's device gives this tick, quantized as it would be sent over the network. Reading the
       device leaves the player's state as it was, so a live session and its replay hold the same state; the frame
       reaches the player through step. */
    public sampleInput(): PlayerInput {
        const saved = [this._moveInput.x, this._moveInput.y, this._moveInput.z, this._jumpInput, this._dashInput,
            this._lightAttackInput, this._mediumInput, this._heavyInput] as const;
        let input: PlayerInput;
        if (this._deviceSources.length > 1) {
            /* Each device is read in turn: buttons combine, and each axis takes the device pushing it furthest. */
            const current = this._deviceSource;
            const touch = this._useTouchscreen;
            input = { x: 0, y: 0, buttons: 0 };
            for (const source of this._deviceSources) {
                this._deviceSource = source;
                this._useTouchscreen = source.deviceType == DeviceType.Touch;
                const one = this._readDevice();
                if (one.x || one.y || one.buttons) {
                    this._lastUsedSource = source;
                }
                input.buttons |= one.buttons;
                if (Math.abs(one.x) > Math.abs(input.x)) input.x = one.x;
                if (Math.abs(one.y) > Math.abs(input.y)) input.y = one.y;
            }
            this._deviceSource = current;
            this._useTouchscreen = touch;
        } else {
            input = this._readDevice();
        }
        this._moveInput.copyFromFloats(saved[0], saved[1], saved[2]);
        [, , , this._jumpInput, this._dashInput, this._lightAttackInput, this._mediumInput, this._heavyInput] = saved;
        return input;
    }

    /* The quantized input frame of the current device; overwrites the input fields. */
    private _readDevice(): PlayerInput {
        this._updateInput();
        const input = encodeInput(this._moveInput.x, this._moveInput.y, this._jumpInput, this._dashInput, this._lightAttackInput, this._mediumInput, this._heavyInput);
        input.buttons |= this._menuButtons();
        return input;
    }

    /* The Pause, Confirm and Back bits from the device, read after _updateInput. Gamepads use standard-mapping
       positions on every pad: 0 is the bottom face button, 1 the right one, 9 Start (Options, +). Touch has no pause
       or back. */
    private _menuButtons(): number {
        const device = this._deviceSource;
        if (!device) {
            return 0;
        }
        const bits = (pause: boolean, confirm: boolean, back: boolean) =>
            (pause ? InputButton.Pause : 0) | (confirm ? InputButton.Confirm : 0) | (back ? InputButton.Back : 0);
        switch (device.deviceType) {
            case DeviceType.Keyboard: {
                const escape = !!device.getInput(27);
                return bits(escape || !!device.getInput(80), this._lightAttackInput || this._jumpInput || !!device.getInput(13), escape);
            }
            case DeviceType.Xbox:
            case DeviceType.DualShock:
            case DeviceType.Switch:
            case DeviceType.Generic:
                return bits(device.getInput(9) > 0.5, device.getInput(0) > 0.5, device.getInput(1) > 0.5);
            case DeviceType.Touch:
                return bits(false, this._lightAttackInput || this._jumpInput, false);
            default:
                return 0;
        }
    }

    private _applyInput(input: PlayerInput): void {
        this._moveInput.copyFromFloats(input.x / 127, input.y / 127, 0);
        this._jumpInput = (input.buttons & InputButton.Jump) !== 0;
        this._dashInput = (input.buttons & InputButton.Dash) !== 0;
        this._lightAttackInput = (input.buttons & InputButton.Light) !== 0;
        this._mediumInput = (input.buttons & InputButton.Medium) !== 0;
        this._heavyInput = (input.buttons & InputButton.Heavy) !== 0;
    }

    /* Reads the player's device into the input fields. A player with no device, such as a remote or replayed one, reads
       as idle; its input frames come from outside. */
    protected _updateInput(): void {
        if (!this._deviceSource && !this._useTouchscreen) {
            this._moveInput.setAll(0);
            this._jumpInput = this._dashInput = this._lightAttackInput = this._mediumInput = this._heavyInput = false;
            return;
        }
        let deviceType = this._useTouchscreen ? DeviceType.Touch : this.deviceSource.deviceType;
        switch(deviceType) {
            case DeviceType.Keyboard:
                this._moveInput.copyFromFloats(this._deviceSource.getInput(68) - this._deviceSource.getInput(65), /* D = X+, A = X- */
                                               this._deviceSource.getInput(87) - this._deviceSource.getInput(83), /* W = Y+, S = Y- */
                                               0);
                this._jumpInput = this._deviceSource.getInput(32) != null ? this._deviceSource.getInput(32) != 0 : false;         /* jump = space */
                this._dashInput = this._deviceSource.getInput(16) != null ? this._deviceSource.getInput(16) != 0 : false;         /* dash = shift */
                this._lightAttackInput = this._deviceSource.getInput(74) != null ? this._deviceSource.getInput(74) != 0 : false;  /* light attack = J */
                this._mediumInput = this._deviceSource.getInput(75) != null ? this._deviceSource.getInput(75) != 0 : false;  /* medium = K */
                this._heavyInput = this._deviceSource.getInput(76) != null ? this._deviceSource.getInput(76) != 0 : false;    /* heavy = L */
                break;
            case DeviceType.DualShock:
                this._moveInput.copyFromFloats(this._deviceSource.getInput(DualShockInput.LStickXAxis) + this._deviceSource.getInput(DualShockInput.DPadRight) - this._deviceSource.getInput(DualShockInput.DPadLeft),
                                               -this._deviceSource.getInput(DualShockInput.LStickYAxis) + this._deviceSource.getInput(DualShockInput.DPadUp)    - this._deviceSource.getInput(DualShockInput.DPadDown),
                                               0);
                this._jumpInput = this._deviceSource.getInput(DualShockButton.Cross) != 0;
                this._dashInput = this._deviceSource.getInput(DualShockButton.R1) != 0;
                this._lightAttackInput = this._deviceSource.getInput(DualShockButton.Square) != 0;
                this._mediumInput = this._deviceSource.getInput(DualShockButton.Triangle) != 0;
                this._heavyInput = this._deviceSource.getInput(DualShockButton.Circle) != 0;
                break;
            case DeviceType.Switch:
                this._moveInput.copyFromFloats(this._deviceSource.getInput(SwitchInput.LStickXAxis) + this._deviceSource.getInput(SwitchInput.DPadRight) - this._deviceSource.getInput(SwitchInput.DPadLeft),
                                               -this._deviceSource.getInput(SwitchInput.LStickYAxis) + this._deviceSource.getInput(SwitchInput.DPadUp)    - this._deviceSource.getInput(SwitchInput.DPadDown),
                                               0);
                this._jumpInput = this._deviceSource.getInput(SwitchInput.B) != 0;
                this._dashInput = this._deviceSource.getInput(SwitchInput.R) != 0;
                this._lightAttackInput = this._deviceSource.getInput(SwitchInput.Y) != 0;
                this._mediumInput = this._deviceSource.getInput(SwitchInput.X) != 0;
                this._heavyInput = this._deviceSource.getInput(SwitchInput.A) != 0;
                break;
            case DeviceType.Touch:
                let touchJoystick = this._game.gameUI.touchJoystick;
                this._moveInput.copyFrom(touchJoystick.moveInput);
                this._jumpInput = touchJoystick.jumpInput;
                this._dashInput = touchJoystick.dashInput;
                this._lightAttackInput = touchJoystick.lightAttackInput;
                this._mediumInput = touchJoystick.mediumInput;
                this._heavyInput = touchJoystick.heavyInput;
                break;
            case DeviceType.Xbox:
            case DeviceType.Generic:
                this._moveInput.copyFromFloats(this._deviceSource.getInput(XboxInput.LStickXAxis) + this._deviceSource.getInput(XboxInput.DPadRight) - this._deviceSource.getInput(XboxInput.DPadLeft),
                                               -this._deviceSource.getInput(XboxInput.LStickYAxis) + this._deviceSource.getInput(XboxInput.DPadUp)    - this._deviceSource.getInput(XboxInput.DPadDown),
                                               0);
                this._jumpInput = this._deviceSource.getInput(XboxInput.A) != 0;
                this._dashInput = this._deviceSource.getInput(XboxInput.RB) != 0;
                this._lightAttackInput = this._deviceSource.getInput(XboxInput.X) != 0;
                this._mediumInput = this._deviceSource.getInput(XboxInput.Y) != 0;
                this._heavyInput = this._deviceSource.getInput(XboxInput.B) != 0;
                break;
        }

        /* Apply input deadzones */
        if (Math.abs(this._moveInput.x) < this._joystickLDeadZone.x){
            this._moveInput.x = 0;
        }
        if (Math.abs(this._moveInput.y) < this._joystickLDeadZone.y){
            this._moveInput.y = 0;
        }
    }

    private _isPressingForward(): boolean {
        return (this._flipped && this._moveInput.x < 0 || !this._flipped && this._moveInput.x > 0)
    }

    /* Floor, wall and hit checks on simulation data. The floor is the stage's minimum height; the walls are its X
       bounds; hurtboxes are 0.5 wide and 1 tall, standing on each player's position. */
    private _checkColliders(): void {
        /* ground: within 0.01 above the floor counts as standing on it */
        const floorY = this._game.playerMinPosition.y;
        this._grounded = this._position.y - floorY <= 0.01;
        if (this._grounded){
            this._position.y = floorY;
        }

        /* wall: within 0.3 ahead of a point 0.2 in front of the player */
        const front = this._flipped ? this._position.x - this._wallRaycastOffset.x : this._position.x + this._wallRaycastOffset.x;
        const wallDistance = this._flipped ? front - this._game.playerMinPosition.x : this._game.playerMaxPosition.x - front;
        this._facingWall = wallDistance >= 0 && wallDistance <= this._wallRaycastLength;

        /* hits */
        if (this._currentAnimation instanceof Attack && !(this._currentAnimation as Attack).projectile){
            const currentAttack = (this._currentAnimation as Attack);
            const frame = this._animFrame;
            if (frame >= currentAttack.activeFrame && frame < currentAttack.recoveryFrame){
                for(let i = 0; i < currentAttack.hitCastVectors.length; ++i){
                    this._faced(currentAttack.hitCastOffsets[Math.min(i, currentAttack.hitCastOffsets.length-1)], this._hitCastOffsetActual);
                    this._hitCastOffsetActual.addInPlace(this._position);
                    this._faced(currentAttack.hitCastVectors[i], this._hitCastVectorActual);
                    const hurtPlayer = this._firstHurtboxHit(this._hitCastOffsetActual, this._hitCastVectorActual);
                    if (hurtPlayer){
                        /* An armored target takes no hitstun, so without this check it would be hit on every active tick. */
                        if (currentAttack.hitsOncePerUse || hurtPlayer.hasSuperArmor()) {
                            if (currentAttack.playersHit.indexOf(hurtPlayer) >= 0) {
                                continue;
                            }
                            currentAttack.playersHit.push(hurtPlayer);
                        }
                        const launchVectorActual = this._faced(currentAttack.launchDirection, new Vector3());
                        this._game.reportHit(<HitEvent>{hitPlayer: this, hurtPlayer: hurtPlayer, attack: currentAttack, launchVector: launchVectorActual});
                    }
                }
            }
        }
    }

    private _setAmmo(ammo: number): void {
        this._ammoCount = ammo;
        this.onAmmoChanged.notifyObservers(ammo);
    }

    /* Plays the gunshot and fires ATTACK's bullet, once per use of the attack. */
    private _fireShot(attack: Attack): void {
        if (this._gunShotPlayed) {
            return;
        }
        this._gunShotPlayed = true;
        this._setAmmo(this._ammoCount - 1);
        Player._playSound(Player._gunSound);
        if (!Player.presentationMuted) {
            this._game.effects.shellEject(this._faced(attack.hitCastOffsets[0], new Vector3()).addInPlace(this._position), this._flipped);
        }
        const position = this._faced(attack.hitCastOffsets[0], new Vector3()).addInPlace(this._position);
        const velocity = this._faced(attack.hitCastVectors[0], new Vector3()).normalize().scaleInPlace(Player.PROJECTILE_SPEED);
        this._projectiles.push({ position, velocity, attack: this.attackTable().indexOf(attack), life: Player.PROJECTILE_LIFE });
    }

    /* Moves each bullet one tick. A bullet ends on the first opponent its path enters that the attack can hit, past a
       wall, below the floor, or when its life runs out; it passes through a player who cannot be hit. */
    private _stepProjectiles(): void {
        const table = this.attackTable();
        const min = this._game.playerMinPosition;
        const max = this._game.playerMaxPosition;
        this._projectiles = this._projectiles.filter((projectile) => {
            const attack = table[projectile.attack];
            const move = projectile.velocity.scale(Player.TICK);
            const hurtPlayer = this._firstHurtboxHit(projectile.position, move, attack);
            if (hurtPlayer) {
                const launchVector = new Vector3(projectile.velocity.x < 0 ? -attack.launchDirection.x : attack.launchDirection.x,
                    attack.launchDirection.y, attack.launchDirection.z);
                this._game.reportHit(<HitEvent>{ hitPlayer: this, hurtPlayer: hurtPlayer, attack: attack, launchVector: launchVector });
                return false;
            }
            projectile.position.addInPlace(move);
            projectile.life -= Player.TICK;
            const p = projectile.position;
            return projectile.life > 0 && p.x >= min.x && p.x <= max.x && p.y >= min.y;
        });
    }

    /* The other player whose hurtbox the segment from ORIGIN along VECTOR enters first, or null. With ATTACK, players
       that attack cannot hit (dead, or unhittable when it does not ignore invulnerability) are skipped. */
    private _firstHurtboxHit(origin: Vector3, vector: Vector3, attack?: Attack): Player | null {
        let closest: Player | null = null;
        let closestT = Infinity;
        for (const player of this._game.players) {
            if (player === this || !player._initialized) {
                continue;
            }
            if (attack && (player._dead || !(player._canBeHit || attack.ignoresInvulnerability))) {
                continue;
            }
            const p = player._position;
            const t = segmentBoxEntry(origin.x, origin.y, vector.x, vector.y, p.x - 0.25, p.y, p.x + 0.25, p.y + 1);
            if (t !== null && t < closestT) {
                closestT = t;
                closest = player;
            }
        }
        return closest;
    }

    private _doMovement(): void {
        /* Landing ends knockback's fall: the downward part is dropped, the horizontal part carries on. */
        if (this._grounded && this._knockbackDirection.y < 0){
            this._knockbackDirection.y = 0;
            if (!Player.presentationMuted) {
                this._game.effects.dustPlume(this._position);
            }
        }
        /* do knockback related movement, and knockback vector degradation */
        if (this._knockbackDirection.length() > 0){
            this._knockbackDirection.copyFromFloats(Math.abs(this._knockbackDirection.x) > this._knockbackSlowdownRate.x ? (this._knockbackDirection.x > 0 ? (this._knockbackDirection.x - this._knockbackSlowdownRate.x) : this._knockbackDirection.x + this._knockbackSlowdownRate.x) : 0,
                                                    Math.abs(this._knockbackDirection.y) > this._knockbackSlowdownRate.y ? (this._knockbackDirection.y > 0 ? (this._knockbackDirection.y - this._knockbackSlowdownRate.y) : this._knockbackDirection.y + this._knockbackSlowdownRate.y) : 0,
                                                    Math.abs(this._knockbackDirection.z) > this._knockbackSlowdownRate.z ? (this._knockbackDirection.z > 0 ? (this._knockbackDirection.z - this._knockbackSlowdownRate.z) : this._knockbackDirection.z + this._knockbackSlowdownRate.z) : 0);
            this._velocity.copyFrom(this._knockbackDirection);
        }

        if (this._currentAnimation && this._currentAnimation.doesMovement){
            this._currentAnimation.doMovement();
        } else {
            this._doLocomotion();
        }
        this.applyBounds();
    }

    /* Friction, gravity, run input and jump speed applied to the velocity, then the velocity applied to the position. */
    private _doLocomotion(): void {
        this._velocity.copyFromFloats(this._velocity.x * (1 - (this._grounded ? this._groundFriction.x : this._airFriction.x)),
                                        this._velocity.y * (1 - (this._grounded ? this._groundFriction.y : this._airFriction.y)),
                                        this._velocity.z * (1 - (this._grounded ? this._groundFriction.z : this._airFriction.z)));
        if (!this._grounded && this._jumpSpeedCurrent <= 0){
            this.doGravityMovement(this._velocity);
        }else if (this._grounded){
            this._velocity.y = 0;
        }
        if (this._canMove) {
            this.doHorizontalMovement(this._velocity);
        }
        if (this._jumpSpeedCurrent > 0) {
            this.doJumpMovement(this._velocity);
        }
        let posDelta = this._velocity.scale(this._deltaTime);
        this._position.addInPlace(posDelta);
    }

    private airAttackDoMovement = () => {
        this._velocity.copyFromFloats(this._velocity.x * this._groundFriction.x,
                                      this._velocity.y * this._groundFriction.y,
                                      this._velocity.z * this._groundFriction.z);
        if ( this._jumpSpeedCurrent > 0){
            this.doJumpMovement(this._velocity);
        }
        this._position.addInPlace(this._velocity.scale(this._deltaTime));
    };

    private applyBounds(): void{
        this._position.copyFromFloats(Math.min(this._position.x, this._game.playerMaxPosition.x - this._wallRaycastOffset.x),
                                                Math.min(this._position.y, this._game.playerMaxPosition.y),
                                                Math.min(this._position.z, this._game.playerMaxPosition.z));
        this._position.copyFromFloats(Math.max(this._position.x, this._game.playerMinPosition.x + this._wallRaycastOffset.x),
                                                Math.max(this._position.y, this._game.playerMinPosition.y),
                                                Math.max(this._position.z, this._game.playerMinPosition.z));
    }

    public doGravityMovement(moveVector: Vector3): void {
        moveVector.addInPlace(this._gravity);
        //moveVector.addInPlace(this._gravity.scale(this._deltaTime));
        if (moveVector.y < this._gravity.y){
            moveVector.y = this._gravity.y;
        }
    }

    private doHorizontalMovement(moveVector: Vector3): void {
        let moveSpeed: Vector3 = this._moveInput.scale(this._moveSpeed);
        moveSpeed.y = 0;
        moveSpeed.z = 0;
        moveVector.addInPlace(moveSpeed);
        if (moveVector.x > this._moveSpeed) {
            moveVector.x = this._moveSpeed;
        }
        if (moveVector.x < -this._moveSpeed) {
            moveVector.x = -this._moveSpeed;
        }
    }

    public doJumpMovement(moveVector: Vector3): void {
        moveVector.addInPlaceFromFloats(0, this._jumpSpeedCurrent, 0);
        if (moveVector.y > this._jumpSpeedCurrent){
            moveVector.y = this._jumpSpeedCurrent;
        }
    }

    public doDashMovement(moveVector: Vector3): void {
        moveVector.addInPlace(new Vector3(this._dashSpeed, 0, 0));
    }

    private _updateTimers() {
        if (this._dashCooldownTimerElapsed > 0){
            this._dashCooldownTimerElapsed -= this._deltaTime;
        }
        if (this._hitTimer > 0){
            this._hitTimer -= this._deltaTime;
        }
        if (this._separateFrom && this._hitTimer <= 0){
            this._enforceSeparation();
        }
        if (this._jumpSpeedCurrent > 0){
            this._jumpSpeedCurrent -= this._deltaTime * this._jumpSpeedSlowdownRate;
        }
    }

    private _doStateTransition(): void {
        if (this._dead){
            if (this._dieTimerCurrent >= this._dieTimer){
                if (this._stocks > 0){
                    this._getUp();
                }
                return;
            }
            this._changeAnimationState(this._dieAnimation);
        } else if (this._hitTimer > 0) {
            this._changeAnimationState(this._hitAnimation);
            return;
        } else if (this._currentAnimation === this._reloadAnimation) {
            if (this._dashCooldownTimerElapsed <= 0 && this._dashInput){
                this._changeAnimationState(this._dashAnimation);
            }
        } else if (this._canTransition) {
            if ((((this._facingWall && this._canWallRun) && this._isPressingForward())
                    || this._wallJumpTimerElapsed > 0)
                && !this._wallRanAlready){
                this._changeAnimationState(this._wallRunAnimation);
            } else if (this._lightAttackInput) {
                if (this._grounded){
                    this._changeAnimationState(this._light1Attack);
                } else {
                    this._changeAnimationState(this._jumpKickAttack);
                }
            } else if (this._mediumInput) {
                if (this._grounded){
                    if (this._moveInput.y < 0){
                        this._changeAnimationState(this._heavyLauncherAttack);
                    } else {
                        this._changeAnimationState(this._heavy1Attack);
                    }
                } else if (this._moveInput.y > 0){
                    this._changeAnimationState(this._jumpFlipKickAttack);
                } else if (this._moveInput.y < 0){
                    this._changeAnimationState(this._jumpDiveKickAttack);
                } else {
                    this._changeAnimationState(this._jumpSpinKickAttack);
                }
            } else if (this._heavyInput && this._ammoCount <= 0) {
                /* An empty gun reloads on the ground; in the air the press does nothing. */
                if (this._grounded){
                    this._changeAnimationState(this._reloadAnimation);
                }
            } else if (this._heavyInput) {
                if (this._grounded){
                    /* Grounded shots draw the gun first; the draw animation fires the pending shot. */
                    let shot = this._shootGunAttack;
                    if (this._moveInput.y > 0){
                        shot = this._shootGunPos45Attack;
                    } else if (this._moveInput.y < 0){
                        shot = this._crouchShootGunAttack;
                    }
                    this._pendingShot = this.attackTable().indexOf(shot);
                    this._changeAnimationState(this._drawGunAnimation);
                } else {
                    if (this._moveInput.y > 0){
                        this._changeAnimationState(this._jumpShootGunPos45Attack);
                    } else if (this._moveInput.y < 0) {
                        this._changeAnimationState(this._jumpShootGunNeg45Attack);
                    } else {
                        this._changeAnimationState(this._jumpShootGunAttack);
                    }
                }
            } else if ((this._dashCooldownTimerElapsed <= 0 && this._dashInput) || this._dashTimerElapsed > 0) {
                this._changeAnimationState(this._dashAnimation);
            } else if ((this._canJump && this._jumpInput) || this._jumpSpeedCurrent > 0) {
                this._changeAnimationState(this._jumpAnimation);
            } else if (!this._grounded) {
                this._changeAnimationState(this._fallAnimation);
            } else if (this._moveInput.x != 0) {
                this._changeAnimationState(this._runAnimation);
            } else {
                this._changeAnimationState(this._idleAnimation);
            }
        }
    }

    private _setupColliders(): void {
        this._hurtboxes = [];
        this._hitboxes = [];
    }

    public applyHit(hit: HitEvent): void {
        if (this._dead){
            return;
        }
        if (this._canBeHit || hit.attack.ignoresInvulnerability){
            if (this.hasSuperArmor()){
                this._takeDamage(hit.attack.damage);
                if (!Player.presentationMuted) {
                    this._game.effects.armorBlock(this._position.add(new Vector3(0, 0.5, -0.4)));
                }
                return;
            }
            this._hitTimer = hit.attack.hitstun;
            this._knockbackDirection.copyFrom(hit.launchVector);
            if (hit.attack.minSeparation > 0){
                this._separateFrom = hit.hitPlayer;
                this._separation = hit.attack.minSeparation;
            }
            this._takeDamage(hit.attack.damage);
        }
    }

    /* True during the startup and active frames of an attack with super armor. */
    public hasSuperArmor(): boolean {
        const attack = this._currentAnimation;
        return attack instanceof Attack && attack.superArmor && this._animFrame < attack.recoveryFrame;
    }

    /* Moves the player to SEPARATION away from the attacker on the side it was knocked to, unless knockback already
       carried it that far. When a wall is in the way, the player stays against the wall if the wall is at least
       SEPARATION_WALL_FRACTION of SEPARATION from the attacker, and otherwise moves to SEPARATION on the other side. */
    private _enforceSeparation(): void {
        const attacker = this._separateFrom;
        this._separateFrom = null;
        const position = this._position;
        const attackerX = attacker.getPosition().x;
        if (Math.abs(position.x - attackerX) >= this._separation){
            return;
        }
        const minX = this._game.playerMinPosition.x + this._wallRaycastOffset.x;
        const maxX = this._game.playerMaxPosition.x - this._wallRaycastOffset.x;
        const away = position.x >= attackerX ? 1 : -1;
        let x = attackerX + away * this._separation;
        const wallX = away > 0 ? maxX : minX;
        if ((x < minX || x > maxX) && Math.abs(wallX - attackerX) >= this._separation * Player.SEPARATION_WALL_FRACTION){
            x = wallX;
        } else if (x < minX || x > maxX){
            x = attackerX - away * this._separation;
            if (x < minX || x > maxX){
                x = away > 0 ? maxX : minX;
            }
        }
        position.x = x;
        this._knockbackDirection.setAll(0);
        this._velocity.x = 0;
    }

    /* Ends the death timer with a stock left: back to full health where the player fell, into the getup attack. */
    private _getUp(): void {
        this._dead = false;
        this._hitTimer = 0;
        this._knockbackDirection.setAll(0);
        this._setHealth(this._maxHealth);
        this._changeAnimationState(this._getupAttack, true);
    }

    private _faceOpponent(): void {
        const opponent = this._game.players.find((player) => player !== this);
        if (opponent && (opponent.getPosition().x < this._position.x) !== this._flipped){
            this._flip();
        }
    }

    /* Takes the player's remaining health, as a lethal hit would. */
    public knockOut(): void {
        if (!this._dead){
            this._takeDamage(this._health);
        }
    }

    /* Places the player at X on the stage, at rest; used by tools/smoke-test.js. */
    public placeAt(x: number): void {
        this._position.x = x;
        this._velocity.setAll(0);
        this._knockbackDirection.setAll(0);
    }

    private _setHealth(health: number){
        this._health = health;
        this.onHealthChanged.notifyObservers(health);
    }

    private _takeDamage(damage: number){
        this._setHealth(Math.max(0, this._health - damage));
        if (this._health <= 0){
            this.die();
        }
    }

    /* Loses a stock and plays the death animation. */
    public die(){
        if (this._dead){
            return;
        }
        console.log(this.getName() + " died.");
        this._changeAnimationState(this._dieAnimation);
        this._dead = true;
        this._stocks = Math.max(0, this._stocks - 1);
        this.onStockLost.notifyObservers(this._stocks);
    }

    /* Removes the player from the scene, including its per-frame updates. */
    public dispose(){
        this._disposed = true;
        this._renderObservers.forEach((observer) => this._scene.onBeforeRenderObservable.remove(observer));
        this._renderObservers = [];
        this._hurtboxes.forEach((hurtbox) => { hurtbox.dispose(); });
        this._hitboxes.forEach((hitbox) => { hitbox.dispose(); });
        this._spritePlayer.dispose();
        this._projectileMeshes.forEach((mesh) => mesh.dispose(false, true));
        this._projectileMeshes = [];
        this._reloadMeterSegments.forEach((mesh) => mesh.dispose(false, true));
        this._reloadMeterSegments = [];
        this._reloadMeter?.dispose();
        this._reloadMeter = null;
        this._transform.dispose();
        this.onHealthChanged.clear();
        this.onStockLost.clear();
        this.onAmmoChanged.clear();
    }


    private _changeAnimationState(animation: AnimationState, force: boolean = false){
        if (this._currentAnimation != animation || force){
            if (this._currentAnimation){
                this._currentAnimation.stop();
            }
            this._currentAnimation = animation;
            if (animation instanceof Attack){
                animation.playersHit = [];
            }
            this._currentAnimation.start();
        }
    }

    public getName(): string {
        return "Player_" + this._playerIndex;
    }

    public getTransform(): TransformNode {
        return this._transform;
    }

    /* Mutable simulation fields, written to snapshots in this order. Tuning constants are left out. */
    private static readonly SIM_BOOLS = ["_jumpInput", "_dashInput", "_lightAttackInput", "_mediumInput", "_heavyInput",
        "_enabled", "_dead", "_canMove", "_canTransition", "_canJump", "_grounded", "_canBeHit", "_gunShotPlayed", "_canWallRun",
        "_wallRanAlready", "_facingWall", "_isWallRunning", "_wallRunningJump", "_isWallStuck", "_flipped",
        "_animLoop", "_animPlaying"];
    private static readonly SIM_NUMBERS = ["_hitTimer", "_ammoCount", "_health", "_dieTimerCurrent", "_stocks", "_separation",
        "_jumpSpeedCurrent", "_dashTimerElapsed", "_dashCooldownTimerElapsed", "_dashDirection", "_wallRunSpeedCurrent",
        "_wallJumpTimerElapsed", "_jumpTimerElapsed", "_pendingShot", "_reloadProgress", "_animFrame", "_animFrom", "_animTo", "_animDirection", "_animDelay", "_animTime"];
    private static readonly SIM_VECTORS = ["_position", "_velocity", "_knockbackDirection", "_moveInput", "_wallJumpSpeedCurrent",
        "_lightFinisherAttackVelocityCurrent", "_jumpDiveKickAttackVelocityCurrent"];

    /* Every animation state, in a fixed order, so a snapshot can name one by index. */
    private _animationTable(): AnimationState[] {
        return [this._idleAnimation, this._runAnimation, this._jumpAnimation, this._fallAnimation, this._hitAnimation,
            this._landAnimation, this._dashAnimation, this._drawGunAnimation, this._holsterGunAnimation, this._wallRunAnimation, this._wallRunFlipAnimation, this._dieAnimation,
            this._reloadAnimation,
            ...this.attackTable()];
    }

    /* Every attack, in a fixed order, so a snapshot or a pending hit can name one by index. */
    public attackTable(): Attack[] {
        return [this._light1Attack, this._light2Attack, this._lightRapidJabAttack, this._lightFinisherAttack, this._heavy1Attack,
            this._heavyLauncherAttack, this._getupAttack, this._jumpKickAttack, this._jumpDiveKickAttack, this._shootGunAttack,
            this._shootGunPos45Attack, this._jumpShootGunAttack, this._jumpShootGunPos45Attack, this._jumpShootGunNeg45Attack,
            this._crouchShootGunAttack, this._jumpSpinKickAttack, this._jumpFlipKickAttack];
    }

    /* Writes the player's simulation state. */
    public writeState(w: SimWriter): void {
        const self = this as any;
        Player.SIM_BOOLS.forEach((name) => w.bool(self[name]));
        Player.SIM_NUMBERS.forEach((name) => w.num(self[name]));
        Player.SIM_VECTORS.forEach((name) => {
            const v: Vector3 = self[name];
            w.num(v.x); w.num(v.y); w.num(v.z);
        });
        const table = this._animationTable();
        w.num(table.indexOf(this._currentAnimation));
        w.num(this._animOnEnd ? table.findIndex((a) => a.onAnimationEnd === this._animOnEnd) : -1);
        w.num(this._separateFrom ? this._separateFrom.getIndex() : -1);
        this.attackTable().forEach((attack) => {
            w.num(attack.playersHit.reduce((mask, player) => mask | (1 << player.getIndex()), 0));
        });
        w.num(this._projectiles.length);
        this._projectiles.forEach((p) => {
            w.num(p.position.x); w.num(p.position.y); w.num(p.position.z);
            w.num(p.velocity.x); w.num(p.velocity.y); w.num(p.velocity.z);
            w.num(p.attack); w.num(p.life);
        });
    }

    /* Restores state written by writeState. */
    public readState(r: SimReader): void {
        const self = this as any;
        Player.SIM_BOOLS.forEach((name) => { self[name] = r.bool(); });
        Player.SIM_NUMBERS.forEach((name) => { self[name] = r.num(); });
        Player.SIM_VECTORS.forEach((name) => {
            (self[name] as Vector3).copyFromFloats(r.num(), r.num(), r.num());
        });
        const table = this._animationTable();
        this._currentAnimation = table[r.num()];
        const onEnd = r.num();
        this._animOnEnd = onEnd >= 0 ? table[onEnd].onAnimationEnd : null;
        const separateFrom = r.num();
        this._separateFrom = separateFrom >= 0 ? this._game.players[separateFrom] : null;
        this.attackTable().forEach((attack) => {
            const mask = r.num();
            attack.playersHit = this._game.players.filter((player) => (mask & (1 << player.getIndex())) !== 0);
        });
        const projectiles = r.num();
        this._projectiles = [];
        for (let i = 0; i < projectiles; i++) {
            this._projectiles.push({ position: new Vector3(r.num(), r.num(), r.num()), velocity: new Vector3(r.num(), r.num(), r.num()),
                attack: r.num(), life: r.num() });
        }
        this.onHealthChanged.notifyObservers(this._health);
        this.onAmmoChanged.notifyObservers(this._ammoCount);
    }

    /* The simulation position, the transform's position before the frame's view update. */
    public getPosition(): Vector3 {
        return this._position;
    }

    public getPalette(): number {
        return this._palette;
    }

    public getIndex(): number {
        return this._playerIndex;
    }

    /* Shows the player in PALETTE, replacing the sprite when the palette changes. Presentation only. */
    public setPalette(palette: number): void {
        if (palette === this._palette) {
            return;
        }
        this._palette = palette;
        const visible = this._spritePlayer.isVisible;
        this._spritePlayer.dispose();
        const spriteManager = Player.paletteSpriteManagers[palette] || Player.paletteSpriteManagers[0];
        this._spritePlayer = new Sprite("Player_" + this._playerIndex + "_CharacterSprite", spriteManager);
        this._spritePlayer.isVisible = visible;
    }

    /* The sprite as drawn: visibility, world position, frame, palette, and how many sprites its manager holds. */
    public getViewState() {
        const s = this._spritePlayer;
        return { visible: s.isVisible, x: s.position.x, y: s.position.y, z: s.position.z, cell: s.cellIndex, simFrame: this._animFrame, ammo: this._ammoCount, reloadProgress: this._reloadProgress,
            reloading: this._currentAnimation === this._reloadAnimation, grounded: this._grounded, simX: this._position.x, simY: this._position.y,
            armored: this.hasSuperArmor(), tint: [s.color.r, s.color.g, s.color.b],
            knockback: { x: this._knockbackDirection.x, y: this._knockbackDirection.y },
            projectiles: this._projectiles.map((p) => ({ x: p.position.x, y: p.position.y })), palette: this._palette, sheet: s.manager.name,
            managerSprites: s.manager.sprites.length, managerSpriteVisible: s.manager.sprites.indexOf(s) >= 0, size: s.width + "x" + s.height };
    }

    /* Shows or hides the player's sprite. Presentation only. */
    public setVisible(visible: boolean): void {
        this._spritePlayer.isVisible = visible;
    }

    public getStocks(): number {
        return this._stocks;
    }

    public isDead(): boolean {
        return this._dead;
    }

    public getHealth(): number {
        return this._health;
    }

    /* The radial reload meter's node, once the meter has been drawn; the HUD pins its hopping dots to it. */
    public getReloadMeter(): TransformNode | null {
        return this._reloadMeter;
    }

    public isReloading(): boolean {
        return this._currentAnimation === this._reloadAnimation;
    }

    /* Reload progress from 0 to 1; kept while a cancelled reload waits to resume. */
    public getReloadFraction(): number {
        return this._reloadProgress / Player.RELOAD_TIME;
    }

    public getAmmo(): number {
        return this._ammoCount;
    }

    public getMaxHealth(): number {
        return this._maxHealth;
    }
}
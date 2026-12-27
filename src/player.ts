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
    ignoresInvulnerability = false; /* does this attack hit a player who cannot be hit, such as one mid-dash? */
    minSeparation = 0; /* when nonzero, the player hit ends up at least this far from the attacker once hitstun ends */
    superArmor = false; /* hits during startup and active frames deal damage without hitstun or knockback */
    projectile = false; /* fires a bullet from hitCastOffsets[0] along hitCastVectors[0] instead of casting hit rays */
    projectileSize = new Vector3(0.24, 0.05, 0.05); /* the drawn projectile's box, which is also its clash box */
    projectileHealth = 0; /* health in a clash with another projectile; 0 uses the damage */
    shrugsWeakerProjectiles = false; /* a clash with a projectile of less health leaves this one's health as it was */
    projectileGravity = 0; /* units/s² the projectile's path drops under */
    projectilePierces = false; /* the projectile passes through the first player it hits and flies on */
    groundedLaunch: Vector3 | null = null; /* when set, a player hit while standing is launched along this instead */
    playersHit: Player[] = []; /* players this use has hit, each at most once; cleared when the attack starts */
}

/* A bullet in flight, owned by the player that fired it. VELOCITY is in units per second; ATTACK is the firing
   attack's index in the owner's attack table; LIFE is the seconds left before the bullet expires. */
export interface Projectile {
    position: Vector3;
    velocity: Vector3;
    attack: number;
    life: number;
    /* Health left for clashes with other projectiles; 0 or less ends the projectile. */
    health: number;
    /* Index of the player a piercing projectile passed through, which it no longer hits; -1 for none. */
    passed: number;
}

/* Projectiles of different players that meet during the tick just stepped clash: each loses the other's health,
   unless it shrugs off weaker projectiles and the other has less health, and one left at 0 or below ends. Each
   projectile's path over the tick is tested against the other's as relative motion entering the sum of their boxes. */
export function resolveProjectileClashes(players: Player[]): void {
    const all: { owner: Player, p: Projectile, attack: Attack }[] = [];
    players.forEach((owner) => owner.liveProjectiles().forEach((p) => all.push({ owner, p, attack: owner.attackTable()[p.attack] })));
    for (let i = 0; i < all.length; i++) {
        for (let j = i + 1; j < all.length; j++) {
            const a = all[i], b = all[j];
            if (a.owner === b.owner || a.p.health <= 0 || b.p.health <= 0) {
                continue;
            }
            const ax = a.p.position.x - a.p.velocity.x * Player.TICK, ay = a.p.position.y - a.p.velocity.y * Player.TICK;
            const bx = b.p.position.x - b.p.velocity.x * Player.TICK, by = b.p.position.y - b.p.velocity.y * Player.TICK;
            const hx = (a.attack.projectileSize.x + b.attack.projectileSize.x) / 2;
            const hy = (a.attack.projectileSize.y + b.attack.projectileSize.y) / 2;
            const t = segmentBoxEntry(ax - bx, ay - by, (a.p.velocity.x - b.p.velocity.x) * Player.TICK, (a.p.velocity.y - b.p.velocity.y) * Player.TICK,
                -hx, -hy, hx, hy);
            if (t === null) {
                continue;
            }
            const aHealth = a.p.health, bHealth = b.p.health;
            if (!(a.attack.shrugsWeakerProjectiles && bHealth < aHealth)) a.p.health = aHealth - bHealth;
            if (!(b.attack.shrugsWeakerProjectiles && aHealth < bHealth)) b.p.health = bHealth - aHealth;
        }
    }
    players.forEach((owner) => owner.dropSpentProjectiles());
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

/* The fighter engine every character shares: input, movement, gravity, walls, the hurtbox, hits, health, stocks, the
   animator, bullets and snapshots, with the idle, run, jump, fall, dash, hit, death and getup states. A kit subclass
   adds the character's own states and attacks through the protected hooks below. */
export abstract class Player implements IDisposable {
    protected _game: Game;
    protected _scene: Scene;
    protected _playerIndex: number;
    /* Seconds per simulation tick: every step advances the player by exactly one fixed tick. */
    protected _deltaTime: number = Player.TICK;
    public static readonly TICK = 1 / 60;
    /* Bullet speed in units per second, and how long a bullet flies before it expires. */
    public static readonly PROJECTILE_SPEED = 18;
    public static readonly PROJECTILE_LIFE = 1.5;
    /* Set while a rollback re-simulates past ticks, so sounds and effects play once. */
    public static presentationMuted = false;
    protected _initialized = false;

    /* The gunman's sprite sheets, indexed by palette. */
    public static paletteSpriteManagers: SpriteManager[] = [];
    protected _palette: number;

    /* Simulation position; the transform node only places the sprite. */
    protected _position: Vector3 = new Vector3();
    protected _transform: TransformNode;
    protected _spritePlayerOffset: Vector3 = new Vector3(0, 0.5, 0);

    /* input variables */
    protected _joystickLDeadZone: Vector3 = new Vector3(0.1, 0.1, 0);
    protected _deviceSource: DeviceSource<any>;
    protected _useTouchscreen: boolean;
    /* Every device that drives the player; a frame takes input from all of them. */
    protected _deviceSources: DeviceSource<any>[] = [];
    protected _lastUsedSource: DeviceSource<any> | null = null;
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
    protected _enabled: boolean;
    protected _dead: boolean;
    protected _canMove: boolean;
    protected _canTransition: boolean;
    protected _canJump: boolean;
    protected _grounded: boolean;
    protected _canBeHit: boolean;
    protected _projectiles: Projectile[] = [];
    protected _projectileMeshes: Mesh[] = []; /* drawn bullets, reused; presentation only */
    protected _canWallRun: boolean;
    protected _wallRanAlready: boolean;
    protected _facingWall: boolean;
    protected _isWallRunning: boolean;
    protected _wallRunningJump: boolean;
    protected _isWallStuck: boolean;
    protected _hitTimer: number;
    protected _currentAnimation: AnimationState;
    protected _flipped: boolean = false; /* true means that the player is facing left (-X), false means the player is facing right (+X) */
    protected _health: number;
    /* Health per stock, in integer points; damage is whole points, so health stays an integer. */
    public static readonly MAX_HEALTH = 10000;
    protected _maxHealth: number = Player.MAX_HEALTH;
    protected _dieTimer: number = 5;
    protected _dieTimerCurrent: number;
    /* Stocks left in this game. Losing a stock with one left gets the player up with the getup attack; losing the last one ends the game. */
    public static readonly STOCKS_PER_GAME = 2;
    /* Distance the getup attack guarantees between the players. */
    public static readonly GETUP_MIN_SEPARATION = 4;
    /* A player stopped by a wall at least this fraction of the separation from the attacker stays against that wall;
       nearer, it moves to the attacker's other side. */
    public static readonly SEPARATION_WALL_FRACTION = 0.75;
    protected _stocks: number = Player.STOCKS_PER_GAME;
    /* Set by a hit with minSeparation: the attacker to keep away from, and how far, once hitstun ends. */
    protected _separateFrom: Player | null = null;
    protected _separation = 0;
    protected _renderObservers: Observer<Scene>[] = [];
    protected _disposed = false;

    /* physics related variables */
    protected _gravity: Vector3 = new Vector3(0, -5, 0);
    protected _groundRaycastDirection: Vector3 = new Vector3(0, -1, 0);
    protected _groundRaycastOffset: Vector3 =  new Vector3(0, 0.2, 0);
    protected _groundRaycastLength: number = 0.21;
    protected _wallRaycastDirection: Vector3 = new Vector3(1, 0, 0);
    protected _wallRaycastActual: Vector3 = new Vector3(0,0,0);
    protected _wallRaycastOffset: Vector3 = new Vector3(0.2, 0, 0);
    protected _wallRaycastPositionActual: Vector3 = new Vector3();
    protected _wallRaycastLength: number = 0.3;
    protected _knockbackDirection: Vector3 = new Vector3();
    protected _knockbackSlowdownRate: Vector3 = new Vector3(0.2, 0.2, 0);
    protected _wallCollider: Mesh;
    protected _hurtboxes: Mesh[];
    protected _hitboxes: Mesh[];

    /* movement related variables */
    protected _velocity: Vector3 = new Vector3(); /* Current world-space velocity */
    protected _groundFriction: Vector3 = new Vector3(0.3, 0, 0);
    protected _airFriction: Vector3 = new Vector3(0.1, 0.1, 0);
    protected _moveSpeed: number = 3.5;
    protected _jumpSpeed: number = 6;
    protected _jumpSpeedCurrent: number = 0;
    protected _jumpSpeedSlowdownRate: number = 12;
    protected _hiJumpModifier = 1.5;
    protected _dashSpeed: number = 8;
    protected _dashTimer: number = 0.18;
    protected _dashTimerElapsed: number = 0;
    protected _dashCooldownTimer: number = 0.25;
    protected _dashCooldownTimerElapsed: number = 0;
    protected _dashDirection: number = 1;
    protected _wallRunSpeed: number = 5;
    protected _wallRunSpeedCurrent: number = 0;
    protected _wallRunSpeedSlowdownRate: number = 8;
    protected _wallJumpSpeed: Vector3 = new Vector3(6, 4, 0);
    protected _wallJumpSpeedCurrent: Vector3 = new Vector3(0, 0, 0);
    protected _wallJumpTimer: number = 0.33;
    protected _wallJumpTimerElapsed: number = 0;
    protected _wallJumpSpeedSlowdownRate: number = 25;

    /* Animation variables */
    protected _spritePlayer: Sprite;
    /* Simulated sprite animator, stepping frames by the same rules as Babylon's Sprite.playAnimation. */
    protected _animFrame = 0;
    protected _animFrom = 0;
    protected _animTo = 0;
    protected _animDirection = 1;
    protected _animLoop = false;
    protected _animDelay = 1;
    protected _animTime = 0;
    protected _animPlaying = false;
    protected _animOnEnd: (() => void) | null = null;

    protected _idleAnimation: AnimationState = new AnimationState();
    protected _runAnimation: AnimationState = new AnimationState();
    protected _jumpAnimation: AnimationState = new AnimationState();
    protected _fallAnimation: AnimationState = new AnimationState();
    protected _hitAnimation: AnimationState = new AnimationState();
    protected _landAnimation: AnimationState = new AnimationState();
    protected _dashAnimation: AnimationState = new AnimationState();
    protected _dieAnimation: AnimationState = new AnimationState();

    /* Attack variables */
    protected _getupAttack: Attack = new Attack();
    protected _hitCastOffsetActual : Vector3 = new Vector3();
    protected _hitCastVectorActual : Vector3 = new Vector3();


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
    }

    /* Builds the player synchronously, so a player created during a tick steps on the next one. A kit's constructor
       calls it last, once the kit's own fields are initialized. */
    protected _init(): void {
        this._transform = new TransformNode(this.getName(), this._scene);

        this._setupColliders();
        this._setupAnimations();
        this.reset();
        this._initialized = true;
    }

    public setEnabled(enabled:boolean) : void {
        this._enabled = enabled;
    }

    public reset(startPosition: Vector3 = Vector3.Zero()) {
        this._changeAnimationState(this._idleAnimation);
        this._position.copyFrom(this._game.getSpawnPosition(this._playerIndex));
        this._resetKit();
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
    protected _setupAnimations(): Promise<any>{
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
            this.player._canBeHit = true;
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


        this._setupKit();

        return Promise.resolve();
    }

    /* Sets up the kit's own states and attacks; called at the end of _setupAnimations, once the sprite exists. */
    protected _setupKit(): void {
    }

    /* Resets the kit's own state when the player resets. */
    protected _resetKit(): void {
    }

    /* Draws the kit's own presentation each frame, after the sprite. */
    protected _syncKitView(): void {
    }

    /* Disposes the kit's own presentation. */
    protected _disposeKitView(): void {
    }

    /* Takes over the state choice before the shared rules, for a kit state that ignores _canTransition; true when it chose. */
    protected _kitPreemptTransition(): boolean {
        return false;
    }

    /* Chooses one of the kit's own states from the input while the player can transition, ahead of dash, jump, fall,
       run and idle; true when it chose. */
    protected _kitTransition(): boolean {
        return false;
    }

    /* The hurtbox's height this tick; 1 standing. A kit lowers it for crouched and low-profile states. */
    protected _hurtboxHeight(): number {
        return 1;
    }

    /* The hurtbox's bottom above the player's position this tick; 0 standing. A kit raises it for states that pass over
       low attacks. */
    protected _hurtboxBottom(): number {
        return 0;
    }

    /* Handles HIT before the shared rules, for a kit state that changes what a hit does (a counter, a partial
       invulnerability); true when the hit is consumed. */
    protected _interceptHit(hit: HitEvent): boolean {
        return false;
    }

    /* Fires a projectile for ATTACK from OFFSET (turned to the facing) along DIRECTION at SPEED units/s for LIFE seconds. */
    protected _spawnProjectile(attack: Attack, offset: Vector3, direction: Vector3, speed: number, life: number): void {
        const position = this._faced(offset, new Vector3()).addInPlace(this._position);
        const velocity = this._faced(direction, new Vector3()).normalize().scaleInPlace(speed);
        this._projectiles.push({ position, velocity, attack: this.attackTable().indexOf(attack), life,
            health: attack.projectileHealth || attack.damage, passed: -1 });
    }

    /* The projectiles in flight, for clashes. */
    public liveProjectiles(): Projectile[] {
        return this._projectiles;
    }

    /* Ends projectiles a clash left without health. */
    public dropSpentProjectiles(): void {
        this._projectiles = this._projectiles.filter((p) => p.health > 0);
    }

    public isGrounded(): boolean {
        return this._grounded;
    }

    /* Extra fields for getViewState. */
    protected _kitViewState(): object {
        return {};
    }

    protected _setupSpritePlayer(): void{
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
            this._syncKitView();
        }));
    }

    /* Tints the sprite gold, pulsing four times a second, while super armor is up; untinted otherwise. */
    protected _syncArmorTint(): void {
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
    protected _syncProjectileMeshes(): void {
        while (this._projectileMeshes.length < this._projectiles.length) {
            const mesh = MeshBuilder.CreateBox("Player_" + this._playerIndex + "_Bullet", { size: 1 }, this._scene);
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
                mesh.scaling.copyFrom(this.attackTable()[projectile.attack].projectileSize);
                mesh.rotation.z = Math.atan2(projectile.velocity.y, projectile.velocity.x);
            }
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

    protected _advanceAnimation(elapsedMs: number): void {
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
    protected _flip() {
        this._flipped = !this._flipped;
    }

    /* Writes V turned to the player's facing into OUT. */
    protected _faced(v: Vector3, out: Vector3): Vector3 {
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
    protected _readDevice(): PlayerInput {
        this._updateInput();
        const input = encodeInput(this._moveInput.x, this._moveInput.y, this._jumpInput, this._dashInput, this._lightAttackInput, this._mediumInput, this._heavyInput);
        input.buttons |= this._menuButtons();
        return input;
    }

    /* The Pause, Confirm and Back bits from the device, read after _updateInput. Gamepads use standard-mapping
       positions on every pad: 0 is the bottom face button, 1 the right one, 9 Start (Options, +). Touch has no pause
       or back. */
    protected _menuButtons(): number {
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

    protected _applyInput(input: PlayerInput): void {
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
            {
                /* WASD and the arrow keys both steer; holding a letter and its arrow together still counts once. */
                const held = (a: number, b: number) => (this._deviceSource.getInput(a) || this._deviceSource.getInput(b)) ? 1 : 0;
                this._moveInput.copyFromFloats(held(68, 39) - held(65, 37), /* D or Right = X+, A or Left = X- */
                                               held(87, 38) - held(83, 40), /* W or Up = Y+, S or Down = Y- */
                                               0);
                this._jumpInput = this._deviceSource.getInput(32) != null ? this._deviceSource.getInput(32) != 0 : false;         /* jump = space */
                this._dashInput = this._deviceSource.getInput(16) != null ? this._deviceSource.getInput(16) != 0 : false;         /* dash = shift */
                this._lightAttackInput = this._deviceSource.getInput(74) != null ? this._deviceSource.getInput(74) != 0 : false;  /* light attack = J */
                this._mediumInput = this._deviceSource.getInput(75) != null ? this._deviceSource.getInput(75) != 0 : false;  /* medium = K */
                this._heavyInput = this._deviceSource.getInput(76) != null ? this._deviceSource.getInput(76) != 0 : false;    /* heavy = L */
                break;
            }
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

    protected _isPressingForward(): boolean {
        return (this._flipped && this._moveInput.x < 0 || !this._flipped && this._moveInput.x > 0)
    }

    /* Floor, wall and hit checks on simulation data. The floor is the stage's minimum height; the walls are its X
       bounds; hurtboxes are 0.5 wide and 1 tall, standing on each player's position. */
    protected _checkColliders(): void {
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
                    /* A player who cannot be hit now is not marked, so the same use can still hit them once they can be. */
                    if (hurtPlayer && (hurtPlayer._canBeHit || currentAttack.ignoresInvulnerability) && currentAttack.playersHit.indexOf(hurtPlayer) < 0){
                        currentAttack.playersHit.push(hurtPlayer);
                        const launchVectorActual = this._faced(currentAttack.launchDirection, new Vector3());
                        this._game.reportHit(<HitEvent>{hitPlayer: this, hurtPlayer: hurtPlayer, attack: currentAttack, launchVector: launchVectorActual});
                    }
                }
            }
        }
    }

    /* Moves each projectile one tick, gravity first, so its previous position is always one tick of velocity back. A
       projectile ends on the first opponent its path enters that the attack can hit, past a wall, below the floor, or
       when its life runs out; it passes through a player who cannot be hit. A piercing one passes through the first
       player it hits and ends on the next. */
    protected _stepProjectiles(): void {
        const table = this.attackTable();
        const min = this._game.playerMinPosition;
        const max = this._game.playerMaxPosition;
        this._projectiles = this._projectiles.filter((projectile) => {
            const attack = table[projectile.attack];
            projectile.velocity.y -= attack.projectileGravity * Player.TICK;
            const move = projectile.velocity.scale(Player.TICK);
            const passed = projectile.passed >= 0 ? this._game.players.find((player) => player.getIndex() === projectile.passed) : undefined;
            const hurtPlayer = this._firstHurtboxHit(projectile.position, move, attack, passed);
            if (hurtPlayer) {
                const launchVector = new Vector3(projectile.velocity.x < 0 ? -attack.launchDirection.x : attack.launchDirection.x,
                    attack.launchDirection.y, attack.launchDirection.z);
                this._game.reportHit(<HitEvent>{ hitPlayer: this, hurtPlayer: hurtPlayer, attack: attack, launchVector: launchVector });
                if (!attack.projectilePierces || projectile.passed >= 0) {
                    return false;
                }
                projectile.passed = hurtPlayer.getIndex();
            }
            projectile.position.addInPlace(move);
            projectile.life -= Player.TICK;
            const p = projectile.position;
            return projectile.life > 0 && p.x >= min.x && p.x <= max.x && p.y >= min.y;
        });
    }

    /* The other player whose hurtbox the segment from ORIGIN along VECTOR enters first, or null. With ATTACK, players
       that attack cannot hit (dead, or unhittable when it does not ignore invulnerability) are skipped, and so is SKIP. */
    protected _firstHurtboxHit(origin: Vector3, vector: Vector3, attack?: Attack, skip?: Player): Player | null {
        let closest: Player | null = null;
        let closestT = Infinity;
        for (const player of this._game.players) {
            if (player === this || player === skip || !player._initialized) {
                continue;
            }
            if (attack && (player._dead || !(player._canBeHit || attack.ignoresInvulnerability))) {
                continue;
            }
            const p = player._position;
            const t = segmentBoxEntry(origin.x, origin.y, vector.x, vector.y, p.x - 0.25, p.y + player._hurtboxBottom(), p.x + 0.25, p.y + player._hurtboxHeight());
            if (t !== null && t < closestT) {
                closestT = t;
                closest = player;
            }
        }
        return closest;
    }

    protected _doMovement(): void {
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
    protected _doLocomotion(): void {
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

    protected airAttackDoMovement = () => {
        this._velocity.copyFromFloats(this._velocity.x * this._groundFriction.x,
                                      this._velocity.y * this._groundFriction.y,
                                      this._velocity.z * this._groundFriction.z);
        if ( this._jumpSpeedCurrent > 0){
            this.doJumpMovement(this._velocity);
        }
        this._position.addInPlace(this._velocity.scale(this._deltaTime));
    };

    protected applyBounds(): void{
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

    protected doHorizontalMovement(moveVector: Vector3): void {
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

    protected _updateTimers() {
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

    protected _doStateTransition(): void {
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
        } else if (this._kitPreemptTransition()) {
            return;
        } else if (this._canTransition) {
            if (this._kitTransition()) {
                return;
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

    protected _setupColliders(): void {
        this._hurtboxes = [];
        this._hitboxes = [];
    }

    public applyHit(hit: HitEvent): void {
        if (this._dead){
            return;
        }
        if (this._interceptHit(hit)){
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
            const grounded = hit.attack.groundedLaunch;
            if (grounded && this._grounded) {
                this._knockbackDirection.copyFromFloats(hit.launchVector.x < 0 ? -grounded.x : grounded.x, grounded.y, grounded.z);
            }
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
    protected _enforceSeparation(): void {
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
    protected _getUp(): void {
        this._dead = false;
        this._hitTimer = 0;
        this._knockbackDirection.setAll(0);
        this._setHealth(this._maxHealth);
        this._changeAnimationState(this._getupAttack, true);
    }

    protected _faceOpponent(): void {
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

    /* Takes AMOUNT health, as a hit's damage would, with no hitstun or knockback; used by the netplay test hooks. */
    public loseHealth(amount: number): void {
        if (!this._dead){
            this._takeDamage(amount);
        }
    }

    /* Places the player at X on the stage, at rest; used by tools/smoke-test.js. */
    public placeAt(x: number): void {
        this._position.x = x;
        this._velocity.setAll(0);
        this._knockbackDirection.setAll(0);
    }

    protected _setHealth(health: number){
        this._health = health;
        this.onHealthChanged.notifyObservers(health);
    }

    protected _takeDamage(damage: number){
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
        this._disposeKitView();
        this._transform.dispose();
        this.onHealthChanged.clear();
        this.onStockLost.clear();
        this.onAmmoChanged.clear();
    }


    protected _changeAnimationState(animation: AnimationState, force: boolean = false){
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

    /* Mutable simulation fields, written to snapshots in this order. Tuning constants are left out. A kit with fields
       of its own returns the full lists. */
    protected _simBools(): string[] {
        return ["_jumpInput", "_dashInput", "_lightAttackInput", "_mediumInput", "_heavyInput",
        "_enabled", "_dead", "_canMove", "_canTransition", "_canJump", "_grounded", "_canBeHit", "_canWallRun",
        "_wallRanAlready", "_facingWall", "_isWallRunning", "_wallRunningJump", "_isWallStuck", "_flipped",
        "_animLoop", "_animPlaying"];
    }
    protected _simNumbers(): string[] {
        return ["_hitTimer", "_health", "_dieTimerCurrent", "_stocks", "_separation",
        "_jumpSpeedCurrent", "_dashTimerElapsed", "_dashCooldownTimerElapsed", "_dashDirection", "_wallRunSpeedCurrent",
        "_wallJumpTimerElapsed", "_jumpTimerElapsed", "_animFrame", "_animFrom", "_animTo", "_animDirection", "_animDelay", "_animTime"];
    }
    protected _simVectors(): string[] {
        return ["_position", "_velocity", "_knockbackDirection", "_moveInput", "_wallJumpSpeedCurrent"];
    }

    /* Every animation state, in a fixed order, so a snapshot can name one by index. */
    protected _animationTable(): AnimationState[] {
        return [this._idleAnimation, this._runAnimation, this._jumpAnimation, this._fallAnimation, this._hitAnimation,
            this._landAnimation, this._dashAnimation, this._dieAnimation, ...this.attackTable()];
    }

    /* Every attack, in a fixed order, so a snapshot or a pending hit can name one by index. */
    public attackTable(): Attack[] {
        return [this._getupAttack];
    }

    /* Writes the player's simulation state. */
    public writeState(w: SimWriter): void {
        const self = this as any;
        this._simBools().forEach((name) => w.bool(self[name]));
        this._simNumbers().forEach((name) => w.num(self[name]));
        this._simVectors().forEach((name) => {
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
            w.num(p.attack); w.num(p.life); w.num(p.health); w.num(p.passed);
        });
    }

    /* Restores state written by writeState. */
    public readState(r: SimReader): void {
        const self = this as any;
        this._simBools().forEach((name) => { self[name] = r.bool(); });
        this._simNumbers().forEach((name) => { self[name] = r.num(); });
        this._simVectors().forEach((name) => {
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
                attack: r.num(), life: r.num(), health: r.num(), passed: r.num() });
        }
        this.onHealthChanged.notifyObservers(this._health);
        this.onAmmoChanged.notifyObservers(this.getAmmo());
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
        return { visible: s.isVisible, x: s.position.x, y: s.position.y, z: s.position.z, cell: s.cellIndex, simFrame: this._animFrame,
            grounded: this._grounded, simX: this._position.x, simY: this._position.y, inHitstun: this._currentAnimation === this._hitAnimation,
            armored: this.hasSuperArmor(), tint: [s.color.r, s.color.g, s.color.b],
            knockback: { x: this._knockbackDirection.x, y: this._knockbackDirection.y },
            projectiles: this._projectiles.map((p) => ({ x: p.position.x, y: p.position.y })), palette: this._palette, sheet: s.manager.name,
            spriteMirrored: s.invertU, managerSprites: s.manager.sprites.length, managerSpriteVisible: s.manager.sprites.indexOf(s) >= 0, size: s.width + "x" + s.height, ...this._kitViewState() };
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

    /* The kit's ammo and a full load, for the HUD; 0 for a kit without a gun. */
    public getAmmo(): number {
        return 0;
    }

    public getMaxAmmo(): number {
        return 0;
    }

    /* Whether the kit is reloading, its reload progress from 0 to 1, and the meter node the HUD pins its dots to. */
    public isReloading(): boolean {
        return false;
    }

    public getReloadFraction(): number {
        return 0;
    }

    public getReloadMeter(): TransformNode | null {
        return null;
    }

    public getMaxHealth(): number {
        return this._maxHealth;
    }
}
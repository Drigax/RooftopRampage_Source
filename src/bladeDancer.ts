import { Scene } from "@babylonjs/core/scene";
import { Color3, Vector3 } from "@babylonjs/core/Maths";
import { TransformNode, Mesh, MeshBuilder } from "@babylonjs/core/Meshes";
import { DeviceSource } from "@babylonjs/core/DeviceInput";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Game } from "./game";
import { Player, Attack, AnimationState, HitEvent, InputButton } from "./player";
import { SimReader } from "./simState";
import { PLAYER_COLORS } from "./effects";

/* Sweep rays, one per active tick, as exact components so the simulation needs no trigonometry. Angles are measured
   from forward, counterclockwise. */
const SWEEPS = {
    /* 1.2 long, -45° to 135° in 22.5° steps. */
    wideArc: [[0.8485, -0.8485], [1.1087, -0.4592], [1.2, 0], [1.1087, 0.4592], [0.8485, 0.8485], [0.4592, 1.1087], [0, 1.2], [-0.4592, 1.1087], [-0.8485, 0.8485]],
    /* 1.1 long, 0° to 100° in 20° steps. */
    finisherUp: [[1.1, 0], [1.0337, 0.3762], [0.8426, 0.7071], [0.55, 0.9526], [0.191, 1.0833], [-0.191, 1.0833]],
    /* 1.0 long, 135° down to -75° in 30° steps. */
    airArc: [[-0.7071, 0.7071], [-0.2588, 0.9659], [0.2588, 0.9659], [0.7071, 0.7071], [0.9659, 0.2588], [0.9659, -0.2588], [0.7071, -0.7071], [0.2588, -0.9659]],
    /* 1.0 long, 0° to 135° in 27° steps. */
    airRisingArc: [[1, 0], [0.891, 0.454], [0.5878, 0.809], [0.1564, 0.9877], [-0.309, 0.9511], [-0.7071, 0.7071]]
};

type Pair = [number, number];

/* How the mannequin draws a move: what swings (the blade, a leg, or the pommel on the scabbard hand), whether the
   windup holds the blade sheathed in the draw position, and whether she crouches. */
interface Look {
    limb: "blade" | "leg" | "pommel";
    sheathedWindup?: boolean;
    crouch?: boolean;
}

/* A move's frame data in ticks, with its hit rays. SWEEP replaces VECTORS with one ray per active tick. */
interface MoveSpec {
    startup: number;
    active: number;
    recovery: number;
    damage: number;
    hitstun: number;
    launch: Pair;
    offsets: Pair[];
    vectors: Pair[];
    sweep?: number[][];
    air?: boolean;
    look: Look;
}

/* Palette colors for the mannequin, indexed by palette. */
export const BLADE_DANCER_PALETTES = [new Color3(0.82, 0.27, 0.42), new Color3(0.25, 0.65, 0.63)];

/* The blade dancer's greybox kit: pommel jabs and kicks, the blade weave, the wide arc anti-air, the spinning lunge,
   air slashes and the plunge, the counter and riposte, the upward slash, the aura slash, the wall plant and the
   descend. She draws as a box mannequin with her active hit rays as lines. Moves and values: Greybox Kits. */
export class BladeDancer extends Player {
    public static readonly RUN_SPEED = 3.3;
    /* Ticks the wall plant holds before she drops. */
    public static readonly PLANT_TICKS = 90;
    public static readonly PLANT_DROP_TICKS = 30;
    /* Ticks of endlag after the descend lands. */
    public static readonly DESCEND_ENDLAG = 4;
    public static readonly UPWARD_SLASH_SPEED = 12;
    public static readonly PLUNGE_SPEED = 10;
    public static readonly AURA_SPEED = 9;
    public static readonly AURA_LIFE = 0.8;
    public static readonly AURA_HEALTH = 1600;
    public static readonly WALL_JUMP = new Vector3(6, 5, 0);
    /* Ticks the wall jump holds its velocity before the fall takes over. */
    public static readonly WALL_JUMP_TICKS = 12;

    protected _jab1 = new Attack();
    protected _jab2 = new Attack();
    protected _frontKick = new Attack();
    protected _risingKnee = new Attack();
    protected _lowKick = new Attack();
    protected _wideArc = new Attack();
    protected _lunge1 = new Attack();
    protected _lunge2 = new Attack();
    protected _starter = new Attack();
    protected _contUp = new Attack();
    protected _contNeutral = new Attack();
    protected _contDown = new Attack();
    protected _finUp = new Attack();
    protected _finNeutral = new Attack();
    protected _finDown = new Attack();
    protected _airKick = new Attack();
    protected _airArc = new Attack();
    protected _airRisingArc = new Attack();
    protected _plunge = new Attack();
    protected _riposte = new Attack();
    protected _upwardSlash = new Attack();
    protected _auraSlash = new Attack();
    protected _plantSlash = new Attack();
    protected _counterAnimation = new AnimationState();
    protected _plungeLandAnimation = new AnimationState();
    protected _plantAnimation = new AnimationState();
    protected _descendAnimation = new AnimationState();
    protected _wallJumpAnimation = new AnimationState();

    /* Simulation state of the kit. */
    protected _prevButtons = 0; /* the buttons held last tick, for presses */
    protected _lightQueued = 0; /* a light press buffered for the next jab or kick of the string */
    protected _weaveQueued = 0; /* the buffered blade weave step's direction plus 2 (1 down, 2 neutral, 3 up), or 0 */
    protected _plantTicks = 0;
    protected _plantDownTicks = 0;
    protected _lastPlantWall = 0; /* the wall planted on this airtime: -1 left, 1 right, 0 none */
    protected _plantAim = 0; /* the plant slash's aim: -1 down, 0 away, 1 up */
    protected _riposteDamage = 0;
    protected _descendFrom = 0; /* the height the descend dropped from, for its flicker */
    protected _auraFired = false;
    protected _upSlashUsed = false;

    /* Presentation. */
    protected _looks = new Map<AnimationState, Look>();
    protected _view: TransformNode;
    protected _parts: { [name: string]: Mesh } = {};
    protected _bladePivot: TransformNode;
    protected _legPivot: TransformNode;
    protected _rayMeshes: Mesh[] = [];
    protected _plantMeterSegments: Mesh[] = [];
    protected _plantMeter: TransformNode;
    protected _aura: Mesh;
    protected _ghosts: { mesh: Mesh, born: number }[] = [];
    protected _viewVisible = false;
    protected _lastViewState: AnimationState | null = null;

    constructor(game: Game, scene: Scene, playerIndex: number, deviceSource: DeviceSource<any>, enabled: boolean = false, useTouchscreen: boolean = false, palette: number = playerIndex) {
        super(game, scene, playerIndex, deviceSource, enabled, useTouchscreen, palette);
        this._init();
    }

    /* Builds MOVE into ATTACK: a cell per tick, so frames count ticks from the move's start. */
    protected _defineMove(attack: Attack, spec: MoveSpec): void {
        const self = this;
        attack.player = this;
        attack.spritePlayer = this._spritePlayer;
        attack.from = 0;
        attack.to = spec.startup + spec.active + spec.recovery - 1;
        attack.speed = 16;
        attack.loop = false;
        attack.canCancelAfter = attack.to;
        attack.startupFrame = 0;
        attack.activeFrame = spec.startup;
        attack.recoveryFrame = spec.startup + spec.active;
        attack.damage = spec.damage;
        attack.hitstun = spec.hitstun;
        attack.launchDirection = new Vector3(spec.launch[0], spec.launch[1], 0);
        attack.hitCastOffsets = spec.offsets.map(([x, y]) => new Vector3(x, y, 0));
        attack.hitCastVectors = (spec.sweep ? [spec.sweep[0] as Pair] : spec.vectors).map(([x, y]) => new Vector3(x, y, 0));
        attack.doesMovement = false;
        attack.start = function () {
            this.playAnimation();
            self._canMove = false;
            self._canTransition = false;
            self._canBeHit = true;
            self._canWallRun = false;
        };
        attack.stop = () => {};
        const sweep = spec.sweep;
        attack.update = () => {
            if (spec.air && this._grounded) {
                this._changeAnimationState(this._idleAnimation);
                return;
            }
            if (sweep) {
                const step = Math.max(0, Math.min(this._animFrame - attack.activeFrame, sweep.length - 1));
                attack.hitCastVectors = [new Vector3(sweep[step][0], sweep[step][1], 0)];
            }
        };
        attack.onAnimationEnd = () => this._endMove();
        this._looks.set(attack, spec.look);
    }

    /* Back to idle on the ground, the fall in the air. */
    protected _endMove(): void {
        this._changeAnimationState(this._grounded ? this._idleAnimation : this._fallAnimation);
    }

    /* A state that holds the player for TICKS ticks, then calls END. */
    protected _defineTimed(state: AnimationState, ticks: number, end: () => void, canBeHit = true): void {
        const self = this;
        state.player = this;
        state.spritePlayer = this._spritePlayer;
        state.from = 0;
        state.to = ticks - 1;
        state.speed = 16;
        state.loop = false;
        state.canCancelAfter = state.to;
        state.start = function () {
            this.playAnimation();
            self._canMove = false;
            self._canTransition = false;
            self._canBeHit = canBeHit;
            self._canWallRun = false;
        };
        state.stop = () => {};
        state.onAnimationEnd = end;
    }

    protected _setupKit(): void {
        this._moveSpeed = BladeDancer.RUN_SPEED;
        const ticks = (n: number) => n / 60;
        const chest: Pair[] = [[0, 0.55]];
        this._defineMove(this._jab1, { startup: 3, active: 3, recovery: 7, damage: 400, hitstun: 0.15, launch: [1, 0], offsets: chest, vectors: [[0.5, 0]], look: { limb: "pommel" } });
        this._defineMove(this._jab2, { startup: 3, active: 3, recovery: 8, damage: 400, hitstun: 0.15, launch: [1, 0], offsets: chest, vectors: [[0.5, 0]], look: { limb: "pommel" } });
        this._defineMove(this._frontKick, { startup: 5, active: 3, recovery: 14, damage: 900, hitstun: 0.3, launch: [8, 2], offsets: [[0, 0.4]], vectors: [[0.7, 0]], look: { limb: "leg" } });
        this._defineMove(this._risingKnee, { startup: 5, active: 4, recovery: 12, damage: 800, hitstun: 0.3, launch: [2, 7], offsets: [[0, 0.6]], vectors: [[0.35, 0.5], [0.1, 0.6]], look: { limb: "leg" } });
        this._defineMove(this._lowKick, { startup: 4, active: 3, recovery: 10, damage: 500, hitstun: 0.2, launch: [3, 0], offsets: [[0, 0.1]], vectors: [[0.7, 0]], look: { limb: "leg", crouch: true } });
        this._defineMove(this._wideArc, { startup: 16, active: 9, recovery: 28, damage: 1200, hitstun: 0.4, launch: [3, 6], offsets: [[0, 0.5]], vectors: [], sweep: SWEEPS.wideArc, look: { limb: "blade", sheathedWindup: true } });
        this._defineMove(this._lunge1, { startup: 9, active: 7, recovery: 0, damage: 600, hitstun: 0.3, launch: [4, 0], offsets: [[0, 0.2]], vectors: [[1, 0], [-0.7, 0]], look: { limb: "blade", crouch: true } });
        this._defineMove(this._lunge2, { startup: 0, active: 7, recovery: 18, damage: 900, hitstun: 0.4, launch: [6, 4], offsets: [[0, 0.2]], vectors: [[1, 0], [-0.7, 0]], look: { limb: "blade", crouch: true } });
        this._defineMove(this._starter, { startup: 6, active: 4, recovery: 16, damage: 800, hitstun: ticks(13), launch: [1.5, 0], offsets: chest, vectors: [[0.95, 0.15], [0.95, -0.15]], look: { limb: "blade" } });
        this._defineMove(this._contUp, { startup: 6, active: 4, recovery: 16, damage: 700, hitstun: ticks(15), launch: [1, 3], offsets: [[0, 0.6]], vectors: [[0.5, 0.5], [0.2, 0.7]], look: { limb: "blade" } });
        this._defineMove(this._contNeutral, { startup: 6, active: 4, recovery: 16, damage: 800, hitstun: ticks(15), launch: [1.5, 0], offsets: chest, vectors: [[1, 0.2], [1, -0.2]], look: { limb: "blade" } });
        this._defineMove(this._contDown, { startup: 6, active: 4, recovery: 16, damage: 700, hitstun: ticks(15), launch: [2, 0], offsets: [[0, 0.15]], vectors: [[1.3, 0]], look: { limb: "blade", crouch: true } });
        this._defineMove(this._finUp, { startup: 8, active: 6, recovery: 22, damage: 1400, hitstun: 0.5, launch: [2, 8], offsets: chest, vectors: [], sweep: SWEEPS.finisherUp, look: { limb: "blade" } });
        this._defineMove(this._finNeutral, { startup: 8, active: 5, recovery: 22, damage: 1500, hitstun: 0.5, launch: [12, 5], offsets: chest, vectors: [[1.3, 0.35], [1.3, 0], [1.3, -0.35]], look: { limb: "blade" } });
        this._defineMove(this._finDown, { startup: 8, active: 5, recovery: 22, damage: 1300, hitstun: 0.5, launch: [9, 2], offsets: [[0, 0.15]], vectors: [[1.6, 0], [1.5, 0.3]], look: { limb: "blade", crouch: true } });
        this._defineMove(this._airKick, { startup: 4, active: 6, recovery: 8, damage: 700, hitstun: 0.25, launch: [6, 2], offsets: [[0, 0.4]], vectors: [[0.6, -0.2]], air: true, look: { limb: "leg" } });
        this._defineMove(this._airArc, { startup: 6, active: 8, recovery: 12, damage: 1000, hitstun: 0.3, launch: [6, 4], offsets: [[0, 0.5]], vectors: [], sweep: SWEEPS.airArc, air: true, look: { limb: "blade" } });
        this._defineMove(this._airRisingArc, { startup: 6, active: 6, recovery: 12, damage: 1100, hitstun: 0.3, launch: [2, 9], offsets: [[0, 0.5]], vectors: [], sweep: SWEEPS.airRisingArc, air: true, look: { limb: "blade" } });
        this._defineMove(this._riposte, { startup: 2, active: 4, recovery: 16, damage: 1200, hitstun: 0.4, launch: [10, 6], offsets: chest, vectors: [[1.1, 0.2], [1.1, -0.2]], look: { limb: "blade" } });
        this._defineMove(this._plantSlash, { startup: 3, active: 12, recovery: 8, damage: 1300, hitstun: 0.35, launch: [8, 5], offsets: [[0, 0.5]], vectors: [[1, 0]], look: { limb: "blade" } });
        this._defineMove(this._upwardSlash, { startup: 5, active: 16, recovery: 1, damage: 1300, hitstun: 0.35, launch: [3, 10], offsets: [[0, 0.5]], vectors: [[0.5, 1]], look: { limb: "blade", sheathedWindup: true } });
        this._defineMove(this._auraSlash, { startup: 16, active: 1, recovery: 30, damage: 1100, hitstun: 0.3, launch: [8, 3], offsets: [[0.4, 0.55]], vectors: [[1, 0]], look: { limb: "blade", sheathedWindup: true } });
        /* The plunge: hangs for its startup, then falls blade-first until it lands. */
        this._defineMove(this._plunge, { startup: 8, active: 10000, recovery: 0, damage: 1400, hitstun: 0.35, launch: [4, -12], offsets: [[0, 0.3]], vectors: [[0.2, -0.8]], look: { limb: "blade" } });

        /* The light string: a light press during a jab buffers the next jab or kick, which starts when it ends. */
        this._jab1.onAnimationEnd = () => this._lightQueued ? this._changeAnimationState(this._jab2) : this._endMove();
        this._jab2.onAnimationEnd = () => this._lightQueued ? this._changeAnimationState(this._frontKick) : this._endMove();
        const self = this;
        [this._jab1, this._jab2].forEach((jab) => {
            const start = jab.start;
            jab.start = function () { start.call(this); self._lightQueued = 0; };
        });
        const starterStart = this._starter.start;
        this._starter.start = function () { starterStart.call(this); self._weaveQueued = 0; };

        /* The spinning lunge: two halves, each hitting once, moving 2 units forward over the active ticks. */
        this._lunge1.onAnimationEnd = () => this._changeAnimationState(this._lunge2);
        [this._lunge1, this._lunge2].forEach((half) => {
            half.doesMovement = true;
            half.doMovement = () => {
                const active = this._animFrame >= half.activeFrame && this._animFrame < half.recoveryFrame;
                this._velocity.copyFromFloats(active ? (this._flipped ? -1 : 1) * 2 / (14 / 60) : 0, this._grounded ? 0 : this._velocity.y, 0);
                this._position.addInPlace(this._velocity.scale(this._deltaTime));
            };
        });

        /* The neutral finisher lunges 0.8 forward over its active ticks. */
        this._finNeutral.doesMovement = true;
        this._finNeutral.doMovement = () => {
            const active = this._animFrame >= this._finNeutral.activeFrame && this._animFrame < this._finNeutral.recoveryFrame;
            this._velocity.copyFromFloats(active ? (this._flipped ? -1 : 1) * 0.8 / (5 / 60) : 0, this._grounded ? 0 : this._velocity.y, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        };

        /* The riposte's damage is simulation state, set when the counter catches a hit. She cannot be hit until its
           recovery, so the countered attack's later active ticks pass through her. */
        const riposteStart = this._riposte.start;
        this._riposte.start = function () {
            riposteStart.call(this);
            self._canBeHit = false;
        };
        const riposteUpdate = this._riposte.update;
        this._riposte.update = () => {
            this._riposte.damage = this._riposteDamage;
            this._canBeHit = this._animFrame >= this._riposte.recoveryFrame;
            riposteUpdate();
        };

        /* The plunge hangs, then falls at PLUNGE_SPEED, and lands into 14 ticks of recovery. */
        this._plunge.doesMovement = true;
        this._plunge.doMovement = () => {
            this._velocity.copyFromFloats(0, this._animFrame >= this._plunge.activeFrame ? -BladeDancer.PLUNGE_SPEED : 0, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        };
        this._plunge.update = () => {
            if (this._grounded && this._animFrame >= this._plunge.activeFrame) {
                this._changeAnimationState(this._plungeLandAnimation);
            }
        };
        this._defineTimed(this._plungeLandAnimation, 14, () => this._changeAnimationState(this._idleAnimation));
        this._looks.set(this._plungeLandAnimation, { limb: "blade", crouch: true });

        /* The upward slash rises 3.2 units over its 16 active ticks and leaves her without heavy attacks until she lands. */
        this._upwardSlash.doesMovement = true;
        this._upwardSlash.doMovement = () => {
            const active = this._animFrame >= this._upwardSlash.activeFrame && this._animFrame < this._upwardSlash.recoveryFrame;
            this._velocity.copyFromFloats(0, active ? BladeDancer.UPWARD_SLASH_SPEED : 0, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        };
        const upStart = this._upwardSlash.start;
        this._upwardSlash.start = function () {
            upStart.call(this);
            const self = this.player as BladeDancer;
            self._upSlashUsed = true;
        };
        this._upwardSlash.onAnimationEnd = () => this._changeAnimationState(this._fallAnimation);

        /* The aura slash fires its crescent on its first active tick. */
        this._auraSlash.projectile = true;
        this._auraSlash.projectileSize = new Vector3(0.2, 0.8, 0.1);
        this._auraSlash.projectileHealth = BladeDancer.AURA_HEALTH;
        this._auraSlash.shrugsWeakerProjectiles = true;
        const auraStart = this._auraSlash.start;
        this._auraSlash.start = function () {
            auraStart.call(this);
            (this.player as BladeDancer)._auraFired = false;
        };
        this._auraSlash.update = () => {
            if (!this._auraFired && this._animFrame >= this._auraSlash.activeFrame) {
                this._auraFired = true;
                this._spawnProjectile(this._auraSlash, this._auraSlash.hitCastOffsets[0], this._auraSlash.hitCastVectors[0], BladeDancer.AURA_SPEED, BladeDancer.AURA_LIFE);
            }
        };

        /* The counter: 4 ticks of startup, a 14-tick window, and 22 ticks of recovery when nothing lands. */
        this._defineTimed(this._counterAnimation, 40, () => this._endMove());
        this._looks.set(this._counterAnimation, { limb: "blade", sheathedWindup: true });

        /* The wall plant holds her in place, facing away from the wall in _lastPlantWall, for up to PLANT_TICKS. */
        this._defineTimed(this._plantAnimation, 10000, () => {});
        const plantStart = this._plantAnimation.start;
        this._plantAnimation.start = function () {
            plantStart.call(this);
            const self = this.player as BladeDancer;
            self._plantTicks = 0;
            self._plantDownTicks = 0;
            self._flipped = self._lastPlantWall > 0;
            self._jumpSpeedCurrent = 0;
        };
        this._plantAnimation.update = () => {
            this._plantTicks++;
            if (this._plantTicks >= BladeDancer.PLANT_TICKS) {
                this._changeAnimationState(this._fallAnimation);
            }
        };
        this._plantAnimation.doesMovement = true;
        this._plantAnimation.doMovement = () => {
            this._velocity.setAll(0);
        };
        this._looks.set(this._plantAnimation, { limb: "blade" });

        /* The plant slash travels 2 units along its aim over its 12 active ticks; aimed down, it stays active and travelling
           until she lands, then goes into its recovery. */
        this._plantSlash.doesMovement = true;
        this._plantSlash.doMovement = () => {
            const active = this._animFrame >= this._plantSlash.activeFrame && this._animFrame < this._plantSlash.recoveryFrame;
            const aim = this._aimVector();
            const speed = active ? 2 / (12 / 60) : 0;
            this._velocity.copyFromFloats((this._flipped ? -aim.x : aim.x) * speed, aim.y * speed, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        };
        this._plantSlash.update = () => {
            const slash = this._plantSlash;
            if (this._plantAim < 0 && this._animFrame >= slash.activeFrame) {
                if (this._grounded && this._animFrame < slash.recoveryFrame) {
                    this._animFrame = slash.recoveryFrame;
                } else if (!this._grounded && this._animFrame >= slash.recoveryFrame) {
                    this._animFrame = slash.recoveryFrame - 1;
                }
            }
            const aim = this._aimVector();
            this._plantSlash.hitCastVectors = [aim];
            this._plantSlash.launchDirection = new Vector3(8, this._plantAim < 0 ? -5 : 5, 0);
        };

        /* The wall jump leaps away from the wall at WALL_JUMP for WALL_JUMP_TICKS, then falls. */
        this._defineTimed(this._wallJumpAnimation, BladeDancer.WALL_JUMP_TICKS, () => this._changeAnimationState(this._fallAnimation));
        this._wallJumpAnimation.doesMovement = true;
        this._wallJumpAnimation.doMovement = () => {
            this._velocity.copyFromFloats((this._flipped ? -1 : 1) * BladeDancer.WALL_JUMP.x, BladeDancer.WALL_JUMP.y, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        };
        this._looks.set(this._wallJumpAnimation, { limb: "blade" });

        /* The descend lands at once, then holds for its endlag. */
        /* One frame more than the endlag: the landing tick shows the descend's first frame. */
        this._defineTimed(this._descendAnimation, BladeDancer.DESCEND_ENDLAG + 1, () => this._changeAnimationState(this._idleAnimation));
        const descendStart = this._descendAnimation.start;
        this._descendAnimation.start = function () {
            descendStart.call(this);
            const self = this.player as BladeDancer;
            self._descendFrom = self._position.y;
            self._position.y = self._game.playerMinPosition.y;
            self._velocity.setAll(0);
            self._jumpSpeedCurrent = 0;
            Player._playSound(Player._dashSound);
        };
        this._descendAnimation.stop = () => {
            this._dashCooldownTimerElapsed = this._dashCooldownTimer;
        };
        this._looks.set(this._descendAnimation, { limb: "blade", crouch: true });

        /* Her dash can be hit. */
        const dashStart = this._dashAnimation.start;
        this._dashAnimation.start = function () {
            dashStart.call(this);
            (this.player as BladeDancer)._canBeHit = true;
        };

        this._spritePlayer.isVisible = false;
        this._buildView();
    }

    /* The plant slash's aim as a unit-length forward-facing vector of 1.0. */
    protected _aimVector(): Vector3 {
        return this._plantAim > 0 ? new Vector3(0.7071, 0.7071, 0) : this._plantAim < 0 ? new Vector3(0.7071, -0.7071, 0) : new Vector3(1, 0, 0);
    }

    protected _buttons(): number {
        return (this._jumpInput ? InputButton.Jump : 0) | (this._dashInput ? InputButton.Dash : 0) | (this._lightAttackInput ? InputButton.Light : 0)
            | (this._mediumInput ? InputButton.Medium : 0) | (this._heavyInput ? InputButton.Heavy : 0);
    }

    /* Whether BUTTON went down this tick. */
    protected _pressed(button: InputButton): boolean {
        return (this._buttons() & button) !== 0 && (this._prevButtons & button) === 0;
    }

    /* The wall she is touching and holding the stick toward, whichever way she faces: -1 left, 1 right, 0 neither. Touching
       is the same reach as the engine's wall check, its ray offset plus its length from her position. */
    protected _wallHeld(): number {
        const reach = this._wallRaycastOffset.x + this._wallRaycastLength;
        if (this._moveInput.x < 0 && this._position.x - this._game.playerMinPosition.x <= reach) return -1;
        if (this._moveInput.x > 0 && this._game.playerMaxPosition.x - this._position.x <= reach) return 1;
        return 0;
    }

    /* -1 down, 0 neutral, 1 up, from the stick. */
    protected _stickY(): number {
        return this._moveInput.y > 0 ? 1 : this._moveInput.y < 0 ? -1 : 0;
    }

    public step(input?: any): void {
        super.step(input);
        /* The upward slash's startup ticks on the ground do not count as landing. */
        if (this._grounded && this._currentAnimation !== this._upwardSlash) {
            this._lastPlantWall = 0;
            this._upSlashUsed = false;
        }
        this._prevButtons = this._buttons();
    }

    /* Runs every tick the player is not dead or in hitstun: the light string's and the blade weave's buffered presses,
       and the wall plant's options. */
    protected _kitPreemptTransition(): boolean {
        const state = this._currentAnimation;
        const frame = this._animFrame;
        if ((state === this._jab1 || state === this._jab2) && this._pressed(InputButton.Light) && frame >= (state as Attack).activeFrame) {
            this._lightQueued = 1;
        }
        const step = state === this._starter ? 0 : (state === this._contUp || state === this._contNeutral || state === this._contDown) ? 1 : -1;
        if (step >= 0) {
            const attack = state as Attack;
            if (this._pressed(InputButton.Medium) && frame >= attack.activeFrame && !this._weaveQueued) {
                this._weaveQueued = this._stickY() + 2;
            }
            if (this._weaveQueued && frame >= attack.recoveryFrame) {
                const up = this._weaveQueued === 3, down = this._weaveQueued === 1;
                this._weaveQueued = 0;
                this._changeAnimationState(step === 0
                    ? (up ? this._contUp : down ? this._contDown : this._contNeutral)
                    : (up ? this._finUp : down ? this._finDown : this._finNeutral));
                return true;
            }
        }
        if (state === this._plantAnimation) {
            /* She faces away from the wall, so pressing forward is away from it. */
            this._plantDownTicks = this._moveInput.y < 0 ? this._plantDownTicks + 1 : 0;
            if (this._dashInput && this._moveInput.y < 0 && this._dashCooldownTimerElapsed <= 0) {
                this._changeAnimationState(this._descendAnimation);
            } else if (this._dashInput && this._isPressingForward() && this._dashCooldownTimerElapsed <= 0) {
                this._changeAnimationState(this._dashAnimation);
            } else if (this._pressed(InputButton.Light) || this._pressed(InputButton.Medium)) {
                this._plantAim = this._stickY();
                this._changeAnimationState(this._plantSlash);
            } else if (this._pressed(InputButton.Jump)) {
                this._changeAnimationState(this._wallJumpAnimation);
            } else if (this._isPressingForward() || this._plantDownTicks >= BladeDancer.PLANT_DROP_TICKS) {
                this._changeAnimationState(this._fallAnimation);
            }
            return true;
        }
        return false;
    }

    protected _kitTransition(): boolean {
        const y = this._stickY();
        const air = !this._grounded;
        if (air && this._dashInput && this._moveInput.y < 0 && this._dashCooldownTimerElapsed <= 0) {
            this._changeAnimationState(this._descendAnimation);
        } else if (air && this._canWallRun && this._wallHeld() !== 0 && this._wallHeld() !== this._lastPlantWall) {
            this._lastPlantWall = this._wallHeld();
            this._changeAnimationState(this._plantAnimation);
        } else if (this._lightAttackInput) {
            this._changeAnimationState(air ? this._airKick : y > 0 ? this._risingKnee : y < 0 ? this._lowKick : this._jab1);
        } else if (this._mediumInput) {
            this._changeAnimationState(air ? (y > 0 ? this._airRisingArc : y < 0 ? this._plunge : this._airArc)
                : (y > 0 ? this._wideArc : y < 0 ? this._lunge1 : this._starter));
        } else if (this._heavyInput && !(air && this._upSlashUsed)) {
            if (y > 0) {
                this._changeAnimationState(this._upwardSlash);
            } else if (y < 0) {
                if (this._projectiles.length > 0) return false;
                this._changeAnimationState(this._auraSlash);
            } else {
                this._changeAnimationState(this._counterAnimation);
            }
        } else {
            return false;
        }
        return true;
    }

    /* The counter window catches any hit but the getup attack; the wide arc shrugs off attacks from an airborne
       attacker until its recovery. */
    protected _interceptHit(hit: HitEvent): boolean {
        const state = this._currentAnimation;
        if (state === this._counterAnimation && this._animFrame >= 4 && this._animFrame < 18 && !hit.attack.ignoresInvulnerability) {
            this._riposteDamage = Math.max(1200, Math.round(hit.attack.damage * 1.5));
            const attacker = hit.hitPlayer;
            if (!hit.attack.projectile && (attacker.getPosition().x < this._position.x) !== this._flipped) {
                this._flip();
            }
            this._changeAnimationState(this._riposte);
            this._riposte.damage = this._riposteDamage;
            if (!hit.attack.projectile) {
                /* A melee attacker always takes the riposte. */
                this._riposte.playersHit = [attacker];
                this._game.reportHit(<HitEvent>{ hitPlayer: this, hurtPlayer: attacker, attack: this._riposte,
                    launchVector: this._faced(this._riposte.launchDirection, new Vector3()) });
            }
            return true;
        }
        if (state === this._wideArc && this._animFrame < this._wideArc.recoveryFrame && !hit.attack.projectile && !hit.hitPlayer.isGrounded()) {
            return true;
        }
        return false;
    }

    protected _hurtboxHeight(): number {
        const state = this._currentAnimation;
        const low = state === this._contDown || state === this._finDown
            || ((state === this._lunge1 || state === this._lunge2) && this._animFrame < (state as Attack).recoveryFrame);
        return low ? 0.6 : 1;
    }

    public readState(r: SimReader): void {
        super.readState(r);
        this._riposte.damage = this._riposteDamage;
    }

    protected _simBools(): string[] {
        return [...super._simBools(), "_auraFired", "_upSlashUsed"];
    }

    protected _simNumbers(): string[] {
        return [...super._simNumbers(), "_prevButtons", "_lightQueued", "_weaveQueued", "_plantTicks", "_plantDownTicks", "_lastPlantWall", "_plantAim",
            "_riposteDamage", "_descendFrom"];
    }

    protected _animationTable(): AnimationState[] {
        return [...super._animationTable(), this._counterAnimation, this._plungeLandAnimation, this._plantAnimation, this._descendAnimation,
            this._wallJumpAnimation];
    }

    public attackTable(): Attack[] {
        return [...super.attackTable(), this._jab1, this._jab2, this._frontKick, this._risingKnee, this._lowKick, this._wideArc,
            this._lunge1, this._lunge2, this._starter, this._contUp, this._contNeutral, this._contDown, this._finUp, this._finNeutral,
            this._finDown, this._airKick, this._airArc, this._airRisingArc, this._plunge, this._riposte, this._upwardSlash,
            this._auraSlash, this._plantSlash];
    }

    protected _kitViewState(): object {
        const state = this._currentAnimation;
        const names: [AnimationState, string][] = [[this._counterAnimation, "counter"], [this._plantAnimation, "plant"],
            [this._descendAnimation, "descend"], [this._wallJumpAnimation, "wallJump"], [this._riposte, "riposte"], [this._starter, "starter"], [this._contUp, "contUp"],
            [this._contNeutral, "contNeutral"], [this._contDown, "contDown"], [this._finUp, "finUp"], [this._finNeutral, "finNeutral"],
            [this._finDown, "finDown"], [this._wideArc, "wideArc"], [this._lunge1, "lunge"], [this._lunge2, "lunge"],
            [this._auraSlash, "auraSlash"], [this._upwardSlash, "upwardSlash"], [this._plantSlash, "plantSlash"], [this._plunge, "plunge"],
            [this._dashAnimation, "dash"], [this._airKick, "airKick"], [this._airArc, "airArc"], [this._airRisingArc, "airRisingArc"]];
        const name = names.find(([s]) => s === state)?.[1] ?? null;
        return { kit: "bladeDancer", move: name, canBeHit: this._canBeHit, plantTicks: this._plantTicks, hurtbox: this._hurtboxHeight(),
            visible: this._viewVisible, rayLines: this._rayMeshes.filter((m) => m.isVisible).length };
    }

    /* ---------- Box mannequin view ---------- */

    protected _material(name: string, color: Color3, alpha = 1): StandardMaterial {
        const material = new StandardMaterial(name, this._scene);
        material.disableLighting = true;
        material.emissiveColor = color;
        material.alpha = alpha;
        material.backFaceCulling = false;
        return material;
    }

    protected _box(name: string, w: number, h: number, parent: TransformNode, color: Color3, alpha = 1): Mesh {
        const mesh = MeshBuilder.CreateBox(this.getName() + "_" + name, { width: w, height: h, depth: 0.12 }, this._scene);
        mesh.material = this._material(mesh.name + "Material", color, alpha);
        mesh.isPickable = false;
        mesh.layerMask = Game.DEFAULT_LAYER;
        mesh.parent = parent;
        this._parts[name] = mesh;
        return mesh;
    }

    protected _paletteColor(): Color3 {
        return BLADE_DANCER_PALETTES[this._palette] || BLADE_DANCER_PALETTES[0];
    }

    protected _buildView(): void {
        const color = this._paletteColor();
        this._view = new TransformNode(this.getName() + "_Mannequin", this._scene);
        this._box("legBack", 0.12, 0.35, this._view, color.scale(0.6)).position.set(-0.07, 0.175, 0.02);
        this._legPivot = new TransformNode(this.getName() + "_LegPivot", this._scene);
        this._legPivot.parent = this._view;
        this._legPivot.position.set(0.07, 0.35, -0.02);
        this._box("legFront", 0.12, 0.35, this._legPivot, color.scale(0.75)).position.set(0, -0.175, 0);
        this._box("torso", 0.36, 0.45, this._view, color).position.set(0, 0.575, 0);
        this._box("head", 0.18, 0.16, this._view, Color3.Lerp(color, Color3.White(), 0.5)).position.set(0, 0.9, 0);
        this._box("scabbard", 0.5, 0.05, this._view, new Color3(0.15, 0.12, 0.1)).position.set(-0.05, 0.45, -0.1);
        this._parts.scabbard.rotation.z = 0.35;
        this._bladePivot = new TransformNode(this.getName() + "_BladePivot", this._scene);
        this._bladePivot.parent = this._view;
        this._bladePivot.position.set(0.12, 0.55, -0.12);
        this._box("blade", 0.8, 0.035, this._bladePivot, new Color3(0.85, 0.88, 0.92)).position.set(0.4, 0, 0);
        this._aura = MeshBuilder.CreateDisc(this.getName() + "_Aura", { radius: 0.6, tessellation: 24 }, this._scene);
        this._aura.material = this._material(this._aura.name + "Material", Color3.Lerp(color, Color3.White(), 0.6), 0.35);
        this._aura.parent = this._view;
        this._aura.position.set(0, 0.5, 0.15);
        this._aura.isPickable = false;
        this._aura.layerMask = Game.DEFAULT_LAYER;
        this._plantMeter = new TransformNode(this.getName() + "_PlantMeter", this._scene);
        const meterColor = Color3.Lerp(PLAYER_COLORS[this._playerIndex] || PLAYER_COLORS[0], Color3.White(), 0.4);
        for (let i = 0; i < 24; i++) {
            const angle = Math.PI / 2 - (i + 0.5) / 24 * Math.PI * 2;
            const segment = MeshBuilder.CreatePlane(this._plantMeter.name + "_" + i, { width: 0.045, height: 0.07 }, this._scene);
            segment.material = this._material(segment.name + "Material", meterColor);
            segment.isPickable = false;
            segment.layerMask = Game.DEFAULT_LAYER;
            segment.parent = this._plantMeter;
            segment.position.set(Math.cos(angle) * 0.16, Math.sin(angle) * 0.16, 0);
            segment.rotation.z = angle - Math.PI / 2;
            this._plantMeterSegments.push(segment);
        }
        this._view.setEnabled(false);
        this._plantMeter.setEnabled(false);
    }

    public setVisible(visible: boolean): void {
        this._viewVisible = visible;
        this._spritePlayer.isVisible = false;
        this._view?.setEnabled(visible);
        if (!visible) {
            this._rayMeshes.forEach((m) => m.isVisible = false);
            this._plantMeter?.setEnabled(false);
        }
    }

    public setPalette(palette: number): void {
        if (palette === this._palette) {
            return;
        }
        this._palette = palette;
        const color = this._paletteColor();
        const tint = (name: string, c: Color3) => (this._parts[name].material as StandardMaterial).emissiveColor = c;
        tint("torso", color);
        tint("legBack", color.scale(0.6));
        tint("legFront", color.scale(0.75));
        tint("head", Color3.Lerp(color, Color3.White(), 0.5));
        (this._aura.material as StandardMaterial).emissiveColor = Color3.Lerp(color, Color3.White(), 0.6);
    }

    public getViewState() {
        return Object.assign(super.getViewState(), { visible: this._viewVisible });
    }

    /* Poses the mannequin from the simulation: the state, the tick into it and the facing. */
    protected _syncKitView(): void {
        if (!this._view) {
            return;
        }
        const state = this._currentAnimation;
        const shown = this._viewVisible;
        this._view.setEnabled(shown);
        if (!shown) {
            return;
        }
        if (state !== this._lastViewState && state === this._descendAnimation) {
            this._spawnDescendGhosts();
        }
        this._lastViewState = state;
        this._view.position.copyFrom(this._position);
        this._view.scaling.x = this._flipped ? -1 : 1;
        this._view.rotation.z = 0;
        const look = this._looks.get(state);
        const attack = state instanceof Attack ? state : null;
        const frame = this._animFrame;
        const windup = attack ? frame < attack.activeFrame : state === this._counterAnimation;
        const active = attack ? frame >= attack.activeFrame && frame < attack.recoveryFrame : false;
        const crouch = !!look?.crouch || this._hurtboxHeight() < 1;
        const torso = this._parts.torso, head = this._parts.head;
        torso.scaling.y = crouch ? 0.6 : 1;
        torso.position.y = crouch ? 0.44 : 0.575;
        head.position.y = crouch ? 0.65 : 0.9;
        torso.rotation.z = attack && windup ? -0.25 : 0;
        this._legPivot.rotation.z = 0;
        this._parts.legBack.scaling.y = this._parts.legFront.scaling.y = crouch ? 0.6 : 1;

        /* The blade: sheathed along the scabbard at rest and in a sheathed windup, otherwise along the move's first ray. */
        let bladeAngle = 3.5;
        let sheathed = true;
        if (attack && look?.limb === "blade" && !(windup && look.sheathedWindup)) {
            const v = attack.hitCastVectors[0];
            bladeAngle = Math.atan2(v.y, v.x);
            sheathed = false;
            if (windup) bladeAngle = Math.PI - 0.4;
        } else if (attack && look?.limb === "leg" && !windup) {
            const v = attack.hitCastVectors[0];
            this._legPivot.rotation.z = Math.atan2(v.y, v.x) + Math.PI / 2;
        }
        if (state === this._plantAnimation) {
            bladeAngle = Math.PI;
            sheathed = false;
        }
        this._bladePivot.rotation.z = bladeAngle;
        this._bladePivot.position.set(sheathed ? -0.05 : 0.12, sheathed ? 0.45 : (crouch ? 0.45 : 0.6), -0.12);
        this._parts.blade.scaling.x = sheathed ? 0.6 : 1;

        if (state === this._hitAnimation) this._view.rotation.z = 0.35;
        if (state === this._dieAnimation) this._view.rotation.z = 1.4;

        /* The aura gathers through the aura slash's startup. */
        const auraOn = state === this._auraSlash && windup;
        this._aura.setEnabled(auraOn);
        if (auraOn) {
            const s = 0.3 + 0.7 * frame / this._auraSlash.activeFrame;
            this._aura.scaling.set(s, s, 1);
        }

        this._syncRayLines(attack, active);
        this._syncPlantMeter(state === this._plantAnimation);
        this._syncGhosts();
    }

    /* Draws each of the attack's rays as a line in the player's color while its hit window is open. */
    protected _syncRayLines(attack: Attack | null, active: boolean): void {
        const rays = attack && active && !attack.projectile ? attack.hitCastVectors : [];
        while (this._rayMeshes.length < rays.length) {
            const mesh = MeshBuilder.CreateBox(this.getName() + "_Ray" + this._rayMeshes.length, { width: 1, height: 0.025, depth: 0.02 }, this._scene);
            mesh.material = this._material(mesh.name + "Material", Color3.Lerp(PLAYER_COLORS[this._playerIndex] || PLAYER_COLORS[0], Color3.White(), 0.3), 0.85);
            mesh.isPickable = false;
            mesh.layerMask = Game.DEFAULT_LAYER;
            this._rayMeshes.push(mesh);
        }
        this._rayMeshes.forEach((mesh, i) => {
            mesh.isVisible = i < rays.length;
            if (!mesh.isVisible) return;
            const offset = this._faced(attack.hitCastOffsets[Math.min(i, attack.hitCastOffsets.length - 1)], new Vector3()).addInPlace(this._position);
            const v = this._faced(rays[i], new Vector3());
            const length = Math.sqrt(v.x * v.x + v.y * v.y);
            mesh.position.set(offset.x + v.x / 2, offset.y + v.y / 2, -0.3);
            mesh.scaling.x = length;
            mesh.rotation.z = Math.atan2(v.y, v.x);
        });
    }

    /* The plant meter drains counterclockwise over the plant's time limit. */
    protected _syncPlantMeter(planted: boolean): void {
        this._plantMeter.setEnabled(planted);
        if (!planted) return;
        this._plantMeter.position.copyFrom(this._position).addInPlaceFromFloats(0, 1.15, -0.3);
        const left = Math.ceil((1 - this._plantTicks / BladeDancer.PLANT_TICKS) * this._plantMeterSegments.length);
        this._plantMeterSegments.forEach((segment, i) => segment.visibility = i < left ? 1 : 0.15);
    }

    /* Afterimages strobing between the descend's start height and the floor. */
    protected _spawnDescendGhosts(): void {
        const color = Color3.Lerp(this._paletteColor(), Color3.White(), 0.5);
        const floor = this._game.playerMinPosition.y;
        for (let i = 0; i < 3; i++) {
            const mesh = MeshBuilder.CreateBox(this.getName() + "_Ghost", { width: 0.36, height: 0.9, depth: 0.05 }, this._scene);
            mesh.material = this._material(mesh.name + "Material", color, 0.6);
            mesh.isPickable = false;
            mesh.layerMask = Game.DEFAULT_LAYER;
            mesh.position.set(this._position.x, floor + (this._descendFrom - floor) * (i + 1) / 3 + 0.45, 0.05);
            this._ghosts.push({ mesh, born: performance.now() + i * 30 });
        }
    }

    protected _syncGhosts(): void {
        const now = performance.now();
        this._ghosts = this._ghosts.filter((ghost) => {
            const age = (now - ghost.born) / 200;
            if (age >= 1) {
                ghost.mesh.dispose(false, true);
                return false;
            }
            ghost.mesh.visibility = age < 0 ? 0 : Math.floor(now / 33) % 2 ? 0.7 * (1 - age) : 0.2 * (1 - age);
            return true;
        });
    }

    protected _disposeKitView(): void {
        Object.values(this._parts).forEach((mesh) => mesh.dispose(false, true));
        this._parts = {};
        this._rayMeshes.forEach((mesh) => mesh.dispose(false, true));
        this._rayMeshes = [];
        this._plantMeterSegments.forEach((mesh) => mesh.dispose(false, true));
        this._plantMeterSegments = [];
        this._ghosts.forEach((ghost) => ghost.mesh.dispose(false, true));
        this._ghosts = [];
        this._aura?.dispose(false, true);
        this._bladePivot?.dispose();
        this._legPivot?.dispose();
        this._plantMeter?.dispose();
        this._view?.dispose();
    }
}

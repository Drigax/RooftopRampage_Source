import { Scene } from "@babylonjs/core/scene";
import { Color3, Vector3 } from "@babylonjs/core/Maths";
import { TransformNode } from "@babylonjs/core/Meshes";
import { DeviceSource } from "@babylonjs/core/DeviceInput";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Game } from "./game";
import { Player, Attack, AnimationState, InputButton } from "./player";
import { GreyboxPlayer } from "./greybox";
import { PLAYER_COLORS } from "./effects";

/* How the mannequin draws a move: what strikes (the bow, a leg, or the bow drawn to shoot), and whether she crouches. */
interface Look {
    limb: "bow" | "leg" | "draw";
    crouch?: boolean;
}

/* One charge level of her arrow: its damage and flight. */
interface ArrowLevel {
    attack: Attack;
    speed: number;
}

/* Palette colors for the mannequin, indexed by palette. */
export const BOWYER_PALETTES = [new Color3(0.36, 0.62, 0.3), new Color3(0.62, 0.45, 0.85)];

/* The bowyer's greybox kit: bow smacks, the sweep and the uppercut, charged arrows in three levels, the backdash, the
   slide, the front flip with its axe kick and flip shot, and the wall kick. She draws as a box mannequin with a bow,
   and her active hit rays as lines. Moves and values: Greybox Kits. */
export class Bowyer extends GreyboxPlayer<Look> {
    public static readonly RUN_SPEED = 3.8;
    /* Ticks of drawing before the charge counts, and charge ticks for levels 2 and 3. */
    public static readonly DRAW_TICKS = 4;
    public static readonly LEVEL2_TICKS = 18;
    public static readonly LEVEL3_TICKS = 48;
    /* Charge ticks after which a held draw fires on its own. */
    public static readonly AUTO_FIRE_TICKS = 120;
    /* The release fires on its 3rd tick and recovers for 10. */
    public static readonly RELEASE_FIRE_TICK = 3;
    public static readonly RELEASE_TICKS = 13;
    public static readonly DRAW_WALK_SPEED = 1.2;
    /* Falling speed while drawing in the air: half the engine's. */
    public static readonly DRAW_FALL_SPEED = 2.5;
    public static readonly MAX_ARROWS = 2;
    public static readonly ARROW_LIFE = 1.5;
    /* Height of a standing shot, within the clash boxes of the gunman's standing bullet at 0.53. */
    public static readonly ARROW_HEIGHT = 0.55;
    /* The backdash hops BACKDASH_DISTANCE back over BACKDASH_TICKS, BACKDASH_HEIGHT at the top, then recovers. */
    public static readonly BACKDASH_DISTANCE = 2;
    public static readonly BACKDASH_TICKS = 14;
    public static readonly BACKDASH_HEIGHT = 0.3;
    public static readonly BACKDASH_RECOVERY = 8;
    /* The slide starts at SLIDE_SPEED units/s and slows evenly to rest over its 24 active ticks: 3 units. */
    public static readonly SLIDE_SPEED = 14.4;
    public static readonly SLIDE_TICKS = 24;
    /* The front flip travels FLIP_DISTANCE forward and FLIP_HEIGHT up at the top over FLIP_TICKS, back to its start height. */
    public static readonly FLIP_DISTANCE = 3;
    public static readonly FLIP_HEIGHT = 2.4;
    public static readonly FLIP_TICKS = 39;
    public static readonly FLIP_LANDING = 6;
    /* Hurtbox bottom in the flip stance, clear of low rays. */
    public static readonly FLIP_HURTBOX_BOTTOM = 0.4;
    /* The axe kick drops forward and down at AXE_SPEED on each axis. */
    public static readonly AXE_SPEED = 12;
    public static readonly AXE_LANDING = 14;
    /* The wall kick leaves at WALL_KICK, its rise falling off at WALL_KICK_FALLOFF units/s², down to the engine's fall speed. */
    public static readonly WALL_KICK = new Vector3(2, 5, 0);
    public static readonly WALL_KICK_FALLOFF = 12;
    public static readonly FALL_SPEED = 5;
    public static readonly SLIDE_HURTBOX = 0.45;
    public static readonly CROUCH_HURTBOX = 0.6;

    protected _smack1 = new Attack();
    protected _smack2 = new Attack();
    protected _sweepKick = new Attack();
    protected _uppercut = new Attack();
    protected _airSmack = new Attack();
    protected _slide = new Attack();
    protected _axeKick = new Attack();
    protected _arrow1 = new Attack();
    protected _arrow2 = new Attack();
    protected _arrow3 = new Attack();
    protected _drawAnimation = new AnimationState();
    protected _releaseAnimation = new AnimationState();
    protected _backdashAnimation = new AnimationState();
    protected _flipAnimation = new AnimationState();
    protected _flipLandAnimation = new AnimationState();
    protected _wallKickAnimation = new AnimationState();
    protected _axeLandAnimation = new AnimationState();
    protected _levels: ArrowLevel[] = [];
    protected _kickCue: TransformNode;

    /* Simulation state of the kit. */
    protected _smackQueued = false; /* a light press in smack 1's window, for smack 2 */
    protected _chargeTicks = 0; /* ticks the current draw has been held */
    protected _releaseLevel = 0; /* the releasing arrow's level, 1 to 3 */
    protected _releaseAim = 0; /* the releasing arrow's aim: -1 down, 0 ahead, 1 up */
    protected _releaseCrouch = false; /* the release is the crouched shot */
    protected _arrowFired = false;
    protected _moveFromY = 0; /* the height the backdash or front flip started from */
    protected _kickRise = 0; /* the wall kick's upward speed this tick */
    protected _flipShotUsed = false;
    protected _airFlipUsed = false;
    protected _drawDashing = false; /* the dash started from a draw, which it returns to with the charge kept */
    protected _resumingDraw = false; /* the draw starting now continues the charge */
    protected _lastKickWall = 0; /* the wall kicked off this airtime: -1 left, 1 right, 0 none */

    /* Presentation. */
    protected _body: TransformNode;
    protected _bowPivot: TransformNode;
    protected _legPivot: TransformNode;

    constructor(game: Game, scene: Scene, playerIndex: number, deviceSource: DeviceSource<any>, enabled: boolean = false, useTouchscreen: boolean = false, palette: number = playerIndex) {
        super(game, scene, playerIndex, deviceSource, enabled, useTouchscreen, palette);
        this._init();
    }

    protected _setupKit(): void {
        this._moveSpeed = Bowyer.RUN_SPEED;
        this._defineMove(this._smack1, { startup: 4, active: 4, recovery: 9, damage: 500, hitstun: 0.2, launch: [2, 0], offsets: [[0, 0.6]], vectors: [[0.75, -0.2]], look: { limb: "bow" } });
        this._defineMove(this._smack2, { startup: 5, active: 4, recovery: 14, damage: 900, hitstun: 0.3, launch: [8, 3], offsets: [[0, 0.5]], vectors: [[0.8, 0.2]], look: { limb: "bow" } });
        this._defineMove(this._sweepKick, { startup: 5, active: 5, recovery: 14, damage: 700, hitstun: 0.4, launch: [1, 5], offsets: [[0, 0.08]], vectors: [[0.85, 0]], look: { limb: "leg", crouch: true } });
        this._defineMove(this._uppercut, { startup: 5, active: 5, recovery: 13, damage: 800, hitstun: 0.3, launch: [1, 9], offsets: [[0, 0.6]], vectors: [[0.3, 0.6], [0, 0.7]], look: { limb: "bow" } });
        this._defineMove(this._airSmack, { startup: 4, active: 6, recovery: 9, damage: 700, hitstun: 0.25, launch: [6, 2], offsets: [[0, 0.5]], vectors: [[0.7, -0.3]], air: true, look: { limb: "bow" } });
        this._defineMove(this._slide, { startup: 0, active: Bowyer.SLIDE_TICKS, recovery: 12, damage: 600, hitstun: 0.35, launch: [1, 6], offsets: [[0, 0.1]], vectors: [[0.5, 0]], look: { limb: "leg", crouch: true } });
        this._defineMove(this._axeKick, { startup: 4, active: 10000, recovery: 0, damage: 1300, hitstun: 0.35, launch: [3, -8], offsets: [[0, 0.3]], vectors: [[0.3, -0.6]], look: { limb: "leg" } });
        this._axeKick.groundedLaunch = new Vector3(3, 6, 0);

        /* Arrows: never played, only fired. Their health in clashes is their damage. */
        const arrow = (attack: Attack, damage: number, hitstun: number, launch: [number, number], gravity: number, pierces: boolean) => {
            attack.player = this;
            attack.damage = damage;
            attack.hitstun = hitstun;
            attack.launchDirection = new Vector3(launch[0], launch[1], 0);
            attack.projectile = true;
            attack.projectileGravity = gravity;
            attack.projectilePierces = pierces;
            attack.projectileSize = new Vector3(0.4, 0.04, 0.05);
            attack.hitCastOffsets = [new Vector3(0.3, Bowyer.ARROW_HEIGHT, 0)];
            attack.hitCastVectors = [new Vector3(1, 0, 0)];
        };
        arrow(this._arrow1, 400, 0.2, [4, 1], 6, false);
        arrow(this._arrow2, 1000, 0.3, [8, 3], 3, false);
        arrow(this._arrow3, 1600, 0.4, [12, 4], 0, true);
        this._levels = [{ attack: this._arrow1, speed: 14 }, { attack: this._arrow2, speed: 20 }, { attack: this._arrow3, speed: 26 }];

        /* Bow smack 2 chains from a light press on ticks 5 to 15 of smack 1, once smack 1's hit window closes. */
        const smackStart = this._smack1.start;
        const self = this;
        this._smack1.start = function () {
            smackStart.call(this);
            self._smackQueued = false;
        };

        /* The slide slows evenly to rest over its active ticks. */
        this._slide.doesMovement = true;
        this._slide.doMovement = () => {
            const frame = this._animFrame;
            const speed = frame < Bowyer.SLIDE_TICKS ? Bowyer.SLIDE_SPEED * (1 - frame / Bowyer.SLIDE_TICKS) : 0;
            this._velocity.copyFromFloats(this._flipped ? -speed : speed, 0, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        };

        /* The axe kick hangs for its startup, then drops heel-first until it lands. */
        this._axeKick.doesMovement = true;
        this._axeKick.doMovement = () => {
            const speed = this._animFrame >= this._axeKick.activeFrame ? Bowyer.AXE_SPEED : 0;
            this._velocity.copyFromFloats(this._flipped ? -speed : speed, -speed, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
        };
        this._axeKick.update = () => {
            if (this._grounded && this._animFrame >= this._axeKick.activeFrame) {
                this._changeAnimationState(this._axeLandAnimation);
            }
        };
        this._defineTimed(this._axeLandAnimation, Bowyer.AXE_LANDING, () => this._changeAnimationState(this._idleAnimation));
        this._looks.set(this._axeLandAnimation, { limb: "leg", crouch: true });

        /* Drawing: held until medium is let go or the charge runs out, then the release. */
        this._defineTimed(this._drawAnimation, 100000, () => {});
        const drawStart = this._drawAnimation.start;
        this._drawAnimation.start = function () {
            drawStart.call(this);
            if (!self._resumingDraw) self._chargeTicks = 0;
            self._resumingDraw = false;
            self._drawDashing = false;
            self._jumpSpeedCurrent = 0;
        };
        this._drawAnimation.doesMovement = true;
        this._drawAnimation.doMovement = () => this._drawMovement(true);
        this._looks.set(this._drawAnimation, { limb: "draw" });

        this._defineTimed(this._releaseAnimation, Bowyer.RELEASE_TICKS, () => this._endMove());
        const releaseStart = this._releaseAnimation.start;
        this._releaseAnimation.start = function () {
            releaseStart.call(this);
            self._arrowFired = false;
        };
        this._releaseAnimation.update = () => {
            if (!this._arrowFired && this._animFrame >= Bowyer.RELEASE_FIRE_TICK) {
                this._arrowFired = true;
                this._fireArrow();
            }
        };
        this._releaseAnimation.doesMovement = true;
        this._releaseAnimation.doMovement = () => this._drawMovement(false);
        this._looks.set(this._releaseAnimation, { limb: "draw" });

        /* The backdash: a low hop back, then recovery on the ground. */
        this._defineTimed(this._backdashAnimation, Bowyer.BACKDASH_TICKS + Bowyer.BACKDASH_RECOVERY, () => this._endMove());
        const backdashStart = this._backdashAnimation.start;
        this._backdashAnimation.start = function () {
            backdashStart.call(this);
            self._moveFromY = self._position.y;
            Player._playSound(Player._dashSound);
        };
        this._backdashAnimation.doesMovement = true;
        this._backdashAnimation.doMovement = () => {
            const frame = this._animFrame;
            if (frame < Bowyer.BACKDASH_TICKS) {
                const f = (frame + 1) / Bowyer.BACKDASH_TICKS;
                const speed = Bowyer.BACKDASH_DISTANCE / (Bowyer.BACKDASH_TICKS * Player.TICK);
                this._velocity.copyFromFloats(this._flipped ? speed : -speed, 0, 0);
                this._position.x += this._velocity.x * this._deltaTime;
                this._position.y = this._moveFromY + 4 * Bowyer.BACKDASH_HEIGHT * f * (1 - f);
            } else {
                this._velocity.setAll(0);
            }
        };
        this._looks.set(this._backdashAnimation, { limb: "bow", crouch: true });

        /* The front flip: a forward somersault in the flip stance, back to its start height. One frame more than its
           ticks, so the last tick of travel shows the flip; it lands if that brought her back to the floor. */
        this._defineTimed(this._flipAnimation, Bowyer.FLIP_TICKS + 1, () => {
            this._velocity.setAll(0);
            const onFloor = this._position.y - this._game.playerMinPosition.y <= 0.01;
            this._changeAnimationState(onFloor ? this._flipLandAnimation : this._fallAnimation);
        });
        const flipStart = this._flipAnimation.start;
        this._flipAnimation.start = function () {
            flipStart.call(this);
            self._moveFromY = self._position.y;
            self._flipShotUsed = false;
            self._jumpSpeedCurrent = 0;
            if (!self._grounded) self._airFlipUsed = true;
        };
        this._flipAnimation.doesMovement = true;
        this._flipAnimation.doMovement = () => {
            const f = Math.min(this._animFrame + 1, Bowyer.FLIP_TICKS) / Bowyer.FLIP_TICKS;
            const speed = this._animFrame < Bowyer.FLIP_TICKS ? Bowyer.FLIP_DISTANCE / (Bowyer.FLIP_TICKS * Player.TICK) : 0;
            this._velocity.copyFromFloats(this._flipped ? -speed : speed, 0, 0);
            this._position.x += this._velocity.x * this._deltaTime;
            this._position.y = this._moveFromY + 4 * Bowyer.FLIP_HEIGHT * f * (1 - f);
        };
        this._looks.set(this._flipAnimation, { limb: "bow" });
        this._defineTimed(this._flipLandAnimation, Bowyer.FLIP_LANDING, () => this._changeAnimationState(this._idleAnimation));
        this._looks.set(this._flipLandAnimation, { limb: "bow", crouch: true });

        /* The wall kick: off the wall at WALL_KICK in the flip stance until she lands. */
        this._defineTimed(this._wallKickAnimation, 100000, () => {});
        const kickStart = this._wallKickAnimation.start;
        this._wallKickAnimation.start = function () {
            kickStart.call(this);
            self._flipped = self._lastKickWall > 0;
            self._kickRise = Bowyer.WALL_KICK.y;
            self._flipShotUsed = false;
            self._jumpSpeedCurrent = 0;
            Player._playSound(Player._jumpSound);
        };
        this._wallKickAnimation.doesMovement = true;
        this._wallKickAnimation.doMovement = () => {
            this._velocity.copyFromFloats(this._flipped ? -Bowyer.WALL_KICK.x : Bowyer.WALL_KICK.x, this._kickRise, 0);
            this._position.addInPlace(this._velocity.scale(this._deltaTime));
            this._kickRise = Math.max(this._kickRise - Bowyer.WALL_KICK_FALLOFF * this._deltaTime, -Bowyer.FALL_SPEED);
        };
        this._wallKickAnimation.update = () => {
            if (this._grounded && this._animFrame > 0) {
                this._changeAnimationState(this._flipLandAnimation);
            }
        };
        this._looks.set(this._wallKickAnimation, { limb: "bow" });

        /* A dash from the draw keeps the charge counting and returns to the draw when it ends. */
        const dashUpdate = this._dashAnimation.update;
        this._dashAnimation.update = () => {
            if (this._drawDashing && this._dashTimerElapsed - this._deltaTime <= 0) {
                this._dashTimerElapsed = 0;
                this._resumingDraw = true;
                this._changeAnimationState(this._drawAnimation);
                return;
            }
            dashUpdate();
        };
        const dashStop = this._dashAnimation.stop;
        this._dashAnimation.stop = () => {
            dashStop();
            this._drawDashing = false;
        };

        this._finishGreyboxSetup();
    }

    /* Drawing and releasing: on the ground she walks slowly in the held direction while drawing, keeping her facing, and
       stands for the release; in the air she keeps her horizontal momentum and falls at half speed. */
    protected _drawMovement(drawing: boolean): void {
        if (this._grounded) {
            const x = drawing ? this._moveInput.x : 0;
            this._velocity.copyFromFloats(x > 0 ? Bowyer.DRAW_WALK_SPEED : x < 0 ? -Bowyer.DRAW_WALK_SPEED : 0, 0, 0);
        } else {
            this._velocity.y = Math.max(this._velocity.y - Bowyer.DRAW_FALL_SPEED, -Bowyer.DRAW_FALL_SPEED);
        }
        this._position.addInPlace(this._velocity.scale(this._deltaTime));
    }

    /* The level a draw held for CHARGE ticks fires at. */
    protected _levelFor(charge: number): number {
        const counted = charge - Bowyer.DRAW_TICKS;
        return counted >= Bowyer.LEVEL3_TICKS ? 3 : counted >= Bowyer.LEVEL2_TICKS ? 2 : 1;
    }

    /* Starts the release with the level held and the aim on the stick now. */
    protected _startRelease(): void {
        this._releaseLevel = this._levelFor(this._chargeTicks);
        this._releaseAim = this._stickY();
        this._releaseCrouch = this._grounded && this._releaseAim < 0;
        this._changeAnimationState(this._releaseAnimation);
    }

    /* Fires the release's arrow, unless two of hers are already in flight. */
    protected _fireArrow(): void {
        if (this._projectiles.length >= Bowyer.MAX_ARROWS) {
            return;
        }
        const level = this._levels[this._releaseLevel - 1];
        const offset = new Vector3(0.3, this._releaseCrouch ? 0.3 : Bowyer.ARROW_HEIGHT, 0);
        const direction = this._releaseCrouch || this._releaseAim === 0 ? new Vector3(1, 0, 0)
            : new Vector3(0.866, this._releaseAim > 0 ? 0.5 : -0.5, 0);
        Player._playSound(Player._gunSound);
        this._spawnProjectile(level.attack, offset, direction, level.speed, Bowyer.ARROW_LIFE);
    }

    /* The flip shot: an instant level 2 arrow 45° down and forward. */
    protected _fireFlipShot(): void {
        this._flipShotUsed = true;
        if (this._projectiles.length >= Bowyer.MAX_ARROWS) {
            return;
        }
        Player._playSound(Player._gunSound);
        this._spawnProjectile(this._arrow2, new Vector3(0.3, 0.5, 0), new Vector3(0.7071, -0.7071, 0), this._levels[1].speed, Bowyer.ARROW_LIFE);
    }

    protected _afterKitStep(): void {
        if (this._grounded) {
            this._lastKickWall = 0;
            this._airFlipUsed = false;
        }
    }

    /* Runs every tick the player is not dead or in hitstun: the smack chain, the draw and its release, the slide's flip
       cancel, and the flip stance's axe kick and flip shot. */
    protected _kitPreemptTransition(): boolean {
        const state = this._currentAnimation;
        const frame = this._animFrame;
        if (state === this._smack1) {
            if (this._pressed(InputButton.Light) && frame >= 5 && frame <= 15) {
                this._smackQueued = true;
            }
            if (this._smackQueued && frame >= this._smack1.recoveryFrame) {
                this._changeAnimationState(this._smack2);
                return true;
            }
        }
        if (state === this._drawAnimation) {
            this._chargeTicks++;
            if (!this._mediumInput || this._chargeTicks >= Bowyer.DRAW_TICKS + Bowyer.AUTO_FIRE_TICKS) {
                this._startRelease();
            } else if (this._dashInput && this._dashCooldownTimerElapsed <= 0) {
                this._drawDashing = true;
                this._changeAnimationState(this._dashAnimation);
            }
            return true;
        }
        if (state === this._dashAnimation && this._drawDashing) {
            this._chargeTicks = Math.min(this._chargeTicks + 1, Bowyer.DRAW_TICKS + Bowyer.AUTO_FIRE_TICKS - 1);
            return false;
        }
        if (state === this._slide && frame < this._slide.recoveryFrame && (this._pressed(InputButton.Heavy) || this._pressed(InputButton.Jump))) {
            this._changeAnimationState(this._flipAnimation);
            return true;
        }
        if (state === this._flipAnimation || state === this._wallKickAnimation) {
            if (!this._grounded && this._tryWallKick(true)) {
                return true;
            } else if (this._pressed(InputButton.Light)) {
                this._changeAnimationState(this._axeKick);
            } else if (this._pressed(InputButton.Medium) && !this._flipShotUsed) {
                this._fireFlipShot();
            }
            return true;
        }
        return false;
    }

    /* Kicks off the wall on a jump press while touching a wall and holding toward it, once per airtime per wall. */
    /* The wall within kicking reach that she has not kicked off this airtime: -1 left, 1 right, 0 none. Reads no input. */
    protected _kickableWall(): number {
        const reach = this._wallRaycastOffset.x + this._wallRaycastLength;
        const wall = this._position.x - this._game.playerMinPosition.x <= reach ? -1 : this._game.playerMaxPosition.x - this._position.x <= reach ? 1 : 0;
        return wall === this._lastKickWall ? 0 : wall;
    }

    /* The wall a kick press would kick off now, for the cue: -1 left, 1 right, 0 none. Reads no input. */
    protected _wallKickReady(): number {
        const state = this._currentAnimation;
        if (this._grounded || this._dead || state === this._hitAnimation) return 0;
        if (!(state === this._flipAnimation || state === this._wallKickAnimation || this._canTransition && this._canWallRun)) return 0;
        return this._kickableWall();
    }

    /* Kicks off a wall in reach on a jump press, or a heavy press too when FLIPPING, once per airtime per wall. */
    protected _tryWallKick(flipping: boolean): boolean {
        const pressed = this._pressed(InputButton.Jump) || flipping && this._pressed(InputButton.Heavy);
        const wall = this._kickableWall();
        if (!pressed || wall === 0) return false;
        this._lastKickWall = wall;
        this._changeAnimationState(this._wallKickAnimation);
        return true;
    }

    protected _kitTransition(): boolean {
        const y = this._stickY();
        const air = !this._grounded;
        if (air && this._canWallRun && this._tryWallKick(false)) {
            return true;
        } else if (this._lightAttackInput) {
            this._changeAnimationState(air ? (y < 0 ? this._axeKick : this._airSmack) : y > 0 ? this._uppercut : y < 0 ? this._sweepKick : this._smack1);
        } else if (this._mediumInput) {
            this._changeAnimationState(this._drawAnimation);
        } else if (this._heavyInput && air) {
            if (y <= 0 || this._airFlipUsed) return false;
            this._changeAnimationState(this._flipAnimation);
        } else if (this._heavyInput) {
            if (y > 0) {
                this._changeAnimationState(this._flipAnimation);
            } else if (y < 0 || this._isPressingForward()) {
                this._changeAnimationState(this._slide);
            } else {
                this._changeAnimationState(this._backdashAnimation);
            }
        } else {
            return false;
        }
        return true;
    }

    protected _hurtboxHeight(): number {
        const state = this._currentAnimation;
        if (state === this._slide && this._animFrame < this._slide.recoveryFrame) return Bowyer.SLIDE_HURTBOX;
        if (state === this._drawAnimation && this._grounded && this._moveInput.y < 0) return Bowyer.CROUCH_HURTBOX;
        if (state === this._releaseAnimation && this._releaseCrouch) return Bowyer.CROUCH_HURTBOX;
        return 1;
    }

    protected _hurtboxBottom(): number {
        const state = this._currentAnimation;
        return state === this._flipAnimation || state === this._wallKickAnimation ? Bowyer.FLIP_HURTBOX_BOTTOM : 0;
    }

    protected _simBools(): string[] {
        return [...super._simBools(), "_smackQueued", "_releaseCrouch", "_arrowFired", "_flipShotUsed", "_airFlipUsed", "_drawDashing"];
    }

    protected _simNumbers(): string[] {
        return [...super._simNumbers(), "_chargeTicks", "_releaseLevel", "_releaseAim", "_moveFromY", "_kickRise", "_lastKickWall"];
    }

    protected _animationTable(): AnimationState[] {
        return [...super._animationTable(), this._drawAnimation, this._releaseAnimation, this._backdashAnimation, this._flipAnimation,
            this._flipLandAnimation, this._wallKickAnimation, this._axeLandAnimation];
    }

    public attackTable(): Attack[] {
        return [...super.attackTable(), this._smack1, this._smack2, this._sweepKick, this._uppercut, this._airSmack, this._slide,
            this._axeKick, this._arrow1, this._arrow2, this._arrow3];
    }

    public getMaxAmmo(): number {
        return 0;
    }

    protected _kitViewState(): object {
        const state = this._currentAnimation;
        const names: [AnimationState, string][] = [[this._smack1, "smack1"], [this._smack2, "smack2"], [this._sweepKick, "sweepKick"],
            [this._uppercut, "uppercut"], [this._airSmack, "airSmack"], [this._slide, "slide"], [this._axeKick, "axeKick"],
            [this._drawAnimation, "draw"], [this._releaseAnimation, "release"], [this._backdashAnimation, "backdash"],
            [this._flipAnimation, "flip"], [this._flipLandAnimation, "flipLand"], [this._wallKickAnimation, "wallKick"],
            [this._axeLandAnimation, "axeLand"], [this._dashAnimation, "dash"]];
        const name = names.find(([s]) => s === state)?.[1] ?? null;
        return { kit: "bowyer", move: name, canBeHit: this._canBeHit, hurtbox: this._hurtboxHeight(), hurtboxBottom: this._hurtboxBottom(),
            chargeLevel: state === this._drawAnimation || this._drawDashing ? this._levelFor(this._chargeTicks) : 0,
            facingLeft: this._flipped,
            wallKickReady: this._wallKickReady() !== 0,
            visible: this._viewVisible, rayLines: this._rayMeshes.filter((m) => m.isVisible).length };
    }

    /* ---------- Box mannequin view ---------- */

    protected _paletteColor(): Color3 {
        return BOWYER_PALETTES[this._palette] || BOWYER_PALETTES[0];
    }

    /* Parts hang from _body, a pivot at her middle so the flip turns her about it. */
    protected _buildView(): void {
        const color = this._paletteColor();
        this._view = new TransformNode(this.getName() + "_Mannequin", this._scene);
        this._body = new TransformNode(this.getName() + "_Body", this._scene);
        this._body.parent = this._view;
        this._body.position.set(0, 0.5, 0);
        this._box("legBack", 0.12, 0.35, this._body, color.scale(0.6)).position.set(-0.07, -0.325, 0.02);
        this._legPivot = new TransformNode(this.getName() + "_LegPivot", this._scene);
        this._legPivot.parent = this._body;
        this._legPivot.position.set(0.07, -0.15, -0.02);
        this._box("legFront", 0.12, 0.35, this._legPivot, color.scale(0.75)).position.set(0, -0.175, 0);
        this._box("kneepad", 0.14, 0.07, this._legPivot, new Color3(0.2, 0.2, 0.22)).position.set(0.01, -0.16, -0.05);
        this._box("torso", 0.32, 0.45, this._body, color).position.set(0, 0.075, 0);
        this._box("head", 0.18, 0.16, this._body, Color3.Lerp(color, Color3.White(), 0.5)).position.set(0, 0.4, 0);
        this._box("hair", 0.1, 0.28, this._body, new Color3(0.18, 0.12, 0.1)).position.set(-0.12, 0.3, 0.03);
        this._bowPivot = new TransformNode(this.getName() + "_BowPivot", this._scene);
        this._bowPivot.parent = this._body;
        this._bowPivot.position.set(0.14, 0.1, -0.12);
        const wood = new Color3(0.55, 0.36, 0.18);
        this._box("bowUpper", 0.05, 0.42, this._bowPivot, wood).position.set(0.04, 0.19, 0);
        this._parts.bowUpper.rotation.z = 0.25;
        this._box("bowLower", 0.05, 0.42, this._bowPivot, wood).position.set(0.04, -0.19, 0);
        this._parts.bowLower.rotation.z = -0.25;
        this._box("arrow", 0.5, 0.025, this._bowPivot, new Color3(0.85, 0.85, 0.8)).position.set(-0.1, 0, -0.02);
        this._box("arrowTip", 0.07, 0.05, this._bowPivot, new Color3(0.7, 0.7, 0.7)).position.set(0.17, 0, -0.02);
        this._view.setEnabled(false);
        /* The wall kick cue: a bar on her wall side while a jump press would kick off it. */
        this._kickCue = new TransformNode(this.getName() + "_KickCue", this._scene);
        this._box("kickCue", 0.06, 0.8, this._kickCue, Color3.Lerp(PLAYER_COLORS[this._playerIndex] || PLAYER_COLORS[0], Color3.White(), 0.4), 0.85);
        this._kickCue.setEnabled(false);
    }

    protected _hideKitExtras(): void {
        this._kickCue?.setEnabled(false);
    }

    public setPalette(palette: number): void {
        if (palette === this._palette) {
            return;
        }
        this._palette = palette;
        const color = this._paletteColor();
        this._tint("torso", color);
        this._tint("legBack", color.scale(0.6));
        this._tint("legFront", color.scale(0.75));
        this._tint("head", Color3.Lerp(color, Color3.White(), 0.5));
    }

    /* Poses the mannequin from the simulation: the state, the tick into it and the facing. */
    protected _syncKitView(): void {
        if (!this._view) {
            return;
        }
        const state = this._currentAnimation;
        this._view.setEnabled(this._viewVisible);
        const kickWall = this._viewVisible ? this._wallKickReady() : 0;
        this._kickCue.setEnabled(kickWall !== 0);
        if (kickWall !== 0) {
            this._kickCue.position.copyFrom(this._position).addInPlaceFromFloats(kickWall * 0.25, 0.5, -0.3);
            this._parts.kickCue.visibility = 0.55 + 0.45 * Math.sin(performance.now() / 1000 * Math.PI * 6);
        }
        if (!this._viewVisible) {
            return;
        }
        this._view.position.copyFrom(this._position);
        this._view.scaling.x = this._flipped ? -1 : 1;
        const look = this._looks.get(state);
        const attack = state instanceof Attack ? state : null;
        const frame = this._animFrame;
        const windup = attack ? frame < attack.activeFrame : false;
        const active = attack ? frame >= attack.activeFrame && frame < attack.recoveryFrame : false;
        const crouch = !!look?.crouch || this._hurtboxHeight() < 1;
        const low = this._hurtboxHeight() < Bowyer.CROUCH_HURTBOX;
        this._body.scaling.y = low ? 0.5 : crouch ? 0.65 : 1;
        this._body.position.y = low ? 0.25 : crouch ? 0.33 : 0.5;
        this._body.rotation.z = 0;
        this._parts.torso.rotation.z = attack && windup ? -0.2 : 0;
        this._legPivot.rotation.z = 0;

        /* The flip stance turns her once over the flip, and keeps tumbling through the wall kick. */
        if (state === this._flipAnimation) this._body.rotation.z = -2 * Math.PI * Math.min(frame + 1, Bowyer.FLIP_TICKS) / Bowyer.FLIP_TICKS;
        if (state === this._wallKickAnimation) this._body.rotation.z = -2 * Math.PI * (frame % Bowyer.FLIP_TICKS) / Bowyer.FLIP_TICKS;
        if (state === this._hitAnimation) this._view.rotation.z = 0.35;
        else if (state === this._dieAnimation) this._view.rotation.z = 1.4;
        else this._view.rotation.z = 0;

        /* The bow: held loose at her side, swung along the move's first ray, or raised along the aim with an arrow nocked. */
        let bowAngle = -1.2;
        let nocked = false;
        if (look?.limb === "draw" || this._drawDashing) {
            const aim = state === this._releaseAnimation ? this._releaseAim : this._stickY();
            bowAngle = this._grounded && aim < 0 ? 0 : aim * 0.52;
            nocked = state === this._drawAnimation || this._drawDashing || frame < Bowyer.RELEASE_FIRE_TICK;
        } else if (attack && look?.limb === "bow" && !windup) {
            const v = attack.hitCastVectors[0];
            bowAngle = Math.atan2(v.y, v.x);
        } else if (attack && look?.limb === "bow" && windup) {
            bowAngle = 2.2;
        } else if (attack && look?.limb === "leg" && !windup) {
            const v = attack.hitCastVectors[0];
            this._legPivot.rotation.z = Math.atan2(v.y, v.x) + Math.PI / 2;
        }
        this._bowPivot.rotation.z = bowAngle;
        this._parts.arrow.isVisible = this._parts.arrowTip.isVisible = nocked;
        const charged = (state === this._drawAnimation || this._drawDashing) && this._levelFor(this._chargeTicks) === 3;
        (this._parts.arrowTip.material as StandardMaterial).emissiveColor = charged ? new Color3(1, 0.95, 0.55) : new Color3(0.7, 0.7, 0.7);

        this._syncRayLines(attack, active);
    }

    protected _disposeKitView(): void {
        this._bowPivot?.dispose();
        this._legPivot?.dispose();
        this._body?.dispose();
        this._kickCue?.dispose();
        super._disposeKitView();
    }
}

import { Scene } from "@babylonjs/core/scene";
import { Color3, Vector3 } from "@babylonjs/core/Maths";
import { TransformNode, Mesh, MeshBuilder } from "@babylonjs/core/Meshes";
import { DeviceSource } from "@babylonjs/core/DeviceInput";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Game } from "./game";
import { Player, Attack, AnimationState } from "./player";
import { PLAYER_COLORS } from "./effects";

/* The gunman's kit: light jabs and finisher, kicks, the armored launcher, the six-shot gun with draw, holster and
   reload, and the wall run. Moves and values: Game Design, Gunman. */
export class Gunman extends Player {
    /* Bullets in a full gun, and the seconds of reloading that refill it. */
    public static readonly MAX_AMMO = 6;
    public static readonly RELOAD_TIME = 2;
    /* Flip kick hit rays, one per active cell, 45° apart: from straight down (0°), around the front, to 225° (behind
       the head). Written as exact components so the sweep needs no trigonometry. */
    protected static readonly FLIP_KICK_SWEEP: Vector3[] = [
        new Vector3(0, -0.75, 0), new Vector3(0.53, -0.53, 0), new Vector3(0.75, 0, 0),
        new Vector3(0.53, 0.53, 0), new Vector3(0, 0.75, 0), new Vector3(-0.53, 0.53, 0)];

    protected _gunShotPlayed: boolean = false; /* the current shoot attack has fired its bullet */
    protected _pendingShot = -1; /* attackTable index of the grounded shot the draw animation leads into; during the standing shot, the crouched shot's index queues a cancel into it */
    protected _ammoCount: number = Gunman.MAX_AMMO;
    protected _reloadProgress = 0; /* seconds reloaded so far; kept when the reload is cancelled, cleared when it completes */
    protected _reloadMeter: TransformNode | null = null; /* the radial reload meter; presentation only */
    protected _reloadMeterSegments: Mesh[] = [];

    protected _drawGunAnimation: AnimationState = new AnimationState();
    protected _holsterGunAnimation: AnimationState = new AnimationState();
    protected _reloadAnimation: AnimationState = new AnimationState();
    protected _wallRunAnimation: AnimationState = new AnimationState();
    protected _wallRunFlipAnimation: AnimationState = new AnimationState();
    protected _leanBackAnimation: AnimationState = new AnimationState();
    /* Ticks into the flip-off stance after which an attack, dash or steer ends it. */
    public static readonly FLIP_OFF_CONTROL_TICKS = 12;
    /* The flip-off lasts FLIP_OFF_TICKS, pushing off the wall the whole time. */
    public static readonly FLIP_OFF_TICKS = 22;
    /* The lean-back dodge's invulnerable ticks and the hittable ticks rising back up after them. */
    public static readonly LEAN_INVULNERABLE_TICKS = 14;
    public static readonly LEAN_RECOVERY_TICKS = 10;
    /* Sprite color while the invulnerability flash is lit; above 1 brightens the texture. */
    public static readonly INVULNERABLE_FLASH = 2.5;
    protected _wallRunJumpHeld = false; /* jump was held when the wall run started and has not been released since */
    protected _flipOffTicks = 0;
    protected _flipHeading = 0; /* the way left or right was last held in the flip-off: -1 left, 1 right, 0 neither; he faces it when the flip-off ends */
    protected _leanTicks = 0;

    protected _light1Attack: Attack = new Attack();
    protected _light2Attack: Attack = new Attack();
    protected _lightRapidJabAttack: Attack = new Attack();
    protected _lightFinisherAttack: Attack = new Attack();
    protected _heavy1Attack: Attack = new Attack();
    protected _heavyLauncherAttack: Attack = new Attack();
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

    /* Attack special movement variables */
    protected _lightFinisherAttackVelocity: Vector3 = new Vector3(25, 0, 0);
    protected _lightFinisherAttackVelocityCurrent: Vector3 = new Vector3();
    protected _jumpDiveKickAttackVelocity: Vector3 = new Vector3(6, -6, 0);
    protected _jumpDiveKickAttackVelocityCurrent: Vector3 = new Vector3();

    constructor(game: Game, scene: Scene, playerIndex: number, deviceSource: DeviceSource<any>, enabled: boolean = false, useTouchscreen: boolean = false, palette: number = playerIndex) {
        super(game, scene, playerIndex, deviceSource, enabled, useTouchscreen, palette);
        this._init();
    }

    protected _setupKit(): void {
        const gunman = this;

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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canJump = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canJump = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
            gunman._wallRanAlready = false;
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canJump = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
            Player._playSound(Player._switchGunSound);
        };
        this._reloadAnimation.update = () => {
            this._reloadProgress += Player.TICK;
            if (this._reloadProgress >= Gunman.RELOAD_TIME){
                this._reloadProgress = 0;
                this._setAmmo(Gunman.MAX_AMMO);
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
            gunman._faced(gunman._lightFinisherAttackVelocity, gunman._lightFinisherAttackVelocityCurrent);
            gunman._velocity.copyFrom(gunman._lightFinisherAttackVelocityCurrent);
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = true;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
            gunman._faced(gunman._jumpDiveKickAttackVelocity, gunman._jumpDiveKickAttackVelocityCurrent);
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
            gunman._canMove = true;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._canMove = true;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
        }
        this._jumpFlipKickAttack.update = () => {
            if (this._grounded){
                this._changeAnimationState(this._idleAnimation);
                return;
            }
            const step = this._animFrame - this._jumpFlipKickAttack.activeFrame;
            this._jumpFlipKickAttack.hitCastVectors = [Gunman.FLIP_KICK_SWEEP[Math.max(0, Math.min(step, Gunman.FLIP_KICK_SWEEP.length - 1))]];
        }
        this._jumpFlipKickAttack.onAnimationEnd = () => {
            this._changeAnimationState(this._fallAnimation);
        }
        this._jumpFlipKickAttack.stop = function () {
        }
        this._jumpFlipKickAttack.doesMovement = false;
        this._jumpFlipKickAttack.hitCastOffsets = [new Vector3(0, 0.5, 0)];
        this._jumpFlipKickAttack.hitCastVectors = [Gunman.FLIP_KICK_SWEEP[0]];
        this._jumpFlipKickAttack.hitstun = 0.35;
        this._jumpFlipKickAttack.launchDirection = new Vector3(3, 10, 0);
        this._jumpFlipKickAttack.damage = 1500;
        this._jumpFlipKickAttack.startupFrame = 49;
        this._jumpFlipKickAttack.activeFrame = 50;
        this._jumpFlipKickAttack.recoveryFrame = 56;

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
            gunman._gunShotPlayed = false;
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;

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
            gunman._gunShotPlayed = false;
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;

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
            gunman._gunShotPlayed = false;
            gunman._canMove = true;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._gunShotPlayed = false;
            gunman._canMove = true;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._gunShotPlayed = false;
            gunman._canMove = true;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._gunShotPlayed = false;
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = true;
            gunman._canWallRun = false;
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
            gunman._wallRanAlready = true;
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = false;
            gunman._canWallRun = true;
            gunman._wallRunSpeedCurrent = gunman._wallRunSpeed;
            gunman._wallRunJumpHeld = gunman._jumpInput;
        }
        /* Invulnerable on the wall. Down drops him into the fall with no push; a fresh jump press, letting go of toward the
           wall, or running out of speed flips off it. A jump held from before the run counts only once released. */
        this._wallRunAnimation.update = () => {
            this._wallRunSpeedCurrent -= this._deltaTime * this._wallRunSpeedSlowdownRate;
            if (!this._jumpInput) {
                this._wallRunJumpHeld = false;
            }
            const jumpPressed = this._jumpInput && !this._wallRunJumpHeld;
            if (this._moveInput.y < 0){
                this._changeAnimationState(this._fallAnimation);
            } else if (jumpPressed || !this._isPressingForward() || this._wallRunSpeedCurrent <= 0){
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
            gunman._wallRunSpeedCurrent = 0;
        }

        this._wallRunFlipAnimation.player = this;
        this._wallRunFlipAnimation.spritePlayer = this._spritePlayer;
        this._wallRunFlipAnimation.from = 51;
        this._wallRunFlipAnimation.to = 54;
        this._wallRunFlipAnimation.speed = 100;
        this._wallRunFlipAnimation.canCancelAfter = 51;
        this._wallRunFlipAnimation.loop = false;
        this._wallRunFlipAnimation.start = function ()
        {
            this.playAnimation();
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canBeHit = false;
            gunman._canWallRun = true;
            gunman._flipOffTicks = 0;
            gunman._flipHeading = 0;
            gunman._wallJumpSpeedCurrent.copyFrom(gunman._wallJumpSpeed);
            Player._playSound(Player._jumpSound);
        }
        /* The flip-off stance stays invulnerable until it ends after FLIP_OFF_TICKS or on landing. Left or right held
           during it picks the facing it ends in. From FLIP_OFF_CONTROL_TICKS in, an attack or dash ends it early into the
           fall, where the same tick's input picks the move. */
        this._wallRunFlipAnimation.update = () => {
            this._wallJumpSpeedCurrent.copyFromFloats(this._wallJumpSpeedCurrent.x, this._wallJumpSpeedCurrent.y - this._deltaTime * this._wallJumpSpeedSlowdownRate, this._wallJumpSpeedCurrent.z);
            this._flipOffTicks++;
            if (this._moveInput.x != 0) {
                this._flipHeading = this._moveInput.x > 0 ? 1 : -1;
            }
            const attackOrDash = this._lightAttackInput || this._mediumInput || this._heavyInput || this._dashInput;
            if (this._flipOffTicks >= Gunman.FLIP_OFF_TICKS || this._grounded && this._flipOffTicks > 1
                    || this._flipOffTicks >= Gunman.FLIP_OFF_CONTROL_TICKS && attackOrDash) {
                if (this._flipHeading !== 0) {
                    this._flipped = this._flipHeading < 0;
                }
                this._changeAnimationState(this._fallAnimation);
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

        /* Lean-back dodge: grounded down + dash leans back on the spot, invulnerable for LEAN_INVULNERABLE_TICKS, then
           rises for LEAN_RECOVERY_TICKS, hittable. Shares the dash cooldown. Plays the idle cells until its own art exists. */
        this._leanBackAnimation.player = this;
        this._leanBackAnimation.spritePlayer = this._spritePlayer;
        this._leanBackAnimation.from = 0;
        this._leanBackAnimation.to = 17;
        this._leanBackAnimation.speed = 100;
        this._leanBackAnimation.canCancelAfter = 0;
        this._leanBackAnimation.loop = true;
        this._leanBackAnimation.start = function () {
            this.playAnimation();
            gunman._canMove = false;
            gunman._canTransition = false;
            gunman._canJump = false;
            gunman._canBeHit = false;
            gunman._canWallRun = false;
            gunman._leanTicks = 0;
            Player._playSound(Player._dashSound);
        };
        this._leanBackAnimation.update = () => {
            this._leanTicks++;
            if (this._leanTicks >= Gunman.LEAN_INVULNERABLE_TICKS){
                this._canBeHit = true;
            }
            if (this._leanTicks >= Gunman.LEAN_INVULNERABLE_TICKS + Gunman.LEAN_RECOVERY_TICKS){
                this._changeAnimationState(this._idleAnimation);
            }
        };
        this._leanBackAnimation.doesMovement = true;
        this._leanBackAnimation.doMovement = () => {
            this._velocity.copyFromFloats(0, 0, 0);
        };
        this._leanBackAnimation.stop = () => {
            this._dashCooldownTimerElapsed = this._dashCooldownTimer;
        };
    }

    protected _resetKit(): void {
        this._setAmmo(Gunman.MAX_AMMO);
        this._reloadProgress = 0;
    }

    /* A dash cancels the reload; nothing else leaves it until it completes. */
    protected _kitPreemptTransition(): boolean {
        /* Down + heavy at any point in the standing shot, held or tapped, queues a cancel into the crouched shot, and heavy
           with the stick level in the crouched shot one into the standing shot, in _pendingShot (free once the draw has
           used it); the cancel happens once the bullet is out, the gun already drawn. */
        const shooting = this._currentAnimation === this._shootGunAttack ? this._shootGunAttack
            : this._currentAnimation === this._crouchShootGunAttack ? this._crouchShootGunAttack : null;
        if (shooting) {
            const crouching = shooting === this._crouchShootGunAttack;
            const next = crouching ? this._shootGunAttack : this._crouchShootGunAttack;
            const nextIndex = this.attackTable().indexOf(next);
            if (this._heavyInput && (crouching ? this._moveInput.y === 0 : this._moveInput.y < 0)) {
                this._pendingShot = nextIndex;
            }
            if (this._pendingShot === nextIndex && this._animFrame >= shooting.recoveryFrame && this._ammoCount > 0) {
                this._changeAnimationState(next);
                return true;
            }
        }
        if (this._currentAnimation !== this._reloadAnimation) {
            return false;
        }
        if (this._dashCooldownTimerElapsed <= 0 && this._dashInput){
            this._changeAnimationState(this._dashAnimation);
        }
        return true;
    }

    protected _kitTransition(): boolean {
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
        } else if (this._grounded && this._dashInput && this._moveInput.y < 0 && this._dashCooldownTimerElapsed <= 0) {
            this._changeAnimationState(this._leanBackAnimation);
        } else {
            return false;
        }
        return true;
    }

    protected _setAmmo(ammo: number): void {
        this._ammoCount = ammo;
        this.onAmmoChanged.notifyObservers(ammo);
    }

    /* Plays the gunshot and fires ATTACK's bullet, once per use of the attack. */
    protected _fireShot(attack: Attack): void {
        if (this._gunShotPlayed) {
            return;
        }
        this._gunShotPlayed = true;
        this._setAmmo(this._ammoCount - 1);
        Player._playSound(Player._gunSound);
        if (!Player.presentationMuted) {
            this._game.effects.shellEject(this._faced(attack.hitCastOffsets[0], new Vector3()).addInPlace(this._position), this._flipped);
        }
        this._spawnProjectile(attack, attack.hitCastOffsets[0], attack.hitCastVectors[0], Player.PROJECTILE_SPEED, Player.PROJECTILE_LIFE);
    }

    /* Draws the radial reload meter above the player's head while a reload is under way or paused: a ring of
       segments that fill clockwise from the top, bright while reloading and grey while paused. */
    protected _syncReloadMeter(): void {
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
        const filled = Math.floor(this._reloadProgress / Gunman.RELOAD_TIME * count);
        this._reloadMeterSegments.forEach((segment, i) => {
            segment.visibility = i < filled ? (reloading ? 1 : 0.45) : 0.15;
        });
    }

    protected _syncKitView(): void {
        /* In the flip-off the sprite faces the heading picked so far, the facing it will end in. */
        if (this._currentAnimation === this._wallRunFlipAnimation && this._flipHeading !== 0) {
            this._spritePlayer.invertU = this._flipHeading < 0;
        }
        this._syncReloadMeter();
        this._syncInvulnerableFlash();
    }

    /* Brightens the sprite on alternate 1/30 s steps while the dash, the wall run, the flip-off stance or the lean-back
       dodge keeps the gunman from being hit. */
    protected _syncInvulnerableFlash(): void {
        const state = this._currentAnimation;
        const evading = state === this._dashAnimation || state === this._wallRunAnimation || state === this._wallRunFlipAnimation
            || state === this._leanBackAnimation;
        if (evading && !this._canBeHit && Math.floor(performance.now() / (1000 / 30)) % 2 === 0) {
            const color = this._spritePlayer.color;
            color.r = color.g = color.b = Gunman.INVULNERABLE_FLASH;
        }
    }

    protected _disposeKitView(): void {
        this._reloadMeterSegments.forEach((mesh) => mesh.dispose(false, true));
        this._reloadMeterSegments = [];
        this._reloadMeter?.dispose();
        this._reloadMeter = null;
    }

    protected _kitViewState(): object {
        return { ammo: this._ammoCount, reloadProgress: this._reloadProgress, reloading: this._currentAnimation === this._reloadAnimation,
            canBeHit: this._canBeHit, wallRunning: this._currentAnimation === this._wallRunAnimation,
            flippingOff: this._currentAnimation === this._wallRunFlipAnimation, facingLeft: this._flipped, leaning: this._currentAnimation === this._leanBackAnimation };
    }

    protected _simBools(): string[] {
        return ["_jumpInput", "_dashInput", "_lightAttackInput", "_mediumInput", "_heavyInput",
        "_enabled", "_dead", "_canMove", "_canTransition", "_canJump", "_grounded", "_canBeHit", "_gunShotPlayed", "_canWallRun",
        "_wallRanAlready", "_facingWall", "_isWallRunning", "_wallRunningJump", "_isWallStuck", "_flipped",
        "_animLoop", "_animPlaying", "_wallRunJumpHeld"];
    }
    protected _simNumbers(): string[] {
        return ["_hitTimer", "_ammoCount", "_health", "_dieTimerCurrent", "_stocks", "_separation",
        "_jumpSpeedCurrent", "_dashTimerElapsed", "_dashCooldownTimerElapsed", "_dashDirection", "_wallRunSpeedCurrent",
        "_wallJumpTimerElapsed", "_jumpTimerElapsed", "_pendingShot", "_reloadProgress", "_animFrame", "_animFrom", "_animTo", "_animDirection", "_animDelay", "_animTime",
        "_flipOffTicks", "_leanTicks", "_flipHeading"];
    }
    protected _simVectors(): string[] {
        return ["_position", "_velocity", "_knockbackDirection", "_moveInput", "_wallJumpSpeedCurrent",
        "_lightFinisherAttackVelocityCurrent", "_jumpDiveKickAttackVelocityCurrent"];
    }

    /* Every animation state, in a fixed order, so a snapshot can name one by index. */
    protected _animationTable(): AnimationState[] {
        return [this._idleAnimation, this._runAnimation, this._jumpAnimation, this._fallAnimation, this._hitAnimation,
            this._landAnimation, this._dashAnimation, this._drawGunAnimation, this._holsterGunAnimation, this._wallRunAnimation, this._wallRunFlipAnimation, this._dieAnimation,
            this._reloadAnimation,
            ...this.attackTable(), this._leanBackAnimation];
    }

    /* Every attack, in a fixed order, so a snapshot or a pending hit can name one by index. */
    public attackTable(): Attack[] {
        return [this._light1Attack, this._light2Attack, this._lightRapidJabAttack, this._lightFinisherAttack, this._heavy1Attack,
            this._heavyLauncherAttack, this._getupAttack, this._jumpKickAttack, this._jumpDiveKickAttack, this._shootGunAttack,
            this._shootGunPos45Attack, this._jumpShootGunAttack, this._jumpShootGunPos45Attack, this._jumpShootGunNeg45Attack,
            this._crouchShootGunAttack, this._jumpSpinKickAttack, this._jumpFlipKickAttack];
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
        return this._reloadProgress / Gunman.RELOAD_TIME;
    }

    public getMaxAmmo(): number {
        return Gunman.MAX_AMMO;
    }

    public getAmmo(): number {
        return this._ammoCount;
    }

}

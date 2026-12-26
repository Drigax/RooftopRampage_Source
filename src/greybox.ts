import { Color3, Vector3 } from "@babylonjs/core/Maths";
import { TransformNode, Mesh, MeshBuilder } from "@babylonjs/core/Meshes";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Game } from "./game";
import { Player, Attack, AnimationState, InputButton } from "./player";
import { PLAYER_COLORS } from "./effects";

export type Pair = [number, number];

/* A move's frame data in ticks, with its hit rays. SWEEP replaces VECTORS with one ray per active tick; LOOK is the
   kit's description of how its mannequin draws the move. */
export interface MoveSpec<L> {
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
    look: L;
}

/* The shared base of the greybox kits: tick-exact moves and timed states, button presses, wall reach, a hittable
   dash, and a box mannequin drawn in place of the sprite with each active hit ray as a line. */
export abstract class GreyboxPlayer<L> extends Player {
    /* Simulation state shared by the kits. */
    protected _prevButtons = 0; /* the buttons held last tick, for presses */

    /* Presentation. */
    protected _looks = new Map<AnimationState, L>();
    protected _view: TransformNode;
    protected _parts: { [name: string]: Mesh } = {};
    protected _rayMeshes: Mesh[] = [];
    protected _viewVisible = false;

    /* Builds SPEC into ATTACK: a cell per tick, so frames count ticks from the move's start. Air moves end on landing. */
    protected _defineMove(attack: Attack, spec: MoveSpec<L>): void {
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

    /* Hides the sprite, makes the dash hittable and builds the mannequin; the kit's _setupKit calls it last. */
    protected _finishGreyboxSetup(): void {
        const dashStart = this._dashAnimation.start;
        this._dashAnimation.start = function () {
            dashStart.call(this);
            (this.player as GreyboxPlayer<L>)._canBeHit = true;
        };
        this._spritePlayer.isVisible = false;
        this._buildView();
    }

    protected _buttons(): number {
        return (this._jumpInput ? InputButton.Jump : 0) | (this._dashInput ? InputButton.Dash : 0) | (this._lightAttackInput ? InputButton.Light : 0)
            | (this._mediumInput ? InputButton.Medium : 0) | (this._heavyInput ? InputButton.Heavy : 0);
    }

    /* Whether BUTTON went down this tick. */
    protected _pressed(button: InputButton): boolean {
        return (this._buttons() & button) !== 0 && (this._prevButtons & button) === 0;
    }

    /* Whether BUTTON went up this tick. */
    protected _released(button: InputButton): boolean {
        return (this._buttons() & button) === 0 && (this._prevButtons & button) !== 0;
    }

    /* -1 down, 0 neutral, 1 up, from the stick. */
    protected _stickY(): number {
        return this._moveInput.y > 0 ? 1 : this._moveInput.y < 0 ? -1 : 0;
    }

    /* The wall the player is touching and holding the stick toward, whichever way they face: -1 left, 1 right, 0
       neither. Touching is the same reach as the engine's wall check, its ray offset plus its length from the position. */
    protected _wallHeld(): number {
        const reach = this._wallRaycastOffset.x + this._wallRaycastLength;
        if (this._moveInput.x < 0 && this._position.x - this._game.playerMinPosition.x <= reach) return -1;
        if (this._moveInput.x > 0 && this._game.playerMaxPosition.x - this._position.x <= reach) return 1;
        return 0;
    }

    public step(input?: any): void {
        super.step(input);
        this._afterKitStep();
        this._prevButtons = this._buttons();
    }

    /* Runs at the end of each tick, before the buttons are kept for the next tick's presses. */
    protected _afterKitStep(): void {}

    protected _simNumbers(): string[] {
        return [...super._simNumbers(), "_prevButtons"];
    }

    /* ---------- Box mannequin view ---------- */

    /* The mannequin's color in the current palette. */
    protected abstract _paletteColor(): Color3;

    /* Builds the mannequin under _view, hidden. */
    protected abstract _buildView(): void;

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

    /* Recolors part NAME. */
    protected _tint(name: string, color: Color3): void {
        (this._parts[name].material as StandardMaterial).emissiveColor = color;
    }

    public setVisible(visible: boolean): void {
        this._viewVisible = visible;
        this._spritePlayer.isVisible = false;
        this._view?.setEnabled(visible);
        if (!visible) {
            this._rayMeshes.forEach((m) => m.isVisible = false);
            this._hideKitExtras();
        }
    }

    /* Hides view pieces that live outside _view, such as meters, when the player is hidden. */
    protected _hideKitExtras(): void {}

    public getViewState() {
        return Object.assign(super.getViewState(), { visible: this._viewVisible });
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

    protected _disposeKitView(): void {
        Object.values(this._parts).forEach((mesh) => mesh.dispose(false, true));
        this._parts = {};
        this._rayMeshes.forEach((mesh) => mesh.dispose(false, true));
        this._rayMeshes = [];
        this._view?.dispose();
    }
}

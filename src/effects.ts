import { Scene } from "@babylonjs/core/scene";
import { Mesh, MeshBuilder } from "@babylonjs/core/Meshes";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3, Vector3 } from "@babylonjs/core/Maths/math";
import { TargetCamera } from "@babylonjs/core/Cameras";

/* Colors per player slot: blue for player 1, orange for player 2. HUD, menu tags and the getup burst use them. */
export const PLAYER_COLORS: Color3[] = [new Color3(0.35, 0.6, 1), new Color3(1, 0.5, 0.15)];

/* Super armor's color: the armored player's tint and the flash of a hit it absorbs. */
export const ARMOR_COLOR = new Color3(1, 0.8, 0.25);

/* A running effect; update returns false once the effect has finished and disposed itself. */
interface ActiveEffect {
    update(elapsed: number): boolean;
}

/* Cosmetic effects timed by render time. They never feed back into gameplay. */
export class Effects {
    private _effects: ActiveEffect[] = [];
    private _shakeRemaining = 0;
    private _shakeMagnitude = 0;
    private _cameraRest: Vector3 | null = null;

    /* Layer mask for effect meshes, so the camera draws them and the gameplay raycasts never pick them. */
    constructor(private _scene: Scene, private _camera: TargetCamera, private _layerMask: number) {
        _scene.onBeforeRenderObservable.add(() => {
            this._update(_scene.getEngine().getDeltaTime() / 1000);
        });
    }

    /* The getup attack's presentation: an aura burst around the player, a diamond glint at the eyes and a screen shake.
       FLIPPED is true when the player faces -X. */
    public getupBurst(position: Vector3, flipped: boolean, color: Color3): void {
        this.auraBurst(position.add(new Vector3(0, 0.5, -0.3)), color);
        this.eyeGlint(position.add(new Vector3(flipped ? -0.08 : 0.08, 0.82, -0.4)));
        this.shake(0.35, 0.12);
    }

    /* Two rings and a flash that expand from POSITION and fade over 0.45 s; the rings reach a 2.4-unit radius, the getup attack's reach. */
    public auraBurst(position: Vector3, color: Color3): void {
        const duration = 0.45;
        const flash = this._createMesh(MeshBuilder.CreateDisc("AuraFlash", { radius: 0.5, tessellation: 32 }, this._scene), color);
        const rings = [0, 0.08].map((delay) => {
            const ring = this._createMesh(MeshBuilder.CreateTorus("AuraRing", { diameter: 1, thickness: 0.06, tessellation: 40 }, this._scene), color);
            ring.rotation.x = Math.PI / 2;
            return { ring, delay };
        });
        [flash, ...rings.map((r) => r.ring)].forEach((mesh) => mesh.position.copyFrom(position));
        let time = 0;
        this._effects.push({
            update: (elapsed) => {
                time += elapsed;
                const t = Math.min(time / duration, 1);
                flash.scaling.setAll(0.6 + 2.6 * t);
                flash.visibility = 0.5 * (1 - t);
                rings.forEach(({ ring, delay }) => {
                    const rt = Math.max(0, Math.min((time - delay) / duration, 1));
                    ring.scaling.setAll(0.4 + 4.4 * rt);
                    ring.visibility = rt > 0 ? 1 - rt : 0;
                });
                if (time >= duration + 0.08) {
                    [flash, ...rings.map((r) => r.ring)].forEach((mesh) => mesh.dispose(false, true));
                    return false;
                }
                return true;
            }
        });
    }

    /* A hit absorbed by super armor at POSITION: a gold flash and ring that expand and fade over 0.2 s, with a white
       glint and a light screen shake. */
    public armorBlock(position: Vector3): void {
        const duration = 0.2;
        const flash = this._createMesh(MeshBuilder.CreateDisc("ArmorFlash", { radius: 0.25, tessellation: 24 }, this._scene), ARMOR_COLOR);
        const ring = this._createMesh(MeshBuilder.CreateTorus("ArmorRing", { diameter: 0.5, thickness: 0.04, tessellation: 32 }, this._scene), ARMOR_COLOR);
        ring.rotation.x = Math.PI / 2;
        [flash, ring].forEach((mesh) => mesh.position.copyFrom(position));
        this.eyeGlint(position.add(new Vector3(0, 0, -0.05)));
        this.shake(0.12, 0.04);
        let time = 0;
        this._effects.push({
            update: (elapsed) => {
                time += elapsed;
                const t = Math.min(time / duration, 1);
                flash.scaling.setAll(0.8 + 1.2 * t);
                flash.visibility = 0.8 * (1 - t);
                ring.scaling.setAll(1 + 2 * t);
                ring.visibility = 1 - t;
                if (t >= 1) {
                    [flash, ring].forEach((mesh) => mesh.dispose(false, true));
                    return false;
                }
                return true;
            }
        });
    }

    /* A white diamond at POSITION that grows, spins a quarter turn and shrinks over 0.35 s. */
    public eyeGlint(position: Vector3): void {
        const duration = 0.35;
        const glint = this._createMesh(MeshBuilder.CreateDisc("EyeGlint", { radius: 0.12, tessellation: 4 }, this._scene), Color3.White());
        glint.position.copyFrom(position);
        let time = 0;
        this._effects.push({
            update: (elapsed) => {
                time += elapsed;
                const t = Math.min(time / duration, 1);
                const size = Math.sin(t * Math.PI);
                glint.scaling.copyFromFloats(size * 0.6, size * 1.4, 1);
                glint.rotation.z = t * Math.PI / 2;
                if (t >= 1) {
                    glint.dispose(false, true);
                    return false;
                }
                return true;
            }
        });
    }

    /* Placeholder dust plume for a landing at POSITION: five grey puffs that spread along the floor, rise a little and
       fade over 0.4 s. */
    public dustPlume(position: Vector3): void {
        const duration = 0.4;
        const color = new Color3(0.75, 0.72, 0.68);
        const puffs = [-2, -1, 0, 1, 2].map((i) => {
            const puff = this._createMesh(MeshBuilder.CreateDisc("DustPuff", { radius: 0.08, tessellation: 12 }, this._scene), color);
            puff.position.copyFrom(position).addInPlaceFromFloats(i * 0.05, 0.05, -0.35);
            return { puff, dx: i * 0.35, dy: 0.25 - Math.abs(i) * 0.06 };
        });
        let time = 0;
        this._effects.push({
            update: (elapsed) => {
                time += elapsed;
                const t = Math.min(time / duration, 1);
                puffs.forEach(({ puff, dx, dy }) => {
                    puff.position.x += dx * elapsed;
                    puff.position.y += dy * elapsed;
                    puff.scaling.setAll(1 + 1.5 * t);
                    puff.visibility = 0.8 * (1 - t);
                });
                if (t >= 1) {
                    puffs.forEach(({ puff }) => puff.dispose(false, true));
                    return false;
                }
                return true;
            }
        });
    }

    /* Placeholder spent shell from a gun at POSITION: a small brass box thrown up and backward (away from the facing,
       FLIPPED when facing -X) that spins, falls and disappears after 0.6 s. */
    public shellEject(position: Vector3, flipped: boolean): void {
        const duration = 0.6;
        const shell = this._createMesh(MeshBuilder.CreateBox("Shell", { width: 0.05, height: 0.025, depth: 0.025 }, this._scene), new Color3(0.95, 0.75, 0.2));
        shell.position.copyFrom(position).addInPlaceFromFloats(0, 0, -0.35);
        const velocity = new Vector3(flipped ? 1.2 : -1.2, 2.2, 0);
        let time = 0;
        this._effects.push({
            update: (elapsed) => {
                time += elapsed;
                velocity.y -= 9 * elapsed;
                shell.position.addInPlace(velocity.scale(elapsed));
                shell.rotation.z += (flipped ? -14 : 14) * elapsed;
                if (time >= duration) {
                    shell.dispose(false, true);
                    return false;
                }
                return true;
            }
        });
    }

    /* Shakes the camera by up to MAGNITUDE units for DURATION seconds, easing out. */
    public shake(duration: number, magnitude: number): void {
        if (!this._cameraRest) {
            this._cameraRest = this._camera.position.clone();
        }
        this._shakeRemaining = Math.max(this._shakeRemaining, duration);
        this._shakeMagnitude = Math.max(this._shakeMagnitude, magnitude);
    }

    private _createMesh(mesh: Mesh, color: Color3): Mesh {
        const material = new StandardMaterial(mesh.name + "Material", this._scene);
        material.disableLighting = true;
        material.emissiveColor = color;
        material.backFaceCulling = false;
        mesh.material = material;
        mesh.isPickable = false;
        mesh.layerMask = this._layerMask;
        return mesh;
    }

    private _update(elapsed: number): void {
        this._effects = this._effects.filter((effect) => effect.update(elapsed));
        if (this._cameraRest) {
            this._shakeRemaining -= elapsed;
            if (this._shakeRemaining > 0) {
                const strength = this._shakeMagnitude * Math.min(1, this._shakeRemaining * 4);
                this._camera.position.copyFromFloats(this._cameraRest.x + (Math.random() * 2 - 1) * strength,
                                                     this._cameraRest.y + (Math.random() * 2 - 1) * strength,
                                                     this._cameraRest.z);
            } else {
                this._camera.position.copyFrom(this._cameraRest);
                this._cameraRest = null;
                this._shakeMagnitude = 0;
            }
        }
    }
}

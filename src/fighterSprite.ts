import { Scene } from "@babylonjs/core/scene";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import { ShaderMaterial } from "@babylonjs/core/Materials/shaderMaterial";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage";
import { RawTexture } from "@babylonjs/core/Materials/Textures/rawTexture";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { Color4, Vector2, Vector3, Vector4 } from "@babylonjs/core/Maths/math";
import { FIGHTER_SPRITE_SHADER_NAME } from "./shaders/fighterSprite";
import { SpriteManifest } from "./animationData";

/* Fighter sprites draw in this rendering group, after every other mesh, as Babylon's sprites do; the group keeps the
   scene's depth buffer so walls and floors in front still hide them. */
const FIGHTER_RENDERING_GROUP = 1;

/* Inset of each quad corner, as a fraction of the cell, matching the epsilon the game's sprite managers used. */
const CELL_EPSILON = 0.01;

/* An index sheet and its palettes, loaded once and shared by every fighter drawn from it. Pixel (i, i, i, 255) of the
   sheet is palette index i; any other pixel is transparent. */
export class FighterSheet {
    private static readonly _loaded = new Map<string, FighterSheet>();
    private readonly _coloredUrls = new Map<number, string>();

    private constructor(readonly name: string, readonly width: number, readonly height: number, readonly cellSize: number,
        readonly pixels: Uint8ClampedArray, readonly palettes: Uint8Array[], readonly texture: RawTexture) {}

    /* The sheet loaded under NAME, or undefined before it loads. */
    public static get(name: string): FighterSheet | undefined {
        return FighterSheet._loaded.get(name);
    }

    /* Loads the index sheet at URL for MANIFEST into SCENE. The pixels are decoded without color conversion, so each
       index arrives as stored. */
    public static async load(url: string, manifest: SpriteManifest, scene: Scene): Promise<FighterSheet> {
        const blob = await (await fetch(url)).blob();
        const bitmap = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
        bitmap.close();
        const texture = RawTexture.CreateRGBATexture(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
            canvas.width, canvas.height, scene, false, false, Texture.NEAREST_SAMPLINGMODE);
        texture.wrapU = texture.wrapV = Texture.CLAMP_ADDRESSMODE;
        scene.setRenderingAutoClearDepthStencil(FIGHTER_RENDERING_GROUP, false, false, false);
        const sheet = new FighterSheet(manifest.sheet, canvas.width, canvas.height, manifest.cellSize, pixels,
            manifest.palettes.map(parsePalette), texture);
        FighterSheet._loaded.set(sheet.name, sheet);
        return sheet;
    }

    public get paletteSize(): number {
        return this.palettes[0].length / 4;
    }

    /* PALETTE's colors as RGBA bytes, palette 0's for a palette the sheet does not have. */
    public paletteColors(palette: number): Uint8Array {
        return this.palettes[palette] || this.palettes[0];
    }

    /* The sheet colored with PALETTE as a PNG data URL, for GUI images such as the character select portraits. */
    public coloredSheetUrl(palette: number): string {
        const cached = this._coloredUrls.get(palette);
        if (cached) {
            return cached;
        }
        const colors = this.paletteColors(palette);
        const canvas = document.createElement("canvas");
        canvas.width = this.width;
        canvas.height = this.height;
        const context = canvas.getContext("2d");
        const image = context.createImageData(this.width, this.height);
        for (let p = 0; p < this.pixels.length; p += 4) {
            if (this.pixels[p + 3] === 255) {
                const c = this.pixels[p] * 4;
                image.data.set(colors.subarray(c, c + 4), p);
            }
        }
        context.putImageData(image, 0, 0);
        const url = canvas.toDataURL("image/png");
        this._coloredUrls.set(palette, url);
        return url;
    }
}

/* Turns ["#rrggbb", ...] into RGBA bytes. */
function parsePalette(colors: string[]): Uint8Array {
    const bytes = new Uint8Array(colors.length * 4);
    colors.forEach((hex, i) => {
        for (let k = 0; k < 3; k++) {
            bytes[i * 4 + k] = parseInt(hex.substr(1 + k * 2, 2), 16);
        }
        bytes[i * 4 + 3] = 255;
    });
    return bytes;
}

/* One fighter's sprite: a camera-facing quad drawn with the fighter sprite shader, which colors the sheet's palette
   indices from the fighter's own palette texture. Laid out and sampled like a Babylon sprite of the same size and cell,
   so it draws the same pixels. Presentation only: nothing in the simulation reads it. */
export class FighterSprite {
    /* World position of the quad's center. */
    public readonly position = new Vector3();
    public cellIndex = 0;
    public invertU = false;
    public invertV = false;
    public width = 1;
    public height = 1;
    /* Multiplies the palette color; components above 1 brighten it. */
    public readonly color = new Color4(1, 1, 1, 1);
    /* Mixes the tinted color toward (r, g, b) by a; a of 0 leaves it unchanged. */
    public readonly flash = new Color4(0, 0, 0, 0);

    private readonly _mesh: Mesh;
    private readonly _material: ShaderMaterial;
    private readonly _paletteTexture: RawTexture;
    private _palette: number;

    constructor(readonly name: string, readonly sheet: FighterSheet, palette: number, scene: Scene) {
        this._mesh = new Mesh(name, scene);
        const lo = CELL_EPSILON, hi = 1 - CELL_EPSILON;
        const quad = new VertexData();
        /* The corners and triangles of the triangle strip Babylon's instanced sprites draw, so texel boundaries round alike. */
        quad.positions = [lo, lo, 0, hi, lo, 0, lo, hi, 0, hi, hi, 0];
        quad.indices = [0, 1, 2, 1, 2, 3];
        quad.applyToMesh(this._mesh);
        this._mesh.isPickable = false;
        this._mesh.alwaysSelectAsActiveMesh = true;
        this._mesh.renderingGroupId = FIGHTER_RENDERING_GROUP;

        this._material = new ShaderMaterial(name + "Material", scene, FIGHTER_SPRITE_SHADER_NAME, {
            attributes: ["position"],
            uniforms: ["view", "projection", "center", "size", "cellInfo", "inverts", "paletteSize", "tint", "flash"],
            samplers: ["sheet", "palette"],
            shaderLanguage: scene.getEngine().isWebGPU ? ShaderLanguage.WGSL : ShaderLanguage.GLSL
        });
        this._material.backFaceCulling = false;
        this._paletteTexture = RawTexture.CreateRGBATexture(new Uint8Array(sheet.paletteSize * 4), sheet.paletteSize, 1, scene,
            false, false, Texture.NEAREST_SAMPLINGMODE);
        this._paletteTexture.wrapU = this._paletteTexture.wrapV = Texture.CLAMP_ADDRESSMODE;
        this._material.setTexture("sheet", sheet.texture);
        this._material.setTexture("palette", this._paletteTexture);
        this._material.setFloat("paletteSize", sheet.paletteSize);
        this._mesh.material = this._material;
        this.palette = palette;

        const center = new Vector3(), size = new Vector2(), cellInfo = new Vector4(), inverts = new Vector2();
        const columns = sheet.width / sheet.cellSize;
        this._mesh.onBeforeRenderObservable.add(() => {
            const row = Math.floor(this.cellIndex / columns);
            cellInfo.set((this.cellIndex - row * columns) * sheet.cellSize / sheet.width, row * sheet.cellSize / sheet.height,
                sheet.cellSize / sheet.width, sheet.cellSize / sheet.height);
            this._material.setVector3("center", center.copyFrom(this.position));
            this._material.setVector2("size", size.set(this.width, this.height));
            this._material.setVector4("cellInfo", cellInfo);
            this._material.setVector2("inverts", inverts.set(this.invertU ? 1 : 0, this.invertV ? 1 : 0));
            this._material.setColor4("tint", this.color);
            this._material.setColor4("flash", this.flash);
        });
    }

    public get isVisible(): boolean {
        return this._mesh.isVisible;
    }

    public set isVisible(visible: boolean) {
        this._mesh.isVisible = visible;
    }

    /* The sheet palette the sprite is colored with. Setting it replaces any colors given to setPaletteColors. */
    public get palette(): number {
        return this._palette;
    }

    public set palette(palette: number) {
        this._palette = palette;
        this._paletteTexture.update(this.sheet.paletteColors(palette));
    }

    /* Recolors the sprite with COLORS, RGBA bytes for each palette index, until the palette is set again. */
    public setPaletteColors(colors: Uint8Array): void {
        this._paletteTexture.update(colors);
    }

    public dispose(): void {
        this._mesh.dispose();
        this._material.dispose();
        this._paletteTexture.dispose();
    }
}
